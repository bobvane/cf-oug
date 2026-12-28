// 时间工具（UTC 日窗口，§5.4）

export function nowSec() { return Math.floor(Date.now() / 1000); }
export function nowMs() { return Date.now(); }
export function utcDay(tsSec = nowSec()) {
  return new Date(tsSec * 1000).toISOString().slice(0, 10);
}
export function dayStartMs(tsMs = Date.now()) {
  const d = new Date(tsMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}
export function claimId() {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
}
