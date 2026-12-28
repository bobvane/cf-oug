// 完整 Worker 集成测试（真实 workerd + D1 + Cache API + fetchMock 上游）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Miniflare } from 'miniflare';
import { MockAgent, setGlobalDispatcher } from 'undici';
import { SCHEMA_SQL, TEST_PASSWORD, ADMIN_HASH } from './harness.mjs';
import { encodeB64uRef, buildDownloadUrl } from '../src/lib/path.js';

const SHA = 'a'.repeat(64);
let ipCounter = 50;

async function makeWorker({ mockAgent } = {}) {
  const ip = `203.0.113.${ipCounter++}`;
  const mf = new Miniflare({
    modules: true,
    scriptPath: 'dist/worker.js',
    compatibilityDate: '2026-08-06',
    d1Databases: { DB: 'cf-oug-integration' },
    cacheAPI: true,
    bindings: {
      TOKEN_SECRET: 'test-token-secret-0123456789abcdef',
      SESSION_SECRET: 'test-session-secret-0123456789abcdef',
      IP_HASH_SECRET: 'test-ip-hash-secret-0123456789abcdef',
    },
    ...(mockAgent ? { fetchMock: mockAgent } : {}),
  });
  const db = await mf.getD1Database('DB');
  for (const sql of SCHEMA_SQL.split(';').map(s => s.trim()).filter(Boolean)) await db.prepare(sql).run();
  const now = Math.floor(Date.now() / 1000);
  await db.prepare('INSERT OR REPLACE INTO admin (id,password_hash,password_epoch,updated_at) VALUES (1,?,1,?)').bind(ADMIN_HASH, now).run();
  await db.prepare('INSERT OR REPLACE INTO repos (owner,repo,enabled,created_at) VALUES (?,?,1,?)').bind('bobvane', 'cf-oug', now).run();
  await db.prepare('INSERT OR REPLACE INTO release_manifest (owner,repo,channel,version,version_code,tag,asset_name,sha256,mandatory,release_notes,enabled,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,1,?)')
    .bind('bobvane', 'cf-oug', 'stable', '1.0.0', 1, 'v1.0.0', 'app.apk', SHA, 0, 'notes', now).run();
  return {
    mf, db,
    fetch: (p, init = {}) => mf.dispatchFetch(`http://gh.bobvane.top${p}`, {
      ...init,
      headers: { 'cf-connecting-ip': ip, ...(init.headers || {}) },
    }),
    dispose: () => mf.dispose(),
  };
}

test('§3.1 /healthz 0 D1、/v1/status 计 B1、授权与更新检查', async () => {
  const w = await makeWorker();
  try {
    const hz = await w.fetch('/healthz');
    assert.equal(hz.status, 200);
    assert.equal(await hz.text(), 'ok');
    let bs = await w.db.prepare('SELECT requests FROM budget_state').first();
    assert.equal(bs, null);

    const st = await w.fetch('/v1/status');
    assert.equal(st.status, 200);
    const stJson = await st.json();
    assert.equal(stJson.protocol_version, 'v1');
    bs = await w.db.prepare('SELECT requests FROM budget_state').first();
    assert.equal(bs.requests, 1);

    const auth = await w.fetch('/v1/auth/token', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: 'update' }),
    });
    assert.equal(auth.status, 200);
    const { token } = await auth.json();
    assert.ok(token);

    const upd = await w.fetch('/v1/update?owner=bobvane&repo=cf-oug', {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(upd.status, 200);
    const u = await upd.json();
    assert.equal(u.sha256, SHA);
    assert.equal(u.version, '1.0.0');
    assert.equal(u.downloadUrl, buildDownloadUrl('bobvane', 'cf-oug', 'v1.0.0', 'app.apk'));

    const denied = await w.fetch('/v1/auth/token', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: 'repo:evil/x' }),
    });
    assert.equal(denied.status, 403);
  } finally { await w.dispose(); }
});

function splitCookies(resp) {
  return String(resp.headers.get('set-cookie') || '').split(/,\s*(?=__Host-|csrf_form=)/);
}

