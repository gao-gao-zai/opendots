// SPDX-License-Identifier: GPL-3.0-or-later
// 测试用的假宿主：CommandSink + EventFeed + ReadStore，建在 core 的 MemoryState 上，
// 只实现 Dot 测试要用的最少语义（dot.*、agent.spawn、work_order.open 等），写法照 core 的决策函数。
// core 的 decide 还在别人手里写，所以这里不依赖它。
// 里程碑 2：每条命令先过一遍身份检查（m2-spec 3.2"平台怎么强制"第 2 层的简化版）：只许用户发的、Dot 能发的、
// 命令编号认准调用方、按身份分的命令、Agent / 请求 / 任务单的归属；另加总 Dot 下单、取消和专业 Dot 更新任务单的最少语义。
import {
  Command as CommandSchema,
  ID_PREFIX,
  WORK_ORDER_TERMINAL,
  dotToolCommandSessionId,
  emptyWorkOrderRefs,
  eventStream,
  ids,
  type Command,
  type CommandOutcome,
  type CommandType,
  type Delivery,
  type DeliveryKind,
  type DeliverySource,
  type Dot,
  type DotMessage,
  type DotRole,
  type EffectBody,
  type IdKind,
  type Settings,
  type StoredEvent,
  type WorkOrder,
} from "@opendots/contracts";
import {
  DOT_COMMANDS,
  Draft,
  MemoryState,
  USER_ONLY_COMMANDS,
  upcastEntity,
  type Collection,
  type EffectWhere,
  type Entities,
  type FindOptions,
  type Where,
} from "@opendots/core";
import type { Clock, CommandSink, EventFeed, IdGen, ReadStore, Receipt } from "../../types.ts";

class Rejection extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function reject(code: string, message: string): never {
  throw new Rejection(code, message);
}

/** 每次 now() 前进 1 毫秒，保证先后顺序。 */
export class FakeClock implements Clock {
  ms: number;
  constructor(startMs = Date.parse("2026-11-15T10:00:00.000Z")) {
    this.ms = startMs;
  }
  now(): string {
    this.ms += 1;
    return new Date(this.ms).toISOString();
  }
  nowMs(): number {
    return this.ms;
  }
}

/** 计数器编号，按生成顺序可排序。 */
export class CounterIds implements IdGen {
  private n = 0;
  newId(kind: IdKind): string {
    this.n += 1;
    return `${ID_PREFIX[kind]}_${String(this.n).padStart(6, "0")}`;
  }
}

export interface Hold {
  /** 命令到达、被扣住时 resolve。 */
  reached: Promise<Command>;
  /** 放行，命令照常处理。 */
  release(): void;
}

interface HoldSlot {
  pred: (c: Command) => boolean;
  reached: (c: Command) => void;
  released: Promise<void>;
}

export interface ProcessedCommand {
  cmd: Command;
  outcome: CommandOutcome;
}

type HandlerFn = (d: Draft, cmd: Command, host: FakeHost) => void;

export class FakeHost implements CommandSink, EventFeed {
  readonly state = new MemoryState();
  readonly clock = new FakeClock();
  readonly ids = new CounterIds();
  readonly store: ReadStore;
  readonly receipts = new Map<string, Receipt>();
  private readonly outcomes = new Map<string, CommandOutcome>();
  readonly processed: ProcessedCommand[] = [];
  readonly events: StoredEvent[] = [];
  readonly effects: EffectBody[] = [];
  /** 同一条投递被拼进两条消息（D-163 要防的情况，测试里应该为空）。 */
  readonly doubleDeliveries: string[] = [];
  /** 处理器里的意外错误（测试里应该为空）。 */
  readonly internalErrors: unknown[] = [];
  /** 产生动作时调用（测试里用它模拟执行器）。 */
  onEffect: ((e: EffectBody) => void) | null = null;
  /** 每条命令处理前调用（测试里记录先后顺序）。 */
  onCommand: ((c: Command) => void) | null = null;
  private readonly listeners = new Set<(e: StoredEvent) => void>();
  private holds: HoldSlot[] = [];
  private forced: { pred: (c: Command) => boolean; code: string; message: string }[] = [];
  private waiters: { pred: (p: ProcessedCommand) => boolean; resolve: (p: ProcessedCommand) => void }[] = [];
  /** runAsDot 用的调用序号。 */
  private asDotSeq = 0;

  constructor() {
    this.store = new FakeStore(this);
  }

