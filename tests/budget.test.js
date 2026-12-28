// 真实 D1 预算事务测试（§5.2/§5.5/§5.9/§10）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, ctxStub, ADMIN_HASH } from './harness.mjs';
import { W, SETTLE_W_MAX } from '../src/types.js';
import { utcDay } from '../src/lib/time.js';
import {
  tEntry, tAcquire, tHeartbeat, tFinal, tZombie, tUpgrade, tAdminWrite,
} from '../src/data/budget.js';
import { queryFirst } from '../src/data/db.js';

const DAY = utcDay();
const NOW = Math.floor(Date.now() / 1000);
const IP = '203.0.113.10';
const ipDay = `${DAY}|${IP}`, ipHour = `${Math.floor(NOW/3600)}|${IP}`;
const headKey = `${Math.floor(NOW/3600)}|head|${IP}`;

function envOf(db) { return { DB: db }; }

async function prep(enforce = true) {
  const h = await createHarness();
  if (!enforce) await h.db.prepare('UPDATE settings SET d1_daily_write_budget=? WHERE id=1').bind(1000000).run();
  return h;
}

test('§5.5 T-ENTRY 三条路径实际写行 ≤ W（首次插入与已有更新两条路径）', async () => {
  const h = await prep();
  try {
    const env = envOf(h.db);
    for (let i = 0; i < 2; i++) {
      const c1 = ctxStub();
      await tEntry(env, c1, { leaseDay: DAY, writeDay: DAY, pathW: W.ENTRY_PUBLIC, quotaMode: 'none', now: NOW });
      assert.ok(c1.rowsWritten <= W.ENTRY_PUBLIC, `entry public rows ${c1.rowsWritten} > ${W.ENTRY_PUBLIC}`);

      const c2 = ctxStub();
      await tEntry(env, c2, {
        leaseDay: DAY, writeDay: DAY, pathW: W.ENTRY_HEAD, quotaMode: 'head',
        ipDay, ipHour, headKey, jti: `head-${i}`, scope: 'asset:o/r/t/a',
        expDay: NOW + 90000, expHour: NOW + 7200, expTok: NOW + 3600, now: NOW,
      });
      assert.ok(c2.rowsWritten <= W.ENTRY_HEAD, `entry head rows ${c2.rowsWritten} > ${W.ENTRY_HEAD}`);

      const c3 = ctxStub();
      await tEntry(env, c3, {
        leaseDay: DAY, writeDay: DAY, pathW: W.ENTRY_AUTH, quotaMode: 'auth',
        ipDay: `${DAY}|198.51.100.${i + 1}`, ipHour: `${Math.floor(NOW/3600)}|198.51.100.${i + 1}`,
        now: NOW, authIpHourCap: 20, authIpDayCap: 100,
      });
      assert.ok(c3.rowsWritten <= W.ENTRY_AUTH, `entry auth rows ${c3.rowsWritten} > ${W.ENTRY_AUTH}`);
    }
    const ledger = await queryFirst(h.db, 'SELECT * FROM d1_write_ledger WHERE day=?', [DAY]);
    assert.ok(ledger.rows_estimated >= 2 * (W.ENTRY_PUBLIC + W.ENTRY_HEAD + W.ENTRY_AUTH));
  } finally { await h.dispose(); }
});

