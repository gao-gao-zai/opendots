// SPDX-License-Identifier: GPL-3.0-or-later
// effects 表（m1-spec 5.7）。写入、取消、"已被停止"标记由总线在提交事务里写；其余状态变化只由执行器写。
import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { EffectBody, EffectRecord } from "@opendots/contracts";

export type EffectFinalStatus = "succeeded" | "failed" | "cancelled";

/** 执行器对 effects 表的读写。 */
export interface EffectStore {
  /** 还没结束的动作（pending、running），按 created_at、rowid 排序。 */
  listOpen(): EffectRecord[];
  get(effectId: string): EffectRecord | null;
  /** pending → running，attempt_count 加一，返回更新后的记录；已经不是 pending 的返回 null。 */
  claim(effectId: string, now: string): EffectRecord | null;
  /**
   * running → pending：退避重试，或者重启后重新排队。refundAttempt：退回 claim 时加的那次尝试
   * （机器连不上，m7-spec 4.8：不算尝试次数）。
   */
  requeue(effectId: string, availableAt: string, lastError: string | null, now: string, opts?: RequeueOptions): void;
  /** 还在 pending、availableAt 晚于 availableAt 的提到 availableAt（机器连上，m7-spec 4.8）。返回改了没有。 */
  bringForward(effectId: string, availableAt: string, now: string): boolean;
  /** pending / running → 结束。已经结束的（比如被总线取消）不动。 */
  finish(effectId: string, status: EffectFinalStatus, lastError: string | null, now: string): void;
}

export interface RequeueOptions {
  /** 退回这次认领加的尝试次数（不低于 0）。 */
  refundAttempt?: boolean;
}

/** 总线插入一条动作时的字段（5.1 的事务里写入）。 */
export interface EffectInsert {
  effectId: string;
  commandId: string;
  queueKey: string;
  body: EffectBody;
  availableAt: string;
  createdAt: string;
}

interface EffectRow {
  effect_id: string;
  command_id: string;
  queue_key: string;
  effect_type: string;
  payload_json: string;
  status: EffectRecord["status"];
  attempt_count: number;
  stop_requested: number;
  available_at: string;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

/** payload_json 存的是 body.payload；兼容整条 body 的写法。 */
function decodeBody(type: string, json: string): EffectBody {
  const parsed = JSON.parse(json) as unknown;
  if (parsed && typeof parsed === "object" && (parsed as { type?: unknown }).type === type && "payload" in parsed) {
    return parsed as EffectBody;
  }
  return { type, payload: parsed } as EffectBody;
}

function toRecord(r: EffectRow): EffectRecord {
  return {
    effectId: r.effect_id,
    commandId: r.command_id,
    queueKey: r.queue_key,
    body: decodeBody(r.effect_type, r.payload_json),
    status: r.status,
    attemptCount: Number(r.attempt_count),
    stopRequested: Number(r.stop_requested) === 1,
    availableAt: r.available_at,
    lastError: r.last_error,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    completedAt: r.completed_at,
  };
}

/** node:sqlite 上的实现。语句在第一次用到时预编译，所以可以在迁移之前构造。 */
export class SqliteEffectStore implements EffectStore {
  private readonly db: DatabaseSync;
  private readonly cache = new Map<string, StatementSync>();

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  private stmt(sql: string): StatementSync {
    let s = this.cache.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.cache.set(sql, s);
    }
    return s;
  }

  listOpen(): EffectRecord[] {
    const rows = this.stmt(
      "SELECT * FROM effects WHERE status IN ('pending','running') ORDER BY created_at, rowid",
    ).all() as unknown as EffectRow[];
    return rows.map(toRecord);
  }

  get(effectId: string): EffectRecord | null {
    const row = this.stmt("SELECT * FROM effects WHERE effect_id = ?").get(effectId) as unknown as EffectRow | undefined;
    return row ? toRecord(row) : null;
  }

  claim(effectId: string, now: string): EffectRecord | null {
    const res = this.stmt(
      "UPDATE effects SET status = 'running', attempt_count = attempt_count + 1, updated_at = ? WHERE effect_id = ? AND status = 'pending'",
    ).run(now, effectId);
    return Number(res.changes) === 1 ? this.get(effectId) : null;
  }

  requeue(effectId: string, availableAt: string, lastError: string | null, now: string, opts: RequeueOptions = {}): void {
    const refund = opts.refundAttempt ? 1 : 0;
    this.stmt(
      "UPDATE effects SET status = 'pending', attempt_count = MAX(attempt_count - ?, 0), available_at = ?, last_error = ?, updated_at = ? WHERE effect_id = ? AND status = 'running'",
    ).run(refund, availableAt, lastError, now, effectId);
  }

  bringForward(effectId: string, availableAt: string, now: string): boolean {
    const res = this.stmt(
      "UPDATE effects SET available_at = ?, updated_at = ? WHERE effect_id = ? AND status = 'pending' AND available_at > ?",
    ).run(availableAt, now, effectId, availableAt);
    return Number(res.changes) === 1;
  }

  finish(effectId: string, status: EffectFinalStatus, lastError: string | null, now: string): void {
    this.stmt(
      "UPDATE effects SET status = ?, last_error = COALESCE(?, last_error), updated_at = ?, completed_at = ? WHERE effect_id = ? AND status IN ('pending','running')",
    ).run(status, lastError, now, now, effectId);
  }

  // ---- 下面几个是总线那一侧的写法，和 5.1 的事务一致；测试和对账也用。 ----

  insert(e: EffectInsert): void {
    this.stmt(
      `INSERT INTO effects (effect_id, command_id, queue_key, effect_type, payload_json, status, attempt_count, stop_requested, available_at, last_error, created_at, updated_at, completed_at)
       VALUES (?, ?, ?, ?, ?, 'pending', 0, 0, ?, NULL, ?, ?, NULL)`,
    ).run(e.effectId, e.commandId, e.queueKey, e.body.type, JSON.stringify(e.body.payload), e.availableAt, e.createdAt, e.createdAt);
  }

  /** cancelEffects：只取消还没执行的（4.5、5.1）。 */
  cancelPending(effectIds: readonly string[], now: string): void {
    const s = this.stmt(
      "UPDATE effects SET status = 'cancelled', updated_at = ?, completed_at = ? WHERE effect_id = ? AND status = 'pending'",
    );
    for (const id of effectIds) s.run(now, now, id);
  }

  /** 正在执行的标为"已被停止"（4.5）。 */
  requestStop(effectIds: readonly string[], now: string): void {
    const s = this.stmt(
      "UPDATE effects SET stop_requested = 1, updated_at = ? WHERE effect_id = ? AND status IN ('pending','running')",
    );
    for (const id of effectIds) s.run(now, id);
  }
}
