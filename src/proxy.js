// 路径安全、上游重建、逐跳重定向与 Range 流式透传

import { UPSTREAM_HOSTS } from './config.js';
import { unb64u } from './auth.js';
import { fail, sanitizeHeaders } from './response.js';

const RESIDUAL_PERCENT = /%[0-9A-Fa-f]{2}/;
const CONTROL = /[\x00-\x1f\x7f]/;
const FORWARD_HEADERS = [
  'range', 'if-none-match', 'if-modified-since', 'if-range',
  'accept', 'git-protocol', 'content-type',
];

export function validateSegment(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 1024) throw fail('PATH_FORBIDDEN', 403, 'Invalid path segment');
  let decoded;
  try { decoded = decodeURIComponent(raw); } catch { throw fail('BAD_REQUEST', 400, 'Invalid percent encoding'); }
  if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')
    || CONTROL.test(decoded) || RESIDUAL_PERCENT.test(decoded)) {
    throw fail('PATH_FORBIDDEN', 403, 'Unsafe path segment');
  }
  return encodeURIComponent(decoded);
}

export function decodeB64uRef(str) {
  if (!str || !/^[A-Za-z0-9_-]+$/.test(str)) throw fail('BAD_REQUEST', 400, 'Invalid base64url ref');
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(unb64u(str)); }
  catch { throw fail('BAD_REQUEST', 400, 'Invalid base64url ref'); }
  if (!text || text.startsWith('/') || text.endsWith('/') || text.includes('//')) {
    throw fail('PATH_FORBIDDEN', 403, 'Invalid ref path');
  }
  return text.split('/').map(validateSegment).join('/');
}

export function validateOwnerRepo(owner, repo) {
  const ok = /^[A-Za-z0-9._-]+$/.test(owner || '') && /^[A-Za-z0-9._-]+$/.test(repo || '');
  if (!ok || owner.length > 100 || repo.length > 100 || owner === '.' || owner === '..' || repo === '.' || repo === '..') {
    throw fail('BAD_REQUEST', 400, 'Invalid owner or repo');
  }
  return { owner: owner.toLowerCase(), repo: repo.toLowerCase() };
}

export function buildScope(owner, repo, tag, asset) {
  return asset ? `asset:${owner}/${repo}/${tag}/${asset}` : `repo:${owner}/${repo}`;
}

function validateUpstreamUrl(raw, authorizedRelease) {
  let url;
  try { url = new URL(raw); } catch { throw fail('UPSTREAM_ERROR', 502, 'Invalid upstream URL'); }
  if (url.protocol !== 'https:' || url.port || url.username || url.password
    || !UPSTREAM_HOSTS.has(url.hostname)) {
    throw fail('UPSTREAM_ERROR', 502, 'Upstream host not allowed');
  }
  if ((url.hostname === 'release-assets.githubusercontent.com'
      || url.hostname === 'objects.githubusercontent.com') && !authorizedRelease) {
    throw fail('UPSTREAM_ERROR', 502, 'Signed host without authorized redirect chain');
  }
  return url;
}

function makeHeaders(request, authorize, hop) {
  const h = new Headers();
  for (const k of FORWARD_HEADERS) {
    const v = request.headers.get(k);
    if (v) h.set(k, v);
  }
  h.set('accept-encoding', 'identity');
  h.set('user-agent', 'CF-OUG/2.0');
  if (authorize && hop === 0) h.set('authorization', authorize);
  return h;
}

// 逐跳手动重定向：隐藏 Location 与签名参数，最多 5 跳
export async function fetchUpstream(request, targetUrl, env, { maxHops = 5 } = {}) {
  let url = validateUpstreamUrl(targetUrl, false);
  const authorize = env.GITHUB_TOKEN && url.hostname === 'github.com'
    ? `Bearer ${env.GITHUB_TOKEN}` : '';
  let authorizedRelease = false;
  for (let hop = 0; hop <= maxHops; hop++) {
    const resp = await fetch(url.toString(), {
      method: request.method === 'HEAD' ? 'HEAD' : 'GET',
      headers: makeHeaders(request, authorize, hop),
      redirect: 'manual',
      body: request.method === 'POST' && hop === 0 ? request.body : undefined,
      signal: AbortSignal.timeout(15000),
    });
    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers.get('location');
      if (!location) throw fail('UPSTREAM_ERROR', 502, 'Redirect without Location');
      try { resp.body?.cancel(); } catch {}
      if (url.hostname === 'github.com'
        && /^\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/releases\/download\//.test(url.pathname)) {
        authorizedRelease = true;
      }
      url = validateUpstreamUrl(new URL(location, url).toString(), authorizedRelease);
      continue;
    }
    return { response: resp, finalUrl: url };
  }
  throw fail('UPSTREAM_ERROR', 502, 'Too many redirects');
}

export function normalizeRange(rangeHeader, fullLength) {
  if (!rangeHeader || !Number.isSafeInteger(fullLength) || fullLength <= 0) return { kind: 'full' };
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
  if (!m) return { kind: 'full' };
  const [, a, b] = m;
  if (!a && !b) return { kind: 'full' };
  let start, end;
  if (!a) {
    const suffix = Number(b);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'full' };
    start = Math.max(0, fullLength - suffix);
    end = fullLength - 1;
  } else {
    start = Number(a);
    end = b ? Math.min(Number(b), fullLength - 1) : fullLength - 1;
  }
  if (!Number.isSafeInteger(start) || start > end || start >= fullLength) {
    return { kind: 'unsatisfiable', fullLength };
  }
  return { kind: 'single', start, end, length: end - start + 1, fullLength };
}

export function verify206(header, expected, fullLength) {
  if (!header) return false;
  const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(String(header).trim());
  if (!m) return false;
  return Number(m[1]) === expected.start && Number(m[2]) === expected.end
    && (m[3] === '*' || Number(m[3]) === fullLength);
}

export function responseHeaders(upstream) {
  return sanitizeHeaders(upstream.headers);
}

// 估算响应体字节上限（无缓冲区，不整包读取）
export function countBytes(body, onBytes) {
  if (!body) return body;
  const reader = body.getReader();
  return new ReadableStream({
    async pull(controller) {
      const { value, done } = await reader.read();
      if (done) { controller.close(); return; }
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      onBytes(chunk.length);
      controller.enqueue(chunk);
    },
    async cancel() { try { await reader.cancel(); } catch {} },
  });
}
