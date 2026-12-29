// Web 管理面板：浏览器原生 Basic Auth + KV 仓库白名单增删（无 Session / Cookie / CSRF Token）

import { json, fail } from './response.js';
import { requireAdmin } from './auth.js';
import { APP_VERSION } from './config.js';
import { getVersionStatus } from './version.js';
import { agentPrompt } from './agent-prompt.js';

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

function formatBytes(n) {
  const v = Number(n) || 0;
  if (v >= 1073741824) return `${(v / 1073741824).toFixed(2)} GiB（${v} 字节）`;
  if (v >= 1048576) return `${(v / 1048576).toFixed(2)} MiB（${v} 字节）`;
  if (v >= 1024) return `${(v / 1024).toFixed(2)} KiB（${v} 字节）`;
  return `${v} 字节`;
}

function page({ repos, error, message, cfg, version, origin }) {
  const v = version || { current: APP_VERSION, updateAvailable: false };
  const dot = v.updateAvailable
    ? `<a class="dot" href="${esc(v.url)}" target="_blank" rel="noopener" title="原仓库有新版本 v${esc(v.latest)}，点击查看 Release">●</a>`
    : '';
  const list = (repos || []).map(r => `<li class="repo-item"><code>https://github.com/${esc(r)}</code>
    <form method="post" action="/admin/repos/delete" class="inline">
      <input type="hidden" name="repo" value="${esc(r)}"><button type="submit" class="del">删除</button>
    </form></li>`).join('') || '<li class="empty">暂无允许加速的仓库 · 在上方添加 <code>https://github.com/owner/repo</code></li>';
  const promptText = agentPrompt(origin, (repos || [])[0] || 'owner/repo');
  const notice = error ? `<div class="notice err">错误：${esc(error)}</div>`
    : message ? `<div class="notice ok">${esc(message)}</div>` : '';
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>CF-OUG 管理面板</title><style>
:root{--bg:#f5f4ed;--surface:#faf9f5;--surface-2:#f0eee6;--ink:#141413;--muted:#5e5d59;--subtle:#87867f;--border:#e8e6dc;--border-soft:#f0eee6;--accent:#c96442;--accent-hover:#b25637;--danger:#b53333;--success:#3b6b4a;--ring:#d1cfc5;--focus:#3898ec}
*{box-sizing:border-box}html,body{margin:0}
body{font:400 14px/1.6 system-ui,-apple-system,'Segoe UI',sans-serif;background:var(--bg);color:var(--ink);padding:30px 18px 64px}
button,input{font:inherit}button{cursor:pointer}:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
.wrap{max-width:1040px;margin:0 auto}
.top{display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:10px;padding-bottom:16px;border-bottom:1px solid var(--border);margin-bottom:20px}
.title{font:500 26px/1.2 Georgia,serif;letter-spacing:-.01em}
.ver{font:500 13px/1 ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--subtle);margin-left:8px}
.dot{display:inline-block;width:9px;height:9px;border-radius:50%;background:#d32f2f;margin-left:7px;vertical-align:middle;box-shadow:0 0 0 3px rgba(211,47,47,.14);text-decoration:none;font-size:0}
.dot:hover{background:#a31818}
.meta{font-size:12.5px;color:var(--subtle)}
.notice{padding:10px 16px;border-radius:10px;font-size:14px;font-weight:500;border:1px solid transparent;margin-bottom:18px;text-align:center}
.notice.ok{background:#eef5ef;border-color:#cfe3d3;color:var(--success)}
.notice.err{background:#faf0ee;border-color:#ebd0ca;color:var(--danger)}
.cols{display:grid;grid-template-columns:1fr 1fr;gap:18px;align-items:start}
.col{display:flex;flex-direction:column;gap:18px}
.panel{background:var(--surface);border:1px solid var(--border);border-radius:14px;padding:20px 22px;box-shadow:rgba(0,0,0,.05) 0 4px 24px}
.panel.plain{background:transparent;border:0;box-shadow:none;padding:0}
.label{font:500 11px/1 system-ui,sans-serif;letter-spacing:.1em;text-transform:uppercase;color:var(--subtle);margin-bottom:8px}
h2{font:500 18px/1.3 Georgia,serif;margin:0 0 12px}
.add-row{display:flex;flex-direction:column;gap:8px}
input{padding:10px 14px;border-radius:10px;border:1px solid var(--border);background:var(--bg);color:var(--ink);font-size:14px;min-height:44px;width:100%}
input::placeholder{color:var(--subtle)}
input:focus{outline:none;border-color:var(--focus);box-shadow:0 0 0 3px rgba(56,152,236,.14)}
.btn{padding:10px 18px;border-radius:10px;border:1px solid var(--accent);background:var(--accent);color:#faf9f5;font-weight:500;font-size:14px;min-height:44px;box-shadow:0 0 0 1px var(--accent)}
.btn:hover{background:var(--accent-hover)}
.btn.secondary{background:var(--surface-2);color:var(--ink);border-color:var(--ring);box-shadow:0 0 0 1px var(--ring)}
.btn.del{background:transparent;color:var(--muted);border-color:var(--ring);box-shadow:none;padding:6px 12px;min-height:32px;font-size:12.5px;width:auto;flex:none}
.btn.del:hover{color:var(--danger);border-color:#e4b7b0}
.hint{margin:11px 0 0;color:var(--muted);font-size:13px;line-height:1.65}
code{font:400 12.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--surface-2);color:var(--ink);padding:2px 6px;border-radius:5px;word-break:break-all}
.repo-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px;max-height:520px;overflow:auto}
.repo-item{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:10px 12px;border:1px solid var(--border-soft);border-radius:9px;background:var(--bg)}
.empty{padding:18px;color:var(--subtle);font-size:14px;border:1px dashed var(--ring);border-radius:10px}
.prompt-head{display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:10px}
.prompt-head .btn{width:auto;flex:none;white-space:nowrap}
pre{margin:0;padding:14px 16px;border-radius:10px;background:var(--surface-2);color:var(--ink);font:400 12px/1.65 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;word-break:break-word;text-align:left;max-height:280px;overflow:auto;border:1px solid var(--border-soft)}
.cfg{display:flex;flex-wrap:wrap;gap:6px 14px;font:400 12.5px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--muted)}
.cfg b{font-weight:500;color:var(--ink)}
@media(max-width:800px){.cols{grid-template-columns:1fr}}
</style><body>
<div class="wrap">
<div class="top"><div class="title">CF-OUG 管理面板<span class="ver">v${esc(v.current)}</span>${dot}</div><div class="meta">${esc(origin || '')}/admin · 原生 Basic Auth</div></div>
${notice}
<div class="cols"><div class="col">
<div class="panel"><div class="label">操作</div><h2>添加 GitHub 仓库</h2>
<form method="post" action="/admin/repos" class="add-row">
  <input name="repo" placeholder="https://github.com/owner/repo" required>
  <button type="submit" class="btn">添加</button>
</form>
<p class="hint">此处只填仓库地址，例如 <code>https://github.com/bobvane/hongguo-tv</code>；不要填具体版本或 APK 文件名。填一次后该仓库全部 Release / Raw / Codeload / 只读 Git 均允许加速，后续新版本无需再修改。</p></div>
<div class="panel"><div class="prompt-head"><div><div class="label">给开发者 / Agent</div><h2>AI Agent 接入提示词</h2></div><button type="button" id="copy-btn" class="btn secondary" onclick="copyPrompt()">复制提示词</button></div>
<p class="hint" style="margin:0 0 12px">已自动代入当前域名与白名单仓库。</p>
<pre id="agent-prompt">${esc(promptText)}</pre></div>
<div class="panel plain"><div class="label">配置</div><div class="cfg">单 IP 每分钟 <b>${cfg.ratePerMin} 次</b> · 单 IP 每小时 <b>${cfg.ratePerHour} 次</b> · 每日字节预算 <b>${esc(formatBytes(cfg.dailyByteBudget))}</b> · 白名单仓库 <b>${(repos || []).length} 个</b></div></div>
</div><div class="col">
<div class="panel"><div class="label">白名单</div><h2>允许加速的仓库（${(repos || []).length}）</h2><ul class="repo-list">${list}</ul></div>
</div></div></div>
<script>
function copyPrompt(){
  var t=document.getElementById('agent-prompt').textContent;
  navigator.clipboard.writeText(t).then(function(){
    var b=document.getElementById('copy-btn');b.textContent='已复制';
    setTimeout(function(){b.textContent='复制提示词';},2000);
  }).catch(function(){alert('复制失败，请手动选中复制');});
}
</script></body></html>`;
}

function respond(request, body, status, message, error) {
  const wantsJson = (request.headers.get('accept') || '').includes('application/json')
    || (request.headers.get('content-type') || '').includes('application/json');
  if (wantsJson) {
    if (error) return json({ error: { code: 'ADMIN_ERROR', message: error } }, status);
    return json({ ok: true, message }, 200);
  }
  if (error) return new Response(page({ ...body, error }), {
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
  const version = await getVersionStatus(env);
  const ctx = { cfg, version, origin: new URL(request.url).origin };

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