  subscribe(listener: (e: StoredEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 一个可以"崩溃"的连接：kill 之后它的提交永远不返回，事件也不再推给它（模拟进程退出）。 */
  client(): { sink: CommandSink; feed: EventFeed; kill(): void } {
    let killed = false;
    const unsubs: (() => void)[] = [];
    return {
      sink: {
        submit: async (cmd) => {
          if (killed) return new Promise<CommandOutcome>(() => {});
          const out = await this.submitWith(cmd, () => killed);
          return killed ? new Promise<CommandOutcome>(() => {}) : out;
        },
      },
      feed: {
        subscribe: (l) => {
          const wrapped = (e: StoredEvent) => {
            if (!killed) l(e);
          };
          const u = this.subscribe(wrapped);
          unsubs.push(u);
          return u;
        },
      },
      kill: () => {
        killed = true;
        for (const u of unsubs) u();
      },
    };
  }

  submit(cmd: Command): Promise<CommandOutcome> {
    return this.submitWith(cmd, () => false);
  }

  private async submitWith(cmd: Command, dropped: () => boolean): Promise<CommandOutcome> {
    const i = this.holds.findIndex((h) => h.pred(cmd));
    if (i >= 0) {
      const h = this.holds[i]!;
      this.holds.splice(i, 1);
      h.reached(cmd);
      await h.released;
      // 扣住期间连接断了：这条命令就当没有到达。
      if (dropped()) return new Promise<CommandOutcome>(() => {});
    }
    return this.process(cmd);
  }

  /** 同步处理一条命令（等同于 server 的一个事务）。 */
  process(cmd: Command): CommandOutcome {
    const parsed = CommandSchema.safeParse(cmd);
    if (!parsed.success) throw new Error(`命令格式不对：${cmd.body.type} ${parsed.error.message}`);
    this.onCommand?.(cmd);
    const prev = this.outcomes.get(cmd.commandId);
    if (prev) {
      const dup = { ...prev, duplicate: true };
      this.record(cmd, dup);
      return dup;
    }
    const now = this.clock.now();
    let outcome: CommandOutcome;
    try {
      const f = this.forced.findIndex((x) => x.pred(cmd));
      if (f >= 0) {
        const x = this.forced.splice(f, 1)[0]!;
        reject(x.code, x.message);
      }
      const d = new Draft(this.state, { now, newId: (k) => this.ids.newId(k) });
      checkIdentity(d, parsed.data);
      const h = HANDLERS[cmd.body.type] ?? defaultHandler;
      h(d, parsed.data, this);
      const out = d.output();
      const before = this.state.sequence;
      this.state.apply(out, cmd.commandId, now);
      outcome = { status: "accepted", commandId: cmd.commandId, sequence: this.state.sequence, result: out.result, duplicate: false };
      this.receipts.set(cmd.commandId, {
        commandId: cmd.commandId,
        commandType: cmd.body.type,
        status: "accepted",
        resultSequence: this.state.sequence,
        result: structuredClone(out.result),
        error: null,
      });
      this.outcomes.set(cmd.commandId, outcome);
      this.record(cmd, outcome);
      this.publishSince(before, cmd.commandId, now);
      for (const e of out.effects) {
        this.effects.push(e.body);
        this.onEffect?.(e.body);
      }
      return outcome;
    } catch (err) {
      if (!(err instanceof Rejection)) this.internalErrors.push(err);
      const code = err instanceof Rejection ? err.code : "internal";
      const message = err instanceof Error ? err.message : String(err);
      outcome = { status: "rejected", commandId: cmd.commandId, code, message, duplicate: false };
      this.receipts.set(cmd.commandId, {
        commandId: cmd.commandId,
        commandType: cmd.body.type,
        status: "rejected",
        resultSequence: null,
        result: null,
        error: message,
      });
      this.outcomes.set(cmd.commandId, outcome);
      this.record(cmd, outcome);
      return outcome;
    }
  }

  private record(cmd: Command, outcome: CommandOutcome): void {
    const p = { cmd, outcome };
    this.processed.push(p);
    this.waiters = this.waiters.filter((w) => {
      if (!w.pred(p)) return true;
      w.resolve(p);
      return false;
    });
  }

  private publishSince(before: number, commandId: string | null, now: string): void {
    for (const row of this.state.log) {
      if (row.sequence <= before) continue;
      const s = eventStream(row.body);
      const e: StoredEvent = {
        sequence: row.sequence,
        eventId: `evt_${String(row.sequence).padStart(6, "0")}`,
        streamKind: s.kind,
        streamId: s.id,
        streamVersion: 0,
        commandId,
        occurredAt: now,
        body: row.body,
      };
      this.events.push(e);
      for (const l of [...this.listeners]) l(e);
    }
  }

  /** 在命令之外直接改状态（模拟别的模块产生的事件，比如 Agent 的汇报投递）。commandId：发布出去的事件带的命令编号。 */
  mutate(fn: (d: Draft) => void, commandId: string | null = null): void {
    const now = this.clock.now();
    const d = new Draft(this.state, { now, newId: (k) => this.ids.newId(k) });
    fn(d);
    const out = d.output();
    const before = this.state.sequence;
    this.state.apply(out, commandId ?? `test:${now}`, now);
    this.publishSince(before, commandId, now);
  }

  /** 扣住下一条符合条件的命令，直到 release。 */
  hold(pred: (c: Command) => boolean): Hold {
    let reached!: (c: Command) => void;
    let release!: () => void;
    const reachedP = new Promise<Command>((r) => (reached = r));
    const released = new Promise<void>((r) => (release = r));
    this.holds.push({ pred, reached, released });
    return { reached: reachedP, release };
  }

  /** 让下一条符合条件的命令被拒绝。 */
  rejectNext(pred: (c: Command) => boolean, code: string, message: string): void {
    this.forced.push({ pred, code, message });
  }

  /** 等一条符合条件的命令处理完（已经处理过的也算）。 */
  waitFor(pred: (p: ProcessedCommand) => boolean): Promise<ProcessedCommand> {
    const hit = this.processed.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve) => this.waiters.push({ pred, resolve }));
  }

