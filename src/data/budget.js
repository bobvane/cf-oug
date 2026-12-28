// 核心预算状态机（ARCHITECTURE.md v1.25 §5.2）
// 所有写事务均在同一 db.batch 内向 d1_write_ledger[?write_day] 预扣完整 W，
// 并以 tx_guard 断言把任一业务语句 0 行转为整批回滚。

import { W, SETTLE_W_MAX, FREE_PLAN_D1_WRITE_HARD_CAP, FREE_PLAN_WORKER_REQUEST_HARD_CAP } from '../types.js';
import { claimId } from '../lib/time.js';
import { err } from '../lib/http.js';
import { batch, query, queryFirst, assertGuard } from './db.js';

function upsertQuota(ipDay, ipHour, expDay, expHour, jti, scope, expTok, now, claim, leaseDay) {
  return [
    {
      sql: `INSERT INTO ip_quota (key,count,expires_at,last_claim_id) VALUES (?,1,?,?)
            ON CONFLICT(key) DO UPDATE SET
              count = CASE WHEN expires_at <= ? THEN 1 ELSE count + 1 END,
              expires_at = CASE WHEN expires_at <= ? THEN ? ELSE expires_at END,
              last_claim_id = ?
            WHERE (SELECT last_claim_id FROM budget_state WHERE day=?) = ?`,
      params: [ipDay, expDay, claim, now, now, expDay, claim, leaseDay, claim],
    },
    {
      sql: `INSERT INTO ip_quota (key,count,expires_at,last_claim_id) VALUES (?,1,?,?)
            ON CONFLICT(key) DO UPDATE SET
              count = CASE WHEN expires_at <= ? THEN 1 ELSE count + 1 END,
              expires_at = CASE WHEN expires_at <= ? THEN ? ELSE expires_at END,
              last_claim_id = ?
            WHERE (SELECT last_claim_id FROM budget_state WHERE day=?) = ?`,
      params: [ipHour, expHour, claim, now, now, expHour, claim, leaseDay, claim],
    },
    {
      sql: `INSERT INTO token_quota (jti,count,scope,expires_at,last_claim_id) VALUES (?,1,?,?,?)
            ON CONFLICT(jti) DO UPDATE SET
              count = CASE WHEN expires_at <= ? THEN 1 ELSE count + 1 END,
              expires_at = CASE WHEN expires_at <= ? THEN ? ELSE expires_at END,
              last_claim_id = ?
            WHERE (SELECT last_claim_id FROM budget_state WHERE day=?) = ?`,
      params: [jti, expTok, scope, claim, now, now, expTok, claim, leaseDay, claim],
    },
  ];
}

function upsertQuotaGuards(ipDay, ipHour, jti, claim) {
  return [
    `COALESCE((SELECT last_claim_id FROM ip_quota WHERE key=?),'') = ?`,
    [ipDay, claim],
    `COALESCE((SELECT last_claim_id FROM ip_quota WHERE key=?),'') = ?`,
    [ipHour, claim],
    `COALESCE((SELECT last_claim_id FROM token_quota WHERE jti=?),'') = ?`,
    [jti, claim],
  ];
}

function guardFrom(pairs) {
  return {
    predicate: pairs.map(([p]) => `(${p})`).join(' AND '),
    params: pairs.flatMap(([, params]) => params),
  };
}

function ledgerStatements(writeDay, w, claim, terminal, claimParam = '?') {
  const headroom = terminal ? '' : ` + ${SETTLE_W_MAX} * (SELECT COUNT(*) FROM download_leases WHERE state='active')`;
  return [
    { sql: 'INSERT INTO d1_write_ledger (day) VALUES (?) ON CONFLICT(day) DO NOTHING', params: [writeDay] },
    {
      sql: `UPDATE d1_write_ledger
            SET rows_estimated = rows_estimated + ${w}, last_claim_id = ?
            WHERE day = ? AND rows_estimated + ${w}${headroom}
              <= (SELECT d1_daily_write_budget FROM settings WHERE id=1)`,
      params: [claim, writeDay],
    },
  ];
}

