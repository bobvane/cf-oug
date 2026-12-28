// Raw 文件（§7.4）

import { decodeB64uRef, validateSegment, scopeForRepo } from '../lib/path.js';
import { requireRepo } from './whitelist.js';
import { handleDownload } from './download.js';

export async function handleRaw(env, ctx, { request, owner, repo, b64Ref, pathSegments }) {
  await requireRepo(env, ctx, owner, repo);
  const decodedRef = decodeB64uRef(b64Ref);
  const path = pathSegments.map(s => validateSegment(s)).join('/');
  const scope = scopeForRepo(owner, repo);
  if (ctx.token.scope !== scope && ctx.token.scope !== 'update') {
    const { err } = await import('../lib/http.js');
    throw err('AUTH_INVALID_SCOPE', 'Token scope mismatch');
  }
  const targetUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${decodedRef}/${path}`;
  return handleDownload(env, ctx, {
    request, owner, repo, scope, targetUrl, cacheKind: `raw/${decodedRef}/${path}`,
    fullLengthKnown: true, allowRange: true, allowCache: true,
  });
}
