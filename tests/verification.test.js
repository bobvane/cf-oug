// §10 完整验证清单补充项（缓存/Range/未知长度/Git/重定向/7429/读行校准）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Miniflare } from 'miniflare';
import { MockAgent } from 'undici';
import { SCHEMA_SQL, ADMIN_HASH } from './harness.mjs';
import { encodeB64uRef, buildDownloadUrl } from '../src/lib/path.js';
import { tEntry, tAcquire, tUpgrade, tTierC, tCleanup } from '../src/data/budget.js';
import { ctxStub } from './harness.mjs';
import { utcDay } from '../src/lib/time.js';

const SHA = 'a'.repeat(64);
let ipCounter = 100;

async function workerWithMock(setupMock) {
  const ip = `203.0.113.${ipCounter++}`;
  const agent = new MockAgent();
  agent.disableNetConnect();
  setupMock(agent);
  const mf = new Miniflare({
    modules: true, scriptPath: 'dist/worker.js',
    compatibilityDate: '2026-08-06',
    d1Databases: { DB: 'cf-oug-verify' },
    cacheAPI: true,
    fetchMock: agent,
    bindings: {
      TOKEN_SECRET: 'test-token-secret-0123456789abcdef',
      SESSION_SECRET: 'test-session-secret-0123456789abcdef',
      IP_HASH_SECRET: 'test-ip-hash-secret-0123456789abcdef',
    },
  });
  const db = await mf.getD1Database('DB');
  for (const sql of SCHEMA_SQL.split(';').map(s => s.trim()).filter(Boolean)) await db.prepare(sql).run();
  const now = Math.floor(Date.now() / 1000);
  await db.prepare('INSERT OR REPLACE INTO admin (id,password_hash,password_epoch,updated_at) VALUES (1,?,1,?)').bind(ADMIN_HASH, now).run();
  await db.prepare('INSERT OR REPLACE INTO repos (owner,repo,enabled,created_at) VALUES (?,?,1,?)').bind('bobvane', 'cf-oug', now).run();
  await db.prepare('INSERT OR REPLACE INTO release_manifest (owner,repo,channel,version,version_code,tag,asset_name,sha256,mandatory,release_notes,enabled,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,1,?)')
    .bind('bobvane', 'cf-oug', 'stable', '1.0.0', 1, 'v1.0.0', 'app.apk', SHA, 0, 'notes', now).run();
  return {
    mf, db, agent,
    fetch: (p, init = {}) => mf.dispatchFetch(`http://gh.bobvane.top${p}`, {
      ...init, headers: { 'cf-connecting-ip': ip, ...(init.headers || {}) },
    }),
    token: async scope => {
      const r = await mf.dispatchFetch('http://gh.bobvane.top/v1/auth/token', {
        method: 'POST', headers: { 'cf-connecting-ip': ip, 'content-type': 'application/json' },
        body: JSON.stringify({ scope }),
      });
      return (await r.json()).token;
    },
    dispose: () => mf.dispose(),
  };
}

function mockRelease(agent, { body = new Uint8Array(600000).fill(3), etag = '"v1"', lastModified = 'Mon, 01 Jan 2026 00:00:00 GMT', status = 200 } = {}) {
  const pool = agent.get('https://github.com');
  const path = '/bobvane/cf-oug/releases/download/v1.0.0/app.apk';
  pool.intercept({ path, method: 'HEAD' }).reply(200, '', {
    headers: { 'content-length': String(body.length), etag, 'last-modified': lastModified, 'accept-ranges': 'bytes' },
  }).persist();
  pool.intercept({ path, method: 'GET' }).reply(opts => {
    const range = opts.headers.range;
    if (range) {
      const m = /^bytes=(\d+)-(\d+)$/.exec(range);
      if (!m) return { statusCode: 416, responseOptions: { headers: { 'content-range': `bytes */${body.length}` } } };
      const s = Number(m[1]), e = Math.min(Number(m[2]), body.length - 1);
      if (s > e || s >= body.length) return { statusCode: 416, responseOptions: { headers: { 'content-range': `bytes */${body.length}` } } };
      const slice = body.subarray(s, e + 1);
      return {
        statusCode: 206,
        data: slice,
        responseOptions: { headers: { 'content-length': String(slice.length), 'content-range': `bytes ${s}-${e}/${body.length}`, etag, 'last-modified': lastModified } },
      };
    }
    return { statusCode: status, data: body, responseOptions: { headers: { 'content-length': String(body.length), etag, 'last-modified': lastModified } } };
  }).persist();
}

