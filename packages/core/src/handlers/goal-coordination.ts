// SPDX-License-Identifier: GPL-3.0-or-later
import {
  dependentOrderIds, goalCandidateProblem, WORK_ORDER_TERMINAL, type Command, type CommandOf,
  type GoalCoordination, type GoalExtend, type GoalOrigin,
} from "@opendots/contracts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import { revokeMerges } from "../managed-merge.ts";
import { must, reject, requireRole } from "./helpers.ts";
import { putGoalItem } from "./goals.ts";
import { workOrderHandlers } from "./workorder.ts";

function conversation(d: Draft, origin: GoalOrigin) {
  const dot = must(d, "dots", origin.dotId, "发起者");
  if (dot.archivedAt || dot.rotating || origin.sessionId !== dot.currentSessionId ||
      (origin.sessionId && d.get("dotSessions", origin.sessionId)?.dotId !== dot.id))
    reject("conflict", "发起会话已变化，请回到当前会话重新核对");
  return dot;
}

function available(d: Draft, id: string, generation: number) {
  const dot = must(d, "dots", id, "负责人");
  if (dot.archivedAt || dot.rotating || !["idle", "running"].includes(dot.status) ||
      (dot.contextGeneration ?? 1) !== generation) reject("conflict", "负责人已不可用或授权已变化，请重新选择");
  return dot;
}

function chiefFor(d: Draft, consent: GoalExtend["consent"]) {
  const chief = available(d, consent.chiefId, consent.generation);
  requireRole(d, chief, "chief");
  return chief;
}

// Session and resource previews are untrusted by the time they reach the command queue.
function checkRecipients(d: Draft, items: CommandOf<"goal.create">["payload"]["items"], manualItems?: readonly number[]) {
  const runtimes = d.find("agentRuntimes", {});
  for (const [i, item] of items.entries()) {
    const dot = must(d, "dots", item.dotId, "负责人");
    const mode = !manualItems || manualItems.includes(i) ? "manual" : "recommend";
    const problem = goalCandidateProblem(dot, item.scope, runtimes, mode);
    if (problem) reject("conflict", "负责人资格已变化，请重新核对 · " + problem);
  }
}

export function creationCoordination(d: Draft, p: CommandOf<"goal.create">["payload"], cmd: Command): GoalCoordination | undefined {
  if (!p.origin) return;
  const { transfer, resourceGeneration, manualItems, remotePlan, ...origin } = p.origin;
  const source = conversation(d, origin);
  if (manualItems && ((!remotePlan && resourceGeneration === undefined) || new Set(manualItems).size !== manualItems.length ||
      manualItems.some(i => i >= p.items.length))) reject("bad_request", "请核对资源入口手选的交付项");
  if (remotePlan) {
    const prefix = remotePlan.channel === "console" ? /^cmd:console:/ : /^cmd:bot:/;
    if (d.viaClient || cmd.actor !== "user" || !prefix.test(cmd.commandId) || transfer || resourceGeneration !== undefined ||
        manualItems?.length !== p.items.length) reject("forbidden", "远程提案须由原入口本人逐项核对");
    available(d, source.id, remotePlan.generation);
    requireRole(d, source, "chief");
    checkRecipients(d, p.items, manualItems);
    return { origin, coordinatorId: source.id, remotePlan, consents: [] };
  }
  const crossRole = source.role === "specialist" && p.items.some(item => item.dotId !== source.id);
  if (resourceGeneration !== undefined) {
    requireLocal(d, cmd);
    available(d, source.id, resourceGeneration);
    if (transfer || crossRole) reject("forbidden", "请重新核对资源入口的协调者");
  }
  // Older, explicitly addressed orders can still be registered without a charter.
  checkRecipients(d, p.items, resourceGeneration === undefined ? undefined : manualItems ?? []);
  if (!crossRole) {
    if (transfer) reject("bad_request", "当前计划无需转交，请重新核对");
    return { origin, coordinatorId: source.id, consents: [] };
  }
  if (!transfer) reject("forbidden", "跨职责任务需要本人明确同意由总 Dot 协调");
  const chief = chiefFor(d, transfer);
  return { origin, coordinatorId: chief.id, consents: [{ at: d.now, chiefId: chief.id, fromDotId: source.id }] };
}

function requireLocal(d: Draft, cmd: Command) {
  if (d.viaClient || cmd.actor !== "user" || /^cmd:(bot|console):/.test(cmd.commandId))
    reject("forbidden", "请在主控核对并确认");
}

function currentGroup(d: Draft, id: string, revisions: GoalExtend["revisions"]) {
  const members = d.get("workOrders", id)?.managed?.members;
  const versions = new Map(revisions.map(x => [x.workOrderId, x.revision]));
  if (!members?.includes(id) || members.length !== revisions.length || members.length !== versions.size ||
      new Set(members).size !== members.length) reject("conflict", "请核对目标的全部交付项");
  const group = members.map(key => must(d, "workOrders", key, "交付项"));
  const first = group[0]!.managed;
  if (!first || group.some(order => {
    const m = order.managed;
    return !m || m.goalId !== first.goalId || m.supersededBy || m.revision !== versions.get(order.id) ||
      m.members?.length !== members.length || m.members.some((v, i) => v !== members[i]);
  })) reject("conflict", "目标成员或版本已变化，请重新核对");
  return { group, first, members };
}

