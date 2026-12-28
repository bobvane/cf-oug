var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __esm = (fn, res, err2) => function __init() {
  if (err2) throw err2[0];
  try {
    return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
  } catch (e) {
    throw err2 = [e], e;
  }
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};

// src/types.js
function isD1Overloaded(err2) {
  const msg = String(err2?.message || err2 || "");
  return msg.includes("7429") || /overloaded|busy|database is locked/i.test(msg);
}
var PROTOCOL_VERSION, API_VERSION, W, SETTLE_W_MAX, FREE_PLAN_D1_WRITE_HARD_CAP, FREE_PLAN_WORKER_REQUEST_HARD_CAP, UPSTREAM_HOSTS, ERROR, ERROR_MESSAGES;
var init_types = __esm({
  "src/types.js"() {
    PROTOCOL_VERSION = "v1";
    API_VERSION = "2026-12-28";
    W = Object.freeze({
      ENTRY_PUBLIC: 6,
      // 公开读 / GET 下载入口 / 所有 /admin/* 入口
      ENTRY_HEAD: 14,
      // 用户 HEAD（4 条配额 UPSERT）
      ENTRY_AUTH: 10,
      // 授权申请（2 条配额 UPSERT）
      ACQUIRE: 14,
      HEARTBEAT: 6,
      UPGRADE: 6,
      FINAL: 7,
      // 终态事务，使用当日完整预算
      ZOMBIE: 6,
      // 终态事务
      ADMIN_LOGIN: 4,
      // 唯一未认证管理事务例外
      ADMIN_PASSWORD: 4,
      ADMIN_SETTINGS: 4,
      ADMIN_MAINTENANCE: 4,
      ADMIN_REPO: 5,
      ADMIN_RELEASE: 5,
      TIER_C: 9,
      // ≤1 repo_daily_stats + ≤2 access_logs
      CLEANUP_BASE: 3
      // + 4 × 删除行数 ≤ 403
    });
    SETTLE_W_MAX = 7;
    FREE_PLAN_D1_WRITE_HARD_CAP = 6e4;
    FREE_PLAN_WORKER_REQUEST_HARD_CAP = 8e4;
    UPSTREAM_HOSTS = /* @__PURE__ */ new Set([
      "github.com",
      "codeload.github.com",
      "raw.githubusercontent.com",
      "release-assets.githubusercontent.com",
      "objects.githubusercontent.com"
    ]);
    ERROR = Object.freeze({
      AUTH_REQUIRED: 401,
      AUTH_INVALID: 401,
      AUTH_EXPIRED: 401,
      AUTH_INVALID_SCOPE: 403,
      AUTH_RATE_LIMITED: 429,
      REPO_NOT_ALLOWED: 403,
      REPO_WRITE_FORBIDDEN: 403,
      RATE_LIMITED: 429,
      QUOTA_EXHAUSTED: 429,
      DOWNLOADS_PAUSED: 503,
      UPSTREAM_ERROR: 502,
      PROTECTION_UNAVAILABLE: 503,
      RANGE_NOT_SATISFIABLE: 416,
      BAD_REQUEST: 400,
      NOT_FOUND: 404,
      CSRF_INVALID: 403
    });
    ERROR_MESSAGES = Object.freeze({
      AUTH_REQUIRED: "Authentication required",
      AUTH_INVALID: "Invalid token or credentials",
      AUTH_EXPIRED: "Token expired",
      AUTH_INVALID_SCOPE: "Token scope not valid for this resource",
      AUTH_RATE_LIMITED: "Too many authentication attempts",
      REPO_NOT_ALLOWED: "Repository not in whitelist",
      REPO_WRITE_FORBIDDEN: "Git write operations are forbidden",
      RATE_LIMITED: "Rate limit exceeded",
      QUOTA_EXHAUSTED: "Quota exhausted",
      DOWNLOADS_PAUSED: "Downloads are paused",
      UPSTREAM_ERROR: "Upstream error",
      PROTECTION_UNAVAILABLE: "Protection temporarily unavailable",
      RANGE_NOT_SATISFIABLE: "Range not satisfiable",
      BAD_REQUEST: "Bad request",
      NOT_FOUND: "Not found",
      CSRF_INVALID: "CSRF validation failed"
    });
  }
});

// src/lib/http.js
var http_exports = {};
__export(http_exports, {
  ERROR_STATUS: () => ERROR_STATUS,
  err: () => err,
  errorResponse: () => errorResponse,
  handleError: () => handleError,
  json: () => json,
  noStoreHeaders: () => noStoreHeaders,
  protocolHeaders: () => protocolHeaders,
  sanitizeResponseHeaders: () => sanitizeResponseHeaders
});
function json(data, status2 = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status: status2,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extraHeaders
    }
  });
}
function errorResponse(code, status2, message, extra = {}) {
  return json({ error: { code, message: message || ERROR_MESSAGES[code] || code, ...extra } }, status2);
}
function err(code, message, extra = {}) {
  const e = new Error(message || ERROR_MESSAGES[code] || code);
  e.code = code;
  e.status = typeof code === "number" ? code : ERROR_STATUS[code] || 500;
  e.extra = extra;
  return e;
}
function handleError(e) {
  if (e?.code && ERROR_STATUS[e.code]) {
    return errorResponse(e.code, ERROR_STATUS[e.code], e.message, e.extra || {});
  }
  return errorResponse("PROTECTION_UNAVAILABLE", 503, "Internal error");
}
function sanitizeResponseHeaders(headers) {
  const out = new Headers();
  for (const [k, v] of headers.entries()) {
    const lk = k.toLowerCase();
    if (RESPONSE_ALLOW.has(lk)) out.set(lk, v);
  }
  out.set("x-content-type-options", "nosniff");
  out.set("referrer-policy", "no-referrer");
  return out;
}
function noStoreHeaders(extra = {}) {
  return { "cache-control": "no-store", "x-content-type-options": "nosniff", ...extra };
}
function protocolHeaders() {
  return { "x-cf-oug-protocol": PROTOCOL_VERSION, "cache-control": "no-store" };
}
var ERROR_STATUS, RESPONSE_ALLOW;
var init_http = __esm({
  "src/lib/http.js"() {
    init_types();
    ERROR_STATUS = {
      AUTH_REQUIRED: 401,
      AUTH_INVALID: 401,
      AUTH_EXPIRED: 401,
      AUTH_INVALID_SCOPE: 403,
      AUTH_RATE_LIMITED: 429,
      REPO_NOT_ALLOWED: 403,
      REPO_WRITE_FORBIDDEN: 403,
      RATE_LIMITED: 429,
      QUOTA_EXHAUSTED: 429,
      DOWNLOADS_PAUSED: 503,
      UPSTREAM_ERROR: 502,
      PROTECTION_UNAVAILABLE: 503,
      RANGE_NOT_SATISFIABLE: 416,
      BAD_REQUEST: 400,
      NOT_FOUND: 404,
      CSRF_INVALID: 403,
      PATH_FORBIDDEN: 403
    };
    RESPONSE_ALLOW = /* @__PURE__ */ new Set([
      "content-type",
      "content-length",
      "content-disposition",
      "content-range",
      "accept-ranges",
      "etag",
      "last-modified",
      "cache-control",
      "expires",
      "vary",
      "x-github-request-id"
    ]);
  }
});

// src/lib/time.js
function nowSec() {
  return Math.floor(Date.now() / 1e3);
}
function utcDay(tsSec = nowSec()) {
  return new Date(tsSec * 1e3).toISOString().slice(0, 10);
}
function claimId() {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}
var init_time = __esm({
  "src/lib/time.js"() {
  }
});

// src/data/db.js
var db_exports = {};
__export(db_exports, {
  assertGuard: () => assertGuard,
  batch: () => batch,
  bind: () => bind,
  exec: () => exec,
  guard: () => guard,
  prepareStmt: () => prepareStmt,
  query: () => query,
  queryFirst: () => queryFirst
});
function bind(db, sql, params = []) {
  return db.prepare(sql).bind(...params);
}
function guard(predicateSql, params = []) {
  return bind(null, `INSERT INTO tx_guard (v) SELECT 1 WHERE NOT ( ${predicateSql} )`, params);
}
function assertGuard(predicateSql, params = []) {
  return { __guard: true, sql: `INSERT INTO tx_guard (v) SELECT 1 WHERE NOT ( ${predicateSql} )`, params };
}
function prepareStmt(db, item) {
  if (item && typeof item.run === "function") return item;
  const sql = item?.sql || item?.__guard;
  if (!sql) throw new Error("Invalid SQL statement");
  return db.prepare(sql).bind(...item.params || []);
}
async function batch(db, items, ctx) {
  const stmts = items.map((s) => prepareStmt(db, s));
  try {
    const results = await db.batch(stmts);
    let rowsWritten = 0, rowsRead = 0;
    for (const r of results || []) {
      rowsWritten += Number(r?.meta?.rows_written || 0);
      rowsRead += Number(r?.meta?.rows_read || 0);
    }
    if (ctx) {
      ctx.rowsWritten = (ctx.rowsWritten || 0) + rowsWritten;
      ctx.rowsRead = (ctx.rowsRead || 0) + rowsRead;
    }
    return results;
  } catch (e) {
    if (isD1Overloaded(e)) {
      throw err("PROTECTION_UNAVAILABLE", "Protection temporarily unavailable");
    }
    throw e;
  }
}
async function query(db, sql, params = [], ctx) {
  try {
    const r = await db.prepare(sql).bind(...params).all();
    if (ctx) ctx.rowsRead = (ctx.rowsRead || 0) + Number(r?.meta?.rows_read || 0);
    return r;
  } catch (e) {
    if (isD1Overloaded(e)) throw err("PROTECTION_UNAVAILABLE", "Protection temporarily unavailable");
    throw e;
  }
}
async function queryFirst(db, sql, params = [], ctx) {
  const r = await query(db, sql, params, ctx);
  return r?.results?.[0] || null;
}
async function exec(db, sql, params = [], ctx) {
  try {
    const r = await db.prepare(sql).bind(...params).run();
    if (ctx) {
      ctx.rowsWritten = (ctx.rowsWritten || 0) + Number(r?.meta?.rows_written || 0);
      ctx.rowsRead = (ctx.rowsRead || 0) + Number(r?.meta?.rows_read || 0);
    }
    return r;
  } catch (e) {
    if (isD1Overloaded(e)) throw err("PROTECTION_UNAVAILABLE", "Protection temporarily unavailable");
    throw e;
  }
}
var init_db = __esm({
  "src/data/db.js"() {
    init_http();
    init_types();
  }
});

