// 统一 GET/HEAD 下载流程（§5.2/§5.3/§6.4/§7.5）

import { W } from '../types.js';
import { err, sanitizeResponseHeaders, noStoreHeaders } from '../lib/http.js';
import { claimId } from '../lib/time.js';
import { clientIp } from '../lib/ip.js';
import { normalizeRange, isConditional304, verify206ContentRange, ifRangeMatches } from '../lib/range.js';
import { tEntry, tAcquire } from '../data/budget.js';
import { headPrecheck, upstreamFetch } from './upstream.js';
import { cacheServe, cachePutFull, cacheKey } from '../cache/cache.js';
import { streamWithLease, ensureFullBodyReserve } from '../lib/stream.js';

export async function handleDownload(env, ctx, {
  request, owner, repo, scope, targetUrl, cacheKind,
  fullLengthKnown = true, allowRange = true, allowCache = true,
}) {
  const settings = await env.settingsStore.settings(ctx);
  const ip = clientIp(request);
  const now = nowSeconds();
  const leaseDay = ctx.leaseDay; // T-ENTRY 固定，贯穿整请求
  const writeDay = ctx.writeDay;
  const token = ctx.token;

  // 用户 HEAD 请求：独立 B1 + 四条配额（W=14），不创建租约、不计 B3
  if (request.method === 'HEAD') {
    await tEntry(env, ctx, {
      leaseDay, writeDay, pathW: W.ENTRY_HEAD, quotaMode: 'head',
      ipDay: `${leaseDay}|${ip}`, ipHour: `${Math.floor(now / 3600)}|${ip}`,
      headKey: `${Math.floor(now / 3600)}|head|${ip}`,
      jti: token.jti, scope, expDay: now + 90000, expHour: now + 7200, expTok: now + 3600,
      now, isDownload: false,
    });
    const head = await headPrecheck(request, targetUrl, env, ctx);
    const range = allowRange ? normalizeRange(request.headers.get('range'), head.fullLength) : { kind: 'full' };
    if (range.kind === 'unsatisfiable') {
      return new Response(null, { status: 416, headers: { 'content-range': `bytes */${head.fullLength}` } });
    }
    const headers = new Headers({ 'content-length': String(range.kind === 'single' ? range.length : head.fullLength) });
    if (range.kind === 'single') {
      headers.set('content-range', `bytes ${range.start}-${range.end}/${head.fullLength}`);
    }
    if (head.etag) headers.set('etag', head.etag);
    if (head.lastModified) headers.set('last-modified', head.lastModified);
    headers.set('accept-ranges', allowRange ? 'bytes' : 'none');
    return new Response(null, { status: range.kind === 'single' ? 206 : 200, headers: sanitizeResponseHeaders(headers) });
  }

  // 1) 缓存优先（先于上游 HEAD）
  const key = cacheKey(targetUrl, owner, repo, cacheKind);
  if (allowCache) {
    const cached = await cacheServe(env, ctx, { key, request, settings });
    if (cached.hit) {
      ctx.stats.cacheHit = true;
      await tEntry(env, ctx, { leaseDay, writeDay, pathW: W.ENTRY_PUBLIC, quotaMode: 'none', now, isDownload: true });
      return cached.response;
    }
  }

  // 2) 内部上游 HEAD 预检（不独立计 B1）
  let head;
  try {
    head = await headPrecheck(request, targetUrl, env, ctx);
  } catch (e) {
    // 上游 HEAD 失败也计入 T-ENTRY（B1 无空档）
    await tEntry(env, ctx, { leaseDay, writeDay, pathW: W.ENTRY_PUBLIC, quotaMode: 'none', now, isDownload: true });
    throw e;
  }
  const fullLength = head.fullLength;

  // 3) 前置 416 / 304（在 T-ACQUIRE 之前，不计下载）
  const range = allowRange ? normalizeRange(request.headers.get('range'), fullLength) : { kind: 'full' };
  if (range.kind === 'unsatisfiable') {
    await tEntry(env, ctx, { leaseDay, writeDay, pathW: W.ENTRY_PUBLIC, quotaMode: 'none', now, isDownload: true });
    return new Response(null, { status: 416, headers: { 'content-range': `bytes */${fullLength}` } });
  }
  if (isConditional304(request, head.etag, head.lastModified)) {
    await tEntry(env, ctx, { leaseDay, writeDay, pathW: W.ENTRY_PUBLIC, quotaMode: 'none', now, isDownload: true });
    const h = new Headers();
    if (head.etag) h.set('etag', head.etag);
    if (head.lastModified) h.set('last-modified', head.lastModified);
    return new Response(null, { status: 304, headers: sanitizeResponseHeaders(h) });
  }

  // 4) T-ENTRY（B1 准入，W=6）
  await tEntry(env, ctx, { leaseDay, writeDay, pathW: W.ENTRY_PUBLIC, quotaMode: 'none', now, isDownload: true });

  // 5) T-ACQUIRE（精确预占）
  const reserveBytes = range.kind === 'single' ? range.length : fullLength;
  const leaseId = claimId();
  await tAcquire(env, ctx, {
    leaseDay, writeDay, leaseId, ip, scope, reserveBytes,
    contentLength: fullLength,
    jti: token.jti,
    ipDay: `${leaseDay}|${ip}`, ipHour: `${Math.floor(now / 3600)}|${ip}`,
    expDay: now + 90000, expHour: now + 7200, expTok: now + 3600, now,
  });
  const lease = {
    lease_id: leaseId, day: leaseDay, reserved_bytes: reserveBytes,
    accounted_bytes: 0, total_accounted_bytes: 0,
    content_length: fullLength, lease_version: 0,
  };

  // 6) 缓存命中（T-ACQUIRE 之后仍可命中；命中则释放租约 T-FINAL(0)）
  if (allowCache) {
    const cached = await cacheServe(env, ctx, { key, request, settings });
    if (cached.hit) {
      const { tFinal } = await import('../data/budget.js');
      await tFinal(env, ctx, { lease, writeDay, finalDelta: 0, reservedRemaining: reserveBytes, now });
      return cached.response;
    }
  }

  // 7) GET 上游流式
  const getHeaders = new Headers(request.headers);
  if (range.kind === 'single') getHeaders.set('range', `bytes=${range.start}-${range.end}`);
  const getReq = new Request(targetUrl, { method: 'GET', headers: getHeaders });
  const { response: up } = await upstreamFetch(getReq, targetUrl, env, ctx);

  if (up.status === 304 || up.status === 416) {
    const { tFinal } = await import('../data/budget.js');
    await tFinal(env, ctx, { lease, writeDay, finalDelta: 0, reservedRemaining: reserveBytes, now });
    return new Response(null, { status: up.status, headers: sanitizeResponseHeaders(up.headers) });
  }
  if (up.status === 206) {
    const cr = up.headers.get('content-range');
    if (!verify206ContentRange(cr, range.start, range.end, fullLength)
        || (head.etag && up.headers.get('etag') && head.etag !== up.headers.get('etag'))
        || (head.lastModified && up.headers.get('last-modified') && head.lastModified !== up.headers.get('last-modified'))) {
      const { tFinal } = await import('../data/budget.js');
      await tFinal(env, ctx, { lease, writeDay, finalDelta: 0, reservedRemaining: reserveBytes, now });
      throw err('UPSTREAM_ERROR', '206 range/validator mismatch');
    }
  } else if (up.status === 200) {
    if (range.kind === 'single' && allowRange) {
      await ensureFullBodyReserve(env, ctx, {
        lease: { ...lease, reserved_bytes: range.length, content_length: range.length },
        settings, leaseDay, writeDay, fullLength, nowSec: nowSeconds,
      });
      lease.reserved_bytes = fullLength;
      lease.content_length = fullLength;
      lease.lease_version += 1;
    }
    if (allowCache && (cacheKind !== 'release-asset' || settings.cache_release_attachments === 1)) {
      const stream = await cachePutFull(env, ctx, { key, response: up, settings });
      if (stream instanceof ReadableStream) return new Response(stream, { status: 200, headers: sanitizeResponseHeaders(up.headers) });
    }
  } else {
    const { tFinal } = await import('../data/budget.js');
    await tFinal(env, ctx, { lease, writeDay, finalDelta: 0, reservedRemaining: lease.reserved_bytes, now });
    throw err('UPSTREAM_ERROR', `Upstream GET status ${up.status}`);
  }

  const { body } = await streamWithLease(env, ctx, {
    upstreamBody: up.body, request, lease, settings, leaseDay, writeDay, nowSec: nowSeconds,
  });
  const headers = sanitizeResponseHeaders(up.headers);
  headers.set('cache-control', 'private, no-store');
  return new Response(body, { status: up.status, headers });
}

function nowSeconds() { return Math.floor(Date.now() / 1000); }
