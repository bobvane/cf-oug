// 健康检查与服务状态（§3.1）

import { json, protocolHeaders } from '../lib/http.js';
import { PROTOCOL_VERSION, API_VERSION } from '../types.js';

export function healthz() {
  return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' } });
}

export async function status(env, ctx) {
  const s = await env.settingsStore.settings(ctx);
  return json({
    protocol_version: PROTOCOL_VERSION,
    api_version: API_VERSION,
    downloads_paused: s.downloads_paused === 1,
    circuit_open: s.circuit_open === 1,
    server_time: Math.floor(Date.now() / 1000),
  }, 200, protocolHeaders());
}
