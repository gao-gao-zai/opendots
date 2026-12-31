// SPDX-License-Identifier: GPL-3.0-or-later
import { configBatch, configFollowUp, configTargetClarification, declinedConfigEdit, requestedConfigChange } from "./config-changes.ts";
import { instructionClauses, materialInstruction, referencedFact } from "./conversation-language.ts";
import { ambiguousOperation, naturalIntent, naturalOperation, type NaturalOperation } from "./natural-intent.ts";

export type ConversationIntent =
  | { kind: "answer"; restrictions?: string[] }
  | { kind: "fact"; operation: NaturalOperation }
  | { kind: "control"; operation: NaturalOperation }
  | { kind: "proposal"; text: string }
  | { kind: "config"; intent: "help" | "edit" | "declined" | "follow-up"; text: string }
  | { kind: "clarify"; reason: "target" | "mixed" | "stop-scope"; explanation?: string };

export interface ConversationIntentOptions {
  /** Supplied by an authenticated entry point; message text cannot establish it. */
  source?: "owner" | "material";
  /** A verified card/explicit selection, never a lone historical task. */
  reference?: "none" | "explicit";
  entry?: "new" | "existing";
}

/** One local routing decision shared by all entry points. It selects no resource,
 * grants no permission, performs no reads, and never calls a paid classifier. */
