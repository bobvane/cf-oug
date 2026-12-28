// HTTP 响应与错误码（§3.2）

import { ERROR_MESSAGES, PROTOCOL_VERSION } from '../types.js';

export function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...extraHeaders,
    },
  });
}

export function errorResponse(code, status, message, extra = {}) {
  return json({ error: { code, message: message || ERROR_MESSAGES[code] || code, ...extra } }, status);
}

export function err(code, message, extra = {}) {
  const e = new Error(message || ERROR_MESSAGES[code] || code);
  e.code = code;
  e.status = typeof code === 'number' ? code : (ERROR_STATUS[code] || 500);
  e.extra = extra;
  return e;
}

export const ERROR_STATUS = {
  AUTH_REQUIRED: 401, AUTH_INVALID: 401, AUTH_EXPIRED: 401, AUTH_INVALID_SCOPE: 403,
  AUTH_RATE_LIMITED: 429, REPO_NOT_ALLOWED: 403, REPO_WRITE_FORBIDDEN: 403,
  RATE_LIMITED: 429, QUOTA_EXHAUSTED: 429, DOWNLOADS_PAUSED: 503,
  UPSTREAM_ERROR: 502, PROTECTION_UNAVAILABLE: 503, RANGE_NOT_SATISFIABLE: 416,
  BAD_REQUEST: 400, NOT_FOUND: 404, CSRF_INVALID: 403, PATH_FORBIDDEN: 403,
};

export function handleError(e) {
  if (e?.code && ERROR_STATUS[e.code]) {
    return errorResponse(e.code, ERROR_STATUS[e.code], e.message, e.extra || {});
  }
  return errorResponse('PROTECTION_UNAVAILABLE', 503, 'Internal error');
}

// 入站与出站响应头净化（§7.3）
const RESPONSE_ALLOW = new Set([
  'content-type', 'content-length', 'content-disposition', 'content-range',
  'accept-ranges', 'etag', 'last-modified', 'cache-control', 'expires',
  'vary', 'x-github-request-id',
]);

export function sanitizeResponseHeaders(headers) {
  const out = new Headers();
  for (const [k, v] of headers.entries()) {
    const lk = k.toLowerCase();
    if (RESPONSE_ALLOW.has(lk)) out.set(lk, v);
  }
  out.set('x-content-type-options', 'nosniff');
  out.set('referrer-policy', 'no-referrer');
  return out;
}

export function noStoreHeaders(extra = {}) {
  return { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extra };
}

export function protocolHeaders() {
  return { 'x-cf-oug-protocol': PROTOCOL_VERSION, 'cache-control': 'no-store' };
}
