// 管理面板版本检查：读取原仓库 Releases（每次登录检查，1 分钟短缓存）

import { APP_VERSION, VERSION_REPO } from './config.js';

const CACHE_TTL_MS = 60000;
let cache = null; // { repo, tag, url, expiresAt }

export function versionCompare(a, b) {
  const pa = String(a).replace(/^v/, '').split('.').map(n => Number(n) || 0);
  const pb = String(b).replace(/^v/, '').split('.').map(n => Number(n) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

export async function getVersionStatus(env) {
  const repo = String(env.VERSION_REPO || VERSION_REPO).trim() || VERSION_REPO;
  const stale = cache && cache.repo === repo ? cache : null;
  if (cache && cache.repo === repo && cache.expiresAt > Date.now()) {
    return {
      current: APP_VERSION,
      latest: cache.tag,
      url: cache.url,
      updateAvailable: versionCompare(cache.tag, APP_VERSION) > 0,
    };
  }
  let latest = stale;
  try {
    const resp = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': `CF-OUG/${APP_VERSION}` },
      signal: AbortSignal.timeout(5000),
    });
    if (resp.ok) {
      const data = await resp.json();
      const tag = String(data?.tag_name || '').replace(/^v/, '');
      if (/^\d+(\.\d+)*$/.test(tag)) {
        latest = { repo, tag, url: String(data?.html_url || ''), expiresAt: Date.now() + CACHE_TTL_MS };
        cache = latest;
      }
    }
  } catch { /* GitHub 不可用或限流时使用上次缓存，不影响管理页 */ }
  return {
    current: APP_VERSION,
    latest: latest?.tag || null,
    url: latest?.url || '',
    updateAvailable: !!latest && versionCompare(latest.tag, APP_VERSION) > 0,
  };
}
