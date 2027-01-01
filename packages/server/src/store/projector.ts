// SPDX-License-Identifier: GPL-3.0-or-later
// 投影（m1-spec 5.1 的"更新投影"）：用 core 的 projectionOf 把一条事件写进读模型表，和内存读模型同一套映射。
// 读模型随时能从事件重建（D-129）：rebuildProjections 清空读模型表、按序号重放全部事件。
import type { StoredEvent } from "@opendots/contracts";
import { projectionOf, type Collection, type Entities } from "@opendots/core";
import type { Db, SqlValue } from "../db/database.ts";
import { rewriteMovedPaths } from "./path-rewrite.ts";
import { SYSTEM_STATUS_KEY } from "./sqlite-store.ts";
import { READ_MODEL_TABLES, TABLES, entityRow } from "./tables.ts";

export const PROJECTION_NAME = "read_model";
/**
 * 投影写法变了就加一，启动时发现不一致会重建。
 * 2：里程碑 2（m2-spec 7.7）。新列（dots.role、work_orders.issuer_dot_id 等）和 payload 里的新字段靠重建写上，
 * 默认值由 core/memory.ts 的 upcastEntity 补。
 * 3：004_history_indexes.sql 加的索引列（dot_turns.dot_id、work_orders.created_at、work_orders.based_on_work_order_id）靠重建写上。
 * 4：005_info_task_cost.sql 加的 info_tasks.cost_usd（日花费求和用）靠重建写上。
 * 5：里程碑 3（m3-spec 8.7）。006_memory_compaction.sql 的六张新表和 memory_fts 从事件重建；
 * Dot、DotSession、DotTurn 的新字段由 core/memory.ts 的 upcastEntity 补默认值（M3_FIELDS）。
 * 6：整体审查后 DotCompaction 加的 coveredFrom（M3_FIELDS）。读模型表里的行读回来只是 JSON.parse，不经过 upcastEntity，
 * 版本 5 的库里已有的压缩记录靠重建补上。
 * 7：里程碑 4（m4-spec 13.2）。007_agent_runtimes.sql 的 agent_runtimes 表和 agents、accounts 的新列靠重建写上；
 * 老事件（没有 runtimeId）由 core/memory.ts 的 upcastEntity 补成 rt:codex、Codex 的能力常量（M4_FIELDS）；effectiveNetwork 照 Codex 的规则
 * 算（M4_DERIVED：完全访问的为 true，其余等于 network）。
 * 8：里程碑 5（m5-spec 13.4）。009～012 的新表（scheduled_tasks、api_tokens、platform_state）和 agent_turns 的新列靠重建写上；
 * 老事件没有的新字段由 core/memory.ts 的 upcastEntity 补默认值（M5_FIELDS）。
 */
// 9：无项目 Agent 的 execution_kind 索引；历史实体由 upcastEntity 补 workspace 目标。
// 10：Skill/模型资料和持久工作流、产物；旧 Dot/任务单策略由 upcastEntity 补默认值。
// 11：里程碑 7（m7-spec 12.5）。015_machines.sql 的 machines 表、各表的 machine_id 列靠重建写上；老事件由 upcastEntity 补
// machineId: null、hostMachineIds: []、remote: null（M7_FIELDS）。实例编号（platform_state 的 remote_instance）按 remote.instance_created 重放，不变。
// 12：内置轻量助手（D-356～D-363）。016_builtin_runtime.sql 给 agent_runtimes 放开 kind='builtin' 并加 builtin_json；老事件由 upcastEntity 补 builtin: null。
// 13：Antigravity（018_antigravity_runtime.sql）；老 runtime 事件补 antigravity: null。
export const PROJECTION_SCHEMA_VERSION = 13;

export type ProjectableEvent = Pick<StoredEvent, "sequence" | "occurredAt" | "body">;

export class Projector {
  readonly db: Db;
  private agentPayloadSql?: string;
  private readonly upsertSql = new Map<Collection, { sql: string; cols: string[] }>();

  constructor(db: Db) {
    this.db = db;
  }

