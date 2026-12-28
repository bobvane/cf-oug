// D1 封装：参数化查询、batch 事务、tx_guard 断言、7429 写事务禁止重试（§5.0, §5.6）

import { err } from '../lib/http.js';
import { isD1Overloaded } from '../types.js';

export function bind(db, sql, params = []) {
  return db.prepare(sql).bind(...params);
}

// 业务成功断言：任一条件为假时插入 v=1 触发 CHECK 约束错误，整批回滚
export function guard(predicateSql, params = []) {
  return bind(null, `INSERT INTO tx_guard (v) SELECT 1 WHERE NOT ( ${predicateSql} )`, params);
}

// 使用预编译语句数组（db.batch 接受 D1PreparedStatement）
export function assertGuard(predicateSql, params = []) {
  return { __guard: true, sql: `INSERT INTO tx_guard (v) SELECT 1 WHERE NOT ( ${predicateSql} )`, params };
}

export function prepareStmt(db, item) {
  if (item && typeof item.run === 'function') return item; // 已是 D1PreparedStatement
  const sql = item?.sql || item?.__guard;
  if (!sql) throw new Error('Invalid SQL statement');
  return db.prepare(sql).bind(...(item.params || []));
}

export async function batch(db, items, ctx) {
  const stmts = items.map(s => prepareStmt(db, s));
  try {
    const results = await db.batch(stmts);
    let rowsWritten = 0, rowsRead = 0;
    for (const r of results || []) {
      rowsWritten += Number(r?.meta?.rows_written || 0);
      rowsRead += Number(r?.meta?.rows_read || 0);
    }
    if (ctx) {
      ctx.rowsWritten = (ctx.rowsWritten || 0) + rowsWritten;
      ctx.rowsRead = (ctx.rowsRead || 0) + rowsRead;
    }
    return results;
  } catch (e) {
    if (isD1Overloaded(e)) {
      // §5.6：写事务 7429/超时/结果不确定一律禁止同 claim 重试
      throw err('PROTECTION_UNAVAILABLE', 'Protection temporarily unavailable');
    }
    throw e;
  }
}

export async function query(db, sql, params = [], ctx) {
  try {
    const r = await db.prepare(sql).bind(...params).all();
    if (ctx) ctx.rowsRead = (ctx.rowsRead || 0) + Number(r?.meta?.rows_read || 0);
    return r;
  } catch (e) {
    if (isD1Overloaded(e)) throw err('PROTECTION_UNAVAILABLE', 'Protection temporarily unavailable');
    throw e;
  }
}

export async function queryFirst(db, sql, params = [], ctx) {
  const r = await query(db, sql, params, ctx);
  return r?.results?.[0] || null;
}

export async function exec(db, sql, params = [], ctx) {
  try {
    const r = await db.prepare(sql).bind(...params).run();
    if (ctx) {
      ctx.rowsWritten = (ctx.rowsWritten || 0) + Number(r?.meta?.rows_written || 0);
      ctx.rowsRead = (ctx.rowsRead || 0) + Number(r?.meta?.rows_read || 0);
    }
    return r;
  } catch (e) {
    if (isD1Overloaded(e)) throw err('PROTECTION_UNAVAILABLE', 'Protection temporarily unavailable');
    throw e;
  }
}
