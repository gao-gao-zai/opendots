// SPDX-License-Identifier: GPL-3.0-or-later
// 测试用的假宿主：CommandSink + EventFeed + ReadStore，建在 core 的 MemoryState 上，
// 只实现 Dot 测试要用的最少语义（dot.*、agent.spawn、work_order.open 等），写法照 core 的决策函数。
// core 的 decide 还在别人手里写，所以这里不依赖它。
// 里程碑 2：每条命令先过一遍身份检查（m2-spec 3.2"平台怎么强制"第 2 层的简化版）：只许用户发的、Dot 能发的、
// 命令编号认准调用方、按身份分的命令、Agent / 请求 / 任务单的归属；另加总 Dot 下单、取消和专业 Dot 更新任务单的最少语义。
// 跟上 A 块的规则（m2-spec 2.4、3.2、3.6）：总 Dot 每个用户最多一个、不绑项目、权限上限只读；任务单的状态机和字段校验；
// 新建、修改 Dot 时给其他 Dot 投 held 的名册通知；收件方还在旧会话时拒绝下单和发消息。任务单和消息仍不发投递。
// 再跟上 core 的几条：Dot 名字的核对（新建、改名、dot.propose）、Dot 写的标题不能有换行（agent.spawn、work_order.open、
// work_order.create）、专业 Dot 的巡检间隔、总 Dot 取消时停下挂在单上的信息搜集任务并把它自己登记的写进结果（infoTasks）。
// 拒绝的错误码和文字照 core。
// 里程碑 3（D 块，m3-spec 10.1）：记忆和用户档案的最少语义（新建、修改、删除、使用次数、改写档案，只能写自己的、
// 只有总 Dot 能改档案），换会话时作废旧的档案投递（6.3），searchMemories 的逐条扫描实现（4.2 第 3、4 步，用 memory/search.ts 的同一份）。
// 记忆的真正决策在 core（A 块），这里只为 runtime 的单测，不发投递和通知、不排 memory.commit。
import {
  AGENT_MCP_SERVER_NAME,
  Command as CommandSchema,
  CODEX_RUNTIME_ID,
  DEFAULT_SKILL_IDS,
  CommandRejected,
  ID_PREFIX,
  PATROL_MIN_INTERVAL_MIN,
  DOT_WORK_MIN_TOOLSET,
  MEMORY_USAGE_MAX_PER_TURN,
  PROFILE_SCOPE,
  codexCapabilities,
  emptyUserProfile,
  WORK_ORDER_TERMINAL,
  dotToolCommandSessionId,
  emptyWorkOrderRefs,
  eventStream,
  newSessionBrainFields,
  effectiveNetwork,
  ids,
  patrolIntervalProblem,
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
  type InfoTask,
  type Memory,
  type MemoryUsage,
  type ModelRef,
  type Settings,
  type UserProfile,
  type StoredEvent,
  type WorkOrder,
} from "@opendots/contracts";
import {
  DOT_COMMANDS,
  Draft,
  MemoryState,
  USER_ONLY_COMMANDS,
  checkTitle,
  compactionHandlers,
  parseDeadline,
  upcastEntity,
  type Collection,
  type EffectWhere,
  type Entities,
  type FindOptions,
  type SumField,
  type Where,
} from "@opendots/core";
import {
  FTS_MIN_TERM_CHARS,
  MAX_TERMS,
  MAX_TERM_CHARS,
  SCAN_MAX,
  SNIPPET_CONTEXT,
  canUseFts,
  memorySnippet as searchSnippet,
  scanMemories,
  searchTerms,
} from "../../memory/search.ts";
import type { Clock, CommandSink, EventFeed, IdGen, MemorySearchOptions, MemorySearchResult, ReadStore, Receipt } from "../../types.ts";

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

