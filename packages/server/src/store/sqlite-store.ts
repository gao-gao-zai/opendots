// SPDX-License-Identifier: GPL-3.0-or-later
// SQLite 读模型（m1-spec 5.7）：实现 core 的 StateView（决策函数在 BEGIN IMMEDIATE 里读它）和 server 的 ReadStore。
import {
  DEFAULT_SETTINGS,
  Settings,
  type DotMessage,
  type EffectBody,
  type EffectRecord,
  type EventBody,
  type Item,
  type StoredEvent,
  type SystemStatus,
} from "@opendots/contracts";
import type { Collection, EffectWhere, Entities, FindOptions, SumField, Where } from "@opendots/core";
import type { Db, Row } from "../db/database.ts";
import type { MemorySearchOptions, MemorySearchResult, ReadStore, Receipt } from "../types.ts";
import { TABLES } from "./tables.ts";
import { countSql, findSql, sumSql } from "./where.ts";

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
  readonly db: Db;
  private settingsCache: { raw: string; value: Settings } | null = null;

  constructor(db: Db) {
    this.db = db;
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

  find<C extends Collection>(c: C, where: Where<Entities[C]>, opts?: FindOptions<Entities[C]>): Entities[C][] {
    const spec = TABLES[c];
    const q = findSql(spec, where as Record<string, unknown>, opts as FindOptions<unknown> | undefined);
    return this.db.all(q.sql, ...q.params).map((r) => spec.fromRow(r) as Entities[C]);
  }

  count<C extends Collection>(c: C, where: Where<Entities[C]>): number {
    const q = countSql(TABLES[c], where as Record<string, unknown>);
    return Number(this.db.get<{ n: number }>(q.sql, ...q.params)?.n ?? 0);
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

  /** 记忆搜索（m3-spec 4.2）。TODO(B 块)：FTS5 和逐条扫描；第 0 步只占位。 */
  searchMemories(_dotId: string, _query: string, _opts: MemorySearchOptions): MemorySearchResult {
    throw new Error("未实现（里程碑 3 第 1 步）：searchMemories");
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