  /** 方便：按命令类型提交。 */
  run<T extends CommandType>(type: T, payload: unknown, actor: Command["actor"] = "user"): CommandOutcome {
    const cmd = { commandId: `test:${this.ids.newId("event")}`, actor, issuedAt: this.clock.now(), body: { type, payload } } as Command;
    return this.process(cmd);
  }

  /**
   * 方便：以某个 Dot 的身份提交（actor=dot），命令编号用它当前会话的格式（`cmd:dot:<会话>:…`，m2-spec 3.2），
   * 和运行时提交工具调用一样过身份检查。payload 里没写 dotId 的不补。
   */
  runAsDot<T extends CommandType>(dotId: string, type: T, payload: unknown): CommandOutcome {
    const sid = this.state.get("dots", dotId)?.currentSessionId ?? `none_${dotId}`;
    this.asDotSeq += 1;
    const commandId = ids.dotToolCommand(sid, 1_000_000 + this.asDotSeq, 0);
    const cmd = { commandId, actor: "dot", issuedAt: this.clock.now(), body: { type, payload } } as Command;
    return this.process(cmd);
  }

  commandsOf<T extends CommandType>(type: T): (ProcessedCommand & { cmd: Command & { body: Extract<Command["body"], { type: T }> } })[] {
    return this.processed.filter((p) => p.cmd.body.type === type) as never;
  }

  dot(dotId: string): Dot {
    const d = this.state.get("dots", dotId);
    if (!d) throw new Error(`没有 Dot ${dotId}`);
    return d;
  }

  messages(sessionId: string): DotMessage[] {
    return this.state.find("dotMessages", { sessionId }, { orderBy: "ordinal" });
  }

  /** 直接放一条投递（来源可以是 agent、platform 等）。 */
  deliver(dotId: string, x: { kind: DeliveryKind; source: DeliverySource; text: string; attrs?: Record<string, string>; agentId?: string; held?: boolean }): Delivery {
    let out!: Delivery;
    this.mutate((d) => {
      out = d.put("deliveries", {
        id: d.newId("delivery"),
        dotId,
        sessionId: null,
        status: x.held ? "held" : "pending",
        kind: x.kind,
        source: x.source,
        attrs: x.attrs ?? {},
        text: x.text,
        agentId: x.agentId ?? null,
        droppedReason: null,
        createdAt: d.now,
        deliveredAt: null,
      });
    });
    return out;
  }

  setSettings(patch: (s: Settings) => Settings): void {
    const next = patch(structuredClone(this.state.settings()));
    this.mutate((d) => d.emit({ type: "settings.updated", payload: next }));
  }
}

class FakeStore implements ReadStore {
  private readonly host: FakeHost;
  constructor(host: FakeHost) {
    this.host = host;
  }
  get<C extends Collection>(c: C, id: string): Entities[C] | null {
    const v = this.host.state.get(c, id);
    return v === null ? null : structuredClone(v);
  }
  find<C extends Collection>(c: C, where: Where<Entities[C]>, opts?: FindOptions<Entities[C]>): Entities[C][] {
    return structuredClone(this.host.state.find(c, where, opts));
  }
  settings() {
    return this.host.state.settings();
  }
  system() {
    return this.host.state.system();
  }
  effects(where: EffectWhere) {
    return this.host.state.effects(where);
  }
  conflictReported(projectId: string, a: string, b: string, fp: string) {
    return this.host.state.conflictReported(projectId, a, b, fp);
  }
  lastSequence() {
    return this.host.state.lastSequence();
  }
  secretNames() {
    return this.host.state.secretNames();
  }
  receipt(commandId: string): Receipt | null {
    const r = this.host.receipts.get(commandId);
    return r ? structuredClone(r) : null;
  }
  eventsAfter(after: number, limit: number, streams?: { kind: string; id: string }[]): StoredEvent[] {
    return this.host.events
      .filter((e) => e.sequence > after && (!streams || streams.length === 0 || streams.some((s) => s.kind === e.streamKind && s.id === e.streamId)))
      .slice(0, limit);
  }
  dotMessages(sessionId: string, after: number, limit: number): DotMessage[] {
    return this.find("dotMessages", { sessionId }, { orderBy: "ordinal" })
      .filter((m) => m.ordinal > after)
      .slice(0, limit);
  }
  items(agentId: string, after: number, limit: number) {
    return this.find("items", { agentId }, { orderBy: "ordinal" })
      .filter((m) => m.ordinal > after)
      .slice(0, limit);
  }
}

