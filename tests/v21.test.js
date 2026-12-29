// CF-OUG v2.1 自动化测试：真实 workerd + KV + MockAgent 上游
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Miniflare } from 'miniflare';
import { MockAgent } from 'undici';
import { readFileSync } from 'node:fs';
import { b64u } from '../src/auth.js';
import { createRepoStore, REPO_KV_KEY } from '../src/repos.js';
import { versionCompare } from '../src/version.js';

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
let ipCounter = 20;
// HTTP Basic Auth 必须是标准 Base64（含 + / =），不能用 base64url
const basic = s => btoa(s);
const ADMIN_HEADER = { authorization: `Basic ${basic('admin:AdminPass-12345678')}` };

async function makeWorker(setupMock, overrides = {}) {
  const ip = `198.51.100.${ipCounter++}`;
  const agent = overrides.__agent || new MockAgent();
  agent.disableNetConnect();
  if (setupMock) setupMock(agent);
  const bindings = { ...overrides };
  delete bindings.__agent;
  const mf = new Miniflare({
    modules: true,
    scriptPath: 'dist/worker.js',
    compatibilityDate: '2026-08-06',
    kvNamespaces: ['REPO_KV'],
    fetchMock: agent,
    bindings: {
      TOKEN_SECRET: 'test-token-secret-0123456789abcdef',
      ADMIN_PASSWORD_HASH: ADMIN_HASH,
      RATE_LIMIT_PER_MIN: '120',
      RATE_LIMIT_PER_HOUR: '1200',
      ...bindings,
    },
  });
  const kv = await mf.getKVNamespace('REPO_KV');
  return {
    mf, kv,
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

function mockRelease(agent, body = new Uint8Array(500).fill(7)) {
  const path = '/bobvane/cf-oug/releases/download/v1.0.0/app.apk';
  const headers = { 'content-length': String(body.length), etag: '"v1"', 'accept-ranges': 'bytes' };
  agent.get('https://github.com').intercept({ path, method: 'HEAD' }).reply(200, '', { headers }).persist();
  agent.get('https://github.com').intercept({ path, method: 'GET' }).reply(opts => {
    const range = opts.headers.range;
    if (!range) return { statusCode: 200, data: body, responseOptions: { headers } };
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

test('KV 空列表时所有仓库默认拒绝，令牌也不签发', async () => {
  const w = await makeWorker(a => mockRelease(a));
  try {
    assert.equal(await w.kv.get(REPO_KV_KEY), null);
    const token = await w.fetch('/v1/auth/token', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'repo:bobvane/cf-oug' }),
    });
    assert.equal(token.status, 403);
    const dl = await w.fetch(`/gh/bobvane/cf-oug/releases/download/${b64u('v1.0.0')}/app.apk`);
    assert.equal(dl.status, 403, 'KV 空列表时先于令牌校验即拒绝');
  } finally { await w.dispose(); }
});

test('管理员添加仓库后允许下载，KV 中不存在的仓库拒绝', async () => {
  const w = await makeWorker(a => mockRelease(a));
  try {
    const add = await w.fetch('/admin/repos', {
      method: 'POST', headers: { ...ADMIN_HEADER, 'content-type': 'application/json' },
      body: JSON.stringify({ repo: 'https://github.com/bobvane/cf-oug' }),
    });
    assert.equal(add.status, 200, await add.clone().text());
    assert.deepEqual(JSON.parse(await w.kv.get(REPO_KV_KEY)), ['bobvane/cf-oug']);

    const tok = await w.token('asset:bobvane/cf-oug/v1.0.0/app.apk');
    const url = `/gh/bobvane/cf-oug/releases/download/${b64u('v1.0.0')}/app.apk`;
    const ok = await w.fetch(url, { headers: { authorization: `Bearer ${tok}`, range: 'bytes=0-9' } });
    assert.equal(ok.status, 206);
    assert.equal((await ok.arrayBuffer()).byteLength, 10);

    const denied = await w.fetch('/v1/auth/token', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'repo:evil/x' }),
    });
    assert.equal(denied.status, 403);
  } finally { await w.dispose(); }
});

