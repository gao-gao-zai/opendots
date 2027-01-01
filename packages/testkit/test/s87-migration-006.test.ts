// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 87（m3-spec 10.2，4.3、8.7）：迁移 006。
// 从里程碑 2 的库升级：新表建好、读模型按事件重建（投影版本 4 → 5，旧实体补上里程碑 3 字段的默认值）；
// 新表的 CHECK 和 contracts 的枚举一致；trigram 自检在迁移之前，不可用时报友好的提示而不是 SQLite 的原始错误。
// 里程碑 2 的库照场景 61 的办法造：同一个数据目录先用现在的代码跑出事件，停下后只跑 001–005 的迁移建一个新库，
// 按列名把共有的表抄过去，事件和读模型里去掉里程碑 3 的字段，投影版本写回 4（场景 61 的 downgradeToM1 的同一个做法）。
// trigram 不可用用注入造：让 node:sqlite 的 exec 碰到 tokenize = 'trigram' 时照"no such tokenizer"报错。
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MemoryAuthor, MemoryStatus, MemoryType, MemoryWriteOp, CompactionStatus, CompactionTrigger } from "@opendots/contracts";
import { StartupCheckError, createOpenDots } from "@opendots/server";
import { afterEach, expect, test, vi } from "vitest";
import { openDatabase, type Db } from "../../server/src/db/database.ts";
import { defaultMigrationsDir, listMigrations, runMigrations } from "../../server/src/db/migrate.ts";
import { PROJECTION_NAME, PROJECTION_SCHEMA_VERSION } from "../../server/src/store/projector.ts";
import { Scenario, memoryGitLog, memoryRepoDir, repoHistoryMismatch, scenarioMasterKeyFile } from "../src/index.ts";
import { M1_PROCESS_FILTER } from "./helpers/g3-board-patrol.ts";

vi.setConfig({ testTimeout: 120_000 });

let s: Scenario | null = null;
const dbs: Db[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const db of dbs.splice(0)) db.close();
  await s?.close();
  s = null;
});

function open(file: string): Db {
  const db = openDatabase(file, { migrate: false });
  dbs.push(db);
  return db;
}

const M3_TABLES = ["memories", "memory_usage", "memory_writes", "memory_repos", "user_profile", "dot_compactions", "memory_fts", "memory_fts_rows"];
const M3_EVENT_TYPES = ["memory.updated", "memory_usage.updated", "memory_write.recorded", "memory_repo.updated", "user_profile.updated", "dot_compaction.updated"];
/** 里程碑 3 给旧实体加的字段（m3-spec 2.2）。 */
const M3_KEYS: Record<string, readonly string[]> = {
  dots: ["compacting"],
  dot_sessions: ["compactionId", "parentSessionId", "seedCount", "contextTokensEstimated", "compactFailures"],
  dot_turns: ["purpose"],
};
const EVENT_TABLE: Record<string, string> = {
  "dot.created": "dots",
  "dot.updated": "dots",
  "dot_session.started": "dot_sessions",
  "dot_session.ended": "dot_sessions",
  "dot_session.updated": "dot_sessions",
  "dot.turn.updated": "dot_turns",
};
const M3_SETTINGS_KEYS = ["compaction", "memory"];

function strip(table: string, p: Record<string, unknown>): Record<string, unknown> {
  const out = { ...p };
  for (const k of M3_KEYS[table] ?? []) delete out[k];
  return out;
}

/**
 * 把数据目录里的库改成里程碑 2 的形状（只跑 001–005，投影版本 4；进程表只搬那时就有的主人，M1_PROCESS_FILTER）。读模型里一个 Dot 的名字故意改掉：
 * 升级后按事件重建才会改回来。
 */
