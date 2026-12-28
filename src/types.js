// CF-OUG 常量与协议错误码（ARCHITECTURE.md v1.25）

export const PROTOCOL_VERSION = 'v1';
export const API_VERSION = '2026-12-28';

// §5.5 写行成本（含 d1_write_ledger 自身与索引）
export const W = Object.freeze({
  ENTRY_PUBLIC: 6,       // 公开读 / GET 下载入口 / 所有 /admin/* 入口
  ENTRY_HEAD: 14,        // 用户 HEAD（4 条配额 UPSERT）
  ENTRY_AUTH: 10,        // 授权申请（2 条配额 UPSERT）
  ACQUIRE: 14,
  HEARTBEAT: 6,
  UPGRADE: 6,
  FINAL: 7,              // 终态事务，使用当日完整预算
  ZOMBIE: 6,             // 终态事务
  ADMIN_LOGIN: 4,        // 唯一未认证管理事务例外
  ADMIN_PASSWORD: 4,
  ADMIN_SETTINGS: 4,
  ADMIN_MAINTENANCE: 4,
  ADMIN_REPO: 5,
  ADMIN_RELEASE: 5,
  TIER_C: 9,             // ≤1 repo_daily_stats + ≤2 access_logs
  CLEANUP_BASE: 3,       // + 4 × 删除行数 ≤ 403
});

export const SETTLE_W_MAX = 7; // T-FINAL 最坏写行
export const FREE_PLAN_D1_WRITE_HARD_CAP = 60000;
export const FREE_PLAN_WORKER_REQUEST_HARD_CAP = 80000;
export const MAX_CLEANUP_DELETE_ROWS = 100;

export const UPSTREAM_HOSTS = new Set([
  'github.com',
  'codeload.github.com',
  'raw.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'objects.githubusercontent.com',
]);

export const ERROR = Object.freeze({
  AUTH_REQUIRED: 401,
  AUTH_INVALID: 401,
  AUTH_EXPIRED: 401,
  AUTH_INVALID_SCOPE: 403,
  AUTH_RATE_LIMITED: 429,
  REPO_NOT_ALLOWED: 403,
  REPO_WRITE_FORBIDDEN: 403,
  RATE_LIMITED: 429,
  QUOTA_EXHAUSTED: 429,
  DOWNLOADS_PAUSED: 503,
  UPSTREAM_ERROR: 502,
  PROTECTION_UNAVAILABLE: 503,
  RANGE_NOT_SATISFIABLE: 416,
  BAD_REQUEST: 400,
  NOT_FOUND: 404,
  CSRF_INVALID: 403,
});

export const ERROR_MESSAGES = Object.freeze({
  AUTH_REQUIRED: 'Authentication required',
  AUTH_INVALID: 'Invalid token or credentials',
  AUTH_EXPIRED: 'Token expired',
  AUTH_INVALID_SCOPE: 'Token scope not valid for this resource',
  AUTH_RATE_LIMITED: 'Too many authentication attempts',
  REPO_NOT_ALLOWED: 'Repository not in whitelist',
  REPO_WRITE_FORBIDDEN: 'Git write operations are forbidden',
  RATE_LIMITED: 'Rate limit exceeded',
  QUOTA_EXHAUSTED: 'Quota exhausted',
  DOWNLOADS_PAUSED: 'Downloads are paused',
  UPSTREAM_ERROR: 'Upstream error',
  PROTECTION_UNAVAILABLE: 'Protection temporarily unavailable',
  RANGE_NOT_SATISFIABLE: 'Range not satisfiable',
  BAD_REQUEST: 'Bad request',
  NOT_FOUND: 'Not found',
  CSRF_INVALID: 'CSRF validation failed',
});

export function isD1Overloaded(err) {
  const msg = String(err?.message || err || '');
  return msg.includes('7429') || /overloaded|busy|database is locked/i.test(msg);
}
