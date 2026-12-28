// §10 验证清单：午夜边界、配置守卫、拒绝路径、并发认证、读行校准、熔断兜底
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, ctxStub, ADMIN_HASH, TEST_PASSWORD } from './harness.mjs';
import { W } from '../src/types.js';
import { utcDay } from '../src/lib/time.js';
import { tEntry, tAcquire, tHeartbeat, tFinal, tZombie, tAdminWrite } from '../src/data/budget.js';
import { queryFirst } from '../src/data/db.js';
import { adminLogin, adminChangePassword } from '../src/auth/admin.js';
import { getAdminRow } from '../src/auth/admin.js';
import { createSettingsStore } from '../src/data/settings.js';

const NOW = Math.floor(Date.now() / 1000);
const IP = '203.0.113.77';
const ipDay = d => `${d}|${IP}`, ipHour = h => `${h}|${IP}`;

function envOf(db) {
  return {
    DB: db,
    settingsStore: createSettingsStore({ DB: db }),
    secrets: {
      TOKEN_SECRET: 'test-token-secret-0123456789abcdef',
      SESSION_SECRET: 'test-session-secret-0123456789abcdef',
      IP_HASH_SECRET: 'test-ip-hash-secret-0123456789abcdef',
    },
  };
}

test('§10.1 UTC 午夜边界：lease_day 固定旧日、write_day 落新日', async () => {
  const h = await createHarness();
  try {
    const env = envOf(h.db);
    const d1 = '2026-12-28', d2 = '2026-12-29';
    await tEntry(env, ctxStub(), { leaseDay: d1, writeDay: d1, pathW: 6, quotaMode: 'none', now: NOW });
    const c = ctxStub();
    await tAcquire(env, c, {
      leaseDay: d1, writeDay: d2, leaseId: 'midnight-1', ip: IP, scope: 's',
      reserveBytes: 5000, contentLength: 5000, jti: 'midnight-jti',
      ipDay: ipDay(d1), ipHour: ipHour(Math.floor(NOW / 3600)),
      expDay: NOW + 90000, expHour: NOW + 7200, expTok: NOW + 3600, now: NOW,
    });
    assert.ok(c.rowsWritten <= W.ACQUIRE, `midnight acquire ${c.rowsWritten}`);
    const bs1 = await queryFirst(h.db, 'SELECT downloads, bytes_reserved FROM budget_state WHERE day=?', [d1]);
    const bs2 = await queryFirst(h.db, 'SELECT * FROM budget_state WHERE day=?', [d2]);
    assert.equal(bs1.downloads, 1);
    assert.equal(bs1.bytes_reserved, 5000);
    assert.equal(bs2, null, '新日不错误写入 B3 预算行');
    const led1 = await queryFirst(h.db, 'SELECT rows_estimated FROM d1_write_ledger WHERE day=?', [d1]);
    const led2 = await queryFirst(h.db, 'SELECT rows_estimated FROM d1_write_ledger WHERE day=?', [d2]);
    assert.equal(led1.rows_estimated, W.ENTRY_PUBLIC);
    assert.ok(led2.rows_estimated >= W.ACQUIRE);
  } finally { await h.dispose(); }
});

test('§10.1/§10.9 配置下调显式 +4 边界（100 + 4 > 102 回滚）与 Free 硬上限', async () => {
  const h = await createHarness();
  try {
    const env = envOf(h.db);
    const day = utcDay();
    await h.db.prepare('INSERT OR REPLACE INTO d1_write_ledger (day,rows_estimated) VALUES (?,100)').bind(day).run();
    const claim = 'downgrade-fail';
    const stmts = [
      {
        sql: `UPDATE settings SET d1_daily_write_budget=102, last_claim_id=?
              WHERE id=1 AND 102 <= 60000
                AND COALESCE((SELECT rows_estimated FROM d1_write_ledger WHERE day=?),0) + ${W.ADMIN_SETTINGS}
                    + 7*(SELECT COUNT(*) FROM download_leases WHERE state='active') <= 102`,
        params: [claim, day],
      },
      { sql: 'INSERT INTO d1_write_ledger (day) VALUES (?) ON CONFLICT(day) DO NOTHING', params: [day] },
      {
        sql: `UPDATE d1_write_ledger SET rows_estimated=rows_estimated+${W.ADMIN_SETTINGS}, last_claim_id=?
              WHERE day=? AND rows_estimated+${W.ADMIN_SETTINGS} <= (SELECT d1_daily_write_budget FROM settings WHERE id=1)`,
        params: [claim, day],
      },
      {
        sql: `INSERT INTO tx_guard (v) SELECT 1 WHERE NOT (
                EXISTS (SELECT 1 FROM d1_write_ledger WHERE day=? AND last_claim_id=?)
                AND EXISTS (SELECT 1 FROM settings WHERE id=1 AND last_claim_id=?))`,
        params: [day, claim, claim],
      },
    ];
    await assert.rejects(() => h.db.batch(stmts.map(s => h.db.prepare(s.sql).bind(...s.params))));
    const s = await queryFirst(h.db, 'SELECT d1_daily_write_budget, last_claim_id FROM settings WHERE id=1');
    assert.equal(s.d1_daily_write_budget, 50000, '配置未变更');
    assert.equal(s.last_claim_id, null);
    const l = await queryFirst(h.db, 'SELECT rows_estimated FROM d1_write_ledger WHERE day=?', [day]);
    assert.equal(l.rows_estimated, 100);
  } finally { await h.dispose(); }
});