function ledgerGuard(claim) {
  return [
    `EXISTS (SELECT 1 FROM d1_write_ledger WHERE day=? AND last_claim_id=?)`,
    [claim], // caller supplies writeDay first via concat
  ];
}

// §5.2 写前只读权威检查（0 写行）：把 circuit_open / B1 / B2 耗尽从「先写后回滚」变为「零写调用」
export async function preWriteAuthoritativeCheck(env, ctx, { leaseDay, writeDay, pathW, isDownload }) {
  const s = await queryFirst(env.DB, 'SELECT circuit_open, downloads_paused, worker_daily_request_cap, d1_daily_write_budget FROM settings WHERE id=1', [], ctx);
  if (!s) throw err('PROTECTION_UNAVAILABLE', 'Settings missing');
  if (s.circuit_open === 1) throw err('PROTECTION_UNAVAILABLE', 'Circuit open');
  if (isDownload && s.downloads_paused === 1) throw err('DOWNLOADS_PAUSED', 'Downloads paused');
  const b = await queryFirst(env.DB, 'SELECT requests FROM budget_state WHERE day=?', [leaseDay], ctx);
  if ((b?.requests || 0) >= s.worker_daily_request_cap) throw err('RATE_LIMITED', 'Request budget exhausted');
  const l = await queryFirst(env.DB, 'SELECT rows_estimated FROM d1_write_ledger WHERE day=?', [writeDay], ctx);
  if ((l?.rows_estimated || 0) + pathW > s.d1_daily_write_budget) throw err('QUOTA_EXHAUSTED', 'Write budget exhausted');
  return s;
}

