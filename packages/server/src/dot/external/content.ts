// SPDX-License-Identifier: GPL-3.0-or-later
// 外部大脑的批和开头内容（m5-spec 2.7、2.8、2.10、2.12）：一批合成一条，带信封；每个投递条目带 delivery=<投递编号>，
// 恢复后对账（userMessages）按它认出哪些批其实已经送达。开头内容、补发、压缩的说明都是这一批里平台的条目。
import type { Delivery } from "@opendots/contracts";
import { renderBatch, renderItem, type BatchExtra } from "@opendots/core";
import { localTimeWithOffset } from "../batch.ts";
import { parseEnvelope } from "../compaction/envelope-items.ts";
import { COMPACTION_FLUSH_TEXT } from "../runtime.ts";

/** 压缩后补发时，补发内容前面的一句（m5-spec 2.12 第 3 步、第一层兜底）。 */
export const RESEED_NOTE = "上下文刚压缩过。下面是平台补发的用户档案、你的记忆索引和完整状态板，以它们为准。";

/** 接替出来的新会话开头的一句（m5-spec 2.12 第二层兜底第 3 步）。 */
export const HANDOVER_SEED_INTRO =
  "这是接替上一个会话的新会话。下面依次是：上一个会话的摘要（没有摘要时是平台写的现状说明）、用户之前说过的原话、用户档案、你的记忆索引、完整状态板。";

/** 对方自己压缩了，对话记录里那条标记消息的文字（m5-spec 2.9）。 */
export function brainCompactedText(kind: "codex" | "claude"): string {
  return `${kind === "codex" ? "Codex" : "Claude"} 在这里压缩了上下文`;
}

/**
 * compact() 的摘要要求（m5-spec 2.12 第 2 步）：目标、进展、关键决定、下一步、关键上下文、在办任务、没回复的问题。
 * 驱动不支持带要求（capabilities.compactInstructions 为 false）时忽略。
 */
export const COMPACT_INSTRUCTIONS = [
  "请把到目前为止的对话压缩成一份结构化的摘要，供你接着工作用。按下面几节写，每节简明扼要：",
  "1. 目标：用户和任务单要你做成什么。",
  "2. 进展：已经做完的、正在做的。",
  "3. 关键决定：做过的决定和理由。",
  "4. 下一步：接下来要做的事。",
  "5. 关键上下文：编号（Agent、任务单、工作区、项目、请求）、分支、文件路径等以后还要用的信息。",
  "6. 在办任务：还没结束的任务单和 Agent，各自的状态。",
  "7. 没回复的问题：用户或其他 Dot 问了还没回复的。",
  "只写摘要，不要调用工具。",
].join("\n");

/** 一个投递条目带上投递编号：信封头里的 delivery 属性（恢复后对账用）。 */
function withDeliveryId(d: Delivery): Delivery {
  return { ...d, attrs: { ...d.attrs, delivery: d.id } };
}

/**
 * 拼一批（m5-spec 2.8）：`lead` 是放在投递前面的平台条目（开头内容、补发、补说明；已经是 renderItem 拼好的条目，不带批头和结束标记），
 * `extras` 是末尾的状态更新（m2-spec 3.3）。信封标记、批头、结束标记和 pi 的批一样（renderBatch）。
 */
export function renderExternalBatch(nonce: string, atMs: number, deliveries: readonly Delivery[], lead: readonly string[], extras: readonly BatchExtra[]): string {
  const text = renderBatch(nonce, localTimeWithOffset(atMs), deliveries.map(withDeliveryId), extras);
  if (lead.length === 0) return text;
  const nl = text.indexOf("\n");
  return `${text.slice(0, nl)}\n${lead.join("\n")}${text.slice(nl)}`;
}

/** 存记忆那一轮的输入（m5-spec 2.12 第 1 步）：和 API Dot 同一段话（COMPACTION_FLUSH_TEXT），平台信封。 */
export function renderFlushBatch(nonce: string, atMs: number): string {
  return renderBatch(nonce, localTimeWithOffset(atMs), [], [{ kind: "compaction_flush", text: COMPACTION_FLUSH_TEXT }]);
}

/** 只有平台条目的一批（补发、补说明，没有投递）。 */
export function renderPlatformBatch(nonce: string, atMs: number, items: readonly string[]): string {
  return `<<od:${nonce}:batch ${localTimeWithOffset(atMs)}>>\n${items.join("\n")}\n<<od:${nonce}:end>>`;
}

/**
 * 文字里这个会话的信封里带的投递编号（m5-spec 2.8 的对账）：投递条目头里的 delivery 属性。
 * 接替时带进种子的用户原话（kind=earlier_user_message）也有 delivery 属性，它不算这次送达，跳过。
 */
export function deliveryIdsIn(text: string, nonce: string): string[] {
  const out: string[] = [];
  for (const it of parseEnvelope(text, nonce).items) {
    const id = it.attrs.delivery;
    if (id && it.kind !== "earlier_user_message" && !out.includes(id)) out.push(id);
  }
  return out;
}

/** 一条存下的批里的全部条目（头加正文，不带批头和结束标记）：接替的种子随第一批送时，拼进同一个信封。 */
export function itemsOf(text: string, nonce: string): string[] {
  return parseEnvelope(text, nonce).items.map((it) => text.slice(it.start, it.end));
}

/** 补发的条目（m5-spec 2.12）：一句说明，加开头内容的各项。 */
export function reseedItems(nonce: string, seedItems: readonly string[]): string[] {
  return [renderItem(nonce, "platform", "compaction", {}, RESEED_NOTE), ...seedItems];
}

/** 平台重启打断了一轮（输入已经确认送达），Claude 恢复后不会接着做，平台送这一句（m5-spec 4.10）。 */
export const RESTART_INTERRUPTED_TEXT = "上一轮被重启打断，请接着处理。";

/** "上一轮被重启打断"的平台通知条目（m5-spec 4.10、场景 127）。 */
export function restartInterruptedItem(nonce: string): string {
  return renderItem(nonce, "platform", "platform_notice", {}, RESTART_INTERRUPTED_TEXT);
}

/**
 * 中断后补说明（m5-spec 2.10）：命令已经提交了、模型却可能没看到结果的操作。一条平台说明，放在下一批的第一项。
 */
export function missedResultsItem(nonce: string, calls: readonly { name: string; text: string }[]): string {
  const lines = calls.map((c) => `- ${c.name}：${c.text}`);
  return renderItem(
    nonce,
    "platform",
    "platform_notice",
    {},
    `上一轮中途断了（大脑进程退出、被打断或平台重启）。下面这些操作平台已经执行了，结果你可能没看到，不要重复做：\n${lines.join("\n")}`,
  );
}
