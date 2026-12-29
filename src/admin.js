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

function page({ repos, error, message, cfg, stats, version, origin }) {
  const v = version || { current: APP_VERSION, updateAvailable: false };
  const base = esc(origin || 'https://<你的域名>');
  const dot = v.updateAvailable
    ? `<a class="dot" href="${esc(v.url)}" target="_blank" rel="noopener" title="原仓库有新版本 v${esc(v.latest)}，点击查看 Release">●</a>`
    : '';
  const list = (repos || []).map(r => `<li><code>https://github.com/${esc(r)}</code>
    <form method="post" action="/admin/repos/delete" class="inline">
      <input type="hidden" name="repo" value="${esc(r)}"><button type="submit" class="del">删除</button>
    </form></li>`).join('') || '<li class="m">暂无允许加速的仓库</li>';
  const repoHints = (repos || []).map(r => `<li><code>${base}/gh/${esc(r)}/releases/download/{b64u(tag)}/{asset}</code>
    <div class="m">令牌 scope：<code>asset:${esc(r)}/{tag}/{asset}</code>；或 <code>repo:${esc(r)}</code> 用于 Raw / Codeload / 只读 Git</div></li>`).join('')
    || '<li class="m">添加仓库后在此显示可直接使用的下载地址</li>';
  const promptText = agentPrompt(origin, (repos || [])[0] || 'owner/repo');
  const notice = error ? `<p class="err">错误：${esc(error)}</p>`
    : message ? `<p class="ok">${esc(message)}</p>` : '';
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>CF-OUG 管理面板</title><style>
*{box-sizing:border-box}body{font:14px/1.6 system-ui;background:#F4EFE6;color:#2E2A24;padding:24px;max-width:820px;margin:0 auto;text-align:center}
h1{font-size:20px;color:#3B3126}section{background:#FFFDF8;border:1px solid #DED5C3;border-radius:8px;padding:16px;margin:16px auto;text-align:center}
input,button{font:inherit;padding:6px 10px;border-radius:6px;border:1px solid #C9BEA8;background:#FFFDF8;color:#2E2A24}
button{cursor:pointer;background:#9C5A36;border-color:#9C5A36;color:#FFFDF8}button:hover{background:#7E4526}
button.del{background:#F7E4DF;border-color:#D9A89E;color:#8F3528}button.del:hover{background:#EED2CA}
form{margin:8px auto;display:flex;justify-content:center;align-items:center;gap:8px;flex-wrap:wrap}
form.inline{display:inline-flex;margin:0}
ul{list-style:none;padding:0;margin:0}li{margin:10px 0;display:flex;justify-content:center;align-items:center;gap:8px;flex-wrap:wrap}
.m{color:#7A7163}.err{color:#A3382B}.ok{color:#3B6E4C}.hint{font-size:13px;margin:10px auto 0}
pre{white-space:pre-wrap;background:#EBE3D4;color:#3A332A;padding:12px;border-radius:6px;text-align:center}
section.left,pre.left,ul.left-list,ul.left-list li{text-align:left}
ul.left-list li{display:block;margin:10px 0}
code{background:#EBE3D4;color:#3A332A;padding:2px 5px;border-radius:4px}
.ver{color:#7A7163;font-size:15px}.dot{color:#D32F2F;text-decoration:none;font-size:18px;vertical-align:middle;margin-left:4px}
.dot:hover{color:#A31818}
</style><body>
<h1>CF-OUG 管理面板 <span class="ver">v${esc(v.current)}${dot}</span></h1>
${notice}
<section><h2>添加 GitHub 仓库</h2>
<form method="post" action="/admin/repos">
  <input name="repo" size="52" placeholder="https://github.com/owner/repo" required>
  <button type="submit">添加</button>
</form>
<p class="m hint">此处只填仓库地址，例如 <code>https://github.com/bobvane/hongguo-tv</code>；不要填具体版本或 APK 文件名。填一次后该仓库全部 Release / Raw / Codeload / 只读 Git 均允许加速，后续新版本无需再修改。</p></section>
<section><h2>允许加速的仓库（${(repos || []).length}）</h2><ul>${list}</ul></section>
<section class="left"><h2>加速地址使用提示</h2>
<p>当前服务地址：<code>${base}</code>。下载前先请求 <code>POST ${base}/v1/auth/token</code>，Body 填 <code>{"scope":"repo:owner/repo"}</code> 或 <code>{"scope":"asset:owner/repo/tag/asset"}</code>，再在请求头带 <code>Authorization: Bearer &lt;令牌&gt;</code>。<code>{b64u(tag)}</code> 为 tag 的 UTF-8 base64url（无填充，如 <code>v1.0.0 → djEuMC4w</code>）。</p>
<pre class="left">${esc([
  `健康检查：GET ${origin || 'https://<你的域名>'}/healthz`,
  `服务状态：GET ${origin || 'https://<你的域名>'}/v1/status`,
  `Release 下载：GET ${origin || 'https://<你的域名>'}/gh/{owner}/{repo}/releases/download/{b64u(tag)}/{asset}（支持 Range）`,
  `Raw 文件：GET ${origin || 'https://<你的域名>'}/gh/{owner}/{repo}/raw/{b64u(ref)}/{path}`,
  `Codeload 压缩包：GET ${origin || 'https://<你的域名>'}/gh/{owner}/{repo}/archive/refs/tags/{b64u(tag)}.zip（不支持 Range）`,
  `只读 Git 克隆：git clone ${origin || 'https://<你的域名>'}/gh/{owner}/{repo}.git（需 repo 范围令牌）`,
].join('\n'))}</pre>
<p>已添加仓库的 Release 下载地址示例：</p>
<ul class="left-list">${repoHints}</ul>
</section>
<section class="left"><h2>AI Agent 接入提示词</h2>
<p class="m hint">把下面整段复制给 AI Agent（Claude Code / Codex 等），即可让它把项目的 GitHub 下载改成 CF-OUG 加速地址；已自动代入当前域名与白名单仓库。</p>
<button type="button" id="copy-btn" onclick="copyPrompt()">复制提示词</button>
<pre id="agent-prompt" class="left">${esc(promptText)}</pre>
</section>
<section class="left"><h2>运行状态（近似值）</h2><pre class="left">${esc([
  `单 IP 每分钟：${cfg.ratePerMin} 次`,
  `单 IP 每小时：${cfg.ratePerHour} 次`,
  `每日字节预算：${formatBytes(cfg.dailyByteBudget)}`,
  `今日下载字节：${formatBytes(stats.bytesUsed)}`,
  `今日下载次数：${stats.downloads} 次`,
  `跟踪频率计数的 IP 条目数：${stats.trackedIps} 条`,
].join('\n'))}</pre></section>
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
  const stats = limiter.stats(nowSec);
  const version = await getVersionStatus(env);
  const ctx = { cfg, stats, version, origin: new URL(request.url).origin };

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
