// src/config.js
var PROTOCOL_VERSION = "v1";
var UPSTREAM_HOSTS = /* @__PURE__ */ new Set([
  "github.com",
  "codeload.github.com",
  "raw.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "objects.githubusercontent.com"
]);
var SAFE_NAME = /^[A-Za-z0-9._-]+$/;
function positiveInt(raw, fallback) {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}
function parseRepos(raw) {
  const out = /* @__PURE__ */ new Set();
  for (const item of String(raw || "").split(/[\s,;]+/)) {
    const s = item.trim().toLowerCase();
    if (!s) continue;
    const [owner, repo, extra] = s.split("/");
    if (extra || !SAFE_NAME.test(owner || "") || !SAFE_NAME.test(repo || "")) continue;
    if (owner === "." || owner === ".." || repo === "." || repo === "..") continue;
    out.add(`${owner}/${repo}`);
  }
  return [...out].sort();
}
function getConfig(env) {
  return {
    allowedRepos: parseRepos(env.ALLOWED_REPOS),
    tokenSecret: env.TOKEN_SECRET || "",
    adminPasswordHash: env.ADMIN_PASSWORD_HASH || "",
    ratePerMin: positiveInt(env.RATE_LIMIT_PER_MIN, 60),
    ratePerHour: positiveInt(env.RATE_LIMIT_PER_HOUR, 600),
    dailyByteBudget: positiveInt(env.DOWNLOAD_DAILY_BYTE_BUDGET, 5368709120)
  };
}
function isRepoAllowed(cfg, owner, repo) {
  return cfg.allowedRepos.includes(`${owner.toLowerCase()}/${repo.toLowerCase()}`);
}

// src/response.js
var ERROR_STATUS = {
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
  CONFIG_ERROR: 503
};
function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extra
    }
  });
}
function fail(code, status, message, extra = {}) {
  const e = new Error(message || code);
  e.code = code;
  e.status = status ?? ERROR_STATUS[code] ?? 500;
  e.extra = extra;
  return e;
}
function handleError(e) {
  const status = e?.status || ERROR_STATUS[e?.code] || 500;
  const code = e?.code || "INTERNAL_ERROR";
  const extra = e?.extra || {};
  const challenge = extra["www-authenticate"];
  if (challenge) delete extra["www-authenticate"];
  return json(
    { error: { code, message: e?.message || "Internal error", ...extra } },
    status,
    challenge ? { "www-authenticate": challenge } : {}
  );
}
var RESPONSE_ALLOW = /* @__PURE__ */ new Set([
  "content-type",
  "content-length",
  "content-disposition",
  "content-range",
  "accept-ranges",
  "etag",
  "last-modified",
  "cache-control",
  "expires"
]);
function sanitizeHeaders(headers) {
  const out = new Headers();
  for (const [k, v] of headers.entries()) {
    if (RESPONSE_ALLOW.has(k.toLowerCase())) out.set(k, v);
  }
  out.set("x-content-type-options", "nosniff");
  out.set("referrer-policy", "no-referrer");
  return out;
}

