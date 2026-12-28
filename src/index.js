// CF-OUG 入口：WAF/Tier B → T-ENTRY → 路径业务（ARCHITECTURE.md v1.25）

import { W } from './types.js';
import { getEnv, createIsolateCache } from './config.js';
import { json, errorResponse, handleError, err } from './lib/http.js';
import { utcDay, nowSec } from './lib/time.js';
import { clientIp } from './lib/ip.js';
import { validateOwnerRepo, validateSegment } from './lib/path.js';
import { createSettingsStore } from './data/settings.js';
import { createLogger } from './data/logs.js';
import { tEntry } from './data/budget.js';
import { issueClientToken, requireBearer, scopeForAsset, scopeForRepo } from './auth/client.js';
import { healthz, status } from './protocol/status.js';
import { handleUpdate } from './protocol/update.js';
import { handleReleaseDownload } from './proxy/release.js';
import { handleRaw } from './proxy/raw.js';
import { handleCodeload } from './proxy/codeload.js';
import { handleGit } from './proxy/git.js';
import { handleAdmin } from './admin-ui/panel.js';

// Tier B：isolate 内存 LRU（覆盖全部非 /healthz 入站路径，§5.6）
const tierB = createIsolateCache();
function tierBCheck(ip, bucket, limits, now) {
  for (const [windowSec, max] of limits) {
    const key = `tb:${bucket}:${windowSec}:${ip}:${Math.floor(now / windowSec)}`;
    const c = Number(tierB.get(key, now * 1000) || 0) + 1;
    tierB.set(key, c, windowSec * 1000, now * 1000);
    if (c > max) throw err('RATE_LIMITED', 'Tier B rate limit exceeded');
  }
}

function classify(path, method) {
  if (path === '/admin/login') return { bucket: 'login', limits: [[60, 5], [3600, 20]] };
  if (path.startsWith('/admin/')) return { bucket: 'admin', limits: [[60, 10], [3600, 60]] };
  if (path === '/v1/status' || path === '/v1/update') return { bucket: 'public', limits: [[60, 60]] };
  if (path === '/v1/auth/token') return { bucket: 'auth', limits: [[60, 20], [3600, 100]] };
  return { bucket: 'default', limits: [[60, 60], [3600, 600], [86400, 1000]] };
}

