// SPDX-License-Identifier: GPL-3.0-or-later
// SQLite 读模型（m1-spec 5.7）：实现 core 的 StateView（决策函数在 BEGIN IMMEDIATE 里读它）和 server 的 ReadStore。
import {
  AGENT_RESUMABLE_IDLE,
  DEFAULT_SETTINGS,
  Settings,
  type DotMessage,
  type EffectBody,
  type EffectRecord,
  type EventBody,
  type Item,
  type Memory,
  type StoredEvent,
  type SystemStatus,
} from "@opendots/contracts";
import type { Collection, EffectWhere, Entities, FindOptions, PlatformState, PlatformStateKey, SumField, Where, WorkOrderIndexEntry } from "@opendots/core";
import type { Db, Row } from "../db/database.ts";
import { SCAN_MAX, canUseFts, ftsQuery, memorySnippet, scanMemories, searchTerms } from "../memory/search.ts";
import type { DotCommandRecord, MemorySearchOptions, MemorySearchResult, ReadStore, Receipt } from "../types.ts";
import { TABLES } from "./tables.ts";
import { ORDER_READ_SPEC } from "./work-order-read-model.ts";
import { countSql, findSql, sumSql, whereSql } from "./where.ts";
import { readWorkOrderSummary, readGoalWorkOrders, type SummaryInput } from "./work-order-summary.ts";
import { readWorkOrderBoard, type WorkOrderBoardInput } from "./work-order-board.ts";
import { readWatchdogWorkOrders, readWatchdogWorkOrderCosts, readWatchdogWorkOrderLastId, readWatchdogPendingRequests, readWatchdogScanLastId, readWatchdogAgentPage, readWatchdogRequestPage } from "./watchdog-read.ts";
import type { WatchdogAgent, WatchdogPageOptions } from "../watchdog/view.ts";

/** settings 表里的保留键（以 $ 开头，不属于 Settings）。 */
export const SYSTEM_STATUS_KEY = "$system";

const EVENT_COLUMNS =
  "sequence, event_id, stream_kind, stream_id, stream_version, event_type, command_id, occurred_at, payload_json";

export function rowToEvent(r: Row): StoredEvent {
  return {
    sequence: Number(r.sequence),
    eventId: String(r.event_id),
    streamKind: String(r.stream_kind) as StoredEvent["streamKind"],
    streamId: String(r.stream_id),
    streamVersion: Number(r.stream_version),
    commandId: r.command_id === null || r.command_id === undefined ? null : String(r.command_id),
    occurredAt: String(r.occurred_at),
    body: { type: String(r.event_type), payload: JSON.parse(String(r.payload_json)) } as EventBody,
  };
}

export function rowToEffect(r: Row): EffectRecord {
  const str = (v: unknown) => (v === null || v === undefined ? null : String(v));
  return {
    effectId: String(r.effect_id),
    commandId: String(r.command_id),
    queueKey: String(r.queue_key),
    body: { type: String(r.effect_type), payload: JSON.parse(String(r.payload_json)) } as EffectBody,
    status: String(r.status) as EffectRecord["status"],
    attemptCount: Number(r.attempt_count),
    stopRequested: Number(r.stop_requested) === 1,
    availableAt: String(r.available_at),
    lastError: str(r.last_error),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
    completedAt: str(r.completed_at),
  };
}

export class SqliteStore implements ReadStore {
  permitCurrent?: (commandId: string, dotId: string) => boolean;
  readonly db: Db;
  private settingsCache: { raw: string; value: Settings } | null = null;

  constructor(db: Db) {
    this.db = db;
    db.raw.function("opendots_summary_lower", { deterministic: true, directOnly: true }, value => typeof value === "string" ? value.toLowerCase() : "");
  }

  get<C extends Collection>(c: C, id: string): Entities[C] | null {
    const spec = TABLES[c];
    let row: Row | undefined;
    if (c === "dotMessages") {
      const i = id.lastIndexOf(":");
      const ordinal = Number(id.slice(i + 1));
      if (i <= 0 || !Number.isInteger(ordinal)) return null;
      row = this.db.get(
        `SELECT ${spec.select} FROM ${spec.from} WHERE t.dot_session_id = ? AND t.ordinal = ?`,
        id.slice(0, i),
        ordinal,
      );
    } else {
      row = this.db.get(`SELECT ${spec.select} FROM ${spec.from} WHERE t.${spec.pk[0]} = ?`, id);
    }
    return row ? (spec.fromRow(row) as Entities[C]) : null;
  }