// T-ENTRY：公开读 / GET 入口 / 管理入口 W=6；用户 HEAD W=14；授权申请 W=10
export async function tEntry(env, ctx, {
  leaseDay, writeDay, pathW = W.ENTRY_PUBLIC, quotaMode = 'none',
  ipDay, ipHour, headKey, jti, scope, expDay, expHour, expTok, now,
  authIpHourCap, authIpDayCap, isDownload = false,
}) {
  await preWriteAuthoritativeCheck(env, ctx, { leaseDay, writeDay, pathW, isDownload });
  const claim = claimId();
  const stmts = [
    ...ledgerStatements(writeDay, pathW, claim, false),
    { sql: 'INSERT INTO budget_state (day) VALUES (?) ON CONFLICT(day) DO NOTHING', params: [leaseDay] },
    {
      sql: `UPDATE budget_state
            SET requests = requests + 1, last_claim_id = ?
            WHERE day = ?
              AND requests < (SELECT worker_daily_request_cap FROM settings WHERE id=1)
              AND (SELECT circuit_open FROM settings WHERE id=1) = 0`,
      params: [claim, leaseDay],
    },
  ];
  const guardParts = [
    `EXISTS (SELECT 1 FROM d1_write_ledger WHERE day=? AND last_claim_id=?)`,
    [writeDay, claim],
    `EXISTS (SELECT 1 FROM budget_state WHERE day=? AND last_claim_id=?)`,
    [leaseDay, claim],
  ];

  if (quotaMode === 'head') {
    stmts.push(
      {
        sql: `INSERT INTO ip_quota (key,count,expires_at,last_claim_id) VALUES (?,1,?,?)
              ON CONFLICT(key) DO UPDATE SET
                count=CASE WHEN expires_at<=? THEN 1 ELSE count+1 END,
                expires_at=CASE WHEN expires_at<=? THEN ? ELSE expires_at END,
                last_claim_id=?`,
        params: [headKey, expHour, claim, now, now, expHour, claim],
      },
      {
        sql: `INSERT INTO ip_quota (key,count,expires_at,last_claim_id) VALUES (?,1,?,?)
              ON CONFLICT(key) DO UPDATE SET
                count=CASE WHEN expires_at<=? THEN 1 ELSE count+1 END,
                expires_at=CASE WHEN expires_at<=? THEN ? ELSE expires_at END,
                last_claim_id=?`,
        params: [ipDay, expDay, claim, now, now, expDay, claim],
      },
      {
        sql: `INSERT INTO ip_quota (key,count,expires_at,last_claim_id) VALUES (?,1,?,?)
              ON CONFLICT(key) DO UPDATE SET
                count=CASE WHEN expires_at<=? THEN 1 ELSE count+1 END,
                expires_at=CASE WHEN expires_at<=? THEN ? ELSE expires_at END,
                last_claim_id=?`,
        params: [ipHour, expHour, claim, now, now, expHour, claim],
      },
      {
        sql: `INSERT INTO token_quota (jti,count,scope,expires_at,last_claim_id) VALUES (?,1,?,?,?)
              ON CONFLICT(jti) DO UPDATE SET
                count=CASE WHEN expires_at<=? THEN 1 ELSE count+1 END,
                expires_at=CASE WHEN expires_at<=? THEN ? ELSE expires_at END,
                last_claim_id=?`,
        params: [jti, expTok, scope, claim, now, now, expTok, claim],
      },
    );
    guardParts.push(
      `COALESCE((SELECT last_claim_id FROM ip_quota WHERE key=?),'')=?`, [headKey, claim],
      `COALESCE((SELECT last_claim_id FROM ip_quota WHERE key=?),'')=?`, [ipDay, claim],
      `COALESCE((SELECT last_claim_id FROM ip_quota WHERE key=?),'')=?`, [ipHour, claim],
      `COALESCE((SELECT last_claim_id FROM token_quota WHERE jti=?),'')=?`, [jti, claim],
    );
  } else if (quotaMode === 'auth') {
  const expDayP = expDay ?? now + 90000;
  const expHourP = expHour ?? now + 7200;
  const expTokP = expTok ?? now + 3600;
  stmts.push(
    {
      sql: `INSERT INTO ip_quota (key,count,expires_at,last_claim_id) VALUES (?,1,?,?)
            ON CONFLICT(key) DO UPDATE SET
              count=CASE WHEN expires_at<=? THEN 1 ELSE count+1 END,
              expires_at=CASE WHEN expires_at<=? THEN ? ELSE expires_at END,
              last_claim_id=?
            WHERE (SELECT last_claim_id FROM budget_state WHERE day=?) = ?
              AND (CASE WHEN ip_quota.expires_at <= ? THEN 1 ELSE ip_quota.count END) < ?`,
      params: [ipDay, expDayP, claim, now, now, expDayP, claim, leaseDay, claim, now, authIpDayCap],
    },
    {
      sql: `INSERT INTO ip_quota (key,count,expires_at,last_claim_id) VALUES (?,1,?,?)
            ON CONFLICT(key) DO UPDATE SET
              count=CASE WHEN expires_at<=? THEN 1 ELSE count+1 END,
              expires_at=CASE WHEN expires_at<=? THEN ? ELSE expires_at END,
              last_claim_id=?
            WHERE (SELECT last_claim_id FROM budget_state WHERE day=?) = ?
              AND (CASE WHEN ip_quota.expires_at <= ? THEN 1 ELSE ip_quota.count END) < ?`,
      params: [ipHour, expHourP, claim, now, now, expHourP, claim, leaseDay, claim, now, authIpHourCap],
    },
  );
    guardParts.push(
      `COALESCE((SELECT last_claim_id FROM ip_quota WHERE key=?),'')=?`, [ipDay, claim],
      `COALESCE((SELECT last_claim_id FROM ip_quota WHERE key=?),'')=?`, [ipHour, claim],
    );
  }

  const predicate = guardParts.filter((_, i) => i % 2 === 0).map(p => `(${p})`).join(' AND ');
  const params = guardParts.filter((_, i) => i % 2 === 1).flat();
  stmts.push(assertGuard(predicate, params));
  await batch(env.DB, stmts, ctx);
  return { claim };
}

