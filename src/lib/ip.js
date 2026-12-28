// 可信 IP（§4.2：仅 CF-Connecting-IP）

export function clientIp(request) {
  const ip = request.headers.get('cf-connecting-ip');
  if (ip && /^[0-9a-fA-F:.]+$/.test(ip)) return ip.trim();
  return 'unknown';
}