  pendingRestingAgents(): Entities["agents"][] {
    const spec = TABLES.agents;
    return this.db.all(
      `SELECT ${spec.select} FROM ${spec.from} WHERE t.status IN (SELECT value FROM json_each(?)) ` +
      "AND (json_array_length(t.payload_json,'$.pendingAnswerRequestIds')>0 OR json_array_length(t.payload_json,'$.outbox')>0) ORDER BY t.agent_id",
      JSON.stringify(AGENT_RESUMABLE_IDLE),
    ).map(row => spec.fromRow(row) as Entities["agents"]);
  }

  pendingSteerIds(): string[] {
    // Matches the partial index in 032. Eligibility is still decided by core.
    return this.db.all<{ agent_id: string }>(
      "SELECT agent_id FROM agents INDEXED BY agents_pending_steer WHERE status='running' AND json_extract(payload_json,'$.sessionLoaded')=1 " +
      "AND (json_array_length(payload_json,'$.pendingAnswerRequestIds')>0 OR json_array_length(payload_json,'$.outbox')>0) ORDER BY agent_id",
    ).map(row => row.agent_id);
  }

  find<C extends Collection>(c: C, where: Where<Entities[C]>, opts?: FindOptions<Entities[C]>): Entities[C][] {
    const spec = TABLES[c];
    const q = findSql(spec, where as Record<string, unknown>, opts as FindOptions<unknown> | undefined);
    return this.db.all(q.sql, ...q.params).map((r) => {
      const entity = spec.fromRow(r) as Entities[C];
      // 机器人可用这次查询建立按钮。即便投影损坏也不能把另一张单的正文当成该主键的快照。
      if (c === "workOrders" && (entity as Entities["workOrders"]).id !== r.work_order_id)
        throw new Error("任务单投影主键与正文不一致");
      return entity;
    });
  }

  count<C extends Collection>(c: C, where: Where<Entities[C]>): number {
    const q = countSql(TABLES[c], where as Record<string, unknown>);
    return Number(this.db.get<{ n: number }>(q.sql, ...q.params)?.n ?? 0);
  }

  workOrderIndex(where: Where<Entities["workOrders"]>): WorkOrderIndexEntry[] {
    // Preserve the generic StateView contract for uncommon body-field predicates.
    // Application index reads use only these mapped columns and never read bodies.
    const scalar = Object.keys(where).every(field => field in ORDER_READ_SPEC.fields);
    const q = whereSql(scalar ? ORDER_READ_SPEC : TABLES.workOrders, where);
    return this.db.all<WorkOrderIndexEntry>(
      `SELECT t.work_order_id AS id, ${scalar ? "t.title" : "json_extract(t.payload_json, '$.title')"} AS title, t.created_at AS createdAt ` +
      `FROM ${scalar ? "all_order_summaries" : "work_orders"} t${q.sql} ORDER BY t.work_order_id`, ...q.params);
  }

  workOrderSummary(input: SummaryInput) { return readWorkOrderSummary(this.db, input); }

  goalWorkOrders(goalId: string) { return readGoalWorkOrders(this.db, goalId); }

  workOrderBoard(input: WorkOrderBoardInput) {
    return readWorkOrderBoard(this.db, input);
  }

  watchdogScanLastId(collection: "agents" | "requests") { return readWatchdogScanLastId(this.db, collection); }

  watchdogAgentPage(statuses: readonly WatchdogAgent["status"][], options: WatchdogPageOptions, dotId?: string) {
    return readWatchdogAgentPage(this.db, statuses, options, dotId);
  }

  watchdogRequestPage(kind: "agent_approval" | "agent_question", createdThrough: string, options: WatchdogPageOptions) {
    return readWatchdogRequestPage(this.db, kind, createdThrough, options);
  }

  watchdogWorkOrders(options?: { afterId?: string; throughId?: string; limit?: number }) { return readWatchdogWorkOrders(this.db, options); }

  watchdogWorkOrderLastId() { return readWatchdogWorkOrderLastId(this.db); }

  watchdogWorkOrderCosts(ids: readonly string[]) { return readWatchdogWorkOrderCosts(this.db, ids); }

  watchdogPendingRequests(kind: "agent_approval" | "agent_question", createdThrough: string) {
    return readWatchdogPendingRequests(this.db, kind, createdThrough);
  }

