// src/config.js
var PROTOCOL_VERSION = "v1";
var APP_VERSION = "0.1.9";
var VERSION_REPO = "bobvane/cf-oug";
var UPSTREAM_HOSTS = /* @__PURE__ */ new Set([
  "github.com",
  "codeload.github.com",
  "raw.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "objects.githubusercontent.com"
]);
function positiveInt(raw, fallback) {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}
function getConfig(env) {
  return {
    tokenSecret: env.TOKEN_SECRET || "",
    adminUsername: String(env.ADMIN_USERNAME || "admin").trim() || "admin",
    adminPasswordHash: env.ADMIN_PASSWORD_HASH || "",
    ratePerMin: positiveInt(env.RATE_LIMIT_PER_MIN, 60),
    ratePerHour: positiveInt(env.RATE_LIMIT_PER_HOUR, 600),
    dailyByteBudget: positiveInt(env.DOWNLOAD_DAILY_BYTE_BUDGET, 5368709120)
  };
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
function unb64(str) {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(str) || str.length % 4 !== 0) throw new Error("invalid base64");
  const bin = atob(str);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return dec.decode(bytes);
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
    decoded = unb64(m[1]);
  } catch {
    throw fail("AUTH_INVALID", 401, "Invalid Basic Auth");
  }
  const idx = decoded.indexOf(":");
  if (idx < 0) throw fail("AUTH_INVALID", 401, "Invalid Basic Auth");
  const username = decoded.slice(0, idx);
  const password = decoded.slice(idx + 1);
  if (!equal(username, cfg.adminUsername)) {
    throw fail("AUTH_INVALID", 401, "Invalid admin username");
  }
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
      }
      if (bytesUsed + size > cfg.dailyByteBudget) {
        throw fail("QUOTA_EXHAUSTED", 429, "Daily byte budget exceeded (approximate, per isolate)");
      }
      bytesUsed += size;
    }
  };
}