export function cancelAtRevision(d: Draft, cmd: Command, p: Extract<CommandOf<"work_order.control">["payload"], { action: "cancel" }>) {
  if (d.viaClient || cmd.actor !== "user") reject("forbidden", "只有本人可以取消受管任务");
  const { group } = currentGroup(d, p.workOrderId, p.revisions);
  const target = group.find(o => o.id === p.workOrderId)!;
  if (target.managed!.revision !== p.revision || WORK_ORDER_TERMINAL.includes(target.status))
    reject("conflict", "任务已结束或版本已改变");
  const affected = dependentOrderIds(group, target.id);
  // Device and private-chat confirmations authorize exactly the displayed item.
  if (/^cmd:(bot|console):/.test(cmd.commandId) && affected.size !== 1)
    reject("forbidden", "此操作还会影响其他任务，请回主控核对");
  const changed = [];
  for (const order of group) {
    if (!affected.has(order.id)) continue;
    revokeMerges(d, order.id);
    if (WORK_ORDER_TERMINAL.includes(order.status)) continue;
    workOrderHandlers["work_order.cancel"](d, { ...cmd, body: { type: "work_order.cancel", payload: {
      workOrderId: order.id, by: "user", dotId: null, reason: order.id === target.id ? (p.reason ?? "用户取消任务") : "用户取消前置任务及后续依赖",
    } } });
    changed.push(order.id);
  }
  d.result = { workOrderId: target.id, changed };
}

export const coordinationHandlers: Pick<HandlerMap, "goal.extend"> = {
  "goal.extend"(d, cmd) {
    const p = cmd.body.payload;
    if (!p.remotePlan) requireLocal(d, cmd);
    else {
      const prefix = p.remotePlan.channel === "console" ? /^cmd:console:/ : /^cmd:bot:/;
      if (d.viaClient || cmd.actor !== "user" || !prefix.test(cmd.commandId) ||
          p.remotePlan.generation !== p.consent.generation) reject("forbidden", "远程接续须由本人重新核对");
    }
    const { group, first, members } = currentGroup(d, p.revisions[0]!.workOrderId, p.revisions);
    if (first.goalId !== p.goalId || members.length >= 16) reject("conflict", "目标已变化或达到 16 项上限");
    const prior = first.coordination;
    if (!prior || group.some(o => JSON.stringify(o.managed!.coordination) !== JSON.stringify(prior)))
      reject("conflict", "目标缺少一致的发起会话记录，无法转交");
    const source = conversation(d, p.conversation);
    const chief = chiefFor(d, p.consent);
    if (p.remotePlan && (!prior.remotePlan || source.id !== prior.coordinatorId || chief.id !== prior.coordinatorId ||
        prior.origin.dotId !== source.id || prior.origin.sessionId !== p.conversation.sessionId ||
        prior.remotePlan.generation !== p.remotePlan.generation))
      reject("forbidden", "原总 Dot 或提案来源已变化，请回主控核对");
    if (source.id !== prior.coordinatorId && !group.some(o => o.dotId === source.id))
      reject("forbidden", "当前会话未参与此目标");
    if (!group.some(o => !WORK_ORDER_TERMINAL.includes(o.status) && !o.managed!.paused && !o.managed!.blockedBy))
      reject("invalid_state", "原目标已结束、受阻或暂停，不能追加");
    if (new Set(p.dependsOn).size !== p.dependsOn.length ||
        p.dependsOn.some(key => !group.some(o => o.id === key && !["failed", "rejected", "canceled"].includes(o.status))))
      reject("bad_request", "前置项无效或重复");
    available(d, p.item.dotId, p.ownerGeneration);
    checkRecipients(d, [p.item]);
    const id = d.newId("workOrder");
    const coordination: GoalCoordination = { ...prior, coordinatorId: chief.id,
      consents: [...prior.consents, { at: d.now, chiefId: chief.id, fromDotId: source.id, addedOrderId: id }] };
    const next = [...members, id];
    putGoalItem(d, p.item, id, {
      goalId: first.goalId, goalTitle: first.goalTitle, previousGoal: first.previousGoal, goalBudgetUsd: first.goalBudgetUsd,
      strictBudget: first.strictBudget, members: next, coordination,
    }, p.dependsOn);
    // Do not revise, interrupt or duplicate a sibling's existing execution.
    for (const o of group) d.update("workOrders", o.id, { updatedAt: d.now,
      managed: { ...o.managed!, members: next, coordination } });
    d.result = { goalId: first.goalId, workOrderId: id, coordinatorId: chief.id };
  },
};
