// SPDX-License-Identifier: GPL-3.0-or-later
// 数据目录搬家后改写读模型里的绝对路径（m5-spec 10.5 第 3 点、13.4）：投影收到 data_dir.moved 时调它。
// 要改的字段是 contracts 的 ABS_PATH_REWRITE（值等于 from、或以 from 加路径分隔符开头的才换），不改的是 ABS_PATH_KEEP。
// 进程记录、事件、动作载荷都不改。逐个实体的改写用 core 的纯函数（core/src/path-rewrite.ts），和内存读模型同一份，
// 所以重放（重建读模型）的结果和当时一样。索引列（workspaces.path、agents.state_dir 等）跟着实体一起重算。
import { PATH_REWRITE_COLLECTIONS, rewriteEntityPaths, rewriteSettingsEntry, type Collection, type Entities } from "@opendots/core";
import type { Db, SqlValue } from "../db/database.ts";
import { entityRow, TABLES } from "./tables.ts";

export interface MovedPaths {
  moveId: string;
  from: string;
  to: string;
}

function windowsLike(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

/** 粗筛：payload 里出现了旧目录（JSON 转义后的写法）的行才读出来逐个看。Windows 的路径不分大小写。 */
function needle(from: string): { expr: (col: string) => string; value: string } {
  const escaped = JSON.stringify(from.replace(/[\\/]+$/, "")).slice(1, -1);
  if (windowsLike(from)) return { expr: (col) => `instr(lower(${col}), ?) > 0`, value: escaped.toLowerCase() };
  return { expr: (col) => `instr(${col}, ?) > 0`, value: escaped };
}

function rewriteCollection<C extends Collection>(db: Db, c: C, move: MovedPaths): number {
  const spec = TABLES[c];
  if (!spec.payload) throw new Error(`路径改写只支持带 payload_json 的表（${spec.table}）`);
  const n = needle(move.from);
  const rows = db.all(`SELECT ${spec.select} FROM ${spec.from} WHERE ${n.expr("t.payload_json")}`, n.value);
  const cols = Object.keys(spec.columns).filter((x) => !spec.pk.includes(x));
  const sql = `UPDATE ${spec.table} SET ${[...cols, "payload_json"].map((x) => `${x} = ?`).join(", ")} WHERE ${spec.pk.map((x) => `${x} = ?`).join(" AND ")}`;
  let changed = 0;
  for (const row of rows) {
    const e = spec.fromRow(row) as Entities[C];
    const next = rewriteEntityPaths(c, e, move.from, move.to);
    if (!next) continue;
    const r = entityRow<C>(spec, next);
    const params: SqlValue[] = [...cols.map((x) => r[x] ?? null), r.payload_json ?? null, ...spec.pk.map((x) => r[x] ?? null)];
    db.run(sql, ...params);
    changed += 1;
  }
  return changed;
}

/** 设置（settings 表一行一个顶层键）：只有 codex 那一行有要改的（Settings.codex.codexHome、Settings.codex.binary）。 */
function rewriteSettings(db: Db, move: MovedPaths): number {
  const n = needle(move.from);
  let changed = 0;
  for (const row of db.all<{ key: string; value_json: string }>(`SELECT key, value_json FROM settings WHERE substr(key, 1, 1) <> '$' AND ${n.expr("value_json")}`, n.value)) {
    const value = JSON.parse(row.value_json) as unknown;
    const next = rewriteSettingsEntry(row.key, value, move.from, move.to);
    if (next === value) continue;
    db.run("UPDATE settings SET value_json = ? WHERE key = ?", JSON.stringify(next), row.key);
    changed += 1;
  }
  return changed;
}

/** 在投影的事务里改写读模型。调用方负责事务。返回改了几行。 */
export function rewriteMovedPaths(db: Db, move: MovedPaths): number {
  let changed = 0;
  for (const c of PATH_REWRITE_COLLECTIONS) changed += rewriteCollection(db, c, move);
  changed += rewriteSettings(db, move);
  return changed;
}