test('§6.2/§6.4 缓存命中、Range 切片、If-Range 精确 HTTP-date 与 304', async () => {
  const body = new Uint8Array(4096).fill(9);
  const w = await workerWithMock(a => mockRelease(a, { body }));
  try {
    await w.db.prepare('UPDATE settings SET cache_release_attachments=1 WHERE id=1').run();
    const tok = await w.token('asset:bobvane/cf-oug/v1.0.0/app.apk');
    const url = buildDownloadUrl('bobvane', 'cf-oug', 'v1.0.0', 'app.apk');
    const h = { authorization: `Bearer ${tok}` };

    // 首次：上游 200，写入完整 200 缓存
    const r1 = await w.fetch(url, { headers: h });
    assert.equal(r1.status, 200);
    assert.equal((await r1.arrayBuffer()).byteLength, 4096);

    // 第二次：缓存命中，Range 切片
    const r2 = await w.fetch(url, { headers: { ...h, range: 'bytes=100-199' } });
    assert.equal(r2.status, 206);
    assert.equal((await r2.arrayBuffer()).byteLength, 100);

    // If-Range 日期精确相等 → 206
    const r3 = await w.fetch(url, { headers: { ...h, range: 'bytes=0-99', 'if-range': 'Mon, 01 Jan 2026 00:00:00 GMT' } });
    assert.equal(r3.status, 206);
    assert.equal((await r3.arrayBuffer()).byteLength, 100);

    // If-Range 日期不精确匹配 → 忽略 Range，完整 200
    const r4 = await w.fetch(url, { headers: { ...h, range: 'bytes=0-99', 'if-range': 'Sun, 31 Dec 2025 00:00:00 GMT' } });
    assert.equal(r4.status, 200);
    assert.equal((await r4.arrayBuffer()).byteLength, 4096);

    // If-Range 弱 ETag → 忽略 Range，完整 200
    const r5 = await w.fetch(url, { headers: { ...h, range: 'bytes=0-99', 'if-range': 'W/"v1"' } });
    assert.equal(r5.status, 200);

    // 缓存条件 304
    const r6 = await w.fetch(url, { headers: { ...h, 'if-none-match': '"v1"' } });
    assert.equal(r6.status, 304);

    // 缓存 Range 越界 → 416
    const r7 = await w.fetch(url, { headers: { ...h, range: 'bytes=99999-' } });
    assert.equal(r7.status, 416);
  } finally { await w.dispose(); }
});

test('§5.1/§5.2 600 KiB 多 chunk 心跳 + 字节守恒 + 读行校准', async () => {
  const body = new Uint8Array(600000).fill(5);
  const w = await workerWithMock(a => mockRelease(a, { body }));
  try {
    const tok = await w.token('asset:bobvane/cf-oug/v1.0.0/app.apk');
    const url = buildDownloadUrl('bobvane', 'cf-oug', 'v1.0.0', 'app.apk');
    const r = await w.fetch(url, { headers: { authorization: `Bearer ${tok}` } });
    assert.equal(r.status, 200);
    const got = new Uint8Array(await r.arrayBuffer());
    assert.equal(got.length, body.length);
    const bs = await w.db.prepare('SELECT * FROM budget_state').first();
    assert.equal(bs.bytes_out, body.length);
    assert.equal(bs.bytes_reserved, 0);
    assert.equal(bs.downloads_active, 0);
    const l = await w.db.prepare('SELECT state, accounted_bytes, reserved_bytes FROM download_leases').all();
    assert.equal(l.results.length, 1);
    assert.equal(l.results[0].state, 'settled');
    assert.equal(l.results[0].accounted_bytes, body.length);
    assert.equal(l.results[0].reserved_bytes, 0);
    const ledger = await w.db.prepare('SELECT rows_estimated FROM d1_write_ledger').first();
    assert.ok(ledger.rows_estimated <= 100, `rows_estimated ${ledger.rows_estimated}`);
  } finally { await w.dispose(); }
});