// T-ACQUIRE：W=14，无终态预付（终态由 7×active_leases 余量保障）
export async function tAcquire(env, ctx, {
  leaseDay, writeDay, leaseId, ip, scope, reserveBytes, contentLength,
  jti, ipDay, ipHour, expDay, expHour, expTok, now,
}) {
  const claim = claimId();
  const stmts = [
    ...ledgerStatements(writeDay, W.ACQUIRE, claim, false, '?'),
    {
      sql: `UPDATE budget_state
            SET downloads=downloads+1, downloads_active=downloads_active+1,
                bytes_reserved=bytes_reserved+?, last_claim_id=?
            WHERE day=?
              AND downloads < (SELECT daily_download_cap FROM settings WHERE id=1)
              AND downloads_active < (SELECT max_concurrent_downloads FROM settings WHERE id=1)
              AND bytes_reserved + bytes_out + ? <= (SELECT daily_byte_cap FROM settings WHERE id=1)
              AND (SELECT downloads_paused FROM settings WHERE id=1)=0
              AND (SELECT circuit_open FROM settings WHERE id=1)=0
              AND COALESCE((SELECT count FROM ip_quota WHERE key=? AND expires_at>?),0) < (SELECT per_ip_day_cap FROM settings WHERE id=1)
              AND COALESCE((SELECT count FROM ip_quota WHERE key=? AND expires_at>?),0) < (SELECT per_ip_hour_cap FROM settings WHERE id=1)
              AND COALESCE((SELECT count FROM token_quota WHERE jti=? AND expires_at>?),0) < (SELECT per_token_day_cap FROM settings WHERE id=1)`,
      params: [reserveBytes, claim, leaseDay, reserveBytes, ipDay, now, ipHour, now, jti, now],
    },
    {
      sql: `INSERT INTO download_leases (lease_id,day,ip,scope,reserved_bytes,content_length,state,lease_version,started_at,heartbeat_at,last_claim_id)
            SELECT ?,?,?,?,?,?,'active',0,?,?,?
            WHERE (SELECT last_claim_id FROM budget_state WHERE day=?) = ?`,
      params: [leaseId, leaseDay, ip, scope, reserveBytes, contentLength, now, now, claim, leaseDay, claim],
    },
    ...upsertQuota(ipDay, ipHour, expDay, expHour, jti, scope, expTok, now, claim, leaseDay),
  ];
  const qg = upsertQuotaGuards(ipDay, ipHour, jti, claim);
  const predicate = [
    `EXISTS (SELECT 1 FROM d1_write_ledger WHERE day=? AND last_claim_id=?)`,
    `EXISTS (SELECT 1 FROM budget_state WHERE day=? AND last_claim_id=?)`,
    `EXISTS (SELECT 1 FROM download_leases WHERE lease_id=? AND last_claim_id=? AND state='active')`,
    ...qg.filter((_, i) => i % 2 === 0).map(p => `(${p})`),
  ].join(' AND ');
  const params = [
    writeDay, claim, leaseDay, claim, leaseId, claim,
    ...qg.filter((_, i) => i % 2 === 1).flat(),
  ];
  stmts.push(assertGuard(predicate, params));
  await batch(env.DB, stmts, ctx);
  return { leaseId, claim };
}

