// SPDX-License-Identifier: GPL-3.0-or-later
import { dependentOrderIds, type WorkOrder } from "@opendots/contracts";

export type GoalIntent =
  | { action: "pause" | "resume" | "cancel"; whole: boolean }
  | { action: "revise" | "reassign" | "extend" | "create"; text: string }
  | { action: "clarify" | "query" | "chat" };

// Only recognize complete, unambiguous instructions. This is a local preview,
// never a command, approval, or instruction to the ordinary Dot runtime.
export function goalIntent(raw: string): GoalIntent {
  const text = raw.trim().replace(/[。！!]+$/u, "").replace(/^(?:请|麻烦)(?:帮我)?\s*/u, "");
  // Preserve prohibitions in drafts. They are part of the new requirement.
  const append = /^(?:追加(?:一项)?|再加(?:一项)?|加一项|顺便|新建目标)[：:\s]*(.*)$/su.exec(text);
  if (append) return { action: text.startsWith("新建目标") ? "create" : "extend", text: append[1]!.trim() };
  if (/^(?:不要|别|不用|不再)发布了?[，,、\s]+只打包(?:就好|即可)?$/u.test(text)) return { action: "revise", text };
  const signal = /别继续|别做|别再继续|暂停|停下|停止|取消|恢复|继续执行|改为|改成|修改|修订|改派|换人|转交|追加|加一项|再加|顺便|新建目标|不(?:要|再)发布|别发布/u;
  if (!signal.test(text)) return /进度|状态|计划|到哪|完成了|发了吗|发布了吗/u.test(text) ? { action: "query" } : { action: "chat" };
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
  return JSON.stringify(orders.map(o => [o.id, o.managed?.revision, o.status, o.managed?.paused,
    o.managed?.members, o.managed?.agentId, o.managed?.mergeVersion, o.managed?.blockedBy]).sort());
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