export function conversationIntent(raw: string, options: ConversationIntentOptions = {}): ConversationIntent {
  const text = raw.trim();
  if (options.source === "material") return { kind: "answer" };
  // A question about the consequences of stopping a specific live task needs
  // an explanation, not a stop command, paid investigation or generic refusal.
  if (options.reference === "explicit" &&
      /^(?:(?:假如|如果|假设)(?:现在|此时|我)?|(?:先)?(?:别|不要|不用))(?:停写|暂停|停止(?:执行|写入)?)(?:本单|当前任务|这项任务)?(?:[，,。\s].*(?:影响|后果|范围|条件|会怎样|会如何|怎么办)|会(?:怎样|如何|怎么样|影响)|[。！!？?]*$)/u.test(text))
    return { kind: "clarify", reason: "stop-scope",
      explanation: "未执行暂停。暂停当前事项会阻止它启动新工作，已开始的动作仍需核对，已完成的变更不会撤销。若要实际停止，请明确是当前事项还是整个目标。" };
  if (materialInstruction(text)) return { kind: "answer" };
  if (/^(?:请)?新建目标[：:]\s*\S/u.test(text) && !/暂停|停止|停写|别继续|不要继续|取消|恢复/u.test(text))
    return { kind: "proposal", text };
  const entry = options.entry ?? (options.reference === "explicit" ? "existing" : "new");
  const operation = naturalOperation(text, entry);
  // Explicit safety controls precede questions and configuration hints.
  if (operation && (operation.action === "pause" || operation.reason === "restriction")) return { kind: "control", operation };
  if (!/[?？]|(?:怎么|如何|为什么|是什么|可以吗|能否|会不会|是否|解释|暂停|停写|停止|取消|不要继续|别继续)/u.test(text) &&
      (/^(?:请|麻烦)?(?:帮我)?(?:只读|以只读方式)(?:检查|核查|排查|分析|查看)\s*\S/u.test(text) ||
       /^(?:请)?按(?:照)?(?:刚才|上面|之前|你说的)?第[一二三四五六七八九十\d]+(?:个|种)?方案(?:办|做|执行|进行|处理)/u.test(text)))
    return { kind: "proposal", text };
  const pointedFact = referencedFact(text);
  if (options.reference === "explicit" && /^(?:现在|目前|刚才)?(?:已经|已)(?:改为|改成|调整为)[^，。！？?!]{1,100}了[。！!]?$/u.test(text))
    return { kind: "fact", operation: { action: "status", address: "", whole: false, text } };
  if (pointedFact) return options.reference === "explicit" ? { kind: "fact", operation: {
    action: pointedFact, address: "", whole: false, text,
  } } : { kind: "clarify", reason: "target" };
  const clauses = instructionClauses(text);
  if (/^(?:改派|暂停|恢复|取消|停止)(?:还是|或者)(?:改派|暂停|恢复|取消|停止)[?？。]?$/u.test(text))
    return { kind: "clarify", reason: "mixed" };
  if (clauses.slice(1).some(part => /^(?:然后|同时|随后|再|并且|另外)(?:请|帮我)?(?:删除|清空|发送|移除|付款|发布|部署|合并|安装|卸载)/u.test(part)))
    return { kind: "clarify", reason: "mixed" };
  const restrictions = clauses.filter(clause => /^(?:这轮|本轮)?(?:先|暂时)?(?:不要|别|不用|不必|禁止|不得|不改|不修改|暂不)/u.test(clause));
  const refusal = declinedConfigEdit(text) || clauses.some(clause =>
    /^(?:这轮|本轮)?(?:先|暂时)?(?:不要|别|不用|不必|暂不|不改|不修改)/u.test(clause) && /配置|设置|巡检|并发|模型|供应商/u.test(clause));
  if (refusal) return { kind: "answer", restrictions: restrictions.length ? restrictions : [text] };
  if (configFollowUp(text)) return { kind: "config", intent: "follow-up", text };
  if (configBatch(text) !== null || requestedConfigChange(text) || configTargetClarification(text)) return { kind: "config", intent: "edit", text };
  const configEdit = /^(?:请|麻烦)?(?:帮我|给我)?(?:把|将)?[^，,。！？?!]{0,60}(?:配置|设置|模型|供应商|轻量助手|轻量级\s*agent|内置\s*agent)[^，,。！？?!]{0,40}(?:改为|改成|换成|设为|设置为|启用|禁用)/iu.test(text) ||
    /^(?:请|麻烦)?(?:帮我|给我)(?:设置|配置|换成|改用)/u.test(text);
  if (configEdit && !/(?:任务|本单|按钮|提示|文案|输入框|标签|页面|功能|状态|图标)(?:的要求)?(?:改为|改成|换成|设为|设置为)/u.test(text))
    return { kind: "config", intent: "edit", text };
  if (/配置|设置|轻量(?:级\s*agent|助手)|内置\s*agent/iu.test(text) && /怎么|如何|介绍|解释|在哪|哪里|位置|区别|是什么|哪些/u.test(text))
    return { kind: "config", intent: "help", text };
  // Only propose consecutive inspections. A question or mixed action still uses normal disambiguation.
  if (entry === "new" && !/[？?「」“”]|怎么|如何|为什么|是否|暂停|停止|取消|不要|删除|发送|发布|安装|部署|合并|付款|改写|修改/u.test(text)) {
    const checks = text.split(/[，,；;]\s*(?=然后|接着)/u);
    if (checks.length > 1 && checks.every((s, i) => (i ? /^(?:然后|接着)(?:再)?(?:检查|核对|分析|排查|核查)\s*\S/u :
      /^(?:请|帮我|先)?(?:检查|核对|分析|排查|核查)\s*\S/u).test(s.trim()))) return { kind: "proposal", text };
  }
  if (operation) return { kind: operation.action === "status" || operation.action === "evidence" ? "fact" : "control", operation };
  if (/^(?:顺便|另外)(?:让|请|找).{1,30}(?:助手|Dot).*(?:看看|检查|排查|调查|修复|整理)/iu.test(text)) return { kind: "proposal", text };
  const natural = naturalIntent(text, entry);
  if (ambiguousOperation(text)) return { kind: "clarify", reason: "target" };
  if (natural.kind === "clarify") return { kind: "clarify", reason: "mixed" };
  if (natural.kind === "create") return { kind: "proposal", text };
  return restrictions.length ? { kind: "answer", restrictions } : { kind: "answer" };
}