// src/repos.js
var REPO_KV_KEY = "allowed_repos";
var REPO_CACHE_TTL_MS = 5e3;
var NAME = /^[A-Za-z0-9._-]+$/;
function parseGithubRepoUrl(input, { allowShort = false } = {}) {
  const s = String(input || "").trim();
  if (!s || /[\s?#\\]/.test(s) || s.includes("%")) {
    throw fail("BAD_REQUEST", 400, "\u8BF7\u8F93\u5165\u6807\u51C6 GitHub \u4ED3\u5E93\u5730\u5740\uFF1Ahttps://github.com/{owner}/{repo}");
  }
  if (allowShort && /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(s)) {
    const [owner2, repo2] = s.toLowerCase().split("/");
    if (owner2 !== "." && owner2 !== ".." && repo2 !== "." && repo2 !== "..") return `${owner2}/${repo2}`;
  }
  let u;
  try {
    u = new URL(s);
  } catch {
    throw fail("BAD_REQUEST", 400, "\u65E0\u6548 URL\uFF0C\u8BF7\u8F93\u5165 https://github.com/{owner}/{repo}");
  }
  if (u.protocol !== "https:" || u.hostname !== "github.com" || u.port || u.username || u.password) {
    throw fail("BAD_REQUEST", 400, "\u4EC5\u63A5\u53D7 https://github.com/{owner}/{repo}");
  }
  const parts = u.pathname.replace(/\/+$/, "").split("/").filter(Boolean);
  if (parts.length !== 2) throw fail("BAD_REQUEST", 400, "\u5730\u5740\u5FC5\u987B\u53EA\u5305\u542B owner/repo \u4E24\u6BB5\uFF0C\u4E0D\u80FD\u6709\u989D\u5916\u8DEF\u5F84");
  const [owner, repo] = parts.map((p) => p.toLowerCase());
  for (const seg of [owner, repo]) {
    if (!NAME.test(seg) || seg === "." || seg === ".." || seg.length > 100) {
      throw fail("BAD_REQUEST", 400, "owner/repo \u542B\u6709\u975E\u6CD5\u5B57\u7B26\u6216\u70B9\u6BB5");
    }
  }
  return `${owner}/${repo}`;
}
function validKey(v) {
  if (typeof v !== "string") return false;
  const parts = v.split("/");
  return parts.length === 2 && parts.every((p) => NAME.test(p) && p === p.toLowerCase() && p !== "." && p !== ".." && p.length <= 100);
}
function createRepoStore(env) {
  const kv = env.REPO_KV;
  let cached = null;
  async function list({ force = false } = {}) {
    if (!kv) throw fail("CONFIG_ERROR", 503, "REPO_KV \u672A\u7ED1\u5B9A\uFF1B\u5DF2\u9ED8\u8BA4\u62D2\u7EDD\u6240\u6709\u4ED3\u5E93");
    if (!force && cached && cached.expiresAt > Date.now()) return cached.repos;
    let raw;
    try {
      raw = await kv.get(REPO_KV_KEY);
    } catch {
      throw fail("CONFIG_ERROR", 503, "KV \u8BFB\u53D6\u5931\u8D25\uFF1B\u5DF2\u9ED8\u8BA4\u62D2\u7EDD\u6240\u6709\u4ED3\u5E93\uFF0C\u672A\u653E\u5BBD\u767D\u540D\u5355");
    }
    let repos = [];
    if (raw !== null && raw !== void 0 && raw !== "") {
      try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed) || !parsed.every(validKey)) throw new Error("invalid whitelist");
        repos = [...new Set(parsed)].sort();
      } catch {
        throw fail("CONFIG_ERROR", 503, "KV \u767D\u540D\u5355\u683C\u5F0F\u65E0\u6548\uFF1B\u5DF2\u9ED8\u8BA4\u62D2\u7EDD\u6240\u6709\u4ED3\u5E93\uFF0C\u8BF7\u68C0\u67E5 " + REPO_KV_KEY);
      }
    }
    cached = { repos, expiresAt: Date.now() + REPO_CACHE_TTL_MS };
    return repos;
  }
  async function write(repos) {
    try {
      await kv.put(REPO_KV_KEY, JSON.stringify(repos));
    } catch {
      cached = null;
      throw fail("CONFIG_ERROR", 503, "KV \u5199\u5165\u5931\u8D25\uFF1B\u767D\u540D\u5355\u672A\u53D8\u66F4\uFF0C\u8BF7\u7A0D\u540E\u91CD\u8BD5");
    }
    cached = { repos: [...repos], expiresAt: Date.now() + REPO_CACHE_TTL_MS };
    return repos;
  }
  return {
    list,
    async has(owner, repo) {
      const key = `${String(owner).toLowerCase()}/${String(repo).toLowerCase()}`;
      return (await list()).includes(key);
    },
    async add(input) {
      const key = parseGithubRepoUrl(input);
      const cur = await list();
      if (cur.includes(key)) return { key, repos: cur, duplicate: true };
      const next = [...cur, key].sort();
      await write(next);
      return { key, repos: next, duplicate: false };
    },
    async remove(input) {
      const key = parseGithubRepoUrl(input, { allowShort: true });
      const cur = await list();
      if (!cur.includes(key)) return { key, repos: cur, removed: false };
      const next = cur.filter((x) => x !== key);
      await write(next);
      return { key, repos: next, removed: true };
    }
  };
}

// src/version.js
var CACHE_TTL_MS = 6e4;
var cache = null;
function versionCompare(a, b) {
  const pa = String(a).replace(/^v/, "").split(".").map((n) => Number(n) || 0);
  const pb = String(b).replace(/^v/, "").split(".").map((n) => Number(n) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}
async function getVersionStatus(env) {
  const repo = String(env.VERSION_REPO || VERSION_REPO).trim() || VERSION_REPO;
  const stale = cache && cache.repo === repo ? cache : null;
  if (cache && cache.repo === repo && cache.expiresAt > Date.now()) {
    return {
      current: APP_VERSION,
      latest: cache.tag,
      url: cache.url,
      updateAvailable: versionCompare(cache.tag, APP_VERSION) > 0
    };
  }
  let latest = stale;
  try {
    const resp = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { accept: "application/vnd.github+json", "user-agent": `CF-OUG/${APP_VERSION}` },
      signal: AbortSignal.timeout(5e3)
    });
    if (resp.ok) {
      const data = await resp.json();
      const tag = String(data?.tag_name || "").replace(/^v/, "");
      if (/^\d+(\.\d+)*$/.test(tag)) {
        latest = { repo, tag, url: String(data?.html_url || ""), expiresAt: Date.now() + CACHE_TTL_MS };
        cache = latest;
      }
    }
  } catch {
  }
  return {
    current: APP_VERSION,
    latest: latest?.tag || null,
    url: latest?.url || "",
    updateAvailable: !!latest && versionCompare(latest.tag, APP_VERSION) > 0
  };
}

