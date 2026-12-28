// Release 附件 / APK 下载（主场景，§7.4）

import { decodeB64uRef, validateSegment, scopeForAsset } from '../lib/path.js';
import { requireRepo } from './whitelist.js';
import { handleDownload } from './download.js';

export async function handleReleaseDownload(env, ctx, { request, owner, repo, b64Tag, assetRaw }) {
  await requireRepo(env, ctx, owner, repo);
  const decodedTag = decodeB64uRef(b64Tag);
  const asset = validateSegment(assetRaw);
  const scope = scopeForAsset(owner, repo, decodedTag, decodeURIComponent(asset));
  if (ctx.token.scope !== scope) {
    const { err } = await import('../lib/http.js');
    throw err('AUTH_INVALID_SCOPE', 'Token scope mismatch');
  }
  const targetUrl = `https://github.com/${owner}/${repo}/releases/download/${decodedTag}/${asset}`;
  return handleDownload(env, ctx, {
    request, owner, repo, scope, targetUrl, cacheKind: 'release-asset',
    fullLengthKnown: true, allowRange: true, allowCache: true,
  });
}
