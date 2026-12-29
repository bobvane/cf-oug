// Web 管理面板：浏览器原生 Basic Auth + KV 仓库白名单增删（无 Session / Cookie / CSRF Token）

import { json, fail } from './response.js';
import { requireAdmin } from './auth.js';
import { PROTOCOL_VERSION } from './config.js';

function esc(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function checkSameOrigin(request) {
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const origin = request.headers.get('origin');
  if (origin && origin !== new URL(request.url).origin) return false;
  return true;
}

async function readRepoInput(request) {
  const ct = request.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    const b = await request.json();
    return String(b?.repo || '');
  }
  const fd = await request.formData();
  return String(fd.get('repo') || '');
}

function page({ repos, error, message, cfg, stats }) {
  const list = (repos || []).map(r => `<li><code>https://github.com/${esc(r)}</code>
    <form method="post" action="/admin/repos/delete" style="display:inline">
      <input type="hidden" name="repo" value="${esc(r)}"><button type="submit" class="del">删除</button>
    </form></li>`).join('') || '<li class="m">暂无允许加速的仓库</li>';
  const notice = error ? `<p class="err">错误：${esc(error)}</p>`
    : message ? `<p class="ok">${esc(message)}</p>` : '';
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>CF-OUG 管理面板</title><style>
body{font:14px/1.6 system-ui;background:#F4EFE6;color:#2E2A24;padding:24px;max-width:820px}
h1{font-size:20px;color:#3B3126}section{background:#FFFDF8;border:1px solid #DED5C3;border-radius:8px;padding:16px;margin-bottom:16px}
input,button{font:inherit;padding:6px 10px;border-radius:6px;border:1px solid #C9BEA8;background:#FFFDF8;color:#2E2A24}
button{cursor:pointer;background:#9C5A36;border-color:#9C5A36;color:#FFFDF8}button:hover{background:#7E4526}
button.del{background:#F7E4DF;border-color:#D9A89E;color:#8F3528}button.del:hover{background:#EED2CA}
li{margin:8px 0}.m{color:#7A7163}.err{color:#A3382B}.ok{color:#3B6E4C}
pre{white-space:pre-wrap;background:#EBE3D4;color:#3A332A;padding:12px;border-radius:6px}
code{background:#EBE3D4;color:#3A332A;padding:2px 5px;border-radius:4px}
</style><body>
<h1>CF-OUG 管理面板 <span class="m">v${esc(PROTOCOL_VERSION)}</span></h1>
<p class="m">登录方式：浏览器原生 Basic Auth（用户名由 Worker Variable <code>ADMIN_USERNAME</code> 指定，默认 <code>admin</code>；密码为管理员密码）。无需数据库或 SQL。</p>
${notice}
<section><h2>添加 GitHub 仓库</h2>
<form method="post" action="/admin/repos">
  <input name="repo" size="52" placeholder="https://github.com/owner/repo" required>
  <button type="submit">添加</button>
</form></section>
<section><h2>允许加速的仓库（${(repos || []).length}）</h2><ul>${list}</ul></section>
<section><h2>运行状态（近似值）</h2><pre>${esc(JSON.stringify({
    limits: { per_min: cfg.ratePerMin, per_hour: cfg.ratePerHour, daily_bytes: cfg.dailyByteBudget },
    isolate_stats: stats,
  }, null, 2))}</pre></section></body></html>`;
}

function respond(request, body, status, message, error) {
  const wantsJson = (request.headers.get('accept') || '').includes('application/json')
    || (request.headers.get('content-type') || '').includes('application/json');
  if (wantsJson) {
    if (error) return json({ error: { code: 'ADMIN_ERROR', message: error } }, status);
    return json({ ok: true, message }, 200);
  }
  if (error) return new Response(page({ error, cfg: body.cfg, stats: body.stats }), {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
  return new Response(null, {
    status: 303,
    headers: { location: `/admin?msg=${encodeURIComponent(message)}` },
  });
}

function adminError(request, ctx, e) {
  const status = e?.status || 500;
  const message = e?.message || '操作失败';
  const wantsJson = (request.headers.get('accept') || '').includes('application/json')
    || (request.headers.get('content-type') || '').includes('application/json');
  if (wantsJson) return json({ error: { code: e?.code || 'ADMIN_ERROR', message } }, status);
  return new Response(page({ ...ctx, error: message }), {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
}

export async function handleAdmin(request, env, cfg, store, path, url, nowSec, limiter) {
  await requireAdmin(request, cfg);
  const stats = limiter.stats(nowSec);
  const ctx = { cfg, stats };

  if (path === '/admin/repos' && request.method === 'GET') {
    return json({ repos: await store.list() });
  }

  if (path === '/admin/repos' && request.method === 'POST') {
    if (!checkSameOrigin(request)) throw fail('PATH_FORBIDDEN', 403, 'Cross-origin admin write rejected');
    try {
      const input = await readRepoInput(request);
      const res = await store.add(input);
      return respond(request, ctx, 200,
        res.duplicate ? `${res.key} 已存在，未重复添加` : `已添加 ${res.key}`);
    } catch (e) { return adminError(request, ctx, e); }
  }

  if (path === '/admin/repos/delete' && request.method === 'POST') {
    if (!checkSameOrigin(request)) throw fail('PATH_FORBIDDEN', 403, 'Cross-origin admin write rejected');
    try {
      const input = await readRepoInput(request);
      const res = await store.remove(input);
      return respond(request, ctx, 200,
        res.removed ? `已删除 ${res.key}` : `${res.key} 不在列表中`);
    } catch (e) { return adminError(request, ctx, e); }
  }

  if (path === '/admin' && request.method === 'GET') {
    let repos;
    try {
      repos = await store.list();
    } catch (e) {
      return new Response(page({ ...ctx, error: e.message }), {
        status: 503,
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
      });
    }
    return new Response(page({ ...ctx, repos, message: url.searchParams.get('msg') || '' }), {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    });
  }

  throw fail('NOT_FOUND', 404, 'Admin endpoint not found');
}
