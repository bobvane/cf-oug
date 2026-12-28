// 配置与白名单读取（§5.6 settings/repos 短 TTL 缓存）

import { DEFAULT_SETTINGS, createIsolateCache } from '../config.js';
import { query, queryFirst } from './db.js';

export function createSettingsStore(env) {
  const cache = createIsolateCache();
  return {
    cache,
    async settings(ctx, { fresh = false } = {}) {
      const now = Date.now();
      if (!fresh) {
        const hit = cache.get('settings', now);
        if (hit) return hit;
      }
      const row = await queryFirst(env.DB, 'SELECT * FROM settings WHERE id=1', [], ctx);
      const value = { ...DEFAULT_SETTINGS, ...(row || {}) };
      cache.set('settings', value, value.settings_cache_ttl_ms || 10000, now);
      return value;
    },
    async isRepoAllowed(owner, repo, ctx, { fresh = false } = {}) {
      const now = Date.now();
      const key = `repo:${owner.toLowerCase()}/${repo.toLowerCase()}`;
      if (!fresh) {
        const hit = cache.get(key, now);
        if (hit !== null && hit !== undefined) return hit;
      }
      const row = await queryFirst(env.DB,
        'SELECT enabled FROM repos WHERE owner=? AND repo=?', [owner.toLowerCase(), repo.toLowerCase()], ctx);
      const ok = !!(row && row.enabled === 1);
      cache.set(key, ok, 10000, now);
      return ok;
    },
    async whitelist(ctx) {
      const res = await query(env.DB, 'SELECT owner, repo FROM repos WHERE enabled=1 LIMIT 1000', [], ctx);
      return res.results || [];
    },
    invalidate() {
      cache.delete('settings');
      for (const k of cache.keys()) if (k.startsWith('repo:')) cache.delete(k);
    },
  };
}
