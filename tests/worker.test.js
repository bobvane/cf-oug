// CF-OUG v2 自动化测试：真实 workerd + MockAgent 上游（零 D1）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Miniflare } from 'miniflare';
import { MockAgent } from 'undici';
import { b64u, unb64u } from '../src/auth.js';
import { readFileSync } from 'node:fs';

const enc = new TextEncoder();

async function hashForTest(password, iterations = 1000) {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, key, 256,
  ));
  return `pbkdf2$${iterations}$${b64u(salt)}$${b64u(bits)}`;
}

const ADMIN_HASH = await hashForTest('AdminPass-12345678');
let ipCounter = 10;

async function makeWorker(setupMock, overrides = {}) {
  const ip = `198.51.100.${ipCounter++}`;
  const agent = new MockAgent();
  agent.disableNetConnect();
  if (setupMock) setupMock(agent);
  const mf = new Miniflare({
    modules: true,
    scriptPath: 'dist/worker.js',
    compatibilityDate: '2026-08-06',
    fetchMock: agent,
    bindings: {
      ALLOWED_REPOS: 'bobvane/cf-oug, bobvane/hongguo-tv',
      TOKEN_SECRET: 'test-token-secret-0123456789abcdef',
      ADMIN_PASSWORD_HASH: ADMIN_HASH,
      RATE_LIMIT_PER_MIN: '60',
      RATE_LIMIT_PER_HOUR: '600',
      DOWNLOAD_DAILY_BYTE_BUDGET: '1048576',
      ...overrides,
    },
  });
  return {
    mf,
    fetch: (path, init = {}) => mf.dispatchFetch(`http://localhost${path}`, {
      ...init,
      headers: { 'cf-connecting-ip': ip, ...(init.headers || {}) },
    }),
    token: async scope => {
      const r = await mf.dispatchFetch('http://localhost/v1/auth/token', {
        method: 'POST',
        headers: { 'cf-connecting-ip': ip, 'content-type': 'application/json' },
        body: JSON.stringify({ scope }),
      });
      assert.equal(r.status, 200, await r.clone().text());
      return (await r.json()).token;
    },
    dispose: () => mf.dispose(),
  };
}

function mockRelease(agent, body = new Uint8Array(500).fill(7), { redirect = false } = {}) {
  const path = '/bobvane/cf-oug/releases/download/v1.0.0/app.apk';
  const gh = agent.get('https://github.com');
  const headHeaders = { 'content-length': String(body.length), etag: '"v1"', 'accept-ranges': 'bytes' };
  if (redirect) {
    const loc = 'https://release-assets.githubusercontent.com/asset?sig=SECRET';
    gh.intercept({ path, method: 'HEAD' }).reply(302, '', { headers: { location: loc } }).persist();
    gh.intercept({ path, method: 'GET' }).reply(302, '', { headers: { location: loc } }).persist();
    const assets = agent.get('https://release-assets.githubusercontent.com');
    assets.intercept({ path: '/asset?sig=SECRET', method: 'HEAD' }).reply(200, '', { headers: headHeaders }).persist();
    assets.intercept({ path: '/asset?sig=SECRET', method: 'GET' }).reply(opts => {
      const range = opts.headers.range;
      if (!range) return { statusCode: 200, data: body, responseOptions: { headers: headHeaders } };
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (!m) return { statusCode: 416 };
      const s = Number(m[1]), e = Math.min(Number(m[2] || body.length - 1), body.length - 1);
      if (s > e || s >= body.length) return { statusCode: 416 };
      const slice = body.subarray(s, e + 1);
      return {
        statusCode: 206,
        data: slice,
        responseOptions: { headers: { 'content-length': String(slice.length), 'content-range': `bytes ${s}-${e}/${body.length}`, etag: '"v1"' } },
      };
    }).persist();
  } else {
    gh.intercept({ path, method: 'HEAD' }).reply(200, '', { headers: headHeaders }).persist();
    gh.intercept({ path, method: 'GET' }).reply(opts => {
      const range = opts.headers.range;
      if (!range) return { statusCode: 200, data: body, responseOptions: { headers: headHeaders } };
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (!m) return { statusCode: 416 };
      const s = Number(m[1]), e = Math.min(Number(m[2] || body.length - 1), body.length - 1);
      if (s > e || s >= body.length) return { statusCode: 416 };
      const slice = body.subarray(s, e + 1);
      return {
        statusCode: 206,
        data: slice,
        responseOptions: { headers: { 'content-length': String(slice.length), 'content-range': `bytes ${s}-${e}/${body.length}`, etag: '"v1"' } },
      };
    }).persist();
  }
}

test('健康检查、状态与令牌范围（白名单校验）', async () => {
  const w = await makeWorker(null);
  try {
    const hz = await w.fetch('/healthz');
    assert.equal(hz.status, 200);
    assert.equal(await hz.text(), 'ok');

    const st = await w.fetch('/v1/status');
    assert.equal(st.status, 200);
    const j = await st.json();
    assert.equal(j.protocol_version, 'v1');
    assert.deepEqual(j.repos, ['bobvane/cf-oug', 'bobvane/hongguo-tv']);

    const bad = await w.fetch('/v1/auth/token', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'repo:evil/x' }),
    });
    assert.equal(bad.status, 403);

    const tok = await w.token('asset:bobvane/cf-oug/v1.0.0/app.apk');
    assert.ok(tok.includes('.'));
  } finally { await w.dispose(); }
});