  /** 应用一条已入库的事件。调用方负责事务。 */
  apply(e: ProjectableEvent, options: { payloadJson?: string; advanceCursor?: boolean } = {}): void {
    const p = projectionOf(e.body);
    switch (p.kind) {
      case "upsert":
        // Old snapshots may be upcast. Only an unchanged entity can reuse the
        // validated/redacted payload just serialized for the event journal.
        this.upsert(p.collection, p.entity, p.entity === e.body.payload ? options.payloadJson : undefined);
        break;
      case "exclude_message":
        this.db.run("UPDATE dot_messages SET excluded = 1 WHERE dot_session_id = ? AND ordinal = ?", p.sessionId, p.ordinal);
        break;
      case "settings":
        this.db.run("DELETE FROM settings WHERE substr(key, 1, 1) <> '$'");
        for (const [k, v] of Object.entries(p.settings)) {
          if (v === undefined) continue;
          this.db.run("INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)", k, JSON.stringify(v), e.occurredAt);
        }
        break;
      case "system":
        this.db.run(
          "INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?) " +
            "ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
          SYSTEM_STATUS_KEY,
          JSON.stringify(p.system),
          e.occurredAt,
        );
        break;
      case "conflicts":
        for (const x of p.conflicts) {
          this.db.run(
            "INSERT OR IGNORE INTO conflict_reports (project_id, branch_a, branch_b, fingerprint, reported_at) VALUES (?, ?, ?, ?, ?)",
            p.projectId,
            x.branchA,
            x.branchB,
            x.fingerprint,
            e.occurredAt,
          );
        }
        break;
      case "secret":
        if (p.deleted) {
          this.db.run("DELETE FROM secrets WHERE secret_id = ?", p.name);
        } else if (p.ciphertext !== null && p.nonce !== null) {
          this.db.run(
            "INSERT INTO secrets (secret_id, ciphertext, nonce, updated_at) VALUES (?, ?, ?, ?) " +
              "ON CONFLICT (secret_id) DO UPDATE SET ciphertext = excluded.ciphertext, nonce = excluded.nonce, updated_at = excluded.updated_at",
            p.name,
            Buffer.from(p.ciphertext, "base64"),
            Buffer.from(p.nonce, "base64"),
            e.occurredAt,
          );
        }
        break;
      case "delete": {
        const spec = TABLES[p.collection];
        this.db.run(`DELETE FROM ${spec.table} WHERE ${spec.pk[0]} = ?`, p.id);
        break;
      }
      case "platform_state":
        // keepExisting（实例编号，m7-spec 3.4）：只认第一条，已有这一行就不改。
        this.db.run(
          "INSERT INTO platform_state (key, value_json, updated_at) VALUES (?, ?, ?) " +
            (p.keepExisting
              ? "ON CONFLICT (key) DO NOTHING"
              : "ON CONFLICT (key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at"),
          p.key,
          JSON.stringify(p.value),
          e.occurredAt,
        );
        break;
      case "data_dir_moved":
        rewriteMovedPaths(this.db, { moveId: p.moveId, from: p.from, to: p.to });
        break;
      case "none":
        break;
    }
    // CommandBus advances once at the last event of its current transaction.
    // Standalone projection and replay keep the per-event default. All source
    // events and projections still become durable together before publication.
    if (options.advanceCursor === false) return;
    this.db.run(
      "INSERT INTO projection_meta (name, schema_version, last_sequence) VALUES (?, ?, ?) " +
        "ON CONFLICT (name) DO UPDATE SET schema_version = excluded.schema_version, last_sequence = excluded.last_sequence",
      PROJECTION_NAME,
      PROJECTION_SCHEMA_VERSION,
      e.sequence,
    );
  }

  /** 按主键覆盖写入一个实体快照，同时填好索引列。 */
  upsert<C extends Collection>(c: C, entity: Entities[C], payloadJson?: string): void {
    const spec = TABLES[c];
    let stmt = this.upsertSql.get(c);
    if (!stmt) {
      const cols = [...Object.keys(spec.columns), ...(spec.payload ? ["payload_json"] : [])];
      const sets = cols.filter((x) => !spec.pk.includes(x)).map((x) => `${x} = excluded.${x}`);
      const sql =
        `INSERT INTO ${spec.table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")}) ` +
        `ON CONFLICT (${spec.pk.join(", ")}) DO UPDATE SET ${sets.join(", ")}`;
      stmt = { sql, cols };
      this.upsertSql.set(c, stmt);
    }
    const row = entityRow(spec, entity, payloadJson);
    // Patrol snapshots change just the mark on many existing Agents. Only
    // skip secondary-index maintenance if every mapped column (including
    // nullable ones) is already identical. Keep the complete event and JSON.
    if (c === "agents" && (entity as Entities["agents"]).patrolMark) {
      this.agentPayloadSql ??= "UPDATE agents SET payload_json=? WHERE " +
        Object.keys(spec.columns).map(column => column + " IS ?").join(" AND ");
      if (this.db.run(this.agentPayloadSql, row.payload_json!, ...Object.keys(spec.columns).map(k => row[k]!)).changes === 1) return;
    }
    this.db.run(stmt.sql, ...stmt.cols.map((x) => row[x] as SqlValue));
    if (c === "dots") {
      const dot = entity as Entities["dots"];
      this.db.run("DELETE FROM dot_projects WHERE dot_id = ?", dot.id);
      for (const pid of new Set(dot.projectIds)) this.db.run("INSERT INTO dot_projects (dot_id, project_id) VALUES (?, ?)", dot.id, pid);
    }
    if (c === "memories") this.syncMemoryFts(entity as Entities["memories"]);
  }

