// SPDX-License-Identifier: GPL-3.0-or-later
// 任务单的计划（design.md 6.4、D-91）：合并 plan_update 传来的步骤、校验依赖，依赖满足时提醒 Dot（D-105）。
import type { CommandPayload, PlanStep, PlanStepStatus, WorkOrder } from "@opendots/contracts";
import type { Draft } from "../draft.ts";
import { clip, deliver, reject } from "./helpers.ts";

type StepInput = CommandPayload<"plan.update">["steps"][number];

/** 依赖算"完成"：做完了，或者 Dot 决定跳过。 */
const SATISFIED: readonly PlanStepStatus[] = ["done", "skipped"];
/** 还没开始的步骤：依赖满足时才需要提醒。 */
const NOT_STARTED: readonly PlanStepStatus[] = ["pending", "blocked"];

/**
 * 把传来的步骤和原计划合并：带编号的沿用原来的状态、依赖、Agent、备注（没传的字段不变），不带编号的是新步骤。
 * 没出现在这次列表里的步骤删掉（整份替换）。
 */
export function mergeSteps(d: Draft, input: readonly StepInput[], prev: readonly PlanStep[] = []): PlanStep[] {
  const byId = new Map(prev.map((s) => [s.id, s]));
  return input.map((s) => {
    const old = s.id ? byId.get(s.id) : undefined;
    return {
      id: s.id ?? d.newId("planStep"),
      title: s.title,
      status: s.status ?? old?.status ?? "pending",
      dependsOn: s.dependsOn ?? old?.dependsOn ?? [],
      agentIds: s.agentIds ?? old?.agentIds ?? [],
      notes: s.notes ?? old?.notes ?? null,
    };
  });
}

/** 编号不能重复；依赖要指向这份计划里的别的步骤，不能依赖自己，不能绕成环。 */
export function validatePlan(steps: readonly PlanStep[]): void {
  const byId = new Map<string, PlanStep>();
  for (const s of steps) {
    if (byId.has(s.id)) reject("bad_request", `步骤编号 ${s.id} 重复`);
    byId.set(s.id, s);
  }
  for (const s of steps) {
    for (const dep of s.dependsOn) {
      if (dep === s.id) reject("bad_request", `步骤 ${s.title} 不能依赖自己`);
      if (!byId.has(dep)) reject("bad_request", `步骤 ${s.title} 依赖的 ${dep} 不存在`);
    }
  }
  const cycle = findCycle(steps, byId);
  if (cycle) reject("bad_request", `计划里的依赖绕成了环：${cycle.join(" → ")}`);
}

function findCycle(steps: readonly PlanStep[], byId: ReadonlyMap<string, PlanStep>): string[] | null {
  const state = new Map<string, "visiting" | "done">();
  const path: string[] = [];
  const visit = (id: string): string[] | null => {
    const st = state.get(id);
    if (st === "done") return null;
    if (st === "visiting") return [...path.slice(path.indexOf(id)), id];
    state.set(id, "visiting");
    path.push(id);
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      const found = visit(dep);
      if (found) return found;
    }
    path.pop();
    state.set(id, "done");
    return null;
  };
  for (const s of steps) {
    const found = visit(s.id);
    if (found) return found;
  }
  return null;
}

/**
 * 这次更新后刚刚可以开始的步骤：还没开始、有依赖、依赖全部完成，而且至少有一个依赖是这次才完成的。
 * 新加的步骤不算（Dot 写它的时候就知道依赖完没完成）；只改依赖列表、没有依赖变成完成的，也不算。
 */
export function newlyReadySteps(prev: readonly PlanStep[], next: readonly PlanStep[]): PlanStep[] {
  const before = new Map(prev.map((s) => [s.id, s]));
  const now = new Map(next.map((s) => [s.id, s]));
  const doneIn = (m: ReadonlyMap<string, PlanStep>, id: string) => {
    const st = m.get(id)?.status;
    return st !== undefined && SATISFIED.includes(st);
  };
  return next.filter((s) => {
    if (!NOT_STARTED.includes(s.status) || s.dependsOn.length === 0 || !before.has(s.id)) return false;
    if (!s.dependsOn.every((id) => doneIn(now, id))) return false;
    return s.dependsOn.some((id) => before.has(id) && !doneIn(before, id));
  });
}

/** 这张任务单已经提醒过的步骤（每一步只提醒一次）。 */
function remindedSteps(d: Draft, wo: WorkOrder): Set<string> {
  const ids = new Set<string>();
  for (const x of d.find("deliveries", { dotId: wo.dotId, kind: "plan_dependency_ready" })) {
    if (x.attrs.work_order !== wo.id) continue;
    for (const id of (x.attrs.steps ?? "").split(",")) if (id) ids.add(id);
  }
  return ids;
}

function stepLabel(plan: readonly PlanStep[], id: string): string {
  const i = plan.findIndex((s) => s.id === id);
  return i < 0 ? id : `第 ${i + 1} 步「${clip(plan[i]!.title, 120)}」（${id}）`;
}

/** 计划更新后，依赖刚刚全部完成的步骤投一条"计划依赖满足提醒"（3.3、D-105）。派不派由 Dot 决定。 */
export function remindReadySteps(d: Draft, wo: WorkOrder, prev: readonly PlanStep[], next: readonly PlanStep[]): void {
  const reminded = remindedSteps(d, wo);
  const ready = newlyReadySteps(prev, next).filter((s) => !reminded.has(s.id));
  if (ready.length === 0) return;
  const lines = [`任务单「${clip(wo.title, 120)}」（${wo.id}）的计划里，这些步骤的依赖都已完成，可以开始了。派不派、怎么派，由你决定：`];
  for (const s of ready) lines.push(`- ${stepLabel(next, s.id)}：依赖 ${s.dependsOn.map((id) => stepLabel(next, id)).join("、")}`);
  deliver(d, {
    dotId: wo.dotId,
    kind: "plan_dependency_ready",
    source: "platform",
    text: lines.join("\n"),
    attrs: { work_order: wo.id, steps: ready.map((s) => s.id).join(",") },
  });
}
