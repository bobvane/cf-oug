// WebCrypto：HMAC 令牌、PBKDF2、Session、CSRF、IP 哈希（§4.2, §8.2）

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64u(bytes) {
  const bin = typeof bytes === 'string' ? enc.encode(bytes) : bytes;
  let s = '';
  for (const b of bin) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function unb64u(str) {
  if (!/^[A-Za-z0-9_-]*$/.test(str)) throw new Error('invalid base64url');
  let s = str.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function constantTimeEqual(a, b) {
  const x = enc.encode(String(a));
  const y = enc.encode(String(b));
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function hmacKey(secret, usages = ['sign', 'verify']) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, usages);
}

export async function hmacHex(secret, data) {
  const key = await hmacKey(secret, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return Array.from(new Uint8Array(sig), b => b.toString(16).padStart(2, '0')).join('');
}

// 客户端短期范围令牌（§4.2）
export async function issueToken(secret, scope, ttlSec = 900, nowSec = Math.floor(Date.now() / 1000)) {
  const raw = new Uint8Array(16);
  crypto.getRandomValues(raw);
  const payload = {
    v: 1, iat: nowSec, exp: nowSec + ttlSec, scope,
    jti: b64u(raw),
  };
  const body = b64u(JSON.stringify(payload));
  const sig = b64u(unb64u(await hmacHex(secret, body)));
  return { token: `${body}.${sig}`, payload };
}

export async function verifyToken(secret, token, nowSec = Math.floor(Date.now() / 1000)) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  const expected = b64u(unb64u(await hmacHex(secret, body)));
  if (!constantTimeEqual(sig, expected)) return null;
  try {
    const payload = JSON.parse(dec.decode(unb64u(body)));
    if (payload.v !== 1 || !payload.scope || !payload.jti) return null;
    if (typeof payload.exp !== 'number' || payload.exp <= nowSec) return null;
    return payload;
  } catch {
    return null;
  }
}

// PBKDF2-SHA256 密码哈希（§8.2）
export const PBKDF2_ITERATIONS = 100000;

export async function hashPassword(password, iterations = PBKDF2_ITERATIONS) {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, key, 256,
  );
  return `pbkdf2$${iterations}$${b64u(salt)}$${b64u(new Uint8Array(bits))}`;
}

export async function verifyPassword(password, stored) {
  if (!stored || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 1000 || iterations > 1000000) return false;
  let salt, expected;
  try { salt = unb64u(parts[2]); expected = unb64u(parts[3]); } catch { return false; }
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, key, 256,
  ));
  return constantTimeEqual(b64u(bits), b64u(expected));
}

// 管理员 Session（§8.2：__Host- Cookie 完整契约）
export const SESSION_COOKIE = '__Host-cf_oug_session';
export const CSRF_COOKIE = '__Host-cf_oug_csrf';

export async function signSession(secret, epoch, exp, csrf) {
  const body = b64u(JSON.stringify({ epoch, exp, csrf, v: 1 }));
  const sig = b64u(unb64u(await hmacHex(secret, `session:${body}`)));
  return `${body}.${sig}`;
}

export async function verifySession(secret, cookie, nowSec = Math.floor(Date.now() / 1000)) {
  if (!cookie || !cookie.includes('.')) return null;
  const [body, sig] = cookie.split('.');
  const expected = b64u(unb64u(await hmacHex(secret, `session:${body}`)));
  if (!constantTimeEqual(sig, expected)) return null;
  try {
    const payload = JSON.parse(dec.decode(unb64u(body)));
    if (payload.v !== 1 || typeof payload.exp !== 'number' || payload.exp <= nowSec) return null;
    if (typeof payload.epoch !== 'number' || typeof payload.csrf !== 'string') return null;
    return payload;
  } catch { return null; }
}

export function cookieAttrs(maxAge = 0) {
  // __Host- 必需属性：Path=/、Secure、HttpOnly、SameSite=Strict，且绝不设置 Domain
  const parts = [SESSION_COOKIE];
  return {
    session: `${SESSION_COOKIE}=`,
    base: `Path=/; Secure; HttpOnly; SameSite=Strict${maxAge ? `; Max-Age=${maxAge}` : ''}`,
    csrfBase: `Path=/; Secure; SameSite=Strict${maxAge ? `; Max-Age=${maxAge}` : ''}`,
  };
}

export function getCookie(request, name) {
  const header = request.headers.get('cookie') || '';
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return null;
}

export function parseCookies(request) {
  const out = {};
  for (const part of (request.headers.get('cookie') || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

export async function hashIp(secret, ip) {
  return (await hmacHex(secret || 'ip-hash-fallback', ip)).slice(0, 32);
}

export function checkOrigin(request) {
  const origin = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin' && site !== 'none') return false;
  if (origin) {
    const url = new URL(request.url);
    if (origin !== url.origin) return false;
  }
  return true;
}

export async function checkCsrf(request, expectedToken) {
  if (!checkOrigin(request)) return false;
  const cookies = parseCookies(request);
  const cookieVal = cookies[CSRF_COOKIE];
  const headerVal = request.headers.get('x-csrf-token') || cookies['csrf_form'];
  if (!expectedToken || !cookieVal || !headerVal) return false;
  return constantTimeEqual(cookieVal, expectedToken) && constantTimeEqual(headerVal, expectedToken);
}

export async function issueCsrfToken() {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return b64u(b);
}
