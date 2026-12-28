// Codeload ZIP / TAR.GZ（不承诺 Range，§7.4）

import { decodeB64uRef, scopeForRepo } from '../lib/path.js';
import { requireRepo } from './whitelist.js';
import { handleDownload } from './download.js';

export async function handleCodeload(env, ctx, { request, owner, repo, refType, b64Ref, format }) {
  await requireRepo(env, ctx, owner, repo);
  if (refType !== 'heads' && refType !== 'tags') {
    const { err } = await import('../lib/http.js');
    throw err('BAD_REQUEST', 'Invalid ref type');
  }
  if (format !== 'zip' && format !== 'tar.gz') {
    const { err } = await import('../lib/http.js');
    throw err('BAD_REQUEST', 'Invalid archive format');
  }
  const decodedRef = decodeB64uRef(b64Ref);
  const scope = scopeForRepo(owner, repo);
  if (ctx.token.scope !== scope && ctx.token.scope !== 'update') {
    const { err } = await import('../lib/http.js');
    throw err('AUTH_INVALID_SCOPE', 'Token scope mismatch');
  }
  const targetUrl = `https://codeload.github.com/${owner}/${repo}/${format}/refs/${refType}/${decodedRef}`;
  return handleDownload(env, ctx, {
    request, owner, repo, scope, targetUrl, cacheKind: `archive/${refType}/${decodedRef}/${format}`,
    fullLengthKnown: true, allowRange: false, allowCache: true,
  });
}