test('管理员删除仓库后立即生效（同 isolate 缓存同步失效）', async () => {
  const w = await makeWorker(a => mockRelease(a));
  try {
    await w.fetch('/admin/repos', {
      method: 'POST', headers: { ...ADMIN_HEADER, 'content-type': 'application/json' },
      body: JSON.stringify({ repo: 'https://github.com/bobvane/cf-oug' }),
    });
    const tok = await w.token('asset:bobvane/cf-oug/v1.0.0/app.apk');
    const url = `/gh/bobvane/cf-oug/releases/download/${b64u('v1.0.0')}/app.apk`;
    assert.equal((await w.fetch(url, { headers: { authorization: `Bearer ${tok}` } })).status, 200);

    const del = await w.fetch('/admin/repos/delete', {
      method: 'POST', headers: { ...ADMIN_HEADER, 'content-type': 'application/json' },
      body: JSON.stringify({ repo: 'bobvane/cf-oug' }),
    });
    assert.equal(del.status, 200);
    assert.deepEqual(JSON.parse(await w.kv.get(REPO_KV_KEY)), []);

    const after = await w.fetch(url, { headers: { authorization: `Bearer ${tok}` } });
    assert.equal(after.status, 403);
  } finally { await w.dispose(); }
});

test('未授权用户无法添加或删除仓库', async () => {
  const w = await makeWorker(null);
  try {
    const a = await w.fetch('/admin/repos', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repo: 'https://github.com/bobvane/cf-oug' }),
    });
    assert.equal(a.status, 401);
    assert.equal(a.headers.get('www-authenticate'), 'Basic realm="CF-OUG"');
    const d = await w.fetch('/admin/repos/delete', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repo: 'bobvane/cf-oug' }),
    });
    assert.equal(d.status, 401);
    assert.equal(await w.kv.get(REPO_KV_KEY), null);
  } finally { await w.dispose(); }
});

test('非法 GitHub 地址被拒绝，重复添加不产生重复记录', async () => {
  const w = await makeWorker(null);
  try {
    const bad = [
      'https://gitlab.com/bobvane/cf-oug',
      'http://github.com/bobvane/cf-oug',
      'https://github.com/bobvane/cf-oug?x=1',
      'https://github.com/bobvane/cf-oug#frag',
      'https://github.com/bobvane/cf-oug/tree/main',
      'https://github.com/../cf-oug',
      'https://github.com/bobvane/bad%20name',
    ];
    for (const repo of bad) {
      const r = await w.fetch('/admin/repos', {
        method: 'POST', headers: { ...ADMIN_HEADER, 'content-type': 'application/json' },
        body: JSON.stringify({ repo }),
      });
      assert.equal(r.status, 400, repo);
    }
    assert.equal(await w.kv.get(REPO_KV_KEY), null);

    for (const repo of ['https://github.com/bobvane/cf-oug', 'https://github.com/BobVane/CF-OUG', 'https://github.com/bobvane/cf-oug/']) {
      const r = await w.fetch('/admin/repos', {
        method: 'POST', headers: { ...ADMIN_HEADER, 'content-type': 'application/json' },
        body: JSON.stringify({ repo }),
      });
      assert.equal(r.status, 200, repo);
    }
    assert.deepEqual(JSON.parse(await w.kv.get(REPO_KV_KEY)), ['bobvane/cf-oug']);
  } finally { await w.dispose(); }
});

