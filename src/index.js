// CF-OUG v2 — 极简个人 GitHub 下载加速 Worker（零数据库、零运行时依赖）

import { getConfig, isRepoAllowed, PROTOCOL_VERSION } from './config.js';
import { json, fail, handleError } from './response.js';
import { issueToken, verifyToken, scopeMatches, requireAdmin } from './auth.js';
import { createLimiter } from './limit.js';
import {
  validateSegment, decodeB64uRef, validateOwnerRepo, buildScope,
  fetchUpstream, normalizeRange, verify206, countBytes, responseHeaders,
} from './proxy.js';

const limiter = createLimiter();
const GIT_POST_MAX = 1048576;

function clientIp(request) {
  const ip = request.headers.get('cf-connecting-ip') || '';
  return /^[0-9a-fA-F.:]{3,45}$/.test(ip) ? ip : 'unknown';
}

function requireToken(cfg, request, expectedScope, nowSec) {
  const h = request.headers.get('authorization') || '';
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  if (!m) throw fail('AUTH_REQUIRED', 401, 'Bearer token required');
  return verifyToken(cfg.tokenSecret, m[1], nowSec).then(payload => {
    if (!payload || !scopeMatches(payload.scope, expectedScope)) {
      throw fail('AUTH_INVALID_SCOPE', 403, 'Invalid or expired token / scope mismatch');
    }
    return payload;
  });
}

function parseRoute(path) {
  let m;
  if ((m = /^\/gh\/([^/]+)\/([^/]+)\/releases\/download\/([^/]+)\/([^/]+)$/.exec(path))) {
    return { kind: 'release', owner: m[1], repo: m[2], b64Tag: m[3], assetRaw: m[4] };
  }
  if ((m = /^\/gh\/([^/]+)\/([^/]+)\/raw\/([^/]+)\/(.+)$/.exec(path))) {
    return { kind: 'raw', owner: m[1], repo: m[2], b64Ref: m[3], path: m[4] };
  }
  if ((m = /^\/gh\/([^/]+)\/([^/]+)\/archive\/refs\/(heads|tags)\/([^/]+)\.(zip|tar\.gz)$/.exec(path))) {
    return { kind: 'archive', owner: m[1], repo: m[2], refType: m[3], b64Ref: m[4], format: m[5] };
  }
  if ((m = /^\/gh\/([^/]+)\/([^/]+)\.git\/(info\/refs|git-upload-pack)$/.exec(path))) {
    return { kind: 'git', owner: m[1], repo: m[2], endpoint: m[3] };
  }
  return null;
}

async function targetFor(route, owner, repo, cfg) {
  if (route.kind === 'release') {
    const tag = decodeB64uRef(route.b64Tag);
    const asset = validateSegment(route.assetRaw);
    return {
      url: `https://github.com/${owner}/${repo}/releases/download/${tag}/${asset}`,
      scope: buildScope(owner, repo, tag, decodeURIComponent(asset)),
    };
  }
  if (route.kind === 'raw') {
    const ref = decodeB64uRef(route.b64Ref);
    const file = route.path.split('/').map(validateSegment).join('/');
    return {
      url: `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${file}`,
      scope: buildScope(owner, repo),
    };
  }
  if (route.kind === 'archive') {
    const ref = decodeB64uRef(route.b64Ref);
    return {
      url: `https://codeload.github.com/${owner}/${repo}/${route.format}/refs/${route.refType}/${ref}`,
      scope: buildScope(owner, repo),
    };
  }
  const service = new URL(route._requestUrl).searchParams.get('service');
  if (service && service !== 'git-upload-pack') throw fail('PATH_FORBIDDEN', 403, 'Only git-upload-pack allowed');
  if (route._request.method === 'POST' && route.endpoint !== 'git-upload-pack') {
    throw fail('PATH_FORBIDDEN', 403, 'Git push forbidden');
  }
  return {
    url: `https://github.com/${owner}/${repo}.git/${route.endpoint}${service ? `?service=${service}` : ''}`,
    scope: buildScope(owner, repo),
  };
}