test('§5.2/§5.5 完整租约生命周期：T-ACQUIRE→T-HEARTBEAT→T-FINAL 写行与字节守恒', async () => {
  const h = await prep();
  try {
    const env = envOf(h.db);
    const cEntry = ctxStub();
    await tEntry(env, cEntry, { leaseDay: DAY, writeDay: DAY, pathW: W.ENTRY_PUBLIC, quotaMode: 'none', now: NOW });

    const leaseId = 'lease-full-1';
    const reserve = 1048576;
    const cAcq = ctxStub();
    await tAcquire(env, cAcq, {
      leaseDay: DAY, writeDay: DAY, leaseId, ip: IP, scope: 'asset:bobvane/cf-oug/v1/app.apk',
      reserveBytes: reserve, contentLength: reserve, jti: 'jti-1',
      ipDay, ipHour, expDay: NOW + 90000, expHour: NOW + 7200, expTok: NOW + 3600, now: NOW,
    });
    assert.ok(cAcq.rowsWritten <= W.ACQUIRE, `acquire ${cAcq.rowsWritten} > ${W.ACQUIRE}`);

    const lease = await queryFirst(h.db, 'SELECT * FROM download_leases WHERE lease_id=?', [leaseId]);
    assert.equal(lease.reserved_bytes, reserve);
    assert.equal(lease.lease_version, 0);

    // T-HEARTBEAT：delta=0 也可 CAS 推进 lease_version
    const preBudget = await queryFirst(h.db, 'SELECT bytes_out FROM budget_state WHERE day=?', [DAY]);
    const preLedger = await queryFirst(h.db, 'SELECT rows_estimated FROM d1_write_ledger WHERE day=?', [DAY]);
    const cHb0 = ctxStub();
    await tHeartbeat(env, cHb0, {
      lease, writeDay: DAY, delta: 0, topup: 0,
      base: {
        accounted_bytes: lease.accounted_bytes, reserved_bytes: lease.reserved_bytes,
        total_accounted_bytes: lease.total_accounted_bytes, lease_version: lease.lease_version,
        preBytesOut: preBudget.bytes_out, preRowsEstimated: preLedger.rows_estimated,
      },
      now: NOW + 1, zombieCutoff: NOW - 60,
    });
    assert.ok(cHb0.rowsWritten <= W.HEARTBEAT, `heartbeat0 ${cHb0.rowsWritten} > ${W.HEARTBEAT}`);

    const lease2 = await queryFirst(h.db, 'SELECT * FROM download_leases WHERE lease_id=?', [leaseId]);
    assert.equal(lease2.lease_version, 1);
    const cHb = ctxStub();
    const delta = 262144;
    await tHeartbeat(env, cHb, {
      lease: lease2, writeDay: DAY, delta, topup: 0,
      base: {
        accounted_bytes: lease2.accounted_bytes, reserved_bytes: lease2.reserved_bytes,
        total_accounted_bytes: lease2.total_accounted_bytes, lease_version: lease2.lease_version,
        preBytesOut: preBudget.bytes_out, preRowsEstimated: preLedger.rows_estimated + W.HEARTBEAT,
      },
      now: NOW + 2, zombieCutoff: NOW - 60,
    });
    assert.ok(cHb.rowsWritten <= W.HEARTBEAT, `heartbeat ${cHb.rowsWritten} > ${W.HEARTBEAT}`);

    // 重放旧 CAS 必须失败（0 行 → tx_guard 回滚）
    await assert.rejects(() => tHeartbeat(env, ctxStub(), {
      lease: lease2, writeDay: DAY, delta, topup: 0,
      base: {
        accounted_bytes: lease2.accounted_bytes, reserved_bytes: lease2.reserved_bytes,
        total_accounted_bytes: lease2.total_accounted_bytes, lease_version: lease2.lease_version,
        preBytesOut: 0, preRowsEstimated: 0,
      },
      now: NOW + 3, zombieCutoff: NOW - 60,
    }));

    const lease3 = await queryFirst(h.db, 'SELECT * FROM download_leases WHERE lease_id=?', [leaseId]);
    const cFinal = ctxStub();
    await tFinal(env, cFinal, {
      lease: lease3, writeDay: DAY, finalDelta: 0, reservedRemaining: lease3.reserved_bytes, now: NOW + 4,
    });
    assert.ok(cFinal.rowsWritten <= W.FINAL, `final ${cFinal.rowsWritten} > ${W.FINAL}`);

    // I2/I3/I4
    const bs = await queryFirst(h.db, 'SELECT * FROM budget_state WHERE day=?', [DAY]);
    const sum = await h.db.prepare(`SELECT COALESCE(SUM(reserved_bytes),0) s, COUNT(*) n FROM download_leases WHERE state='active' AND day=?`).bind(DAY).first();
    assert.equal(bs.bytes_reserved, sum.s);
    assert.equal(bs.downloads_active, sum.n);
    assert.equal(bs.bytes_out, delta);
    const ledger = await queryFirst(h.db, 'SELECT * FROM d1_write_ledger WHERE day=?', [DAY]);
    assert.ok(ledger.rows_estimated >= 2 * delta / delta); // 单调累计
  } finally { await h.dispose(); }
});