// ---------------- 最少的决策语义（照 core/handlers/dot.ts） ----------------

function must<C extends Collection>(d: Draft, c: C, id: string, what: string): Entities[C] {
  const e = d.get(c, id);
  if (!e) reject("not_found", `${what} ${id} 不存在`);
  return e;
}

/** Dot 能发、按身份分的命令（m2-spec 3.2 那张表）。两种都行的（dot.mail.send、info.start、dot.ask_user）不在这里。 */
const COMMAND_ROLE: Partial<Record<CommandType, DotRole>> = {
  "agent.spawn": "specialist",
  "agent.message.send": "specialist",
  "agent.stop": "specialist",
  "request.respond": "specialist",
  "request.cancel": "specialist",
  "workspace.request": "specialist",
  "work_order.open": "specialist",
  "work_order.update": "specialist",
  "plan.update": "specialist",
  "branch.merge": "specialist",
  "work_order.create": "chief",
  "work_order.cancel": "chief",
  "dot.propose": "chief",
};

function payloadOf(cmd: Command): Record<string, unknown> {
  return cmd.body.payload as Record<string, unknown>;
}

function roleOf(dot: Pick<Dot, "role">): DotRole {
  return dot.role ?? "specialist";
}

/**
 * 认准调用方（照 core 的 callerDot）：actor 不是 dot 时返回 null。命令编号必须是 `cmd:dot:<会话>:…`，否则 forbidden；
 * 会话正在换、或者不是当前会话，conflict（3.8）；载荷里的 dotId 不是调用方自己，forbidden。
 */
function callerDot(d: Draft, cmd: Command): Dot | null {
  if (cmd.actor !== "dot") return null;
  const sid = dotToolCommandSessionId(cmd.commandId);
  if (!sid) reject("forbidden", "Dot 的命令必须来自它的会话");
  const sess = d.get("dotSessions", sid);
  if (!sess) reject("forbidden", "找不到这个调用所属的会话");
  const dot = must(d, "dots", sess.dotId, "Dot");
  if (dot.rotating) reject("conflict", "Dot 正在换会话，这个调用已作废");
  if (dot.currentSessionId !== sid) reject("conflict", "这个调用属于已经结束的会话");
  const claimed = payloadOf(cmd).dotId;
  if (typeof claimed === "string" && claimed !== dot.id) reject("forbidden", "命令里的 dotId 不是调用方自己");
  return dot;
}

function requireRole(dot: Pick<Dot, "role">, role: DotRole): void {
  if (roleOf(dot) === role) return;
  if (role === "specialist") reject("forbidden", "总 Dot 不能这样做：它不派 Agent、不办任务单，只能只读查看（D-104）");
  reject("forbidden", "只有总 Dot 能这样做");
}

/** 先接受再干活（m2-spec 2.4）。 */
function requireAccepted(wo: Pick<WorkOrder, "status">): void {
  if (wo.status === "submitted") reject("invalid_state", "先用 work_order_update 接受任务单");
}

/** 调用方办理的任务单：不存在 not_found，别人的 forbidden。 */
function ownWorkOrder(d: Draft, dotId: string, workOrderId: string): WorkOrder {
  const wo = must(d, "workOrders", workOrderId, "任务单");
  if (wo.dotId !== dotId) reject("forbidden", "这张任务单不属于你");
  return wo;
}

/** 命令里带的任务单（可选）必须是调用方办理的、没结束、已经接受。 */
function checkWorkOrderRef(d: Draft, caller: Dot, workOrderId: unknown): void {
  if (typeof workOrderId !== "string") return;
  const wo = ownWorkOrder(d, caller.id, workOrderId);
  if (WORK_ORDER_TERMINAL.includes(wo.status)) reject("invalid_state", "任务单已经结束");
  requireAccepted(wo);
}

/** Dot 发的命令的归属检查（m2-spec 3.2）：Agent、请求、任务单必须是调用方自己的。 */
function checkOwnership(d: Draft, cmd: Command, caller: Dot): void {
  const p = payloadOf(cmd);
  switch (cmd.body.type) {
    case "agent.message.send":
    case "agent.stop": {
      const a = must(d, "agents", String(p.agentId), "Agent");
      if (a.dotId !== caller.id) reject("forbidden", "这个 Agent 不归你管");
      break;
    }
    case "request.respond":
    case "request.cancel": {
      const r = must(d, "requests", String(p.requestId), "请求");
      const owner = r.dotId ?? (r.agentId ? (d.get("agents", r.agentId)?.dotId ?? null) : null);
      if (owner !== caller.id) reject("forbidden", "这个请求不归你管");
      break;
    }
    case "work_order.update":
      ownWorkOrder(d, caller.id, String(p.workOrderId));
      break;
    case "plan.update": {
      const wo = ownWorkOrder(d, caller.id, String(p.workOrderId));
      requireAccepted(wo);
      break;
    }
    case "agent.spawn":
    case "workspace.request":
    case "branch.merge":
      checkWorkOrderRef(d, caller, p.workOrderId);
      break;
    case "work_order.cancel": {
      // 照 agent.stop 的写法：Dot 只能以自己的身份取消，而且只能取消自己下发的单。
      if (p.by !== "dot") reject("forbidden", "Dot 只能以自己的身份取消任务单");
      const wo = must(d, "workOrders", String(p.workOrderId), "任务单");
      if (wo.origin !== "dot" || wo.issuerDotId !== caller.id) reject("forbidden", "这张任务单不是你下发的");
      break;
    }
    default:
      break;
  }
}

