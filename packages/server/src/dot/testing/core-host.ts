// SPDX-License-Identifier: GPL-3.0-or-later
// 测试用的宿主，建在 core 真正的决策函数上（@opendots/core 的 decide + MemoryState）：外部大脑的运行时（m5-spec 第 2 节）
// 用到的命令（dot.session.bind、dot.session.usage、dot.compaction.native_completed、dot.limit_resume_due……）都按 core 的规则处理，
// 不像 fake-host.ts 那样另写一份简化的语义。CommandSink + EventFeed + ReadStore，加上外部大脑的 Dot 的布置。
import {
  CODEX_RUNTIME_ID,
  Command as CommandSchema,
  CommandRejected,
  ID_PREFIX,
  eventStream,
  type Command,
  type CommandBodyInput,
  type CommandOutcome,
  type CommandType,
  type DotMessage,
  type EffectBody,
  type IdKind,
  type StoredEvent,
} from "@opendots/contracts";
import { MemoryState, decide, type Collection, type EffectWhere, type Entities, type FindOptions, type SumField, type Where } from "@opendots/core";
import type { Clock, CommandSink, DotCommandRecord, EventFeed, IdGen, MemorySearchResult, ReadStore, Receipt } from "../../types.ts";

export interface CoreProcessed {
  cmd: Command;
  outcome: CommandOutcome;
  /** 处理的时间（回执的 accepted_at）。 */
  at: string;
}

export class CoreHost implements CommandSink, EventFeed {
  readonly state = new MemoryState();
  readonly store: ReadStore;
  readonly clock: Clock & { advance(ms: number): void };
  readonly ids: IdGen;
  readonly processed: CoreProcessed[] = [];
  readonly events: StoredEvent[] = [];
  readonly effects: EffectBody[] = [];
  /** 决策函数里的意外错误（测试里应该为空）。 */
  readonly internalErrors: unknown[] = [];
  private readonly outcomes = new Map<string, CommandOutcome>();
  private readonly receipts = new Map<string, Receipt>();
  private readonly listeners = new Set<(e: StoredEvent) => void>();
  private ms = Date.parse("2026-11-19T01:00:00.000Z");
  private counter = 0;
  private cmdCounter = 0;

  constructor() {
    this.clock = {
      now: () => new Date(this.ms).toISOString(),
      nowMs: () => this.ms,
      advance: (ms: number) => {
        this.ms += ms;
      },
    };
    this.ids = { newId: (k: IdKind) => this.newId(k) };
    this.store = new CoreStore(this);
  }

  newId(kind: IdKind): string {
    this.counter += 1;
    return `${ID_PREFIX[kind]}_00000000-0000-7000-8000-${String(this.counter).padStart(12, "0")}`;
  }

