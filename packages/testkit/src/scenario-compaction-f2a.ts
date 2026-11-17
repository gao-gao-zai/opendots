// SPDX-License-Identifier: GPL-3.0-or-later
// 压缩场景（m3-spec 10.2 的 75～79，和 68、72 的后半）共用的小工具：
// - 读压缩记录、会话的消息（含 excluded 的）、某条命令排的动作；
// - 按 m3-spec 7.6 的算法重算新会话的估算（系统提示词 + 工具集 + 每条消息 JSON 的 estimateTextTokens）；
// - 卡住一次模型请求的闸门（脚本步骤等测试放行），压缩做到一半时在测试里插手；
// - 消息里的文字、拆出的信封条目。
// 都不联网、不 sleep：等待一律等某个 Promise 或者某个状态出现。
import type { AssistantMessage, TranscriptContext } from "@earendil-works/pi-ai";
import type { Command, DotCompaction, DotMessage, DotSession } from "@opendots/contracts";
import { estimateTextTokens } from "../../server/src/dot/stream.ts";
import { envelopeItems, type EnvelopeItem } from "./envelope.ts";
import { textOf, type DotStep } from "./faux-dot.ts";
import type { Scenario } from "./scenario.ts";

/** 一个 Dot 的压缩记录，按开始时间。 */
export function compactionsOf(sc: Scenario, dotId: string): DotCompaction[] {
  return sc.find("dotCompactions", { dotId }).sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : a.id < b.id ? -1 : 1));
}

/** 一个会话的全部消息（含 excluded 的），按序号。 */
export function sessionRows(sc: Scenario, sessionId: string): DotMessage[] {
  return sc.find("dotMessages", { sessionId }).sort((a, b) => a.ordinal - b.ordinal);
}

/** 一条落库消息（pi 的消息）的文字：system 消息的 content 是字符串，其他按 textOf。 */
export function rowText(m: DotMessage | { message: unknown }): string {
  const msg = m.message as { content?: unknown };
  if (typeof msg.content === "string") return msg.content;
  return textOf(msg);
}

/** 一条落库消息里拆出的信封条目。 */
export function rowItems(m: DotMessage | { message: unknown }): EnvelopeItem[] {
  return envelopeItems(rowText(m));
}

/** 一条落库消息里的工具调用（助手消息）。 */
export function rowToolCalls(m: DotMessage): { id: string; name: string; arguments: Record<string, unknown> }[] {
  const msg = m.message as AssistantMessage;
  if (msg.role !== "assistant") return [];
  return msg.content.filter((c) => c.type === "toolCall").map((c) => c as unknown as { id: string; name: string; arguments: Record<string, unknown> });
}

/** 某条命令排下的动作（effects 表）：类型和负载。 */
export function effectsOf(sc: Scenario, commandId: string): { type: string; payload: Record<string, unknown> }[] {
  const rows = sc.app.db.raw.prepare("SELECT effect_type, payload_json FROM effects WHERE command_id = ? ORDER BY created_at, effect_id").all(commandId) as {
    effect_type: string;
    payload_json: string;
  }[];
  return rows.map((r) => ({ type: r.effect_type, payload: JSON.parse(r.payload_json) as Record<string, unknown> }));
}

/** 某一类动作（全部，按创建先后）。 */
export function effectsOfType(sc: Scenario, type: string): { commandId: string; payload: Record<string, unknown>; status: string }[] {
  const rows = sc.app.db.raw.prepare("SELECT command_id, payload_json, status FROM effects WHERE effect_type = ? ORDER BY created_at, effect_id").all(type) as {
    command_id: string;
    payload_json: string;
    status: string;
  }[];
  return rows.map((r) => ({ commandId: r.command_id, payload: JSON.parse(r.payload_json) as Record<string, unknown>, status: r.status }));
}

/** 一条消息的估算（m3-spec 7.1：pi 消息 JSON.stringify 后 estimateTextTokens）。 */
export function messageTokens(message: unknown): number {
  return estimateTextTokens(JSON.stringify(message) ?? "");
}

/**
 * 按 m3-spec 7.6 重算新会话的估算：系统提示词 + 工具集（JSON） + 每条消息（JSON），都用 estimateTextTokens。
 * 和 DotCompaction.tokensAfter、新会话的 lastContextTokens 比。
 */