test('Web 管理页面展示列表与表单，KV 读写失败明确报错且默认拒绝', async () => {
  const w = await makeWorker(null);
  try {
    await w.kv.put(REPO_KV_KEY, JSON.stringify(['bobvane/hongguo-tv']));
    const h = await w.fetch('/admin', { headers: ADMIN_HEADER });
    assert.equal(h.status, 200);
    const html = await h.text();
    assert.ok(html.includes('https://github.com/bobvane/hongguo-tv'));
    assert.ok(html.includes('action="/admin/repos"'));
    assert.ok(html.includes('--bg:#f5f4ed'), '奶白鸡蛋壳底色');
    assert.ok(html.includes('v0.1.9'));
    assert.ok(html.includes('此处只填仓库地址'));
    assert.ok(html.includes('AI Agent 接入提示词'));
    assert.ok(html.includes('复制提示词'));
    assert.ok(html.indexOf('添加 GitHub 仓库') < html.indexOf('AI Agent 接入提示词'));
    assert.ok(html.indexOf('AI Agent 接入提示词') < html.indexOf('允许加速的仓库'));
    assert.ok(html.includes('请把本项目的 GitHub 更新与下载接入 CF-OUG 加速网关'));
    assert.ok(html.includes('BASE = http://localhost'));
    assert.ok(html.includes('repo 范围令牌不能用于 Release 附件下载'));
    assert.ok(html.includes('v0.9.7 → djAuOS43'));
    assert.ok(html.includes('单 IP 每分钟 <b>120 次</b>'));
    assert.ok(html.includes('单 IP 每小时 <b>1200 次</b>'));
    assert.ok(html.includes('每日字节预算'));
    assert.ok(html.includes('白名单仓库 <b>1 个</b>'));
    assert.ok(html.includes('class="cols"') && html.includes('白名单') && html.includes('配置'));
    assert.ok(!html.includes('今日下载') && !html.includes('跟踪频率计数的 IP 条目数') && !html.includes('运行状态'));
    assert.ok(html.includes('.cols{display:grid;grid-template-columns:1fr 1fr'));
    assert.ok(!html.includes('加速地址使用提示'));
    assert.ok(html.includes('POST http://localhost/v1/auth/token'));
    assert.ok(!html.includes('isolate_stats') && !html.includes('per_min') && !html.includes('day'));

    const list = await w.fetch('/admin/repos', { headers: ADMIN_HEADER });
    assert.deepEqual(await list.json(), { repos: ['bobvane/hongguo-tv'] });
  } finally { await w.dispose(); }

  const failStore = createRepoStore({
    REPO_KV: {
      get: async () => { throw new Error('KV unavailable'); },
      put: async () => { throw new Error('KV write failed'); },
    },
  });
  await assert.rejects(() => failStore.list(), /KV 读取失败/);
  await assert.rejects(() => failStore.add('https://github.com/bobvane/cf-oug'), /KV 读取失败/);

  const okStore = createRepoStore({
    REPO_KV: {
      get: async () => null,
      put: async () => { throw new Error('KV write failed'); },
    },
  });
  await assert.rejects(() => okStore.add('https://github.com/bobvane/cf-oug'), /KV 写入失败/);
});

test('版本从 v0.1.0 开始，逢 9 进 1 位', () => {
  assert.equal(versionCompare('0.1.1', '0.1.0'), 1);
  assert.equal(versionCompare('0.1.9', '0.2.0'), -1);
  assert.equal(versionCompare('0.2.0', '0.1.9'), 1);
  assert.equal(versionCompare('0.9.9', '1.0.0'), -1);
  assert.equal(versionCompare('0.1.0', '0.1.0'), 0);
});

test('管理页版本读取原仓库 Releases：有新版本显示红点，居中且无登录说明', async () => {
  const agent = new MockAgent();
  agent.disableNetConnect();
  agent.get('https://api.github.com')
    .intercept({ path: '/repos/bobvane/cf-oug/releases/latest', method: 'GET' })
    .reply(200, { tag_name: 'v9.9.9', html_url: 'https://github.com/bobvane/cf-oug/releases/tag/v9.9.9' });
  const w = await makeWorker(null, { __agent: agent });
  try {
    const h = await w.fetch('/admin', { headers: ADMIN_HEADER });
    assert.equal(h.status, 200);
    const html = await h.text();
    assert.ok(html.includes('v0.1.9'), '显示应用版本而非 vv1');
    assert.ok(html.includes('class="dot"'), '有更高 Release 时显示红点');
    assert.ok(html.includes('text-align:center'), '整体居中');
    assert.ok(!html.includes('登录方式：'), '移除登录说明');
    assert.ok(!html.includes('vv1'));
  } finally { await w.dispose(); }
});

test('管理员用户名校验：默认 admin，可通过 ADMIN_USERNAME 自定义', async () => {
  const w = await makeWorker(null);
  try {
    const ok = await w.fetch('/admin', { headers: ADMIN_HEADER });
    assert.equal(ok.status, 200);
    const wrongUser = await w.fetch('/admin', {
      headers: { authorization: `Basic ${basic('anyone:AdminPass-12345678')}` },
    });
    assert.equal(wrongUser.status, 401);
  } finally { await w.dispose(); }

  const custom = await makeWorker(null, { ADMIN_USERNAME: 'bobvane' });
  try {
    const padded = basic('bobvane:AdminPass-12345678');
    assert.ok(padded.includes('='), '确保测试覆盖 Base64 填充 =');
    const ok = await custom.fetch('/admin', {
      headers: { authorization: `Basic ${padded}` },
    });
    assert.equal(ok.status, 200, await ok.clone().text());
    const oldDefault = await custom.fetch('/admin', { headers: ADMIN_HEADER });
    assert.equal(oldDefault.status, 401);
  } finally { await custom.dispose(); }
});

