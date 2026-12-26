// SPDX-License-Identifier: GPL-3.0-or-later
// 把 core 的 Where / FindOptions 翻译成 SQL：有单独列的字段比较列，其余用 json_extract(payload_json, '$.字段')。
// 语义和 core 的 matches / sortAndLimit 一致：数组表示"属于其中之一"，null 用 IS NULL，范围（{ gte, lt }）是 gte ≤ 值 < lt、
// 值为 NULL 的不算，排序相同时按主键同方向排，NULL 在升序里排最前。值为 undefined 的条件忽略。
import { isRange, type FindOptions, type Where } from "@opendots/core";
import type { SqlValue } from "../db/database.ts";
import { sqlValue, type TableSpec } from "./tables.ts";

const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;

export function fieldExpr(spec: TableSpec, field: string): string {
  const col = spec.fields[field];
  if (col) return col;
  if (!FIELD_RE.test(field)) throw new Error(`不能按字段 ${JSON.stringify(field)} 筛选`);
  if (!spec.payload) throw new Error(`${spec.collection} 不能按字段 ${field} 筛选或排序`);
  return `json_extract(t.payload_json, '$.${field}')`;
}

export interface SqlPart {
  sql: string;
  params: SqlValue[];
}

export function whereSql(spec: TableSpec, where: Where<unknown> | Record<string, unknown>): SqlPart {
  const clauses: string[] = [];
  const params: SqlValue[] = [];
  for (const [field, want] of Object.entries(where as Record<string, unknown>)) {
    if (want === undefined) continue;
    const expr = fieldExpr(spec, field);
    if (Array.isArray(want)) {
      const nonNull = want.filter((v) => v !== null && v !== undefined);
      const hasNull = nonNull.length !== want.length;
      const ors: string[] = [];
      if (nonNull.length > 0) {
        ors.push(`${expr} IN (SELECT value FROM json_each(?))`);
        params.push(JSON.stringify(nonNull));
      }
      if (hasNull) ors.push(`${expr} IS NULL`);
      clauses.push(ors.length === 0 ? "0" : `(${ors.join(" OR ")})`);
    } else if (want === null) {
      clauses.push(`${expr} IS NULL`);
    } else if (isRange(want)) {
      // 两头都没给也要排除 NULL，和内存读模型一致。
      if (want.gte === undefined && want.lt === undefined) clauses.push(`${expr} IS NOT NULL`);
      if (want.gte !== undefined) {
        clauses.push(`${expr} >= ?`);
        params.push(sqlValue(want.gte));
      }
      if (want.lt !== undefined) {
        clauses.push(`${expr} < ?`);
        params.push(sqlValue(want.lt));
      }
    } else {
      clauses.push(`${expr} = ?`);
      params.push(sqlValue(want));
    }
  }
  return { sql: clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "", params };
}

export function orderSql(spec: TableSpec, opts: FindOptions<Record<string, unknown>> | undefined): SqlPart {
  const dir = opts?.desc ? "DESC" : "ASC";
  const by = opts?.orderBy as string | undefined;
  const order = by ? ` ORDER BY ${fieldExpr(spec, by)} ${dir}, ${spec.keyExpr} ${dir}` : ` ORDER BY ${spec.keyExpr} ${dir}`;
  if (opts?.limit === undefined || opts.limit === null) return { sql: order, params: [] };
  return { sql: `${order} LIMIT ?`, params: [Math.max(0, Math.floor(opts.limit))] };
}

export function findSql(spec: TableSpec, where: Record<string, unknown>, opts?: FindOptions<Record<string, unknown>>): SqlPart {
  const o = orderSql(spec, opts);
  // 私网/机器人列表：按 Dot 用 (dot_id, updated_at, work_order_id) 索引归并。
  // 单个 IN 会让 SQLite 对带正文的整批结果另建排序表。只展开有界的常用形状，
  // 保持一次查询、同一快照及全局排序/截断。空集、NULL 和大集合走通用查询。
  if (spec.collection === "workOrders" && opts?.orderBy === "updatedAt" &&
      Object.keys(where).length === 2 && isRange(where["managed.revision"]) &&
      Array.isArray(where.dotId) && where.dotId.length > 0 && where.dotId.length <= 16 &&
      where.dotId.every(id => typeof id === "string")) {
    const parts = [...new Set(where.dotId)].map(dotId => whereSql(spec, { ...where, dotId }));
    const select = `SELECT ${spec.select}, t.updated_at, t.work_order_id FROM ${spec.from}`;
    return {
      sql: parts.map(p => select + p.sql).join(" UNION ALL ") + o.sql,
      params: [...parts.flatMap(p => p.params), ...o.params],
    };
  }
  const w = whereSql(spec, where);
  const key = spec.collection === "workOrders" ? ", t.work_order_id" : "";
  return { sql: `SELECT ${spec.select}${key} FROM ${spec.from}${w.sql}${o.sql}`, params: [...w.params, ...o.params] };
}

/** 和 findSql 同样的条件，只数个数（不读 payload）。 */
export function countSql(spec: TableSpec, where: Record<string, unknown>): SqlPart {
  const w = whereSql(spec, where);
  return { sql: `SELECT COUNT(*) AS n FROM ${spec.from}${w.sql}`, params: w.params };
}

const PATH_RE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;

/**
 * 和 findSql 同样的条件，对一个数值字段求和（core 的 StateView.sum）。字段可以是一层路径（"usage.costUsd"）：
 * 有单独的列时只读这一列（日花费：info_tasks.cost_usd 在覆盖索引里，不回表；dot_turns.cost_usd 排在 payload_json 前面，
 * 回表也不读 payload），没有的按 json_extract 取（要解析 payload，只给不在热路径上的用）。
 * 用 TOTAL：NULL 不计，一行都没有时是 0.0，不会整数溢出；和内存读模型逐行相加的语义一样。
 */
export function sumSql(spec: TableSpec, field: string, where: Record<string, unknown>): SqlPart {
  let expr = spec.fields[field];
  if (!expr) {
    if (!PATH_RE.test(field)) throw new Error(`不能对字段 ${JSON.stringify(field)} 求和`);
    if (!spec.payload) throw new Error(`${spec.collection} 不能对字段 ${field} 求和`);
    expr = `json_extract(t.payload_json, '$.${field}')`;
  }
  const w = whereSql(spec, where);
  return { sql: `SELECT TOTAL(${expr}) AS s FROM ${spec.from}${w.sql}`, params: w.params };
}