function downgradeToM2(root: string, dataDir: string, tamperedDotName: string): void {
  const file = join(dataDir, "opendots.db");
  const m2Dir = join(root, "m2-migrations");
  mkdirSync(m2Dir, { recursive: true });
  for (const m of listMigrations().filter((x) => x.version <= 5)) copyFileSync(join(defaultMigrationsDir(), m.name), join(m2Dir, m.name));
  const src = openDatabase(file, { migrate: false });
  src.get("PRAGMA wal_checkpoint(TRUNCATE)");
  src.close();

  const tmp = join(dataDir, "opendots-m2.db");
  rmSync(tmp, { force: true });
  const db = openDatabase(tmp, { migrate: false });
  try {
    runMigrations(db, { dir: m2Dir });
    db.exec(`ATTACH DATABASE '${file.replaceAll("'", "''")}' AS m3`);
    const tables = db
      .all<{ name: string }>("SELECT name FROM main.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'schema_migrations' ORDER BY name")
      .map((r) => r.name);
    for (const t of tables) {
      const m2Cols = db.all<{ name: string }>(`PRAGMA main.table_info(${t})`).map((c) => c.name);
      const m3Cols = new Set(db.all<{ name: string }>(`PRAGMA m3.table_info(${t})`).map((c) => c.name));
      const cols = m2Cols.filter((c) => m3Cols.has(c)).join(", ");
      db.exec(`INSERT INTO main.${t} (${cols}) SELECT ${cols} FROM m3.${t}${t === "processes" ? M1_PROCESS_FILTER : ""}`);
    }
    db.exec("DETACH DATABASE m3");
    for (const e of db.all<{ sequence: number; event_type: string; payload_json: string }>("SELECT sequence, event_type, payload_json FROM events")) {
      if (M3_EVENT_TYPES.includes(e.event_type)) throw new Error(`里程碑 2 的库里不该有 ${e.event_type}`);
      const payload = JSON.parse(e.payload_json) as Record<string, unknown>;
      let next: Record<string, unknown>;
      if (e.event_type === "settings.updated") {
        next = { ...payload };
        for (const k of M3_SETTINGS_KEYS) delete next[k];
      } else if (EVENT_TABLE[e.event_type]) next = strip(EVENT_TABLE[e.event_type]!, payload);
      else continue;
      db.run("UPDATE events SET payload_json = ? WHERE sequence = ?", JSON.stringify(next), e.sequence);
    }
    for (const k of M3_SETTINGS_KEYS) db.run("DELETE FROM settings WHERE key = ?", k);
    for (const table of Object.keys(M3_KEYS)) {
      const key = db.all<{ name: string; pk: number }>(`PRAGMA main.table_info(${table})`).find((x) => x.pk === 1)!.name;
      for (const r of db.all<Record<string, string>>(`SELECT ${key} AS k, payload_json FROM ${table}`)) {
        const payload = strip(table, JSON.parse(r.payload_json!) as Record<string, unknown>);
        if (table === "dots") payload.name = tamperedDotName;
        db.run(`UPDATE ${table} SET payload_json = ? WHERE ${key} = ?`, JSON.stringify(payload), r.k!);
      }
    }
    db.run("UPDATE projection_meta SET schema_version = 4 WHERE name = ?", PROJECTION_NAME);
    db.get("PRAGMA journal_mode=DELETE");
  } finally {
    db.close();
  }
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${file}${suffix}`, { force: true });
  renameSync(tmp, file);
  if (existsSync(`${tmp}-wal`)) throw new Error("降级后的库还留着 WAL 文件");
}

/** 让 node:sqlite 不认 trigram 分词器（照 SQLite 的原始报错）。返回撤销的函数。 */
function breakTrigram(): () => void {
  const original = DatabaseSync.prototype.exec;
  const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql: string) {
    if (/tokenize\s*=\s*'trigram'/.test(sql)) throw new Error("no such tokenizer: trigram");
    return original.call(this, sql);
  });
  return () => spy.mockRestore();
}

function versions(db: Db): number[] {
  return db.all<{ version: number }>("SELECT version FROM schema_migrations ORDER BY version").map((r) => Number(r.version));
}

function checksOf(db: Db): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const t of db.all<{ name: string; sql: string }>("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND sql IS NOT NULL ORDER BY name")) {
    const body = t.sql.replace(/--[^\n]*/g, "");
    for (const c of body.matchAll(/CHECK\s*\(\s*(\w+)\s+IN\s*\(([^)]*)\)\s*\)/g)) {
      out.set(`${t.name}.${c[1]}`, [...c[2]!.matchAll(/'([^']*)'/g)].map((m) => m[1]!).sort());
    }
  }
  return out;
}

test("场景 87：里程碑 2 的库升级到 006：新表、读模型按事件重建；CHECK 和枚举一致；trigram 自检在迁移之前、报友好的提示", async () => {
  const sc1 = await Scenario.create();
  s = sc1;
  const dotId = sc1.dotId;
  // 里程碑 2 的活动：Dot 跑一轮、改一次设置
  await sc1.tell("帮我看看项目");
  await sc1.settle();
  await sc1.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 2 } } });
  await sc1.settle();
  const realName = sc1.get("dots", dotId).name;
  const m2Snapshot = join(sc1.root, "m2-snapshot.db");
  let failedStart: unknown = null;
  let rawMigrationError = "";
  /** 启动被挡住之后，数据目录里那个真的库（不是快照）的样子。 */
  let afterFailed: { versions: number[]; m3Tables: string[]; projection: number; dotHasCompacting: boolean } | null = null;

  const s2 = await sc1.restart({
    beforeStart: (dataDir) => {
      downgradeToM2(sc1.root, dataDir, "读模型里被改过的名字");
      copyFileSync(join(dataDir, "opendots.db"), m2Snapshot);

      // ---- trigram 不可用：启动在迁移之前被自检挡住，说法友好；库还是里程碑 2 的 ----
      const restore = breakTrigram();
      try {
        try {
          createOpenDots({ dataDir, masterKeyFile: scenarioMasterKeyFile(sc1.root), port: null, logger: { info() {}, warn() {}, error() {} } });
        } catch (err) {
          failedStart = err;
        }
        // 自检挡住以后直接看数据目录里的库：没有迁移、没有新表、投影版本还是 4
        const live = openDatabase(join(dataDir, "opendots.db"), { migrate: false });
        try {
          afterFailed = {
            versions: versions(live),
            m3Tables: M3_TABLES.filter((t) => live.all("SELECT name FROM sqlite_master WHERE name = ?", t).length > 0),
            projection: live.get<{ v: number }>("SELECT schema_version AS v FROM projection_meta WHERE name = ?", PROJECTION_NAME)!.v,
            dotHasCompacting: "compacting" in (JSON.parse(live.get<{ p: string }>("SELECT payload_json AS p FROM dots WHERE dot_id = ?", dotId)!.p) as object),
          };
        } finally {
          live.close();
        }
        // 对照：不经过自检直接跑迁移，006 报的是 SQLite 的原始错误
        const copy = join(sc1.root, "m2-copy.db");
        copyFileSync(m2Snapshot, copy);
        const raw = open(copy);
        try {
          runMigrations(raw);
        } catch (err) {
          rawMigrationError = String(err);
        }
      } finally {
        restore();
      }
    },
  });
  s = s2;

  expect(failedStart).toBeInstanceOf(StartupCheckError);
  expect((failedStart as StartupCheckError).problems).toEqual(["Node 自带的 SQLite 不支持 trigram 分词，换用官方构建的 Node"]);
  expect((failedStart as Error).message).not.toContain("no such tokenizer");
  expect(rawMigrationError).toContain("no such tokenizer");
  expect(afterFailed).toEqual({ versions: [1, 2, 3, 4, 5], m3Tables: [], projection: 4, dotHasCompacting: false });
  // 快照（启动之前抄的）是同一个样子：降级本身造对了
  const m2 = open(m2Snapshot);
  expect(versions(m2)).toEqual([1, 2, 3, 4, 5]);
  for (const t of M3_TABLES) expect(m2.all("SELECT name FROM sqlite_master WHERE name = ?", t), t).toEqual([]);
  expect(m2.get<{ v: number }>("SELECT schema_version AS v FROM projection_meta WHERE name = ?", PROJECTION_NAME)!.v).toBe(4);
  const m2Dot = JSON.parse(m2.get<{ p: string }>("SELECT payload_json AS p FROM dots WHERE dot_id = ?", dotId)!.p) as Record<string, unknown>;
  expect(m2Dot).not.toHaveProperty("compacting");
  // 自检挡住时没有留下实例锁：后面的正常启动成功了（s2 已经起来）

  // ---- 升级后：006 跑了，新表都在，投影版本 5，读模型按事件重建 ----
  const db = s2.app.db;
  expect(versions(db)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36]);
  const names = db.all<{ name: string }>("SELECT name FROM sqlite_master").map((r) => r.name);
  for (const t of M3_TABLES) expect(names, t).toContain(t);
  expect(db.get<{ v: number }>("SELECT schema_version AS v FROM projection_meta WHERE name = ?", PROJECTION_NAME)!.v).toBe(PROJECTION_SCHEMA_VERSION);
  expect(s2.get("dots", dotId)).toMatchObject({ name: realName, compacting: false });
  const session = s2.get("dotSessions", s2.get("dots", dotId).currentSessionId!);
  expect(session).toMatchObject({ compactionId: null, parentSessionId: null, seedCount: 0, compactFailures: 0 });
  for (const t of s2.find("dotTurns", { dotId })) expect(t.purpose).toBe("batch");
  expect(s2.app.store.settings().memory.maxEntriesPerDot).toBe(500);
  expect(s2.app.store.settings().maxConcurrentAgents).toBe(2);

  // ---- 新表的 CHECK 和 contracts 的枚举一一对应 ----
  const checks = checksOf(db);
  const expected: Record<string, readonly string[]> = {
    "memories.status": MemoryStatus.options,
    "memories.type": MemoryType.options,
    "memory_writes.op": MemoryWriteOp.options,
    "memory_writes.by_kind": MemoryAuthor.options,
    "dot_compactions.trigger": CompactionTrigger.options,
    "dot_compactions.status": CompactionStatus.options,
  };
  for (const [k, v] of Object.entries(expected)) expect(checks.get(k), k).toEqual([...v].sort());

  // ---- 升级后的 Dot 照常能记、能搜，仓库照常提交 ----
  const created = await s2.dotTool<{ text: string }>("memory_create", {
    type: "fact",
    title: "升级之后记的",
    description: "迁移 006 之后的第一条",
    body: "全文索引用 trigram 分词。",
    reason: "试试",
  });
  const memId = /^已存为 (mem_\S+)（第 1 版）/.exec(created.text)![1]!;
  expect(s2.app.store.searchMemories(dotId, "trigram", { limit: 5 })).toMatchObject({ method: "fts", hits: [{ memory: { id: memId } }] });
  await s2.settle();
  expect(memoryGitLog(memoryRepoDir(s2, dotId))).toHaveLength(1);
  expect(repoHistoryMismatch(s2, dotId)).toBeNull();
});