  sum<C extends Collection>(c: C, field: SumField<Entities[C]>, where: Where<Entities[C]>): number {
    const q = sumSql(TABLES[c], field as string, where as Record<string, unknown>);
    return Number(this.db.get<{ s: number }>(q.sql, ...q.params)?.s ?? 0);
  }

  /** 设置按顶层键一行存放；用 contracts 的 Settings 解析，缺的补默认值。 */
  settings(): Settings {
    const rows = this.db.all<{ key: string; value_json: string }>(
      "SELECT key, value_json FROM settings WHERE substr(key, 1, 1) <> '$' ORDER BY key",
    );
    if (rows.length === 0) return DEFAULT_SETTINGS;
    const raw = rows.map((r) => `${r.key}=${r.value_json}`).join("\n");
    if (this.settingsCache?.raw === raw) return this.settingsCache.value;
    const obj: Record<string, unknown> = {};
    for (const r of rows) obj[r.key] = JSON.parse(r.value_json);
    const parsed = Settings.safeParse(obj);
    const value = parsed.success ? parsed.data : DEFAULT_SETTINGS;
    this.settingsCache = { raw, value };
    return value;
  }

  system(): SystemStatus | null {
    const r = this.db.get<{ value_json: string }>("SELECT value_json FROM settings WHERE key = ?", SYSTEM_STATUS_KEY);
    return r ? (JSON.parse(r.value_json) as SystemStatus) : null;
  }

  /** 默认只返回 pending 和 running 的，按写入顺序。 */
  effects(where: EffectWhere): EffectRecord[] {
    const statuses = where.status ?? ["pending", "running"];
    let sql = "SELECT * FROM effects WHERE status IN (SELECT value FROM json_each(?))";
    const params: (string | number)[] = [JSON.stringify(statuses)];
    if (where.effectId !== undefined) {
      sql += " AND effect_id = ?";
      params.push(where.effectId);
    }
    if (where.queueKey !== undefined) {
      sql += " AND queue_key = ?";
      params.push(where.queueKey);
    }
    if (where.type) {
      sql += " AND effect_type IN (SELECT value FROM json_each(?))";
      params.push(JSON.stringify(where.type));
    }
    return this.db.all(`${sql} ORDER BY rowid`, ...params).map(rowToEffect);
  }

  /** 单个动作（执行器用）。 */
  effect(effectId: string): EffectRecord | null {
    const r = this.db.get("SELECT * FROM effects WHERE effect_id = ?", effectId);
    return r ? rowToEffect(r) : null;
  }

  conflictReported(projectId: string, branchA: string, branchB: string, fingerprint: string): boolean {
    return (
      this.db.get(
        "SELECT 1 AS x FROM conflict_reports WHERE project_id = ? AND branch_a = ? AND branch_b = ? AND fingerprint = ?",
        projectId,
        branchA,
        branchB,
        fingerprint,
      ) !== undefined
    );
  }

  lastSequence(): number {
    return Number(this.db.get<{ s: number }>("SELECT COALESCE(MAX(sequence), 0) AS s FROM events")?.s ?? 0);
  }

  secretNames(): string[] {
    return this.db.all<{ secret_id: string }>("SELECT secret_id FROM secrets ORDER BY secret_id").map((r) => r.secret_id);
  }

  /** platform_state 表的一行（m5-spec 13.4）。 */
  platformState<K extends PlatformStateKey>(key: K): PlatformState[K] | null {
    const r = this.db.get<{ value_json: string }>("SELECT value_json FROM platform_state WHERE key = ?", key);
    return r ? (JSON.parse(r.value_json) as PlatformState[K]) : null;
  }

  receipt(commandId: string): Receipt | null {
    const r = this.db.get("SELECT * FROM command_receipts WHERE command_id = ?", commandId);
    if (!r) return null;
    return {
      commandId: String(r.command_id),
      commandType: String(r.command_type),
      status: String(r.status) as Receipt["status"],
      resultSequence: r.result_sequence === null || r.result_sequence === undefined ? null : Number(r.result_sequence),
      result: r.result_json === null || r.result_json === undefined ? null : JSON.parse(String(r.result_json)),
      error: r.error === null || r.error === undefined ? null : String(r.error),
    };
  }