/** 直接用 core 的一条规则（比如 parseDeadline）：它拒绝时抛的 CommandRejected 换成这里的拒绝，错误码和文字原样。 */
function coreRule<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof CommandRejected) reject(e.code, e.message);
    throw e;
  }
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
      for (const l of Array.from(this.listeners)) l(e);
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
  count<C extends Collection>(c: C, where: Where<Entities[C]>): number {
    return this.host.state.count(c, where);
  }
  sum<C extends Collection>(c: C, field: SumField<Entities[C]>, where: Where<Entities[C]>): number {
    return this.host.state.sum(c, field, where);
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
  platformState<K extends Parameters<MemoryState["platformState"]>[0]>(key: K) {
    return this.host.state.platformState(key);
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
  /**
   * 记忆搜索（m3-spec 4.2）：一律逐条扫描（scanMemorySearch）。method 照 SQLite 的规则报（词都 ≥ 3 个字、不含控制字符报 fts），
   * 让 memory_search 的输出和 SQLite 的实现一样；只是排序没有 bm25，都按更新时间倒序。
   * 读哪些记忆也照 SqliteStore：逐条扫描那条路先按 type 筛、再取最新的 500 条（MEMORY_SCAN_MAX）；FTS5 那条路没有 500 条的上限，
   * 这里也读全部（type 一样先筛）。
   * 已知的不同：报 fts 的查询这里还是逐条比较（JS 的 toLowerCase），和 FTS5 trigram 逐个码点折叠大小写不完全一样——
   * 小写后变长的字（"İ" 小写是 "i" + U+0307）写成小写形式来搜，这里命中、FTS5 不命中。测试别依赖这种查询。
   */
  searchMemories(dotId: string, query: string, opts: MemorySearchOptions): MemorySearchResult {
    const where = { dotId, status: "live" as const, ...(opts.type ? { type: opts.type } : {}) };
    const scanOnly = memorySearchMethod(memorySearchTerms(query)) === "scan";
    const live = this.host.state.find("memories", where, { orderBy: "updatedAt", desc: true, ...(scanOnly ? { limit: MEMORY_SCAN_MAX } : {}) });
    return scanMemorySearch(structuredClone(live), query, opts);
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

// ---------------- 记忆搜索的逐条扫描（m3-spec 4.2 第 1、3、4 步） ----------------
// 切词、选办法、逐条比较、片段都直接用 memory/search.ts（SqliteStore 用的同一份），两边的结果才一样：
// 含控制字符的词也报 scan（canUseFts），片段逐个码点折叠大小写、截原文，一个词都找不到时取正文开头。

/** 一次查询最多几个词、每个词最多几个字（按码点，4.2 第 1 步）。 */
export const MEMORY_SEARCH_MAX_TERMS = MAX_TERMS;
export const MEMORY_SEARCH_TERM_MAX = MAX_TERM_CHARS;
/** 不到这么多字（按码点）的词 FTS5 的 trigram 找不到，要逐条扫描（4.2 第 2、3 步）。 */
export const MEMORY_FTS_MIN_TERM = FTS_MIN_TERM_CHARS;
/** 逐条扫描最多读一个 Dot 的多少条记忆（4.2 第 3 步）。 */
export const MEMORY_SCAN_MAX = SCAN_MAX;
/** 片段：命中位置前后各多少字（4.2 第 4 步）。 */
export const MEMORY_SNIPPET_RADIUS = SNIPPET_CONTEXT;

/** 查询词：按空白切开，去掉空的，最多 8 个，每个截到 64 字（按码点，不截断代理对）。就是 search.ts 的 searchTerms。 */
export const memorySearchTerms = searchTerms;

/**
 * 这次查询 SQLite 会用哪种办法（4.2 第 2、3 步，照 SqliteStore.searchMemories）：每个词都 ≥ 3 个字（按码点）而且不含控制字符的
 * 用 FTS5，否则逐条扫描。没有词时 SQLite 也报 fts（不会真的去查）。
 */
export function memorySearchMethod(terms: readonly string[]): "fts" | "scan" {
  return canUseFts(terms) ? "fts" : "scan";
}

/** 命中位置前后各 40 字的片段（4.2 第 4 步）：就是 search.ts 的 memorySnippet。 */
export const memorySnippet = searchSnippet;

/**
 * 逐条扫描（4.2 第 3 步）：标题、描述、正文里都找得到每个词（不分大小写）的算命中，按更新时间倒序（相同时按编号倒序），取 limit 条。
 * memories 是这个 Dot 的 live 记忆（调用方取，最多 500 条）。method 照第 2 步的规则报（见 FakeStore.searchMemories）。
 */
export function scanMemorySearch(memories: readonly Memory[], query: string, opts: MemorySearchOptions): MemorySearchResult {
  const terms = searchTerms(query);
  const sorted = [...memories].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : a.id < b.id ? 1 : -1));
  return { hits: scanMemories(sorted, terms, opts), method: memorySearchMethod(terms) };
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
  // 里程碑 3（m3-spec 5.3）：Dot 里只有总 Dot 能改用户档案。你（actor=user）发的载荷里没有 dotId，不查。
  "user_profile.update": "chief",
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
  if (role === "specialist") reject("forbidden", "总 Dot 不能这样做：它不派 Agent、不办任务单，只能只读查看");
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
    case "memory.update":
    case "memory.delete": {
      // 只能写自己的记忆（m3-spec 2.4、5.2）。
      const m = must(d, "memories", String(p.memoryId), "记忆");
      if (m.dotId !== caller.id) reject("forbidden", "这条记忆不是你的");
      if (p.by !== "dot") reject("forbidden", "Dot 只能以自己的身份写记忆");
      break;
    }
    case "memory.create":
    case "user_profile.update":
      if (p.by !== "dot") reject("forbidden", "Dot 只能以自己的身份写记忆");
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

/** actor=dot 的命令是哪个 Dot 发的（按命令编号里的会话认，checkIdentity 已经核对过）。 */
function callerIdOf(d: Draft, cmd: Command): string | null {
  if (cmd.actor !== "dot") return null;
  const sid = dotToolCommandSessionId(cmd.commandId);
  return sid ? (d.get("dotSessions", sid)?.dotId ?? null) : null;
}

/** 照 core 的 dropStaleProfileDeliveries（m3-spec 6.3）。 */
function dropStaleProfileDeliveries(d: Draft, dotId: string, profileRev: number): void {
  if (profileRev <= 0) return;
  for (const x of d.find("deliveries", { dotId, status: ["held", "pending"] })) {
    if (x.kind !== "user_profile" && x.kind !== "platform_notice") continue;
    const raw = x.attrs.profile_rev;
    if (raw === undefined || !/^\d+$/.test(raw) || Number(raw) > profileRev) continue;
    d.put("deliveries", { ...x, status: "dropped", droppedReason: "新会话的系统提示词里已经是这一版或更新的用户档案" });
  }
}

function setDot(d: Draft, id: string, patch: Partial<Dot>): Dot {
  return d.update("dots", id, patch);
}

const ROLE_LABEL = { chief: "总 Dot", specialist: "专业 Dot" } as const;

/** 两组编号是不是同一个集合（不看顺序和重复）。 */
function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return a.every((x) => b.includes(x)) && b.every((x) => a.includes(x));
}

/** 职责第一行（名册的写法）。 */
function charterHead(charter: string): string {
  return charter.split("\n").find((l) => l.trim() !== "")?.trim() ?? "（没写）";
}

/**
 * 名册变化（m2-spec 3.6 第 4 条，照 core 的 rosterNotice）：给其他 Dot 各投一条 held 的 platform_notice，attrs 带 dot，
 * 随下一批送进去，不单独唤醒。正文是简化的。
 */
function rosterNotice(d: Draft, dot: Dot, text: string): void {
  for (const other of d.find("dots", {}, { orderBy: "createdAt" })) {
    if (other.id === dot.id) continue;
    d.put("deliveries", {
      id: d.newId("delivery"),
      dotId: other.id,
      sessionId: null,
      status: "held",
      kind: "platform_notice",
      source: "platform",
      attrs: { dot: dot.id },
      text,
      agentId: null,
      droppedReason: null,
      createdAt: d.now,
      deliveredAt: null,
    });
  }
}

/** 收件方还在旧会话（toolsetVersion < DOT_WORK_MIN_TOOLSET）：收不了任务单和 Dot 之间的消息（m2-spec 3.6 第 3 条，照 core 的 oldSessionProblem）。 */
function rejectOldSession(d: Draft, to: Dot): void {
  if (!to.currentSessionId) return;
  const s = d.get("dotSessions", to.currentSessionId);
  if (s && s.toolsetVersion < DOT_WORK_MIN_TOOLSET) reject("invalid_state", `「${clip(to.name, 60)}」（${to.id}）还在旧会话，请让用户先给它新开会话`);
}

/** 可选的文字字段：null、空串、只有空白的都当没写（照 core 的 handlers/workorder.ts 的 blankToNull）。 */
function blankToNull(s: string | null): string | null {
  return s === null || s.trim() === "" ? null : s;
}

/** 名字放进文字里时的截断（照 core 的 helpers.ts clip，名字截到 60 字）。 */
function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n…（已截断，共 ${text.length} 字）`;
}

/** Dot 名字的字数上限（照 core 的 DOT_NAME_MAX_CHARS，core 的 index.ts 没导出）。 */
const DOT_NAME_MAX_CHARS = 100;

/**
 * Dot 的名字（照 core 的 checkDotName）：去掉首尾空白后不能为空，不能有 C0、DEL、C1 控制字符和行分隔符、段分隔符，
 * 不超过 100 字。返回去掉首尾空白的名字。
 */
function checkDotName(raw: string): string {
  const name = raw.trim();
  if (!name) reject("bad_request", "Dot 的名字不能为空");
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029) reject("bad_request", "Dot 的名字不能有换行或控制字符");
  }
  if (name.length > DOT_NAME_MAX_CHARS) reject("bad_request", `Dot 的名字不能超过 ${DOT_NAME_MAX_CHARS} 字（现在 ${name.length} 字）`);
  return name;
}

/** 巡检间隔（照 core 的 checkPatrolInterval，m2-spec 5.2）：不小于 5 分钟，比模型的缓存有效期至少短 5 分钟。只核对专业 Dot。 */
function checkPatrolInterval(d: Draft, intervalMin: number | null, model: ModelRef): void {
  if (intervalMin !== null && intervalMin < PATROL_MIN_INTERVAL_MIN) reject("bad_request", `巡检间隔不能小于 ${PATROL_MIN_INTERVAL_MIN} 分钟`);
  const problem = patrolIntervalProblem(intervalMin ?? d.settings().patrol.intervalMin, model);
  if (problem) reject("bad_request", problem);
}

/** 任务单结束时停下挂在它上面的信息搜集任务（照 core 的 stopInfoTasksOf；假宿主不跟踪 info.run，running 的一律算 stopping）。 */
const INFO_ACTIVE: readonly InfoTask["status"][] = ["awaiting_approval", "queued", "running"];
interface InfoStopOutcome {
  infoTaskId: string;
  dotId: string;
  before: "awaiting_approval" | "queued" | "running";
  outcome: "stopped" | "stopping";
}
function stopInfoTasksOf(d: Draft, workOrderId: string): InfoStopOutcome[] {
  const out: InfoStopOutcome[] = [];
  for (const t of d.find("infoTasks", { workOrderId, status: [...INFO_ACTIVE] }, { orderBy: "createdAt" })) {
    const before = t.status as InfoStopOutcome["before"];
    if (before === "running") {
      d.update("infoTasks", t.id, { stopRequestedBy: "work_order" });
      out.push({ infoTaskId: t.id, dotId: t.dotId, before, outcome: "stopping" });
    } else {
      d.update("infoTasks", t.id, {
        status: "stopped",
        stopRequestedBy: "work_order",
        failure: { kind: "stopped", message: "它挂的任务单已经结束" },
        completedAt: d.now,
      });
      out.push({ infoTaskId: t.id, dotId: t.dotId, before, outcome: "stopped" });
    }
  }
  return out;
}

/** 总 Dot 取消时写进工具结果的信息搜集任务去向（照 core 的 infoOutcomesResult）。 */
function infoOutcomesResult(infos: readonly InfoStopOutcome[]): { infoTasks?: { infoTaskId: string; status: "stopped" | "stopping"; note: string }[] } {
  if (infos.length === 0) return {};
  return {
    infoTasks: infos.map((o) => ({
      infoTaskId: o.infoTaskId,
      status: o.outcome,
      note:
        o.outcome === "stopping"
          ? "正在停止，停下后不另行通知；已有的部分结果可以用 info_read 查看。"
          : `${o.before === "awaiting_approval" ? "还在等用户批准" : "还没开始"}，已停止。`,
    })),
  };
}

const RESULT_STATUSES: readonly WorkOrder["status"][] = ["completed", "partially_completed", "failed"];
const OFFLINE: Partial<Record<Dot["status"], string>> = { paused: "暂停了", error: "出错了", context_full: "上下文满了" };

const defaultHandler: HandlerFn = (d, cmd) => {
  d.result = { ok: true, type: cmd.body.type };
};

const HANDLERS: Partial<Record<CommandType, HandlerFn>> = {
  "dot.create"(d, cmd) {
    const p = (cmd.body as Extract<Command["body"], { type: "dot.create" }>).payload;
    // 总 Dot（m2-spec 2.4、3.2）：每个用户最多一个，不绑项目，权限上限固定只读。
    const chief = p.role === "chief";
    if (chief) {
      if (d.find("dots", {}).some((x) => roleOf(x) === "chief")) reject("conflict", "已经有总 Dot 了：每个用户最多一个");
      if (p.projectIds.length > 0) reject("bad_request", "总 Dot 不绑项目：它能只读地看到所有项目");
    }
    const name = checkDotName(p.name);
    // 里程碑 5（m5-spec 2.1）：这里只跑 API 大脑的 Dot，照 core 要选模型。
    if (p.model === null) reject("bad_request", "API 大脑的 Dot 要选模型");
    // 只有专业 Dot 巡检（m2-spec 5.2）：总 Dot 不核对巡检间隔。
    if (!chief) checkPatrolInterval(d, p.patrolIntervalMin, p.model);
    const id = d.newId("dot");
    const dot = d.put("dots", {
      id,
      name,
      charter: p.charter,
      hostMachineIds: [],
      model: p.model,
      projectIds: p.projectIds,
      permissionCeiling: chief ? "read_only" : p.permissionCeiling,
      allowHostAgents: p.allowHostAgents,
      skillIds: p.skillIds ?? [...DEFAULT_SKILL_IDS],
      workflowPolicy: p.workflowPolicy ?? "ask_before_design_build",
      orchestrationGuide: p.orchestrationGuide,
      status: "idle",
      pauseReason: null,
      errorMessage: null,
      currentSessionId: null,
      rotating: true,
      usageWarned: false,
      compacting: false,
      createdAt: d.now,
      updatedAt: d.now,
      role: p.role,
      patrolIntervalMin: p.patrolIntervalMin,
      patrol: { seq: 0, lastAt: null },
      brain: p.brain,
      budget: { daily: { kind: "inherit" }, monthly: { kind: "inherit" } },
      pausedPeriod: null,
      pausedUntil: null,
      capOverride: {},
    });
    d.effect({ type: "dot.session.rotate", payload: { dotId: id, oldSessionId: null } });
    rosterNotice(d, dot, `名册有变化：用户新建了${ROLE_LABEL[p.role]}「${name}」（${id}）。职责第一行：${charterHead(p.charter)}。`);
    d.result = { dotId: id };
  },
  "dot.update"(d, cmd) {
    const p = (cmd.body as Extract<Command["body"], { type: "dot.update" }>).payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    if (p.role !== undefined) reject("bad_request", "Dot 的身份建好后不能改");
    // 总 Dot 的项目和权限上限不能改（m2-spec 2.4）；原样写回（空项目、只读）照样放行。
    if (roleOf(dot) === "chief") {
      if (p.projectIds !== undefined && p.projectIds.length > 0) reject("bad_request", "总 Dot 不绑项目：它能只读地看到所有项目");
      if (p.permissionCeiling !== undefined && p.permissionCeiling !== "read_only") reject("bad_request", "总 Dot 的权限上限固定是只读：它不派 Agent");
    }
    // 名字没改（原样写回）不核对，照 core：里程碑 1 留下的名字可能不合现在的规则。
    const name = p.name === undefined || p.name === dot.name ? undefined : checkDotName(p.name);
    // 只有专业 Dot 巡检（m2-spec 5.2）：改了间隔或模型才核对。
    const model = p.model === undefined ? dot.model : p.model;
    if (model === null) reject("bad_request", "API 大脑的 Dot 要选模型");
    if (roleOf(dot) === "specialist" && (p.patrolIntervalMin !== undefined || p.model !== undefined)) {
      checkPatrolInterval(d, p.patrolIntervalMin === undefined ? dot.patrolIntervalMin : p.patrolIntervalMin, model);
    }
    const patch: Partial<Dot> = {};
    if (name !== undefined) patch.name = name;
    if (p.model !== undefined) patch.model = p.model;
    if (p.charter !== undefined) patch.charter = p.charter;
    if (p.projectIds !== undefined) patch.projectIds = p.projectIds;
    if (p.permissionCeiling !== undefined) patch.permissionCeiling = p.permissionCeiling;
    if (p.orchestrationGuide !== undefined) patch.orchestrationGuide = p.orchestrationGuide;
    if (p.patrolIntervalMin !== undefined) patch.patrolIntervalMin = p.patrolIntervalMin;
    const next = setDot(d, p.dotId, patch);
    // 名字、职责、绑定的项目真的变了：给其他 Dot 投 held 的名册通知（m2-spec 3.6 第 4 条）。
    const changes: string[] = [];
    if (next.name !== dot.name) changes.push(`名字从「${dot.name}」改成「${next.name}」`);
    if (next.charter !== dot.charter) changes.push(`职责改了，第一行：${charterHead(next.charter)}`);
    if (!sameSet(next.projectIds, dot.projectIds)) changes.push(`绑定的项目改成：${next.projectIds.join("、") || "没有绑定项目"}`);
    if (changes.length > 0) rosterNotice(d, next, `名册有变化：用户修改了${ROLE_LABEL[roleOf(next)]}「${next.name}」（${next.id}）：${changes.join("；")}。`);
    d.result = { dotId: p.dotId };
  },
  "dot.pause"(d, cmd) {
    const p = (cmd.body as Extract<Command["body"], { type: "dot.pause" }>).payload;
    const dot = must(d, "dots", p.dotId, "Dot");
    if (dot.status === "paused") {
      d.put("dots", dot);
      return;
    }
    setDot(d, dot.id, { status: "paused", pauseReason: p.reason });
    // 照 core：DotRuntime 的自动暂停（失控保护、日花费上限）通知你（dot_auto_paused，m1-spec 3.7）。
    // core 另外照 noteDotHealthChange 告诉总 Dot，这里不做（FakeHost 不发投递，见文件头）。
    if (p.reason !== "user") {
      const why = {
        runaway_tool_calls: "这一批工具调用次数超过上限",
        runaway_model_requests: "这一批模型请求次数超过上限",
        daily_cost: "今天的花费达到上限",
        monthly_cost: "这个月的花费达到上限",
        total_cost: "平台总的花费达到上限",
        account_limit: "大脑的额度用完了",
        builtin_tool: "大脑自带的工具被调用了",
        platform: "平台暂停了所有工作",
      }[p.reason];
      d.put("notifications", {
        id: d.newId("notification"),
        kind: "dot_auto_paused",
        status: "unread",
        dotId: dot.id,
        agentId: null,
        workOrderId: null,
        title: `${dot.name} 已自动暂停`,
        body: `${why}（失控保护）。检查对话后可以恢复。`,
        createdAt: d.now,
        readAt: null,
      });
    }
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
    if (dot.compacting) reject("conflict", "正在压缩，等它做完再新开");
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
      skillSnapshot: p.newSession.skillSnapshot,
      replyStyleVersion: p.newSession.replyStyleVersion,
      startedAt: d.now,
      endedAt: null,
      lastContextTokens: null,
      board: p.newSession.board,
      toolsetVersion: p.newSession.toolsetVersion,
      compactionId: null,
      parentSessionId: null,
      seedCount: 0,
      contextTokensEstimated: false,
      compactFailures: 0,
      ...newSessionBrainFields(),
    });
    const keepPaused = dot.status === "paused" && dot.pauseReason === "user";
    setDot(d, dot.id, {
      currentSessionId: sid,
      rotating: false,
      status: keepPaused ? "paused" : "idle",
      pauseReason: keepPaused ? "user" : null,
      errorMessage: null,
    });
    // 照 core：新系统提示词里已经是 profileRev 那一版档案，不大于它的档案投递作废（m3-spec 6.3）。
    dropStaleProfileDeliveries(d, dot.id, p.newSession.profileRev);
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
      excluded: p.excluded === true,
      createdAt: d.now,
      // 和 SQLite 一样存成 JSON：之后读出的是新对象。
      message: JSON.parse(JSON.stringify(p.message)),
      board: p.board ?? null,
    });
    if (p.replyStyleVersion !== undefined) {
      const session = must(d, "dotSessions", p.sessionId, "会话");
      d.put("dotSessions", { ...session, replyStyleVersion: Math.max(session.replyStyleVersion, p.replyStyleVersion) });
    }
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
        purpose: p.purpose,
        costSource: p.costSource ?? null,
      });
      // 照 core：purpose 不是 batch 的不改状态（m3-spec 7.14 第 4 条）。
      if (p.purpose === "batch" && dot.status === "idle") setDot(d, dot.id, { status: "running" });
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
    if (sess && p.contextTokens !== null) d.put("dotSessions", { ...sess, lastContextTokens: p.contextTokens, contextTokensEstimated: false });
    // 照 core：purpose 不是 batch 的不改状态；上下文超长不再进 context_full，由 runtime 发起紧急压缩（m3-spec 7.9、7.14）。
    if (p.purpose !== "batch") return;
    const cur = d.get("dots", dot.id)!;
    if (p.errorKind === "retry_exhausted" || p.errorKind === "other") {
      if (cur.status === "running" || cur.status === "idle") setDot(d, dot.id, { status: "error", errorMessage: p.errorMessage ?? "模型调用失败" });
    } else if (cur.status === "running") setDot(d, dot.id, { status: "idle" });
  },
  // 压缩（m3-spec 7、8.2）：直接用 core 的决策函数（发起、各种上限、换会话、失败），拒绝照原样转过来。
  "dot.compact"(d, cmd) {
    coreRule(() => compactionHandlers["dot.compact"](d, cmd as Extract<Command, { body: { type: "dot.compact" } }>));
  },
  "dot.compaction.update"(d, cmd) {
    coreRule(() => compactionHandlers["dot.compaction.update"](d, cmd as Extract<Command, { body: { type: "dot.compaction.update" } }>));
  },
  "dot.session.compacted"(d, cmd) {
    coreRule(() => compactionHandlers["dot.session.compacted"](d, cmd as Extract<Command, { body: { type: "dot.session.compacted" } }>));
  },
  "dot.compaction.fail"(d, cmd) {
    coreRule(() => compactionHandlers["dot.compaction.fail"](d, cmd as Extract<Command, { body: { type: "dot.compaction.fail" } }>));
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
    // 标题照 core：去掉首尾空白，有换行或控制字符的拒绝（文字照 core 的 checkTitle）。
    const title = coreRule(() => checkTitle(p.title, "Agent"));
    const id = d.newId("agent");
    d.put("agents", {
      id,
      dotId: p.dotId,
      machineId: null,
      workflowId: p.workflowId ?? null,
      workflowOperationId: p.workflowOperationId ?? null,
      workflowRole: null,
      workOrderId: p.workOrderId,
      workspaceId: p.target?.kind === "workspace" ? p.target.workspaceId : p.workspaceId ?? null,
      executionKind: p.target?.kind === "host" ? "host" : "workspace",
      hostEnvironment: null,
      nativeThreadEnvironmentGeneration: null,
      accountId: "acc_default",
      driver: "codex",
      reportServerName: AGENT_MCP_SERVER_NAME,
      createdViaTokenId: null,
      status: "queued",
      title,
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
      // 里程碑 4：假宿主只开 Codex。
      runtimeId: CODEX_RUNTIME_ID,
      levelRequested: null,
      effectiveNetwork: effectiveNetwork({ id: CODEX_RUNTIME_ID, kind: "codex", launch: null }, p.preset, p.network),
      capabilities: codexCapabilities(),
      stateDir: null,
      costUsd: null,
    });
    d.result = { agentId: id, status: "queued" };
  },
  "work_order.open"(d, cmd) {
    const p = (cmd.body as Extract<Command["body"], { type: "work_order.open" }>).payload;
    must(d, "dots", p.dotId, "Dot");
    const title = coreRule(() => checkTitle(p.title, "任务单"));
    const id = d.newId("workOrder");
    d.put("workOrders", upcastEntity("workOrders", {
      id,
      dotId: p.dotId,
      origin: "user",
      title,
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
  // ---- 里程碑 2 的任务单（m2-spec 2.4、3.2）：状态机和字段校验照 core，不发投递、不停 Agent ----
  "work_order.create"(d, cmd) {
    // 可选的去重键、原单编号、截止时间写成空串（只有空白的也算）的当成没写，存 null（照 core 的 handlers/workorder.ts）。
    const raw = (cmd.body as Extract<Command["body"], { type: "work_order.create" }>).payload;
    const p = { ...raw, dedupeKey: blankToNull(raw.dedupeKey), basedOnWorkOrderId: blankToNull(raw.basedOnWorkOrderId), deadline: blankToNull(raw.deadline) };
    must(d, "dots", p.dotId, "Dot");
    const to = must(d, "dots", p.toDotId, "Dot");
    if (roleOf(to) !== "specialist") reject("bad_request", "任务单只能下给专业 Dot");
    // 标题照 core：在去重之前核对，去掉首尾空白后为空的也拒绝。
    const title = coreRule(() => checkTitle(p.title, "任务单"));
    if (!title) reject("bad_request", "任务单的标题不能为空");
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
    // 截止时间照 core（m2-spec 2.4）：带时区、合法、在将来，存成 UTC；不合格的按 core 的文字拒绝（bad_request），
    // 不能拿 new Date(...).toISOString() 去转：格式不对时抛 RangeError，成了内部错误。
    const deadline = p.deadline === null ? null : coreRule(() => parseDeadline(p.deadline!, d.now));
    if (p.basedOnWorkOrderId) must(d, "workOrders", p.basedOnWorkOrderId, "任务单");
    rejectOldSession(d, to);
    const id = d.newId("workOrder");
    d.put("workOrders", upcastEntity("workOrders", {
      id,
      dotId: to.id,
      origin: "dot",
      issuerDotId: p.dotId,
      trigger: "other",
      title,
      description: p.description,
      acceptanceCriteria: p.acceptanceCriteria,
      decisionsNeeded: p.decisionsNeeded,
      refs: p.refs,
      deadline,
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
    // 状态机（m2-spec 2.4 的表，照 core 的 updateTransitionProblem）：结束了的不能再改；rejected 只对 origin=dot；
    // submitted 只能接受（working）或拒绝，其余（含只改进度）一律先接受。working、input_required 能转到别的任何状态。
    const to = p.status ?? null;
    if (WORK_ORDER_TERMINAL.includes(wo.status)) reject("invalid_state", "任务单已经结束");
    if (to === "rejected" && wo.origin !== "dot") reject("bad_request", "用户交代的任务单不能拒绝：有不同意见，直接跟用户说");
    if (wo.status === "submitted" && to !== "working" && to !== "rejected") requireAccepted(wo);
    const nextStatus = to ?? wo.status;
    // 字段校验（m2-spec 3.2"work_order_update 的新校验"）。
    if (p.rejectReason !== undefined && to !== "rejected") reject("bad_request", "rejectReason 只在拒绝任务单（status=rejected）时写");
    if (to === "rejected" && !p.rejectReason?.trim()) reject("bad_request", "拒绝任务单时请写明理由（rejectReason）");
    if (to === "input_required" && !(p.inputRequired ?? wo.inputRequired)) reject("bad_request", "要求补充信息时请写明需要什么（inputRequired）");
    if (to !== null && RESULT_STATUSES.includes(to) && !(p.result ?? wo.result)) reject("bad_request", "交回结果时请带上 result");
    // 空串和 null 一样表示清掉。
    const blockedReason = p.blockedReason === undefined ? undefined : p.blockedReason?.trim() ? p.blockedReason : null;
    if (blockedReason && nextStatus !== "working") {
      reject("bad_request", "blockedReason 只用于保持 working 的单；需要对方拍板的，写 inputRequired 并转 input_required");
    }
    const blocking = !!blockedReason && nextStatus === "working";
    if (p.refs) {
      for (const agentId of p.refs.agentIds ?? []) {
        const a = d.get("agents", agentId);
        if (!a || a.workOrderId !== wo.id) reject("bad_request", `refs.agentIds 里的 ${agentId} 不是这张任务单上的 Agent`);
      }
    }
    const forwards = p.forwardReports ?? [];
    if (forwards.length > 0 && !(to === "input_required" || (to !== null && RESULT_STATUSES.includes(to)) || blocking)) {
      reject("bad_request", "forwardReports 只能在转 input_required、写 blockedReason、交回结果（completed、partially_completed、failed）时附");
    }
    const patch: Partial<WorkOrder> = { updatedAt: d.now };
    if (p.progress !== undefined) patch.progress = p.progress;
    if (p.inputRequired !== undefined) patch.inputRequired = p.inputRequired;
    if (p.result !== undefined) patch.result = p.result;
    if (p.decisionsNeeded !== undefined) patch.decisionsNeeded = p.decisionsNeeded;
    if (p.refs !== undefined) patch.refs = { ...emptyWorkOrderRefs(), ...p.refs };
    if (blockedReason !== undefined) patch.blockedReason = blockedReason;
    if (forwards.length > 0) {
      const list = [...wo.forwardedReports];
      for (const f of forwards) {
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
    if (to) {
      patch.status = to;
      if (to === "working") {
        patch.inputRequired = p.inputRequired ?? null;
        if (wo.status === "submitted") patch.acceptedAt = d.now;
        // 拿到回答、转回 working：上次待拍板的问题已经有了答案，没重写就清掉。
        if (wo.status === "input_required" && p.decisionsNeeded === undefined) patch.decisionsNeeded = [];
      } else {
        // 转 input_required 或结束时，"受阻但不需要拍板"自动清空（D-102）。
        patch.blockedReason = null;
      }
      if (to === "rejected") patch.rejectReason = p.rejectReason!;
    }
    const merged = { ...wo, ...patch };
    // working 时不能同时受阻又待拍板（D-102）：只看这次写的。
    if (merged.status === "working" && merged.blockedReason && (p.decisionsNeeded?.length ?? 0) > 0) {
      reject("bad_request", "需要对方拍板的，请转 input_required；只是受阻、不需要拍板的，decisionsNeeded 写空数组");
    }
    if (WORK_ORDER_TERMINAL.includes(merged.status)) patch.closedAt = d.now;
    const next = d.update("workOrders", wo.id, patch);
    d.result = { workOrderId: wo.id, status: next.status };
  },
  "work_order.cancel"(d, cmd) {
    const p = (cmd.body as Extract<Command["body"], { type: "work_order.cancel" }>).payload;
    const wo = must(d, "workOrders", p.workOrderId, "任务单");
    // 下单的总 Dot 取消（by=dot，归属在 checkOwnership 里查过）；别的都算你取消的。
    const chief = p.by === "dot";
    if (chief && cmd.actor !== "dot") {
      // 不是 Dot 发的、但写了 by=dot（照 core 的 chiefOf）：载荷里的 dotId 必须是下单的总 Dot。身份在 checkIdentity 里查过。
      if (!p.dotId) reject("bad_request", "总 Dot 的操作要带 dotId");
      if (wo.issuerDotId !== must(d, "dots", p.dotId, "Dot").id) reject("forbidden", "这张任务单不是你下发的");
    }
    if (WORK_ORDER_TERMINAL.includes(wo.status)) reject("invalid_state", "任务单已经结束");
    if (chief && !p.reason.trim()) reject("bad_request", "取消任务单时请写明理由（reason）");
    d.update("workOrders", wo.id, {
      status: "canceled",
      canceledBy: chief ? "dot" : "user",
      blockedReason: null,
      closedAt: d.now,
      updatedAt: d.now,
      result: p.reason ? `已取消：${p.reason}` : "已取消",
    });
    // 挂在单上的信息搜集任务一起停（照 core 的 afterClosed）；总 Dot 自己登记的，去向写进它的工具结果。
    const infos = stopInfoTasksOf(d, wo.id);
    const issuerInfos = wo.issuerDotId ? infos.filter((o) => o.dotId === wo.issuerDotId && o.dotId !== wo.dotId) : [];
    d.result = { workOrderId: wo.id, status: "canceled", ...(chief ? infoOutcomesResult(issuerInfos) : {}) };
  },
  // Dot 之间的消息（m2-spec 3.2）：只做收件方的核对，不存消息、不发投递。收件方暂停、出错、上下文满时结果带 note（照 core 的 recipientNote）。
  "dot.mail.send"(d, cmd) {
    const p = (cmd.body as Extract<Command["body"], { type: "dot.mail.send" }>).payload;
    const from = must(d, "dots", p.dotId, "Dot");
    const to = d.get("dots", p.toDotId);
    if (!to) reject("not_found", `收件方 ${p.toDotId} 不存在`);
    if (to.id === from.id) reject("bad_request", "不能发给自己");
    rejectOldSession(d, to);
    if (p.forwardReports.length > 0 && roleOf(from) !== "specialist") reject("forbidden", "只有专业 Dot 能转交 Agent 的原始报告");
    const st = OFFLINE[to.status];
    d.result = { mailId: d.newId("dotMail"), ...(st ? { note: `「${clip(to.name, 60)}」（${to.id}）现在${st}，它恢复后才会看到` } : {}) };
  },
  // 总 Dot 建议新建 Dot（照 core 的 dot.propose，只做名字的核对和重名检查，不建请求）。身份在 checkIdentity 里查过。
  "dot.propose"(d, cmd) {
    const p = (cmd.body as Extract<Command["body"], { type: "dot.propose" }>).payload;
    if (!p.name.trim()) reject("bad_request", "请写建议的名字");
    const name = checkDotName(p.name);
    if (d.find("dots", {}).some((x) => x.name.trim() === name)) reject("conflict", `已经有叫「${clip(name, 60)}」的 Dot 了`);
    d.result = { requestId: d.newId("request") };
  },
  // ---- 里程碑 3：记忆和用户档案的最少语义（m3-spec 2.4、5.2、5.3）。真正的规则在 core（A 块），这里只为 runtime 的单测 ----
  "memory.create"(d, cmd) {
    const p = (cmd.body as Extract<Command["body"], { type: "memory.create" }>).payload;
    must(d, "dots", p.dotId, "Dot");
    const title = p.title.trim();
    if (!title) reject("bad_request", "标题不能为空");
    const same = d.find("memories", { dotId: p.dotId, status: "live" }).find((m) => m.title.trim().toLowerCase() === title.toLowerCase());
    if (same) reject("conflict", `已有同名的记忆 ${same.id}，用 memory_update 修改它`);
    const writeId = d.newId("memoryWrite");
    const m: Memory = {
      id: d.newId("memory"),
      dotId: p.dotId,
      rev: 1,
      status: "live",
      type: p.type,
      title,
      description: p.description.trim(),
      body: p.body,
      origin: p.origin,
      originRef: p.originRef,
      createdAt: d.now,
      updatedAt: d.now,
      createdBy: p.by,
      updatedBy: p.by,
      lastWriteId: writeId,
    };
    d.put("memories", m);
    d.result = { memoryId: m.id, rev: m.rev, writeId };
  },
  "memory.update"(d, cmd) {
    const p = (cmd.body as Extract<Command["body"], { type: "memory.update" }>).payload;
    const m = must(d, "memories", p.memoryId, "记忆");
    if (m.status === "deleted") reject("invalid_state", "这条记忆已经删除了，要用就新建一条");
    if (p.baseRev !== undefined && p.baseRev !== m.rev) reject("conflict", `这条记忆已经被改过（现在是第 ${m.rev} 版），请重新加载`);
    const patch: Partial<Memory> = {
      ...(p.type !== undefined ? { type: p.type } : {}),
      ...(p.title !== undefined ? { title: p.title.trim() } : {}),
      ...(p.description !== undefined ? { description: p.description.trim() } : {}),
      ...(p.body !== undefined ? { body: p.body } : {}),
      ...(p.origin !== undefined ? { origin: p.origin } : {}),
      ...(p.originRef !== undefined ? { originRef: p.originRef } : {}),
    };
    if (Object.entries(patch).every(([k, v]) => m[k as keyof Memory] === v)) reject("bad_request", "什么都没改");
    const writeId = d.newId("memoryWrite");
    const next = d.put("memories", { ...m, ...patch, rev: m.rev + 1, updatedAt: d.now, updatedBy: p.by, lastWriteId: writeId });
    d.result = { memoryId: next.id, rev: next.rev, writeId };
  },
  "memory.delete"(d, cmd) {
    const p = (cmd.body as Extract<Command["body"], { type: "memory.delete" }>).payload;
    const m = must(d, "memories", p.memoryId, "记忆");
    if (m.status === "deleted") reject("invalid_state", "这条记忆已经删除了");
    const writeId = d.newId("memoryWrite");
    const next = d.put("memories", { ...m, status: "deleted", rev: m.rev + 1, updatedAt: d.now, updatedBy: p.by, lastWriteId: writeId });
    d.result = { memoryId: next.id, rev: next.rev, writeId };
  },
  // 使用次数（m3-spec 4.6）：去重，一轮最多 50 条；不是这个 Dot 的、不存在的跳过。
  "memory.usage"(d, cmd) {
    const p = (cmd.body as Extract<Command["body"], { type: "memory.usage" }>).payload;
    const used = [...new Set(p.memoryIds)].slice(0, MEMORY_USAGE_MAX_PER_TURN);
    for (const id of used) {
      const m = d.get("memories", id);
      if (!m || m.dotId !== p.dotId) continue;
      const prev = d.get("memoryUsage", id);
      const u: MemoryUsage = { id, dotId: p.dotId, useCount: (prev?.useCount ?? 0) + 1, lastUsedAt: p.at };
      d.put("memoryUsage", u);
    }
    d.result = {};
  },
  // 改写用户档案（m3-spec 5.3）：总 Dot 的身份在 checkIdentity 里查过。不发投递和通知（A 块）。
  "user_profile.update"(d, cmd) {
    const p = (cmd.body as Extract<Command["body"], { type: "user_profile.update" }>).payload;
    const cur = d.get("userProfile", PROFILE_SCOPE) ?? emptyUserProfile();
    if (p.baseRev !== undefined && p.baseRev !== cur.rev) reject("conflict", `用户档案已经被改过（现在是第 ${cur.rev} 版），请重新加载`);
    const confirming = p.by === "user" && cur.updatedBy === "dot";
    if (p.body === cur.body && !confirming) reject("bad_request", "内容没有变化");
    const writeId = d.newId("memoryWrite");
    const next: UserProfile = {
      id: PROFILE_SCOPE,
      rev: cur.rev + 1,
      body: p.body,
      updatedAt: d.now,
      updatedBy: p.by,
      updatedByDotId: p.by === "dot" ? callerIdOf(d, cmd) : null,
      lastWriteId: writeId,
    };
    d.put("userProfile", next);
    d.result = { rev: next.rev, writeId };
  },
};