/**
 * 每条命令先过的身份检查（m2-spec 3.2"平台怎么强制"第 2 层的简化版，照 core 的 decide 和各处理函数）：
 * 只许用户发的命令别人发 forbidden；Dot 只能发 Dot 能发的；actor=dot 先认准调用方；按身份分的命令核对身份
 * （Dot 发的看调用方，别人发的看载荷里 dotId 指的 Dot）；Dot 发的再查归属。
 */
function checkIdentity(d: Draft, cmd: Command): void {
  const type = cmd.body.type;
  if (cmd.actor !== "user" && USER_ONLY_COMMANDS.has(type)) reject("forbidden", "这条命令只能由用户发");
  if (cmd.actor === "dot" && !DOT_COMMANDS.has(type)) reject("forbidden", "Dot 不能提交这条命令");
  const caller = callerDot(d, cmd);
  const role = COMMAND_ROLE[type];
  if (role) {
    const dotId = payloadOf(cmd).dotId;
    const target = caller ?? (typeof dotId === "string" ? d.get("dots", dotId) : null);
    if (target) requireRole(target, role);
  }
  if (caller) checkOwnership(d, cmd, caller);
}

function setDot(d: Draft, id: string, patch: Partial<Dot>): Dot {
  return d.update("dots", id, patch);
}

const defaultHandler: HandlerFn = (d, cmd) => {
  d.result = { ok: true, type: cmd.body.type };
};