// src/data/budget.js
var budget_exports = {};
__export(budget_exports, {
  preWriteAuthoritativeCheck: () => preWriteAuthoritativeCheck,
  tAcquire: () => tAcquire,
  tAdminWrite: () => tAdminWrite,
  tCleanup: () => tCleanup,
  tEntry: () => tEntry,
  tFinal: () => tFinal,
  tHeartbeat: () => tHeartbeat,
  tTierC: () => tTierC,
  tUpgrade: () => tUpgrade,
  tZombie: () => tZombie
});
function upsertQuota(ipDay, ipHour, expDay, expHour, jti, scope, expTok, now, claim, leaseDay) {
  return [
    {
      sql: `INSERT INTO ip_quota (key,count,expires_at,last_claim_id) VALUES (?,1,?,?)
            ON CONFLICT(key) DO UPDATE SET
              count = CASE WHEN expires_at <= ? THEN 1 ELSE count + 1 END,
              expires_at = CASE WHEN expires_at <= ? THEN ? ELSE expires_at END,
              last_claim_id = ?
            WHERE (SELECT last_claim_id FROM budget_state WHERE day=?) = ?`,
      params: [ipDay, expDay, claim, now, now, expDay, claim, leaseDay, claim]
    },
    {
      sql: `INSERT INTO ip_quota (key,count,expires_at,last_claim_id) VALUES (?,1,?,?)
            ON CONFLICT(key) DO UPDATE SET
              count = CASE WHEN expires_at <= ? THEN 1 ELSE count + 1 END,
              expires_at = CASE WHEN expires_at <= ? THEN ? ELSE expires_at END,
              last_claim_id = ?
            WHERE (SELECT last_claim_id FROM budget_state WHERE day=?) = ?`,
      params: [ipHour, expHour, claim, now, now, expHour, claim, leaseDay, claim]
    },
    {
      sql: `INSERT INTO token_quota (jti,count,scope,expires_at,last_claim_id) VALUES (?,1,?,?,?)
            ON CONFLICT(jti) DO UPDATE SET
              count = CASE WHEN expires_at <= ? THEN 1 ELSE count + 1 END,
              expires_at = CASE WHEN expires_at <= ? THEN ? ELSE expires_at END,
              last_claim_id = ?
            WHERE (SELECT last_claim_id FROM budget_state WHERE day=?) = ?`,
      params: [jti, expTok, scope, claim, now, now, expTok, claim, leaseDay, claim]
    }
  ];
}
function upsertQuotaGuards(ipDay, ipHour, jti, claim) {
  return [
    `COALESCE((SELECT last_claim_id FROM ip_quota WHERE key=?),'') = ?`,
    [ipDay, claim],
    `COALESCE((SELECT last_claim_id FROM ip_quota WHERE key=?),'') = ?`,
    [ipHour, claim],
    `COALESCE((SELECT last_claim_id FROM token_quota WHERE jti=?),'') = ?`,
    [jti, claim]
  ];
}
function guardFrom(pairs) {
  return {
    predicate: pairs.map(([p]) => `(${p})`).join(" AND "),
    params: pairs.flatMap(([, params]) => params)
  };
}
function ledgerStatements(writeDay, w, claim, terminal, claimParam = "?") {
  const headroom = terminal ? "" : ` + ${SETTLE_W_MAX} * (SELECT COUNT(*) FROM download_leases WHERE state='active')`;
  return [
    { sql: "INSERT INTO d1_write_ledger (day) VALUES (?) ON CONFLICT(day) DO NOTHING", params: [writeDay] },
    {
      sql: `UPDATE d1_write_ledger
            SET rows_estimated = rows_estimated + ${w}, last_claim_id = ?
            WHERE day = ? AND rows_estimated + ${w}${headroom}
              <= (SELECT d1_daily_write_budget FROM settings WHERE id=1)`,
      params: [claim, writeDay]
    }
  ];
}
async function preWriteAuthoritativeCheck(env, ctx, { leaseDay, writeDay, pathW, isDownload }) {
  const s = await queryFirst(env.DB, "SELECT circuit_open, downloads_paused, worker_daily_request_cap, d1_daily_write_budget FROM settings WHERE id=1", [], ctx);
  if (!s) throw err("PROTECTION_UNAVAILABLE", "Settings missing");
  if (s.circuit_open === 1) throw err("PROTECTION_UNAVAILABLE", "Circuit open");
  if (isDownload && s.downloads_paused === 1) throw err("DOWNLOADS_PAUSED", "Downloads paused");
  const b = await queryFirst(env.DB, "SELECT requests FROM budget_state WHERE day=?", [leaseDay], ctx);
  if ((b?.requests || 0) >= s.worker_daily_request_cap) throw err("RATE_LIMITED", "Request budget exhausted");
  const l = await queryFirst(env.DB, "SELECT rows_estimated FROM d1_write_ledger WHERE day=?", [writeDay], ctx);
  if ((l?.rows_estimated || 0) + pathW > s.d1_daily_write_budget) throw err("QUOTA_EXHAUSTED", "Write budget exhausted");
  return s;
}
async function tEntry(env, ctx, {
  leaseDay,
  writeDay,
  pathW = W.ENTRY_PUBLIC,
  quotaMode = "none",
  ipDay,
  ipHour,
  headKey,
  jti,
  scope,
  expDay,
  expHour,
  expTok,
  now,
  authIpHourCap,
  authIpDayCap,
  isDownload = false
}) {
  await preWriteAuthoritativeCheck(env, ctx, { leaseDay, writeDay, pathW, isDownload });
  const claim = claimId();
  const stmts = [
    ...ledgerStatements(writeDay, pathW, claim, false),
    { sql: "INSERT INTO budget_state (day) VALUES (?) ON CONFLICT(day) DO NOTHING", params: [leaseDay] },
    {
      sql: `UPDATE budget_state
            SET requests = requests + 1, last_claim_id = ?
            WHERE day = ?
              AND requests < (SELECT worker_daily_request_cap FROM settings WHERE id=1)
              AND (SELECT circuit_open FROM settings WHERE id=1) = 0`,
      params: [claim, leaseDay]
    }
  ];
  const guardParts = [
    `EXISTS (SELECT 1 FROM d1_write_ledger WHERE day=? AND last_claim_id=?)`,
    [writeDay, claim],
    `EXISTS (SELECT 1 FROM budget_state WHERE day=? AND last_claim_id=?)`,
    [leaseDay, claim]
  ];
  if (quotaMode === "head") {
    stmts.push(
      {
        sql: `INSERT INTO ip_quota (key,count,expires_at,last_claim_id) VALUES (?,1,?,?)
              ON CONFLICT(key) DO UPDATE SET
                count=CASE WHEN expires_at<=? THEN 1 ELSE count+1 END,
                expires_at=CASE WHEN expires_at<=? THEN ? ELSE expires_at END,
                last_claim_id=?`,
        params: [headKey, expHour, claim, now, now, expHour, claim]
      },
      {
        sql: `INSERT INTO ip_quota (key,count,expires_at,last_claim_id) VALUES (?,1,?,?)
              ON CONFLICT(key) DO UPDATE SET
                count=CASE WHEN expires_at<=? THEN 1 ELSE count+1 END,
                expires_at=CASE WHEN expires_at<=? THEN ? ELSE expires_at END,
                last_claim_id=?`,
        params: [ipDay, expDay, claim, now, now, expDay, claim]
      },
      {
        sql: `INSERT INTO ip_quota (key,count,expires_at,last_claim_id) VALUES (?,1,?,?)
              ON CONFLICT(key) DO UPDATE SET
                count=CASE WHEN expires_at<=? THEN 1 ELSE count+1 END,
                expires_at=CASE WHEN expires_at<=? THEN ? ELSE expires_at END,
                last_claim_id=?`,
        params: [ipHour, expHour, claim, now, now, expHour, claim]
      },
      {
        sql: `INSERT INTO token_quota (jti,count,scope,expires_at,last_claim_id) VALUES (?,1,?,?,?)
              ON CONFLICT(jti) DO UPDATE SET
                count=CASE WHEN expires_at<=? THEN 1 ELSE count+1 END,
                expires_at=CASE WHEN expires_at<=? THEN ? ELSE expires_at END,
                last_claim_id=?`,
        params: [jti, expTok, scope, claim, now, now, expTok, claim]
      }
    );
    guardParts.push(
      `COALESCE((SELECT last_claim_id FROM ip_quota WHERE key=?),'')=?`,
      [headKey, claim],
      `COALESCE((SELECT last_claim_id FROM ip_quota WHERE key=?),'')=?`,
      [ipDay, claim],
      `COALESCE((SELECT last_claim_id FROM ip_quota WHERE key=?),'')=?`,
      [ipHour, claim],
      `COALESCE((SELECT last_claim_id FROM token_quota WHERE jti=?),'')=?`,
      [jti, claim]
    );
  } else if (quotaMode === "auth") {
    const expDayP = expDay ?? now + 9e4;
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
        params: [ipDay, expDayP, claim, now, now, expDayP, claim, leaseDay, claim, now, authIpDayCap]
      },
      {
        sql: `INSERT INTO ip_quota (key,count,expires_at,last_claim_id) VALUES (?,1,?,?)
            ON CONFLICT(key) DO UPDATE SET
              count=CASE WHEN expires_at<=? THEN 1 ELSE count+1 END,
              expires_at=CASE WHEN expires_at<=? THEN ? ELSE expires_at END,
              last_claim_id=?
            WHERE (SELECT last_claim_id FROM budget_state WHERE day=?) = ?
              AND (CASE WHEN ip_quota.expires_at <= ? THEN 1 ELSE ip_quota.count END) < ?`,
        params: [ipHour, expHourP, claim, now, now, expHourP, claim, leaseDay, claim, now, authIpHourCap]
      }
    );
    guardParts.push(
      `COALESCE((SELECT last_claim_id FROM ip_quota WHERE key=?),'')=?`,
      [ipDay, claim],
      `COALESCE((SELECT last_claim_id FROM ip_quota WHERE key=?),'')=?`,
      [ipHour, claim]
    );
  }
  const predicate = guardParts.filter((_, i) => i % 2 === 0).map((p) => `(${p})`).join(" AND ");
  const params = guardParts.filter((_, i) => i % 2 === 1).flat();
  stmts.push(assertGuard(predicate, params));
  await batch(env.DB, stmts, ctx);
  return { claim };
}
async function tAcquire(env, ctx, {
  leaseDay,
  writeDay,
  leaseId,
  ip,
  scope,
  reserveBytes,
  contentLength,
  jti,
  ipDay,
  ipHour,
  expDay,
  expHour,
  expTok,
  now
}) {
  const claim = claimId();
  const stmts = [
    ...ledgerStatements(writeDay, W.ACQUIRE, claim, false, "?"),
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
      params: [reserveBytes, claim, leaseDay, reserveBytes, ipDay, now, ipHour, now, jti, now]
    },
    {
      sql: `INSERT INTO download_leases (lease_id,day,ip,scope,reserved_bytes,content_length,state,lease_version,started_at,heartbeat_at,last_claim_id)
            SELECT ?,?,?,?,?,?,'active',0,?,?,?
            WHERE (SELECT last_claim_id FROM budget_state WHERE day=?) = ?`,
      params: [leaseId, leaseDay, ip, scope, reserveBytes, contentLength, now, now, claim, leaseDay, claim]
    },
    ...upsertQuota(ipDay, ipHour, expDay, expHour, jti, scope, expTok, now, claim, leaseDay)
  ];
  const qg = upsertQuotaGuards(ipDay, ipHour, jti, claim);
  const predicate = [
    `EXISTS (SELECT 1 FROM d1_write_ledger WHERE day=? AND last_claim_id=?)`,
    `EXISTS (SELECT 1 FROM budget_state WHERE day=? AND last_claim_id=?)`,
    `EXISTS (SELECT 1 FROM download_leases WHERE lease_id=? AND last_claim_id=? AND state='active')`,
    ...qg.filter((_, i) => i % 2 === 0).map((p) => `(${p})`)
  ].join(" AND ");
  const params = [
    writeDay,
    claim,
    leaseDay,
    claim,
    leaseId,
    claim,
    ...qg.filter((_, i) => i % 2 === 1).flat()
  ];
  stmts.push(assertGuard(predicate, params));
  await batch(env.DB, stmts, ctx);
  return { leaseId, claim };
}
async function tHeartbeat(env, ctx, {
  lease,
  writeDay,
  delta,
  topup,
  base,
  now,
  zombieCutoff,
  circuitOpenCheck = true
}) {
  const claim = claimId();
  const pLease = [
    `lease_id=?`,
    `state='active'`,
    `reserved_bytes >= ?`,
    `heartbeat_at >= ?`,
    `last_claim_id != ?`,
    `accounted_bytes = ?`,
    `reserved_bytes = ?`,
    `total_accounted_bytes = ?`,
    `lease_version = ?`,
    `(? = 0 OR (content_length IS NULL AND ? <= (SELECT unknown_size_reserve FROM settings WHERE id=1)))`,
    `(content_length IS NOT NULL OR total_accounted_bytes + ? + (reserved_bytes - ? + ?) <= (SELECT unknown_size_hard_cap FROM settings WHERE id=1))`
  ].join(" AND ");
  const pParams = [
    lease.lease_id,
    delta,
    zombieCutoff,
    claim,
    base.accounted_bytes,
    base.reserved_bytes,
    base.total_accounted_bytes,
    base.lease_version,
    topup,
    topup,
    delta,
    delta,
    topup
  ];
  const stmts = [
    ...ledgerStatements(writeDay, W.HEARTBEAT, claim, false),
    {
      sql: `UPDATE budget_state
            SET bytes_reserved = bytes_reserved - ? + ?, bytes_out = bytes_out + ?, last_claim_id = ?
            WHERE day = ? AND bytes_reserved >= ?
              AND bytes_reserved + bytes_out + ? <= (SELECT daily_byte_cap FROM settings WHERE id=1)
              ${circuitOpenCheck ? "AND (SELECT circuit_open FROM settings WHERE id=1)=0" : ""}
              AND EXISTS (SELECT 1 FROM download_leases WHERE ${pLease})`,
      params: [delta, topup, delta, claim, lease.day, delta, topup, ...pParams]
    },
    {
      sql: `UPDATE download_leases
            SET heartbeat_at=?, accounted_bytes=accounted_bytes+?,
                reserved_bytes=reserved_bytes-?+?, total_accounted_bytes=total_accounted_bytes+?,
                lease_version=lease_version+1, last_claim_id=?
            WHERE ${pLease}`,
      params: [now, delta, delta, topup, delta, claim, ...pParams]
    }
  ];
  const g = guardFrom([
    [
      `EXISTS (SELECT 1 FROM d1_write_ledger WHERE day=? AND last_claim_id=? AND rows_estimated >= ? + ${W.HEARTBEAT})`,
      [writeDay, claim, base.preRowsEstimated]
    ],
    [
      `EXISTS (SELECT 1 FROM budget_state WHERE day=? AND last_claim_id=? AND bytes_out >= ? + ?)`,
      [lease.day, claim, base.preBytesOut, delta]
    ],
    [
      `EXISTS (SELECT 1 FROM download_leases WHERE lease_id=? AND state='active' AND last_claim_id=?
               AND lease_version=? AND accounted_bytes=? AND reserved_bytes=? AND total_accounted_bytes=?)`,
      [
        lease.lease_id,
        claim,
        base.lease_version + 1,
        base.accounted_bytes + delta,
        base.reserved_bytes - delta + topup,
        base.total_accounted_bytes + delta
      ]
    ]
  ]);
  stmts.push(assertGuard(g.predicate, g.params));
  await batch(env.DB, stmts, ctx);
  return { claim };
}
async function tFinal(env, ctx, { lease, writeDay, finalDelta, reservedRemaining, now }) {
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
      params: [
        reservedRemaining,
        finalDelta,
        claim,
        lease.day,
        finalDelta,
        reservedRemaining,
        reservedRemaining,
        finalDelta,
        lease.lease_id,
        reservedRemaining
      ]
    },
    {
      sql: `UPDATE download_leases
            SET state='settled', heartbeat_at=?, lease_version=lease_version+1, last_claim_id=?
            WHERE lease_id=? AND state='active' AND reserved_bytes=?`,
      params: [now, claim, lease.lease_id, reservedRemaining]
    },
    assertGuard([
      `EXISTS (SELECT 1 FROM d1_write_ledger WHERE day=? AND last_claim_id=?)`,
      `EXISTS (SELECT 1 FROM budget_state WHERE day=? AND last_claim_id=?)`,
      `EXISTS (SELECT 1 FROM download_leases WHERE lease_id=? AND state='settled' AND last_claim_id=?)`
    ].join(" AND "), [writeDay, claim, lease.day, claim, lease.lease_id, claim])
  ];
  await batch(env.DB, stmts, ctx);
  return { claim };
}
async function tZombie(env, ctx, { lease, writeDay, now, zombieCutoff }) {
  const claim = claimId();
  const R = lease.reserved_bytes;
  const billed = Math.min(R, 262144);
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
      params: [
        R,
        billed,
        claim,
        lease.day,
        R,
        billed,
        billed,
        R,
        billed,
        R,
        lease.lease_id,
        zombieCutoff,
        R
      ]
    },
    {
      sql: `UPDATE download_leases SET state='expired', lease_version=lease_version+1, last_claim_id=?
            WHERE lease_id=? AND state='active' AND heartbeat_at < ? AND reserved_bytes=?`,
      params: [claim, lease.lease_id, zombieCutoff, R]
    },
    assertGuard([
      `EXISTS (SELECT 1 FROM d1_write_ledger WHERE day=? AND last_claim_id=?)`,
      `EXISTS (SELECT 1 FROM budget_state WHERE day=? AND last_claim_id=?)`,
      `EXISTS (SELECT 1 FROM download_leases WHERE lease_id=? AND state='expired' AND last_claim_id=?)`
    ].join(" AND "), [writeDay, claim, lease.day, claim, lease.lease_id, claim])
  ];
  await batch(env.DB, stmts, ctx);
  return { claim, billed, released: R };
}
async function tUpgrade(env, ctx, { lease, writeDay, grow, fullLength, reserveRange, now, zombieCutoff }) {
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
      params: [grow, claim, lease.day, grow, lease.lease_id, zombieCutoff, reserveRange, fullLength]
    },
    {
      sql: `UPDATE download_leases
            SET reserved_bytes=reserved_bytes+?, content_length=?, heartbeat_at=?,
                lease_version=lease_version+1, last_claim_id=?
            WHERE lease_id=? AND state='active' AND heartbeat_at >= ?
              AND reserved_bytes=? AND (content_length IS NULL OR content_length=?)
              AND (SELECT last_claim_id FROM budget_state WHERE day=?) = ?`,
      params: [grow, fullLength, now, claim, lease.lease_id, zombieCutoff, reserveRange, fullLength, lease.day, claim]
    },
    assertGuard([
      `EXISTS (SELECT 1 FROM d1_write_ledger WHERE day=? AND last_claim_id=?)`,
      `EXISTS (SELECT 1 FROM budget_state WHERE day=? AND last_claim_id=?)`,
      `EXISTS (SELECT 1 FROM download_leases WHERE lease_id=? AND state='active' AND last_claim_id=?
               AND reserved_bytes=? AND content_length=?)`
    ].join(" AND "), [writeDay, claim, lease.day, claim, lease.lease_id, claim, reserveRange + grow, fullLength])
  ];
  await batch(env.DB, stmts, ctx);
  return { claim };
}
async function tAdminWrite(env, ctx, { writeDay, w, business, predicate, params, extraStmts = [] }) {
  const claim = claimId();
  const stmts = [
    ...ledgerStatements(writeDay, w, claim, false),
    ...extraStmts,
    typeof business === "function" ? business(claim) : {
      sql: business.sql,
      params: [...business.params, claim]
    },
    assertGuard([
      `EXISTS (SELECT 1 FROM d1_write_ledger WHERE day=? AND last_claim_id=?)`,
      `(${predicate})`
    ].join(" AND "), [writeDay, claim, ...params || []])
  ];
  await batch(env.DB, stmts, ctx);
  return { claim };
}
async function tTierC(env, ctx, { writeDay, leaseDay, repoStats = [], logs = [] }) {
  const claim = claimId();
  const stmts = [
    ...ledgerStatements(writeDay, W.TIER_C, claim, false),
    {
      sql: "INSERT INTO budget_state (day) VALUES (?) ON CONFLICT(day) DO NOTHING",
      params: [leaseDay]
    }
  ];
  let counts = 0;
  if (logs.length === 0) for (const s of repoStats.slice(0, 1)) {
    stmts.push({
      sql: `INSERT INTO repo_daily_stats (day,owner,repo,requests,downloads,bytes_out) VALUES (?,?,?,?,?,?)
            ON CONFLICT(day,owner,repo) DO UPDATE SET
              requests=requests+excluded.requests, downloads=downloads+excluded.downloads,
              bytes_out=bytes_out+excluded.bytes_out`,
      params: [leaseDay, s.owner, s.repo, s.requests || 0, s.downloads || 0, s.bytes_out || 0]
    });
    counts++;
  }
  for (const l of logs.slice(0, 1)) {
    stmts.push({
      sql: `INSERT INTO access_logs (ts,kind,owner,repo,status,bytes_out,reason,ip_hash)
            VALUES (?,?,?,?,?,?,?,?)`,
      params: [l.ts, l.kind, l.owner || null, l.repo || null, l.status, l.bytes_out || 0, l.reason || null, l.ip_hash || null]
    });
    counts++;
  }
  stmts.push(assertGuard(
    "EXISTS (SELECT 1 FROM d1_write_ledger WHERE day=? AND last_claim_id=?)",
    [writeDay, claim]
  ));
  await batch(env.DB, stmts, ctx);
  return { claim, rows: counts };
}
async function tCleanup(env, ctx, { writeDay, now, zombieCutoff, windowCap }) {
  const active = await query(
    env.DB,
    `SELECT * FROM download_leases WHERE state='active' AND heartbeat_at < ? LIMIT 20`,
    [zombieCutoff],
    ctx
  );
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
    { sql: `DELETE FROM download_leases WHERE state != 'active' LIMIT 100`, params: [] }
  ];
  const w = W.CLEANUP_BASE + 4 * Math.min(100, 10);
  const stmts = [
    ...ledgerStatements(writeDay, w, claim, false),
    ...delStmts,
    assertGuard("EXISTS (SELECT 1 FROM d1_write_ledger WHERE day=? AND last_claim_id=?)", [writeDay, claim])
  ];
  await batch(env.DB, stmts, ctx);
  return { zombies, claim };
}
var init_budget = __esm({
  "src/data/budget.js"() {
    init_types();
    init_time();
    init_http();
    init_db();
  }
});

