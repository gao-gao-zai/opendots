// SPDX-License-Identifier: GPL-3.0-or-later
import { currentCoordinationEvidence, currentDeliverySummary } from "./delivery-summary.ts";
import { describeDiagnosis, modelDiagnosis } from "./diagnosis.ts";
import { z } from "zod";
import { goalDelivery, goalReport, taskContinuation, taskCoordination, taskDuties, GoalCoordinationRequest, type GoalCoordinationDraft } from "@opendots/contracts";
import { managedBinding } from "@opendots/core";
import type { ReadStore } from "../types.ts";
import { HttpError } from "../http/errors.ts";

export const ChiefRequest = GoalCoordinationRequest;

function stale(): never {
  throw new HttpError("conflict", "协调者、授权或任务状态已变化，请重新核对");
}

/** Owner-only, single-use toolset. No lookup by model-supplied IDs. No command sink. */
export function chiefActions(store: ReadStore, req: z.infer<typeof ChiefRequest>) {
  const snapshot = () => {
    const chief = store.get("dots", req.origin.dotId);
    if (!chief || chief.role !== "chief" || chief.archivedAt || chief.status !== "idle" ||
        chief.rotating || chief.compacting || chief.brain.kind !== "api" || !chief.model ||
        chief.currentSessionId !== req.origin.sessionId || (chief.contextGeneration ?? 1) !== req.generation) stale();
    const orders = req.revisions.map(address => {
      const order = store.get("workOrders", address.workOrderId);
      const m = order?.managed;
      const owner = order && store.get("dots", order.dotId);
      if (!order || !owner || !m || m.goalId !== req.goalId || m.coordination?.coordinatorId !== chief.id ||
          m.supersededBy || !managedBinding(store, owner, address)) stale();
      return order;
    });
    const report = goalReport(orders);
    if (!report || orders.some((o, i) => report.rows[i]?.id !== o.id)) stale();
    // Same authorized exact group as before. No report bodies, unrelated attempts or source lookup by model IDs.
    const evidence = orders.map(order => currentCoordinationEvidence(store, order));
    const coordination = taskCoordination(orders, evidence);
    const duties = taskDuties(orders, evidence);
    if (!coordination?.complete) stale();
    // The owner can see the evidence panel. The model receives only a bounded
    // state projection, never work-order content, IDs, paths or proof texts.
    const items = report.rows.map((row, i) => ({
      deliverySummary: currentDeliverySummary(store, orders[i]!, evidence[i]),
      summaryDisclosure: currentDeliverySummary(store, orders[i]!, evidence[i]) ? "owner_approved" : "unavailable",
      number: i + 1, revision: row.revision, status: row.status, passed: row.passed, total: row.total,
      dependencies: orders[i]!.managed!.dependsOn.map(id => orders.findIndex(o => o.id === id) + 1),
      next: coordination.rows[i]!.next, blockers: coordination.rows[i]!.reasons,
      diagnosis: modelDiagnosis(coordination.rows[i]!.diagnosis),
      continuation: taskContinuation(orders[i]!, evidence[i]),
      followUp: duties.duties.filter(d => d.workOrderId === row.id).map(d => ({ kind: d.kind, state: d.state,
        nextCheck: d.nextCheck, affectedPredecessors: d.sourceIds.map(id => orders.findIndex(o => o.id === id) + 1) })),
    }));
    const delivery = goalDelivery(orders, evidence, new Map(items.flatMap((item, i) =>
      item.deliverySummary ? [[orders[i]!.id, item.deliverySummary] as const] : [])))!;
    const stamp = JSON.stringify([chief.model, chief.contextGeneration, chief.currentSessionId, orders.map(o => [o, store.get("dots", o.dotId)?.contextGeneration]), evidence]);
    return { chief, items, report, coordination, duties, delivery, stamp };
  };
  const initial = snapshot();
  const check = () => { if (snapshot().stamp !== initial.stamp) stale(); };
  const empty = z.strictObject({});
  const note = z.string().trim().min(1).max(1000);
  const change = z.strictObject({ item: z.int().min(1).max(initial.items.length), proposal: note, reason: note });
  const draft = z.strictObject({ additions: z.array(z.strictObject({ title: z.string().trim().min(1).max(160), criterion: note })).min(1).max(16) });
  const tool = (name: string, description: string, schema: z.ZodType) => ({
    name, description, parameters: z.toJSONSchema(schema, { target: "draft-7" }),
  });
  const tools = [
    tool("goal_current", "查看当前目标的各单版本和状态", empty),
    tool("goal_evidence", "核对当前各单的验收结果及来源统计", empty),
    tool("goal_diagnose", "按当前版本核对各单可复核证据、平台检查元数据、失败与未知原因，列出受影响下游和需本人确认的接续动作；不读取原始报告或派发。", empty),
    tool("goal_summary", "汇总全部交付项，包括未通过或待核实的结果", empty),
    tool("goal_propose", "为指定序号的交付项草拟变更和原因", change),
    tool("goal_draft", "按用户请求草拟跨职责追加项和验收要求，不执行", draft),
  ];
  return {
    chief: initial.chief, items: initial.items, stamp: initial.stamp, tools, check,
    draft: undefined as GoalCoordinationDraft | undefined,
    invoke(name: string, args: unknown) {
      check();
      const { rows, state } = initial.report;
      const coordinated = initial.coordination;
      const followUp = initial.duties.duties.map(d => "第 " + (rows.findIndex(r => r.id === d.workOrderId) + 1) +
        " 项 · " + d.title + "；复查条件 · " + d.nextCheck).join("\n");
      if (name === "goal_diagnose" && empty.safeParse(args).success)
        return coordinated.rows.map((r, i) => {
          const affected = new Set([r.id]);
          for (const id of affected) for (const child of coordinated.rows)
            if (child.dependencies.some(d => d.id === id)) affected.add(child.id);
          const downstream = coordinated.rows.flatMap((child, n) =>
            child.id !== r.id && affected.has(child.id) ? ["第 " + (n + 1) + " 项（第 " + child.revision + " 版）"] : []);
          return ["第 " + (i + 1) + " 项 · " + r.title, describeDiagnosis(r.diagnosis),
            ...(downstream.length ? ["涉及下游 · " + downstream.join("、"), r.state === "delivered"
              ? "在下游核对并确认允许分享的最小验收摘要" : "先保留等待，修订或重验后重新确认交接"] : [])].join("\n");
        }).join("\n\n") + "\n未创建任务、分享正文或授权派发。";
      if (name === "goal_current" && empty.safeParse(args).success)
        return rows.map((r, i) => `${i + 1}. ${r.title} · 第 ${r.revision} 版 · ${r.status}\n` +
          coordinated.rows[i]!.dependencies.map(d => `前置${d.ready ? "已就绪" : "未就绪"} · ${d.title}`).join("\n") +
          `\n下一步 · ${initial.items[i]!.continuation.next}\n协调办理 · ${coordinated.rows[i]!.next}`).join("\n");
      if (name === "goal_evidence" && empty.safeParse(args).success)
        return rows.map((r, i) => `${i + 1}. ${r.status} · 通过 ${r.passed}/${r.total} · 平台检查 ${r.checks} · 未通过 ${r.failed.length} · 待核对 ${r.unchecked.length}\n` +
          describeDiagnosis(coordinated.rows[i]!.diagnosis)).join("\n");
      if (name === "goal_summary" && empty.safeParse(args).success)
        return initial.delivery.financialStatus + "。\n" +
          initial.delivery.items.map((item, i) => "第 " + (i + 1) + " 项 · " +
            (item.analysisOnly ? "仅交付分析，修复未完成" : item.state === "delivered" ? "本项已验收" : "本项尚未完成") + "\n" +
            "可见轮次已知费用 · " + (item.cost.knownUsd ?? "未知") + " 美元 · " + (item.cost.state === "unknown" ? "待对账" : "已有计量") + "\n" +
            "已清除或过期依据 · " + item.unavailable.length + " 项\n待本人判断 · " + item.humanDecision.length + " 项\n" +
            (item.analysis ? "本人可查阅分析与接管建议，未授权追加执行。\n" : "") + item.cost.note).join("\n") + "\n" +
          `${coordinated.status}。共 ${state.total} 项，可复核交付 ${coordinated.delivered}，失败 ${coordinated.rows.filter(r => r.state === "failed" || r.diagnosis.signals.includes("failed")).length}，取消 ${state.canceled}，待核实 ${state.unconfirmed}。\n` +
          ((followUp ? "持续协调待办\n" + followUp + "\n" : "")) + coordinated.rows.map((r, i) => `${i + 1}. 第 ${r.revision} 版 · ${rows[i]!.status}\n` +
            `可用成果 · ${initial.items[i]!.deliverySummary ?? "本人尚未确认可披露摘要；仅可核对状态与原依据"}\n通过记录 · ${r.passed.join("、") || "暂无"}\n未通过 · ${r.failed.join("、") || "暂无"}\n未检查 · ${r.unchecked.join("、") || "暂无"}\n` +
            `证据与接续 · ${describeDiagnosis(r.diagnosis)}\n下一步 · ${initial.items[i]!.continuation.next}\n协调办理 · ${r.next}\n` +
            `修订记录 · ${initial.items[i]!.continuation.previousVersions.length} 个旧版，仅供本人在原任务比较约束\n` +
            initial.items[i]!.continuation.authority).join("\n") +
          (coordinated.conflicts.length ? "\n" + coordinated.conflicts.map(c => c.text).join("\n") : "");
      if (name === "goal_propose") {
        const p = change.parse(args);
        const row = rows[p.item - 1]!;
        this.draft = { kind: "revise", workOrderId: row.id, revision: row.revision, proposal: p.proposal, reason: p.reason };
        return `第 ${p.item} 项变更草稿 · ${p.proposal}\n原因 · ${p.reason}\n未修改任务，请本人另行核对。`;
      }
      if (name === "goal_draft") {
        const { additions } = draft.parse(args);
        if (additions.length + rows.length > 16) throw new HttpError("invalid_state", "追加后将超过 16 项上限");
        this.draft = { kind: "extend", additions: additions.map(x => ({ title: x.title, description: req.prompt + "\n\n追加草案 · " + x.title + "\n验收要求 · " + x.criterion, criteria: [x.criterion] })) };
        return "跨单草稿，未建单、未授权或派发。\n" + additions.map(x => x.title + " · 验收要求 " + x.criterion).join("\n");
      }
      throw new HttpError("invalid_state", "只允许核对本目标或起草变更");
    },
  };
}
