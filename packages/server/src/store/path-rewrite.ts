// SPDX-License-Identifier: GPL-3.0-or-later
// 数据目录搬家后改写读模型里的绝对路径（m5-spec 10.5 第 3 点、13.4）：投影收到 data_dir.moved 时调它。
// 要改的字段是 contracts 的 ABS_PATH_REWRITE（值等于 from、或以 from 加路径分隔符开头的才换），不改的是 ABS_PATH_KEEP。
// 进程记录、事件、动作载荷都不改。逐个实体的改写用 core 的纯函数（core/src/path-rewrite.ts），和内存读模型同一份，
// 所以重放（重建读模型）的结果和当时一样。索引列（workspaces.path、agents.state_dir 等）跟着实体一起重算。
// 里程碑 7（m7-spec 12.5）：服务器上的实体（machineId 不为 null 的工作区等）不改写，由 rewriteEntityPaths 跳过（isRemoteEntity）。
import { isWindowsLikePath, mayContainRelocatable, PATH_REWRITE_COLLECTIONS, remoteProjectIdsOf, rewriteEntityPaths, rewriteSettingsEntry, type Collection, type PathRewriteContext, type Entities } from "@opendots/core";
import type { Db, SqlValue } from "../db/database.ts";
import { entityRow, TABLES } from "./tables.ts";

export interface MovedPaths {
  moveId: string;
  from: string;
  to: string;
}

/**
 * 粗筛：哪些行要读出来逐个看（审查 E2-PR-1）。判断规则和 relocatePath 一样（core 的 mayContainRelocatable 是它的超集）：
 * - POSIX 的旧目录：先在 SQL 里用 instr 找转义后的旧目录（区分大小写，和 relocatePath 一样），省得每行都读出来；
 * - Windows 写法的旧目录：不分大小写（不只是 ASCII）、两种分隔符都认，SQLite 的 lower() 做不到，所以 SQL 里不筛，
 *   每行的 JSON 文本在 JS 里按同样的规则筛。
 * 漏筛会让 SQLite 读模型和内存读模型（MemoryState，逐个实体用 relocatePath）对不上（不变量 25）。
 */
function prefilter(from: string): { where: (col: string) => string; params: SqlValue[]; keep: (json: string) => boolean } {
  const keep = (json: string) => mayContainRelocatable(json, from);
  if (isWindowsLikePath(from)) return { where: () => "1", params: [], keep };
  const escaped = JSON.stringify(from.replace(/[\\/]+$/, "")).slice(1, -1);
  return { where: (col) => `instr(${col}, ?) > 0`, params: [escaped], keep };
}

function rewriteCollection<C extends Collection>(db: Db, c: C, move: MovedPaths, ctx: PathRewriteContext): number {
  const spec = TABLES[c];
  if (!spec.payload) throw new Error(`路径改写只支持带 payload_json 的表（${spec.table}）`);
  const n = prefilter(move.from);
  const rows = db.all(`SELECT ${spec.select} FROM ${spec.from} WHERE ${n.where("t.payload_json")}`, ...n.params);
  const cols = Object.keys(spec.columns).filter((x) => !spec.pk.includes(x));
  const sql = `UPDATE ${spec.table} SET ${[...cols, "payload_json"].map((x) => `${x} = ?`).join(", ")} WHERE ${spec.pk.map((x) => `${x} = ?`).join(" AND ")}`;
  let changed = 0;
  for (const row of rows) {
    if (!n.keep(String(row.payload_json))) continue;
    const e = spec.fromRow(row) as Entities[C];
    const next = rewriteEntityPaths(c, e, move.from, move.to, ctx);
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
  const n = prefilter(move.from);
  let changed = 0;
  for (const row of db.all<{ key: string; value_json: string }>(`SELECT key, value_json FROM settings WHERE substr(key, 1, 1) <> '$' AND ${n.where("value_json")}`, ...n.params)) {
    if (!n.keep(row.value_json)) continue;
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
  // 服务器上的项目：它的合并的 checkedOutAt 是服务器上的路径，不改（m7-spec 12.5）。项目的机器登记后不能改，重放结果一样。
  const ctx = { remoteProjectIds: remoteProjectIdsOf(db.all<{ id: string }>("SELECT project_id AS id, machine_id AS machineId FROM projects WHERE machine_id <> ''")) };
  let changed = 0;
  for (const c of PATH_REWRITE_COLLECTIONS) changed += rewriteCollection(db, c, move, ctx);
  changed += rewriteSettings(db, move);
  return changed;
}
