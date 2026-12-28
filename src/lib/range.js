// Range 归一化与条件请求（§6.4, §7.5）

export function normalizeRange(rangeHeader, fullLength) {
  if (!rangeHeader || typeof fullLength !== 'number' || fullLength <= 0) return { kind: 'full' };
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
  if (!m) return { kind: 'full' }; // 多段/非法形式 → 忽略 Range 返回完整 200
  const [, a, b] = m;
  if (a === '' && b === '') return { kind: 'full' };
  let start, end;
  if (a === '') {
    const suffix = Number(b);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'full' };
    start = Math.max(0, fullLength - suffix);
    end = fullLength - 1;
  } else {
    start = Number(a);
    end = b === '' ? fullLength - 1 : Math.min(Number(b), fullLength - 1);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return { kind: 'full' };
  }
  if (start > end || start >= fullLength) return { kind: 'unsatisfiable', fullLength };
  return { kind: 'single', start, end, length: end - start + 1, fullLength };
}

// RFC 9110 §13.1.5：强 ETag 比较；HTTP-date 必须与 Last-Modified 精确相等
export function ifRangeMatches(ifRange, etag, lastModified) {
  if (!ifRange) return true;
  const v = String(ifRange).trim();
  if (v.startsWith('W/')) return false;
  if (v.startsWith('"')) return !!etag && v === String(etag).trim();
  // HTTP-date：精确匹配当前表示的 Last-Modified（不套用 If-Unmodified-Since 的「不晚于」）
  return !!lastModified && v === String(lastModified).trim();
}

export function isWeakEtag(etag) {
  return !!etag && String(etag).trim().startsWith('W/');
}

export function ifNoneMatchMatches(ifNoneMatch, etag) {
  if (!ifNoneMatch || !etag) return false;
  if (ifNoneMatch.trim() === '*') return true;
  const target = String(etag).trim();
  if (isWeakEtag(target)) return false;
  return ifNoneMatch.split(',').some(t => {
    const s = t.trim();
    return s === target || (s.startsWith('W/') && s.slice(2).trim() === target);
  });
}

export function ifModifiedSinceMatches(ifModifiedSince, lastModified) {
  if (!ifModifiedSince || !lastModified) return false;
  const a = Date.parse(ifModifiedSince);
  const b = Date.parse(lastModified);
  return Number.isFinite(a) && Number.isFinite(b) && b <= a;
}

export function isConditional304(request, etag, lastModified) {
  const inm = request.headers.get('if-none-match');
  const ims = request.headers.get('if-modified-since');
  return ifNoneMatchMatches(inm, etag) || ifModifiedSinceMatches(ims, lastModified);
}

// 校验 GET 206 的 Content-Range 与预期区间和完整长度一致（§7.5）
export function verify206ContentRange(header, expectedStart, expectedEnd, fullLength) {
  if (!header) return false;
  const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(String(header).trim());
  if (!m) return false;
  const start = Number(m[1]), end = Number(m[2]);
  const total = m[3] === '*' ? fullLength : Number(m[3]);
  return start === expectedStart && end === expectedEnd && total === fullLength;
}