// T-HEARTBEAT：W=6，P_lease 三字段 + lease_version CAS，完整字段断言
export async function tHeartbeat(env, ctx, {
  lease, writeDay, delta, topup, base, now, zombieCutoff, circuitOpenCheck = true,
}) {
  const claim = claimId();
  const pLease = [
    `lease_id=?`, `state='active'`, `reserved_bytes >= ?`,
    `heartbeat_at >= ?`, `last_claim_id != ?`,
    `accounted_bytes = ?`, `reserved_bytes = ?`, `total_accounted_bytes = ?`,
    `lease_version = ?`,
    `(? = 0 OR (content_length IS NULL AND ? <= (SELECT unknown_size_reserve FROM settings WHERE id=1)))`,
    `(content_length IS NOT NULL OR total_accounted_bytes + ? + (reserved_bytes - ? + ?) <= (SELECT unknown_size_hard_cap FROM settings WHERE id=1))`,
  ].join(' AND ');
  const pParams = [
    lease.lease_id, delta, zombieCutoff, claim,
    base.accounted_bytes, base.reserved_bytes, base.total_accounted_bytes, base.lease_version,
    topup, topup,
    delta, delta, topup,
  ];
  const stmts = [
    ...ledgerStatements(writeDay, W.HEARTBEAT, claim, false),
    {
      sql: `UPDATE budget_state
            SET bytes_reserved = bytes_reserved - ? + ?, bytes_out = bytes_out + ?, last_claim_id = ?
            WHERE day = ? AND bytes_reserved >= ?
              AND bytes_reserved + bytes_out + ? <= (SELECT daily_byte_cap FROM settings WHERE id=1)
              ${circuitOpenCheck ? 'AND (SELECT circuit_open FROM settings WHERE id=1)=0' : ''}
              AND EXISTS (SELECT 1 FROM download_leases WHERE ${pLease})`,
      params: [delta, topup, delta, claim, lease.day, delta, topup, ...pParams],
    },
    {
      sql: `UPDATE download_leases
            SET heartbeat_at=?, accounted_bytes=accounted_bytes+?,
                reserved_bytes=reserved_bytes-?+?, total_accounted_bytes=total_accounted_bytes+?,
                lease_version=lease_version+1, last_claim_id=?
            WHERE ${pLease}`,
      params: [now, delta, delta, topup, delta, claim, ...pParams],
    },
  ];
  const g = guardFrom([
    [`EXISTS (SELECT 1 FROM d1_write_ledger WHERE day=? AND last_claim_id=? AND rows_estimated >= ? + ${W.HEARTBEAT})`,
      [writeDay, claim, base.preRowsEstimated]],
    [`EXISTS (SELECT 1 FROM budget_state WHERE day=? AND last_claim_id=? AND bytes_out >= ? + ?)`,
      [lease.day, claim, base.preBytesOut, delta]],
    [`EXISTS (SELECT 1 FROM download_leases WHERE lease_id=? AND state='active' AND last_claim_id=?
               AND lease_version=? AND accounted_bytes=? AND reserved_bytes=? AND total_accounted_bytes=?)`,
      [lease.lease_id, claim, base.lease_version + 1,
        base.accounted_bytes + delta, base.reserved_bytes - delta + topup,
        base.total_accounted_bytes + delta]],
  ]);
  stmts.push(assertGuard(g.predicate, g.params));
  await batch(env.DB, stmts, ctx);
  return { claim };
}

// T-FINAL：终态 W=7，当日完整预算，SQL 强制 ?final_delta <= ?reserved_remaining
export async function tFinal(env, ctx, { lease, writeDay, finalDelta, reservedRemaining, now }) {
  const claim = claimId();
  const stmts = [
    ...ledgerStatements(writeDay, W.FINAL, claim, true),
    {
      sql: `UPDATE budget_state
            SET bytes_reserved=bytes_reserved-?, bytes_out=bytes_out+?, downloads_active=downloads_active-1,
                last_claim_id=?
            WHERE day=? AND ? <= ? AND bytes_reserved >= ? AND downloads_active >= 1
              AND bytes_out + ? <= (SELECT daily_byte_cap FROM settings WHERE id=1)
              AND (SELECT circuit_open FROM settings WHERE id=1)=0
              AND EXISTS (SELECT 1 FROM download_leases WHERE lease_id=? AND state='active'
                          AND reserved_bytes = ?)`,
      params: [reservedRemaining, finalDelta, claim, lease.day, finalDelta, reservedRemaining,
        reservedRemaining, finalDelta, lease.lease_id, reservedRemaining],
    },
    {
      sql: `UPDATE download_leases
            SET state='settled', heartbeat_at=?, lease_version=lease_version+1, last_claim_id=?
            WHERE lease_id=? AND state='active' AND reserved_bytes=?`,
      params: [now, claim, lease.lease_id, reservedRemaining],
    },
    assertGuard([
      `EXISTS (SELECT 1 FROM d1_write_ledger WHERE day=? AND last_claim_id=?)`,
      `EXISTS (SELECT 1 FROM budget_state WHERE day=? AND last_claim_id=?)`,
      `EXISTS (SELECT 1 FROM download_leases WHERE lease_id=? AND state='settled' AND last_claim_id=?)`,
    ].join(' AND '), [writeDay, claim, lease.day, claim, lease.lease_id, claim]),
  ];
  await batch(env.DB, stmts, ctx);
  return { claim };
}