export default {
  async fetch(request, rawEnv, executionCtx) {
    const ctx = {
      waitUntil: p => executionCtx?.waitUntil?.(p),
      rowsRead: 0, rowsWritten: 0, stats: {},
    };
    try {
      const e = getEnv(rawEnv);
      if (!e.DB) throw err('PROTECTION_UNAVAILABLE', 'D1 binding DB missing');
      const url = new URL(request.url);
      const path = url.pathname;
      const now = nowSec();
      const ip = clientIp(request);

      // 0) /healthz：0 D1、豁免 T-ENTRY
      if (path === '/healthz' && request.method === 'GET') return healthz();

      // 1) Tier B 前置内存限流（0 D1）
      const cls = classify(path, request.method);
      tierBCheck(ip, cls.bucket, cls.limits, now);

      // 2) 固定请求日归属：?lease_day 在 T-ENTRY 确定，贯穿整请求
      const leaseDay = utcDay(now);
      const writeDay = utcDay(now);
      ctx.leaseDay = leaseDay;
      ctx.writeDay = writeDay;
      ctx.now = now;
      ctx.ip = ip;
      const env = {
        ...rawEnv,
        secrets: e,
        settingsStore: createSettingsStore(e),
        logger: null,
        ctx,
      };
      env.logger = createLogger(env);
      ctx.settingsStore = env.settingsStore;
      ctx.logger = env.logger;

      // 3) 管理入口：T-ENTRY(W=6) + 认证后业务
      if (path.startsWith('/admin/')) {
        await tEntry(env, ctx, { leaseDay, writeDay, pathW: W.ENTRY_PUBLIC, quotaMode: 'none', now });
        const res = await handleAdmin(env, ctx, request, path);
        env.logger.flush(writeDay, leaseDay, now, now - 60, 262144, ctx);
        return res;
      }

      // 4) 公开状态：T-ENTRY(W=6)
      if (path === '/v1/status' && request.method === 'GET') {
        await tEntry(env, ctx, { leaseDay, writeDay, pathW: W.ENTRY_PUBLIC, quotaMode: 'none', now });
        return status(env, ctx);
      }

      // 5) 动态授权申请：T-ENTRY(W=10) + 配额限流
      if (path === '/v1/auth/token' && request.method === 'POST') {
        const s = await env.settingsStore.settings(ctx);
        const ipDay = `${leaseDay}|${ip}`, ipHour = `${Math.floor(now / 3600)}|${ip}`;
        await tEntry(env, ctx, {
          leaseDay, writeDay, pathW: W.ENTRY_AUTH, quotaMode: 'auth',
          ipDay, ipHour, now,
          authIpHourCap: s.auth_ip_hour_cap, authIpDayCap: s.auth_ip_day_cap,
        });
        let body;
        try { body = await request.json(); } catch { throw err('BAD_REQUEST', 'Invalid JSON'); }
        const issued = await issueClientToken(env, body?.scope, now);
        return json({ token: issued.token, expires_in: issued.payload.exp - now, scope: issued.payload.scope },
          200, { 'cache-control': 'no-store' });
      }

      // 6) 更新检查：T-ENTRY(W=6) + Bearer update 令牌
      if (path === '/v1/update' && request.method === 'GET') {
        await tEntry(env, ctx, { leaseDay, writeDay, pathW: W.ENTRY_PUBLIC, quotaMode: 'none', now });
        ctx.token = await requireBearer(env, request, 'update', now);
        return handleUpdate(env, ctx, request);
      }

      // 7) 代理路由
      let route = null;
      let m;
      if ((m = /^\/v1\/download\/([^/]+)\/([^/]+)\/releases\/download\/([^/]+)\/([^/]+)$/.exec(path))) {
        route = { kind: 'release', owner: m[1], repo: m[2], b64Tag: m[3], assetRaw: m[4] };
      } else if ((m = /^\/gh\/([^/]+)\/([^/]+)\.git\/(info\/refs|git-upload-pack)$/.exec(path))) {
        route = { kind: 'git', owner: m[1], repo: m[2] };
      } else if ((m = /^\/gh\/([^/]+)\/([^/]+)\/archive\/refs\/(heads|tags)\/([^/]+)\.(zip|tar\.gz)$/.exec(path))) {
        route = { kind: 'codeload', owner: m[1], repo: m[2], refType: m[3], b64Ref: m[4], format: m[5] };
      } else if ((m = /^\/gh\/([^/]+)\/([^/]+)\/raw\/([^/]+)\/(.+)$/.exec(path))) {
        route = { kind: 'raw', owner: m[1], repo: m[2], b64Ref: m[3], pathSegments: m[4].split('/') };
      }
      if (!route) throw err('NOT_FOUND', 'Not found');

      const { owner, repo } = validateOwnerRepo(route.owner, route.repo);
      const expectedScope = route.kind === 'release'
        ? null // 在 release.js 中 decode tag/asset 后精确比较
        : scopeForRepo(owner, repo);
      ctx.token = await requireBearer(env, request, expectedScope, now);

      let res;
      switch (route.kind) {
        case 'release':
          res = await handleReleaseDownload(env, ctx, {
            request, owner, repo, b64Tag: route.b64Tag, assetRaw: route.assetRaw,
          });
          break;
        case 'git':
          res = await handleGit(env, ctx, { request, owner, repo });
          break;
        case 'codeload':
          res = await handleCodeload(env, ctx, {
            request, owner, repo, refType: route.refType, b64Ref: route.b64Ref, format: route.format,
          });
          break;
        case 'raw':
          res = await handleRaw(env, ctx, {
            request, owner, repo, b64Ref: route.b64Ref, pathSegments: route.pathSegments,
          });
          break;
      }
      if (ctx.waitUntil) ctx.waitUntil(env.logger.flush(writeDay, leaseDay, nowSec(), nowSec() - 60, 262144, ctx));
      return res;
    } catch (e) {
      return handleError(e);
    }
  },
};