  subscribe(listener: (e: StoredEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async submit(cmd: Command): Promise<CommandOutcome> {
    return this.process(cmd);
  }

  process(cmd: Command): CommandOutcome {
    const prev = this.outcomes.get(cmd.commandId);
    if (prev) {
      const dup = { ...prev, duplicate: true };
      this.processed.push({ cmd, outcome: dup, at: this.clock.now() });
      return dup;
    }
    const parsed = CommandSchema.safeParse(cmd);
    if (!parsed.success) throw new Error(`命令格式不对：${cmd.body.type} ${parsed.error.message}`);
    const now = this.clock.now();
    let outcome: CommandOutcome;
    try {
      const out = decide(this.state, parsed.data, { now, newId: (k) => this.newId(k) });
      const before = this.state.sequence;
      this.state.apply(out, cmd.commandId, now);
      outcome = { status: "accepted", commandId: cmd.commandId, sequence: this.state.sequence, result: out.result, duplicate: false };
      this.receipts.set(cmd.commandId, { commandId: cmd.commandId, commandType: cmd.body.type, status: "accepted", resultSequence: this.state.sequence, result: out.result, error: null });
      this.outcomes.set(cmd.commandId, outcome);
      this.processed.push({ cmd, outcome, at: now });
      this.publishSince(before, cmd.commandId, now);
      for (const e of out.effects) this.effects.push(e.body);
    } catch (err) {
      if (!(err instanceof CommandRejected)) this.internalErrors.push(err);
      const code = err instanceof CommandRejected ? err.code : "internal";
      const message = err instanceof Error ? err.message : String(err);
      outcome = { status: "rejected", commandId: cmd.commandId, code, message, duplicate: false };
      this.receipts.set(cmd.commandId, { commandId: cmd.commandId, commandType: cmd.body.type, status: "rejected", resultSequence: null, result: null, error: message });
      this.outcomes.set(cmd.commandId, outcome);
      this.processed.push({ cmd, outcome, at: now });
    }
    return outcome;
  }

  /** 以某个身份提交一条命令，被拒绝就抛错。 */
  run(actor: Command["actor"], body: CommandBodyInput, commandId?: string): CommandOutcome & { status: "accepted" } {
    this.cmdCounter += 1;
    const out = this.process({ commandId: commandId ?? `cmd:test:${this.cmdCounter}`, actor, issuedAt: this.clock.now(), body: body as Command["body"] });
    if (out.status !== "accepted") throw new Error(`命令 ${body.type} 被拒绝：${out.code} ${out.message}`);
    return out;
  }

  /** 接受了的某种命令（按先后）。 */
  accepted<T extends CommandType>(type: T): Extract<Command["body"], { type: T }>["payload"][] {
    return this.processed.filter((p) => p.cmd.body.type === type && p.outcome.status === "accepted" && !p.outcome.duplicate).map((p) => p.cmd.body.payload as never);
  }

  /** 被拒绝的命令（测试里查有没有意外的拒绝）。 */
  rejected(): CoreProcessed[] {
    return this.processed.filter((p) => p.outcome.status === "rejected");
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

  receipt(commandId: string): Receipt | null {
    return this.receipts.get(commandId) ?? null;
  }

  /** 和 SqliteStore.dotCommands 一样（m5-spec 2.10）：这个会话 since 及以后被接受的命令；这里另外核对 actor=dot。 */
  dotCommands(sessionId: string, since: string): DotCommandRecord[] {
    const prefix = `cmd:dot:${sessionId}:`;
    return this.processed
      .filter((p) => p.outcome.status === "accepted" && !p.outcome.duplicate && p.cmd.actor === "dot" && p.cmd.commandId.startsWith(prefix) && p.at >= since)
      .map((p) => ({ commandId: p.cmd.commandId, commandType: p.cmd.body.type, result: p.outcome.status === "accepted" ? p.outcome.result : null, acceptedAt: p.at }));
  }
}

class CoreStore implements ReadStore {
  private readonly host: CoreHost;
  constructor(host: CoreHost) {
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
    return this.host.receipt(commandId);
  }
  dotCommands(sessionId: string, since: string): DotCommandRecord[] {
    return this.host.dotCommands(sessionId, since);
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
  searchMemories(): MemorySearchResult {
    return { hits: [], method: "scan" };
  }
}

/** Codex 条目检测为可用、工具锁定核对通过（m5-spec 3.4），之后才能建外部大脑的 Dot。 */
export function codexReady(host: CoreHost): void {
  host.run("runtime", { type: "runtime.ensure_builtin", payload: {} });
  host.run("runtime", {
    type: "runtime.probe_result",
    payload: {
      runtimeId: CODEX_RUNTIME_ID,
      status: {
        state: "ready",
        version: "0.169.0",
        dotToolCheck: {
          version: "0.169.0",
          model: "gpt-5.5",
          configFingerprint: "sha256:x",
          ok: true,
          visibleTools: ["mcp__opendots_dot/capabilities"],
          message: null,
          checkedAt: "2026-11-19T00:00:00.000Z",
        },
      },
    },
  } as CommandBodyInput);
}

export const CODEX_BRAIN = { kind: "codex", runtimeId: CODEX_RUNTIME_ID, model: null, effort: null, contextWindow: null } as const;

/** 建一个 Codex 大脑的 Dot（还没有会话：运行时的 rotate(null) 开第一个）。 */
export function createCodexDot(host: CoreHost, extra: Record<string, unknown> = {}): string {
  const out = host.run("user", { type: "dot.create", payload: { name: "codex 总管", charter: "统筹", role: "chief", model: null, brain: CODEX_BRAIN, ...extra } } as CommandBodyInput);
  return (out.result as { dotId: string }).dotId;
}