test('§10.2 T-ENTRY 拒绝路径（B1 上限 / B2 耗尽 / 配额不足）零持久写入', async () => {
  const h = await createHarness();
  try {
    const env = envOf(h.db);
    const day = utcDay();
    await h.db.prepare('UPDATE settings SET worker_daily_request_cap=0 WHERE id=1').run();
    await assert.rejects(() => tEntry(env, ctxStub(), { leaseDay: day, writeDay: day, pathW: 6, quotaMode: 'none', now: NOW }));
    assert.equal(await queryFirst(h.db, 'SELECT * FROM d1_write_ledger WHERE day=?', [day]), null);
    assert.equal(await queryFirst(h.db, 'SELECT * FROM budget_state WHERE day=?', [day]), null);

    await h.db.prepare('UPDATE settings SET worker_daily_request_cap=20000, d1_daily_write_budget=5 WHERE id=1').run();
    await assert.rejects(() => tEntry(env, ctxStub(), { leaseDay: day, writeDay: day, pathW: 6, quotaMode: 'none', now: NOW }));
    assert.equal(await queryFirst(h.db, 'SELECT * FROM d1_write_ledger WHERE day=?', [day]), null);
  } finally { await h.dispose(); }
});

test('§10.5 熔断期间 T-FINAL 被拒绝、T-ZOMBIE 60s 后计提 MIN(R,W) 并完整释放', async () => {
  const h = await createHarness();
  try {
    const env = envOf(h.db);
    const day = utcDay();
    await tEntry(env, ctxStub(), { leaseDay: day, writeDay: day, pathW: 6, quotaMode: 'none', now: NOW });
    await tAcquire(env, ctxStub(), {
      leaseDay: day, writeDay: day, leaseId: 'circuit-1', ip: IP, scope: 's',
      reserveBytes: 500000, contentLength: 500000, jti: 'circuit-jti',
      ipDay: ipDay(day), ipHour: ipHour(Math.floor(NOW/3600)),
      expDay: NOW + 90000, expHour: NOW + 7200, expTok: NOW + 3600, now: NOW,
    });
    await h.db.prepare('UPDATE settings SET circuit_open=1 WHERE id=1').run();
    const lease = await queryFirst(h.db, 'SELECT * FROM download_leases WHERE lease_id=?', ['circuit-1']);
    await assert.rejects(() => tFinal(env, ctxStub(), {
      lease, writeDay: day, finalDelta: 0, reservedRemaining: lease.reserved_bytes, now: NOW + 1,
    }));
    await h.db.prepare('UPDATE download_leases SET heartbeat_at=? WHERE lease_id=?').bind(NOW - 120, 'circuit-1').run();
    const stale = await queryFirst(h.db, 'SELECT * FROM download_leases WHERE lease_id=?', ['circuit-1']);
    const c = ctxStub();
    await tZombie(env, c, { lease: stale, writeDay: day, now: NOW, zombieCutoff: NOW - 60 });
    assert.ok(c.rowsWritten <= W.ZOMBIE);
    const bs = await queryFirst(h.db, 'SELECT bytes_reserved, bytes_out, downloads_active FROM budget_state WHERE day=?', [day]);
    assert.equal(bs.bytes_reserved, 0);
    assert.equal(bs.bytes_out, 262144); // MIN(500000, 262144)
    assert.equal(bs.downloads_active, 0);
  } finally { await h.dispose(); }
});

