// SPDX-License-Identifier: GPL-3.0-or-later
import { conversationIntent, ambiguousOperation, declinedConfigEdit, naturalOperation, configFollowUp, configTargetClarification, dependentOrderIds, evidenceCleared, explanationQuestion, naturalIntent, configBatch, requestedConfigChange, type WorkOrder } from "@opendots/contracts";

export type GoalIntent =
  | { action: "pause" | "resume" | "cancel"; whole: boolean }
  | { action: "revise" | "reassign" | "extend" | "create"; text: string }
  | { action: "clarify"; message?: string }
  | { action: "config" | "query" | "chat" };

/** Use only after choosing one managed task. Never route into an ordinary Dot chat. */
export function scopedIntent(intent: GoalIntent, text: string): GoalIntent {
  return intent.action === "query" && explanationQuestion(text) ? { action: "chat" } : intent;
}

export function goalFollowUp(raw: string) {
  const intent = goalIntent(raw);
  const route = conversationIntent(raw, { reference: "explicit", entry: "existing" });
  if (route.kind === "answer" || route.kind === "fact" || route.kind === "config" || route.kind === "proposal") return { intent, stop: null };
  const operation = naturalOperation(raw);
  if (operation && operation.reason !== "restriction" && ["pause", "resume", "cancel"].includes(operation.action)) return { intent,
    stop: operation.action === "pause" ? { kind: "pause" as const, whole: operation.whole } : null };
  if (operation?.action === "change" && operation.address) return { intent, stop: { kind: "change" as const, reason: "revision" as const, whole: false as const } };
  if (configBatch(raw) !== null) return { intent, stop: null };
  const natural = naturalIntent(raw);
  const stop = natural.kind === "pause" || natural.kind === "change" || natural.kind === "clarify" ? natural : { kind: "none" } as const;
  if (stop.kind === "pause") return { intent: { action: "pause", whole: stop.whole } as GoalIntent, stop };
  if (stop.kind === "clarify" && intent.action === "create" && intent.text && /^(?:请)?新建目标[：:]/u.test(raw.trim()))
    return { intent, stop: null };
  if (stop.kind === "clarify" && intent.action !== "cancel" && intent.action !== "config") return { intent: intent.action === "clarify" ? intent : { action: "clarify" } as GoalIntent, stop: null };
  if (stop.kind === "change") {
    const next: GoalIntent = (intent.action === "chat" || intent.action === "clarify" || intent.action === "query") &&
      (stop.reason === "restriction" || stop.reason === "addition") ?
      { action: stop.reason === "addition" ? "extend" : "revise", text: raw.trim() } : intent;
    if (["revise", "reassign", "extend"].includes(next.action)) return { intent: next, stop };
  }
  return { intent, stop: null };
}