// T-ZOMBIE：终态 W=6，完整释放 R，计提 MIN(R, W)，SQL 强制 min
export async function tZombie(env, ctx, { lease, writeDay, now, zombieCutoff }) {
  const claim = claimId();
  const R = lease.reserved_bytes;
  const billed = Math.min(R, 262144); // SQL 内再次以 settings.heartbeat_window_byte_cap 强制
  const stmts = [
    ...ledgerStatements(writeDay, W.ZOMBIE, claim, true),
    {
      sql: `UPDATE budget_state
            SET bytes_reserved=bytes_reserved-?, bytes_out=bytes_out+?, downloads_active=downloads_active-1,
                last_claim_id=?
            WHERE day=? AND bytes_reserved >= ? AND downloads_active >= 1
              AND bytes_out + ? <= (SELECT daily_byte_cap FROM settings WHERE id=1)
              AND ? = MIN(?, (SELECT heartbeat_window_byte_cap FROM settings WHERE id=1))
              AND ? <= ?
              AND EXISTS (SELECT 1 FROM download_leases WHERE lease_id=? AND state='active'
                          AND heartbeat_at < ? AND reserved_bytes = ?)`,
      params: [R, billed, claim, lease.day, R, billed, billed, R, billed, R,
        lease.lease_id, zombieCutoff, R],
    },
    {
      sql: `UPDATE download_leases SET state='expired', lease_version=lease_version+1, last_claim_id=?
            WHERE lease_id=? AND state='active' AND heartbeat_at < ? AND reserved_bytes=?`,
      params: [claim, lease.lease_id, zombieCutoff, R],
    },
    assertGuard([
      `EXISTS (SELECT 1 FROM d1_write_ledger WHERE day=? AND last_claim_id=?)`,
      `EXISTS (SELECT 1 FROM budget_state WHERE day=? AND last_claim_id=?)`,
      `EXISTS (SELECT 1 FROM download_leases WHERE lease_id=? AND state='expired' AND last_claim_id=?)`,
    ].join(' AND '), [writeDay, claim, lease.day, claim, lease.lease_id, claim]),
  ];
  await batch(env.DB, stmts, ctx);
  return { claim, billed, released: R };
}

// T-UPGRADE：W=6，0 响应体字节前完成
export async function tUpgrade(env, ctx, { lease, writeDay, grow, fullLength, reserveRange, now, zombieCutoff }) {
  const claim = claimId();
  const stmts = [
    ...ledgerStatements(writeDay, W.UPGRADE, claim, false),
    {
      sql: `UPDATE budget_state
            SET bytes_reserved=bytes_reserved+?, last_claim_id=?
            WHERE day=? AND bytes_reserved + bytes_out + ? <= (SELECT daily_byte_cap FROM settings WHERE id=1)
              AND (SELECT circuit_open FROM settings WHERE id=1)=0
              AND EXISTS (SELECT 1 FROM download_leases WHERE lease_id=? AND state='active'
                          AND heartbeat_at >= ? AND reserved_bytes=?
                          AND (content_length IS NULL OR content_length=?))`,
      params: [grow, claim, lease.day, grow, lease.lease_id, zombieCutoff, reserveRange, fullLength],
    },
    {
      sql: `UPDATE download_leases
            SET reserved_bytes=reserved_bytes+?, content_length=?, heartbeat_at=?,
                lease_version=lease_version+1, last_claim_id=?
            WHERE lease_id=? AND state='active' AND heartbeat_at >= ?
              AND reserved_bytes=? AND (content_length IS NULL OR content_length=?)
              AND (SELECT last_claim_id FROM budget_state WHERE day=?) = ?`,
      params: [grow, fullLength, now, claim, lease.lease_id, zombieCutoff, reserveRange, fullLength, lease.day, claim],
    },
    assertGuard([
      `EXISTS (SELECT 1 FROM d1_write_ledger WHERE day=? AND last_claim_id=?)`,
      `EXISTS (SELECT 1 FROM budget_state WHERE day=? AND last_claim_id=?)`,
      `EXISTS (SELECT 1 FROM download_leases WHERE lease_id=? AND state='active' AND last_claim_id=?
               AND reserved_bytes=? AND content_length=?)`,
    ].join(' AND '), [writeDay, claim, lease.day, claim, lease.lease_id, claim, reserveRange + grow, fullLength]),
  ];
  await batch(env.DB, stmts, ctx);
  return { claim };
}