test('Release 下载、Range 206/416、重定向逐跳校验与 Location 隐藏', async () => {
  const body = new Uint8Array(500).fill(7);
  const w = await makeWorker(a => mockRelease(a, body, { redirect: true }));
  try {
    const tag = b64u('v1.0.0');
    const url = `/gh/bobvane/cf-oug/releases/download/${tag}/app.apk`;
    const tok = await w.token(`asset:bobvane/cf-oug/v1.0.0/app.apk`);
    const h = { authorization: `Bearer ${tok}` };

    const noAuth = await w.fetch(url);
    assert.equal(noAuth.status, 401);

    const full = await w.fetch(url, { headers: h });
    assert.equal(full.status, 200, await full.clone().text());
    assert.equal((await full.arrayBuffer()).byteLength, 500);
    assert.equal(full.headers.get('location'), null);

    const part = await w.fetch(url, { headers: { ...h, range: 'bytes=10-19' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), 'bytes 10-19/500');
    assert.equal((await part.arrayBuffer()).byteLength, 10);

    const bad = await w.fetch(url, { headers: { ...h, range: 'bytes=999-' } });
    assert.equal(bad.status, 416);
  } finally { await w.dispose(); }
});

test('路径穿越与范围令牌拒绝', async () => {
  const w = await makeWorker(a => mockRelease(a));
  try {
    const tok = await w.token('repo:bobvane/cf-oug');
    const badTag = b64u('../etc');
    const r1 = await w.fetch(`/gh/bobvane/cf-oug/releases/download/${badTag}/app.apk`, {
      headers: { authorization: `Bearer ${tok}` },
    });
    assert.equal(r1.status, 403);

    const r2 = await w.fetch(`/gh/bobvane/cf-oug/releases/download/${b64u('v1.0.0')}/%252e%252e`, {
      headers: { authorization: `Bearer ${tok}` },
    });
    assert.equal(r2.status, 403);

    const r3 = await w.fetch(`/gh/bobvane/cf-oug/releases/download/${b64u('v1.0.0')}/app.apk`, {
      headers: { authorization: `Bearer ${tok}` },
    });
    assert.equal(r3.status, 403, 'repo 范围令牌不能直接下载 asset 范围');
  } finally { await w.dispose(); }
});

test('管理员 Basic Auth 只读状态页', async () => {
  const w = await makeWorker(null);
  try {
    const no = await w.fetch('/admin');
    assert.equal(no.status, 401);
    assert.equal(no.headers.get('www-authenticate'), 'Basic realm="CF-OUG"');

    const wrong = await w.fetch('/admin', {
      headers: { authorization: `Basic ${b64u('admin:wrong')}` },
    });
    assert.equal(wrong.status, 401);

    const ok = await w.fetch('/admin', {
      headers: { authorization: `Basic ${b64u('admin:AdminPass-12345678')}` },
    });
    assert.equal(ok.status, 200);
    assert.ok((await ok.text()).includes('CF-OUG 状态'));
  } finally { await w.dispose(); }
});

test('基本频率限制与字节预算保护', async () => {
  const w = await makeWorker(a => mockRelease(a, new Uint8Array(100).fill(1)), {
    RATE_LIMIT_PER_MIN: '2', DOWNLOAD_DAILY_BYTE_BUDGET: '1048576',
  });
  try {
    const tok = await w.token(`asset:bobvane/cf-oug/v1.0.0/app.apk`);
    const url = `/gh/bobvane/cf-oug/releases/download/${b64u('v1.0.0')}/app.apk`;
    const h = { authorization: `Bearer ${tok}` };
    assert.equal((await w.fetch(url, { headers: h })).status, 200);
    assert.equal((await w.fetch(url, { headers: h })).status, 200);
    assert.equal((await w.fetch(url, { headers: h })).status, 429);
  } finally { await w.dispose(); }
});

test('字节预算耗尽返回 429（近似保护）', async () => {
  const w = await makeWorker(a => mockRelease(a, new Uint8Array(500).fill(1)), {
    DOWNLOAD_DAILY_BYTE_BUDGET: '600',
    RATE_LIMIT_PER_MIN: '60',
  });
  try {
    const tok = await w.token(`asset:bobvane/cf-oug/v1.0.0/app.apk`);
    const url = `/gh/bobvane/cf-oug/releases/download/${b64u('v1.0.0')}/app.apk`;
    const h = { authorization: `Bearer ${tok}` };
    assert.equal((await w.fetch(url, { headers: h })).status, 200);
    assert.equal((await w.fetch(url, { headers: h })).status, 429);
  } finally { await w.dispose(); }
});

test('Git 只读：拒绝 push', async () => {
  const w = await makeWorker(null);
  try {
    const tok = await w.token('repo:bobvane/cf-oug');
    const r = await w.fetch('/gh/bobvane/cf-oug.git/info/refs?service=git-receive-pack', {
      headers: { authorization: `Bearer ${tok}` },
    });
    assert.equal(r.status, 403);
  } finally { await w.dispose(); }
});

test('配置纯 SQL 与 D1 已彻底移除', () => {
  const files = ['src/index.js', 'src/config.js', 'src/proxy.js', 'src/auth.js', 'src/limit.js', 'src/response.js'];
  for (const f of files) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    assert.ok(!src.includes('DB.prepare') && !src.includes('d1_'), f);
  }
  assert.equal(unb64u(b64u('hello')).length, 5);
});
