// SPDX-License-Identifier: GPL-3.0-or-later
// 命令总线（m1-spec 5.1、5.2、D-144）：全局一个队列，逐条串行处理。内部提醒可共享一次事务。
// 每条命令：查回执去重 → BEGIN IMMEDIATE → decide → 同一个事务里追加事件、更新投影、写动作、取消动作、写回执 → COMMIT
// → 提交后按序号同步发布事件给订阅者 → 通知 onCommitted（动作执行器）。
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { performance } from "node:perf_hooks";
import {
  Command,
  CommandRejected,
  EventBody,
  type CommandOutcome,
  type StoredEvent,
} from "@opendots/contracts";
import type { DecideContext, DecideOutput, NewEffect, StateView } from "@opendots/core";
import type { Db } from "../db/database.ts";
import { appendEvent } from "../store/event-log.ts";
import { Projector } from "../store/projector.ts";
import type { Clock, CommandSink, EventFeed, IdGen, ReadStore } from "../types.ts";

export interface BusLogger {
  error(message: string, data?: unknown): void;
  warn?(message: string, data?: unknown): void;
}

export interface CommittedInfo {
  commandId: string;
  effects: NewEffect[];
  cancelEffectIds: string[];
  stopRequestedEffectIds: string[];
  events: StoredEvent[];
}

export interface CommandBusDeps {
  db: Db;
  store: ReadStore;
  decide: (view: StateView, cmd: Command, ctx: DecideContext) => DecideOutput;
  clock: Clock;
  ids: IdGen;
  /** 入库前脱敏（D-134）。secret.updated 由它自己跳过。 */
  redact?: (body: EventBody) => EventBody;
  /** 事务提交、事件发布之后调用（通知动作执行器）。 */
  onCommitted?: (info: CommittedInfo) => void;
  logger?: BusLogger;
  /** 入库前按 contracts 校验事件，默认开。 */
  validateEvents?: boolean;
  /** 每批最多处理多少条命令，默认 64。达到时间预算也会提前让出。 */
  batchSize?: number;
  /** 只用于计算批次耗时的单调时钟（毫秒），测试可以手动推进。 */
  monotonicNow?: () => number;
  /** 让出事件循环的方式，默认 setImmediate（测试可以换成同步或假的）。 */
  defer?: (fn: () => void) => void;
}

interface Job {
  cmd: Command;
  guard?: () => boolean;
  settled?: (() => void)[];
  result: { single: true; resolve: (o: CommandOutcome) => void } |
    { single: false; commands: readonly Command[]; resolve: (outcomes: CommandOutcome[]) => void };
}

/** 调度与业务时钟分开，测试装上假定时器也不影响队列。 */
const realSetImmediate: (fn: () => void) => void = globalThis.setImmediate.bind(globalThis);
const realNow = performance.now.bind(performance);
const BATCH_BUDGET_MS = 8;
const MAX_COALESCED_CALLBACKS = 64;
const callbackActors = new Set<Command["actor"]>([
  "dot", "runtime", "adapter", "executor", "mcp", "watchdog", "timer", "process", "startup",
]);

/** 仅用于调度，出队后仍由 process 校验完整命令。 */
function isInternalCallback({ cmd, guard }: Job): boolean {
  return !guard && callbackActors.has(cmd?.actor);
}

/** 解析失败时用的报错：只列前几条。 */
function describeIssues(issues: readonly { path: readonly PropertyKey[]; message: string }[]): string {
  return issues
    .slice(0, 5)
    .map((i) => `${i.path.map(String).join(".") || "(root)"}: ${i.message}`)
    .join("; ");
}

class InternalError extends Error {
  readonly details: unknown;
  constructor(message: string, details?: unknown) {
    super(message);
    this.name = "InternalError";
    this.details = details;
  }
}

type TxResult =
  | { kind: "duplicate"; outcome: CommandOutcome }
  | { kind: "rejected"; outcome: CommandOutcome }
  | { kind: "accepted"; outcome: CommandOutcome; info: CommittedInfo; scheduling?: DecideOutput["scheduling"] };

