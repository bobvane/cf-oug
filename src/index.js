// CF-OUG v2.1 — 极简个人 GitHub 下载加速 Worker（KV 白名单、零 D1、零运行时依赖）

import { getConfig, PROTOCOL_VERSION } from './config.js';
import { json, fail, handleError } from './response.js';
import { issueToken, verifyToken, scopeMatches } from './auth.js';
import { createLimiter } from './limit.js';
import { createRepoStore } from './repos.js';
import { handleAdmin } from './admin.js';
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

async function targetFor(route, owner, repo) {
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

async function proxyDownload(request, env, cfg, store, route, ip, nowSec) {
  if (request.headers.get('upgrade')) throw fail('PATH_FORBIDDEN', 403, 'Upgrade forbidden');
  const { owner, repo } = validateOwnerRepo(route.owner, route.repo);
  // 所有下载入口统一从 KV 白名单判断；KV 异常默认拒绝
  if (!(await store.has(owner, repo))) throw fail('REPO_NOT_ALLOWED', 403, 'Repository not in whitelist');
  route._request = request;
  route._requestUrl = request.url;
  const { url, scope } = await targetFor(route, owner, repo);
  await requireToken(cfg, request, scope, nowSec);
  limiter.check(ip, cfg, nowSec);

  let bodyForGit;
  if (route.kind === 'git' && request.method === 'POST') {
    const buf = await request.arrayBuffer();
    if (buf.byteLength > GIT_POST_MAX) throw fail('BAD_REQUEST', 400, 'Git POST body too large');
    bodyForGit = buf;
  }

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
  const streamed = countBytes(up.body, () => {});
  return new Response(streamed, { status: up.status, headers });
}

export default {
  async fetch(request, env) {
    try {
      const cfg = getConfig(env);
      const store = createRepoStore(env);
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
        if (!(await store.has(segs[0], segs[1])) || segs.length < (kind === 'asset' ? 4 : 2)) {
          throw fail('REPO_NOT_ALLOWED', 403, 'Scope repo not in whitelist');
        }
        const issued = await issueToken(cfg.tokenSecret, scope, nowSec, 900);
        return json({ token: issued.token, expires_in: 900, scope });
      }

      if (path === '/admin' || path.startsWith('/admin/')) {
        return await handleAdmin(request, env, cfg, store, path, url, nowSec, limiter);
      }

      const route = parseRoute(path);
      if (!route) throw fail('NOT_FOUND', 404, 'Not found');
      if (!['GET', 'HEAD', 'POST'].includes(request.method)) throw fail('BAD_REQUEST', 400, 'Method not allowed');
      return await proxyDownload(request, env, cfg, store, route, ip, nowSec);
    } catch (e) {
      return handleError(e);
    }
  },
};
