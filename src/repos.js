// 仓库白名单：Cloudflare KV 唯一权威（单 key，JSON 数组，短缓存 + 写后失效）

import { fail } from './response.js';

export const REPO_KV_KEY = 'allowed_repos';
export const REPO_CACHE_TTL_MS = 5000;

const NAME = /^[A-Za-z0-9._-]+$/;

// 接受 https://github.com/{owner}/{repo}（可选末尾 /），拒绝其他一切形式
export function parseGithubRepoUrl(input, { allowShort = false } = {}) {
  const s = String(input || '').trim();
  if (!s || /[\s?#\\]/.test(s) || s.includes('%')) {
    throw fail('BAD_REQUEST', 400, '请输入标准 GitHub 仓库地址：https://github.com/{owner}/{repo}');
  }
  if (allowShort && /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(s)) {
    const [owner, repo] = s.toLowerCase().split('/');
    if (owner !== '.' && owner !== '..' && repo !== '.' && repo !== '..') return `${owner}/${repo}`;
  }
  let u;
  try { u = new URL(s); } catch { throw fail('BAD_REQUEST', 400, '无效 URL，请输入 https://github.com/{owner}/{repo}'); }
  if (u.protocol !== 'https:' || u.hostname !== 'github.com' || u.port || u.username || u.password) {
    throw fail('BAD_REQUEST', 400, '仅接受 https://github.com/{owner}/{repo}');
  }
  const parts = u.pathname.replace(/\/+$/, '').split('/').filter(Boolean);
  if (parts.length !== 2) throw fail('BAD_REQUEST', 400, '地址必须只包含 owner/repo 两段，不能有额外路径');
  const [owner, repo] = parts.map(p => p.toLowerCase());
  for (const seg of [owner, repo]) {
    if (!NAME.test(seg) || seg === '.' || seg === '..' || seg.length > 100) {
      throw fail('BAD_REQUEST', 400, 'owner/repo 含有非法字符或点段');
    }
  }
  return `${owner}/${repo}`;
}

// 校验 KV 中已有的规范化值
function validKey(v) {
  if (typeof v !== 'string') return false;
  const parts = v.split('/');
  return parts.length === 2 && parts.every(p => NAME.test(p) && p === p.toLowerCase() && p !== '.' && p !== '..' && p.length <= 100);
}

export function createRepoStore(env) {
  const kv = env.REPO_KV;
  let cached = null; // { repos, expiresAt }，仅缓存成功读取的结果

  async function list({ force = false } = {}) {
    if (!kv) throw fail('CONFIG_ERROR', 503, 'REPO_KV 未绑定；已默认拒绝所有仓库');
    if (!force && cached && cached.expiresAt > Date.now()) return cached.repos;
    let raw;
    try {
      raw = await kv.get(REPO_KV_KEY);
    } catch {
      throw fail('CONFIG_ERROR', 503, 'KV 读取失败；已默认拒绝所有仓库，未放宽白名单');
    }
    let repos = [];
    if (raw !== null && raw !== undefined && raw !== '') {
      try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed) || !parsed.every(validKey)) throw new Error('invalid whitelist');
        repos = [...new Set(parsed)].sort();
      } catch {
        throw fail('CONFIG_ERROR', 503, 'KV 白名单格式无效；已默认拒绝所有仓库，请检查 ' + REPO_KV_KEY);
      }
    }
    cached = { repos, expiresAt: Date.now() + REPO_CACHE_TTL_MS };
    return repos;
  }

  async function write(repos) {
    try {
      await kv.put(REPO_KV_KEY, JSON.stringify(repos));
    } catch {
      cached = null; // 不保留可能与 KV 不一致的缓存
      throw fail('CONFIG_ERROR', 503, 'KV 写入失败；白名单未变更，请稍后重试');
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
      const next = cur.filter(x => x !== key);
      await write(next);
      return { key, repos: next, removed: true };
    },
  };
}
