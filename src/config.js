// 配置与隔离缓存（§1 config.ts, §5.6 settings 缓存）

import { PROTOCOL_VERSION, API_VERSION } from './types.js';

export const DEFAULT_SETTINGS = Object.freeze({
  id: 1,
  protocol_version: PROTOCOL_VERSION,
  api_version: API_VERSION,
  downloads_paused: 0,
  circuit_open: 0,
  circuit_reason: null,
  worker_daily_request_cap: 20000,
  daily_download_cap: 5000,
  daily_byte_cap: 5368709120,
  d1_daily_write_budget: 50000,
  d1_daily_read_budget: 4000000,
  heartbeat_window_byte_cap: 262144,
  unknown_size_reserve: 33554432,
  unknown_size_hard_cap: 536870912,
  git_post_body_max_bytes: 1048576,
  warn_ratio: 0.7,
  per_ip_hour_cap: 120,
  per_ip_day_cap: 600,
  head_ip_hour_cap: 60,
  per_token_day_cap: 40,
  max_concurrent_downloads: 3,
  auth_ip_hour_cap: 20,
  auth_ip_day_cap: 100,
  whitelist_cache_ttl_ms: 10000,
  settings_cache_ttl_ms: 10000,
  heartbeat_interval_ms: 15000,
  lease_heartbeat_ttl_ms: 60000,
  cache_release_attachments: 0,
  cache_max_bytes: 33554432,
  updated_at: 0,
  last_claim_id: null,
});

export function getEnv(env) {
  return {
    DB: env?.DB,
    TOKEN_SECRET: env?.TOKEN_SECRET || '',
    SESSION_SECRET: env?.SESSION_SECRET || '',
    IP_HASH_SECRET: env?.IP_HASH_SECRET || '',
    GITHUB_TOKEN: env?.GITHUB_TOKEN || '',
    CACHE: env?.CACHE || null,
  };
}

// isolate 内短 TTL 缓存（仅用于读取展示/预筛，不作准入唯一依据）
export function createIsolateCache() {
  const store = new Map();
  return {
    get(key, now = Date.now()) {
      const item = store.get(key);
      if (!item || item.exp <= now) {
        store.delete(key);
        return null;
      }
      return item.value;
    },
    set(key, value, ttlMs, now = Date.now()) {
      store.set(key, { value, exp: now + ttlMs });
      if (store.size > 256) {
        for (const [k, v] of store) if (v.exp <= now) store.delete(k);
        if (store.size > 256) store.delete(store.keys().next().value);
      }
    },
    delete(key) { store.delete(key); },
    keys() { return [...store.keys()]; },
    clear() { store.clear(); },
  };
}