  /**
   * 一个 Dot 会话 since 及以后被接受的命令（m5-spec 2.10 中断后补说明），按接受的先后。按编号范围查回执，走主键：
   * `;` 紧跟在 `:` 后面，`[cmd:dot:<会话>:, cmd:dot:<会话>;)` 正好是这个前缀。
   */
  dotCommands(sessionId: string, since: string): DotCommandRecord[] {
    return this.db
      .all<{ command_id: string; command_type: string; result_json: string | null; accepted_at: string }>(
        "SELECT command_id, command_type, result_json, accepted_at FROM command_receipts " +
          "WHERE command_id >= ? AND command_id < ? AND status = 'accepted' AND accepted_at >= ? ORDER BY accepted_at, command_id",
        `cmd:dot:${sessionId}:`,
        `cmd:dot:${sessionId};`,
        since,
      )
      .map((r) => ({
        commandId: r.command_id,
        commandType: r.command_type,
        result: r.result_json === null ? null : JSON.parse(r.result_json),
        acceptedAt: r.accepted_at,
      }));
  }

  eventsAfter(after: number, limit: number, streams?: { kind: string; id: string }[]): StoredEvent[] {
    if (streams && streams.length > 0) {
      return this.db
        .all(
          `SELECT ${EVENT_COLUMNS} FROM events WHERE sequence > ? AND (stream_kind, stream_id) IN ` +
            "(SELECT json_extract(value, '$.kind'), json_extract(value, '$.id') FROM json_each(?)) ORDER BY sequence LIMIT ?",
          after,
          JSON.stringify(streams.map((s) => ({ kind: s.kind, id: s.id }))),
          limit,
        )
        .map(rowToEvent);
    }
    return this.db.all(`SELECT ${EVENT_COLUMNS} FROM events WHERE sequence > ? ORDER BY sequence LIMIT ?`, after, limit).map(rowToEvent);
  }

  /**
   * 在一个 Dot 自己的 live 记忆里搜索（m3-spec 4.2）。查询词按空白切开（最多 8 个、每个 ≤ 64 字）：
   * 都 ≥ 3 个字时用 FTS5（每个词一个加引号的短语，AND 连起来，按 bm25 排）；有更短的词时逐条扫描（按更新时间倒序）。
   * 片段在 JS 里截（memory/search.ts），不用 FTS5 的 snippet()。
   */
  searchMemories(dotId: string, query: string, opts: MemorySearchOptions): MemorySearchResult {
    const terms = searchTerms(query);
    const limit = Math.max(0, Math.floor(opts.limit));
    const scan = (): MemorySearchResult => {
      const live = this.find("memories", { dotId, status: "live", ...(opts.type ? { type: opts.type } : {}) }, { orderBy: "updatedAt", desc: true, limit: SCAN_MAX });
      return { hits: scanMemories(live, terms, { ...opts, limit }), method: "scan" };
    };
    if (!canUseFts(terms)) return scan();
    if (terms.length === 0 || limit === 0) return { hits: [], method: "fts" };
    const spec = TABLES.memories;
    let rows: Row[];
    try {
      rows = this.db.all(
        `SELECT ${spec.select} FROM memory_fts f JOIN ${spec.from} ON t.memory_id = f.memory_id ` +
          "WHERE memory_fts MATCH ? AND f.dot_id = ? AND t.dot_id = ? AND t.status = 'live'" +
          (opts.type ? " AND t.type = ?" : "") +
          " ORDER BY bm25(memory_fts), t.memory_id LIMIT ?",
        ftsQuery(terms),
        dotId,
        dotId,
        ...(opts.type ? [opts.type] : []),
        limit,
      );
    } catch {
      // 兜底：FTS5 的查询语法还有没想到的写法报错时，退回逐条扫描（结果的格式一样，method 写 scan），不把 SQLite 的错误抛给工具。
      return scan();
    }
    const hits = rows.map((r) => {
      const memory = spec.fromRow(r) as Memory;
      return { memory, snippet: memorySnippet(memory, terms) };
    });
    return { hits, method: "fts" };
  }

  dotMessages(sessionId: string, after: number, limit: number): DotMessage[] {
    const spec = TABLES.dotMessages;
    return this.db
      .all(`SELECT ${spec.select} FROM ${spec.from} WHERE t.dot_session_id = ? AND t.ordinal > ? ORDER BY t.ordinal LIMIT ?`, sessionId, after, limit)
      .map((r) => spec.fromRow(r) as DotMessage);
  }

  items(agentId: string, after: number, limit: number): Item[] {
    const spec = TABLES.items;
    return this.db
      .all(`SELECT ${spec.select} FROM ${spec.from} WHERE t.agent_id = ? AND t.ordinal > ? ORDER BY t.ordinal LIMIT ?`, agentId, after, limit)
      .map((r) => spec.fromRow(r) as Item);
  }
}