async function proxyDownload(request, env, cfg, route, ip, nowSec) {
  if (request.headers.get('upgrade')) throw fail('PATH_FORBIDDEN', 403, 'Upgrade forbidden');
  const { owner, repo } = validateOwnerRepo(route.owner, route.repo);
  if (!isRepoAllowed(cfg, owner, repo)) throw fail('REPO_NOT_ALLOWED', 403, 'Repository not in whitelist');
  route._request = request;
  route._requestUrl = request.url;
  const { url, scope } = await targetFor(route, owner, repo, cfg);
  await requireToken(cfg, request, scope, nowSec);
  limiter.check(ip, cfg, nowSec);

  let bodyForGit;
  if (route.kind === 'git' && request.method === 'POST') {
    const buf = await request.arrayBuffer();
    if (buf.byteLength > GIT_POST_MAX) throw fail('BAD_REQUEST', 400, 'Git POST body too large');
    bodyForGit = buf;
  }

  // 已知长度：上游 HEAD 预检用于前置 416 与字节预算（Git 未知长度除外）
  let fullLength = null;
  if (route.kind !== 'git' || request.method === 'HEAD') {
    const headReq = new Request(url, { method: 'HEAD' });
    const { response: head } = await fetchUpstream(headReq, url, env);
    const cl = Number(head.headers.get('content-length'));
    if (head.status !== 200 || !Number.isSafeInteger(cl) || cl <= 0) {
      throw fail('UPSTREAM_ERROR', 502, 'Upstream HEAD failed or missing Content-Length');
    }
    fullLength = cl;
  }

  const range = fullLength !== null ? normalizeRange(request.headers.get('range'), fullLength) : { kind: 'full' };
  if (range.kind === 'unsatisfiable') {
    return new Response(null, { status: 416, headers: { 'content-range': `bytes */${fullLength}` } });
  }
  const reserve = route.kind === 'git' ? 33554432
    : (range.kind === 'single' ? range.length : fullLength);
  limiter.reserveBytes(reserve, cfg, nowSec);

  const upstreamReq = new Request(url, {
    method: request.method,
    headers: request.headers,
    body: bodyForGit,
  });
  const { response: up } = await fetchUpstream(upstreamReq, url, env);
  if (up.status === 206 && fullLength !== null && range.kind === 'single'
      && !verify206(up.headers.get('content-range'), range, fullLength)) {
    throw fail('UPSTREAM_ERROR', 502, '206 Content-Range mismatch');
  }
  const headers = responseHeaders(up);
  headers.set('cache-control', 'no-store');
  const streamed = countBytes(up.body, n => { /* 已按预占计费；此处仅消费流，不整包缓冲 */ });
  return new Response(streamed, { status: up.status, headers });
}

export default {
  async fetch(request, env) {
    try {
      const cfg = getConfig(env);
      const ip = clientIp(request);
      const nowSec = Math.floor(Date.now() / 1000);
      const url = new URL(request.url);
      const path = url.pathname;

      if (path === '/healthz' && request.method === 'GET') {
        return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } });
      }

      if (path === '/v1/status' && request.method === 'GET') {
        return json({
          protocol_version: PROTOCOL_VERSION,
          ok: true,
          repos: cfg.allowedRepos,
          limits: { per_min: cfg.ratePerMin, per_hour: cfg.ratePerHour, daily_bytes: cfg.dailyByteBudget },
        });
      }

      if (path === '/v1/auth/token' && request.method === 'POST') {
        if (!cfg.tokenSecret) throw fail('CONFIG_ERROR', 503, 'TOKEN_SECRET is not configured');
        limiter.checkAuth(ip, nowSec);
        let body;
        try { body = await request.json(); } catch { throw fail('BAD_REQUEST', 400, 'Invalid JSON'); }
        const scope = String(body?.scope || '');
        const [kind, rest] = scope.split(':');
        if ((kind !== 'repo' && kind !== 'asset') || !rest) {
          throw fail('BAD_REQUEST', 400, 'scope must be repo:owner/repo or asset:owner/repo/tag/asset');
        }
        const segs = rest.split('/').filter(Boolean);
        if (!isRepoAllowed(cfg, segs[0], segs[1])
          || segs.length < (kind === 'asset' ? 4 : 2)) {
          throw fail('REPO_NOT_ALLOWED', 403, 'Scope repo not in whitelist');
        }
        const issued = await issueToken(cfg.tokenSecret, scope, nowSec, 900);
        return json({ token: issued.token, expires_in: 900, scope });
      }

      if (path === '/admin' && request.method === 'GET') {
        await requireAdmin(request, cfg);
        const stats = limiter.stats(nowSec);
        const page = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>CF-OUG Admin</title>
<style>body{font:14px/1.6 system-ui;background:#0f172a;color:#e2e8f0;padding:24px}pre{background:#1e293b;padding:16px;border-radius:8px}</style>
<h1>CF-OUG 状态（只读）</h1><pre>${JSON.stringify({
          protocol_version: PROTOCOL_VERSION,
          allowed_repos: cfg.allowedRepos,
          limits: { per_min: cfg.ratePerMin, per_hour: cfg.ratePerHour, daily_bytes: cfg.dailyByteBudget },
          isolate_stats: stats,
          note: '无数据库；限流与字节预算为当前 isolate 内的近似值，非全局精确计量。',
        }, null, 2)}</pre>`;
        return new Response(page, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
      }

      const route = parseRoute(path);
      if (!route) throw fail('NOT_FOUND', 404, 'Not found');
      if (!['GET', 'HEAD', 'POST'].includes(request.method)) throw fail('BAD_REQUEST', 400, 'Method not allowed');
      return await proxyDownload(request, env, cfg, route, ip, nowSec);
    } catch (e) {
      return handleError(e);
    }
  },
};
