// 统一 JSON 与错误响应

export const ERROR_STATUS = {
  BAD_REQUEST: 400,
  AUTH_REQUIRED: 401,
  AUTH_INVALID: 401,
  AUTH_INVALID_SCOPE: 403,
  REPO_NOT_ALLOWED: 403,
  PATH_FORBIDDEN: 403,
  NOT_FOUND: 404,
  RANGE_NOT_SATISFIABLE: 416,
  RATE_LIMITED: 429,
  QUOTA_EXHAUSTED: 429,
  UPSTREAM_ERROR: 502,
  CONFIG_ERROR: 503,
};

export function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...extra,
    },
  });
}

export function fail(code, status, message, extra = {}) {
  const e = new Error(message || code);
  e.code = code;
  e.status = status ?? ERROR_STATUS[code] ?? 500;
  e.extra = extra;
  return e;
}

export function handleError(e) {
  const status = e?.status || ERROR_STATUS[e?.code] || 500;
  const code = e?.code || 'INTERNAL_ERROR';
  const extra = e?.extra || {};
  const challenge = extra['www-authenticate'];
  if (challenge) delete extra['www-authenticate'];
  return json(
    { error: { code, message: e?.message || 'Internal error', ...extra } },
    status,
    challenge ? { 'www-authenticate': challenge } : {},
  );
}

const RESPONSE_ALLOW = new Set([
  'content-type', 'content-length', 'content-disposition', 'content-range',
  'accept-ranges', 'etag', 'last-modified', 'cache-control', 'expires',
]);

export function sanitizeHeaders(headers) {
  const out = new Headers();
  for (const [k, v] of headers.entries()) {
    if (RESPONSE_ALLOW.has(k.toLowerCase())) out.set(k, v);
  }
  out.set('x-content-type-options', 'nosniff');
  out.set('referrer-policy', 'no-referrer');
  return out;
}