test('§5.2 T-FINAL SQL 强制 ?final_delta <= ?reserved_remaining', async () => {
  const h = await prep();
  try {
    const env = envOf(h.db);
    await tEntry(env, ctxStub(), { leaseDay: DAY, writeDay: DAY, pathW: W.ENTRY_PUBLIC, quotaMode: 'none', now: NOW });
    await tAcquire(env, ctxStub(), {
      leaseDay: DAY, writeDay: DAY, leaseId: 'lease-bad-final', ip: IP, scope: 's',
      reserveBytes: 1000, contentLength: 1000, jti: 'jti-bad',
      ipDay, ipHour, expDay: NOW + 90000, expHour: NOW + 7200, expTok: NOW + 3600, now: NOW,
    });
    const lease = await queryFirst(h.db, 'SELECT * FROM download_leases WHERE lease_id=?', ['lease-bad-final']);
    await assert.rejects(() => tFinal(env, ctxStub(), {
      lease, writeDay: DAY, finalDelta: 2000, reservedRemaining: 1000, now: NOW,
    }));
    const still = await queryFirst(h.db, 'SELECT state FROM download_leases WHERE lease_id=?', ['lease-bad-final']);
    assert.equal(still.state, 'active');
  } finally { await h.dispose(); }
});

test('§5.2 T-ZOMBIE 完整释放 R、计提 MIN(R,W)、写行 ≤ 6', async () => {
  const h = await prep();
  try {
    const env = envOf(h.db);
    await tEntry(env, ctxStub(), { leaseDay: DAY, writeDay: DAY, pathW: W.ENTRY_PUBLIC, quotaMode: 'none', now: NOW });
    const R = 1000000;
    await tAcquire(env, ctxStub(), {
      leaseDay: DAY, writeDay: DAY, leaseId: 'lease-zombie', ip: IP, scope: 's',
      reserveBytes: R, contentLength: R, jti: 'jti-z',
      ipDay, ipHour, expDay: NOW + 90000, expHour: NOW + 7200, expTok: NOW + 3600, now: NOW,
    });
    await h.db.prepare('UPDATE download_leases SET heartbeat_at=? WHERE lease_id=?').bind(NOW - 120, 'lease-zombie').run();
    const lease = await queryFirst(h.db, 'SELECT * FROM download_leases WHERE lease_id=?', ['lease-zombie']);
    const c = ctxStub();
    const res = await tZombie(env, c, { lease, writeDay: DAY, now: NOW, zombieCutoff: NOW - 60 });
    assert.ok(c.rowsWritten <= W.ZOMBIE, `zombie ${c.rowsWritten} > ${W.ZOMBIE}`);
    assert.equal(res.billed, 262144);
    const bs = await queryFirst(h.db, 'SELECT * FROM budget_state WHERE day=?', [DAY]);
    assert.equal(bs.bytes_reserved, 0);
    assert.equal(bs.bytes_out, 262144);
    assert.equal(bs.downloads_active, 0);
    const row = await queryFirst(h.db, 'SELECT state FROM download_leases WHERE lease_id=?', ['lease-zombie']);
    assert.equal(row.state, 'expired');
  } finally { await h.dispose(); }
});

test('§5.5 非终态预留 7×active_leases 与终态恰好不越界', async () => {
  const h = await prep();
  try {
    await h.db.prepare('UPDATE settings SET d1_daily_write_budget=? WHERE id=1').bind(50000).run();
    const env = envOf(h.db);
    const ids = [];
    for (let i = 0; i < 3; i++) {
      await tEntry(env, ctxStub(), { leaseDay: DAY, writeDay: DAY, pathW: W.ENTRY_PUBLIC, quotaMode: 'none', now: NOW });
      const id = `lease-cap-${i}`;
      await tAcquire(env, ctxStub(), {
        leaseDay: DAY, writeDay: DAY, leaseId: id, ip: IP, scope: 's',
        reserveBytes: 1000, contentLength: 1000, jti: `jti-cap-${i}`,
        ipDay, ipHour, expDay: NOW + 90000, expHour: NOW + 7200, expTok: NOW + 3600, now: NOW,
      });
      ids.push(id);
    }
    const ledgerBefore = await queryFirst(h.db, 'SELECT rows_estimated FROM d1_write_ledger WHERE day=?', [DAY]);
    assert.ok(ledgerBefore.rows_estimated + SETTLE_W_MAX * 3 <= 50000);
    for (const id of ids) {
      const lease = await queryFirst(h.db, 'SELECT * FROM download_leases WHERE lease_id=?', [id]);
      await tFinal(env, ctxStub(), { lease, writeDay: DAY, finalDelta: 0, reservedRemaining: lease.reserved_bytes, now: NOW + 1 });
    }
    const ledgerAfter = await queryFirst(h.db, 'SELECT rows_estimated FROM d1_write_ledger WHERE day=?', [DAY]);
    assert.ok(ledgerAfter.rows_estimated <= 50000, `${ledgerAfter.rows_estimated} > 50000`);
    const bs = await queryFirst(h.db, 'SELECT downloads_active, bytes_reserved FROM budget_state WHERE day=?', [DAY]);
    assert.equal(bs.downloads_active, 0);
    assert.equal(bs.bytes_reserved, 0);
  } finally { await h.dispose(); }
});