// 通用管理员独立事务（认证后，各自预扣 B2）
export async function tAdminWrite(env, ctx, { writeDay, w, business, predicate, params, extraStmts = [] }) {
  const claim = claimId();
  const stmts = [
    ...ledgerStatements(writeDay, w, claim, false),
    ...extraStmts,
    typeof business === 'function' ? business(claim) : {
      sql: business.sql,
      params: [...business.params, claim],
    },
    assertGuard([
      `EXISTS (SELECT 1 FROM d1_write_ledger WHERE day=? AND last_claim_id=?)`,
      `(${predicate})`,
    ].join(' AND '), [writeDay, claim, ...(params || [])]),
  ];
  await batch(env.DB, stmts, ctx);
  return { claim };
}

// Tier C 聚合刷新（T-B2-RESERVE，W=9）
export async function tTierC(env, ctx, { writeDay, leaseDay, repoStats = [], logs = [] }) {
  const claim = claimId();
  const stmts = [
    ...ledgerStatements(writeDay, W.TIER_C, claim, false),
    {
      sql: 'INSERT INTO budget_state (day) VALUES (?) ON CONFLICT(day) DO NOTHING',
      params: [leaseDay],
    },
  ];
  let counts = 0;
  if (logs.length === 0) for (const s of repoStats.slice(0, 1)) {
    stmts.push({
      sql: `INSERT INTO repo_daily_stats (day,owner,repo,requests,downloads,bytes_out) VALUES (?,?,?,?,?,?)
            ON CONFLICT(day,owner,repo) DO UPDATE SET
              requests=requests+excluded.requests, downloads=downloads+excluded.downloads,
              bytes_out=bytes_out+excluded.bytes_out`,
      params: [leaseDay, s.owner, s.repo, s.requests || 0, s.downloads || 0, s.bytes_out || 0],
    });
    counts++;
  }
  for (const l of logs.slice(0, 1)) {
    stmts.push({
      sql: `INSERT INTO access_logs (ts,kind,owner,repo,status,bytes_out,reason,ip_hash)
            VALUES (?,?,?,?,?,?,?,?)`,
      params: [l.ts, l.kind, l.owner || null, l.repo || null, l.status, l.bytes_out || 0, l.reason || null, l.ip_hash || null],
    });
    counts++;
  }
  stmts.push(assertGuard(
    'EXISTS (SELECT 1 FROM d1_write_ledger WHERE day=? AND last_claim_id=?)',
    [writeDay, claim],
  ));
  await batch(env.DB, stmts, ctx);
  return { claim, rows: counts };
}

// 清理任务（T-B2-RESERVE：3 + 4×删除行数 ≤ 403）
export async function tCleanup(env, ctx, { writeDay, now, zombieCutoff, windowCap }) {
  const active = await query(env.DB,
    `SELECT * FROM download_leases WHERE state='active' AND heartbeat_at < ? LIMIT 20`, [zombieCutoff], ctx);
  const zombies = active.results || [];
  let deleted = 0;
  for (const lease of zombies) {
    await tZombie(env, ctx, { lease, writeDay, now, zombieCutoff });
    deleted++;
  }
  const claim = claimId();
  const delStmts = [
    { sql: `DELETE FROM ip_quota WHERE expires_at < ? LIMIT 100`, params: [now] },
    { sql: `DELETE FROM token_quota WHERE expires_at < ? LIMIT 100`, params: [now] },
    { sql: `DELETE FROM download_leases WHERE state != 'active' LIMIT 100`, params: [] },
  ];
  const w = W.CLEANUP_BASE + 4 * Math.min(100, 10);
  const stmts = [
    ...ledgerStatements(writeDay, w, claim, false),
    ...delStmts,
    assertGuard('EXISTS (SELECT 1 FROM d1_write_ledger WHERE day=? AND last_claim_id=?)', [writeDay, claim]),
  ];
  await batch(env.DB, stmts, ctx);
  return { zombies, claim };
}
