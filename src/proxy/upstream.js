// 上游请求：精确主机白名单、逐跳重定向校验、头净化（§7.3, §7.5）

import { UPSTREAM_HOSTS } from '../types.js';
import { err } from '../lib/http.js';

const REQUEST_ALLOW = new Set([
  'accept', 'accept-encoding', 'authorization', 'content-type', 'git-protocol',
  'if-none-match', 'if-modified-since', 'if-range', 'range', 'user-agent',
]);

function validateUpstreamUrl(raw, authorizedContext = null) {
  let url;
  try { url = new URL(raw); } catch { throw err('UPSTREAM_ERROR', 'Invalid upstream URL'); }
  if (url.protocol !== 'https:' || url.port !== '' || url.username || url.password) {
    throw err('UPSTREAM_ERROR', 'Invalid upstream URL scheme or credentials');
  }
  if (!UPSTREAM_HOSTS.has(url.hostname)) throw err('UPSTREAM_ERROR', 'Upstream host not allowed');
  // 签名主机仅允许来自已授权 github.com/{owner}/{repo}/releases/download/... 的重定向链
  if (url.hostname === 'release-assets.githubusercontent.com' || url.hostname === 'objects.githubusercontent.com') {
    if (!authorizedContext || authorizedContext.host !== 'github.com') {
      throw err('UPSTREAM_ERROR', 'Signed asset host without authorized redirect chain');
    }
  }
  return url;
}

export function forwardHeaders(request, { githubToken = '', authorize = '' } = {}) {
  const h = new Headers();
  for (const [k, v] of request.headers.entries()) {
    if (REQUEST_ALLOW.has(k.toLowerCase())) h.set(k, v);
  }
  h.set('accept-encoding', 'identity');
  if (!h.has('user-agent')) h.set('user-agent', 'CF-OUG/1.0');
  if (authorize) {
    h.set('authorization', authorize);
  } else if (githubToken) {
    h.set('authorization', `Bearer ${githubToken}`);
  }
  return h;
}

export async function upstreamFetch(request, targetUrl, env, ctx, { maxHops = 5, timeoutMs = 10000, githubToken = '' } = {}) {
  let url = validateUpstreamUrl(targetUrl);
  let authorize = githubToken ? `Bearer ${githubToken}` : '';
  // 若客户端带 GitHub PAT（仅管理端可选），不向上游转发任意 Authorization
  let authorizedContext = null;
  for (let hop = 0; hop <= maxHops; hop++) {
    const headers = forwardHeaders(request, { authorize });
    const resp = await fetch(url.toString(), {
      method: request.method === 'HEAD' ? 'HEAD' : 'GET',
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers.get('location');
      if (!location) throw err('UPSTREAM_ERROR', 'Redirect without location');
      try { resp.body?.cancel(); } catch {}
      const next = new URL(location, url).toString();
      authorizedContext = { host: url.hostname, path: url.pathname };
      // 仅允许从已授权 github.com Release 下载链跳向签名资产主机
      const isAuthorizedRelease = authorizedContext.host === 'github.com'
        && /^\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/releases\/download\//.test(authorizedContext.path);
      url = validateUpstreamUrl(next, isAuthorizedRelease ? authorizedContext : null);
      authorize = '';
      continue;
    }
    return { response: resp, finalUrl: url };
  }
  throw err('UPSTREAM_ERROR', 'Too many redirects');
}

// 内部上游 HEAD 预检（不计 B1，继承该 GET 的配额；§2.3, §7.5）
export async function headPrecheck(request, targetUrl, env, ctx) {
  const headReq = new Request(targetUrl, {
    method: 'HEAD',
    headers: forwardHeaders(request, { authorize: env.secrets.GITHUB_TOKEN ? `Bearer ${env.secrets.GITHUB_TOKEN}` : '' }),
  });
  const { response } = await upstreamFetch(headReq, targetUrl, env, ctx, { maxHops: 5, timeoutMs: 10000 });
  if (response.status !== 200) {
    try { response.body?.cancel(); } catch {}
    throw err('UPSTREAM_ERROR', `Upstream HEAD status ${response.status}`);
  }
  const cl = response.headers.get('content-length');
  const fullLength = cl ? Number(cl) : null;
  if (fullLength === null || !Number.isSafeInteger(fullLength) || fullLength < 0) {
    throw err('UPSTREAM_ERROR', 'Missing or invalid Content-Length');
  }
  return {
    fullLength,
    etag: response.headers.get('etag'),
    lastModified: response.headers.get('last-modified'),
    acceptRanges: response.headers.get('accept-ranges'),
  };
}
