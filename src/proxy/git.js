// Git Smart HTTP 未知长度独立流程（§7.6）

import { W } from '../types.js';
import { err, sanitizeResponseHeaders } from '../lib/http.js';
import { claimId } from '../lib/time.js';
import { clientIp } from '../lib/ip.js';
import { scopeForRepo } from '../lib/path.js';
import { tEntry, tAcquire } from '../data/budget.js';
import { upstreamFetch } from './upstream.js';
import { streamWithLease } from '../lib/stream.js';
import { requireRepo, verifyReadonlyGit } from './whitelist.js';

export async function handleGit(env, ctx, { request, owner, repo }) {
  await requireRepo(env, ctx, owner, repo);
  verifyReadonlyGit(request);
  const settings = await env.settingsStore.settings(ctx);
  const ip = clientIp(request);
  const now = Math.floor(Date.now() / 1000);
  const leaseDay = ctx.leaseDay;
  const writeDay = ctx.writeDay;
  const scope = scopeForRepo(owner, repo);
  if (ctx.token.scope !== scope && ctx.token.scope !== 'update') throw err('AUTH_INVALID_SCOPE', 'Token scope mismatch');

  let bodyForUpstream = null;
  if (request.method === 'POST') {
    const max = settings.git_post_body_max_bytes;
    const reader = request.body.getReader();
    const parts = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > max) {
        await reader.cancel();
        throw err('BAD_REQUEST', 'Git POST body too large');
      }
      parts.push(value);
    }
    bodyForUpstream = new Uint8Array(total);
    let off = 0;
    for (const p of parts) { bodyForUpstream.set(p, off); off += p.length; }
  }

  await tEntry(env, ctx, { leaseDay, writeDay, pathW: W.ENTRY_PUBLIC, quotaMode: 'none', now, isDownload: true });

  // 初始预占 32 MiB（不超过当日剩余预算）
  const b = await env.DB.prepare('SELECT bytes_out, bytes_reserved, daily_byte_cap FROM budget_state, settings WHERE budget_state.day=? AND settings.id=1').bind(leaseDay).first();
  const remaining = Math.max(0, Number(b?.daily_byte_cap || settings.daily_byte_cap) - Number(b?.bytes_out || 0) - Number(b?.bytes_reserved || 0));
  const reserveBytes = Math.min(settings.unknown_size_reserve, remaining);
  if (reserveBytes < 65536) throw err('QUOTA_EXHAUSTED', 'Insufficient byte budget');

  const leaseId = claimId();
  await tAcquire(env, ctx, {
    leaseDay, writeDay, leaseId, ip, scope, reserveBytes, contentLength: null,
    jti: ctx.token.jti,
    ipDay: `${leaseDay}|${ip}`, ipHour: `${Math.floor(now / 3600)}|${ip}`,
    expDay: now + 90000, expHour: now + 7200, expTok: now + 3600, now,
  });
  const lease = {
    lease_id: leaseId, day: leaseDay, reserved_bytes: reserveBytes,
    accounted_bytes: 0, total_accounted_bytes: 0, content_length: null, lease_version: 0,
  };

  const targetUrl = `https://github.com/${owner}/${repo}.git/${request.method === 'POST' ? 'git-upload-pack' : 'info/refs?service=git-upload-pack'}`;
  const headers = new Headers(request.headers);
  headers.delete('host');
  const getReq = new Request(targetUrl, { method: request.method, headers, body: bodyForUpstream });
  const { response: up } = await upstreamFetch(getReq, targetUrl, env, ctx);
  if (up.status !== 200) {
    const { tFinal } = await import('../data/budget.js');
    await tFinal(env, ctx, { lease, writeDay, finalDelta: 0, reservedRemaining: reserveBytes, now });
    throw err('UPSTREAM_ERROR', `Upstream Git status ${up.status}`);
  }
  const { body } = await streamWithLease(env, ctx, {
    upstreamBody: up.body, request, lease, settings, leaseDay, writeDay, nowSec: () => Math.floor(Date.now() / 1000),
  });
  const h = sanitizeResponseHeaders(up.headers);
  h.set('cache-control', 'no-store');
  return new Response(body, { status: 200, headers: h });
}
