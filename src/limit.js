// 进程内近似限流与字节预算（无数据库，不能保证跨 isolate 全局精确计量）

import { fail } from './response.js';

function utcDay(nowSec) {
  return new Date(nowSec * 1000).toISOString().slice(0, 10);
}

export function createLimiter() {
  const counters = new Map(); // key -> { count, resetAt }
  let bytesDay = utcDay(Math.floor(Date.now() / 1000));
  let bytesUsed = 0;
  let downloads = 0;

  function hit(key, max, windowSec, nowSec) {
    const cur = counters.get(key);
    if (!cur || cur.resetAt <= nowSec) {
      counters.set(key, { count: 1, resetAt: nowSec + windowSec });
      return;
    }
    cur.count++;
    if (cur.count > max) throw fail('RATE_LIMITED', 429, 'Rate limit exceeded');
  }

  function prune(nowSec) {
    if (counters.size > 2000) {
      for (const [k, v] of counters) if (v.resetAt <= nowSec) counters.delete(k);
      if (counters.size > 2000) counters.delete(counters.keys().next().value);
    }
  }

  return {
    check(ip, cfg, nowSec) {
      hit(`m:${ip}`, cfg.ratePerMin, 60, nowSec);
      hit(`h:${ip}`, cfg.ratePerHour, 3600, nowSec);
      prune(nowSec);
    },
    checkAuth(ip, nowSec) {
      hit(`auth:${ip}`, 20, 3600, nowSec);
      prune(nowSec);
    },
    reserveBytes(size, cfg, nowSec) {
      const day = utcDay(nowSec);
      if (day !== bytesDay) { bytesDay = day; bytesUsed = 0; downloads = 0; }
      if (bytesUsed + size > cfg.dailyByteBudget) {
        throw fail('QUOTA_EXHAUSTED', 429, 'Daily byte budget exceeded (approximate, per isolate)');
      }
      bytesUsed += size;
      downloads++;
    },
    stats(nowSec) {
      const day = utcDay(nowSec);
      if (day !== bytesDay) { bytesDay = day; bytesUsed = 0; downloads = 0; }
      return { day, bytesUsed, downloads, trackedIps: counters.size };
    },
  };
}
