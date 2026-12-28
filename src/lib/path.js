// 路径安全与上游 URL 重建（§7.1, §7.4）

import { unb64u } from './crypto.js';
import { err } from './http.js';

const RESIDUAL_PERCENT = /%[0-9A-Fa-f]{2}/;
const CONTROL = /[\x00-\x1f\x7f]/;

// 单段一次解码 + 拒绝残留转义/点段/控制字符/反斜杠/分隔符 + 重编码
export function validateSegment(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 1024) {
    throw err('BAD_REQUEST', 'Invalid path segment');
  }
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw err('BAD_REQUEST', 'Invalid percent encoding');
  }
  if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')
      || CONTROL.test(decoded) || decoded.includes('\u202e')) {
    throw err('PATH_FORBIDDEN', 'Unsafe path segment');
  }
  // 字面 % 规则：解码后仍匹配 %XX 一律拒绝（见 §7.1）
  if (RESIDUAL_PERCENT.test(decoded)) {
    throw err('BAD_REQUEST', 'Literal percent in asset name not supported');
  }
  return encodeURIComponent(decoded);
}

export function validateOwnerRepo(owner, repo) {
  const ok = /^[A-Za-z0-9._-]+$/.test(owner || '') && /^[A-Za-z0-9._-]+$/.test(repo || '');
  if (!ok || owner.length > 100 || repo.length > 100 || owner === '.' || owner === '..'
      || repo === '.' || repo === '..') {
    throw err('BAD_REQUEST', 'Invalid owner or repo');
  }
  return { owner: owner.toLowerCase(), repo: repo.toLowerCase() };
}

// base64url tag/ref 解码后，每个内部段再次执行完整同标准校验（§7.1 第 3 条）
export function decodeB64uRef(str) {
  if (!str || !/^[A-Za-z0-9_-]+$/.test(str)) throw err('BAD_REQUEST', 'Invalid base64url ref');
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(unb64u(str)); }
  catch { throw err('BAD_REQUEST', 'Invalid base64url ref encoding'); }
  if (text.length === 0 || text.startsWith('/') || text.endsWith('/') || text.includes('//')) {
    throw err('BAD_REQUEST', 'Invalid ref path');
  }
  const segments = text.split('/');
  return segments.map(s => validateSegment(s)).join('/');
}

export function encodeB64uRef(decodedRef) {
  const bytes = new TextEncoder().encode(decodedRef);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function buildDownloadUrl(owner, repo, tag, asset) {
  return `/v1/download/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/download/${encodeB64uRef(tag)}/${encodeURIComponent(asset)}`;
}

export function scopeForAsset(owner, repo, tag, asset) {
  return `asset:${owner}/${repo}/${tag}/${asset}`;
}

export function scopeForRepo(owner, repo) {
  return `repo:${owner}/${repo}`;
}