// src/agent-prompt.js
var B64U_SAMPLE = "v0.9.7 \u2192 djAuOS43";
function agentPrompt(base, exampleRepo = "owner/repo") {
  const b = (base || "https://<\u4F60\u7684CF-OUG\u57DF\u540D>").replace(/\/+$/, "");
  return `\u8BF7\u628A\u672C\u9879\u76EE\u7684 GitHub \u66F4\u65B0\u4E0E\u4E0B\u8F7D\u63A5\u5165 CF-OUG \u52A0\u901F\u7F51\u5173\u3002

\u3010\u7F51\u5173\u3011
- BASE = ${b}
- \u524D\u63D0\uFF1A\u76EE\u6807\u4ED3\u5E93\u5DF2\u7531\u7BA1\u7406\u5458\u5728\u7F51\u5173\u52A0\u5165\u767D\u540D\u5355\uFF08\u4F60\u65E0\u9700\u5904\u7406\u767D\u540D\u5355\uFF0C\u4E5F\u4E0D\u8981\u5728\u5BA2\u6237\u7AEF\u5185\u7F6E\u4EFB\u4F55\u6C38\u4E45\u5BC6\u94A5/\u7BA1\u7406\u5458\u5BC6\u7801\uFF09\u3002
- \u7F51\u5173\u4E0D\u63D0\u4F9B /v1/update \u6E05\u5355\u63A5\u53E3\uFF1B\u7248\u672C\u53F7 tag \u4E0E\u8D44\u4EA7\u6587\u4EF6\u540D\u4ECD\u7531\u9879\u76EE\u539F\u6709\u66F4\u65B0\u903B\u8F91\u7ED9\u51FA\u3002

\u3010\u628A GitHub \u4E0B\u8F7D\u5730\u5740\u6539\u5199\u6210\u52A0\u901F\u5730\u5740\uFF08\u6838\u5FC3\uFF09\u3011
\u539F\u59CB\u5730\u5740\u793A\u4F8B\uFF1A
  https://github.com/${exampleRepo}/releases/download/v0.9.7/<asset\u6587\u4EF6\u540D>
\u52A0\u901F\u5730\u5740\u683C\u5F0F\uFF1A
  BASE/gh/{owner}/{repo}/releases/download/{b64u(tag)}/{asset}
\u5176\u4E2D b64u(tag) = tag \u7684 UTF-8 base64url \u7F16\u7801\uFF08\u65E0 '=' \u586B\u5145\uFF09\uFF0C\u4F8B\u5982 ${B64U_SAMPLE}\u3002
\u6240\u4EE5\u4E0A\u9762\u7684\u5B9E\u9645\u52A0\u901F\u5730\u5740\u4E3A\uFF1A
  ${b}/gh/${exampleRepo}/releases/download/djAuOS43/<asset\u6587\u4EF6\u540D>
\u6CE8\u610F\uFF1A\u4E0D\u8981\u628A\u539F\u59CB https://github.com/... \u5730\u5740\u7559\u5728\u5BA2\u6237\u7AEF\u5F53\u52A0\u901F\u5730\u5740\uFF0C\u5426\u5219\u4E0D\u4F1A\u8D70\u7F51\u5173\u3002

\u3010\u77ED\u671F\u4EE4\u724C\uFF0815 \u5206\u949F\uFF0C\u7A0B\u5E8F\u81EA\u52A8\u7533\u8BF7/\u7F13\u5B58/\u7EED\u671F\uFF09\u3011
- \u7533\u8BF7\uFF1APOST ${b}/v1/auth/token
  Content-Type: application/json
- \u4E0B\u8F7D Release \u9644\u4EF6\uFF08APK\uFF09\u5FC5\u987B\u7528\u4E0E\u8BE5\u8D44\u4EA7\u7CBE\u786E\u5339\u914D\u7684 asset \u8303\u56F4\u4EE4\u724C\uFF1A
  Body: {"scope":"asset:${exampleRepo}/v0.9.7/<asset\u6587\u4EF6\u540D>"}
  \uFF08scope \u4E2D\u7684 tag \u7528\u539F\u59CB\u7248\u672C\u53F7\uFF0C\u5982 v0.9.7\uFF0C\u4E0D\u8981\u7F16\u7801\uFF1B\u6587\u4EF6\u540D\u5FC5\u987B\u4E0E\u5B9E\u9645\u4E0B\u8F7D\u7684\u4E00\u81F4\uFF09
- Raw / Codeload / \u53EA\u8BFB Git \u4F7F\u7528 repo \u8303\u56F4\u4EE4\u724C\uFF1A
  Body: {"scope":"repo:${exampleRepo}"}
- \u6CE8\u610F\uFF1Arepo \u8303\u56F4\u4EE4\u724C\u4E0D\u80FD\u7528\u4E8E Release \u9644\u4EF6\u4E0B\u8F7D\uFF08\u4F1A\u8FD4\u56DE 403 AUTH_INVALID_SCOPE\uFF09\uFF0C\u8FD9\u662F\u6700\u5C0F\u6743\u9650\u8BBE\u8BA1\uFF1B
  \u8BF7\u6309\u76EE\u6807\u7C7B\u578B\u7533\u8BF7\u5BF9\u5E94\u8303\u56F4\uFF0C\u4E0D\u8981\u5047\u5B9A\u4E00\u4E2A\u4EE4\u724C\u8986\u76D6\u6240\u6709\u4E0B\u8F7D\u3002
- \u8FD4\u56DE\uFF1A{"token":"...","expires_in":900,"scope":"..."}
- \u6240\u6709\u4E0B\u8F7D\u8BF7\u6C42\u5934\u5E26\uFF1AAuthorization: Bearer <token>
- \u4EE4\u724C scope \u4E2D\u7528\u539F\u59CB tag\uFF08\u5982 v0.9.7\uFF09\uFF0CURL \u8DEF\u5F84\u4E2D\u7528\u7F16\u7801\u540E\u7684 b64u(tag)\uFF08\u5982 djAuOS43\uFF09\uFF0C\u4E0D\u8981\u6DF7\u6DC6\u3002
- \u4EE4\u724C\u5230\u671F\u524D\u5237\u65B0\uFF0C401 \u65F6\u5F3A\u5236\u5237\u65B0\u5E76\u91CD\u8BD5\u4E00\u6B21\u3002

\u3010\u5176\u4ED6\u4E0B\u8F7D\u8DEF\u5F84\u3011
- Raw \u6587\u4EF6\uFF1AGET/HEAD ${b}/gh/{owner}/{repo}/raw/{b64u(ref)}/{path}
- Codeload \u538B\u7F29\u5305\uFF1AGET/HEAD ${b}/gh/{owner}/{repo}/archive/refs/{heads|tags}/{b64u(ref)}.{zip|tar.gz}\uFF08\u4E0D\u652F\u6301 Range\uFF09
- \u53EA\u8BFB Git\uFF1Agit clone ${b}/gh/{owner}/{repo}.git\uFF08\u9700 repo \u8303\u56F4\u4EE4\u724C\uFF0C\u901A\u8FC7 http.extraHeader \u4F20 Authorization\uFF1B\u7981\u6B62 push\uFF09
- \u516C\u5F00\u63A5\u53E3\uFF1AGET ${b}/healthz \u2192 "ok"\uFF1BGET ${b}/v1/status \u2192 {"protocol_version":"v1","ok":true,"limits":{...}}

\u3010\u4E0B\u8F7D\u4E0E\u5BB9\u9519\u3011
- Release / Raw \u652F\u6301\u5355\u6BB5 Range\uFF08206/416\uFF09\u3001If-Range\u3001If-None-Match/If-Modified-Since\uFF1B\u900F\u4F20 Range \u652F\u6301\u65AD\u70B9\u7EED\u4F20\uFF0C\u4E0D\u6574\u5305\u7F13\u51B2\u3002
- \u7F51\u5173\u5904\u7406\u4E0A\u6E38\u91CD\u5B9A\u5411\u5E76\u9690\u85CF\u7B7E\u540D\u53C2\u6570\uFF1B\u5BA2\u6237\u7AEF\u4E0D\u8981\u81EA\u5DF1\u8DDF\u968F\u539F\u59CB GitHub 302\u3002
- \u9519\u8BEF\u683C\u5F0F {"error":{"code":"...","message":"..."}}\uFF1A
  401\u2192\u5237\u65B0\u4EE4\u724C\u91CD\u8BD5\uFF1B416\u2192Range \u8D8A\u754C\uFF0C\u6539\u5B8C\u6574\u4E0B\u8F7D\uFF1B429\u2192\u6307\u6570\u9000\u907F\u6700\u591A 3 \u6B21\uFF1B502/503\u2192\u9000\u907F\u91CD\u8BD5\uFF0C\u53EF\u4FDD\u7559\u76F4\u8FDE GitHub \u4F5C\u4E3A\u53EF\u9009\u515C\u5E95\u3002
- \u4E0B\u8F7D\u5B8C\u6210\u540E\u4ECD\u6309\u9879\u76EE\u539F\u6709\u903B\u8F91\u6821\u9A8C SHA-256 / \u7B7E\u540D\uFF0C\u4E0D\u8981\u56E0\u8D70\u7F51\u5173\u800C\u8DF3\u8FC7\u3002

\u3010\u5B9E\u73B0\u8981\u6C42\u4E0E\u9A8C\u6536\u3011
1. \u5B9E\u73B0 b64u() \u4E0E TokenManager\uFF08\u6309\u76EE\u6807\u7C7B\u578B\u7533\u8BF7 asset: \u6216 repo: \u8303\u56F4\u4EE4\u724C\uFF09\uFF0C\u4FEE\u6539\u9879\u76EE\u4E2D\u7684 GitHub \u4E0B\u8F7D URL \u62FC\u63A5\u903B\u8F91\u3002
2. \u62A5\u544A\u4FEE\u6539\u4E86\u54EA\u4E9B\u6587\u4EF6\u3001b64u \u4E0E\u4EE4\u724C\u5B9E\u73B0\u4F4D\u7F6E\u3002
3. \u9A8C\u8BC1\uFF1A\u7533\u8BF7\u4EE4\u724C \u2192 \u5E26 Bearer \u8BF7\u6C42 ${b}/gh/${exampleRepo}/releases/download/djAuOS43/<asset\u6587\u4EF6\u540D> \u2192 \u5E26 Range \u8FD4\u56DE 206 \u2192 \u6821\u9A8C SHA-256\u3002`;
}