export class CommandBus implements CommandSink, EventFeed {
  private readonly deps: CommandBusDeps;
  private readonly projector: Projector;
  private readonly listeners = new Set<(e: StoredEvent) => void>();
  private readonly queue: Job[] = [];
  private queuedReminderExtras = 0;
  private draining = false;
  private scheduled = false;
  private readonly log: BusLogger;

  constructor(deps: CommandBusDeps) {
    this.deps = deps;
    this.projector = new Projector(deps.db);
    this.log = deps.logger ?? { error: (m, d) => console.error(`[bus] ${m}`, d) };
  }

  submit(cmd: Command): Promise<CommandOutcome> {
    return this.submitGuarded(cmd);
  }

  /** 私聊等短效授权在出队后、读取旧回执前同事务复核。闭包只来自主控，不能由命令字段注入。 */
  submitGuarded(cmd: Command, guard?: () => boolean): Promise<CommandOutcome> {
    return new Promise<CommandOutcome>((resolve) => {
      this.queue.push({ cmd, guard, result: { single: true, resolve } });
      this.schedule();
    });
  }

  /** Only the scanner can opt in. A queued prefix is a single FIFO job and
   * cannot absorb user requests, guarded approvals, timers or other callbacks. */
  async submitReminderPrefix(inputs: readonly Command[]): Promise<CommandOutcome[]> {
    if (!inputs.length || inputs.length > 8) throw new RangeError("提醒批次应为 1 至 8 条");
    const commands = inputs.map(input => {
      const cmd = Command.parse(input);
      if (cmd.actor !== "watchdog" || cmd.body.type !== "watchdog.fire" ||
          !["running_silent", "approval_waiting", "question_waiting"].includes(cmd.body.payload.rule))
        throw new TypeError("仅支持看门狗提醒");
      return cmd;
    });
    return new Promise(resolve => {
      this.queuedReminderExtras += commands.length - 1;
      this.queue.push({ cmd: commands[0]!, result: { single: false, commands, resolve } });
      this.schedule();
    });
  }

  subscribe(listener: (e: StoredEvent) => void): () => void {
    // 用包一层的函数做键，同一个监听器订阅两次也能分别取消。
    const wrapped = (e: StoredEvent) => listener(e);
    this.listeners.add(wrapped);
    return () => {
      this.listeners.delete(wrapped);
    };
  }

  /** 还在排队、没处理的命令数。 */
  get pending(): number {
    return this.queue.length + this.queuedReminderExtras;
  }

  /** 投递消费者只等待固定前缀。提醒组也逐条计数，整组超出预算时在组前截断。 */
  pendingCallbacksSettled(): Promise<void> | null {
    let last: Job | undefined;
    let remaining = MAX_COALESCED_CALLBACKS;
    for (const job of this.queue) {
      if (!remaining || !isInternalCallback(job)) break;
      // A reminder prefix has only one completion boundary. Never cross the
      // command limit just because several reminders occupy a single slot.
      remaining -= job.result.single ? 1 : job.result.commands.length;
      if (remaining < 0) break;
      last = job;
    }
    const boundary = last;
    return boundary ? new Promise((resolve) => (boundary.settled ??= []).push(resolve)) : null;
  }

  private idleWaiters: (() => void)[] = [];

  /** 队列清空时 resolve（关闭服务前用）。 */
  idle(): Promise<void> {
    if (this.queue.length === 0 && !this.scheduled && !this.draining) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private schedule(): void {
    if (this.draining || this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.drain();
    });
  }

  private drain(): void {
    if (this.draining) return;
    this.draining = true;
    const batch = this.deps.batchSize ?? 64;
    const now = this.deps.monotonicNow ?? realNow;
    let n = 0;
    try {
      const started = now();
      while (this.queue.length > 0) {
        if (n > 0 && (n >= batch || now() - started >= BATCH_BUDGET_MS)) {
          this.scheduled = true;
          const resume = () => {
            this.scheduled = false;
            this.drain();
          };
          (this.deps.defer ?? realSetImmediate)(() => {
            // 自定义 defer 若同步回调，等本批退出后再进 drain。
            if (this.draining) queueMicrotask(resume);
            else resume();
          });
          return;
        }
        const job = this.queue.shift()!;
        if (!job.result.single) {
          this.queuedReminderExtras -= job.result.commands.length - 1;
          const results = this.processReminders(job.result.commands.slice(0, Math.max(1, batch - n)), started);
          n += results.length;
          job.result.resolve(results);
        } else {
          n++;
          job.result.resolve(this.process(job.cmd, job.guard));
        }
        for (const settled of job.settled ?? []) settled();
      }
    } finally {
      this.draining = false;
      if (this.queue.length === 0 && !this.scheduled && this.idleWaiters.length > 0) {
        for (const w of this.idleWaiters.splice(0)) w();
      }
    }
  }