test('§7.3 重定向逐跳校验：仅已授权 Release 链可跳签名主机，Location 不泄露', async () => {
  const body = new Uint8Array(128).fill(1);
  const w = await workerWithMock(a => {
    // 未授权路径直跳签名主机 → 拒绝
    a.get('https://raw.githubusercontent.com').intercept({ path: '/o/r/main/a.txt', method: 'HEAD' })
      .reply(302, '', { headers: { location: 'https://release-assets.githubusercontent.com/x?sig=SECRET' } });
    const gh = a.get('https://github.com');
    const path = '/bobvane/cf-oug/releases/download/v1.0.0/app.apk';
    gh.intercept({ path, method: 'HEAD' }).reply(302, '', { headers: { location: 'https://release-assets.githubusercontent.com/asset?sig=SECRET' } });
    gh.intercept({ path, method: 'GET' }).reply(302, '', { headers: { location: 'https://release-assets.githubusercontent.com/asset?sig=SECRET' } });
    a.get('https://release-assets.githubusercontent.com').intercept({ path: '/asset?sig=SECRET', method: 'HEAD' })
      .reply(200, '', { headers: { 'content-length': '128', etag: '"v1"' } });
    a.get('https://release-assets.githubusercontent.com').intercept({ path: () => true, method: 'GET' })
      .reply(200, body, { headers: { 'content-length': '128', etag: '"v1"' } });
  });
  try {
    const tokUpdate = await w.token('update');
    const rRaw = await w.fetch('/gh/bobvane/cf-oug/raw/' + encodeB64uRef('main') + '/a.txt', {
      headers: { authorization: `Bearer ${tokUpdate}` },
    });
    assert.equal(rRaw.status, 502, await rRaw.clone().text());
    assert.ok(!(await rRaw.text()).includes('SECRET'));

    const tokAsset = await w.token('asset:bobvane/cf-oug/v1.0.0/app.apk');
    const rOk = await w.fetch(buildDownloadUrl('bobvane', 'cf-oug', 'v1.0.0', 'app.apk'), {
      headers: { authorization: `Bearer ${tokAsset}` },
    });
    assert.equal(rOk.status, 200, await rOk.clone().text());
    assert.equal((await rOk.arrayBuffer()).byteLength, 128);
    assert.equal(rOk.headers.get('location'), null);
  } finally { await w.dispose(); }
});

test('§7.4 Codeload 不支持 Range；§7.1 Git push 403', async () => {
  const body = new Uint8Array(512).fill(6);
  const w = await workerWithMock(a => {
    a.get('https://codeload.github.com').intercept({ path: '/bobvane/cf-oug/zip/refs/tags/v1.0.0', method: 'HEAD' })
      .reply(200, '', { headers: { 'content-length': '512' } }).persist();
    a.get('https://codeload.github.com').intercept({ path: '/bobvane/cf-oug/zip/refs/tags/v1.0.0', method: 'GET' })
      .reply(200, body, { headers: { 'content-length': '512' } }).persist();
  });
  try {
    const tok = await w.token('repo:bobvane/cf-oug');
    const url = `/gh/bobvane/cf-oug/archive/refs/tags/${encodeB64uRef('v1.0.0')}.zip`;
    const r = await w.fetch(url, { headers: { authorization: `Bearer ${tok}`, range: 'bytes=0-9' } });
    assert.equal(r.status, 200, 'Codeload 忽略 Range 返回完整 200');
    assert.equal((await r.arrayBuffer()).byteLength, 512);
    const push = await w.fetch('/gh/bobvane/cf-oug.git/info/refs?service=git-receive-pack', {
      headers: { authorization: `Bearer ${tok}` },
    });
    assert.equal(push.status, 403);
  } finally { await w.dispose(); }
});