// Only recognize complete, unambiguous instructions. This is a local preview,
// never a command, approval, or instruction to the ordinary Dot runtime.
export function goalIntent(raw: string, entry: "new" | "existing" = "existing"): GoalIntent {
  const route = conversationIntent(raw, { entry, reference: entry === "existing" ? "explicit" : "none" });
  if (route.kind === "answer" || route.kind === "config" && route.intent === "help") return { action: "chat" };
  if (route.kind === "fact") return { action: "query" };
  if (route.kind === "proposal") return entry === "existing" && /^顺便/u.test(raw.trim()) ?
    { action: "extend", text: raw.trim().replace(/^顺便[：:\s]*/u, "") } : { action: "create", text: route.text };
  if (route.kind === "clarify") return { action: "clarify" };
  // Both the Dot composer and an order's isolated conversation accept “把…改为…”.
  // A configuration request must never seed a revision of the work description.
  if (ambiguousOperation(raw)) return { action: "clarify" };
  if (declinedConfigEdit(raw)) return { action: "clarify", message: "本条未发送，没有修改配置。如有待批准的提议，请在原任务对话的「授权与回执」里单独拒绝。" };
  const message = configTargetClarification(raw);
  if (message) return { action: "clarify", message };
  if (configBatch(raw) !== null || requestedConfigChange(raw) || configFollowUp(raw)) return { action: "config" };
  const text = raw.trim().replace(/[。！!]+$/u, "").replace(/^(?:请|麻烦)(?:帮我)?\s*/u, "");
  const natural = naturalIntent(raw, entry);
  const operation = naturalOperation(raw, entry);
  if (operation && operation.reason !== "restriction" && (operation.action === "pause" || operation.action === "resume" || operation.action === "cancel"))
    return { action: operation.action, whole: operation.whole };
  if (operation?.action === "change" && operation.address) return { action: "revise", text: operation.text };
  // Shared report/question exclusions also apply in the controller composer.
  if (natural.kind === "query" && !/^(?:追加|再加|加一项|顺便|新建目标)/u.test(text)) return { action: "query" };

  // Preserve prohibitions in drafts. They are part of the new requirement.
  const append = /^(?:追加(?:一项)?|再加(?:一项)?|加一项|顺便|新建目标)[：:\s]*(.*)$/su.exec(text);
  if (append) return { action: text.startsWith("新建目标") ? "create" : "extend", text: append[1]!.trim() };
  if (/^(?:不要|别|不用|不再)发布了?[，,、\s]+只打包(?:就好|即可)?$/u.test(text)) return { action: "revise", text };
  const signal = /别继续|别做|别再继续|暂停|停下|停止|取消|恢复|继续执行|改为|改成|修改|修订|改派|换人|转交|追加|加一项|再加|顺便|新建目标|不(?:要|再)发布|别发布/u;
  const question = /到哪|怎么样了|如何了|做完没|完成了|是否已|有没有(?:发|上线|完成)|(?:发|发布|发版|上线|部署|打包|通过|合并|做好|做完|完成|修好|跑完)(?:了?吗|了?没|没有|了么)/u;
  const status = /进度(?!条)|进展|状态(?!栏|条|码|机|图标|按钮)|^(?:查看|查询|看一下)?(?:当前|这个|本次)?计划[?？]?$/u;
  // Only unselected, direct action requests seed a managed draft. Never infer a resource or permission.
  const task = /^(?:帮我|给我|替我|帮忙|先)?(?:把.{1,60}?(?:修好|整理|改成|修改|修复|做成)|修复|修一下|修改|实现|开发|重构|新增|添加|创建|编写|写一|整理|排查|调查|查明|检查|清理|删除|发布|部署|打包|合并|生成|准备|测试|复现|更新|升级|安装|做一|构建|运行|执行)/u;
  const query = question.test(text) || status.test(text);
  const uncertain = /[「」“”"'‘’\x60]|例如|示例|引用|假设|如果|假如|能否|可否/u;
  if (uncertain.test(text) && (query || text.split(uncertain).some(part => task.test(part.trim())))) return { action: "clarify" };
  const actionRequest = entry === "new" && natural.kind !== "change" && task.test(text);
  if (query && ((signal.test(text) && !actionRequest) ||
      text.split(/[，,。？?；;\n]|然后|同时|以及/u).slice(1).some(part =>
        task.test(part.trim()) || (actionRequest && question.test(part))))) return { action: "clarify" };
  if (query && (!task.test(text) || /(?:吗|没|没有|么|如何|怎么样|到哪|完成了)[了呢]?[?？]?$/u.test(text) ||
      /^(?:检查(?:一下)?|发布|打包|部署)(?:任务)?(?:进度|状态|进展)[?？]?$/u.test(text))) return { action: "query" };
  if (entry === "new" && natural.kind === "clarify" && actionRequest) return { action: "clarify" };
  if (natural.kind === "create" && /同时|以及|\||^(?:列出|核对|核验|只做)/u.test(text)) return { action: "create", text: raw.trim() };
  if (actionRequest && !/^(?:修改|改成)(?:本单|这项任务|当前任务|要求|计划)/u.test(text)) {
    if (uncertain.test(text) || /[？?]|是否|暂停|停止|取消|改派|然后|以及|同时/u.test(text)) return { action: "clarify" };
    return { action: "create", text: raw.trim() };
  }
  if (natural.kind === "pause") return { action: "pause", whole: natural.whole };
  if (natural.kind === "change" && natural.reason === "addition") return { action: "extend", text };
  if (natural.kind === "change" && natural.reason === "restriction") return { action: "clarify" };
  if (!signal.test(text)) return natural.kind === "clarify" ? { action: "clarify" } : { action: "chat" };
  if (/[?？\n「」“”"'‘’\x60]|例如|示例|引用|假设|如果|假如|能否|可否|是否|不要|不用|不必|别暂停|别取消|然后|以及|同时/u.test(text))
    return { action: "clarify" };
  const stop = /^(?:先)?(别继续|别再继续|别做|暂停|停下|停止|取消|恢复|继续执行)(?:一下)?\s*(整个目标|全部任务|这个目标|该目标|这项任务|当前任务|这个任务|这项|本单|任务)?(?:吧)?$/u.exec(text);
  if (stop) return {
    action: stop[1] === "取消" ? "cancel" : /恢复|继续执行/.test(stop[1]!) ? "resume" : "pause",
    whole: /目标|全部/.test(stop[2] ?? ""),
  };
  const match = /^(?:把[^，,。]{1,60}?)?(改为|改成|修改(?:为)?|修订(?:为)?|改派(?:给)?|换人)[：:\s]*(.*)$/u.exec(text);
  if (!match || signal.test(match[2]!)) return { action: "clarify" };
  const verb = match[1]!;
  return { action: /改派|换人/.test(verb) ? "reassign" : "revise", text: match[2]!.trim() };
}

export function goalDraftKey(dotId: string, sessionId: string | null, generation: number, choice: string, current?: WorkOrder) {
  return JSON.stringify([dotId, sessionId, generation, choice, current?.dotId, current?.managed?.goalId,
    current?.managed?.revision, current?.managed?.scope]);
}

export function goalVersion(orders: readonly WorkOrder[]) {
  return JSON.stringify({ members: goalMembers(orders), state: orders.map(o => [o.id, o.title, o.managed?.revision, o.status, o.managed?.paused,
    o.managed?.agentId, o.managed?.mergeVersion, o.managed?.blockedBy, o.managed?.accepted, o.managed?.changedHead,
    o.managed?.recovery, o.managed?.coordination?.coordinatorId,
    o.managed?.inputs?.map(i => [i.workOrderId, i.revision, i.criterionId, i.summaryClearedAt]),
    o.managed?.criteria.map(c => [c.id, c.status, c.reviewedAt, c.evidenceClearedAt, c.checkRunId]),
    o.plan.map(step => [step.id, step.status])]).sort() });
}

function goalMembers(orders: readonly WorkOrder[]) {
  return JSON.stringify(orders.map(o => [o.id, o.dotId, o.managed?.goalId, o.managed?.members]).sort());
}

export function samePauseTarget(version: string, orders: readonly WorkOrder[]) {
  // Only compare local snapshots made by goalVersion. The server checks the command again.
  return JSON.parse(version).members === goalMembers(orders);
}

export function statusAnswer(orders: readonly WorkOrder[], question: string) {
  const records = orders.flatMap(order => {
    const m = order.managed!;
    if (m.blockedBy || m.changedHead || evidenceCleared(m, id => orders.find(o => o.id === id)?.managed)) return [];
    return m.criteria.filter(c => c.status === "passed" && c.reviewedAt && c.source && (c.evidence || c.checkRunId))
      .map(c => c.title);
  });
  const summary = records.length ? "已通过验收的记录包括「" + records.slice(0, 6).map(t => t.slice(0, 80)).join("」、「") + "」。" : "未查到当前可复核的通过记录。";
  if (!/发了|发布|发版|上线|部署/u.test(question)) return summary;
  return summary + (records.some(t => /发布|发版|上线|部署/u.test(t)) ?
    "有涉及发布的验收项，请打开任务核对实际发布回执。" : "未查到发布证据，不能据此确认已发布。");
}

export function controlPreview(orders: readonly WorkOrder[], target: WorkOrder,
  intent: Extract<GoalIntent, { whole: boolean }>) {
  const m = target.managed!;
  const revisions = orders.map(o => ({ workOrderId: o.id, revision: o.managed!.revision }));
  const path = intent.whole ? "/goals/" + encodeURIComponent(m.goalId) : "/work-orders/" + encodeURIComponent(target.id);
  const body = intent.whole ? { action: intent.action, revisions } : { action: intent.action, revision: m.revision,
    ...(intent.action === "cancel" && { revisions }) };
  const included = intent.action === "cancel" ? dependentOrderIds(orders, target.id) : new Set([target.id]);
  return { spec: { path: path + "/control", method: "POST" as const, body },
    affected: orders.filter(o => intent.whole || included.has(o.id)) };
}
