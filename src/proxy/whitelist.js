// 统一仓库授权入口（§7.2）

import { err } from '../lib/http.js';

export async function requireRepo(env, ctx, owner, repo) {
  const ok = await env.settingsStore.isRepoAllowed(owner, repo, ctx);
  if (!ok) throw err('REPO_NOT_ALLOWED', 'Repository not in whitelist');
  return { owner, repo };
}

export function verifyReadonlyGit(request) {
  const url = new URL(request.url);
  const service = url.searchParams.get('service');
  if (service && service !== 'git-upload-pack') throw err('REPO_WRITE_FORBIDDEN', 'Only git-upload-pack allowed');
  if (/receive-pack/i.test(url.pathname) || /receive-pack/i.test(service || '')) {
    throw err('REPO_WRITE_FORBIDDEN', 'Git push forbidden');
  }
  if (request.headers.get('upgrade')) throw err('REPO_WRITE_FORBIDDEN', 'Upgrade forbidden');
}