  /**
   * 记忆全文索引（m3-spec 4.1）：写 memories 时同步 memory_fts，只放 live 的。
   * FTS5 只按 rowid 和 MATCH 查得快，所以按 memory_fts_rows 里记的 rowid 删掉旧的一行、去掉映射；live 的再插入，记下新的 rowid。
   * 清除泄露改写 memories 时也走这里（secrets/purge.ts），索引的行随之换成脱敏后的内容。
   */
  private syncMemoryFts(m: Entities["memories"]): void {
    const old = this.db.get<{ fts_rowid: number }>("SELECT fts_rowid FROM memory_fts_rows WHERE memory_id = ?", m.id);
    if (old) {
      this.db.run("DELETE FROM memory_fts WHERE rowid = ?", Number(old.fts_rowid));
      this.db.run("DELETE FROM memory_fts_rows WHERE memory_id = ?", m.id);
    }
    if (m.status !== "live") return;
    const r = this.db.run(
      "INSERT INTO memory_fts (memory_id, dot_id, title, description, body) VALUES (?, ?, ?, ?, ?)",
      m.id,
      m.dotId,
      m.title,
      m.description,
      m.body,
    );
    this.db.run("INSERT INTO memory_fts_rows (memory_id, fts_rowid) VALUES (?, ?)", m.id, r.lastInsertRowid);
  }
}

/** 清空读模型表，按序号重放全部事件（D-129）。返回重放的事件数。 */
export function rebuildProjections(db: Db): number {
  const projector = new Projector(db);
  return db.tx(() => {
    for (const t of READ_MODEL_TABLES) db.exec(`DELETE FROM ${t}`);
    let n = 0;
    const it = db.raw.prepare("SELECT sequence, event_type, occurred_at, payload_json FROM events ORDER BY sequence").iterate();
    for (const r of it) {
      projector.apply({
        sequence: Number(r.sequence),
        occurredAt: String(r.occurred_at),
        body: { type: String(r.event_type), payload: JSON.parse(String(r.payload_json)) } as StoredEvent["body"],
      });
      n++;
    }
    db.run(
      "INSERT INTO projection_meta (name, schema_version, last_sequence) VALUES (?, ?, ?) " +
        "ON CONFLICT (name) DO UPDATE SET schema_version = excluded.schema_version, last_sequence = excluded.last_sequence",
      PROJECTION_NAME,
      PROJECTION_SCHEMA_VERSION,
      Number(db.get<{ s: number }>("SELECT COALESCE(MAX(sequence), 0) AS s FROM events")?.s ?? 0),
    );
    return n;
  });
}

export function projectionMeta(db: Db): { schemaVersion: number; lastSequence: number } | null {
  const r = db.get<{ schema_version: number; last_sequence: number }>(
    "SELECT schema_version, last_sequence FROM projection_meta WHERE name = ?",
    PROJECTION_NAME,
  );
  return r ? { schemaVersion: Number(r.schema_version), lastSequence: Number(r.last_sequence) } : null;
}

/** 启动时调用：投影版本不对或者落后于事件，就重建。返回是否重建了。 */
export function ensureProjections(db: Db): boolean {
  const meta = projectionMeta(db);
  const last = Number(db.get<{ s: number }>("SELECT COALESCE(MAX(sequence), 0) AS s FROM events")?.s ?? 0);
  if (meta && meta.schemaVersion === PROJECTION_SCHEMA_VERSION && meta.lastSequence === last) return false;
  rebuildProjections(db);
  return true;
}
