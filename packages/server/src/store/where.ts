// SPDX-License-Identifier: GPL-3.0-or-later
// 把 core 的 Where / FindOptions 翻译成 SQL：有单独列的字段比较列，其余用 json_extract(payload_json, '$.字段')。
// 语义和 core 的 matches / sortAndLimit 一致：数组表示"属于其中之一"，null 用 IS NULL，
// 排序相同时按主键同方向排，NULL 在升序里排最前。值为 undefined 的条件忽略。
import type { FindOptions, Where } from "@opendots/core";
import type { SqlValue } from "../db/database.ts";
import { sqlValue, type TableSpec } from "./tables.ts";

const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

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
    } else {
      clauses.push(`${expr} = ?`);
      params.push(sqlValue(want));
    }
  }
  return { sql: clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "", params };
}

export function orderSql(spec: TableSpec, opts: FindOptions<unknown> | undefined): SqlPart {
  const dir = opts?.desc ? "DESC" : "ASC";
  const by = opts?.orderBy as string | undefined;
  const order = by ? ` ORDER BY ${fieldExpr(spec, by)} ${dir}, ${spec.keyExpr} ${dir}` : ` ORDER BY ${spec.keyExpr} ${dir}`;
  if (opts?.limit === undefined || opts.limit === null) return { sql: order, params: [] };
  return { sql: `${order} LIMIT ?`, params: [Math.max(0, Math.floor(opts.limit))] };
}

export function findSql(spec: TableSpec, where: Record<string, unknown>, opts?: FindOptions<unknown>): SqlPart {
  const w = whereSql(spec, where);
  const o = orderSql(spec, opts);
  return { sql: `SELECT ${spec.select} FROM ${spec.from}${w.sql}${o.sql}`, params: [...w.params, ...o.params] };
}