// src/index.js
init_types();

// src/config.js
init_types();
var DEFAULT_SETTINGS = Object.freeze({
  id: 1,
  protocol_version: PROTOCOL_VERSION,
  api_version: API_VERSION,
  downloads_paused: 0,
  circuit_open: 0,
  circuit_reason: null,
  worker_daily_request_cap: 2e4,
  daily_download_cap: 5e3,
  daily_byte_cap: 5368709120,
  d1_daily_write_budget: 5e4,
  d1_daily_read_budget: 4e6,
  heartbeat_window_byte_cap: 262144,
  unknown_size_reserve: 33554432,
  unknown_size_hard_cap: 536870912,
  git_post_body_max_bytes: 1048576,
  warn_ratio: 0.7,
  per_ip_hour_cap: 120,
  per_ip_day_cap: 600,
  head_ip_hour_cap: 60,
  per_token_day_cap: 40,
  max_concurrent_downloads: 3,
  auth_ip_hour_cap: 20,
  auth_ip_day_cap: 100,
  whitelist_cache_ttl_ms: 1e4,
  settings_cache_ttl_ms: 1e4,
  heartbeat_interval_ms: 15e3,
  lease_heartbeat_ttl_ms: 6e4,
  cache_release_attachments: 0,
  cache_max_bytes: 33554432,
  updated_at: 0,
  last_claim_id: null
});
function getEnv(env) {
  return {
    DB: env?.DB,
    TOKEN_SECRET: env?.TOKEN_SECRET || "",
    SESSION_SECRET: env?.SESSION_SECRET || "",
    IP_HASH_SECRET: env?.IP_HASH_SECRET || "",
    GITHUB_TOKEN: env?.GITHUB_TOKEN || "",
    CACHE: env?.CACHE || null
  };
}
function createIsolateCache() {
  const store = /* @__PURE__ */ new Map();
  return {
    get(key, now = Date.now()) {
      const item = store.get(key);
      if (!item || item.exp <= now) {
        store.delete(key);
        return null;
      }
      return item.value;
    },
    set(key, value, ttlMs, now = Date.now()) {
      store.set(key, { value, exp: now + ttlMs });
      if (store.size > 256) {
        for (const [k, v] of store) if (v.exp <= now) store.delete(k);
        if (store.size > 256) store.delete(store.keys().next().value);
      }
    },
    delete(key) {
      store.delete(key);
    },
    keys() {
      return [...store.keys()];
    },
    clear() {
      store.clear();
    }
  };
}

// src/index.js
init_http();
init_time();

// src/lib/ip.js
function clientIp(request) {
  const ip = request.headers.get("cf-connecting-ip");
  if (ip && /^[0-9a-fA-F:.]+$/.test(ip)) return ip.trim();
  return "unknown";
}

