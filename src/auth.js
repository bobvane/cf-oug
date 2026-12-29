// 短期 HMAC 令牌 + 管理员 Basic Auth（PBKDF2 哈希校验，无 Session / 无数据库）

import { fail } from './response.js';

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

function equal(a, b) {
  const x = enc.encode(String(a)), y = enc.encode(String(b));
  if (x.length !== y.length) return false;
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}

// HTTP Basic Auth 使用标准 Base64（+/=），不是 base64url
function unb64(str) {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(str) || str.length % 4 !== 0) throw new Error('invalid base64');
  const bin = atob(str);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return dec.decode(bytes);
}

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return b64u(new Uint8Array(sig));
}

export async function issueToken(secret, scope, nowSec, ttl = 900) {
  const raw = new Uint8Array(16);
  crypto.getRandomValues(raw);
  const payload = { v: 1, scope, iat: nowSec, exp: nowSec + ttl, jti: b64u(raw) };
  const body = b64u(JSON.stringify(payload));
  return { token: `${body}.${await hmac(secret, body)}`, payload };
}

export async function verifyToken(secret, token, nowSec) {
  if (!secret || !token || typeof token !== 'string') return null;
  const [body, sig] = token.split('.');
  if (!body || !sig || token.split('.').length !== 2) return null;
  if (!equal(sig, await hmac(secret, body))) return null;
  try {
    const p = JSON.parse(dec.decode(unb64u(body)));
    if (p.v !== 1 || !p.scope || !p.jti || typeof p.exp !== 'number' || p.exp <= nowSec) return null;
    return p;
  } catch { return null; }
}

export function scopeMatches(tokenScope, expected) {
  if (tokenScope === expected) return true;
  if (tokenScope.startsWith('repo:') && expected.startsWith('asset:')) {
    return tokenScope === expected.slice(0, expected.lastIndexOf('/'));
  }
  return false;
}

// 管理员密码哈希：pbkdf2$<iterations>$<salt_b64u>$<hash_b64u>
export async function verifyPasswordHash(password, stored) {
  if (!stored || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iter = Number(parts[1]);
  if (!Number.isInteger(iter) || iter < 1000 || iter > 1000000) return false;
  let salt, expected;
  try { salt = unb64u(parts[2]); expected = unb64u(parts[3]); } catch { return false; }
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: iter, hash: 'SHA-256' }, key, 256,
  ));
  return equal(b64u(bits), b64u(expected));
}

export async function requireAdmin(request, cfg) {
  if (!cfg.adminPasswordHash) throw fail('CONFIG_ERROR', 503, 'ADMIN_PASSWORD_HASH is not configured');
  const h = request.headers.get('authorization') || '';
  const m = /^Basic\s+(\S+)$/i.exec(h);
  if (!m) throw fail('AUTH_REQUIRED', 401, 'Admin Basic Auth required', { 'www-authenticate': 'Basic realm="CF-OUG"' });
  let decoded;
  try { decoded = unb64(m[1]); } catch { throw fail('AUTH_INVALID', 401, 'Invalid Basic Auth'); }
  const idx = decoded.indexOf(':');
  if (idx < 0) throw fail('AUTH_INVALID', 401, 'Invalid Basic Auth');
  const username = decoded.slice(0, idx);
  const password = decoded.slice(idx + 1);
  if (!equal(username, cfg.adminUsername)) {
    throw fail('AUTH_INVALID', 401, 'Invalid admin username');
  }
  if (!(await verifyPasswordHash(password, cfg.adminPasswordHash))) {
    throw fail('AUTH_INVALID', 401, 'Invalid admin password');
  }
}