test('所有下载类型遵循同一 KV 白名单，缓存过期后删除生效', async () => {
  const w = await makeWorker(a => mockRelease(a));
  try {
    await w.kv.put(REPO_KV_KEY, JSON.stringify(['bobvane/cf-oug']));
    const tok = await w.token('repo:bobvane/cf-oug');
    const routes = [
      `/gh/bobvane/cf-oug/releases/download/${b64u('v1.0.0')}/app.apk`,
      `/gh/bobvane/cf-oug/raw/${b64u('main')}/a.txt`,
      `/gh/bobvane/cf-oug/archive/refs/tags/${b64u('v1.0.0')}.zip`,
      '/gh/bobvane/cf-oug.git/info/refs?service=git-upload-pack',
    ];
    await w.kv.put(REPO_KV_KEY, JSON.stringify([]));
    await new Promise(r => setTimeout(r, 5100));
    for (const url of routes) {
      const r = await w.fetch(url, { headers: { authorization: `Bearer ${tok}` } });
      assert.equal(r.status, 403, url);
    }
  } finally { await w.dispose(); }
});

test('重定向、Range、路径穿越、Basic Auth 与无 D1 回归检查', async () => {
  const body = new Uint8Array(500).fill(7);
  const agent = new MockAgent();
  agent.disableNetConnect();
  const path = '/bobvane/cf-oug/releases/download/v1.0.0/app.apk';
  const loc = 'https://release-assets.githubusercontent.com/asset?sig=SECRET';
  const hh = { 'content-length': '500', etag: '"v1"', 'accept-ranges': 'bytes' };
  agent.get('https://github.com').intercept({ path, method: 'HEAD' }).reply(302, '', { headers: { location: loc } }).persist();
  agent.get('https://github.com').intercept({ path, method: 'GET' }).reply(302, '', { headers: { location: loc } }).persist();
  agent.get('https://release-assets.githubusercontent.com').intercept({ path: '/asset?sig=SECRET', method: 'HEAD' }).reply(200, '', { headers: hh }).persist();
  agent.get('https://release-assets.githubusercontent.com').intercept({ path: '/asset?sig=SECRET', method: 'GET' }).reply(opts => {
    const m = /^bytes=(\d+)-(\d+)$/.exec(opts.headers.range || '');
    if (!m) return { statusCode: 200, data: body, responseOptions: { headers: hh } };
    const s = Number(m[1]), e = Number(m[2]);
    const slice = body.subarray(s, e + 1);
    return { statusCode: 206, data: slice, responseOptions: { headers: { 'content-length': String(slice.length), 'content-range': `bytes ${s}-${e}/500` } } };
  }).persist();

  const w = await makeWorker(null, { RATE_LIMIT_PER_MIN: '60', __agent: agent });
  try {
    await w.kv.put(REPO_KV_KEY, JSON.stringify(['bobvane/cf-oug']));
    const tok = await w.token('asset:bobvane/cf-oug/v1.0.0/app.apk');
    const url = `/gh/bobvane/cf-oug/releases/download/${b64u('v1.0.0')}/app.apk`;
    const h = { authorization: `Bearer ${tok}` };
    const full = await w.fetch(url, { headers: h });
    assert.equal(full.status, 200, await full.clone().text());
    assert.equal(full.headers.get('location'), null);
    const part = await w.fetch(url, { headers: { ...h, range: 'bytes=10-19' } });
    assert.equal(part.status, 206);
    assert.equal((await part.arrayBuffer()).byteLength, 10);
    const bad = await w.fetch(`/gh/bobvane/cf-oug/releases/download/${b64u('../etc')}/app.apk`, { headers: h });
    assert.equal(bad.status, 403);
    const no = await w.fetch('/admin');
    assert.equal(no.status, 401);
  } finally { await w.dispose(); }

  for (const f of ['src/index.js', 'src/config.js', 'src/proxy.js', 'src/auth.js', 'src/limit.js', 'src/response.js', 'src/repos.js', 'src/admin.js']) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    assert.ok(!src.includes('DB.prepare') && !src.includes('d1_') && !src.includes('ALLOWED_REPOS'), f);
  }
});