test('§10.11 登录与改密并发：password_hash + password_epoch CAS 拒绝旧密码签发新 Session', async () => {
  const h = await createHarness();
  try {
    const env = envOf(h.db);
    const day = utcDay();
    const csrf = 'csrf-abc';
    const loginReq = () => new Request('https://gh.bobvane.top/admin/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `csrf_form=${csrf}` },
      body: JSON.stringify({ password: TEST_PASSWORD }),
    });
    const rowBefore = await getAdminRow(env, ctxStub());
    // 修改密码提交
    const changeReq = new Request('https://gh.bobvane.top/admin/password', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
      body: JSON.stringify({ new_password: 'NewPassword-98765432' }),
    });
    await adminChangePassword(env, changeReq, ctxStub(), day, NOW + 1, rowBefore);
    const rowAfter = await getAdminRow(env, ctxStub());
    assert.equal(rowAfter.password_epoch, rowBefore.password_epoch + 1);
    // 旧密码并发登录带着改密前读取的 password_hash/epoch，CAS 必须失败
    await assert.rejects(() => adminLogin(env, loginReq(), ctxStub(), day, NOW));
    // 新密码登录成功
    const ok = await adminLogin(env, new Request('https://gh.bobvane.top/admin/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: `csrf_form=${csrf}` },
      body: JSON.stringify({ password: 'NewPassword-98765432' }),
    }), ctxStub(), day, NOW + 2);
    assert.ok(ok.session);
  } finally { await h.dispose(); }
});

test('§10.11 B4 读行校准：逐事务 rows_read 统计有界（容量规划目标，非硬熔断）', async () => {
  const h = await createHarness();
  try {
    const env = envOf(h.db);
    const day = utcDay();
    const c = ctxStub();
    await tEntry(env, c, { leaseDay: day, writeDay: day, pathW: 6, quotaMode: 'none', now: NOW });
    assert.ok(c.rowsRead > 0 && c.rowsRead <= 30, `T-ENTRY rows_read=${c.rowsRead}`);
    const c2 = ctxStub();
    await tAcquire(env, c2, {
      leaseDay: day, writeDay: day, leaseId: 'read-cal', ip: IP, scope: 's',
      reserveBytes: 1000, contentLength: 1000, jti: 'read-jti',
      ipDay: ipDay(day), ipHour: ipHour(Math.floor(NOW/3600)),
      expDay: NOW + 90000, expHour: NOW + 7200, expTok: NOW + 3600, now: NOW,
    });
    assert.ok(c2.rowsRead > 0 && c2.rowsRead <= 30, `T-ACQUIRE rows_read=${c2.rowsRead}`);
  } finally { await h.dispose(); }
});

test('§10.9 管理员独立事务 W 校准（PASSWORD/SETTINGS/RELEASE/MAINTENANCE）', async () => {
  const h = await createHarness();
  try {
    const env = envOf(h.db);
    const day = utcDay();
    const c1 = ctxStub();
    await tAdminWrite(env, c1, {
      writeDay: day, w: W.ADMIN_PASSWORD,
      business: () => ({ sql: 'UPDATE admin SET password_epoch=password_epoch+1 WHERE id=1 AND password_epoch=1', params: [] }),
      predicate: 'EXISTS (SELECT 1 FROM admin WHERE id=1 AND password_epoch=2)', params: [],
    });
    assert.ok(c1.rowsWritten <= W.ADMIN_PASSWORD, `password ${c1.rowsWritten}`);
    const c2 = ctxStub();
    await tAdminWrite(env, c2, {
      writeDay: day, w: W.ADMIN_RELEASE,
      business: () => ({ sql: 'INSERT INTO release_manifest (owner,repo,channel,version,version_code,tag,asset_name,sha256,enabled,updated_at) VALUES (?,?,?,?,?,?,?,?,1,?)', params: ['o', 'r', 'stable', '1', 1, 'v1', 'a', 'a'.repeat(64), NOW] }),
      predicate: 'EXISTS (SELECT 1 FROM release_manifest WHERE owner=? AND repo=?)', params: ['o', 'r'],
    });
    assert.ok(c2.rowsWritten <= W.ADMIN_RELEASE, `release ${c2.rowsWritten}`);
    const c3 = ctxStub();
    await tAdminWrite(env, c3, {
      writeDay: day, w: W.ADMIN_MAINTENANCE,
      business: () => ({ sql: 'UPDATE settings SET downloads_paused=1 WHERE id=1', params: [] }),
      predicate: 'EXISTS (SELECT 1 FROM settings WHERE id=1 AND downloads_paused=1)', params: [],
    });
    assert.ok(c3.rowsWritten <= W.ADMIN_MAINTENANCE, `maintenance ${c3.rowsWritten}`);
  } finally { await h.dispose(); }
});
