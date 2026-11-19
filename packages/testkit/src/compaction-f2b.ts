// SPDX-License-Identifier: GPL-3.0-or-later
// 压缩场景（m3-spec 10.2 的 80～85、88 和 86 的后半）共用的小工具：调触发点、按触发点给回复的用量、
// 读一个会话的消息、某个 Dot 的压缩记录、命令回执、闸门（让假模型的某一步停住，测试决定什么时候放行）。
// 只读库、不改平台的代码；不联网。
import { getInitialSystemMessage, type AssistantMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import { apiModelOf, type DotCompaction, type DotMessage } from "@opendots/contracts";
import { envelopeItems, type EnvelopeItem } from "./envelope.ts";
import { fauxAssistantMessage, messageText, textOf, withUsage, type DotStep } from "./faux-dot.ts";
import type { Scenario } from "./scenario.ts";

/** 改设置（settings.update，按组合并）。 */
export async function patchSettings(sc: Scenario, patch: Record<string, unknown>): Promise<void> {
  await sc.run("user", { type: "settings.update", payload: { patch } });
}

/** 触发点设成 tokens（usage.warnAbsoluteTokens；窗口 × 0.8 比它大时就是它，m3-spec 7.1）。 */
export async function setTrigger(sc: Scenario, tokens: number): Promise<void> {
  await patchSettings(sc, { usage: { warnAbsoluteTokens: tokens } });
}

/** 一条回复，读数正好是 tokens（输入 tokens、输出 0，totalTokens = tokens）：用来精确命中触发点、硬上限。 */
export function replyAt(reply: string | AssistantMessage, tokens: number): DotStep {
  const msg = typeof reply === "string" ? fauxAssistantMessage(reply) : reply;
  return withUsage(msg, { input: tokens, output: 0 });
}

/** 一个会话的全部消息（含 excluded 的），按序号。 */
export function sessionRows(sc: Scenario, sessionId: string): DotMessage[] {
  return sc.find("dotMessages", { sessionId }).sort((a, b) => a.ordinal - b.ordinal);
}

/** 一条消息的文字（system 消息按 pi 的写法取）。 */
export function rowText(m: DotMessage): string {
  return messageText(m.message as never) || textOf(m.message);
}

/** 一条消息里拆出的信封条目。 */
export function rowItems(m: DotMessage): EnvelopeItem[] {
  return envelopeItems(rowText(m));
}

/** 消息里有没有某种 kind 的条目。 */
export function hasItemKind(m: DotMessage, kind: string): boolean {
  return rowItems(m).some((x) => x.kind === kind);
}

/** 请求里有没有某种 kind 的条目（看每一条消息）。 */
export function requestHasItemKind(ctx: TranscriptContext, kind: string): boolean {
  return ctx.messages.some((m) => envelopeItems(messageText(m)).some((x) => x.kind === kind));
}

/** 请求开头那条 system 消息带的工具集（pi-ai 1.5.2 把工具放在 toolsAdded）。 */
export function requestTools(ctx: TranscriptContext): { name: string }[] {
  const sys = getInitialSystemMessage(ctx.messages) as { toolsAdded?: { name: string }[] } | undefined;
  return sys?.toolsAdded ?? [];
}

/** 某个 Dot 的压缩记录，按开始时间（同一时间按编号，编号是 uuidv7，随时间递增）。 */
export function compactionsOf(sc: Scenario, dotId: string): DotCompaction[] {
  return sc.find("dotCompactions", { dotId }).sort((a, b) => (a.startedAt === b.startedAt ? a.id.localeCompare(b.id) : a.startedAt.localeCompare(b.startedAt)));
}

/** 命令回执（command_receipts 表）。 */
export interface ReceiptRow {
  commandId: string;
  status: "accepted" | "rejected";
  error: { code: string; message: string } | null;
}

/** 回执里的错误只留错误码和文字（details 不看）。 */
function pickError(e: { code: string; message: string }): { code: string; message: string } {
  return { code: e.code, message: e.message };
}

/** 某种命令的全部回执，按写入顺序。 */
export function receiptsOf(sc: Scenario, commandType: string): ReceiptRow[] {
  const rows = sc.app.db.raw.prepare("SELECT command_id, status, error FROM command_receipts WHERE command_type = ? ORDER BY rowid").all(commandType) as {
    command_id: string;
    status: "accepted" | "rejected";
    error: string | null;
  }[];
  return rows.map((r) => ({ commandId: r.command_id, status: r.status, error: r.error ? pickError(JSON.parse(r.error) as { code: string; message: string }) : null }));
}

/** 某种动作在 effects 表里的行（状态、尝试次数）。 */
export function effectsOf(sc: Scenario, effectType: string): { effectId: string; status: string; attempts: number; payload: Record<string, unknown> }[] {
  const rows = sc.app.db.raw.prepare("SELECT effect_id, status, attempt_count, payload_json FROM effects WHERE effect_type = ? ORDER BY rowid").all(effectType) as {
    effect_id: string;
    status: string;
    attempt_count: number;
    payload_json: string;
  }[];
  return rows.map((r) => ({ effectId: r.effect_id, status: r.status, attempts: r.attempt_count, payload: JSON.parse(r.payload_json) as Record<string, unknown> }));
}

/**
 * 闸门：假模型的某一步停在这里，直到测试放行（open）。entered 在有请求停住时 resolve。
 * 不看请求的中止信号（FauxDotModel 的脚本拿不到它）：关停时要先放行，faux provider 发现请求已经中止，回"已中止"。
 */
export class StepGate {
  readonly entered: Promise<void>;
  private readonly opened: Promise<void>;
  private enter!: () => void;
  private release!: () => void;
  constructor() {
    this.entered = new Promise((r) => (this.enter = r));
    this.opened = new Promise((r) => (this.release = r));
  }
  open(): void {
    this.release();
  }
  /** 停在闸门前的一步：放行后回复 reply。 */
  step(reply: AssistantMessage | (() => AssistantMessage)): DotStep {
    return async () => {
      this.enter();
      await this.opened;
      return typeof reply === "function" ? reply() : reply;
    };
  }
}

/** 把 Dot 的模型窗口设成 window（dot.update 的 model.contextWindow，必须是正数；窗口为 0 的模型要用 FauxDotModel 的 contextWindow: 0）。 */
export async function setWindow(sc: Scenario, window: number, dotId = sc.dotId): Promise<void> {
  const cur = apiModelOf(sc.get("dots", dotId));
  await sc.run("user", { type: "dot.update", payload: { dotId, model: { ...cur, contextWindow: window } } });
  await sc.settle();
}