// src/lib/crypto.js
var enc = new TextEncoder();
var dec = new TextDecoder();
function b64u(bytes) {
  const bin = typeof bytes === "string" ? enc.encode(bytes) : bytes;
  let s = "";
  for (const b of bin) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function unb64u(str) {
  if (!/^[A-Za-z0-9_-]*$/.test(str)) throw new Error("invalid base64url");
  let s = str.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function constantTimeEqual(a, b) {
  const x = enc.encode(String(a));
  const y = enc.encode(String(b));
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}
async function hmacKey(secret, usages = ["sign", "verify"]) {
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, usages);
}
async function hmacHex(secret, data) {
  const key = await hmacKey(secret, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(data));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("");
}
async function issueToken(secret, scope, ttlSec = 900, nowSec2 = Math.floor(Date.now() / 1e3)) {
  const raw = new Uint8Array(16);
  crypto.getRandomValues(raw);
  const payload = {
    v: 1,
    iat: nowSec2,
    exp: nowSec2 + ttlSec,
    scope,
    jti: b64u(raw)
  };
  const body = b64u(JSON.stringify(payload));
  const sig = b64u(unb64u(await hmacHex(secret, body)));
  return { token: `${body}.${sig}`, payload };
}
async function verifyToken(secret, token, nowSec2 = Math.floor(Date.now() / 1e3)) {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  const expected = b64u(unb64u(await hmacHex(secret, body)));
  if (!constantTimeEqual(sig, expected)) return null;
  try {
    const payload = JSON.parse(dec.decode(unb64u(body)));
    if (payload.v !== 1 || !payload.scope || !payload.jti) return null;
    if (typeof payload.exp !== "number" || payload.exp <= nowSec2) return null;
    return payload;
  } catch {
    return null;
  }
}
var PBKDF2_ITERATIONS = 1e5;
async function hashPassword(password, iterations = PBKDF2_ITERATIONS) {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    key,
    256
  );
  return `pbkdf2$${iterations}$${b64u(salt)}$${b64u(new Uint8Array(bits))}`;
}
async function verifyPassword(password, stored) {
  if (!stored || typeof stored !== "string") return false;
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 1e3 || iterations > 1e6) return false;
  let salt, expected;
  try {
    salt = unb64u(parts[2]);
    expected = unb64u(parts[3]);
  } catch {
    return false;
  }
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = new Uint8Array(await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    key,
    256
  ));
  return constantTimeEqual(b64u(bits), b64u(expected));
}
var SESSION_COOKIE = "__Host-cf_oug_session";
var CSRF_COOKIE = "__Host-cf_oug_csrf";
async function signSession(secret, epoch, exp, csrf) {
  const body = b64u(JSON.stringify({ epoch, exp, csrf, v: 1 }));
  const sig = b64u(unb64u(await hmacHex(secret, `session:${body}`)));
  return `${body}.${sig}`;
}
async function verifySession(secret, cookie, nowSec2 = Math.floor(Date.now() / 1e3)) {
  if (!cookie || !cookie.includes(".")) return null;
  const [body, sig] = cookie.split(".");
  const expected = b64u(unb64u(await hmacHex(secret, `session:${body}`)));
  if (!constantTimeEqual(sig, expected)) return null;
  try {
    const payload = JSON.parse(dec.decode(unb64u(body)));
    if (payload.v !== 1 || typeof payload.exp !== "number" || payload.exp <= nowSec2) return null;
    if (typeof payload.epoch !== "number" || typeof payload.csrf !== "string") return null;
    return payload;
  } catch {
    return null;
  }
}
function parseCookies(request) {
  const out = {};
  for (const part of (request.headers.get("cookie") || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}
async function hashIp(secret, ip) {
  return (await hmacHex(secret || "ip-hash-fallback", ip)).slice(0, 32);
}
function checkOrigin(request) {
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return false;
  if (origin) {
    const url = new URL(request.url);
    if (origin !== url.origin) return false;
  }
  return true;
}
async function checkCsrf(request, expectedToken) {
  if (!checkOrigin(request)) return false;
  const cookies = parseCookies(request);
  const cookieVal = cookies[CSRF_COOKIE];
  const headerVal = request.headers.get("x-csrf-token") || cookies["csrf_form"];
  if (!expectedToken || !cookieVal || !headerVal) return false;
  return constantTimeEqual(cookieVal, expectedToken) && constantTimeEqual(headerVal, expectedToken);
}
async function issueCsrfToken() {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return b64u(b);
}

// src/lib/path.js
init_http();
var RESIDUAL_PERCENT = /%[0-9A-Fa-f]{2}/;
var CONTROL = /[\x00-\x1f\x7f]/;
function validateSegment(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 1024) {
    throw err("BAD_REQUEST", "Invalid path segment");
  }
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw err("BAD_REQUEST", "Invalid percent encoding");
  }
  if (decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\") || CONTROL.test(decoded) || decoded.includes("\u202E")) {
    throw err("PATH_FORBIDDEN", "Unsafe path segment");
  }
  if (RESIDUAL_PERCENT.test(decoded)) {
    throw err("BAD_REQUEST", "Literal percent in asset name not supported");
  }
  return encodeURIComponent(decoded);
}
function validateOwnerRepo(owner, repo) {
  const ok = /^[A-Za-z0-9._-]+$/.test(owner || "") && /^[A-Za-z0-9._-]+$/.test(repo || "");
  if (!ok || owner.length > 100 || repo.length > 100 || owner === "." || owner === ".." || repo === "." || repo === "..") {
    throw err("BAD_REQUEST", "Invalid owner or repo");
  }
  return { owner: owner.toLowerCase(), repo: repo.toLowerCase() };
}
function decodeB64uRef(str) {
  if (!str || !/^[A-Za-z0-9_-]+$/.test(str)) throw err("BAD_REQUEST", "Invalid base64url ref");
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(unb64u(str));
  } catch {
    throw err("BAD_REQUEST", "Invalid base64url ref encoding");
  }
  if (text.length === 0 || text.startsWith("/") || text.endsWith("/") || text.includes("//")) {
    throw err("BAD_REQUEST", "Invalid ref path");
  }
  const segments = text.split("/");
  return segments.map((s) => validateSegment(s)).join("/");
}
function encodeB64uRef(decodedRef) {
  const bytes = new TextEncoder().encode(decodedRef);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function buildDownloadUrl(owner, repo, tag, asset) {
  return `/v1/download/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/download/${encodeB64uRef(tag)}/${encodeURIComponent(asset)}`;
}
function scopeForAsset(owner, repo, tag, asset) {
  return `asset:${owner}/${repo}/${tag}/${asset}`;
}
function scopeForRepo(owner, repo) {
  return `repo:${owner}/${repo}`;
}

// src/data/settings.js
init_db();
function createSettingsStore(env) {
  const cache = createIsolateCache();
  return {
    cache,
    async settings(ctx, { fresh = false } = {}) {
      const now = Date.now();
      if (!fresh) {
        const hit = cache.get("settings", now);
        if (hit) return hit;
      }
      const row = await queryFirst(env.DB, "SELECT * FROM settings WHERE id=1", [], ctx);
      const value = { ...DEFAULT_SETTINGS, ...row || {} };
      cache.set("settings", value, value.settings_cache_ttl_ms || 1e4, now);
      return value;
    },
    async isRepoAllowed(owner, repo, ctx, { fresh = false } = {}) {
      const now = Date.now();
      const key = `repo:${owner.toLowerCase()}/${repo.toLowerCase()}`;
      if (!fresh) {
        const hit = cache.get(key, now);
        if (hit !== null && hit !== void 0) return hit;
      }
      const row = await queryFirst(
        env.DB,
        "SELECT enabled FROM repos WHERE owner=? AND repo=?",
        [owner.toLowerCase(), repo.toLowerCase()],
        ctx
      );
      const ok = !!(row && row.enabled === 1);
      cache.set(key, ok, 1e4, now);
      return ok;
    },
    async whitelist(ctx) {
      const res = await query(env.DB, "SELECT owner, repo FROM repos WHERE enabled=1 LIMIT 1000", [], ctx);
      return res.results || [];
    },
    invalidate() {
      cache.delete("settings");
      for (const k of cache.keys()) if (k.startsWith("repo:")) cache.delete(k);
    }
  };
}

// src/data/logs.js
init_budget();
function createLogger(env) {
  const acc = {
    repoStats: /* @__PURE__ */ new Map(),
    // key `${day}|${owner}|${repo}`
    logs: [],
    rowsRead: 0,
    rowsWritten: 0
  };
  return {
    record(ctx) {
      if (ctx?.rowsRead) acc.rowsRead += ctx.rowsRead;
      if (ctx?.rowsWritten) acc.rowsWritten += ctx.rowsWritten;
    },
    stat(day, owner, repo, kind, bytes = 0) {
      const key = `${day}|${owner}|${repo}`;
      const cur = acc.repoStats.get(key) || { day, owner, repo, requests: 0, downloads: 0, bytes_out: 0 };
      cur.requests++;
      if (kind === "download") cur.downloads++;
      cur.bytes_out += bytes;
      acc.repoStats.set(key, cur);
      if (acc.repoStats.size > 50) acc.repoStats.delete(acc.repoStats.keys().next().value);
    },
    log(ts, kind, status2, { owner = null, repo = null, bytes_out = 0, reason = null, ip = null } = {}) {
      acc.logs.push({ ts, kind, owner, repo, status: status2, bytes_out, reason, ip_hash: ip ? null : null, _ip: ip });
      if (acc.logs.length > 20) acc.logs.shift();
    },
    async flush(writeDay, leaseDay, now, zombieCutoff, windowCap, ctx) {
      if (acc.logs.length === 0 && acc.repoStats.size === 0) return;
      const repoStats = [...acc.repoStats.values()].slice(0, 1);
      const logs = acc.logs.slice(0, 2);
      for (const l of logs) {
        if (l._ip) l.ip_hash = await hashIp(env.secrets.IP_HASH_SECRET, l._ip);
        delete l._ip;
      }
      try {
        await tTierC(env, ctx, { writeDay, leaseDay, repoStats: [...acc.repoStats.values()].slice(0, 1), logs: [] });
        await tTierC(env, ctx, { writeDay, leaseDay, repoStats: [], logs: acc.logs.slice(0, 1) });
        acc.repoStats.clear();
        acc.logs = [];
      } catch {
      }
      try {
        await tCleanup(env, ctx, { writeDay, now, zombieCutoff, windowCap });
      } catch {
      }
    },
    counters() {
      return { rowsRead: acc.rowsRead, rowsWritten: acc.rowsWritten };
    }
  };
}

// src/index.js
init_budget();

// src/auth/client.js
init_http();
async function issueClientToken(env, scope, nowSec2) {
  const s = String(scope || "").trim();
  let ttl = 900;
  if (s === "update") ttl = 300;
  else if (s.startsWith("repo:") || s.startsWith("asset:")) ttl = 900;
  else throw err("AUTH_INVALID_SCOPE", "Invalid scope");
  if (s === "update") return issueToken(env.secrets.TOKEN_SECRET, s, ttl, nowSec2);
  if (s === "repo:" || s === "asset:") throw err("AUTH_INVALID_SCOPE", "Invalid scope");
  const rest = s.split(":").slice(1).join(":");
  const segs = rest.split("/").filter(Boolean);
  const owner = segs[0], repo = segs[1];
  if (!owner || !repo || segs.length < (s.startsWith("asset:") ? 4 : 2)) {
    throw err("AUTH_INVALID_SCOPE", "Invalid scope");
  }
  const ok = await env.settingsStore.isRepoAllowed(owner, repo, env.ctx);
  if (!ok) throw err("REPO_NOT_ALLOWED", "Repository not allowed");
  return issueToken(env.secrets.TOKEN_SECRET, s, ttl, nowSec2);
}
async function requireBearer(env, request, expectedScope, nowSec2) {
  const h = request.headers.get("authorization") || "";
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  if (!m) throw err("AUTH_REQUIRED", "Bearer token required");
  const payload = await verifyToken(env.secrets.TOKEN_SECRET, m[1], nowSec2);
  if (!payload) throw err("AUTH_INVALID", "Invalid or expired token");
  if (expectedScope && payload.scope !== expectedScope && !(payload.scope === "update" && expectedScope.startsWith("repo:"))) {
    throw err("AUTH_INVALID_SCOPE", "Token scope mismatch");
  }
  return payload;
}

// src/protocol/status.js
init_http();
init_types();
function healthz() {
  return new Response("ok", { status: 200, headers: { "content-type": "text/plain", "cache-control": "no-store" } });
}
async function status(env, ctx) {
  const s = await env.settingsStore.settings(ctx);
  return json({
    protocol_version: PROTOCOL_VERSION,
    api_version: API_VERSION,
    downloads_paused: s.downloads_paused === 1,
    circuit_open: s.circuit_open === 1,
    server_time: Math.floor(Date.now() / 1e3)
  }, 200, protocolHeaders());
}

// src/protocol/update.js
init_http();
init_db();
init_http();
init_types();
async function handleUpdate(env, ctx, request) {
  const url = new URL(request.url);
  const owner = url.searchParams.get("owner") || "";
  const repo = url.searchParams.get("repo") || "";
  const channel = url.searchParams.get("channel") || "stable";
  if (!owner || !repo) throw err("BAD_REQUEST", "owner and repo required");
  const allowed = await env.settingsStore.isRepoAllowed(owner, repo, ctx);
  if (!allowed) throw err("REPO_NOT_ALLOWED", "Repository not in whitelist");
  const row = await queryFirst(
    env.DB,
    `SELECT * FROM release_manifest WHERE owner=? AND repo=? AND channel=? AND enabled=1 LIMIT 1`,
    [owner.toLowerCase(), repo.toLowerCase(), channel],
    ctx
  );
  if (!row) throw err("NOT_FOUND", "No release manifest");
  if (!/^[a-f0-9]{64}$/.test(row.sha256)) throw err("UPSTREAM_ERROR", "Invalid sha256 in manifest");
  return json({
    protocol_version: PROTOCOL_VERSION,
    version: row.version,
    versionCode: row.version_code,
    downloadUrl: buildDownloadUrl(row.owner, row.repo, row.tag, row.asset_name),
    sha256: row.sha256,
    mandatory: row.mandatory === 1,
    releaseNotes: row.release_notes || ""
  }, 200, protocolHeaders());
}

// src/proxy/whitelist.js
init_http();
async function requireRepo(env, ctx, owner, repo) {
  const ok = await env.settingsStore.isRepoAllowed(owner, repo, ctx);
  if (!ok) throw err("REPO_NOT_ALLOWED", "Repository not in whitelist");
  return { owner, repo };
}
function verifyReadonlyGit(request) {
  const url = new URL(request.url);
  const service = url.searchParams.get("service");
  if (service && service !== "git-upload-pack") throw err("REPO_WRITE_FORBIDDEN", "Only git-upload-pack allowed");
  if (/receive-pack/i.test(url.pathname) || /receive-pack/i.test(service || "")) {
    throw err("REPO_WRITE_FORBIDDEN", "Git push forbidden");
  }
  if (request.headers.get("upgrade")) throw err("REPO_WRITE_FORBIDDEN", "Upgrade forbidden");
}

// src/proxy/download.js
init_types();
init_http();
init_time();

// src/lib/range.js
function normalizeRange(rangeHeader, fullLength) {
  if (!rangeHeader || typeof fullLength !== "number" || fullLength <= 0) return { kind: "full" };
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
  if (!m) return { kind: "full" };
  const [, a, b] = m;
  if (a === "" && b === "") return { kind: "full" };
  let start, end;
  if (a === "") {
    const suffix = Number(b);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: "full" };
    start = Math.max(0, fullLength - suffix);
    end = fullLength - 1;
  } else {
    start = Number(a);
    end = b === "" ? fullLength - 1 : Math.min(Number(b), fullLength - 1);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return { kind: "full" };
  }
  if (start > end || start >= fullLength) return { kind: "unsatisfiable", fullLength };
  return { kind: "single", start, end, length: end - start + 1, fullLength };
}
function ifRangeMatches(ifRange, etag, lastModified) {
  if (!ifRange) return true;
  const v = String(ifRange).trim();
  if (v.startsWith("W/")) return false;
  if (v.startsWith('"')) return !!etag && v === String(etag).trim();
  return !!lastModified && v === String(lastModified).trim();
}
function isWeakEtag(etag) {
  return !!etag && String(etag).trim().startsWith("W/");
}
function ifNoneMatchMatches(ifNoneMatch, etag) {
  if (!ifNoneMatch || !etag) return false;
  if (ifNoneMatch.trim() === "*") return true;
  const target = String(etag).trim();
  if (isWeakEtag(target)) return false;
  return ifNoneMatch.split(",").some((t) => {
    const s = t.trim();
    return s === target || s.startsWith("W/") && s.slice(2).trim() === target;
  });
}
function ifModifiedSinceMatches(ifModifiedSince, lastModified) {
  if (!ifModifiedSince || !lastModified) return false;
  const a = Date.parse(ifModifiedSince);
  const b = Date.parse(lastModified);
  return Number.isFinite(a) && Number.isFinite(b) && b <= a;
}
function isConditional304(request, etag, lastModified) {
  const inm = request.headers.get("if-none-match");
  const ims = request.headers.get("if-modified-since");
  return ifNoneMatchMatches(inm, etag) || ifModifiedSinceMatches(ims, lastModified);
}
function verify206ContentRange(header, expectedStart, expectedEnd, fullLength) {
  if (!header) return false;
  const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(String(header).trim());
  if (!m) return false;
  const start = Number(m[1]), end = Number(m[2]);
  const total = m[3] === "*" ? fullLength : Number(m[3]);
  return start === expectedStart && end === expectedEnd && total === fullLength;
}

// src/proxy/download.js
init_budget();

