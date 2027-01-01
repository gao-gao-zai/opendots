// SPDX-License-Identifier: GPL-3.0-or-later
import { configDraftFromText } from "./settings-assistance.ts";
import { requestedConfigChange, configBatch, declinedConfigEdit } from "./config-changes.ts";
import type { ConversationIntent } from "./conversation-intent.ts";
import { materialInstruction, referencedFact } from "./conversation-language.ts";

/** A model may suggest a single numeric difference. This never represents
 * account, credential, resource, command, approval or executable input. */
export const suggestedNumericFields = [
  "maxConcurrentAgents", "maxConcurrentHostAgents", "patrol.intervalMin", "info.maxConcurrent",
  "info.maxPages", "workspace.checkTimeoutMin", "workspace.initTimeoutMin",
] as const;
export type SuggestedNumericEdit = { field: typeof suggestedNumericFields[number]; value: number };

/** Optional display data from a tool-free answer. No target, authority or command payload. */
export type ConversationSuggestion =
  | { kind: "proposal"; draft: string }
  | { kind: "config_edit"; edit?: SuggestedNumericEdit; draft?: never }
  | { kind: "clarify" | "status" | "evidence" | "config_help" | "control"; draft?: never };

/** A UI hint for the per-turn history selector, never consent to send a record.
 * Users can change the selection. No task or device can be inferred from it. */
export function needsConversationContext(raw: string): boolean {
  const text = raw.trim();
  if (materialInstruction(text) || !text) return false;
  return /(?:你(?:刚才|刚刚|上面|之前)?(?:说|提|建议|推荐|给出)|刚才|刚刚|上面|上文|上次|先前|此前|上一(?:条|轮|个)|上个(?:回答|问题|回复)|前面|前文|前者|后者|原方案|第[一二三四五六七八九十\d]+(?:个|种|套|条|项)?方案)/u.test(text)
    || /^(?:那就|就按|照你|按你|还是用|按原来|第二个|换一个|接着|继续|展开讲|然后呢|那[么这它个]|这(?:个|种|样|里|段|句|两|几)|它(?:的|们|呢|能|会|有|是)|为什么呢)/u.test(text);
}

/** Decide whether an utterance needs interpretation in the already-confirmed
 * answer turn. A true result does not authorize the call. Explicit fact reads,
 * safety controls and local, no-charge forms remain available without a model. */
export function preferIntentModel(raw: string, local: ConversationIntent, context: "independent" | "selectable" | "reference"): boolean {
  const text = raw.trim();
  if (!text || text.startsWith("/") || text.length > 1500) return false;
  if (local.kind === "control" || local.kind === "fact" || declinedConfigEdit(text)) return false;
  if (local.kind === "config") return local.intent === "edit" && !configDraftFromText(text) &&
    !requestedConfigChange(text) && configBatch(text) === null && !text.startsWith("{");
  if (local.kind === "answer") return !local.restrictions?.length;
  if (local.kind === "clarify") {
    if (local.reason === "stop-scope" || referencedFact(text)) return false;
    // A stand-alone prompt cannot resolve an ambiguous change against
    // missing history. Ask locally instead of offering a paid guess.
    if (context === "independent" && needsConversationContext(text)) return false;
    // "mixed" also covers ordinary anaphora and imprecisely phrased
    // preferences. Keep ambiguous actions and prohibitions local.
    if (local.reason === "mixed") return !/暂停|停止|停下|停写|恢复|取消|改派|转交|删除|清空|移除|发布|部署|合并|安装|卸载|付款|支付|发送|别|不要|不准|禁止|不得|不改|不写|暂不/u.test(text);
  }
  if (/^(?:请)?新建目标[：:]/u.test(text)) return false;
  // An unresolved follow-up should not be entered as a self-contained job.
  // Keep an explicit numbered reference available to the existing plan picker.
  if (local.kind === "proposal" && context === "reference" && /第[一二三四五六七八九十\d]+(?:个|种)?方案/u.test(text)) return false;
  if (needsConversationContext(text)) return true;
  return local.kind === "proposal" && /[?？]|(?:可不可以|能不能|要不要|是不是|解释|比如|例如|建议|合适吗|会怎样)/u.test(text);
}
