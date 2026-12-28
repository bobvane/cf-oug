// 逐 chunk 双闸门 + 心跳驱动流（§5.1, §5.2）

import { tHeartbeat, tFinal, tUpgrade } from '../data/budget.js';
import { queryFirst } from '../data/db.js';

export async function streamWithLease(env, ctx, {
  upstreamBody, request, lease, settings, leaseDay, writeDay, nowSec,
  expectedRange, onComplete,
}) {
  const windowCap = settings.heartbeat_window_byte_cap;
  const state = {
    lease_id: lease.lease_id,
    day: lease.day,
    reserved_bytes: lease.reserved_bytes,
    accounted_bytes: lease.accounted_bytes,
    total_accounted_bytes: lease.total_accounted_bytes,
    content_length: lease.content_length,
    lease_version: lease.lease_version,
  };
  let bytesSinceHeartbeat = 0;
  let totalEmitted = 0;
  let active = true;
  let settled = false;
  let reader = null;
  let pending = null;

  async function settle() {
    if (settled) return;
    settled = true;
    active = false;
    // 心跳已结算的增量不再重复计入；T-FINAL 只结算心跳之后的尾量
    try {
      if (bytesSinceHeartbeat > 0) await doHeartbeat(bytesSinceHeartbeat);
    } catch { /* fail-closed：交给 T-FINAL / T-ZOMBIE */ }
    try {
      await tFinal(env, ctx, {
        lease: state, writeDay, finalDelta: bytesSinceHeartbeat,
        reservedRemaining: state.reserved_bytes, now: nowSec(),
      });
    } catch {
      // 熔断期间 T-FINAL 不执行，T-ZOMBIE 在 60s 后兜底（§5.7）
    }
    if (onComplete) onComplete({ totalEmitted, settled: true });
  }

  async function doHeartbeat(delta) {
    if (delta === 0 && state.content_length !== null) {
      // 无需心跳（已知长度且无增量），仅刷新租约时间由调用方决定
      return true;
    }
    const pre = await queryFirst(env.DB,
      'SELECT bytes_out, bytes_reserved FROM budget_state WHERE day=?', [leaseDay], ctx);
    const ledger = await queryFirst(env.DB,
      'SELECT rows_estimated FROM d1_write_ledger WHERE day=?', [writeDay], ctx);
    const preBytesOut = Number(pre?.bytes_out || 0);
    const preRowsEstimated = Number(ledger?.rows_estimated || 0);
    let topup = 0;
    if (state.content_length === null && state.reserved_bytes - delta < 4 * windowCap) {
      const cap = Math.min(
        settings.unknown_size_reserve,
        settings.daily_byte_cap - preBytesOut - Number(pre?.bytes_reserved || 0),
        settings.unknown_size_hard_cap - state.total_accounted_bytes - state.reserved_bytes,
      );
      if (cap >= 4 * windowCap) topup = cap;
    }
    const base = {
      accounted_bytes: state.accounted_bytes,
      reserved_bytes: state.reserved_bytes,
      total_accounted_bytes: state.total_accounted_bytes,
      lease_version: state.lease_version,
      preBytesOut,
      preRowsEstimated,
    };
    await tHeartbeat(env, ctx, {
      lease: state, writeDay, delta, topup, base,
      now: nowSec(), zombieCutoff: nowSec() - settings.lease_heartbeat_ttl_ms / 1000,
    });
    state.accounted_bytes = base.accounted_bytes + delta;
    state.reserved_bytes = base.reserved_bytes - delta + topup;
    state.total_accounted_bytes = base.total_accounted_bytes + delta;
    state.lease_version = base.lease_version + 1;
    bytesSinceHeartbeat = 0;
    return true;
  }

  const body = new ReadableStream({
    async pull(controller) {
      if (!active) { controller.close(); return; }
      if (request.signal?.aborted) { await settle(); controller.close(); return; }
      try {
        // 若窗口将满，先提交心跳
        if (bytesSinceHeartbeat >= windowCap) {
          await doHeartbeat(bytesSinceHeartbeat);
        }
        if (!pending) {
          if (!reader) reader = upstreamBody.getReader();
          const { value, done } = await reader.read();
          if (done) {
            await settle();
            controller.close();
            return;
          }
          pending = value instanceof Uint8Array ? value : new Uint8Array(value);
        }
        // 双闸门：窗口增量与租约剩余预占同时约束；超长 chunk 拆分为多次 pull，保留余量
        const roomWindow = windowCap - bytesSinceHeartbeat;
        const roomReserve = state.reserved_bytes - bytesSinceHeartbeat;
        const maxLen = Math.min(roomWindow, roomReserve);
        if (maxLen <= 0) {
          await doHeartbeat(bytesSinceHeartbeat);
          controller.error(new Error('Lease reserve exhausted'));
          return;
        }
        let chunk = pending;
        if (chunk.length > maxLen) {
          pending = chunk.subarray(maxLen);
          chunk = chunk.subarray(0, maxLen);
        } else {
          pending = null;
        }
        bytesSinceHeartbeat += chunk.length;
        totalEmitted += chunk.length;
        controller.enqueue(chunk);
        if (bytesSinceHeartbeat >= windowCap) await doHeartbeat(bytesSinceHeartbeat);
      } catch (e) {
        active = false;
        try { await reader?.cancel(); } catch {}
        try { await settle(); } catch {}
        controller.error(e);
      }
    },
    async cancel() {
      active = false;
      try { await reader?.cancel(); } catch {}
      try { await settle(); } catch {}
    },
  });

  return { body, settle };
}

// 上游忽略 Range 返回 200 时，在 0 响应体字节前执行 T-UPGRADE
export async function ensureFullBodyReserve(env, ctx, { lease, settings, leaseDay, writeDay, fullLength, nowSec }) {
  const grow = fullLength - lease.reserved_bytes;
  if (grow <= 0) return lease;
  await tUpgrade(env, ctx, {
    lease, writeDay, grow, fullLength, reserveRange: lease.reserved_bytes,
    now: nowSec(), zombieCutoff: nowSec() - settings.lease_heartbeat_ttl_ms / 1000,
  });
  return { ...lease, reserved_bytes: fullLength, content_length: fullLength, lease_version: lease.lease_version + 1 };
}