// src/auth.js
var enc = new TextEncoder();
var dec = new TextDecoder();
function b64u(bytes) {
  const bin = typeof bytes === "string" ? enc.encode(bytes) : bytes;
  let s = "";
  for (const b of bin) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function unb64u(str) {
  if (!/^[A-Za-z0-9_-]*$/.test(str)) throw new Error("invalid base64url");
  let s = str.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function equal(a, b) {
  const x = enc.encode(String(a)), y = enc.encode(String(b));
  if (x.length !== y.length) return false;
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}
async function hmac(secret, data) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(data));
  return b64u(new Uint8Array(sig));
}
async function issueToken(secret, scope, nowSec, ttl = 900) {
  const raw = new Uint8Array(16);
  crypto.getRandomValues(raw);
  const payload = { v: 1, scope, iat: nowSec, exp: nowSec + ttl, jti: b64u(raw) };
  const body = b64u(JSON.stringify(payload));
  return { token: `${body}.${await hmac(secret, body)}`, payload };
}
async function verifyToken(secret, token, nowSec) {
  if (!secret || !token || typeof token !== "string") return null;
  const [body, sig] = token.split(".");
  if (!body || !sig || token.split(".").length !== 2) return null;
  if (!equal(sig, await hmac(secret, body))) return null;
  try {
    const p = JSON.parse(dec.decode(unb64u(body)));
    if (p.v !== 1 || !p.scope || !p.jti || typeof p.exp !== "number" || p.exp <= nowSec) return null;
    return p;
  } catch {
    return null;
  }
}
function scopeMatches(tokenScope, expected) {
  if (tokenScope === expected) return true;
  if (tokenScope.startsWith("repo:") && expected.startsWith("asset:")) {
    return tokenScope === expected.slice(0, expected.lastIndexOf("/"));
  }
  return false;
}
async function verifyPasswordHash(password, stored) {
  if (!stored || typeof stored !== "string") return false;
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iter = Number(parts[1]);
  if (!Number.isInteger(iter) || iter < 1e3 || iter > 1e6) return false;
  let salt, expected;
  try {
    salt = unb64u(parts[2]);
    expected = unb64u(parts[3]);
  } catch {
    return false;
  }
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = new Uint8Array(await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: iter, hash: "SHA-256" },
    key,
    256
  ));
  return equal(b64u(bits), b64u(expected));
}
async function requireAdmin(request, cfg) {
  if (!cfg.adminPasswordHash) throw fail("CONFIG_ERROR", 503, "ADMIN_PASSWORD_HASH is not configured");
  const h = request.headers.get("authorization") || "";
  const m = /^Basic\s+(\S+)$/i.exec(h);
  if (!m) throw fail("AUTH_REQUIRED", 401, "Admin Basic Auth required", { "www-authenticate": 'Basic realm="CF-OUG"' });
  let decoded;
  try {
    decoded = dec.decode(unb64u(m[1]));
  } catch {
    throw fail("AUTH_INVALID", 401, "Invalid Basic Auth");
  }
  const idx = decoded.indexOf(":");
  if (idx < 0) throw fail("AUTH_INVALID", 401, "Invalid Basic Auth");
  const password = decoded.slice(idx + 1);
  if (!await verifyPasswordHash(password, cfg.adminPasswordHash)) {
    throw fail("AUTH_INVALID", 401, "Invalid admin password");
  }
}

// src/limit.js
function utcDay(nowSec) {
  return new Date(nowSec * 1e3).toISOString().slice(0, 10);
}
function createLimiter() {
  const counters = /* @__PURE__ */ new Map();
  let bytesDay = utcDay(Math.floor(Date.now() / 1e3));
  let bytesUsed = 0;
  let downloads = 0;
  function hit(key, max, windowSec, nowSec) {
    const cur = counters.get(key);
    if (!cur || cur.resetAt <= nowSec) {
      counters.set(key, { count: 1, resetAt: nowSec + windowSec });
      return;
    }
    cur.count++;
    if (cur.count > max) throw fail("RATE_LIMITED", 429, "Rate limit exceeded");
  }
  function prune(nowSec) {
    if (counters.size > 2e3) {
      for (const [k, v] of counters) if (v.resetAt <= nowSec) counters.delete(k);
      if (counters.size > 2e3) counters.delete(counters.keys().next().value);
    }
  }
  return {
    check(ip, cfg, nowSec) {
      hit(`m:${ip}`, cfg.ratePerMin, 60, nowSec);
      hit(`h:${ip}`, cfg.ratePerHour, 3600, nowSec);
      prune(nowSec);
    },
    checkAuth(ip, nowSec) {
      hit(`auth:${ip}`, 20, 3600, nowSec);
      prune(nowSec);
    },
    reserveBytes(size, cfg, nowSec) {
      const day = utcDay(nowSec);
      if (day !== bytesDay) {
        bytesDay = day;
        bytesUsed = 0;
        downloads = 0;
      }
      if (bytesUsed + size > cfg.dailyByteBudget) {
        throw fail("QUOTA_EXHAUSTED", 429, "Daily byte budget exceeded (approximate, per isolate)");
      }
      bytesUsed += size;
      downloads++;
    },
    stats(nowSec) {
      const day = utcDay(nowSec);
      if (day !== bytesDay) {
        bytesDay = day;
        bytesUsed = 0;
        downloads = 0;
      }
      return { day, bytesUsed, downloads, trackedIps: counters.size };
    }
  };
}