test('§7.6 Git 未知长度：32 MiB 预占与 T-UPGRADE', async () => {
  const h = await (async () => {
    const { createHarness } = await import('./harness.mjs');
    return createHarness();
  })();
  try {
    const day = utcDay();
    const now = Math.floor(Date.now() / 1000);
    await tEntry({ DB: h.db }, ctxStub(), { leaseDay: day, writeDay: day, pathW: 6, quotaMode: 'none', now });
    const reserve = 33554432;
    await tAcquire({ DB: h.db }, ctxStub(), {
      leaseDay: day, writeDay: day, leaseId: 'git-1', ip: '203.0.113.99', scope: 'repo:bobvane/cf-oug',
      reserveBytes: reserve, contentLength: null, jti: 'git-jti',
      ipDay: `${day}|203.0.113.99`, ipHour: `${Math.floor(now/3600)}|203.0.113.99`,
      expDay: now + 90000, expHour: now + 7200, expTok: now + 3600, now,
    });
    const lease = await h.db.prepare('SELECT * FROM download_leases WHERE lease_id=?').bind('git-1').first();
    assert.equal(lease.content_length, null);
    assert.equal(lease.reserved_bytes, reserve);
    const c = ctxStub();
    await tUpgrade({ DB: h.db }, c, {
      lease, writeDay: day, grow: 1048576, fullLength: 34603008, reserveRange: reserve,
      now: now + 1, zombieCutoff: now - 60,
    });
    assert.ok(c.rowsWritten <= 6, `upgrade rows ${c.rowsWritten}`);
    const after = await h.db.prepare('SELECT reserved_bytes, content_length FROM download_leases WHERE lease_id=?').bind('git-1').first();
    assert.equal(after.reserved_bytes, 34603008);
    assert.equal(after.content_length, 34603008);
  } finally { await h.dispose(); }
});

test('§5.8 Tier C 与清理任务写行上界；§5.6 7429 禁止同 claim 重试静态审计', async () => {
  const h = await (async () => {
    const { createHarness } = await import('./harness.mjs');
    return createHarness();
  })();
  try {
    const day = utcDay();
    const now = Math.floor(Date.now() / 1000);
    const tc = ctxStub();
    await tTierC({ DB: h.db }, tc, {
      writeDay: day, leaseDay: day,
      repoStats: [{ day, owner: 'bobvane', repo: 'cf-oug', requests: 1, downloads: 1, bytes_out: 100 }],
      logs: [{ ts: now, kind: 'get', status: 200 }, { ts: now, kind: 'get', status: 200 }],
    });
    assert.ok(tc.rowsWritten <= 9, `Tier C rows ${tc.rowsWritten}`);
    const cc = ctxStub();
    await tCleanup({ DB: h.db }, cc, { writeDay: day, now, zombieCutoff: now - 60, windowCap: 262144 });
    assert.ok(cc.rowsWritten <= 403, `cleanup rows ${cc.rowsWritten}`);
  } finally { await h.dispose(); }

  const src = readFileSync(new URL('../src/data/db.js', import.meta.url), 'utf8');
  assert.ok(src.includes('写事务 7429/超时/结果不确定一律禁止同 claim 重试'));
  assert.ok(!src.includes('retry('), 'no write retry loop');
});

test('§5.9 失败 batch 本地语义：回滚后账本不增；平台计量门禁保留为非生产 Cloudflare 待验证', async () => {
  const h = await (async () => {
    const { createHarness } = await import('./harness.mjs');
    return createHarness();
  })();
  try {
    const day = utcDay();
    const now = Math.floor(Date.now() / 1000);
    const w = await workerWithMock(() => {});
    await w.dispose();
    // T-ENTRY 拒绝路径（circuit_open=1）在写前只读检查拦截，B2 账本 0 行
    await h.db.prepare('UPDATE settings SET circuit_open=1 WHERE id=1').run();
    const { preWriteAuthoritativeCheck } = await import('../src/data/budget.js');
    await assert.rejects(() => preWriteAuthoritativeCheck({ DB: h.db }, ctxStub(), {
      leaseDay: day, writeDay: day, pathW: 6, isDownload: true,
    }));
    const ledger = await h.db.prepare('SELECT * FROM d1_write_ledger').all();
    assert.equal(ledger.results.length, 0);
    // 注意：这不等于 Cloudflare 平台失败 batch 的 Rows written 为零；
    // §5.5/§10 的非生产 Cloudflare Worker/D1 实测门禁仍为未通过状态。
  } finally { await h.dispose(); }
});