const HANDLERS: Partial<Record<CommandType, HandlerFn>> = {
  "dot.create"(d, cmd) {
    const p = (cmd.body as Extract<Command["body"], { type: "dot.create" }>).payload;
    const id = d.newId("dot");
    d.put("dots", {
      id,
      name: p.name,
      charter: p.charter,
      model: p.model,
      projectIds: p.projectIds,
      permissionCeiling: p.permissionCeiling,
      orchestrationGuide: p.orchestrationGuide,
      status: "idle",
      pauseReason: null,
      errorMessage: null,
      currentSessionId: null,
      rotating: true,
      usageWarned: false,
      createdAt: d.now,
      updatedAt: d.now,
      role: p.role,
      patrolIntervalMin: p.patrolIntervalMin,
      patrol: { seq: 0, lastAt: null },
    });
    d.effect({ type: "dot.session.rotate", payload: { dotId: id, oldSessionId: null } });
    d.result = { dotId: id };
  },
  "dot.update"(d, cmd) {
    const p = (cmd.body as Extract<Command["body"], { type: "dot.update" }>).payload;
    must(d, "dots", p.dotId, "Dot");
    const patch: Partial<Dot> = {};
    if (p.model !== undefined) patch.model = p.model;
    if (p.charter !== undefined) patch.charter = p.charter;
    if (p.projectIds !== undefined) patch.projectIds = p.projectIds;
    setDot(d, p.dotId, patch);
  },
  "dot.pause"(d, cmd) {
    const p = (cmd.body as Extract<Command["body"], { type: "dot.pause" }>).payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    if (dot.status === "paused") {
      d.put("dots", dot);
      return;
    }
    setDot(d, dot.id, { status: "paused", pauseReason: p.reason });
    d.result = { dotId: dot.id, status: "paused" };
  },
  "dot.resume"(d, cmd) {
    const p = (cmd.body as Extract<Command["body"], { type: "dot.resume" }>).payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    if (dot.status !== "paused") reject("invalid_state", "Dot 没有暂停");
    setDot(d, dot.id, { status: "idle", pauseReason: null });
    d.effect({ type: "dot.wake", payload: { dotId: dot.id } });
  },
  "dot.retry"(d, cmd) {
    const p = (cmd.body as Extract<Command["body"], { type: "dot.retry" }>).payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    if (dot.status !== "error") reject("invalid_state", "Dot 没有出错");
    setDot(d, dot.id, { status: "idle", errorMessage: null });
    d.effect({ type: "dot.wake", payload: { dotId: dot.id } });
  },
  "dot.session.start_new"(d, cmd) {
    const p = (cmd.body as Extract<Command["body"], { type: "dot.session.start_new" }>).payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    if (dot.rotating) reject("conflict", "正在换会话");
    setDot(d, dot.id, { rotating: true });
    d.effect({ type: "dot.session.rotate", payload: { dotId: dot.id, oldSessionId: dot.currentSessionId } });
  },
  "dot.session.rotated"(d, cmd) {
    const p = (cmd.body as Extract<Command["body"], { type: "dot.session.rotated" }>).payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    if (dot.currentSessionId !== p.oldSessionId) reject("conflict", "会话已经换过了");
    if (p.oldSessionId) {
      const old = d.get("dotSessions", p.oldSessionId);
      if (old) d.put("dotSessions", { ...old, status: "ended", endedAt: d.now });
    }
    const sid = d.newId("dotSession");
    d.put("dotSessions", {
      id: sid,
      dotId: dot.id,
      status: "active",
      nonce: p.newSession.nonce,
      systemPrompt: p.newSession.systemPrompt,
      tools: p.newSession.tools,
      startedAt: d.now,
      endedAt: null,
      lastContextTokens: null,
      board: p.newSession.board,
      toolsetVersion: p.newSession.toolsetVersion,
    });
    const keepPaused = dot.status === "paused" && dot.pauseReason === "user";
    setDot(d, dot.id, {
      currentSessionId: sid,
      rotating: false,
      usageWarned: false,
      status: keepPaused ? "paused" : "idle",
      pauseReason: keepPaused ? "user" : null,
      errorMessage: null,
    });
    d.effect({ type: "dot.wake", payload: { dotId: dot.id } });
    d.result = { dotId: dot.id, sessionId: sid };
  },
  "dot.message.send"(d, cmd) {
    const p = (cmd.body as Extract<Command["body"], { type: "dot.message.send" }>).payload;
    must(d, "dots", p.dotId, "Dot");
    const dl = d.put("deliveries", {
      id: d.newId("delivery"),
      dotId: p.dotId,
      sessionId: null,
      status: "pending",
      kind: "user_message",
      source: "user",
      attrs: {},
      text: p.text,
      agentId: null,
      droppedReason: null,
      createdAt: d.now,
      deliveredAt: null,
    });
    d.result = { deliveryId: dl.id };
  },
  "dot.message.append"(d, cmd, host) {
    const p = (cmd.body as Extract<Command["body"], { type: "dot.message.append" }>).payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    if (dot.currentSessionId !== p.sessionId) reject("conflict", "这个会话已经结束");
    if (d.get("dotMessages", `${p.sessionId}:${p.ordinal}`)) reject("conflict", `消息 ${p.ordinal} 已经存在`);
    const prev = d.find("dotMessages", { sessionId: p.sessionId }, { orderBy: "ordinal", desc: true, limit: 1 })[0];
    const expected = prev ? prev.ordinal + 1 : 0;
    if (p.ordinal !== expected) reject("conflict", `消息序号应为 ${expected}`);
    d.put("dotMessages", {
      dotId: dot.id,
      sessionId: p.sessionId,
      ordinal: p.ordinal,
      messageId: d.newId("dotMessage"),
      role: p.role,
      excluded: false,
      createdAt: d.now,
      // 和 SQLite 一样存成 JSON：之后读出的是新对象。
      message: JSON.parse(JSON.stringify(p.message)),
      board: p.board ?? null,
    });
    for (const id of p.deliveryIds) {
      const dl = d.get("deliveries", id);
      if (dl && (dl.status === "pending" || dl.status === "held")) {
        d.put("deliveries", { ...dl, status: "delivered", sessionId: p.sessionId, deliveredAt: d.now });
      } else if (dl?.status === "delivered") host.doubleDeliveries.push(id);
    }
    d.result = { ordinal: p.ordinal };
  },
  "dot.message.exclude"(d, cmd) {
    const p = (cmd.body as Extract<Command["body"], { type: "dot.message.exclude" }>).payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    if (dot.currentSessionId !== p.sessionId) reject("conflict", "这个会话已经结束");
    const m = must(d, "dotMessages", `${p.sessionId}:${p.ordinal}`, "消息");
    if (m.excluded) reject("conflict", "已经标过");
    d.put("dotMessages", { ...m, excluded: true });
  },
  "dot.turn.record"(d, cmd) {
    const p = (cmd.body as Extract<Command["body"], { type: "dot.turn.record" }>).payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    if (dot.currentSessionId !== p.sessionId) reject("conflict", "这个会话已经结束");
    if (p.phase === "start") {
      if (d.get("dotTurns", p.dotTurnId)) reject("conflict", "这一轮已经开始过");
      d.put("dotTurns", {
        id: p.dotTurnId,
        sessionId: p.sessionId,
        dotId: dot.id,
        startedAt: d.now,
        endedAt: null,
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        costUsd: null,
        toolCalls: 0,
        modelRequests: 0,
        errorKind: null,
        errorMessage: null,
      });
      if (dot.status === "idle") setDot(d, dot.id, { status: "running" });
      return;
    }
    const t = must(d, "dotTurns", p.dotTurnId, "Dot 轮次");
    if (t.endedAt !== null) reject("conflict", "这一轮已经结束");
    d.put("dotTurns", {
      ...t,
      endedAt: d.now,
      inputTokens: p.inputTokens,
      outputTokens: p.outputTokens,
      cacheReadTokens: p.cacheReadTokens,
      cacheWriteTokens: p.cacheWriteTokens,
      costUsd: p.costUsd,
      toolCalls: p.toolCalls,
      modelRequests: p.modelRequests,
      errorKind: p.errorKind,
      errorMessage: p.errorMessage,
    });
    const sess = d.get("dotSessions", p.sessionId);
    if (sess && p.contextTokens !== null) d.put("dotSessions", { ...sess, lastContextTokens: p.contextTokens });
    const cur = d.get("dots", dot.id)!;
    if (p.errorKind === "retry_exhausted" || p.errorKind === "other") {
      if (cur.status === "running" || cur.status === "idle") setDot(d, dot.id, { status: "error", errorMessage: p.errorMessage ?? "模型调用失败" });
    } else if (p.errorKind === "context_overflow") {
      if (cur.status !== "paused") setDot(d, dot.id, { status: "context_full" });
    } else if (cur.status === "running") setDot(d, dot.id, { status: "idle" });
  },
  "dot.ask_user"(d, cmd) {
    const p = (cmd.body as Extract<Command["body"], { type: "dot.ask_user" }>).payload;
    must(d, "dots", p.dotId, "Dot");
    const id = d.newId("request");
    d.put("requests", {
      id,
      kind: "dot_question",
      status: "pending",
      responseCapability: "platform",
      agentId: null,
      dotId: p.dotId,
      turnId: null,
      generation: null,
      nativeMethod: null,
      nativeParams: null,
      title: "Dot 的提问",
      body: p.question,
      hasFullText: true,
      isBlocking: false,
      options: p.options.map((label, i) => ({ id: String(i + 1), label })),
      data: null,
      response: null,
      answeredBy: null,
      notResumableReason: null,
      reminders: 0,
      createdAt: d.now,
      answeredAt: null,
      resolvedAt: null,
    });
    d.result = { requestId: id, status: "pending" };
  },
  "agent.spawn"(d, cmd) {
    const p = (cmd.body as Extract<Command["body"], { type: "agent.spawn" }>).payload;
    must(d, "dots", p.dotId, "Dot");
    const id = d.newId("agent");
    d.put("agents", {
      id,
      dotId: p.dotId,
      workOrderId: p.workOrderId,
      workspaceId: p.workspaceId,
      accountId: "acc_default",
      driver: "codex",
      status: "queued",
      title: p.title,
      brief: p.brief,
      model: p.model,
      reasoningEffort: p.reasoningEffort,
      preset: p.preset,
      network: p.network,
      changeScope: p.changeScope,
      allowSharedWrite: p.allowSharedWrite,
      dedupeKey: p.dedupeKey,
      nativeThreadId: null,
      generation: 0,
      sessionLoaded: false,
      startCommit: null,
      currentTurnId: null,
      turnCount: 0,
      briefSent: false,
      outbox: [],
      pendingAnswerRequestIds: [],
      queuedReason: "concurrency",
      spawnApprovalRequestId: null,
      queuedAt: d.now,
      pendingIntent: "start",
      queuedFrom: null,
      finishing: null,
      interruptRequested: false,
      limited: null,
      stopping: null,
      stopReason: null,
      failReason: null,
      archivePending: false,
      usage: null,
      lastActivityAt: null,
      idleSince: null,
      version: 0,
      createdAt: d.now,
      updatedAt: d.now,
      createdBy: "dot",
      takenOverAt: null,
      runningSince: null,
      patrolMark: null,
      errorStreak: null,
      failedTurnStreak: 0,
    });
    d.result = { agentId: id, status: "queued" };
  },
  "work_order.open"(d, cmd) {
    const p = (cmd.body as Extract<Command["body"], { type: "work_order.open" }>).payload;
    must(d, "dots", p.dotId, "Dot");
    const id = d.newId("workOrder");
    d.put("workOrders", upcastEntity("workOrders", {
      id,
      dotId: p.dotId,
      origin: "user",
      title: p.title,
      description: p.description,
      status: "working",
      plan: p.plan.map((s, i) => ({
        id: s.id ?? `s${i + 1}`,
        title: s.title,
        status: s.status ?? "pending",
        dependsOn: s.dependsOn ?? [],
        agentIds: s.agentIds ?? [],
        notes: s.notes ?? null,
      })),
      progress: null,
      inputRequired: null,
      result: null,
      createdAt: d.now,
      updatedAt: d.now,
    } as Entities["workOrders"]));
    d.result = { workOrderId: id, status: "working" };
  },
  // ---- 里程碑 2 的任务单（m2-spec 2.4、3.2），只有最少的状态变化，不发投递、不停 Agent ----
  "work_order.create"(d, cmd) {
    const p = (cmd.body as Extract<Command["body"], { type: "work_order.create" }>).payload;
    must(d, "dots", p.dotId, "Dot");
    const to = must(d, "dots", p.toDotId, "Dot");
    if (roleOf(to) !== "specialist") reject("bad_request", "任务单只能下给专业 Dot");
    if (p.dedupeKey) {
      const same = d
        .find("workOrders", { issuerDotId: p.dotId, dedupeKey: p.dedupeKey })
        .find((w) => !WORK_ORDER_TERMINAL.includes(w.status));
      if (same) {
        d.put("workOrders", same);
        d.result = { workOrderId: same.id, status: same.status, deduplicated: true };
        return;
      }
    }
    if (p.basedOnWorkOrderId) must(d, "workOrders", p.basedOnWorkOrderId, "任务单");
    const id = d.newId("workOrder");
    d.put("workOrders", upcastEntity("workOrders", {
      id,
      dotId: to.id,
      origin: "dot",
      issuerDotId: p.dotId,
      trigger: "other",
      title: p.title,
      description: p.description,
      acceptanceCriteria: p.acceptanceCriteria,
      decisionsNeeded: p.decisionsNeeded,
      refs: p.refs,
      deadline: p.deadline === null ? null : new Date(p.deadline).toISOString(),
      dedupeKey: p.dedupeKey,
      basedOnWorkOrderId: p.basedOnWorkOrderId,
      status: "submitted",
      plan: [],
      progress: null,
      inputRequired: null,
      result: null,
      createdAt: d.now,
      updatedAt: d.now,
    } as Partial<WorkOrder> as Entities["workOrders"]));
    d.result = { workOrderId: id, status: "submitted" };
  },
  "work_order.update"(d, cmd) {
    const p = (cmd.body as Extract<Command["body"], { type: "work_order.update" }>).payload;
    must(d, "dots", p.dotId, "Dot");
    const wo = ownWorkOrder(d, p.dotId, p.workOrderId);
    if (WORK_ORDER_TERMINAL.includes(wo.status)) reject("invalid_state", "任务单已经结束");
    const patch: Partial<WorkOrder> = { updatedAt: d.now };
    if (wo.status === "submitted") {
      // 总 Dot 下发、还没接受的：只能接受（working）或拒绝。
      if (p.status !== "working" && p.status !== "rejected") requireAccepted(wo);
      if (p.status === "working") patch.acceptedAt = d.now;
    }
    if (p.status === "rejected") {
      if (wo.status !== "submitted") reject("invalid_state", "只有总 Dot 下发、还没接受的任务单能拒绝");
      if (!p.rejectReason) reject("bad_request", "拒绝时请写明理由（rejectReason）");
    }
    if (p.status === "input_required" && !(p.inputRequired ?? wo.inputRequired)) reject("bad_request", "要求补充信息时请写明需要什么（inputRequired）");
    if ((p.status === "completed" || p.status === "partially_completed" || p.status === "failed") && !(p.result ?? wo.result)) {
      reject("bad_request", "交回结果时请带上 result");
    }
    if (p.progress !== undefined) patch.progress = p.progress;
    if (p.inputRequired !== undefined) patch.inputRequired = p.inputRequired;
    if (p.result !== undefined) patch.result = p.result;
    if (p.rejectReason !== undefined) patch.rejectReason = p.rejectReason;
    if (p.blockedReason !== undefined) patch.blockedReason = p.blockedReason;
    if (p.decisionsNeeded !== undefined) patch.decisionsNeeded = p.decisionsNeeded;
    if (p.refs !== undefined) patch.refs = { ...emptyWorkOrderRefs(), ...p.refs };
    if (p.forwardReports !== undefined && p.forwardReports.length > 0) {
      const list = [...wo.forwardedReports];
      for (const f of p.forwardReports) {
        const a = must(d, "agents", f.agentId, "Agent");
        if (a.dotId !== wo.dotId) reject("forbidden", "这个 Agent 不归你管");
        const turn = f.turnId
          ? must(d, "agentTurns", f.turnId, "轮次")
          : d.find("agentTurns", { agentId: a.id }, { orderBy: "ordinal", desc: true }).find((t) => t.report !== null || t.reportFile !== null);
        if (!turn || turn.agentId !== a.id) reject("bad_request", `${a.id} 没有可以转交的报告`);
        if (!list.some((x) => x.agentId === a.id && x.turnId === turn.id)) list.push({ agentId: a.id, turnId: turn.id });
      }
      patch.forwardedReports = list;
    }
    if (p.status) {
      patch.status = p.status;
      if (p.status === "working") patch.inputRequired = p.inputRequired ?? null;
      if (WORK_ORDER_TERMINAL.includes(p.status)) patch.closedAt = d.now;
    }
    const next = d.update("workOrders", wo.id, patch);
    d.result = { workOrderId: wo.id, status: next.status };
  },
  "work_order.cancel"(d, cmd) {
    const p = (cmd.body as Extract<Command["body"], { type: "work_order.cancel" }>).payload;
    const wo = must(d, "workOrders", p.workOrderId, "任务单");
    if (WORK_ORDER_TERMINAL.includes(wo.status)) reject("invalid_state", "任务单已经结束");
    d.update("workOrders", wo.id, {
      status: "canceled",
      canceledBy: p.by,
      closedAt: d.now,
      updatedAt: d.now,
      result: p.reason ? `已取消：${p.reason}` : "已取消",
    });
    d.result = { workOrderId: wo.id, status: "canceled" };
  },
};