export function newSessionEstimate(session: Pick<DotSession, "systemPrompt" | "tools">, rows: readonly DotMessage[]): number {
  return estimateTextTokens(session.systemPrompt) + estimateTextTokens(JSON.stringify(session.tools)) + rows.reduce((n, r) => n + messageTokens(r.message), 0);
}

/** m3-spec 7.6：复制原文时结果换成占位的读工具（照规格写一份，不用产品代码里的常量）。 */
export const SPEC_READ_TOOLS: readonly string[] = ["agent_read", "work_order_read", "info_read", "workspace_read", "memory_view", "dot_memory_index"];

/** m3-spec 7.6 的占位文字。 */
export function specReadPlaceholder(toolName: string): string {
  return `[压缩时省略：${toolName} 的结果。需要时重新调用。]`;
}

/**
 * 按 m3-spec 7.6 复制一条旧消息后的样子：助手消息 usage 清零；placeholder 为 true 时读工具（SPEC_READ_TOOLS）的结果换成一行占位。
 * 和新会话里复制过去的消息逐字节比。
 */
export function copiedMessage(row: DotMessage, placeholder = false): Record<string, unknown> {
  const msg = structuredClone(row.message) as Record<string, unknown>;
  if (msg.role === "assistant" && "usage" in msg) {
    msg.usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  }
  if (placeholder && msg.role === "toolResult" && typeof msg.toolName === "string" && SPEC_READ_TOOLS.includes(msg.toolName)) {
    msg.content = [{ type: "text", text: specReadPlaceholder(msg.toolName) }];
    delete msg.details;
  }
  return msg;
}

/** 按复制后的样子算一条旧消息的大小（切点按它累计，m3-spec 7.6）。 */
export function copiedTokens(row: DotMessage, placeholder = false): number {
  return messageTokens(copiedMessage(row, placeholder));
}

/** 改设置（settings.update）。 */
export function patchSettings(sc: Scenario, patch: Record<string, unknown>): Promise<unknown> {
  return sc.run("user", { type: "settings.update", payload: { patch } });
}

/** 一个从测试里放行的闸门：脚本步骤停在 pass() 上，测试 await entered 知道它到了，open() 放行。 */
export class StepGate {
  readonly entered: Promise<TranscriptContext>;
  isEntered = false;
  private enter!: (ctx: TranscriptContext) => void;
  private readonly opened: Promise<void>;
  open!: () => void;
  constructor() {
    this.entered = new Promise((r) => (this.enter = r));
    this.opened = new Promise((r) => (this.open = r));
  }
  /** 包一步脚本：请求到了先停下，放行后再给出这一步的回复。 */
  wrap(step: DotStep): DotStep {
    return async (ctx) => {
      this.isEntered = true;
      this.enter(ctx);
      await this.opened;
      return typeof step === "function" ? step(ctx) : step;
    };
  }
}

/** 系统提示词里最后一节状态板（"# 状态板（平台在 "到末尾）；没有返回 null。 */
export function boardSectionOf(systemPrompt: string): string | null {
  const i = systemPrompt.lastIndexOf("\n# 状态板（平台在 ");
  return i < 0 ? null : systemPrompt.slice(i + 1);
}

/** 卡住的一条命令提交：entered 给出被卡住的命令，open() 放行。 */
export interface HeldCommand {
  readonly entered: Promise<Command>;
  isEntered: boolean;
  open(): void;
}

/**
 * 卡住第一条满足条件的命令提交（进总线之前），把命令交给测试看（DotRuntime、看门狗都经 app.bus.submit 提交）。
 * 和 test/helpers/g3-board-patrol.ts 的 holdCommand 一样，只是多给出命令本身。
 */
export function holdSubmit(sc: Scenario, pred: (cmd: Command) => boolean): HeldCommand {
  const bus = sc.app.bus;
  const orig = bus.submit.bind(bus);
  let enter!: (cmd: Command) => void;
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  const held: HeldCommand = { entered: new Promise((r) => (enter = r)), isEntered: false, open: () => open() };
  let used = false;
  bus.submit = async (cmd: Command) => {
    if (!used && pred(cmd)) {
      used = true;
      held.isEntered = true;
      enter(cmd);
      await opened;
    }
    return orig(cmd);
  };
  return held;
}