// src/proxy/upstream.js
init_types();
init_http();
var REQUEST_ALLOW = /* @__PURE__ */ new Set([
  "accept",
  "accept-encoding",
  "authorization",
  "content-type",
  "git-protocol",
  "if-none-match",
  "if-modified-since",
  "if-range",
  "range",
  "user-agent"
]);
function validateUpstreamUrl(raw, authorizedContext = null) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw err("UPSTREAM_ERROR", "Invalid upstream URL");
  }
  if (url.protocol !== "https:" || url.port !== "" || url.username || url.password) {
    throw err("UPSTREAM_ERROR", "Invalid upstream URL scheme or credentials");
  }
  if (!UPSTREAM_HOSTS.has(url.hostname)) throw err("UPSTREAM_ERROR", "Upstream host not allowed");
  if (url.hostname === "release-assets.githubusercontent.com" || url.hostname === "objects.githubusercontent.com") {
    if (!authorizedContext || authorizedContext.host !== "github.com") {
      throw err("UPSTREAM_ERROR", "Signed asset host without authorized redirect chain");
    }
  }
  return url;
}
function forwardHeaders(request, { githubToken = "", authorize = "" } = {}) {
  const h = new Headers();
  for (const [k, v] of request.headers.entries()) {
    if (REQUEST_ALLOW.has(k.toLowerCase())) h.set(k, v);
  }
  h.set("accept-encoding", "identity");
  if (!h.has("user-agent")) h.set("user-agent", "CF-OUG/1.0");
  if (authorize) {
    h.set("authorization", authorize);
  } else if (githubToken) {
    h.set("authorization", `Bearer ${githubToken}`);
  }
  return h;
}
async function upstreamFetch(request, targetUrl, env, ctx, { maxHops = 5, timeoutMs = 1e4, githubToken = "" } = {}) {
  let url = validateUpstreamUrl(targetUrl);
  let authorize = githubToken ? `Bearer ${githubToken}` : "";
  let authorizedContext = null;
  for (let hop = 0; hop <= maxHops; hop++) {
    const headers = forwardHeaders(request, { authorize });
    const resp = await fetch(url.toString(), {
      method: request.method === "HEAD" ? "HEAD" : "GET",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers.get("location");
      if (!location) throw err("UPSTREAM_ERROR", "Redirect without location");
      try {
        resp.body?.cancel();
      } catch {
      }
      const next = new URL(location, url).toString();
      authorizedContext = { host: url.hostname, path: url.pathname };
      const isAuthorizedRelease = authorizedContext.host === "github.com" && /^\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/releases\/download\//.test(authorizedContext.path);
      url = validateUpstreamUrl(next, isAuthorizedRelease ? authorizedContext : null);
      authorize = "";
      continue;
    }
    return { response: resp, finalUrl: url };
  }
  throw err("UPSTREAM_ERROR", "Too many redirects");
}
async function headPrecheck(request, targetUrl, env, ctx) {
  const headReq = new Request(targetUrl, {
    method: "HEAD",
    headers: forwardHeaders(request, { authorize: env.secrets.GITHUB_TOKEN ? `Bearer ${env.secrets.GITHUB_TOKEN}` : "" })
  });
  const { response } = await upstreamFetch(headReq, targetUrl, env, ctx, { maxHops: 5, timeoutMs: 1e4 });
  if (response.status !== 200) {
    try {
      response.body?.cancel();
    } catch {
    }
    throw err("UPSTREAM_ERROR", `Upstream HEAD status ${response.status}`);
  }
  const cl = response.headers.get("content-length");
  const fullLength = cl ? Number(cl) : null;
  if (fullLength === null || !Number.isSafeInteger(fullLength) || fullLength < 0) {
    throw err("UPSTREAM_ERROR", "Missing or invalid Content-Length");
  }
  return {
    fullLength,
    etag: response.headers.get("etag"),
    lastModified: response.headers.get("last-modified"),
    acceptRanges: response.headers.get("accept-ranges")
  };
}

// src/cache/cache.js
init_http();
function getCache(env) {
  return env.CACHE || globalThis.caches?.default || null;
}
function cacheKey(url, owner, repo, kind) {
  return `https://cf-oug.cache/${owner.toLowerCase()}/${repo.toLowerCase()}/${kind}`;
}
async function cacheServe(env, ctx, { key, request, settings }) {
  const cache = getCache(env);
  if (!cache) return { hit: false, response: null };
  const fullReq = new Request(key, { method: "GET" });
  const full = await cache.match(fullReq);
  if (!full || full.status !== 200) return { hit: false, response: null };
  const etag = full.headers.get("etag");
  const lastModified = full.headers.get("last-modified");
  const ifRange = request.headers.get("if-range");
  const rangeHeader = request.headers.get("range");
  if (ifRange && !ifRangeMatches(ifRange, etag, lastModified)) {
    if (isConditional304(request, etag, lastModified)) {
      return { hit: true, response: new Response(null, { status: 304, headers: sanitizeResponseHeaders(full.headers) }) };
    }
    return { hit: true, response: new Response(full.body, { status: 200, headers: sanitizeResponseHeaders(full.headers) }) };
  }
  if (!rangeHeader && isConditional304(request, etag, lastModified)) {
    return { hit: true, response: new Response(null, { status: 304, headers: sanitizeResponseHeaders(full.headers) }) };
  }
  const matchReq = new Request(key, { method: "GET", headers: rangeHeader ? { range: rangeHeader } : {} });
  const resp = await cache.match(matchReq);
  if (!resp) return { hit: false, response: null };
  return { hit: true, response: new Response(resp.body, { status: resp.status, headers: sanitizeResponseHeaders(resp.headers) }) };
}
async function cachePutFull(env, ctx, { key, response, settings }) {
  const cache = getCache(env);
  if (!cache || response.status !== 200 || response.method === "HEAD") return false;
  const cl = Number(response.headers.get("content-length") || 0);
  if (!cl || cl > settings.cache_max_bytes) return false;
  if (response.headers.has("set-cookie") || response.headers.has("location")) return false;
  const [clientStream, cacheStream] = response.body.tee();
  ctx.waitUntil((async () => {
    try {
      let actual = 0;
      const reader = cacheStream.getReader();
      const capped = new ReadableStream({
        async pull(controller) {
          const { value, done } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          actual += value.length;
          if (actual > settings.cache_max_bytes) {
            await reader.cancel();
            controller.close();
            return;
          }
          controller.enqueue(value);
        },
        async cancel() {
          try {
            await reader.cancel();
          } catch {
          }
        }
      });
      const toCache = new Response(capped, { status: 200, headers: response.headers });
      await cache.put(new Request(key, { method: "GET" }), toCache);
    } catch {
    }
  })());
  return clientStream;
}

// src/lib/stream.js
init_budget();
init_db();
async function streamWithLease(env, ctx, {
  upstreamBody,
  request,
  lease,
  settings,
  leaseDay,
  writeDay,
  nowSec: nowSec2,
  expectedRange,
  onComplete
}) {
  const windowCap = settings.heartbeat_window_byte_cap;
  const state = {
    lease_id: lease.lease_id,
    day: lease.day,
    reserved_bytes: lease.reserved_bytes,
    accounted_bytes: lease.accounted_bytes,
    total_accounted_bytes: lease.total_accounted_bytes,
    content_length: lease.content_length,
    lease_version: lease.lease_version
  };
  let bytesSinceHeartbeat = 0;
  let totalEmitted = 0;
  let active = true;
  let settled = false;
  let reader = null;
  let pending = null;
  async function settle() {
    if (settled) return;
    settled = true;
    active = false;
    try {
      if (bytesSinceHeartbeat > 0) await doHeartbeat(bytesSinceHeartbeat);
    } catch {
    }
    try {
      await tFinal(env, ctx, {
        lease: state,
        writeDay,
        finalDelta: bytesSinceHeartbeat,
        reservedRemaining: state.reserved_bytes,
        now: nowSec2()
      });
    } catch {
    }
    if (onComplete) onComplete({ totalEmitted, settled: true });
  }
  async function doHeartbeat(delta) {
    if (delta === 0 && state.content_length !== null) {
      return true;
    }
    const pre = await queryFirst(
      env.DB,
      "SELECT bytes_out, bytes_reserved FROM budget_state WHERE day=?",
      [leaseDay],
      ctx
    );
    const ledger = await queryFirst(
      env.DB,
      "SELECT rows_estimated FROM d1_write_ledger WHERE day=?",
      [writeDay],
      ctx
    );
    const preBytesOut = Number(pre?.bytes_out || 0);
    const preRowsEstimated = Number(ledger?.rows_estimated || 0);
    let topup = 0;
    if (state.content_length === null && state.reserved_bytes - delta < 4 * windowCap) {
      const cap = Math.min(
        settings.unknown_size_reserve,
        settings.daily_byte_cap - preBytesOut - Number(pre?.bytes_reserved || 0),
        settings.unknown_size_hard_cap - state.total_accounted_bytes - state.reserved_bytes
      );
      if (cap >= 4 * windowCap) topup = cap;
    }
    const base = {
      accounted_bytes: state.accounted_bytes,
      reserved_bytes: state.reserved_bytes,
      total_accounted_bytes: state.total_accounted_bytes,
      lease_version: state.lease_version,
      preBytesOut,
      preRowsEstimated
    };
    await tHeartbeat(env, ctx, {
      lease: state,
      writeDay,
      delta,
      topup,
      base,
      now: nowSec2(),
      zombieCutoff: nowSec2() - settings.lease_heartbeat_ttl_ms / 1e3
    });
    state.accounted_bytes = base.accounted_bytes + delta;
    state.reserved_bytes = base.reserved_bytes - delta + topup;
    state.total_accounted_bytes = base.total_accounted_bytes + delta;
    state.lease_version = base.lease_version + 1;
    bytesSinceHeartbeat = 0;
    return true;
  }
  const body = new ReadableStream({
    async pull(controller) {
      if (!active) {
        controller.close();
        return;
      }
      if (request.signal?.aborted) {
        await settle();
        controller.close();
        return;
      }
      try {
        if (bytesSinceHeartbeat >= windowCap) {
          await doHeartbeat(bytesSinceHeartbeat);
        }
        if (!pending) {
          if (!reader) reader = upstreamBody.getReader();
          const { value, done } = await reader.read();
          if (done) {
            await settle();
            controller.close();
            return;
          }
          pending = value instanceof Uint8Array ? value : new Uint8Array(value);
        }
        const roomWindow = windowCap - bytesSinceHeartbeat;
        const roomReserve = state.reserved_bytes - bytesSinceHeartbeat;
        const maxLen = Math.min(roomWindow, roomReserve);
        if (maxLen <= 0) {
          await doHeartbeat(bytesSinceHeartbeat);
          controller.error(new Error("Lease reserve exhausted"));
          return;
        }
        let chunk = pending;
        if (chunk.length > maxLen) {
          pending = chunk.subarray(maxLen);
          chunk = chunk.subarray(0, maxLen);
        } else {
          pending = null;
        }
        bytesSinceHeartbeat += chunk.length;
        totalEmitted += chunk.length;
        controller.enqueue(chunk);
        if (bytesSinceHeartbeat >= windowCap) await doHeartbeat(bytesSinceHeartbeat);
      } catch (e) {
        active = false;
        try {
          await reader?.cancel();
        } catch {
        }
        try {
          await settle();
        } catch {
        }
        controller.error(e);
      }
    },
    async cancel() {
      active = false;
      try {
        await reader?.cancel();
      } catch {
      }
      try {
        await settle();
      } catch {
      }
    }
  });
  return { body, settle };
}
async function ensureFullBodyReserve(env, ctx, { lease, settings, leaseDay, writeDay, fullLength, nowSec: nowSec2 }) {
  const grow = fullLength - lease.reserved_bytes;
  if (grow <= 0) return lease;
  await tUpgrade(env, ctx, {
    lease,
    writeDay,
    grow,
    fullLength,
    reserveRange: lease.reserved_bytes,
    now: nowSec2(),
    zombieCutoff: nowSec2() - settings.lease_heartbeat_ttl_ms / 1e3
  });
  return { ...lease, reserved_bytes: fullLength, content_length: fullLength, lease_version: lease.lease_version + 1 };
}

// src/proxy/download.js
async function handleDownload(env, ctx, {
  request,
  owner,
  repo,
  scope,
  targetUrl,
  cacheKind,
  fullLengthKnown = true,
  allowRange = true,
  allowCache = true
}) {
  const settings = await env.settingsStore.settings(ctx);
  const ip = clientIp(request);
  const now = nowSeconds();
  const leaseDay = ctx.leaseDay;
  const writeDay = ctx.writeDay;
  const token = ctx.token;
  if (request.method === "HEAD") {
    await tEntry(env, ctx, {
      leaseDay,
      writeDay,
      pathW: W.ENTRY_HEAD,
      quotaMode: "head",
      ipDay: `${leaseDay}|${ip}`,
      ipHour: `${Math.floor(now / 3600)}|${ip}`,
      headKey: `${Math.floor(now / 3600)}|head|${ip}`,
      jti: token.jti,
      scope,
      expDay: now + 9e4,
      expHour: now + 7200,
      expTok: now + 3600,
      now,
      isDownload: false
    });
    const head2 = await headPrecheck(request, targetUrl, env, ctx);
    const range2 = allowRange ? normalizeRange(request.headers.get("range"), head2.fullLength) : { kind: "full" };
    if (range2.kind === "unsatisfiable") {
      return new Response(null, { status: 416, headers: { "content-range": `bytes */${head2.fullLength}` } });
    }
    const headers2 = new Headers({ "content-length": String(range2.kind === "single" ? range2.length : head2.fullLength) });
    if (range2.kind === "single") {
      headers2.set("content-range", `bytes ${range2.start}-${range2.end}/${head2.fullLength}`);
    }
    if (head2.etag) headers2.set("etag", head2.etag);
    if (head2.lastModified) headers2.set("last-modified", head2.lastModified);
    headers2.set("accept-ranges", allowRange ? "bytes" : "none");
    return new Response(null, { status: range2.kind === "single" ? 206 : 200, headers: sanitizeResponseHeaders(headers2) });
  }
  const key = cacheKey(targetUrl, owner, repo, cacheKind);
  if (allowCache) {
    const cached = await cacheServe(env, ctx, { key, request, settings });
    if (cached.hit) {
      ctx.stats.cacheHit = true;
      await tEntry(env, ctx, { leaseDay, writeDay, pathW: W.ENTRY_PUBLIC, quotaMode: "none", now, isDownload: true });
      return cached.response;
    }
  }
  let head;
  try {
    head = await headPrecheck(request, targetUrl, env, ctx);
  } catch (e) {
    await tEntry(env, ctx, { leaseDay, writeDay, pathW: W.ENTRY_PUBLIC, quotaMode: "none", now, isDownload: true });
    throw e;
  }
  const fullLength = head.fullLength;
  const range = allowRange ? normalizeRange(request.headers.get("range"), fullLength) : { kind: "full" };
  if (range.kind === "unsatisfiable") {
    await tEntry(env, ctx, { leaseDay, writeDay, pathW: W.ENTRY_PUBLIC, quotaMode: "none", now, isDownload: true });
    return new Response(null, { status: 416, headers: { "content-range": `bytes */${fullLength}` } });
  }
  if (isConditional304(request, head.etag, head.lastModified)) {
    await tEntry(env, ctx, { leaseDay, writeDay, pathW: W.ENTRY_PUBLIC, quotaMode: "none", now, isDownload: true });
    const h = new Headers();
    if (head.etag) h.set("etag", head.etag);
    if (head.lastModified) h.set("last-modified", head.lastModified);
    return new Response(null, { status: 304, headers: sanitizeResponseHeaders(h) });
  }
  await tEntry(env, ctx, { leaseDay, writeDay, pathW: W.ENTRY_PUBLIC, quotaMode: "none", now, isDownload: true });
  const reserveBytes = range.kind === "single" ? range.length : fullLength;
  const leaseId = claimId();
  await tAcquire(env, ctx, {
    leaseDay,
    writeDay,
    leaseId,
    ip,
    scope,
    reserveBytes,
    contentLength: fullLength,
    jti: token.jti,
    ipDay: `${leaseDay}|${ip}`,
    ipHour: `${Math.floor(now / 3600)}|${ip}`,
    expDay: now + 9e4,
    expHour: now + 7200,
    expTok: now + 3600,
    now
  });
  const lease = {
    lease_id: leaseId,
    day: leaseDay,
    reserved_bytes: reserveBytes,
    accounted_bytes: 0,
    total_accounted_bytes: 0,
    content_length: fullLength,
    lease_version: 0
  };
  if (allowCache) {
    const cached = await cacheServe(env, ctx, { key, request, settings });
    if (cached.hit) {
      const { tFinal: tFinal2 } = await Promise.resolve().then(() => (init_budget(), budget_exports));
      await tFinal2(env, ctx, { lease, writeDay, finalDelta: 0, reservedRemaining: reserveBytes, now });
      return cached.response;
    }
  }
  const getHeaders = new Headers(request.headers);
  if (range.kind === "single") getHeaders.set("range", `bytes=${range.start}-${range.end}`);
  const getReq = new Request(targetUrl, { method: "GET", headers: getHeaders });
  const { response: up } = await upstreamFetch(getReq, targetUrl, env, ctx);
  if (up.status === 304 || up.status === 416) {
    const { tFinal: tFinal2 } = await Promise.resolve().then(() => (init_budget(), budget_exports));
    await tFinal2(env, ctx, { lease, writeDay, finalDelta: 0, reservedRemaining: reserveBytes, now });
    return new Response(null, { status: up.status, headers: sanitizeResponseHeaders(up.headers) });
  }
  if (up.status === 206) {
    const cr = up.headers.get("content-range");
    if (!verify206ContentRange(cr, range.start, range.end, fullLength) || head.etag && up.headers.get("etag") && head.etag !== up.headers.get("etag") || head.lastModified && up.headers.get("last-modified") && head.lastModified !== up.headers.get("last-modified")) {
      const { tFinal: tFinal2 } = await Promise.resolve().then(() => (init_budget(), budget_exports));
      await tFinal2(env, ctx, { lease, writeDay, finalDelta: 0, reservedRemaining: reserveBytes, now });
      throw err("UPSTREAM_ERROR", "206 range/validator mismatch");
    }
  } else if (up.status === 200) {
    if (range.kind === "single" && allowRange) {
      await ensureFullBodyReserve(env, ctx, {
        lease: { ...lease, reserved_bytes: range.length, content_length: range.length },
        settings,
        leaseDay,
        writeDay,
        fullLength,
        nowSec: nowSeconds
      });
      lease.reserved_bytes = fullLength;
      lease.content_length = fullLength;
      lease.lease_version += 1;
    }
    if (allowCache && (cacheKind !== "release-asset" || settings.cache_release_attachments === 1)) {
      const stream = await cachePutFull(env, ctx, { key, response: up, settings });
      if (stream instanceof ReadableStream) return new Response(stream, { status: 200, headers: sanitizeResponseHeaders(up.headers) });
    }
  } else {
    const { tFinal: tFinal2 } = await Promise.resolve().then(() => (init_budget(), budget_exports));
    await tFinal2(env, ctx, { lease, writeDay, finalDelta: 0, reservedRemaining: lease.reserved_bytes, now });
    throw err("UPSTREAM_ERROR", `Upstream GET status ${up.status}`);
  }
  const { body } = await streamWithLease(env, ctx, {
    upstreamBody: up.body,
    request,
    lease,
    settings,
    leaseDay,
    writeDay,
    nowSec: nowSeconds
  });
  const headers = sanitizeResponseHeaders(up.headers);
  headers.set("cache-control", "private, no-store");
  return new Response(body, { status: up.status, headers });
}
function nowSeconds() {
  return Math.floor(Date.now() / 1e3);
}

// src/proxy/release.js
async function handleReleaseDownload(env, ctx, { request, owner, repo, b64Tag, assetRaw }) {
  await requireRepo(env, ctx, owner, repo);
  const decodedTag = decodeB64uRef(b64Tag);
  const asset = validateSegment(assetRaw);
  const scope = scopeForAsset(owner, repo, decodedTag, decodeURIComponent(asset));
  if (ctx.token.scope !== scope) {
    const { err: err2 } = await Promise.resolve().then(() => (init_http(), http_exports));
    throw err2("AUTH_INVALID_SCOPE", "Token scope mismatch");
  }
  const targetUrl = `https://github.com/${owner}/${repo}/releases/download/${decodedTag}/${asset}`;
  return handleDownload(env, ctx, {
    request,
    owner,
    repo,
    scope,
    targetUrl,
    cacheKind: "release-asset",
    fullLengthKnown: true,
    allowRange: true,
    allowCache: true
  });
}

// src/proxy/raw.js
async function handleRaw(env, ctx, { request, owner, repo, b64Ref, pathSegments }) {
  await requireRepo(env, ctx, owner, repo);
  const decodedRef = decodeB64uRef(b64Ref);
  const path = pathSegments.map((s) => validateSegment(s)).join("/");
  const scope = scopeForRepo(owner, repo);
  if (ctx.token.scope !== scope && ctx.token.scope !== "update") {
    const { err: err2 } = await Promise.resolve().then(() => (init_http(), http_exports));
    throw err2("AUTH_INVALID_SCOPE", "Token scope mismatch");
  }
  const targetUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${decodedRef}/${path}`;
  return handleDownload(env, ctx, {
    request,
    owner,
    repo,
    scope,
    targetUrl,
    cacheKind: `raw/${decodedRef}/${path}`,
    fullLengthKnown: true,
    allowRange: true,
    allowCache: true
  });
}

// src/proxy/codeload.js
async function handleCodeload(env, ctx, { request, owner, repo, refType, b64Ref, format }) {
  await requireRepo(env, ctx, owner, repo);
  if (refType !== "heads" && refType !== "tags") {
    const { err: err2 } = await Promise.resolve().then(() => (init_http(), http_exports));
    throw err2("BAD_REQUEST", "Invalid ref type");
  }
  if (format !== "zip" && format !== "tar.gz") {
    const { err: err2 } = await Promise.resolve().then(() => (init_http(), http_exports));
    throw err2("BAD_REQUEST", "Invalid archive format");
  }
  const decodedRef = decodeB64uRef(b64Ref);
  const scope = scopeForRepo(owner, repo);
  if (ctx.token.scope !== scope && ctx.token.scope !== "update") {
    const { err: err2 } = await Promise.resolve().then(() => (init_http(), http_exports));
    throw err2("AUTH_INVALID_SCOPE", "Token scope mismatch");
  }
  const targetUrl = `https://codeload.github.com/${owner}/${repo}/${format}/refs/${refType}/${decodedRef}`;
  return handleDownload(env, ctx, {
    request,
    owner,
    repo,
    scope,
    targetUrl,
    cacheKind: `archive/${refType}/${decodedRef}/${format}`,
    fullLengthKnown: true,
    allowRange: false,
    allowCache: true
  });
}

// src/proxy/git.js
init_types();
init_http();
init_time();
init_budget();
async function handleGit(env, ctx, { request, owner, repo }) {
  await requireRepo(env, ctx, owner, repo);
  verifyReadonlyGit(request);
  const settings = await env.settingsStore.settings(ctx);
  const ip = clientIp(request);
  const now = Math.floor(Date.now() / 1e3);
  const leaseDay = ctx.leaseDay;
  const writeDay = ctx.writeDay;
  const scope = scopeForRepo(owner, repo);
  if (ctx.token.scope !== scope && ctx.token.scope !== "update") throw err("AUTH_INVALID_SCOPE", "Token scope mismatch");
  let bodyForUpstream = null;
  if (request.method === "POST") {
    const max = settings.git_post_body_max_bytes;
    const reader = request.body.getReader();
    const parts = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > max) {
        await reader.cancel();
        throw err("BAD_REQUEST", "Git POST body too large");
      }
      parts.push(value);
    }
    bodyForUpstream = new Uint8Array(total);
    let off = 0;
    for (const p of parts) {
      bodyForUpstream.set(p, off);
      off += p.length;
    }
  }
  await tEntry(env, ctx, { leaseDay, writeDay, pathW: W.ENTRY_PUBLIC, quotaMode: "none", now, isDownload: true });
  const b = await env.DB.prepare("SELECT bytes_out, bytes_reserved, daily_byte_cap FROM budget_state, settings WHERE budget_state.day=? AND settings.id=1").bind(leaseDay).first();
  const remaining = Math.max(0, Number(b?.daily_byte_cap || settings.daily_byte_cap) - Number(b?.bytes_out || 0) - Number(b?.bytes_reserved || 0));
  const reserveBytes = Math.min(settings.unknown_size_reserve, remaining);
  if (reserveBytes < 65536) throw err("QUOTA_EXHAUSTED", "Insufficient byte budget");
  const leaseId = claimId();
  await tAcquire(env, ctx, {
    leaseDay,
    writeDay,
    leaseId,
    ip,
    scope,
    reserveBytes,
    contentLength: null,
    jti: ctx.token.jti,
    ipDay: `${leaseDay}|${ip}`,
    ipHour: `${Math.floor(now / 3600)}|${ip}`,
    expDay: now + 9e4,
    expHour: now + 7200,
    expTok: now + 3600,
    now
  });
  const lease = {
    lease_id: leaseId,
    day: leaseDay,
    reserved_bytes: reserveBytes,
    accounted_bytes: 0,
    total_accounted_bytes: 0,
    content_length: null,
    lease_version: 0
  };
  const targetUrl = `https://github.com/${owner}/${repo}.git/${request.method === "POST" ? "git-upload-pack" : "info/refs?service=git-upload-pack"}`;
  const headers = new Headers(request.headers);
  headers.delete("host");
  const getReq = new Request(targetUrl, { method: request.method, headers, body: bodyForUpstream });
  const { response: up } = await upstreamFetch(getReq, targetUrl, env, ctx);
  if (up.status !== 200) {
    const { tFinal: tFinal2 } = await Promise.resolve().then(() => (init_budget(), budget_exports));
    await tFinal2(env, ctx, { lease, writeDay, finalDelta: 0, reservedRemaining: reserveBytes, now });
    throw err("UPSTREAM_ERROR", `Upstream Git status ${up.status}`);
  }
  const { body } = await streamWithLease(env, ctx, {
    upstreamBody: up.body,
    request,
    lease,
    settings,
    leaseDay,
    writeDay,
    nowSec: () => Math.floor(Date.now() / 1e3)
  });
  const h = sanitizeResponseHeaders(up.headers);
  h.set("cache-control", "no-store");
  return new Response(body, { status: 200, headers: h });
}