// src/admin.js
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
function checkSameOrigin(request) {
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return false;
  const origin = request.headers.get("origin");
  if (origin && origin !== new URL(request.url).origin) return false;
  return true;
}
async function readRepoInput(request) {
  const ct = request.headers.get("content-type") || "";
  if (ct.includes("application/json")) {
    const b = await request.json();
    return String(b?.repo || "");
  }
  const fd = await request.formData();
  return String(fd.get("repo") || "");
}
function formatBytes(n) {
  const v = Number(n) || 0;
  if (v >= 1073741824) return `${(v / 1073741824).toFixed(2)} GiB\uFF08${v} \u5B57\u8282\uFF09`;
  if (v >= 1048576) return `${(v / 1048576).toFixed(2)} MiB\uFF08${v} \u5B57\u8282\uFF09`;
  if (v >= 1024) return `${(v / 1024).toFixed(2)} KiB\uFF08${v} \u5B57\u8282\uFF09`;
  return `${v} \u5B57\u8282`;
}
function page({ repos, error, message, cfg, version, origin }) {
  const v = version || { current: APP_VERSION, updateAvailable: false };
  const dot = v.updateAvailable ? `<a class="dot" href="${esc(v.url)}" target="_blank" rel="noopener" title="\u539F\u4ED3\u5E93\u6709\u65B0\u7248\u672C v${esc(v.latest)}\uFF0C\u70B9\u51FB\u67E5\u770B Release">\u25CF</a>` : "";
  const list = (repos || []).map((r) => `<li class="repo-item"><code>https://github.com/${esc(r)}</code>
    <form method="post" action="/admin/repos/delete" class="inline">
      <input type="hidden" name="repo" value="${esc(r)}"><button type="submit" class="del">\u5220\u9664</button>
    </form></li>`).join("") || '<li class="empty">\u6682\u65E0\u5141\u8BB8\u52A0\u901F\u7684\u4ED3\u5E93 \xB7 \u5728\u4E0A\u65B9\u6DFB\u52A0 <code>https://github.com/owner/repo</code></li>';
  const promptText = agentPrompt(origin, (repos || [])[0] || "owner/repo");
  const notice = error ? `<div class="notice err">\u9519\u8BEF\uFF1A${esc(error)}</div>` : message ? `<div class="notice ok">${esc(message)}</div>` : "";
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>CF-OUG \u7BA1\u7406\u9762\u677F</title><style>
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
<div class="top"><div class="title">CF-OUG \u7BA1\u7406\u9762\u677F<span class="ver">v${esc(v.current)}</span>${dot}</div><div class="meta">${esc(origin || "")}/admin \xB7 \u539F\u751F Basic Auth</div></div>
${notice}
<div class="cols"><div class="col">
<div class="panel"><div class="label">\u64CD\u4F5C</div><h2>\u6DFB\u52A0 GitHub \u4ED3\u5E93</h2>
<form method="post" action="/admin/repos" class="add-row">
  <input name="repo" placeholder="https://github.com/owner/repo" required>
  <button type="submit" class="btn">\u6DFB\u52A0</button>
</form>
<p class="hint">\u6B64\u5904\u53EA\u586B\u4ED3\u5E93\u5730\u5740\uFF0C\u4F8B\u5982 <code>https://github.com/bobvane/hongguo-tv</code>\uFF1B\u4E0D\u8981\u586B\u5177\u4F53\u7248\u672C\u6216 APK \u6587\u4EF6\u540D\u3002\u586B\u4E00\u6B21\u540E\u8BE5\u4ED3\u5E93\u5168\u90E8 Release / Raw / Codeload / \u53EA\u8BFB Git \u5747\u5141\u8BB8\u52A0\u901F\uFF0C\u540E\u7EED\u65B0\u7248\u672C\u65E0\u9700\u518D\u4FEE\u6539\u3002</p></div>
<div class="panel"><div class="prompt-head"><div><div class="label">\u7ED9\u5F00\u53D1\u8005 / Agent</div><h2>AI Agent \u63A5\u5165\u63D0\u793A\u8BCD</h2></div><button type="button" id="copy-btn" class="btn secondary" onclick="copyPrompt()">\u590D\u5236\u63D0\u793A\u8BCD</button></div>
<p class="hint" style="margin:0 0 12px">\u5DF2\u81EA\u52A8\u4EE3\u5165\u5F53\u524D\u57DF\u540D\u4E0E\u767D\u540D\u5355\u4ED3\u5E93\u3002</p>
<pre id="agent-prompt">${esc(promptText)}</pre></div>
<div class="panel plain"><div class="label">\u914D\u7F6E</div><div class="cfg">\u5355 IP \u6BCF\u5206\u949F <b>${cfg.ratePerMin} \u6B21</b> \xB7 \u5355 IP \u6BCF\u5C0F\u65F6 <b>${cfg.ratePerHour} \u6B21</b> \xB7 \u6BCF\u65E5\u5B57\u8282\u9884\u7B97 <b>${esc(formatBytes(cfg.dailyByteBudget))}</b> \xB7 \u767D\u540D\u5355\u4ED3\u5E93 <b>${(repos || []).length} \u4E2A</b></div></div>
</div><div class="col">
<div class="panel"><div class="label">\u767D\u540D\u5355</div><h2>\u5141\u8BB8\u52A0\u901F\u7684\u4ED3\u5E93\uFF08${(repos || []).length}\uFF09</h2><ul class="repo-list">${list}</ul></div>
</div></div></div>
<script>
function copyPrompt(){
  var t=document.getElementById('agent-prompt').textContent;
  navigator.clipboard.writeText(t).then(function(){
    var b=document.getElementById('copy-btn');b.textContent='\u5DF2\u590D\u5236';
    setTimeout(function(){b.textContent='\u590D\u5236\u63D0\u793A\u8BCD';},2000);
  }).catch(function(){alert('\u590D\u5236\u5931\u8D25\uFF0C\u8BF7\u624B\u52A8\u9009\u4E2D\u590D\u5236');});
}
</script></body></html>`;
}
function respond(request, body, status, message, error) {
  const wantsJson = (request.headers.get("accept") || "").includes("application/json") || (request.headers.get("content-type") || "").includes("application/json");
  if (wantsJson) {
    if (error) return json({ error: { code: "ADMIN_ERROR", message: error } }, status);
    return json({ ok: true, message }, 200);
  }
  if (error) return new Response(page({ ...body, error }), {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }
  });
  return new Response(null, {
    status: 303,
    headers: { location: `/admin?msg=${encodeURIComponent(message)}` }
  });
}
function adminError(request, ctx, e) {
  const status = e?.status || 500;
  const message = e?.message || "\u64CD\u4F5C\u5931\u8D25";
  const wantsJson = (request.headers.get("accept") || "").includes("application/json") || (request.headers.get("content-type") || "").includes("application/json");
  if (wantsJson) return json({ error: { code: e?.code || "ADMIN_ERROR", message } }, status);
  return new Response(page({ ...ctx, error: message }), {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }
  });
}
async function handleAdmin(request, env, cfg, store, path, url, nowSec, limiter2) {
  await requireAdmin(request, cfg);
  const version = await getVersionStatus(env);
  const ctx = { cfg, version, origin: new URL(request.url).origin };
  if (path === "/admin/repos" && request.method === "GET") {
    return json({ repos: await store.list() });
  }
  if (path === "/admin/repos" && request.method === "POST") {
    if (!checkSameOrigin(request)) throw fail("PATH_FORBIDDEN", 403, "Cross-origin admin write rejected");
    try {
      const input = await readRepoInput(request);
      const res = await store.add(input);
      return respond(
        request,
        ctx,
        200,
        res.duplicate ? `${res.key} \u5DF2\u5B58\u5728\uFF0C\u672A\u91CD\u590D\u6DFB\u52A0` : `\u5DF2\u6DFB\u52A0 ${res.key}`
      );
    } catch (e) {
      return adminError(request, ctx, e);
    }
  }
  if (path === "/admin/repos/delete" && request.method === "POST") {
    if (!checkSameOrigin(request)) throw fail("PATH_FORBIDDEN", 403, "Cross-origin admin write rejected");
    try {
      const input = await readRepoInput(request);
      const res = await store.remove(input);
      return respond(
        request,
        ctx,
        200,
        res.removed ? `\u5DF2\u5220\u9664 ${res.key}` : `${res.key} \u4E0D\u5728\u5217\u8868\u4E2D`
      );
    } catch (e) {
      return adminError(request, ctx, e);
    }
  }
  if (path === "/admin" && request.method === "GET") {
    let repos;
    try {
      repos = await store.list();
    } catch (e) {
      return new Response(page({ ...ctx, error: e.message }), {
        status: 503,
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }
      });
    }
    return new Response(page({ ...ctx, repos, message: url.searchParams.get("msg") || "" }), {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }
    });
  }
  throw fail("NOT_FOUND", 404, "Admin endpoint not found");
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
async function targetFor(route, owner, repo) {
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
async function proxyDownload(request, env, cfg, store, route, ip, nowSec) {
  if (request.headers.get("upgrade")) throw fail("PATH_FORBIDDEN", 403, "Upgrade forbidden");
  const { owner, repo } = validateOwnerRepo(route.owner, route.repo);
  if (!await store.has(owner, repo)) throw fail("REPO_NOT_ALLOWED", 403, "Repository not in whitelist");
  route._request = request;
  route._requestUrl = request.url;
  const { url, scope } = await targetFor(route, owner, repo);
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
  const streamed = countBytes(up.body, () => {
  });
  return new Response(streamed, { status: up.status, headers });
}
var index_default = {
  async fetch(request, env) {
    try {
      const cfg = getConfig(env);
      const store = createRepoStore(env);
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
        if (!await store.has(segs[0], segs[1]) || segs.length < (kind === "asset" ? 4 : 2)) {
          throw fail("REPO_NOT_ALLOWED", 403, "Scope repo not in whitelist");
        }
        const issued = await issueToken(cfg.tokenSecret, scope, nowSec, 900);
        return json({ token: issued.token, expires_in: 900, scope });
      }
      if (path === "/admin" || path.startsWith("/admin/")) {
        return await handleAdmin(request, env, cfg, store, path, url, nowSec, limiter);
      }
      const route = parseRoute(path);
      if (!route) throw fail("NOT_FOUND", 404, "Not found");
      if (!["GET", "HEAD", "POST"].includes(request.method)) throw fail("BAD_REQUEST", 400, "Method not allowed");
      return await proxyDownload(request, env, cfg, store, route, ip, nowSec);
    } catch (e) {
      return handleError(e);
    }
  }
};
export {
  index_default as default
};
