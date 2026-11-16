// SPDX-License-Identifier: GPL-3.0-or-later
// 测试用的模拟器：内存读模型 + 固定时钟 + 确定性的编号。core 和 testkit 的测试都用它。
import {
  Command,
  CommandRejected,
  ID_PREFIX,
  type Actor,
  type CommandBody,
  type CommandBodyInput,
  type EffectRecord,
  type EffectResultOf,
  type EffectType,
  type EventBody,
  type IdKind,
} from "@opendots/contracts";
import { decide } from "./decide.ts";
import { MemoryState } from "./memory.ts";
import type { StateView } from "./state.ts";

type CommandInput = CommandBodyInput;

export interface SubmitOk {
  ok: true;
  result: unknown;
  events: EventBody[];
  effects: EffectRecord[];
}
export interface SubmitRejected {
  ok: false;
  code: string;
  message: string;
}

/**
 * 测试里以 actor=dot 提交、没给命令编号的命令：照 Dot 工具调用的写法补一个 cmd:dot:<会话>:<序号>:0（m2-spec 3.2，
 * 决策函数从命令编号认调用方）。调用方按载荷猜：dotId，或者 Agent、请求所属的 Dot；只有一个 Dot 时就是它。
 * 猜不出来、或者它还没有会话，返回 null，由调用方退回原来的编号（决策函数会以 forbidden 拒绝）。
 */
export function dotCommandIdFor(view: Pick<StateView, "get" | "find">, body: CommandInput, position: string | number): string | null {
  const p = (body.payload ?? {}) as Record<string, unknown>;
  const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
  let dotId = str(p.dotId);
  if (!dotId && str(p.agentId)) dotId = view.get("agents", str(p.agentId)!)?.dotId ?? null;
  if (!dotId && str(p.requestId)) dotId = view.get("requests", str(p.requestId)!)?.dotId ?? null;
  if (!dotId) {
    const dots = view.find("dots", {});
    if (dots.length === 1) dotId = dots[0]!.id;
  }
  const sid = dotId ? view.get("dots", dotId)?.currentSessionId : null;
  return sid ? `cmd:dot:${sid}:${position}:0` : null;
}

export class CoreSim {
  readonly state = new MemoryState();
  private ms: number;
  private counter = 0;
  private cmdCounter = 0;

  constructor(start = "2026-01-01T00:00:00.000Z") {
    this.ms = Date.parse(start);
  }

  get now(): string {
    return new Date(this.ms).toISOString();
  }

  advance(ms: number): void {
    this.ms += ms;
  }

  newId(kind: IdKind): string {
    this.counter += 1;
    return `${ID_PREFIX[kind]}_00000000-0000-7000-8000-${String(this.counter).padStart(12, "0")}`;
  }

  /** 提交一条命令；被拒绝时返回 ok: false。 */
  try(actor: Actor, body: CommandInput, commandId?: string): SubmitOk | SubmitRejected {
    this.cmdCounter += 1;
    const id = commandId ?? (actor === "dot" ? dotCommandIdFor(this.state, body, this.cmdCounter) : null) ?? `cmd:test:${this.cmdCounter}`;
    const cmd = Command.parse({ commandId: id, actor, issuedAt: this.now, body });
    try {
      const out = decide(this.state, cmd, { now: this.now, newId: (k) => this.newId(k) });
      this.state.apply(out, cmd.commandId, this.now);
      return { ok: true, result: out.result, events: out.events, effects: out.effects.map((e) => this.state.effectRows.get(e.effectId)!) };
    } catch (e) {
      if (e instanceof CommandRejected) return { ok: false, code: e.code, message: e.message };
      throw e;
    }
  }

  /** 提交一条命令，被拒绝就抛错。 */
  run(actor: Actor, body: CommandInput, commandId?: string): SubmitOk {
    const r = this.try(actor, body, commandId);
    if (!r.ok) throw new Error(`命令 ${body.type} 被拒绝：${r.code} ${r.message}`);
    return r;
  }

  pending(type?: EffectType, where?: (e: EffectRecord) => boolean): EffectRecord[] {
    return [...this.state.effectRows.values()].filter((e) => e.status === "pending" && (!type || e.body.type === type) && (!where || where(e)));
  }

  /** 取唯一一个待执行的某种动作。 */
  one(type: EffectType, where?: (e: EffectRecord) => boolean): EffectRecord {
    const xs = this.pending(type, where);
    if (xs.length !== 1) throw new Error(`期望一个 ${type}，实际 ${xs.length} 个`);
    return xs[0]!;
  }

  /** 执行器：动作成功。 */
  succeed<T extends EffectType>(e: EffectRecord, result: EffectResultOf<T> | Record<string, never> = {} as never): SubmitOk {
    this.state.setEffectStatus(e.effectId, "running", this.now);
    const r = this.run("executor", { type: "effect.result", payload: { effectId: e.effectId, effectType: e.body.type, outcome: "succeeded", result } }, `cmd:eff:${e.effectId}`);
    this.state.setEffectStatus(e.effectId, "succeeded", this.now);
    return r;
  }

  /** 执行器：动作失败（重试用尽）。 */
  fail(e: EffectRecord, error: string, failure?: { failureKind: string; message: string }): SubmitOk {
    this.state.setEffectStatus(e.effectId, "running", this.now);
    const r = this.run(
      "executor",
      { type: "effect.result", payload: { effectId: e.effectId, effectType: e.body.type, outcome: "failed", result: failure ?? null, error } },
      `cmd:eff:${e.effectId}`,
    );
    this.state.setEffectStatus(e.effectId, "failed", this.now);
    return r;
  }

  /** 适配器事件。 */
  ingest(agentId: string, event: Extract<CommandBody, { type: "agent.event.ingest" }>["payload"]["event"] | Record<string, unknown>): SubmitOk {
    const a = this.state.get("agents", agentId)!;
    this.cmdCounter += 1;
    return this.run("adapter", { type: "agent.event.ingest", payload: { agentId, generation: a.generation, seq: this.cmdCounter, at: this.now, event: event as never } });
  }

  get<C extends Parameters<MemoryState["get"]>[0]>(c: C, id: string) {
    const e = this.state.get(c, id);
    if (!e) throw new Error(`${c} ${id} 不存在`);
    return e;
  }
}