// src/admin-ui/panel.js
init_types();
init_http();
init_db();
init_budget();

// src/auth/admin.js
init_types();
init_db();
init_budget();
init_http();
async function getAdminRow(env, ctx) {
  return queryFirst(env.DB, "SELECT id,password_hash,password_epoch,login_failed_count,login_locked_until,updated_at FROM admin WHERE id=1", [], ctx);
}
async function authenticateAdmin(env, request, ctx, writeDay, nowSec2) {
  const cookies = parseCookies(request);
  const session = await verifySession(env.secrets.SESSION_SECRET, cookies[SESSION_COOKIE], nowSec2);
  if (!session) throw err("AUTH_REQUIRED", "Admin session required");
  const row = await getAdminRow(env, ctx);
  if (!row || session.epoch !== row.password_epoch) throw err("AUTH_REQUIRED", "Session expired");
  if (!await checkCsrf(request, session.csrf)) throw err("CSRF_INVALID", "CSRF validation failed");
  return { session, row };
}
async function adminLogin(env, request, ctx, writeDay, nowSec2) {
  const cookies = parseCookies(request);
  const formCsrf = cookies["csrf_form"];
  const bodyCsrf = request.headers.get("x-csrf-token") || cookies["csrf_form"];
  const csrf = formCsrf || bodyCsrf;
  if (!csrf || !checkOrigin(request)) throw err("CSRF_INVALID", "CSRF validation failed");
  if (formCsrf && bodyCsrf && formCsrf !== bodyCsrf) throw err("CSRF_INVALID", "CSRF validation failed");
  let body;
  try {
    body = await request.json();
  } catch {
    throw err("BAD_REQUEST", "Invalid JSON");
  }
  const password = String(body?.password || "");
  const row = await getAdminRow(env, ctx);
  if (!row) throw err("AUTH_INVALID", "Admin not initialized");
  if (row.login_locked_until > nowSec2) throw err("AUTH_RATE_LIMITED", "Account locked");
  const ok = await verifyPassword(password, row.password_hash);
  const failedCount = ok ? 0 : row.login_failed_count + 1;
  const lockedUntil = failedCount >= 5 ? nowSec2 + 600 : 0;
  const newCsrf = await issueCsrfToken();
  const sessionExp = nowSec2 + 86400;
  await tAdminWrite(env, ctx, {
    writeDay,
    w: W.ADMIN_LOGIN,
    business: (claim) => ({
      sql: `UPDATE admin
            SET login_failed_count=?, login_locked_until=?, password_hash=password_hash, updated_at=?
            WHERE id=1 AND password_hash=? AND password_epoch=?`,
      params: [failedCount, lockedUntil, nowSec2, row.password_hash, row.password_epoch]
    }),
    predicate: `EXISTS (SELECT 1 FROM admin WHERE id=1 AND password_hash=? AND password_epoch=?
                        AND login_failed_count=? AND login_locked_until=?)`,
    params: [row.password_hash, row.password_epoch, failedCount, lockedUntil]
  });
  if (!ok) throw err("AUTH_INVALID", "Invalid password");
  const session = await signSession(env.secrets.SESSION_SECRET, row.password_epoch, sessionExp, newCsrf);
  const base = `Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=86400`;
  const headers = {
    "set-cookie": [
      `${SESSION_COOKIE}=${session}; ${base}`,
      `${CSRF_COOKIE}=${newCsrf}; Path=/; Secure; SameSite=Strict; Max-Age=86400`,
      `csrf_form=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`
    ].join(", ")
  };
  return { session, csrf: newCsrf, headers };
}
async function adminChangePassword(env, request, ctx, writeDay, nowSec2, row) {
  let body;
  try {
    body = await request.json();
  } catch {
    throw err("BAD_REQUEST", "Invalid JSON");
  }
  const newPassword = String(body?.new_password || "");
  if (newPassword.length < 12) throw err("BAD_REQUEST", "Password must be at least 12 characters");
  const newHash = await hashPassword(newPassword);
  await tAdminWrite(env, ctx, {
    writeDay,
    w: W.ADMIN_PASSWORD,
    business: (claim) => ({
      sql: `UPDATE admin SET password_hash=?, password_epoch=password_epoch+1,
              login_failed_count=0, login_locked_until=0, updated_at=?
            WHERE id=1 AND password_hash=? AND password_epoch=?`,
      params: [newHash, nowSec2, row.password_hash, row.password_epoch]
    }),
    predicate: `EXISTS (SELECT 1 FROM admin WHERE id=1 AND password_hash=? AND password_epoch=?)`,
    params: [newHash, row.password_epoch + 1]
  });
  const clear = `${SESSION_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`;
  return { headers: { "set-cookie": clear } };
}

// src/admin-ui/panel.js
init_time();