  /** 处理一条命令。同步完成：提交、发布、通知都在这里。不抛错。 */
  private readonly observed = new Map<string, { sequence: number; value: number }>();

  lastScheduling(field: string) { return this.observed.get(field); }

  private process(input: unknown, guard?: () => boolean): CommandOutcome {
    const parsed = Command.safeParse(input);
    if (!parsed.success) {
      const id = (input as { commandId?: unknown } | null)?.commandId;
      return {
        status: "rejected",
        commandId: typeof id === "string" ? id : "",
        code: "bad_request",
        message: describeIssues(parsed.error.issues),
        duplicate: false,
      };
    }
    const cmd = parsed.data;
    let res: TxResult;
    try {
      res = this.deps.db.tx<TxResult>(() => {
        if (guard && !guard()) return { kind: "rejected", outcome: {
          status: "rejected", commandId: cmd.commandId, code: "forbidden", message: "授权或操作版本已经失效", duplicate: false,
        } };
        return this.decideAndWrite(cmd);
      });
    } catch (err) {
      // decide 出错（不是拒绝）、事件不合法、写库失败：整体回滚，不写回执，重试可以成功。
      this.log.error(`命令 ${cmd.body.type} (${cmd.commandId}) 处理失败，已回滚`, err);
      return {
        status: "rejected",
        commandId: cmd.commandId,
        code: "internal",
        message: err instanceof Error ? err.message : String(err),
        duplicate: false,
      };
    }
    return this.afterCommit(res);
  }

  /** Only a consecutive prefix of reminders shares the durable commit. Each
   * decision reads the preceding projections, retains its own receipt and is
   * published in sequence after COMMIT. Stop at any effect or time boundary. */
  private processReminders(commands: readonly Command[], started: number): CommandOutcome[] {
    const now = this.deps.monotonicNow ?? realNow;
    let committed: TxResult[];
    try {
      committed = this.deps.db.tx(() => {
        const results: TxResult[] = [];
        for (const cmd of commands) {
          const res = this.decideAndWrite(cmd);
          results.push(res);
          if (now() - started >= BATCH_BUDGET_MS) break;
          if (res.kind === "accepted" && (res.info.effects.length || res.info.cancelEffectIds.length ||
              res.info.stopRequestedEffectIds.length)) break;
        }
        return results;
      });
    } catch (err) {
      // No speculative publication. Isolate a bad row so it cannot prevent
      // unrelated reminders in this scan from committing. Recheck its receipt.
      this.log.error("看门狗提醒批次已回滚，改为逐项核对", err);
      return [this.process(commands[0]!)];
    }
    return committed.map(result => this.afterCommit(result));
  }

  private afterCommit(res: TxResult): CommandOutcome {
    if (res.kind === "accepted") {
      for (const [field, value] of Object.entries(res.scheduling ?? {})) {
        this.observed.set(field, { sequence: res.info.events.at(-1)!.sequence, value });
      }
      this.publish(res.info.events);
      if (this.deps.onCommitted) {
        try {
          this.deps.onCommitted(res.info);
        } catch (err) {
          this.log.error(`onCommitted 出错（命令 ${res.info.commandId}）`, err);
        }
      }
    }
    return res.outcome;
  }

