// 内嵌管理面板与管理员 API（§3.4, §8.1, §8.2）

import { W, FREE_PLAN_D1_WRITE_HARD_CAP, FREE_PLAN_WORKER_REQUEST_HARD_CAP } from '../types.js';
import { json, err, noStoreHeaders } from '../lib/http.js';
import { query, queryFirst } from '../data/db.js';
import { tAdminWrite } from '../data/budget.js';
import { authenticateAdmin, adminLogin, adminChangePassword, getAdminRow } from '../auth/admin.js';
import { issueCsrfToken, CSRF_COOKIE, parseCookies } from '../lib/crypto.js';
import { claimId } from '../lib/time.js';
import { AGENT_GUIDE } from '../protocol/agent-guide.js';

function html(body, extraHeaders = {}) {
  return new Response(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CF-OUG 管理面板</title><style>
  body{font:14px/1.5 system-ui,sans-serif;background:#0f172a;color:#e2e8f0;margin:0;padding:24px}
  h1{font-size:20px;margin:0 0 16px}section{background:#1e293b;border:1px solid #334155;border-radius:10px;padding:16px;margin:0 0 16px}
  label{display:block;margin:8px 0 4px;color:#94a3b8}input,textarea,select,button{font:inherit;padding:6px 10px;border-radius:6px;border:1px solid #475569;background:#0f172a;color:#e2e8f0}
  button{cursor:pointer;background:#2563eb;border-color:#2563eb;margin-top:8px}button:hover{background:#1d4ed8}
  pre{background:#0f172a;padding:12px;border-radius:6px;overflow:auto;white-space:pre-wrap}.m{color:#94a3b8}table{border-collapse:collapse;width:100%}td,th{padding:6px;border-bottom:1px solid #334155;text-align:left}
  </style></head><body>${body}</body></html>`, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', ...noStoreHeaders(), ...extraHeaders } });
}

function panelShell(csrf, data) {
  return `<h1>CF-OUG 管理面板 <span class="m">v1</span></h1>
  <section><h2>状态</h2><pre id="state">${JSON.stringify(data, null, 2)}</pre></section>
  <section><h2>仓库白名单</h2><div id="repos"></div>
    <label>Owner</label><input id="r-owner"><label>Repo</label><input id="r-repo"><button onclick="addRepo()">添加仓库</button></section>
  <section><h2>下载保护设置</h2><div id="settings"></div><button onclick="saveSettings()">保存设置</button></section>
  <section><h2>更新清单</h2><pre id="releases"></pre>
    <label>Owner/Repo/Channel</label><input id="m-owner" placeholder="owner"><input id="m-repo" placeholder="repo"><input id="m-channel" value="stable">
    <label>Version / versionCode / tag / asset / sha256</label><input id="m-ver"><input id="m-code" type="number"><input id="m-tag"><input id="m-asset"><input id="m-sha" placeholder="64 hex">
    <label>Release notes</label><textarea id="m-notes" rows="3"></textarea><button onclick="saveManifest()">保存清单</button></section>
  <section><h2>维护</h2>
    <button onclick="maint('pause-downloads')">暂停下载</button><button onclick="maint('resume-downloads')">恢复下载</button><button onclick="maint('cleanup')">立即清理</button></section>
  <section><h2>AI Agent 指南</h2><pre id="guide"></pre><button onclick="copyGuide()">复制指南</button></section>
  <section><h2>访问日志</h2><pre id="logs"></pre><button onclick="loadLogs()">刷新日志</button></section>
  <input type="hidden" id="csrf" value="${csrf}">
  <script>
  const CSRF=document.getElementById('csrf').value;
  async function api(path,method='GET',body){const r=await fetch(path,{method,headers:{'content-type':'application/json','x-csrf-token':CSRF},body:body?JSON.stringify(body):undefined});return r.json();}
  async function refresh(){const [s,r,m,g]=await Promise.all([api('/admin/settings'),api('/admin/repos'),api('/admin/releases'),api('/admin/agent-guide')]);
    document.getElementById('settings').innerHTML=Object.entries(s.settings||{}).filter(([k])=>typeof s.settings[k]==='number'||typeof s.settings[k]==='boolean').map(([k,v])=>'<label>'+k+'</label><input data-k="'+k+'" value="'+v+'">').join('');
    document.getElementById('repos').innerHTML='<table><tr><th>Owner/Repo</th><th>启用</th><th>操作</th></tr>'+(r.repos||[]).map(x=>'<tr><td>'+x.owner+'/'+x.repo+'</td><td>'+x.enabled+'</td><td><button onclick="toggleRepo(\\''+x.owner+'\\',\\''+x.repo+'\\')">切换</button></td></tr>').join('')+'</table>';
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

export async function handleAdmin(env, ctx, request, path) {
  const now = Math.floor(Date.now() / 1000);
  const writeDay = ctx.writeDay;

  // GET /admin/login：下发登录表单 CSRF（无需 Session）
  if (path === '/admin/login' && request.method === 'GET') {
    const csrf = await issueCsrfToken();
    const form = `<h1>管理员登录</h1><section><form method="post" action="/admin/login">
      <input type="hidden" name="csrf_form" value="${csrf}">
      <label>密码</label><input type="password" name="password" required><button type="submit">登录</button></form></section>`;
    return html(form, {
      'set-cookie': `csrf_form=${csrf}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=600`,
    });
  }
  if (path === '/admin/login' && request.method === 'POST') {
    let body;
    const ct = request.headers.get('content-type') || '';
    if (ct.includes('application/json')) body = await request.json();
    else {
      const fd = await request.formData();
      body = { password: fd.get('password') };
    }
    const loginReq = new Request(request.url, {
      method: 'POST',
      headers: new Headers([...request.headers, ['content-type', 'application/json']]),
      body: JSON.stringify(body),
    });
    const res = await adminLogin(env, loginReq, ctx, writeDay, now);
    if (ct.includes('application/json')) return json({ ok: true }, 200, res.headers);
    return new Response(null, { status: 303, headers: { location: '/admin/dashboard', ...res.headers } });
  }

  // 其余所有 /admin/* 均需 Session + CSRF
  const { session, row } = await authenticateAdmin(env, request, ctx, writeDay, now);
  const adminCtx = { session, row };

  if (path === '/admin/logout' && request.method === 'POST') {
    return json({ ok: true }, 200, {
      'set-cookie': `${CSRF_COOKIE}=; Path=/; Secure; SameSite=Strict; Max-Age=0, __Host-cf_oug_session=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`,
    });
  }
  if (path === '/admin/password' && request.method === 'POST') {
    return json(await adminChangePassword(env, request, ctx, writeDay, now, row));
  }
  if (path === '/admin/dashboard' && request.method === 'GET') {
    return html(panelShell(session.csrf, {
      settings: await env.settingsStore.settings(ctx),
      ledger: await queryFirst(env.DB, 'SELECT * FROM d1_write_ledger WHERE day=?', [writeDay], ctx),
      budget: await queryFirst(env.DB, 'SELECT * FROM budget_state WHERE day=?', [ctx.leaseDay], ctx),
    }));
  }
  if (path === '/admin/agent-guide' && request.method === 'GET') return json({ guide: AGENT_GUIDE });
  if (path === '/admin/logs' && request.method === 'GET') {
    const limit = Math.min(100, Math.max(1, Number(new URL(request.url).searchParams.get('limit') || 50)));
    const r = await query(env.DB, 'SELECT * FROM access_logs ORDER BY id DESC LIMIT ?', [limit], ctx);
    return json({ logs: r.results || [] });
  }
  if (path === '/admin/repos' && request.method === 'GET') {
    const r = await query(env.DB, 'SELECT owner,repo,enabled FROM repos ORDER BY id LIMIT 200', [], ctx);
    return json({ repos: r.results || [] });
  }
  if (path === '/admin/repos' && request.method === 'POST') {
    const body = await request.json();
    const owner = String(body?.owner || '').toLowerCase();
    const repo = String(body?.repo || '').toLowerCase();
    if (!/^[a-z0-9._-]+$/.test(owner) || !/^[a-z0-9._-]+$/.test(repo)) throw err('BAD_REQUEST', 'Invalid owner/repo');
    await tAdminWrite(env, ctx, {
      writeDay, w: W.ADMIN_REPO,
      business: () => ({ sql: 'INSERT INTO repos (owner,repo,enabled,created_at) VALUES (?,?,1,?) ON CONFLICT(owner,repo) DO UPDATE SET enabled=1', params: [owner, repo, now] }),
      predicate: `EXISTS (SELECT 1 FROM repos WHERE owner=? AND repo=? AND enabled=1)`,
      params: [owner, repo],
    });
    env.settingsStore.invalidate();
    return json({ ok: true });
  }
  if (path === '/admin/repos/toggle' && request.method === 'POST') {
    const body = await request.json();
    const owner = String(body?.owner || '').toLowerCase();
    const repo = String(body?.repo || '').toLowerCase();
    const cur = await queryFirst(env.DB, 'SELECT enabled FROM repos WHERE owner=? AND repo=?', [owner, repo], ctx);
    if (!cur) throw err('NOT_FOUND', 'Repo not found');
    const next = cur.enabled === 1 ? 0 : 1;
    await tAdminWrite(env, ctx, {
      writeDay, w: W.ADMIN_REPO,
      business: () => ({ sql: 'UPDATE repos SET enabled=? WHERE owner=? AND repo=?', params: [next, owner, repo] }),
      predicate: `EXISTS (SELECT 1 FROM repos WHERE owner=? AND repo=? AND enabled=?)`,
      params: [owner, repo, next],
    });
    env.settingsStore.invalidate();
    return json({ ok: true, enabled: next });
  }
  if (path === '/admin/repos' && request.method === 'DELETE') {
    const body = await request.json();
    const owner = String(body?.owner || '').toLowerCase();
    const repo = String(body?.repo || '').toLowerCase();
    await tAdminWrite(env, ctx, {
      writeDay, w: W.ADMIN_REPO,
      business: () => ({ sql: 'DELETE FROM repos WHERE owner=? AND repo=?', params: [owner, repo] }),
      predicate: `NOT EXISTS (SELECT 1 FROM repos WHERE owner=? AND repo=?)`,
      params: [owner, repo],
    });
    env.settingsStore.invalidate();
    return json({ ok: true });
  }
  if (path === '/admin/releases' && request.method === 'GET') {
    const r = await query(env.DB, 'SELECT * FROM release_manifest ORDER BY updated_at DESC LIMIT 100', [], ctx);
    return json({ releases: r.results || [] });
  }
  if (path === '/admin/releases/import' && request.method === 'POST') {
    const body = await request.json();
    const owner = String(body?.owner || ''), repo = String(body?.repo || '');
    if (!/^[A-Za-z0-9._-]+$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(repo)) throw err('BAD_REQUEST', 'Invalid owner/repo');
    const resp = await fetch(`https://api.github.com/repos/${owner}/${repo}/releases/latest`, {
      headers: { accept: 'application/vnd.github+json', ...(env.secrets.GITHUB_TOKEN ? { authorization: `Bearer ${env.secrets.GITHUB_TOKEN}` } : {}), 'user-agent': 'CF-OUG/1.0' },
    });
    if (!resp.ok) throw err('UPSTREAM_ERROR', `GitHub API ${resp.status}`);
    const data = await resp.json();
    return json({ candidates: [{ tag: data.tag_name, assets: (data.assets || []).map(a => a.name), notes: data.body || '' }] });
  }
  if (path === '/admin/releases' && request.method === 'POST') {
    const b = await request.json();
    const owner = String(b.owner || '').toLowerCase(), repo = String(b.repo || '').toLowerCase();
    const channel = String(b.channel || 'stable');
    const version = String(b.version || ''), tag = String(b.tag || '');
    const asset = String(b.asset_name || ''), sha256 = String(b.sha256 || '');
    const versionCode = Number(b.version_code);
    if (!version || !tag || !asset || !/^[a-f0-9]{64}$/.test(sha256) || !Number.isInteger(versionCode)) {
      throw err('BAD_REQUEST', 'version/versionCode/tag/asset_name/sha256(64 hex) required');
    }
    await tAdminWrite(env, ctx, {
      writeDay, w: W.ADMIN_RELEASE,
      business: () => ({
        sql: `INSERT INTO release_manifest (owner,repo,channel,version,version_code,tag,asset_name,sha256,mandatory,release_notes,enabled,updated_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,1,?)
              ON CONFLICT(owner,repo,channel) DO UPDATE SET
                version=excluded.version, version_code=excluded.version_code, tag=excluded.tag,
                asset_name=excluded.asset_name, sha256=excluded.sha256, mandatory=excluded.mandatory,
                release_notes=excluded.release_notes, enabled=1, updated_at=excluded.updated_at`,
        params: [owner, repo, channel, version, versionCode, tag, asset, sha256, b.mandatory ? 1 : 0, b.release_notes || '', now],
      }),
      predicate: `EXISTS (SELECT 1 FROM release_manifest WHERE owner=? AND repo=? AND channel=? AND sha256=?)`,
      params: [owner, repo, channel, sha256],
    });
    return json({ ok: true });
  }
  if (path === '/admin/settings' && request.method === 'GET') {
    const s = await env.settingsStore.settings(ctx, { fresh: true });
    return json({ settings: s });
  }
  if (path === '/admin/settings' && request.method === 'POST') {
    return handleSettingsUpdate(env, ctx, request, writeDay, now);
  }
  if (path.startsWith('/admin/maintenance/') && request.method === 'POST') {
    const action = path.slice('/admin/maintenance/'.length);
    if (action === 'pause-downloads' || action === 'resume-downloads') {
      const val = action === 'pause-downloads' ? 1 : 0;
      await tAdminWrite(env, ctx, {
        writeDay, w: W.ADMIN_MAINTENANCE,
        business: () => ({ sql: 'UPDATE settings SET downloads_paused=?, updated_at=? WHERE id=1', params: [val, now] }),
        predicate: `EXISTS (SELECT 1 FROM settings WHERE id=1 AND downloads_paused=?)`,
        params: [val],
      });
      env.settingsStore.invalidate();
      return json({ ok: true, downloads_paused: val });
    }
    if (action === 'cleanup') {
      const { tCleanup } = await import('../data/budget.js');
      const s = await env.settingsStore.settings(ctx);
      await tCleanup(env, ctx, {
        writeDay, now,
        zombieCutoff: now - s.lease_heartbeat_ttl_ms / 1000,
        windowCap: s.heartbeat_window_byte_cap,
      });
      return json({ ok: true });
    }
    throw err('NOT_FOUND', 'Unknown maintenance action');
  }
  throw err('NOT_FOUND', 'Admin endpoint not found');
}

// T-ADMIN-SETTINGS：先 settings 更新（显式 +4 与跨日余量守卫），再记账本（§5.5）
async function handleSettingsUpdate(env, ctx, request, writeDay, now) {
  const b = await request.json();
  const cur = await env.settingsStore.settings(ctx, { fresh: true });
  const num = k => b[k] === undefined ? cur[k] : Number(b[k]);
  const next = {
    worker_daily_request_cap: num('worker_daily_request_cap'),
    daily_download_cap: num('daily_download_cap'),
    daily_byte_cap: num('daily_byte_cap'),
    d1_daily_write_budget: num('d1_daily_write_budget'),
    circuit_open: b.circuit_open === undefined ? cur.circuit_open : (b.circuit_open ? 1 : 0),
    downloads_paused: b.downloads_paused === undefined ? cur.downloads_paused : (b.downloads_paused ? 1 : 0),
    circuit_reason: b.circuit_reason === undefined ? cur.circuit_reason : String(b.circuit_reason || ''),
    max_concurrent_downloads: num('max_concurrent_downloads'),
    per_ip_hour_cap: num('per_ip_hour_cap'),
    per_ip_day_cap: num('per_ip_day_cap'),
    per_token_day_cap: num('per_token_day_cap'),
    cache_release_attachments: b.cache_release_attachments === undefined ? cur.cache_release_attachments : (b.cache_release_attachments ? 1 : 0),
  };
  if (next.d1_daily_write_budget > FREE_PLAN_D1_WRITE_HARD_CAP
      || next.worker_daily_request_cap > FREE_PLAN_WORKER_REQUEST_HARD_CAP) {
    throw err('BAD_REQUEST', 'Free plan hard cap exceeded');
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
        next.worker_daily_request_cap, next.daily_download_cap, next.daily_byte_cap, next.d1_daily_write_budget,
        next.circuit_open, next.downloads_paused, next.circuit_reason, next.max_concurrent_downloads,
        next.per_ip_hour_cap, next.per_ip_day_cap, next.per_token_day_cap, next.cache_release_attachments,
        now, claim,
        next.d1_daily_write_budget, next.worker_daily_request_cap,
        writeDay, next.daily_byte_cap,
        writeDay, next.d1_daily_write_budget,
        next.daily_byte_cap,
      ],
    },
    { sql: 'INSERT INTO d1_write_ledger (day) VALUES (?) ON CONFLICT(day) DO NOTHING', params: [writeDay] },
    {
      sql: `UPDATE d1_write_ledger SET rows_estimated=rows_estimated+${W.ADMIN_SETTINGS}, last_claim_id=?
            WHERE day=? AND rows_estimated+${W.ADMIN_SETTINGS} + 7*(SELECT COUNT(*) FROM download_leases WHERE state='active')
              <= (SELECT d1_daily_write_budget FROM settings WHERE id=1)`,
      params: [claim, writeDay],
    },
    {
      sql: `INSERT INTO tx_guard (v) SELECT 1 WHERE NOT (
              EXISTS (SELECT 1 FROM d1_write_ledger WHERE day=? AND last_claim_id=?)
              AND EXISTS (SELECT 1 FROM settings WHERE id=1 AND last_claim_id=? AND updated_at=?)
            )`,
      params: [writeDay, claim, claim, now],
    },
  ];
  const { batch } = await import('../data/db.js');
  await batch(env.DB, stmts, ctx);
  env.settingsStore.invalidate();
  return json({ ok: true });
}