// src/proxy.js
var RESIDUAL_PERCENT = /%[0-9A-Fa-f]{2}/;
var CONTROL = /[\x00-\x1f\x7f]/;
var FORWARD_HEADERS = [
  "range",
  "if-none-match",
  "if-modified-since",
  "if-range",
  "accept",
  "git-protocol",
  "content-type"
];
function validateSegment(raw) {
  if (typeof raw !== "string" || !raw || raw.length > 1024) throw fail("PATH_FORBIDDEN", 403, "Invalid path segment");
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw fail("BAD_REQUEST", 400, "Invalid percent encoding");
  }
  if (decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\") || CONTROL.test(decoded) || RESIDUAL_PERCENT.test(decoded)) {
    throw fail("PATH_FORBIDDEN", 403, "Unsafe path segment");
  }
  return encodeURIComponent(decoded);
}
function decodeB64uRef(str) {
  if (!str || !/^[A-Za-z0-9_-]+$/.test(str)) throw fail("BAD_REQUEST", 400, "Invalid base64url ref");
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(unb64u(str));
  } catch {
    throw fail("BAD_REQUEST", 400, "Invalid base64url ref");
  }
  if (!text || text.startsWith("/") || text.endsWith("/") || text.includes("//")) {
    throw fail("PATH_FORBIDDEN", 403, "Invalid ref path");
  }
  return text.split("/").map(validateSegment).join("/");
}
function validateOwnerRepo(owner, repo) {
  const ok = /^[A-Za-z0-9._-]+$/.test(owner || "") && /^[A-Za-z0-9._-]+$/.test(repo || "");
  if (!ok || owner.length > 100 || repo.length > 100 || owner === "." || owner === ".." || repo === "." || repo === "..") {
    throw fail("BAD_REQUEST", 400, "Invalid owner or repo");
  }
  return { owner: owner.toLowerCase(), repo: repo.toLowerCase() };
}
function buildScope(owner, repo, tag, asset) {
  return asset ? `asset:${owner}/${repo}/${tag}/${asset}` : `repo:${owner}/${repo}`;
}
function validateUpstreamUrl(raw, authorizedRelease) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw fail("UPSTREAM_ERROR", 502, "Invalid upstream URL");
  }
  if (url.protocol !== "https:" || url.port || url.username || url.password || !UPSTREAM_HOSTS.has(url.hostname)) {
    throw fail("UPSTREAM_ERROR", 502, "Upstream host not allowed");
  }
  if ((url.hostname === "release-assets.githubusercontent.com" || url.hostname === "objects.githubusercontent.com") && !authorizedRelease) {
    throw fail("UPSTREAM_ERROR", 502, "Signed host without authorized redirect chain");
  }
  return url;
}
function makeHeaders(request, authorize, hop) {
  const h = new Headers();
  for (const k of FORWARD_HEADERS) {
    const v = request.headers.get(k);
    if (v) h.set(k, v);
  }
  h.set("accept-encoding", "identity");
  h.set("user-agent", "CF-OUG/2.0");
  if (authorize && hop === 0) h.set("authorization", authorize);
  return h;
}
async function fetchUpstream(request, targetUrl, env, { maxHops = 5 } = {}) {
  let url = validateUpstreamUrl(targetUrl, false);
  const authorize = env.GITHUB_TOKEN && url.hostname === "github.com" ? `Bearer ${env.GITHUB_TOKEN}` : "";
  let authorizedRelease = false;
  for (let hop = 0; hop <= maxHops; hop++) {
    const resp = await fetch(url.toString(), {
      method: request.method === "HEAD" ? "HEAD" : "GET",
      headers: makeHeaders(request, authorize, hop),
      redirect: "manual",
      body: request.method === "POST" && hop === 0 ? request.body : void 0,
      signal: AbortSignal.timeout(15e3)
    });
    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers.get("location");
      if (!location) throw fail("UPSTREAM_ERROR", 502, "Redirect without Location");
      try {
        resp.body?.cancel();
      } catch {
      }
      if (url.hostname === "github.com" && /^\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/releases\/download\//.test(url.pathname)) {
        authorizedRelease = true;
      }
      url = validateUpstreamUrl(new URL(location, url).toString(), authorizedRelease);
      continue;
    }
    return { response: resp, finalUrl: url };
  }
  throw fail("UPSTREAM_ERROR", 502, "Too many redirects");
}
function normalizeRange(rangeHeader, fullLength) {
  if (!rangeHeader || !Number.isSafeInteger(fullLength) || fullLength <= 0) return { kind: "full" };
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
  if (!m) return { kind: "full" };
  const [, a, b] = m;
  if (!a && !b) return { kind: "full" };
  let start, end;
  if (!a) {
    const suffix = Number(b);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: "full" };
    start = Math.max(0, fullLength - suffix);
    end = fullLength - 1;
  } else {
    start = Number(a);
    end = b ? Math.min(Number(b), fullLength - 1) : fullLength - 1;
  }
  if (!Number.isSafeInteger(start) || start > end || start >= fullLength) {
    return { kind: "unsatisfiable", fullLength };
  }
  return { kind: "single", start, end, length: end - start + 1, fullLength };
}
function verify206(header, expected, fullLength) {
  if (!header) return false;
  const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(String(header).trim());
  if (!m) return false;
  return Number(m[1]) === expected.start && Number(m[2]) === expected.end && (m[3] === "*" || Number(m[3]) === fullLength);
}
function responseHeaders(upstream) {
  return sanitizeHeaders(upstream.headers);
}
function countBytes(body, onBytes) {
  if (!body) return body;
  const reader = body.getReader();
  return new ReadableStream({
    async pull(controller) {
      const { value, done } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      onBytes(chunk.length);
      controller.enqueue(chunk);
    },
    async cancel() {
      try {
        await reader.cancel();
      } catch {
      }
    }
  });
}

