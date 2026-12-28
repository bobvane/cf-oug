// 测试环境：Miniflare 4 真实 workerd + D1 + Cache API
import { Miniflare } from 'miniflare';
import { readFileSync } from 'node:fs';
import { hashPassword } from '../src/lib/crypto.js';

export const SCHEMA_SQL = readFileSync(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8');
export const TEST_PASSWORD = 'TestPassword-12345678';
export const ADMIN_HASH = await hashPassword(TEST_PASSWORD, 2000); // 测试用低迭代，生产 100000

export async function createHarness(overrides = {}) {
  const mf = new Miniflare({
    modules: true,
    scriptPath: 'dist/worker.js',
    compatibilityDate: '2026-08-06',
    d1Databases: { DB: 'cf-oug-test' },
    cacheAPI: true,
    bindings: {
      TOKEN_SECRET: 'test-token-secret-0123456789abcdef',
      SESSION_SECRET: 'test-session-secret-0123456789abcdef',
      IP_HASH_SECRET: 'test-ip-hash-secret-0123456789abcdef',
      ...overrides.bindings,
    },
    ...overrides.mf,
  });
  const db = await mf.getD1Database('DB');
  const statements = SCHEMA_SQL.split(';').map(s => s.trim()).filter(Boolean);
  for (const sql of statements) await db.prepare(sql).run();
  await db.prepare('INSERT OR REPLACE INTO admin (id,password_hash,password_epoch,updated_at) VALUES (1,?,1,?)')
    .bind(ADMIN_HASH, Math.floor(Date.now() / 1000)).run();
  await db.prepare('INSERT OR REPLACE INTO repos (owner,repo,enabled,created_at) VALUES (?,?,1,?)')
    .bind('bobvane', 'cf-oug', Math.floor(Date.now() / 1000)).run();
  return { mf, db, async dispose() { await mf.dispose(); } };
}

export function ctxStub() {
  return { rowsRead: 0, rowsWritten: 0, waitUntil() {} };
}
