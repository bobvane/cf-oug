// 统一更新检查接口（D1 release_manifest 唯一权威，§3.3）

import { json, protocolHeaders } from '../lib/http.js';
import { queryFirst } from '../data/db.js';
import { buildDownloadUrl } from '../lib/path.js';
import { err } from '../lib/http.js';
import { PROTOCOL_VERSION } from '../types.js';

export async function handleUpdate(env, ctx, request) {
  const url = new URL(request.url);
  const owner = url.searchParams.get('owner') || '';
  const repo = url.searchParams.get('repo') || '';
  const channel = url.searchParams.get('channel') || 'stable';
  if (!owner || !repo) throw err('BAD_REQUEST', 'owner and repo required');
  const allowed = await env.settingsStore.isRepoAllowed(owner, repo, ctx);
  if (!allowed) throw err('REPO_NOT_ALLOWED', 'Repository not in whitelist');
  const row = await queryFirst(env.DB,
    `SELECT * FROM release_manifest WHERE owner=? AND repo=? AND channel=? AND enabled=1 LIMIT 1`,
    [owner.toLowerCase(), repo.toLowerCase(), channel], ctx);
  if (!row) throw err('NOT_FOUND', 'No release manifest');
  if (!/^[a-f0-9]{64}$/.test(row.sha256)) throw err('UPSTREAM_ERROR', 'Invalid sha256 in manifest');
  return json({
    protocol_version: PROTOCOL_VERSION,
    version: row.version,
    versionCode: row.version_code,
    downloadUrl: buildDownloadUrl(row.owner, row.repo, row.tag, row.asset_name),
    sha256: row.sha256,
    mandatory: row.mandatory === 1,
    releaseNotes: row.release_notes || '',
  }, 200, protocolHeaders());
}