  private decideAndWrite(cmd: Command): TxResult {
    const { db, store, clock, ids } = this.deps;
    const dup = store.receipt(cmd.commandId);
    const protectedKinds = ["coordination.recheck", "goal.approve_plan", "goal.create", "goal.extend", "goal.control", "work_order.review", "work_order.control", "work_order.dispatch", "work_order.reassign", "work_order.merge", "work_order.reconcile_cost"];
    const request = cmd.body.type === "request.respond" ? store.get("requests", cmd.body.payload.requestId) : null;
    const workflowId = cmd.body.type === "workflow.advance" || cmd.body.type === "workflow.cancel"
      ? cmd.body.payload.workflowId : request?.kind === "workflow_approval"
        ? (request.data as { workflowId?: string } | null)?.workflowId : undefined;
    const agent = request?.agentId && store.get("agents", request.agentId);
    const managed = protectedKinds.includes(cmd.body.type) || (cmd.body.type === "dot.message.send" && cmd.body.payload.managed) ||
      (workflowId && store.get("workflows", workflowId)?.managedRevision) ||
      (agent && agent.workOrderId && store.get("workOrders", agent.workOrderId)?.managed);
    // Parsed schema fields have deterministic order. Issue time changes on reconnect.
    const fingerprint = managed ? createHash("sha256").update(JSON.stringify([cmd.actor, cmd.body])).digest("hex") : null;
    const bindRequest = () => {
      if (fingerprint) db.run("UPDATE command_receipts SET managed_request_hash = ? WHERE command_id = ?", fingerprint, cmd.commandId);
    };
    if (dup) {
      if (managed || protectedKinds.includes(dup.commandType) ||
          ["dot.message.send", "request.respond", "workflow.advance", "workflow.cancel"].includes(dup.commandType)) {
        const prior = db.get<{ managed_request_hash: string | null }>("SELECT managed_request_hash FROM command_receipts WHERE command_id = ?", cmd.commandId);
        if (prior?.managed_request_hash !== fingerprint) return {
          kind: "duplicate", outcome: { status: "rejected", commandId: cmd.commandId, code: "conflict",
            message: "同一命令编号对应不同的操作，请核对原回执", duplicate: true },
        };
      }
      if (dup.commandType !== cmd.body.type) {
        this.log.warn?.(`命令编号 ${cmd.commandId} 重复，但种类不同（${dup.commandType} / ${cmd.body.type}），按原结果返回`);
      }
      if (dup.status === "accepted") {
        return {
          kind: "duplicate",
          outcome: { status: "accepted", commandId: cmd.commandId, sequence: dup.resultSequence ?? 0, result: dup.result, duplicate: true },
        };
      }
      const e = parseReceiptError(dup.error);
      return { kind: "duplicate", outcome: { status: "rejected", commandId: cmd.commandId, code: e.code, message: e.message, duplicate: true } };
    }

    const now = clock.now();
    const ctx: DecideContext = { now, newId: (kind) => ids.newId(kind) };
    if (cmd.body.type === "secret.purge_leak") {
      ctx.clearedEvidence = db.all<{ workOrderId: string; revision: number }>(
        "SELECT work_order_id AS workOrderId, revision FROM purge_follow_up ORDER BY work_order_id",
      );
    }
    if (request?.kind === "workspace_request") {
      ctx.localDirectory = path => {
        if (!isAbsolute(path) || (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(path))) return null;
        try {
          const canonical = realpathSync.native(path);
          return statSync(canonical).isDirectory() ? canonical : null;
        } catch { return null; }
      };
    }
    let out: DecideOutput;
    try {
      out = this.deps.decide(store, cmd, ctx);
    } catch (err) {
      if (!(err instanceof CommandRejected)) throw err;
      db.run(
        "INSERT INTO command_receipts (command_id, command_type, status, result_sequence, result_json, error, accepted_at) VALUES (?, ?, 'rejected', NULL, NULL, ?, ?)",
        cmd.commandId,
        cmd.body.type,
        JSON.stringify({ code: err.code, message: err.message, details: err.details ?? null }),
        now,
      );
      bindRequest();
      return { kind: "rejected", outcome: { status: "rejected", commandId: cmd.commandId, code: err.code, message: err.message, duplicate: false } };
    }

    if (out.events.length === 0) throw new InternalError(`命令 ${cmd.body.type} 被接受但没有产生事件`);

    // Same transaction as the audit and notifications. A failed memory rebuild,
    // rejected command or rollback leaves these addresses for the next successful purge.
    if (ctx.clearedEvidence?.length) db.run("DELETE FROM purge_follow_up");
    const stored: StoredEvent[] = [];
    for (const [eventIndex, raw] of out.events.entries()) {
      let body = raw;
      if (this.deps.validateEvents !== false) {
        const v = EventBody.safeParse(body);
        if (!v.success) throw new InternalError(`事件 ${String(body?.type)} 不合法：${describeIssues(v.error.issues)}`, v.error.issues);
        body = v.data;
      }
      if (this.deps.redact) body = this.deps.redact(body);
      const payloadJson = JSON.stringify(body.payload);
      const e = appendEvent(db, { eventId: ids.newId("event"), body, commandId: cmd.commandId, occurredAt: now, payloadJson });
      this.projector.apply(e, { payloadJson, advanceCursor: eventIndex === out.events.length - 1 });
      // Only a fresh local user command can enqueue a paid round. Never enqueue on projection rebuild.
      if (cmd.actor === "user" && cmd.body.type === "dot.message.send" && body.type === "delivery.updated" &&
          body.payload.managed && !body.payload.managed.audience && body.payload.kind === "user_message" &&
          body.payload.userInputSource === "user" && body.payload.status === "delivered") {
        db.run("INSERT INTO managed_pending (delivery_id) VALUES (?)", body.payload.id);
      }
      if (cmd.body.type === "dot.turn.record" && cmd.body.payload.phase === "start" && cmd.body.payload.managedDeliveryId) {
        db.run("DELETE FROM managed_pending WHERE delivery_id=?", cmd.body.payload.managedDeliveryId);
      }
      stored.push(e);
    }

    for (const eff of out.effects) {
      db.run(
        "INSERT INTO effects (effect_id, command_id, queue_key, effect_type, payload_json, status, attempt_count, stop_requested, available_at, last_error, created_at, updated_at, completed_at) " +
          "VALUES (?, ?, ?, ?, ?, 'pending', 0, 0, ?, NULL, ?, ?, NULL)",
        eff.effectId,
        cmd.commandId,
        eff.queueKey,
        eff.body.type,
        JSON.stringify(eff.body.payload),
        eff.availableAt,
        now,
        now,
      );
    }
    for (const id of out.cancelEffectIds) {
      db.run(
        "UPDATE effects SET status = 'cancelled', updated_at = ?, completed_at = ? WHERE effect_id = ? AND status IN ('pending', 'running')",
        now,
        now,
        id,
      );
    }
    for (const id of out.stopRequestedEffectIds) {
      db.run("UPDATE effects SET stop_requested = 1, updated_at = ? WHERE effect_id = ?", now, id);
    }

    const last = stored[stored.length - 1]!.sequence;
    const result = out.result === undefined ? null : out.result;
    db.run(
      "INSERT INTO command_receipts (command_id, command_type, status, result_sequence, result_json, error, accepted_at) VALUES (?, ?, 'accepted', ?, ?, NULL, ?)",
      cmd.commandId,
      cmd.body.type,
      last,
      JSON.stringify(result),
      now,
    );
    bindRequest();
    return {
      kind: "accepted",
      scheduling: out.scheduling,
      outcome: { status: "accepted", commandId: cmd.commandId, sequence: last, result, duplicate: false },
      info: {
        commandId: cmd.commandId,
        effects: out.effects,
        cancelEffectIds: out.cancelEffectIds,
        stopRequestedEffectIds: out.stopRequestedEffectIds,
        events: stored,
      },
    };
  }

  /** 按序号同步发布；一个监听器出错不影响别的；中途取消订阅的不再收到。 */
  private publish(events: StoredEvent[]): void {
    const ls = [...this.listeners];
    for (const e of events) {
      for (const l of ls) {
        if (!this.listeners.has(l)) continue;
        try {
          l(e);
        } catch (err) {
          this.log.error(`事件监听器出错（序号 ${e.sequence}）`, err);
        }
      }
    }
  }
}

/** 回执里的 error 列是 JSON {code, message, details}。 */
export function parseReceiptError(error: string | null): { code: string; message: string; details: unknown } {
  if (!error) return { code: "rejected", message: "", details: null };
  try {
    const v = JSON.parse(error) as { code?: unknown; message?: unknown; details?: unknown };
    return {
      code: typeof v.code === "string" ? v.code : "rejected",
      message: typeof v.message === "string" ? v.message : "",
      details: v.details ?? null,
    };
  } catch {
    return { code: "rejected", message: error, details: null };
  }
}
