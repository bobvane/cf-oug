// 全部配置来自 Cloudflare Worker Variables / Secrets；仓库白名单单独在 KV（REPO_KV）

export const PROTOCOL_VERSION = 'v1';
export const APP_VERSION = '0.1.5';
export const VERSION_REPO = 'bobvane/cf-oug';

// 严格主机白名单，禁止通配符
export const UPSTREAM_HOSTS = new Set([
  'github.com',
  'codeload.github.com',
  'raw.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'objects.githubusercontent.com',
]);

function positiveInt(raw, fallback) {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

export function getConfig(env) {
  return {
    tokenSecret: env.TOKEN_SECRET || '',
    adminUsername: String(env.ADMIN_USERNAME || 'admin').trim() || 'admin',
    adminPasswordHash: env.ADMIN_PASSWORD_HASH || '',
    ratePerMin: positiveInt(env.RATE_LIMIT_PER_MIN, 60),
    ratePerHour: positiveInt(env.RATE_LIMIT_PER_HOUR, 600),
    dailyByteBudget: positiveInt(env.DOWNLOAD_DAILY_BYTE_BUDGET, 5368709120),
  };
}
