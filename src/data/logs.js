// Tier C 延迟聚合（isolate 累加器 + T-B2-RESERVE ≤9/批）

import { tTierC, tCleanup } from './budget.js';
import { hashIp } from '../lib/crypto.js';

export function createLogger(env) {
  const acc = {
    repoStats: new Map(), // key `${day}|${owner}|${repo}`
    logs: [],
    rowsRead: 0,
    rowsWritten: 0,
  };
  return {
    record(ctx) {
      if (ctx?.rowsRead) acc.rowsRead += ctx.rowsRead;
      if (ctx?.rowsWritten) acc.rowsWritten += ctx.rowsWritten;
    },
    stat(day, owner, repo, kind, bytes = 0) {
      const key = `${day}|${owner}|${repo}`;
      const cur = acc.repoStats.get(key) || { day, owner, repo, requests: 0, downloads: 0, bytes_out: 0 };
      cur.requests++;
      if (kind === 'download') cur.downloads++;
      cur.bytes_out += bytes;
      acc.repoStats.set(key, cur);
      if (acc.repoStats.size > 50) acc.repoStats.delete(acc.repoStats.keys().next().value);
    },
    log(ts, kind, status, { owner = null, repo = null, bytes_out = 0, reason = null, ip = null } = {}) {
      acc.logs.push({ ts, kind, owner, repo, status, bytes_out, reason, ip_hash: ip ? null : null, _ip: ip });
      if (acc.logs.length > 20) acc.logs.shift();
    },
    async flush(writeDay, leaseDay, now, zombieCutoff, windowCap, ctx) {
      if (acc.logs.length === 0 && acc.repoStats.size === 0) return;
      const repoStats = [...acc.repoStats.values()].slice(0, 1);
      const logs = acc.logs.slice(0, 2);
      for (const l of logs) {
        if (l._ip) l.ip_hash = await hashIp(env.secrets.IP_HASH_SECRET, l._ip);
        delete l._ip;
      }
      try {
        await tTierC(env, ctx, { writeDay, leaseDay, repoStats: [...acc.repoStats.values()].slice(0, 1), logs: [] });
        await tTierC(env, ctx, { writeDay, leaseDay, repoStats: [], logs: acc.logs.slice(0, 1) });
        acc.repoStats.clear();
        acc.logs = [];
      } catch { /* Tier C 失败不影响已获准下载 */ }
      try {
        await tCleanup(env, ctx, { writeDay, now, zombieCutoff, windowCap });
      } catch { /* 清理失败由下次机会触发 */ }
    },
    counters() { return { rowsRead: acc.rowsRead, rowsWritten: acc.rowsWritten }; },
  };
}
