// 单元测试：路径安全、Range/If-Range、加密、Schema 与架构一致性
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateSegment, decodeB64uRef, encodeB64uRef, validateOwnerRepo, buildDownloadUrl } from '../src/lib/path.js';
import { normalizeRange, ifRangeMatches, isConditional304, verify206ContentRange } from '../src/lib/range.js';
import { issueToken, verifyToken, hashPassword, verifyPassword, signSession, verifySession, cookieAttrs } from '../src/lib/crypto.js';
import { W, SETTLE_W_MAX, FREE_PLAN_D1_WRITE_HARD_CAP } from '../src/types.js';

const arch = readFileSync(new URL('../docs/ARCHITECTURE.md', import.meta.url), 'utf8');
const schema = readFileSync(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8');

test('§2.1 Schema 与 migrations 完全一致', () => {
  assert.equal(schema, readFileSync(new URL('../src/data/schema.sql', import.meta.url), 'utf8'));
  for (const table of ['admin','repos','settings','budget_state','d1_write_ledger','tx_guard','ip_quota','token_quota','download_leases','release_manifest','repo_daily_stats','access_logs']) {
    assert.ok(schema.includes(`CREATE TABLE IF NOT EXISTS ${table}`), table);
  }
  assert.ok(schema.includes('d1_daily_read_budget'));
  assert.ok(schema.includes('CREATE INDEX IF NOT EXISTS idx_leases_state'));
});

test('§7.1 路径安全：拒绝点段、编码绕过、残留百分号、控制字符', () => {
  assert.equal(validateSegment('hello%20world'), 'hello%20world');
  for (const bad of ['..', '.', '%2e%2e', '%252e%252e', 'a%2Fb', 'a%5Cb', 'a%00b', '%2520', 'a\\b']) {
    assert.throws(() => validateSegment(bad), bad);
  }
  assert.deepEqual(validateOwnerRepo('BobVane', 'CF-OUG'), { owner: 'bobvane', repo: 'cf-oug' });
  assert.throws(() => validateOwnerRepo('..', 'repo'));
});

test('§7.1 base64url 解码后的 ref/tag 执行完整同标准校验', () => {
  const ok = encodeB64uRef('v1.2/foo bar');
  assert.equal(decodeB64uRef(ok), 'v1.2/foo%20bar');
  for (const bad of ['../secret', 'a/../b', 'a\\b', 'a/%2e%2e/b', 'a/%252e%252e/b', 'a/%00b']) {
    assert.throws(() => decodeB64uRef(encodeB64uRef(bad)), bad);
  }
  assert.throws(() => decodeB64uRef('not*base64'));
  assert.equal(buildDownloadUrl('o', 'r', 'v1/2', 'app.apk'), `/v1/download/o/r/releases/download/${encodeB64uRef('v1/2')}/app.apk`);
});

test('§7.5 Range 归一化全形式', () => {
  assert.deepEqual(normalizeRange('bytes=0-99', 1000), { kind: 'single', start: 0, end: 99, length: 100, fullLength: 1000 });
  assert.deepEqual(normalizeRange('bytes=900-', 1000), { kind: 'single', start: 900, end: 999, length: 100, fullLength: 1000 });
  assert.deepEqual(normalizeRange('bytes=-100', 1000), { kind: 'single', start: 900, end: 999, length: 100, fullLength: 1000 });
  assert.equal(normalizeRange('bytes=0-9,20-29', 1000).kind, 'full');
  assert.equal(normalizeRange('bytes=1000-', 1000).kind, 'unsatisfiable');
  assert.equal(verify206ContentRange('bytes 0-99/1000', 0, 99, 1000), true);
  assert.equal(verify206ContentRange('bytes 0-98/1000', 0, 99, 1000), false);
});

test('§6.4 RFC 9110 §13.1.5 If-Range 强验证器与精确 HTTP-date 匹配', () => {
  assert.equal(ifRangeMatches('"abc"', '"abc"', 'Mon, 01 Jan 2026 00:00:00 GMT'), true);
  assert.equal(ifRangeMatches('W/"abc"', '"abc"', null), false);
  assert.equal(ifRangeMatches('"abc"', '"def"', null), false);
  const lm = 'Mon, 01 Jan 2026 00:00:00 GMT';
  assert.equal(ifRangeMatches(lm, null, lm), true);
  assert.equal(ifRangeMatches('Sun, 31 Dec 2025 00:00:00 GMT', null, lm), false); // 不套用 If-Unmodified-Since「不晚于」
  assert.equal(isConditional304({ headers: { get: k => k === 'if-none-match' ? '"abc"' : null } }, '"abc"', lm), true);
  assert.equal(isConditional304({ headers: { get: k => k === 'if-none-match' ? 'W/"abc"' : null } }, '"abc"', lm), true); // If-None-Match 用弱比较
});

test('§4.2/§8.2 令牌、PBKDF2、Session、__Host- Cookie', async () => {
  const { token, payload } = await issueToken('secret', 'update', 900, 1000);
  assert.equal((await verifyToken('secret', token, 1001))?.jti, payload.jti);
  assert.equal(await verifyToken('secret', token, 2000), null);
  assert.equal(await verifyToken('wrong', token, 1001), null);
  const h = await hashPassword('CorrectHorse-Battery9', 1000);
  assert.equal(await verifyPassword('CorrectHorse-Battery9', h), true);
  assert.equal(await verifyPassword('wrong', h), false);
  const s = await signSession('sess', 3, 5000, 'csrf');
  assert.equal((await verifySession('sess', s, 4000))?.epoch, 3);
  assert.equal(await verifySession('sess', s, 6000), null);
  const c = cookieAttrs();
  assert.ok(c.base.includes('Path=/; Secure; HttpOnly; SameSite=Strict'));
  assert.ok(!c.base.includes('Domain'));
});

test('§5.5 常量与冻结架构一致', () => {
  assert.equal(SETTLE_W_MAX, 7);
  assert.equal(W.ENTRY_PUBLIC, 6);
  assert.equal(W.ACQUIRE, 14);
  assert.equal(W.HEARTBEAT, 6);
  assert.equal(W.FINAL, 7);
  assert.equal(W.ZOMBIE, 6);
  assert.equal(FREE_PLAN_D1_WRITE_HARD_CAP, 60000);
  assert.ok(arch.includes('v1.25'));
  assert.ok(arch.includes('精确相等'));
});
