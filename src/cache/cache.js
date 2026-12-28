// Cache API 完整 200 缓存与 Range 切片（§6）

import { ifRangeMatches, isConditional304 } from '../lib/range.js';
import { sanitizeResponseHeaders } from '../lib/http.js';

function getCache(env) {
  return env.CACHE || globalThis.caches?.default || null;
}

export function cacheKey(url, owner, repo, kind) {
  return `https://cf-oug.cache/${owner.toLowerCase()}/${repo.toLowerCase()}/${kind}`;
}

// 读取完整 200 缓存（缓存键不带 Range/令牌/签名 query）
export async function cacheMatchFull(env, key, request, settings) {
  const cache = getCache(env);
  if (!cache) return { hit: false, response: null };
  const req = new Request(key, { method: 'GET' });
  const resp = await cache.match(req);
  if (!resp || resp.status !== 200) return { hit: false, response: null };
  return { hit: true, response: resp };
}

// 根据 If-Range 与条件头决定向 cache.match() 传递什么 Range（§6.4）
export async function cacheServe(env, ctx, { key, request, settings }) {
  const cache = getCache(env);
  if (!cache) return { hit: false, response: null };
  const fullReq = new Request(key, { method: 'GET' });
  const full = await cache.match(fullReq);
  if (!full || full.status !== 200) return { hit: false, response: null };
  const etag = full.headers.get('etag');
  const lastModified = full.headers.get('last-modified');
  const ifRange = request.headers.get('if-range');
  const rangeHeader = request.headers.get('range');

  // If-Range 验证失败：忽略 Range，返回完整 200（再判定 304）
  if (ifRange && !ifRangeMatches(ifRange, etag, lastModified)) {
    if (isConditional304(request, etag, lastModified)) {
      return { hit: true, response: new Response(null, { status: 304, headers: sanitizeResponseHeaders(full.headers) }) };
    }
    return { hit: true, response: new Response(full.body, { status: 200, headers: sanitizeResponseHeaders(full.headers) }) };
  }

  // 无条件头命中 304
  if (!rangeHeader && isConditional304(request, etag, lastModified)) {
    return { hit: true, response: new Response(null, { status: 304, headers: sanitizeResponseHeaders(full.headers) }) };
  }

  // 带 Range 交给 Cache API 原生切片（206/416）
  const matchReq = new Request(key, { method: 'GET', headers: rangeHeader ? { range: rangeHeader } : {} });
  const resp = await cache.match(matchReq);
  if (!resp) return { hit: false, response: null };
  return { hit: true, response: new Response(resp.body, { status: resp.status, headers: sanitizeResponseHeaders(resp.headers) }) };
}

// 仅缓存完整 200 且实际字节 ≤ cache_max_bytes；成功解析 undefined 属正常行为（§6.3）
export async function cachePutFull(env, ctx, { key, response, settings }) {
  const cache = getCache(env);
  if (!cache || response.status !== 200 || response.method === 'HEAD') return false;
  const cl = Number(response.headers.get('content-length') || 0);
  if (!cl || cl > settings.cache_max_bytes) return false;
  if (response.headers.has('set-cookie') || response.headers.has('location')) return false;
  const [clientStream, cacheStream] = response.body.tee();
  ctx.waitUntil((async () => {
    try {
      let actual = 0;
      const reader = cacheStream.getReader();
      const capped = new ReadableStream({
        async pull(controller) {
          const { value, done } = await reader.read();
          if (done) { controller.close(); return; }
          actual += value.length;
          if (actual > settings.cache_max_bytes) {
            await reader.cancel();
            controller.close();
            return;
          }
          controller.enqueue(value);
        },
        async cancel() { try { await reader.cancel(); } catch {} },
      });
      const toCache = new Response(capped, { status: 200, headers: response.headers });
      await cache.put(new Request(key, { method: 'GET' }), toCache);
      // 正常 resolve undefined：API 不报告是否实际存储成功；不视为失败
    } catch {
      // 抛错/413：记诊断，不影响客户端传输
    }
  })());
  return clientStream;
}
