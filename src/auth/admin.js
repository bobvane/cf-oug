// 管理员认证、Session、CSRF、改密（§8.2）

import { W } from '../types.js';
import { queryFirst } from '../data/db.js';
import { tAdminWrite } from '../data/budget.js';
import {
  hashPassword, verifyPassword, signSession, verifySession,
  SESSION_COOKIE, CSRF_COOKIE, parseCookies, checkCsrf, checkOrigin, issueCsrfToken,
} from '../lib/crypto.js';
import { err } from '../lib/http.js';

export async function getAdminRow(env, ctx) {
  return queryFirst(env.DB, 'SELECT id,password_hash,password_epoch,login_failed_count,login_locked_until,updated_at FROM admin WHERE id=1', [], ctx);
}

export async function authenticateAdmin(env, request, ctx, writeDay, nowSec) {
  const cookies = parseCookies(request);
  const session = await verifySession(env.secrets.SESSION_SECRET, cookies[SESSION_COOKIE], nowSec);
  if (!session) throw err('AUTH_REQUIRED', 'Admin session required');
  const row = await getAdminRow(env, ctx);
  if (!row || session.epoch !== row.password_epoch) throw err('AUTH_REQUIRED', 'Session expired');
  if (!(await checkCsrf(request, session.csrf))) throw err('CSRF_INVALID', 'CSRF validation failed');
  return { session, row };
}

// 登录：password_hash + password_epoch CAS（§5.2 管理员独立事务）
export async function adminLogin(env, request, ctx, writeDay, nowSec) {
  const cookies = parseCookies(request);
  const formCsrf = cookies['csrf_form'];
  const bodyCsrf = request.headers.get('x-csrf-token') || cookies['csrf_form'];
  const csrf = formCsrf || bodyCsrf;
  if (!csrf || !checkOrigin(request)) throw err('CSRF_INVALID', 'CSRF validation failed');
  if (formCsrf && bodyCsrf && formCsrf !== bodyCsrf) throw err('CSRF_INVALID', 'CSRF validation failed');

  let body;
  try { body = await request.json(); } catch { throw err('BAD_REQUEST', 'Invalid JSON'); }
  const password = String(body?.password || '');
  const row = await getAdminRow(env, ctx);
  if (!row) throw err('AUTH_INVALID', 'Admin not initialized');
  if (row.login_locked_until > nowSec) throw err('AUTH_RATE_LIMITED', 'Account locked');

  const ok = await verifyPassword(password, row.password_hash);
  const failedCount = ok ? 0 : row.login_failed_count + 1;
  const lockedUntil = failedCount >= 5 ? nowSec + 600 : 0;
  const newCsrf = await issueCsrfToken();
  const sessionExp = nowSec + 86400;

  await tAdminWrite(env, ctx, {
    writeDay,
    w: W.ADMIN_LOGIN,
    business: claim => ({
      sql: `UPDATE admin
            SET login_failed_count=?, login_locked_until=?, password_hash=password_hash, updated_at=?
            WHERE id=1 AND password_hash=? AND password_epoch=?`,
      params: [failedCount, lockedUntil, nowSec, row.password_hash, row.password_epoch],
    }),
    predicate: `EXISTS (SELECT 1 FROM admin WHERE id=1 AND password_hash=? AND password_epoch=?
                        AND login_failed_count=? AND login_locked_until=?)`,
    params: [row.password_hash, row.password_epoch, failedCount, lockedUntil],
  });

  if (!ok) throw err('AUTH_INVALID', 'Invalid password');
  const session = await signSession(env.secrets.SESSION_SECRET, row.password_epoch, sessionExp, newCsrf);
  const base = `Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=86400`;
  const headers = {
    'set-cookie': [
      `${SESSION_COOKIE}=${session}; ${base}`,
      `${CSRF_COOKIE}=${newCsrf}; Path=/; Secure; SameSite=Strict; Max-Age=86400`,
      `csrf_form=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`,
    ].join(', '),
  };
  return { session, csrf: newCsrf, headers };
}

export async function adminChangePassword(env, request, ctx, writeDay, nowSec, row) {
  let body;
  try { body = await request.json(); } catch { throw err('BAD_REQUEST', 'Invalid JSON'); }
  const newPassword = String(body?.new_password || '');
  if (newPassword.length < 12) throw err('BAD_REQUEST', 'Password must be at least 12 characters');
  const newHash = await hashPassword(newPassword);
  await tAdminWrite(env, ctx, {
    writeDay,
    w: W.ADMIN_PASSWORD,
    business: claim => ({
      sql: `UPDATE admin SET password_hash=?, password_epoch=password_epoch+1,
              login_failed_count=0, login_locked_until=0, updated_at=?
            WHERE id=1 AND password_hash=? AND password_epoch=?`,
      params: [newHash, nowSec, row.password_hash, row.password_epoch],
    }),
    predicate: `EXISTS (SELECT 1 FROM admin WHERE id=1 AND password_hash=? AND password_epoch=?)`,
    params: [newHash, row.password_epoch + 1],
  });
  const clear = `${SESSION_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`;
  return { headers: { 'set-cookie': clear } };
}