test('§8.2 管理员登录、__Host- Cookie、仓库/设置/清单管理', async () => {
  const w = await makeWorker();
  try {
    const loginPage = await w.fetch('/admin/login');
    assert.equal(loginPage.status, 200);
    const csrfCookie = /csrf_form=([^;]+)/.exec(loginPage.headers.get('set-cookie') || '')?.[1];
    assert.ok(csrfCookie);

    const bad = await w.fetch('/admin/login', {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: `csrf_form=${csrfCookie}` },
      body: JSON.stringify({ password: 'wrong-password' }),
    });
    assert.equal(bad.status, 401);

    const ok = await w.fetch('/admin/login', {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: `csrf_form=${csrfCookie}` },
      body: JSON.stringify({ password: TEST_PASSWORD }),
    });
    assert.equal(ok.status, 200);
    const cookies = splitCookies(ok);
    const sessionCookie = cookies.find(c => c.includes('__Host-cf_oug_session=') && !c.includes('=;'));
    assert.ok(sessionCookie, 'session cookie present');
    assert.ok(sessionCookie.includes('Path=/; Secure; HttpOnly; SameSite=Strict'));
    assert.ok(!sessionCookie.includes('Domain'), 'no Domain attribute');
    const sid = /__Host-cf_oug_session=([^;]+)/.exec(sessionCookie)[1];
    const csrf = /__Host-cf_oug_csrf=([^;]+)/.exec(cookies.join(';'))[1];
    const ah = { cookie: `__Host-cf_oug_session=${sid}; __Host-cf_oug_csrf=${csrf}`, 'x-csrf-token': csrf, 'content-type': 'application/json' };

    const dash = await w.fetch('/admin/dashboard', { headers: ah });
    assert.equal(dash.status, 200);
    assert.ok((await dash.text()).includes('CF-OUG 管理面板'));

    const repo = await w.fetch('/admin/repos', { method: 'POST', headers: ah, body: JSON.stringify({ owner: 'octocat', repo: 'hello' }) });
    assert.equal(repo.status, 200);

    const settings = await w.fetch('/admin/settings', { method: 'POST', headers: ah, body: JSON.stringify({ daily_download_cap: 4000 }) });
    assert.equal(settings.status, 200);
    const s = await w.db.prepare('SELECT daily_download_cap FROM settings WHERE id=1').first();
    assert.equal(s.daily_download_cap, 4000);

    const overCap = await w.fetch('/admin/settings', { method: 'POST', headers: ah, body: JSON.stringify({ d1_daily_write_budget: 90000 }) });
    assert.equal(overCap.status, 400); // Free 硬上限 60000

    const noCsrf = await w.fetch('/admin/settings', { method: 'POST', headers: { cookie: ah.cookie, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(noCsrf.status, 403);

    const guide = await w.fetch('/admin/agent-guide', { headers: ah });
    assert.equal(guide.status, 200);
    assert.ok((await guide.json()).guide.includes('CF-OUG AI Agent'));
  } finally { await w.dispose(); }
});

test('§5.6/§5.2 熔断与 Tier B 前置限流：写前只读权威检查零写调用', async () => {
  const w = await makeWorker();
  try {
    await w.db.prepare('UPDATE settings SET circuit_open=1 WHERE id=1').run();
    const r = await w.fetch('/v1/status');
    assert.equal(r.status, 503);
    const ledger = await w.db.prepare('SELECT * FROM d1_write_ledger').all();
    assert.equal(ledger.results.length, 0, 'circuit_open 在写前只读检查拦截，零 B2 账本写入');

    await w.db.prepare('UPDATE settings SET circuit_open=0 WHERE id=1').run();
    // 连续高飞 /v1/status（Tier B 60/min，首次熔断请求已计 1 次），第 60 次在 T-ENTRY 前 429
    for (let i = 0; i < 59; i++) assert.equal((await w.fetch('/v1/status')).status, 200);
    const burst = await w.fetch('/v1/status');
    assert.equal(burst.status, 429);
    const bs = await w.db.prepare('SELECT requests FROM budget_state').first();
    assert.equal(bs.requests, 59, 'Tier B 在 T-ENTRY 之前拦截');
  } finally { await w.dispose(); }
});

test('§7.1/§4.2 路径安全与令牌范围', async () => {
  const w = await makeWorker();
  try {
    const auth = await w.fetch('/v1/auth/token', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: 'update' }),
    });
    const { token } = await auth.json();
    const badTag = encodeB64uRef('../etc');
    const r = await w.fetch(`/v1/download/bobvane/cf-oug/releases/download/${badTag}/app.apk`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(r.status, 403);
    const badAsset = await w.fetch(`/v1/download/bobvane/cf-oug/releases/download/${encodeB64uRef('v1.0.0')}/%252e%252e`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(badAsset.status, 400);
    const noToken = await w.fetch(`/v1/download/bobvane/cf-oug/releases/download/${encodeB64uRef('v1.0.0')}/app.apk`);
    assert.equal(noToken.status, 401);
  } finally { await w.dispose(); }
});

