// 客户端动态令牌签发与范围校验（§4.2）

import { issueToken, verifyToken } from '../lib/crypto.js';
import { scopeForAsset, scopeForRepo } from '../lib/path.js';
import { err } from '../lib/http.js';

export async function issueClientToken(env, scope, nowSec) {
  const s = String(scope || '').trim();
  let ttl = 900;
  if (s === 'update') ttl = 300;
  else if (s.startsWith('repo:') || s.startsWith('asset:')) ttl = 900;
  else throw err('AUTH_INVALID_SCOPE', 'Invalid scope');
  if (s === 'update') return issueToken(env.secrets.TOKEN_SECRET, s, ttl, nowSec);
  if (s === 'repo:' || s === 'asset:') throw err('AUTH_INVALID_SCOPE', 'Invalid scope');
  const rest = s.split(':').slice(1).join(':');
  const segs = rest.split('/').filter(Boolean);
  const owner = segs[0], repo = segs[1];
  if (!owner || !repo || segs.length < (s.startsWith('asset:') ? 4 : 2)) {
    throw err('AUTH_INVALID_SCOPE', 'Invalid scope');
  }
  const ok = await env.settingsStore.isRepoAllowed(owner, repo, env.ctx);
  if (!ok) throw err('REPO_NOT_ALLOWED', 'Repository not allowed');
  return issueToken(env.secrets.TOKEN_SECRET, s, ttl, nowSec);
}

export function tokenScopeMatches(payload, expectedScope) {
  if (!payload) return false;
  if (payload.scope === expectedScope) return true;
  if (payload.scope === 'update' && expectedScope === 'update') return true;
  return false;
}

export async function requireBearer(env, request, expectedScope, nowSec) {
  const h = request.headers.get('authorization') || '';
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  if (!m) throw err('AUTH_REQUIRED', 'Bearer token required');
  const payload = await verifyToken(env.secrets.TOKEN_SECRET, m[1], nowSec);
  if (!payload) throw err('AUTH_INVALID', 'Invalid or expired token');
  if (expectedScope && payload.scope !== expectedScope
      && !(payload.scope === 'update' && expectedScope.startsWith('repo:'))) {
    throw err('AUTH_INVALID_SCOPE', 'Token scope mismatch');
  }
  return payload;
}

export { scopeForAsset, scopeForRepo };