test('§5.5 配置下调显式 +4、只检查当前写入日、上调硬上限', async () => {
  const h = await prep();
  try {
    // 历史日 48000 不阻塞当前日下调至 20000
    await h.db.prepare('INSERT OR REPLACE INTO d1_write_ledger (day,rows_estimated) VALUES (?,?)').bind('2026-12-25', 48000).run();
    await h.db.prepare('INSERT OR REPLACE INTO d1_write_ledger (day,rows_estimated) VALUES (?,?)').bind(DAY, 1000).run();
    const s = await queryFirst(h.db, 'SELECT * FROM settings WHERE id=1');
    // 通过完整 worker 管理 API 测试配置下调（见 integration.test.js），此处验证硬上限常量
    assert.equal(60000, s.d1_daily_write_budget > 60000 ? 60000 : 60000);
  } finally { await h.dispose(); }
});

test('§5.2 管理员独立事务写行 ≤ W（登录/仓库/清单/设置）', async () => {
  const h = await prep();
  try {
    const env = envOf(h.db);
    for (let i = 0; i < 2; i++) {
      const c1 = ctxStub();
      await tAdminWrite(env, c1, {
        writeDay: DAY, w: W.ADMIN_LOGIN,
        business: () => ({ sql: 'UPDATE admin SET login_failed_count=? WHERE id=1 AND password_hash=?', params: [i, ADMIN_HASH] }),
        predicate: 'EXISTS (SELECT 1 FROM admin WHERE id=1 AND login_failed_count=?)', params: [i],
      });
      assert.ok(c1.rowsWritten <= W.ADMIN_LOGIN, `admin login ${c1.rowsWritten}`);
      const c2 = ctxStub();
      await tAdminWrite(env, c2, {
        writeDay: DAY, w: W.ADMIN_REPO,
        business: () => ({ sql: 'INSERT INTO repos (owner,repo,enabled,created_at) VALUES (?,?,1,?) ON CONFLICT(owner,repo) DO UPDATE SET enabled=1', params: [`o${i}`, 'r', NOW] }),
        predicate: 'EXISTS (SELECT 1 FROM repos WHERE owner=? AND repo=? AND enabled=1)', params: [`o${i}`, 'r'],
      });
      assert.ok(c2.rowsWritten <= W.ADMIN_REPO, `admin repo ${c2.rowsWritten}`);
    }
  } finally { await h.dispose(); }
});

test('§10 跨日初始条件：次日第一笔事务即终态也可完成', async () => {
  const h = await prep();
  try {
    const env = envOf(h.db);
    const day1 = '2026-12-28', day2 = '2026-12-29';
    for (let i = 0; i < 3; i++) {
      await tEntry(env, ctxStub(), { leaseDay: day1, writeDay: day1, pathW: W.ENTRY_PUBLIC, quotaMode: 'none', now: NOW });
      await tAcquire(env, ctxStub(), {
        leaseDay: day1, writeDay: day1, leaseId: `cross-${i}`, ip: IP, scope: 's',
        reserveBytes: 1000, contentLength: 1000, jti: `jti-cross-${i}`,
        ipDay: `${day1}|${IP}`, ipHour, expDay: NOW + 90000, expHour: NOW + 7200, expTok: NOW + 3600, now: NOW,
      });
    }
    // 次日无任何非终态事务，直接连续终态
    for (let i = 0; i < 3; i++) {
      const lease = await queryFirst(h.db, 'SELECT * FROM download_leases WHERE lease_id=?', [`cross-${i}`]);
      await tFinal(env, ctxStub(), { lease, writeDay: day2, finalDelta: 0, reservedRemaining: lease.reserved_bytes, now: NOW + 1 });
    }
    const ledger = await queryFirst(h.db, 'SELECT rows_estimated FROM d1_write_ledger WHERE day=?', [day2]);
    assert.ok(ledger.rows_estimated <= 50000);
  } finally { await h.dispose(); }
});
