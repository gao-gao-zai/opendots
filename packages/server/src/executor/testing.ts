// SPDX-License-Identifier: GPL-3.0-or-later
// 测试用的假时间、假命令入口和 effects 表。只给测试用，不在运行时引用。
import { DatabaseSync } from "node:sqlite";
import type { Command, CommandOutcome, CommandType } from "@opendots/contracts";
import type { Clock, CommandSink } from "../types.ts";
import type { Scheduler, TimerHandle } from "./scheduler.ts";
import { SqliteEffectStore } from "./store.ts";

/** 让出一次事件循环：已经排队的微任务（包括它们接着排的）都跑完。不依赖真实时间。 */
export function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** 假时间：既是时钟也是定时器。advance() 按顺序触发到点的定时器。 */
export class FakeTime implements Clock, Scheduler {
  private ms: number;
  private seq = 0;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();

  constructor(start: string | number = "2026-01-01T00:00:00.000Z") {
    this.ms = typeof start === "number" ? start : Date.parse(start);
  }

  now(): string {
    return new Date(this.ms).toISOString();
  }

  nowMs(): number {
    return this.ms;
  }

  setTimeout(fn: () => void, ms: number): TimerHandle {
    const id = ++this.seq;
    this.timers.set(id, { at: this.ms + Math.max(0, ms), fn });
    return id;
  }

  clearTimeout(handle: TimerHandle): void {
    this.timers.delete(handle as number);
  }

  /** 还挂着的定时器个数。 */
  pending(): number {
    return this.timers.size;
  }

  /** 最早的定时器到点时间。 */
  nextAt(): number | null {
    let best: number | null = null;
    for (const t of this.timers.values()) if (best === null || t.at < best) best = t.at;
    return best;
  }

  /** 时间往前走 ms 毫秒；每触发一个定时器让出一次，让它引起的异步工作跑完。 */
  async advance(ms: number): Promise<void> {
    const target = this.ms + ms;
    for (;;) {
      let pick: { id: number; at: number; fn: () => void } | null = null;
      for (const [id, t] of this.timers) {
        if (t.at <= target && (pick === null || t.at < pick.at || (t.at === pick.at && id < pick.id))) pick = { id, ...t };
      }
      if (!pick) break;
      this.timers.delete(pick.id);
      this.ms = Math.max(this.ms, pick.at);
      pick.fn();
      await flush();
    }
    this.ms = target;
    await flush();
  }

  /** 直接改时间，不触发定时器。 */
  set(at: string | number): void {
    this.ms = typeof at === "number" ? at : Date.parse(at);
  }
}

/** 记下提交的命令；同一编号再来按去重返回。onSubmit 可以抛错或改行为。 */
export class FakeSink implements CommandSink {
  readonly commands: Command[] = [];
  onSubmit: ((cmd: Command) => void | CommandOutcome | Promise<void | CommandOutcome>) | null = null;
  private seq = 0;
  private readonly seen = new Map<string, CommandOutcome>();

  async submit(cmd: Command): Promise<CommandOutcome> {
    const prev = this.seen.get(cmd.commandId);
    if (prev) return { ...prev, duplicate: true };
    const hooked = this.onSubmit ? await this.onSubmit(cmd) : undefined;
    this.commands.push(cmd);
    const out: CommandOutcome = hooked ?? {
      status: "accepted",
      commandId: cmd.commandId,
      sequence: ++this.seq,
      result: null,
      duplicate: false,
    };
    this.seen.set(cmd.commandId, out);
    return out;
  }

  ofType<T extends CommandType>(type: T): (Command & { body: Extract<Command["body"], { type: T }> })[] {
    return this.commands.filter((c) => c.body.type === type) as (Command & {
      body: Extract<Command["body"], { type: T }>;
    })[];
  }
}

/** effects 表，照抄 m1-spec 5.7。 */
export const EFFECTS_TABLE_SQL = `
CREATE TABLE effects (
  effect_id      TEXT PRIMARY KEY,
  command_id     TEXT NOT NULL,
  queue_key      TEXT NOT NULL,
  effect_type    TEXT NOT NULL,
  payload_json   TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('pending','running','succeeded','failed','cancelled')),
  attempt_count  INTEGER NOT NULL DEFAULT 0,
  stop_requested INTEGER NOT NULL DEFAULT 0,
  available_at   TEXT NOT NULL,
  last_error     TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  completed_at   TEXT
) STRICT;
CREATE INDEX effects_claimable ON effects(status, available_at);
CREATE INDEX effects_by_queue ON effects(queue_key, status, created_at);
`;

export function createTestEffectStore(): { db: DatabaseSync; store: SqliteEffectStore } {
  const db = new DatabaseSync(":memory:");
  db.exec(EFFECTS_TABLE_SQL);
  return { db, store: new SqliteEffectStore(db) };
}