// src/index.js
var limiter = createLimiter();
var GIT_POST_MAX = 1048576;
function clientIp(request) {
  const ip = request.headers.get("cf-connecting-ip") || "";
  return /^[0-9a-fA-F.:]{3,45}$/.test(ip) ? ip : "unknown";
}
function requireToken(cfg, request, expectedScope, nowSec) {
  const h = request.headers.get("authorization") || "";
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  if (!m) throw fail("AUTH_REQUIRED", 401, "Bearer token required");
  return verifyToken(cfg.tokenSecret, m[1], nowSec).then((payload) => {
    if (!payload || !scopeMatches(payload.scope, expectedScope)) {
      throw fail("AUTH_INVALID_SCOPE", 403, "Invalid or expired token / scope mismatch");
    }
    return payload;
  });
}
function parseRoute(path) {
  let m;
  if (m = /^\/gh\/([^/]+)\/([^/]+)\/releases\/download\/([^/]+)\/([^/]+)$/.exec(path)) {
    return { kind: "release", owner: m[1], repo: m[2], b64Tag: m[3], assetRaw: m[4] };
  }
  if (m = /^\/gh\/([^/]+)\/([^/]+)\/raw\/([^/]+)\/(.+)$/.exec(path)) {
    return { kind: "raw", owner: m[1], repo: m[2], b64Ref: m[3], path: m[4] };
  }
  if (m = /^\/gh\/([^/]+)\/([^/]+)\/archive\/refs\/(heads|tags)\/([^/]+)\.(zip|tar\.gz)$/.exec(path)) {
    return { kind: "archive", owner: m[1], repo: m[2], refType: m[3], b64Ref: m[4], format: m[5] };
  }
  if (m = /^\/gh\/([^/]+)\/([^/]+)\.git\/(info\/refs|git-upload-pack)$/.exec(path)) {
    return { kind: "git", owner: m[1], repo: m[2], endpoint: m[3] };
  }
  return null;
}
async function targetFor(route, owner, repo, cfg) {
  if (route.kind === "release") {
    const tag = decodeB64uRef(route.b64Tag);
    const asset = validateSegment(route.assetRaw);
    return {
      url: `https://github.com/${owner}/${repo}/releases/download/${tag}/${asset}`,
      scope: buildScope(owner, repo, tag, decodeURIComponent(asset))
    };
  }
  if (route.kind === "raw") {
    const ref = decodeB64uRef(route.b64Ref);
    const file = route.path.split("/").map(validateSegment).join("/");
    return {
      url: `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${file}`,
      scope: buildScope(owner, repo)
    };
  }
  if (route.kind === "archive") {
    const ref = decodeB64uRef(route.b64Ref);
    return {
      url: `https://codeload.github.com/${owner}/${repo}/${route.format}/refs/${route.refType}/${ref}`,
      scope: buildScope(owner, repo)
    };
  }
  const service = new URL(route._requestUrl).searchParams.get("service");
  if (service && service !== "git-upload-pack") throw fail("PATH_FORBIDDEN", 403, "Only git-upload-pack allowed");
  if (route._request.method === "POST" && route.endpoint !== "git-upload-pack") {
    throw fail("PATH_FORBIDDEN", 403, "Git push forbidden");
  }
  return {
    url: `https://github.com/${owner}/${repo}.git/${route.endpoint}${service ? `?service=${service}` : ""}`,
    scope: buildScope(owner, repo)
  };
}
async function proxyDownload(request, env, cfg, route, ip, nowSec) {
  if (request.headers.get("upgrade")) throw fail("PATH_FORBIDDEN", 403, "Upgrade forbidden");
  const { owner, repo } = validateOwnerRepo(route.owner, route.repo);
  if (!isRepoAllowed(cfg, owner, repo)) throw fail("REPO_NOT_ALLOWED", 403, "Repository not in whitelist");
  route._request = request;
  route._requestUrl = request.url;
  const { url, scope } = await targetFor(route, owner, repo, cfg);
  await requireToken(cfg, request, scope, nowSec);
  limiter.check(ip, cfg, nowSec);
  let bodyForGit;
  if (route.kind === "git" && request.method === "POST") {
    const buf = await request.arrayBuffer();
    if (buf.byteLength > GIT_POST_MAX) throw fail("BAD_REQUEST", 400, "Git POST body too large");
    bodyForGit = buf;
  }
  let fullLength = null;
  if (route.kind !== "git" || request.method === "HEAD") {
    const headReq = new Request(url, { method: "HEAD" });
    const { response: head } = await fetchUpstream(headReq, url, env);
    const cl = Number(head.headers.get("content-length"));
    if (head.status !== 200 || !Number.isSafeInteger(cl) || cl <= 0) {
      throw fail("UPSTREAM_ERROR", 502, "Upstream HEAD failed or missing Content-Length");
    }
    fullLength = cl;
  }
  const range = fullLength !== null ? normalizeRange(request.headers.get("range"), fullLength) : { kind: "full" };
  if (range.kind === "unsatisfiable") {
    return new Response(null, { status: 416, headers: { "content-range": `bytes */${fullLength}` } });
  }
  const reserve = route.kind === "git" ? 33554432 : range.kind === "single" ? range.length : fullLength;
  limiter.reserveBytes(reserve, cfg, nowSec);
  const upstreamReq = new Request(url, {
    method: request.method,
    headers: request.headers,
    body: bodyForGit
  });
  const { response: up } = await fetchUpstream(upstreamReq, url, env);
  if (up.status === 206 && fullLength !== null && range.kind === "single" && !verify206(up.headers.get("content-range"), range, fullLength)) {
    throw fail("UPSTREAM_ERROR", 502, "206 Content-Range mismatch");
  }
  const headers = responseHeaders(up);
  headers.set("cache-control", "no-store");
  const streamed = countBytes(up.body, (n) => {
  });
  return new Response(streamed, { status: up.status, headers });
}
var index_default = {
  async fetch(request, env) {
    try {
      const cfg = getConfig(env);
      const ip = clientIp(request);
      const nowSec = Math.floor(Date.now() / 1e3);
      const url = new URL(request.url);
      const path = url.pathname;
      if (path === "/healthz" && request.method === "GET") {
        return new Response("ok", { status: 200, headers: { "content-type": "text/plain" } });
      }
      if (path === "/v1/status" && request.method === "GET") {
        return json({
          protocol_version: PROTOCOL_VERSION,
          ok: true,
          repos: cfg.allowedRepos,
          limits: { per_min: cfg.ratePerMin, per_hour: cfg.ratePerHour, daily_bytes: cfg.dailyByteBudget }
        });
      }
      if (path === "/v1/auth/token" && request.method === "POST") {
        if (!cfg.tokenSecret) throw fail("CONFIG_ERROR", 503, "TOKEN_SECRET is not configured");
        limiter.checkAuth(ip, nowSec);
        let body;
        try {
          body = await request.json();
        } catch {
          throw fail("BAD_REQUEST", 400, "Invalid JSON");
        }
        const scope = String(body?.scope || "");
        const [kind, rest] = scope.split(":");
        if (kind !== "repo" && kind !== "asset" || !rest) {
          throw fail("BAD_REQUEST", 400, "scope must be repo:owner/repo or asset:owner/repo/tag/asset");
        }
        const segs = rest.split("/").filter(Boolean);
        if (!isRepoAllowed(cfg, segs[0], segs[1]) || segs.length < (kind === "asset" ? 4 : 2)) {
          throw fail("REPO_NOT_ALLOWED", 403, "Scope repo not in whitelist");
        }
        const issued = await issueToken(cfg.tokenSecret, scope, nowSec, 900);
        return json({ token: issued.token, expires_in: 900, scope });
      }
      if (path === "/admin" && request.method === "GET") {
        await requireAdmin(request, cfg);
        const stats = limiter.stats(nowSec);
        const page = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>CF-OUG Admin</title>
<style>body{font:14px/1.6 system-ui;background:#0f172a;color:#e2e8f0;padding:24px}pre{background:#1e293b;padding:16px;border-radius:8px}</style>
<h1>CF-OUG \u72B6\u6001\uFF08\u53EA\u8BFB\uFF09</h1><pre>${JSON.stringify({
          protocol_version: PROTOCOL_VERSION,
          allowed_repos: cfg.allowedRepos,
          limits: { per_min: cfg.ratePerMin, per_hour: cfg.ratePerHour, daily_bytes: cfg.dailyByteBudget },
          isolate_stats: stats,
          note: "\u65E0\u6570\u636E\u5E93\uFF1B\u9650\u6D41\u4E0E\u5B57\u8282\u9884\u7B97\u4E3A\u5F53\u524D isolate \u5185\u7684\u8FD1\u4F3C\u503C\uFF0C\u975E\u5168\u5C40\u7CBE\u786E\u8BA1\u91CF\u3002"
        }, null, 2)}</pre>`;
        return new Response(page, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
      }
      const route = parseRoute(path);
      if (!route) throw fail("NOT_FOUND", 404, "Not found");
      if (!["GET", "HEAD", "POST"].includes(request.method)) throw fail("BAD_REQUEST", 400, "Method not allowed");
      return await proxyDownload(request, env, cfg, route, ip, nowSec);
    } catch (e) {
      return handleError(e);
    }
  }
};
export {
  index_default as default
};