// src/protocol/agent-guide.js
var AGENT_GUIDE = `# CF-OUG AI Agent \u63A5\u5165\u6307\u5357 (v1)

## \u57FA\u7840\u4FE1\u606F
- \u534F\u8BAE\u7248\u672C\uFF1Av1
- \u751F\u4EA7\u57DF\u540D\uFF1Agh.bobvane.top
- \u4EC5\u63D0\u4F9B\u767D\u540D\u5355\u5185 GitHub \u516C\u5F00\u4ED3\u5E93\u7684\u53EA\u8BFB\u66F4\u65B0/\u4E0B\u8F7D\u52A0\u901F
- \u4E0D\u63A5\u53D7\u4EFB\u610F GitHub URL\uFF1B\u7981\u6B62 Git push\uFF08git-receive-pack\uFF09

## \u5BA2\u6237\u7AEF\u6D41\u7A0B
1. GET /v1/status \u83B7\u53D6\u670D\u52A1\u72B6\u6001\uFF08\u516C\u5F00\uFF09
2. POST /v1/auth/token\uFF0CJSON {"scope":"update"} \u7533\u8BF7\u77ED\u671F update \u4EE4\u724C
3. GET /v1/update?owner=<o>&repo=<r>&channel=stable\uFF0CHeader: Authorization: Bearer <token>
   - \u8FD4\u56DE version / versionCode / downloadUrl / sha256 / mandatory / releaseNotes
   - \u5B89\u88C5\u524D\u5FC5\u987B\u6821\u9A8C sha256\uFF0864 hex\uFF09
4. \u4E0B\u8F7D\uFF1A\u7528 downloadUrl \u4E2D\u7684 owner/repo/base64url(tag)/asset \u7533\u8BF7 scope=asset:<owner>/<repo>/<tag>/<asset> \u7684\u77ED\u671F\u4EE4\u724C
   - GET <downloadUrl> \u652F\u6301\u5355\u6BB5 Range\uFF08206/416\uFF09\u3001If-Range\uFF08\u5F3A ETag \u6216\u7CBE\u786E Last-Modified\uFF09\u3001If-None-Match/If-Modified-Since\uFF08304\uFF09
5. Git \u53EA\u8BFB\uFF1AGET /gh/{owner}/{repo}.git/info/refs?service=git-upload-pack \u4E0E POST /gh/{owner}/{repo}.git/git-upload-pack\uFF0Cscope=repo:<owner>/<repo>

## \u8FB9\u754C\u8BF4\u660E
- \u52A8\u6001\u6388\u6743\u7528\u4E8E\u63D0\u9AD8\u6EE5\u7528\u6210\u672C\uFF0C\u4E0D\u8BC1\u660E\u5B98\u65B9\u5BA2\u6237\u7AEF\u8EAB\u4EFD\uFF1B\u8BF7\u52FF\u5728\u5BA2\u6237\u7AEF\u5185\u7F6E\u6C38\u4E45\u5BC6\u94A5
- \u4EE4\u724C\u77ED\u671F\u6709\u6548\uFF085\u201315 \u5206\u949F\uFF09\uFF1B\u8D85\u51FA\u914D\u989D\u4F1A\u8FD4\u56DE 429/503\uFF0C\u6309 retry_after \u9000\u907F\u91CD\u8BD5
- Codeload ZIP/TAR.GZ \u4E0D\u652F\u6301 Range\uFF1BRelease \u9644\u4EF6\u7F13\u5B58\u9ED8\u8BA4\u5173\u95ED
`;

