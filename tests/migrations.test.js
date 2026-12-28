// 迁移一致性门禁：Dashboard 五步 SQL 与原始 0001_init.sql 完全等效

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Miniflare } from 'miniflare';

const ROOT = new URL('..', import.meta.url);
const DASHBOARD_FILES = [
  'migrations/dashboard/01_core_tables.sql',
  'migrations/dashboard/02_quota_tables.sql',
  'migrations/dashboard/03_download_leases.sql',
  'migrations/dashboard/04_release_logs.sql',
  'migrations/dashboard/05_initial_settings.sql',
];
const EXPECTED_TABLES = [
  'access_logs', 'admin', 'budget_state', 'd1_write_ledger', 'download_leases',
  'ip_quota', 'release_manifest', 'repo_daily_stats', 'repos', 'settings',
  'token_quota', 'tx_guard',
];
const EXPECTED_INDEXES = ['idx_access_logs_ts', 'idx_leases_heartbeat', 'idx_leases_state'];

function read(rel) { return readFileSync(new URL(rel, ROOT), 'utf8'); }

function statements(sql) {
  return sql
    .split('\n')
    .filter(line => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map(s => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

async function applySql(sql, dbName) {
  const mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok"); } }',
    compatibilityDate: '2026-08-06',
    d1Databases: { DB: dbName },
  });
  try {
    const db = await mf.getD1Database('DB');
    for (const s of statements(sql)) await db.prepare(s).run();
    const schema = await db.prepare(
      `SELECT type, name, tbl_name, sql FROM sqlite_master
       WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'
       ORDER BY type, name`,
    ).all();
    const settings = await db.prepare('SELECT * FROM settings').all();
    return { schema: schema.results, settings: settings.results };
  } finally { await mf.dispose(); }
}

test('§2.1 五步 Dashboard SQL 与原始 0001_init.sql 语句逐条完全一致', () => {
  const original = statements(read('migrations/0001_init.sql'));
  const split = DASHBOARD_FILES.flatMap(f => statements(read(f)));
  assert.equal(split.length, original.length, '语句总数必须一致');
  assert.deepEqual(split, original, '五步 SQL 按顺序拼接后必须与原始迁移逐条一致');
  assert.equal(original.length, 16, '12 表 + 3 显式索引 + 1 初始化 INSERT');
});

test('§2.1 五步执行后的真实 D1 结构与原始数据完全一致', async () => {
  const originalSql = read('migrations/0001_init.sql');
  const splitSql = DASHBOARD_FILES.map(f => read(f)).join('\n');
  const fromOriginal = await applySql(originalSql, 'cf-oug-original');
  const fromDashboard = await applySql(splitSql, 'cf-oug-dashboard');
  assert.deepEqual(fromDashboard.schema, fromOriginal.schema);
  assert.deepEqual(fromDashboard.settings, fromOriginal.settings);

  const tables = fromDashboard.schema.filter(r => r.type === 'table').map(r => r.name).sort();
  const indexes = fromDashboard.schema.filter(r => r.type === 'index').map(r => r.name).sort();
  assert.deepEqual(tables, EXPECTED_TABLES);
  assert.deepEqual(indexes, EXPECTED_INDEXES);
  assert.equal(fromDashboard.settings.length, 1);
  assert.equal(fromDashboard.settings[0].id, 1);
  assert.equal(fromDashboard.settings[0].protocol_version, 'v1');
  assert.equal(fromDashboard.settings[0].api_version, '2026-12-28');
  assert.equal(fromDashboard.settings[0].worker_daily_request_cap, 20000);
  assert.equal(fromDashboard.settings[0].d1_daily_write_budget, 50000);
  assert.equal(fromDashboard.settings[0].daily_byte_cap, 5368709120);
});

test('§2.1 说明书内嵌 SQL 与五个文件逐字一致，GitHub 链接与入口链接齐全', () => {
  const guide = read('docs/D1-DASHBOARD-SETUP.md');
  for (const f of DASHBOARD_FILES) {
    const sql = read(f).trim();
    assert.ok(guide.includes(`\`\`\`sql\n${sql}\n\`\`\``), `说明书内嵌 SQL 与 ${f} 不一致`);
    const raw = `https://raw.githubusercontent.com/bobvane/cf-oug/main/${f}`;
    const blob = `https://github.com/bobvane/cf-oug/blob/main/${f}`;
    assert.ok(guide.includes(raw), `缺少 Raw 链接 ${raw}`);
    assert.ok(guide.includes(blob), `缺少 GitHub 文件链接 ${blob}`);
  }
  for (const name of EXPECTED_TABLES) assert.ok(guide.includes(`\`${name}\``), `说明书缺少表名 ${name}`);
  for (const name of EXPECTED_INDEXES) assert.ok(guide.includes(`\`${name}\``), `说明书缺少索引名 ${name}`);
  assert.ok(guide.includes('12 张业务表'));
  assert.ok(guide.includes('3 个显式索引'));
  assert.ok(guide.includes('_cf_KV'));
  assert.ok(read('README.md').includes('docs/D1-DASHBOARD-SETUP.md'));
  assert.ok(read('docs/DEPLOYMENT.md').includes('docs/D1-DASHBOARD-SETUP.md'));
});
