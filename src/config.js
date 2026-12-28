// 全部配置来自 Cloudflare Worker Variables / Secrets，不使用数据库

export const PROTOCOL_VERSION = 'v1';

// 严格主机白名单，禁止通配符
export const UPSTREAM_HOSTS = new Set([
  'github.com',
  'codeload.github.com',
  'raw.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'objects.githubusercontent.com',
]);

const SAFE_NAME = /^[A-Za-z0-9._-]+$/;

function positiveInt(raw, fallback) {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

export function parseRepos(raw) {
  const out = new Set();
  for (const item of String(raw || '').split(/[\s,;]+/)) {
    const s = item.trim().toLowerCase();
    if (!s) continue;
    const [owner, repo, extra] = s.split('/');
    if (extra || !SAFE_NAME.test(owner || '') || !SAFE_NAME.test(repo || '')) continue;
    if (owner === '.' || owner === '..' || repo === '.' || repo === '..') continue;
    out.add(`${owner}/${repo}`);
  }
  return [...out].sort();
}

export function getConfig(env) {
  return {
    allowedRepos: parseRepos(env.ALLOWED_REPOS),
    tokenSecret: env.TOKEN_SECRET || '',
    adminPasswordHash: env.ADMIN_PASSWORD_HASH || '',
    ratePerMin: positiveInt(env.RATE_LIMIT_PER_MIN, 60),
    ratePerHour: positiveInt(env.RATE_LIMIT_PER_HOUR, 600),
    dailyByteBudget: positiveInt(env.DOWNLOAD_DAILY_BYTE_BUDGET, 5368709120),
  };
}

export function isRepoAllowed(cfg, owner, repo) {
  return cfg.allowedRepos.includes(`${owner.toLowerCase()}/${repo.toLowerCase()}`);
}