// src/admin-ui/panel.js
function html(body, extraHeaders = {}) {
  return new Response(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CF-OUG \u7BA1\u7406\u9762\u677F</title><style>
  body{font:14px/1.5 system-ui,sans-serif;background:#0f172a;color:#e2e8f0;margin:0;padding:24px}
  h1{font-size:20px;margin:0 0 16px}section{background:#1e293b;border:1px solid #334155;border-radius:10px;padding:16px;margin:0 0 16px}
  label{display:block;margin:8px 0 4px;color:#94a3b8}input,textarea,select,button{font:inherit;padding:6px 10px;border-radius:6px;border:1px solid #475569;background:#0f172a;color:#e2e8f0}
  button{cursor:pointer;background:#2563eb;border-color:#2563eb;margin-top:8px}button:hover{background:#1d4ed8}
  pre{background:#0f172a;padding:12px;border-radius:6px;overflow:auto;white-space:pre-wrap}.m{color:#94a3b8}table{border-collapse:collapse;width:100%}td,th{padding:6px;border-bottom:1px solid #334155;text-align:left}
  </style></head><body>${body}</body></html>`, { status: 200, headers: { "content-type": "text/html; charset=utf-8", ...noStoreHeaders(), ...extraHeaders } });
}
function panelShell(csrf, data) {
  return `<h1>CF-OUG \u7BA1\u7406\u9762\u677F <span class="m">v1</span></h1>
  <section><h2>\u72B6\u6001</h2><pre id="state">${JSON.stringify(data, null, 2)}</pre></section>
  <section><h2>\u4ED3\u5E93\u767D\u540D\u5355</h2><div id="repos"></div>
    <label>Owner</label><input id="r-owner"><label>Repo</label><input id="r-repo"><button onclick="addRepo()">\u6DFB\u52A0\u4ED3\u5E93</button></section>
  <section><h2>\u4E0B\u8F7D\u4FDD\u62A4\u8BBE\u7F6E</h2><div id="settings"></div><button onclick="saveSettings()">\u4FDD\u5B58\u8BBE\u7F6E</button></section>
  <section><h2>\u66F4\u65B0\u6E05\u5355</h2><pre id="releases"></pre>
    <label>Owner/Repo/Channel</label><input id="m-owner" placeholder="owner"><input id="m-repo" placeholder="repo"><input id="m-channel" value="stable">
    <label>Version / versionCode / tag / asset / sha256</label><input id="m-ver"><input id="m-code" type="number"><input id="m-tag"><input id="m-asset"><input id="m-sha" placeholder="64 hex">
    <label>Release notes</label><textarea id="m-notes" rows="3"></textarea><button onclick="saveManifest()">\u4FDD\u5B58\u6E05\u5355</button></section>
  <section><h2>\u7EF4\u62A4</h2>
    <button onclick="maint('pause-downloads')">\u6682\u505C\u4E0B\u8F7D</button><button onclick="maint('resume-downloads')">\u6062\u590D\u4E0B\u8F7D</button><button onclick="maint('cleanup')">\u7ACB\u5373\u6E05\u7406</button></section>
  <section><h2>AI Agent \u6307\u5357</h2><pre id="guide"></pre><button onclick="copyGuide()">\u590D\u5236\u6307\u5357</button></section>
  <section><h2>\u8BBF\u95EE\u65E5\u5FD7</h2><pre id="logs"></pre><button onclick="loadLogs()">\u5237\u65B0\u65E5\u5FD7</button></section>
  <input type="hidden" id="csrf" value="${csrf}">
  <script>
  const CSRF=document.getElementById('csrf').value;
  async function api(path,method='GET',body){const r=await fetch(path,{method,headers:{'content-type':'application/json','x-csrf-token':CSRF},body:body?JSON.stringify(body):undefined});return r.json();}
  async function refresh(){const [s,r,m,g]=await Promise.all([api('/admin/settings'),api('/admin/repos'),api('/admin/releases'),api('/admin/agent-guide')]);
    document.getElementById('settings').innerHTML=Object.entries(s.settings||{}).filter(([k])=>typeof s.settings[k]==='number'||typeof s.settings[k]==='boolean').map(([k,v])=>'<label>'+k+'</label><input data-k="'+k+'" value="'+v+'">').join('');
    document.getElementById('repos').innerHTML='<table><tr><th>Owner/Repo</th><th>\u542F\u7528</th><th>\u64CD\u4F5C</th></tr>'+(r.repos||[]).map(x=>'<tr><td>'+x.owner+'/'+x.repo+'</td><td>'+x.enabled+'</td><td><button onclick="toggleRepo(\\''+x.owner+'\\',\\''+x.repo+'\\')">\u5207\u6362</button></td></tr>').join('')+'</table>';
    document.getElementById('releases').textContent=JSON.stringify(m.releases,null,2);document.getElementById('guide').textContent=g.guide||'';
    document.getElementById('state').textContent=JSON.stringify(s,null,2);}
  async function addRepo(){await api('/admin/repos','POST',{owner:document.getElementById('r-owner').value,repo:document.getElementById('r-repo').value});refresh();}
  async function toggleRepo(o,r){await api('/admin/repos/toggle','POST',{owner:o,repo:r});refresh();}
  async function saveSettings(){const body={};document.querySelectorAll('#settings input[data-k]').forEach(e=>body[e.dataset.k]=Number(e.value));await api('/admin/settings','POST',body);refresh();}
  async function saveManifest(){await api('/admin/releases','POST',{owner:document.getElementById('m-owner').value,repo:document.getElementById('m-repo').value,channel:document.getElementById('m-channel').value,version:document.getElementById('m-ver').value,version_code:Number(document.getElementById('m-code').value),tag:document.getElementById('m-tag').value,asset_name:document.getElementById('m-asset').value,sha256:document.getElementById('m-sha').value,release_notes:document.getElementById('m-notes').value});refresh();}
  async function maint(a){await api('/admin/maintenance/'+a,'POST',{});refresh();}
  async function loadLogs(){const r=await api('/admin/logs?limit=50');document.getElementById('logs').textContent=JSON.stringify(r.logs,null,2);}
  async function copyGuide(){await navigator.clipboard.writeText(document.getElementById('guide').textContent);}
  refresh();
  </script>`;
}
async function handleAdmin(env, ctx, request, path) {
  const now = Math.floor(Date.now() / 1e3);
  const writeDay = ctx.writeDay;
  if (path === "/admin/login" && request.method === "GET") {
    const csrf = await issueCsrfToken();
    const form = `<h1>\u7BA1\u7406\u5458\u767B\u5F55</h1><section><form method="post" action="/admin/login">
      <input type="hidden" name="csrf_form" value="${csrf}">
      <label>\u5BC6\u7801</label><input type="password" name="password" required><button type="submit">\u767B\u5F55</button></form></section>`;
    return html(form, {
      "set-cookie": `csrf_form=${csrf}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=600`
    });
  }
  if (path === "/admin/login" && request.method === "POST") {
    let body;
    const ct = request.headers.get("content-type") || "";
    if (ct.includes("application/json")) body = await request.json();
    else {
      const fd = await request.formData();
      body = { password: fd.get("password") };
    }
    const loginReq = new Request(request.url, {
      method: "POST",
      headers: new Headers([...request.headers, ["content-type", "application/json"]]),
      body: JSON.stringify(body)
    });
    const res = await adminLogin(env, loginReq, ctx, writeDay, now);
    if (ct.includes("application/json")) return json({ ok: true }, 200, res.headers);
    return new Response(null, { status: 303, headers: { location: "/admin/dashboard", ...res.headers } });
  }
  const { session, row } = await authenticateAdmin(env, request, ctx, writeDay, now);
  const adminCtx = { session, row };
  if (path === "/admin/logout" && request.method === "POST") {
    return json({ ok: true }, 200, {
      "set-cookie": `${CSRF_COOKIE}=; Path=/; Secure; SameSite=Strict; Max-Age=0, __Host-cf_oug_session=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`
    });
  }
  if (path === "/admin/password" && request.method === "POST") {
    return json(await adminChangePassword(env, request, ctx, writeDay, now, row));
  }
  if (path === "/admin/dashboard" && request.method === "GET") {
    return html(panelShell(session.csrf, {
      settings: await env.settingsStore.settings(ctx),
      ledger: await queryFirst(env.DB, "SELECT * FROM d1_write_ledger WHERE day=?", [writeDay], ctx),
      budget: await queryFirst(env.DB, "SELECT * FROM budget_state WHERE day=?", [ctx.leaseDay], ctx)
    }));
  }
  if (path === "/admin/agent-guide" && request.method === "GET") return json({ guide: AGENT_GUIDE });
  if (path === "/admin/logs" && request.method === "GET") {
    const limit = Math.min(100, Math.max(1, Number(new URL(request.url).searchParams.get("limit") || 50)));
    const r = await query(env.DB, "SELECT * FROM access_logs ORDER BY id DESC LIMIT ?", [limit], ctx);
    return json({ logs: r.results || [] });
  }
  if (path === "/admin/repos" && request.method === "GET") {
    const r = await query(env.DB, "SELECT owner,repo,enabled FROM repos ORDER BY id LIMIT 200", [], ctx);
    return json({ repos: r.results || [] });
  }
  if (path === "/admin/repos" && request.method === "POST") {
    const body = await request.json();
    const owner = String(body?.owner || "").toLowerCase();
    const repo = String(body?.repo || "").toLowerCase();
    if (!/^[a-z0-9._-]+$/.test(owner) || !/^[a-z0-9._-]+$/.test(repo)) throw err("BAD_REQUEST", "Invalid owner/repo");
    await tAdminWrite(env, ctx, {
      writeDay,
      w: W.ADMIN_REPO,
      business: () => ({ sql: "INSERT INTO repos (owner,repo,enabled,created_at) VALUES (?,?,1,?) ON CONFLICT(owner,repo) DO UPDATE SET enabled=1", params: [owner, repo, now] }),
      predicate: `EXISTS (SELECT 1 FROM repos WHERE owner=? AND repo=? AND enabled=1)`,
      params: [owner, repo]
    });
    env.settingsStore.invalidate();
    return json({ ok: true });
  }
  if (path === "/admin/repos/toggle" && request.method === "POST") {
    const body = await request.json();
    const owner = String(body?.owner || "").toLowerCase();
    const repo = String(body?.repo || "").toLowerCase();
    const cur = await queryFirst(env.DB, "SELECT enabled FROM repos WHERE owner=? AND repo=?", [owner, repo], ctx);
    if (!cur) throw err("NOT_FOUND", "Repo not found");
    const next = cur.enabled === 1 ? 0 : 1;
    await tAdminWrite(env, ctx, {
      writeDay,
      w: W.ADMIN_REPO,
      business: () => ({ sql: "UPDATE repos SET enabled=? WHERE owner=? AND repo=?", params: [next, owner, repo] }),
      predicate: `EXISTS (SELECT 1 FROM repos WHERE owner=? AND repo=? AND enabled=?)`,
      params: [owner, repo, next]
    });
    env.settingsStore.invalidate();
    return json({ ok: true, enabled: next });
  }
  if (path === "/admin/repos" && request.method === "DELETE") {
    const body = await request.json();
    const owner = String(body?.owner || "").toLowerCase();
    const repo = String(body?.repo || "").toLowerCase();
    await tAdminWrite(env, ctx, {
      writeDay,
      w: W.ADMIN_REPO,
      business: () => ({ sql: "DELETE FROM repos WHERE owner=? AND repo=?", params: [owner, repo] }),
      predicate: `NOT EXISTS (SELECT 1 FROM repos WHERE owner=? AND repo=?)`,
      params: [owner, repo]
    });
    env.settingsStore.invalidate();
    return json({ ok: true });
  }
  if (path === "/admin/releases" && request.method === "GET") {
    const r = await query(env.DB, "SELECT * FROM release_manifest ORDER BY updated_at DESC LIMIT 100", [], ctx);
    return json({ releases: r.results || [] });
  }
  if (path === "/admin/releases/import" && request.method === "POST") {
    const body = await request.json();
    const owner = String(body?.owner || ""), repo = String(body?.repo || "");
    if (!/^[A-Za-z0-9._-]+$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(repo)) throw err("BAD_REQUEST", "Invalid owner/repo");
    const resp = await fetch(`https://api.github.com/repos/${owner}/${repo}/releases/latest`, {
      headers: { accept: "application/vnd.github+json", ...env.secrets.GITHUB_TOKEN ? { authorization: `Bearer ${env.secrets.GITHUB_TOKEN}` } : {}, "user-agent": "CF-OUG/1.0" }
    });
    if (!resp.ok) throw err("UPSTREAM_ERROR", `GitHub API ${resp.status}`);
    const data = await resp.json();
    return json({ candidates: [{ tag: data.tag_name, assets: (data.assets || []).map((a) => a.name), notes: data.body || "" }] });
  }
  if (path === "/admin/releases" && request.method === "POST") {
    const b = await request.json();
    const owner = String(b.owner || "").toLowerCase(), repo = String(b.repo || "").toLowerCase();
    const channel = String(b.channel || "stable");
    const version = String(b.version || ""), tag = String(b.tag || "");
    const asset = String(b.asset_name || ""), sha256 = String(b.sha256 || "");
    const versionCode = Number(b.version_code);
    if (!version || !tag || !asset || !/^[a-f0-9]{64}$/.test(sha256) || !Number.isInteger(versionCode)) {
      throw err("BAD_REQUEST", "version/versionCode/tag/asset_name/sha256(64 hex) required");
    }
    await tAdminWrite(env, ctx, {
      writeDay,
      w: W.ADMIN_RELEASE,
      business: () => ({
        sql: `INSERT INTO release_manifest (owner,repo,channel,version,version_code,tag,asset_name,sha256,mandatory,release_notes,enabled,updated_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,1,?)
              ON CONFLICT(owner,repo,channel) DO UPDATE SET
                version=excluded.version, version_code=excluded.version_code, tag=excluded.tag,
                asset_name=excluded.asset_name, sha256=excluded.sha256, mandatory=excluded.mandatory,
                release_notes=excluded.release_notes, enabled=1, updated_at=excluded.updated_at`,
        params: [owner, repo, channel, version, versionCode, tag, asset, sha256, b.mandatory ? 1 : 0, b.release_notes || "", now]
      }),
      predicate: `EXISTS (SELECT 1 FROM release_manifest WHERE owner=? AND repo=? AND channel=? AND sha256=?)`,
      params: [owner, repo, channel, sha256]
    });
    return json({ ok: true });
  }
  if (path === "/admin/settings" && request.method === "GET") {
    const s = await env.settingsStore.settings(ctx, { fresh: true });
    return json({ settings: s });
  }
  if (path === "/admin/settings" && request.method === "POST") {
    return handleSettingsUpdate(env, ctx, request, writeDay, now);
  }
  if (path.startsWith("/admin/maintenance/") && request.method === "POST") {
    const action = path.slice("/admin/maintenance/".length);
    if (action === "pause-downloads" || action === "resume-downloads") {
      const val = action === "pause-downloads" ? 1 : 0;
      await tAdminWrite(env, ctx, {
        writeDay,
        w: W.ADMIN_MAINTENANCE,
        business: () => ({ sql: "UPDATE settings SET downloads_paused=?, updated_at=? WHERE id=1", params: [val, now] }),
        predicate: `EXISTS (SELECT 1 FROM settings WHERE id=1 AND downloads_paused=?)`,
        params: [val]
      });
      env.settingsStore.invalidate();
      return json({ ok: true, downloads_paused: val });
    }
    if (action === "cleanup") {
      const { tCleanup: tCleanup2 } = await Promise.resolve().then(() => (init_budget(), budget_exports));
      const s = await env.settingsStore.settings(ctx);
      await tCleanup2(env, ctx, {
        writeDay,
        now,
        zombieCutoff: now - s.lease_heartbeat_ttl_ms / 1e3,
        windowCap: s.heartbeat_window_byte_cap
      });
      return json({ ok: true });
    }
    throw err("NOT_FOUND", "Unknown maintenance action");
  }
  throw err("NOT_FOUND", "Admin endpoint not found");
}
async function handleSettingsUpdate(env, ctx, request, writeDay, now) {
  const b = await request.json();
  const cur = await env.settingsStore.settings(ctx, { fresh: true });
  const num = (k) => b[k] === void 0 ? cur[k] : Number(b[k]);
  const next = {
    worker_daily_request_cap: num("worker_daily_request_cap"),
    daily_download_cap: num("daily_download_cap"),
    daily_byte_cap: num("daily_byte_cap"),
    d1_daily_write_budget: num("d1_daily_write_budget"),
    circuit_open: b.circuit_open === void 0 ? cur.circuit_open : b.circuit_open ? 1 : 0,
    downloads_paused: b.downloads_paused === void 0 ? cur.downloads_paused : b.downloads_paused ? 1 : 0,
    circuit_reason: b.circuit_reason === void 0 ? cur.circuit_reason : String(b.circuit_reason || ""),
    max_concurrent_downloads: num("max_concurrent_downloads"),
    per_ip_hour_cap: num("per_ip_hour_cap"),
    per_ip_day_cap: num("per_ip_day_cap"),
    per_token_day_cap: num("per_token_day_cap"),
    cache_release_attachments: b.cache_release_attachments === void 0 ? cur.cache_release_attachments : b.cache_release_attachments ? 1 : 0
  };
  if (next.d1_daily_write_budget > FREE_PLAN_D1_WRITE_HARD_CAP || next.worker_daily_request_cap > FREE_PLAN_WORKER_REQUEST_HARD_CAP) {
    throw err("BAD_REQUEST", "Free plan hard cap exceeded");
  }
  const claim = claimId();
  const stmts = [
    {
      sql: `UPDATE settings
            SET worker_daily_request_cap=?, daily_download_cap=?, daily_byte_cap=?, d1_daily_write_budget=?,
                circuit_open=?, downloads_paused=?, circuit_reason=?, max_concurrent_downloads=?,
                per_ip_hour_cap=?, per_ip_day_cap=?, per_token_day_cap=?, cache_release_attachments=?,
                updated_at=?, last_claim_id=?
            WHERE id=1
              AND ? <= ${FREE_PLAN_D1_WRITE_HARD_CAP}
              AND ? <= ${FREE_PLAN_WORKER_REQUEST_HARD_CAP}
              AND COALESCE((SELECT bytes_out + bytes_reserved FROM budget_state WHERE day=?),0) <= ?
              AND COALESCE((SELECT rows_estimated FROM d1_write_ledger WHERE day=?),0)
                  + ${W.ADMIN_SETTINGS}
                  + ${7} * (SELECT COUNT(*) FROM download_leases WHERE state='active')
                  <= ?
              AND NOT EXISTS (
                SELECT 1 FROM budget_state bs
                WHERE EXISTS (SELECT 1 FROM download_leases l WHERE l.day=bs.day AND l.state='active')
                  AND bs.bytes_out + bs.bytes_reserved > ?
              )`,
      params: [
        next.worker_daily_request_cap,
        next.daily_download_cap,
        next.daily_byte_cap,
        next.d1_daily_write_budget,
        next.circuit_open,
        next.downloads_paused,
        next.circuit_reason,
        next.max_concurrent_downloads,
        next.per_ip_hour_cap,
        next.per_ip_day_cap,
        next.per_token_day_cap,
        next.cache_release_attachments,
        now,
        claim,
        next.d1_daily_write_budget,
        next.worker_daily_request_cap,
        writeDay,
        next.daily_byte_cap,
        writeDay,
        next.d1_daily_write_budget,
        next.daily_byte_cap
      ]
    },
    { sql: "INSERT INTO d1_write_ledger (day) VALUES (?) ON CONFLICT(day) DO NOTHING", params: [writeDay] },
    {
      sql: `UPDATE d1_write_ledger SET rows_estimated=rows_estimated+${W.ADMIN_SETTINGS}, last_claim_id=?
            WHERE day=? AND rows_estimated+${W.ADMIN_SETTINGS} + 7*(SELECT COUNT(*) FROM download_leases WHERE state='active')
              <= (SELECT d1_daily_write_budget FROM settings WHERE id=1)`,
      params: [claim, writeDay]
    },
    {
      sql: `INSERT INTO tx_guard (v) SELECT 1 WHERE NOT (
              EXISTS (SELECT 1 FROM d1_write_ledger WHERE day=? AND last_claim_id=?)
              AND EXISTS (SELECT 1 FROM settings WHERE id=1 AND last_claim_id=? AND updated_at=?)
            )`,
      params: [writeDay, claim, claim, now]
    }
  ];
  const { batch: batch2 } = await Promise.resolve().then(() => (init_db(), db_exports));
  await batch2(env.DB, stmts, ctx);
  env.settingsStore.invalidate();
  return json({ ok: true });
}

// src/index.js
var tierB = createIsolateCache();
function tierBCheck(ip, bucket, limits, now) {
  for (const [windowSec, max] of limits) {
    const key = `tb:${bucket}:${windowSec}:${ip}:${Math.floor(now / windowSec)}`;
    const c = Number(tierB.get(key, now * 1e3) || 0) + 1;
    tierB.set(key, c, windowSec * 1e3, now * 1e3);
    if (c > max) throw err("RATE_LIMITED", "Tier B rate limit exceeded");
  }
}
function classify(path, method) {
  if (path === "/admin/login") return { bucket: "login", limits: [[60, 5], [3600, 20]] };
  if (path.startsWith("/admin/")) return { bucket: "admin", limits: [[60, 10], [3600, 60]] };
  if (path === "/v1/status" || path === "/v1/update") return { bucket: "public", limits: [[60, 60]] };
  if (path === "/v1/auth/token") return { bucket: "auth", limits: [[60, 20], [3600, 100]] };
  return { bucket: "default", limits: [[60, 60], [3600, 600], [86400, 1e3]] };
}
var index_default = {
  async fetch(request, rawEnv, executionCtx) {
    const ctx = {
      waitUntil: (p) => executionCtx?.waitUntil?.(p),
      rowsRead: 0,
      rowsWritten: 0,
      stats: {}
    };
    try {
      const e = getEnv(rawEnv);
      if (!e.DB) throw err("PROTECTION_UNAVAILABLE", "D1 binding DB missing");
      const url = new URL(request.url);
      const path = url.pathname;
      const now = nowSec();
      const ip = clientIp(request);
      if (path === "/healthz" && request.method === "GET") return healthz();
      const cls = classify(path, request.method);
      tierBCheck(ip, cls.bucket, cls.limits, now);
      const leaseDay = utcDay(now);
      const writeDay = utcDay(now);
      ctx.leaseDay = leaseDay;
      ctx.writeDay = writeDay;
      ctx.now = now;
      ctx.ip = ip;
      const env = {
        ...rawEnv,
        secrets: e,
        settingsStore: createSettingsStore(e),
        logger: null,
        ctx
      };
      env.logger = createLogger(env);
      ctx.settingsStore = env.settingsStore;
      ctx.logger = env.logger;
      if (path.startsWith("/admin/")) {
        await tEntry(env, ctx, { leaseDay, writeDay, pathW: W.ENTRY_PUBLIC, quotaMode: "none", now });
        const res2 = await handleAdmin(env, ctx, request, path);
        env.logger.flush(writeDay, leaseDay, now, now - 60, 262144, ctx);
        return res2;
      }
      if (path === "/v1/status" && request.method === "GET") {
        await tEntry(env, ctx, { leaseDay, writeDay, pathW: W.ENTRY_PUBLIC, quotaMode: "none", now });
        return status(env, ctx);
      }
      if (path === "/v1/auth/token" && request.method === "POST") {
        const s = await env.settingsStore.settings(ctx);
        const ipDay = `${leaseDay}|${ip}`, ipHour = `${Math.floor(now / 3600)}|${ip}`;
        await tEntry(env, ctx, {
          leaseDay,
          writeDay,
          pathW: W.ENTRY_AUTH,
          quotaMode: "auth",
          ipDay,
          ipHour,
          now,
          authIpHourCap: s.auth_ip_hour_cap,
          authIpDayCap: s.auth_ip_day_cap
        });
        let body;
        try {
          body = await request.json();
        } catch {
          throw err("BAD_REQUEST", "Invalid JSON");
        }
        const issued = await issueClientToken(env, body?.scope, now);
        return json(
          { token: issued.token, expires_in: issued.payload.exp - now, scope: issued.payload.scope },
          200,
          { "cache-control": "no-store" }
        );
      }
      if (path === "/v1/update" && request.method === "GET") {
        await tEntry(env, ctx, { leaseDay, writeDay, pathW: W.ENTRY_PUBLIC, quotaMode: "none", now });
        ctx.token = await requireBearer(env, request, "update", now);
        return handleUpdate(env, ctx, request);
      }
      let route = null;
      let m;
      if (m = /^\/v1\/download\/([^/]+)\/([^/]+)\/releases\/download\/([^/]+)\/([^/]+)$/.exec(path)) {
        route = { kind: "release", owner: m[1], repo: m[2], b64Tag: m[3], assetRaw: m[4] };
      } else if (m = /^\/gh\/([^/]+)\/([^/]+)\.git\/(info\/refs|git-upload-pack)$/.exec(path)) {
        route = { kind: "git", owner: m[1], repo: m[2] };
      } else if (m = /^\/gh\/([^/]+)\/([^/]+)\/archive\/refs\/(heads|tags)\/([^/]+)\.(zip|tar\.gz)$/.exec(path)) {
        route = { kind: "codeload", owner: m[1], repo: m[2], refType: m[3], b64Ref: m[4], format: m[5] };
      } else if (m = /^\/gh\/([^/]+)\/([^/]+)\/raw\/([^/]+)\/(.+)$/.exec(path)) {
        route = { kind: "raw", owner: m[1], repo: m[2], b64Ref: m[3], pathSegments: m[4].split("/") };
      }
      if (!route) throw err("NOT_FOUND", "Not found");
      const { owner, repo } = validateOwnerRepo(route.owner, route.repo);
      const expectedScope = route.kind === "release" ? null : scopeForRepo(owner, repo);
      ctx.token = await requireBearer(env, request, expectedScope, now);
      let res;
      switch (route.kind) {
        case "release":
          res = await handleReleaseDownload(env, ctx, {
            request,
            owner,
            repo,
            b64Tag: route.b64Tag,
            assetRaw: route.assetRaw
          });
          break;
        case "git":
          res = await handleGit(env, ctx, { request, owner, repo });
          break;
        case "codeload":
          res = await handleCodeload(env, ctx, {
            request,
            owner,
            repo,
            refType: route.refType,
            b64Ref: route.b64Ref,
            format: route.format
          });
          break;
        case "raw":
          res = await handleRaw(env, ctx, {
            request,
            owner,
            repo,
            b64Ref: route.b64Ref,
            pathSegments: route.pathSegments
          });
          break;
      }
      if (ctx.waitUntil) ctx.waitUntil(env.logger.flush(writeDay, leaseDay, nowSec(), nowSec() - 60, 262144, ctx));
      return res;
    } catch (e) {
      return handleError(e);
    }
  }
};
export {
  index_default as default
};
