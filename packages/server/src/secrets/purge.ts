// SPDX-License-Identifier: GPL-3.0-or-later
// 清除泄露内容（D-134 第 5 点、m1-spec 5.4）：把含有泄露值的事件、读模型和数据目录下的文本文件原地改写成脱敏版本。
// 这是"事件永久保留"之下唯一允许的改写（D-129）。HTTP 层先调用它，再提交带着这份报告的 secret.purge_leak 命令，
// 决策函数据此追加 leak.purged。必须在命令总线的同一个线程里同步调用（不和命令处理交错）。
import { chmodSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { ManagedOrder, WorkOrder } from "@opendots/contracts";
import type { Collection } from "@opendots/core";
import type { Db } from "../db/database.ts";
import { Projector } from "../store/projector.ts";
import { TABLES } from "../store/tables.ts";
import type { Paths, SecretVault } from "../types.ts";
import { USER_MESSAGE_TRUNCATED_SUFFIX } from "../dot/compaction/prepare.ts";
import { createRedactor, SECRET_MIN_LENGTH, type Redactor, type SecretValue } from "./redact.ts";

/**
 * 清除时另认的截断说明（RedactorOptions.clippedSuffixes，审查 leak-seed-clip-partial-value）：压缩时带进新会话的用户原话
 * 每条最多 2000 字，截断处可能正好把一个值截成半截，留在 dot.session.compacted 的种子、新会话的 dot_messages 里，
 * 只认完整值的替换认不出。说明前面紧挨着的是某个值的开头一段时，这一段也换成占位符。
 */
const CLIPPED_SUFFIXES = [USER_MESSAGE_TRUNCATED_SUFFIX];

export interface PurgeLeakRequest {
  /** 直接给出的泄露值（比如已经换掉的旧密钥）。 */
  values: readonly string[];
  /** 按名字取当前保存的值。 */
  secretNames: readonly string[];
}

export interface PurgeLeakReport {
  secretNames: string[];
  valueCount: number;
  rewrittenEvents: number;
  rewrittenFiles: number;
  /** 重建了几个记忆仓库（m3-spec 3.7，app.ts 的 purgeLeakEverywhere 填；没有重建时不出现）。 */
  rebuiltMemoryRepos?: number;
}

/** 直接给出、又不是任何已保存密钥的值，用这个名字做占位符。 */
export const LEAKED_VALUE_NAME = "leaked";

/** 清除时顺带收集的东西（不进报告）。 */
export interface PurgeTouched {
  /** 改写过写入记录（memory_writes）的记忆仓库：它们的 git 历史里也有泄露值，要重建（m3-spec 3.7）。 */
  memoryScopes: Set<string>;
  /**
   * 在改写数据库的同一个事务里、提交之前调用（有要重建的仓库时）：把"这些仓库还要重建"记到库外（MemoryRepoWriter.markPurgePending）。
   * 抛错时事务回滚，清除失败。这样库改写成功了，就一定有人记得 git 还没清：重建中途失败或进程退出后，
   * 再清除一次（这时库里已经搜不到原值，memoryScopes 是空的）、下一次提交或下次启动都会接着重建。
   */
  persist?: (scopes: ReadonlySet<string>) => void;
}

export function purgeLeak(
  db: Db,
  vault: Pick<SecretVault, "reveal" | "values">,
  paths: Pick<Paths, "outputsDir" | "reportsDir"> & { workflowInputsDir?: string },
  req: PurgeLeakRequest,
  touched?: PurgeTouched,
): PurgeLeakReport {
  const list: SecretValue[] = [];
  const names: string[] = [];
  for (const name of req.secretNames) {
    const v = vault.reveal(name);
    if (v === null || v.length < SECRET_MIN_LENGTH) continue;
    list.push({ name, value: v });
    names.push(name);
  }
  const known = new Map(vault.values().map((x) => [x.value, x.name]));
  for (const v of req.values) list.push({ name: known.get(v) ?? LEAKED_VALUE_NAME, value: v });
  const redactor = createRedactor(list, { clippedSuffixes: CLIPPED_SUFFIXES });
  const report: PurgeLeakReport = { secretNames: names, valueCount: redactor.size, rewrittenEvents: 0, rewrittenFiles: 0 };
  if (redactor.size === 0) return report;

  // JSON 文本里的写法（转义按字符进行，子串关系不变），用来在 SQL 里先粗筛。带截断说明的也要看：里面可能只有半截值。
  const needles = JSON.stringify([
    ...new Set([...list.filter((x) => x.value.length >= SECRET_MIN_LENGTH).map((x) => x.value), ...CLIPPED_SUFFIXES].map((v) => JSON.stringify(v).slice(1, -1))),
  ]);

  // 改写时把被覆盖、被释放的页清零（secure_delete）；改完再把 WAL 并回主文件并截断、整理一遍，
  // 免得旧的页面映像还留在 WAL 或空闲页里（D-134 第 5 点）。
  db.exec("PRAGMA secure_delete=ON");
  try {
    rewriteAll(db, redactor, needles, report, touched);
    // 记忆全文索引（m3-spec 3.7）：FTS5 删一行只记删除标记，旧的 trigram 词条留在 memory_fts_data 的段里，
    // secure_delete 和 VACUUM 都清不掉还在用的页。按现在（已脱敏）的内容整个重建，旧段全部删掉，再由它们清干净。
    // 不管这次改没改到记忆都做：早先删掉的记忆，词条也可能还留在旧段里。
    db.exec("INSERT INTO memory_fts(memory_fts) VALUES('rebuild')");
    db.get("PRAGMA wal_checkpoint(TRUNCATE)");
    db.exec("VACUUM");
    db.get("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.exec("PRAGMA secure_delete=OFF");
  }

  for (const dir of [paths.outputsDir, paths.reportsDir, ...(paths.workflowInputsDir ? [paths.workflowInputsDir] : [])]) report.rewrittenFiles += rewriteFiles(dir, redactor);
  return report;
}

function rewriteAll(db: Db, redactor: Redactor, needles: string, report: PurgeLeakReport, touched?: PurgeTouched): void {
  const clearedAt = new Date().toISOString();
  db.tx(() => {
    report.rewrittenEvents = rewriteJsonColumn(db, redactor, needles, {
      table: "events",
      key: "sequence",
      column: "payload_json",
      extraWhere: "event_type <> 'secret.updated'",
      clearedAt,
    });
    rewriteReadModels(db, redactor, needles, clearedAt, touched);
    // 这里存的是裸文本，不能用 JSON 转义后的 needles 粗筛，否则引号、换行会漏掉。
    const invalidated = new Set<string>();
    for (const row of db.all<{ id: string; title: string; body: string }>("SELECT id,title,body FROM managed_memories")) {
      const title = redactor.text(row.title);
      const body = redactor.text(row.body);
      if (title !== row.title || body !== row.body) {
        invalidated.add(row.id);
        db.run("UPDATE managed_memories SET title=?, body=? WHERE id=?", title, body, row.id);
      }
    }
    for (const row of db.all<{ rowid: number; id: string; title: string; body: string }>("SELECT rowid,memory_id AS id,title,body FROM managed_memory_history")) {
      const title = redactor.text(row.title);
      const body = redactor.text(row.body);
      if (title !== row.title || body !== row.body) {
        invalidated.add(row.id);
        db.run("DELETE FROM managed_memory_history WHERE rowid=?", row.rowid);
      }
    }
    // Do not archive the unredacted value. Invalidate stale edit and restore previews in other windows.
    for (const id of invalidated) {
      // A rewritten copy need not contain the literal needle. Revoke all copies of an affected source.
      db.run("DELETE FROM managed_memories WHERE source_id=?", id);
      db.run("UPDATE managed_memories SET version=version+1 WHERE id=?", id);
    }
    // FTS delete records alone can retain old trigrams in shadow segments.
    db.exec("INSERT INTO managed_memory_fts(managed_memory_fts) VALUES('rebuild')");
    rewriteJsonColumn(db, redactor, needles, { table: "settings", key: "key", column: "value_json" });
    rewriteJsonColumn(db, redactor, needles, { table: "effects", key: "effect_id", column: "payload_json" });
    rewriteJsonColumn(db, redactor, needles, { table: "command_receipts", key: "command_id", column: "result_json" });
    rewriteTextColumn(db, redactor, needles, { table: "command_receipts", key: "command_id", column: "error" });
    if (touched?.persist && touched.memoryScopes.size > 0) touched.persist(touched.memoryScopes);
  });
}

function candidates(column: string): string {
  return `EXISTS (SELECT 1 FROM json_each(?) n WHERE instr(${column}, n.value) > 0)`;
}

// 只有本次清除真正改动的依据才失效。占位符也可能是普通文本，不能靠匹配它判断。
// redactor.value 保留未改动的分支，只写已产生新副本的条目。事件和投影使用同一清除时间。
function clearOrderEvidence(before: WorkOrder, after: WorkOrder, at: string, redactor: Redactor): boolean {
  const old = before.managed, m = after.managed;
  if (!old || !m || old === m) return false;
  function clear(criteria: ManagedOrder["criteria"], previous: ManagedOrder["criteria"]) {
    let changed = false;
    for (const [i, c] of criteria.entries()) {
      if (c.evidence === previous[i]?.evidence) continue;
      delete c.evidence;
      c.evidenceClearedAt ??= at;
      changed = true;
    }
    return changed;
  }
  let changed = clear(m.criteria, old.criteria);
  if (changed && after.status === "completed" && after.result != null) {
    // work_order.review 还会把已通过的各项依据拼进交付结果。
    after.result = redactor.text(m.criteria.map(c => c.title + " — " +
      ((c.evidenceClearedAt || c.evidenceExpiredAt) ? "证据已清除或过期，当前无法复核" : c.evidence ?? "")).join("\n"));
  }
  for (const [i, version] of m.history.entries()) clear(version.criteria, old.history[i]!.criteria);
  for (const [i, input] of (m.inputs ?? []).entries()) {
    if (input.summary === old.inputs?.[i]?.summary) continue;
    input.summary = redactor.text("共享摘要已清除");
    if (!input.summaryClearedAt) changed = true;
    input.summaryClearedAt ??= at;
  }
  if (m.deliverySummary && (m.deliverySummary.summary !== old.deliverySummary?.summary || changed)) {
    m.deliverySummary.summary = "交付摘要已清除";
    m.deliverySummary.clearedAt ??= at;
    if (!old.deliverySummary?.clearedAt) changed = true;
  }
  return changed;
}

function rewriteJsonColumn(
  db: Db,
  redactor: Redactor,
  needles: string,
  t: { table: string; key: string; column: string; extraWhere?: string; clearedAt?: string },
): number {
  const where = [`${t.column} IS NOT NULL`, candidates(t.column), ...(t.extraWhere ? [t.extraWhere] : [])].join(" AND ");
  const eventType = t.table === "events" ? ", event_type" : "";
  const rows = db.all<Record<string, string | number>>(`SELECT ${t.key} AS k, ${t.column} AS v${eventType} FROM ${t.table} WHERE ${where}`, needles);
  let n = 0;
  for (const r of rows) {
    const before = JSON.parse(String(r.v)) as unknown;
    const after = redactor.value(before);
    if (after === before) continue;
    if (r.event_type === "work_order.updated" && t.clearedAt)
      clearOrderEvidence(before as WorkOrder, after as WorkOrder, t.clearedAt, redactor);
    db.run(`UPDATE ${t.table} SET ${t.column} = ? WHERE ${t.key} = ?`, JSON.stringify(after), r.k!);
    n++;
  }
  return n;
}

function rewriteTextColumn(db: Db, redactor: Redactor, needles: string, t: { table: string; key: string; column: string }): number {
  const rows = db.all<Record<string, string>>(
    `SELECT ${t.key} AS k, ${t.column} AS v FROM ${t.table} WHERE ${t.column} IS NOT NULL AND ${candidates(t.column)}`,
    needles,
  );
  let n = 0;
  for (const r of rows) {
    const after = redactor.text(String(r.v));
    if (after === r.v) continue;
    db.run(`UPDATE ${t.table} SET ${t.column} = ? WHERE ${t.key} = ?`, after, r.k!);
    n++;
  }
  return n;
}

/**
 * 没有 payload_json 的表里，可能放着文字的 JSON 列。dot_messages 除了 pi 的消息，还有状态板快照 board_json
 * （m2-spec 3.3，迁移 003 加的列）：快照里有每张任务单、每个 Agent、每个请求的标题和进度，泄露的值可能只在这里。
 */
const PLAIN_JSON_COLUMNS: Partial<Record<Collection, readonly string[]>> = {
  dotMessages: ["t.message_json", "t.board_json"],
};

/** 读模型：取出实体、脱敏、按投影的写法整行写回（索引列一起更新）。 */
function rewriteReadModels(db: Db, redactor: Redactor, needles: string, clearedAt: string, touched?: PurgeTouched): void {
  const projector = new Projector(db);
  for (const c of Object.keys(TABLES) as Collection[]) {
    const spec = TABLES[c];
    const cols = spec.payload ? ["t.payload_json"] : (PLAIN_JSON_COLUMNS[c] ?? ["t.message_json"]);
    // 可空的列（board_json）：instr(NULL, …) 是 NULL，不算命中
    const where = cols.map((col) => candidates(col)).join(" OR ");
    const rows = db.all(`SELECT ${spec.select} FROM ${spec.from} WHERE ${where}`, ...cols.map(() => needles));
    for (const r of rows) {
      const before = spec.fromRow(r);
      const after = redactor.value(before);
      if (after === before) continue;
      if (c === "workOrders" && clearOrderEvidence(before as WorkOrder, after as WorkOrder, clearedAt, redactor)) {
        const order = after as WorkOrder;
        if (order.managed && !order.managed.supersededBy && order.status !== "canceled") {
          db.run("INSERT OR REPLACE INTO purge_follow_up(work_order_id, revision) VALUES (?, ?)", order.id, order.managed.revision);
        }
      }
      projector.upsert(c, after as never);
      if (c === "memoryWrites") touched?.memoryScopes.add((after as { scope: string }).scope);
    }
  }
}

function rewriteFiles(dir: string, redactor: Redactor): number {
  if (!existsSync(dir)) return 0;
  let n = 0;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (ent.isSymbolicLink()) continue;
    if (ent.isDirectory()) {
      n += rewriteFiles(p, redactor);
      continue;
    }
    if (!ent.isFile()) continue;
    const buf = readFileSync(p);
    // 二进制文件（前 8KB 里有 NUL）跳过。
    if (buf.subarray(0, 8192).includes(0)) continue;
    const text = buf.toString("utf8");
    const after = redactor.text(text);
    if (after === text) continue;
    const tmp = `${p}.purge-${process.pid}.tmp`;
    const mode = lstatSync(p).mode & 0o777;
    // Windows refuses replacing a read-only destination. Keep the replacement
    // read-only and restore the original attribute if publication fails.
    const readonlyWindows = process.platform === "win32" && (mode & 0o200) === 0;
    try {
      writeFileSync(tmp, after, { mode });
      if (readonlyWindows) chmodSync(p, mode | 0o200);
      try {
        renameSync(tmp, p);
      } catch (error) {
        if (readonlyWindows) chmodSync(p, mode);
        throw error;
      }
    } finally {
      rmSync(tmp, { force: true });
    }
    n++;
  }
  return n;
}