test('§5.3/§7.5 前置 416 与 304 不计下载；正常 GET 完整流式结算', async () => {
  const body = new Uint8Array(1000).fill(7);
  const agent = new MockAgent();
  agent.disableNetConnect();
  const pool = agent.get('https://github.com');
  const assetPath = '/bobvane/cf-oug/releases/download/v1.0.0/app.apk';
  pool.intercept({ path: assetPath, method: 'HEAD' }).reply(200, '', {
    headers: { 'content-length': '1000', etag: '"v1"', 'last-modified': 'Mon, 01 Jan 2026 00:00:00 GMT', 'accept-ranges': 'bytes' },
  }).persist();
  pool.intercept({ path: assetPath, method: 'GET' }).reply(opts => {
    if (opts.headers['if-none-match'] === '"v1"') return { statusCode: 304, responseOptions: { headers: { etag: '"v1"' } } };
    if (opts.headers.range === 'bytes=2000-') return { statusCode: 416, responseOptions: { headers: {} } };
    return { statusCode: 200, data: body, responseOptions: { headers: { 'content-length': '1000', etag: '"v1"' } } };
  }).persist();
  const w = await makeWorker({ mockAgent: agent });
  try {
    const auth = await w.fetch('/v1/auth/token', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scope: `asset:bobvane/cf-oug/v1.0.0/app.apk` }),
    });
    assert.equal(auth.status, 200);
    const { token } = await auth.json();
    const url = buildDownloadUrl('bobvane', 'cf-oug', 'v1.0.0', 'app.apk');
    const h = { authorization: `Bearer ${token}` };

    const r416 = await w.fetch(url, { headers: { ...h, range: 'bytes=2000-' } });
    assert.equal(r416.status, 416);
    const r304 = await w.fetch(url, { headers: { ...h, 'if-none-match': '"v1"' } });
    assert.equal(r304.status, 304);
    let bs = await w.db.prepare('SELECT downloads FROM budget_state').first();
    assert.equal(bs.downloads, 0, '前置 416/304 不计下载');

    const ok = await w.fetch(url, { headers: h });
    assert.equal(ok.status, 200);
    const got = new Uint8Array(await ok.arrayBuffer());
    assert.equal(got.length, 1000);
    assert.equal(got[999], 7);
    bs = await w.db.prepare('SELECT downloads, downloads_active, bytes_reserved, bytes_out FROM budget_state').first();
    assert.equal(bs.downloads, 1);
    assert.equal(bs.downloads_active, 0);
    assert.equal(bs.bytes_reserved, 0);
    assert.equal(bs.bytes_out, 1000);
  } finally { await w.dispose(); }
});

test('§5.5 配置下调只检查当前写入日：历史高峰不阻塞下调，当前日 +4 显式守卫', async () => {
  const w = await makeWorker();
  try {
    const loginPage = await w.fetch('/admin/login');
    const csrfCookie = /csrf_form=([^;]+)/.exec(loginPage.headers.get('set-cookie'))[1];
    const ok = await w.fetch('/admin/login', {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: `csrf_form=${csrfCookie}` },
      body: JSON.stringify({ password: TEST_PASSWORD }),
    });
    const cookies = splitCookies(ok);
    const sid = /__Host-cf_oug_session=([^;]+)/.exec(cookies.find(c => c.includes('__Host-cf_oug_session=')))[1];
    const csrf = /__Host-cf_oug_csrf=([^;]+)/.exec(cookies.join(';'))[1];
    const ah = { cookie: `__Host-cf_oug_session=${sid}; __Host-cf_oug_csrf=${csrf}`, 'x-csrf-token': csrf, 'content-type': 'application/json' };

    const day = new Date().toISOString().slice(0, 10);
    await w.db.prepare('INSERT OR REPLACE INTO d1_write_ledger (day, rows_estimated) VALUES (?,?)').bind('2026-12-25', 48000).run();
    await w.db.prepare('INSERT OR REPLACE INTO d1_write_ledger (day, rows_estimated) VALUES (?,?)').bind(day, 1000).run();
    const down = await w.fetch('/admin/settings', { method: 'POST', headers: ah, body: JSON.stringify({ d1_daily_write_budget: 20000 }) });
    assert.equal(down.status, 200, '历史日 48000 不阻塞当前日下调');
  } finally { await w.dispose(); }
});
