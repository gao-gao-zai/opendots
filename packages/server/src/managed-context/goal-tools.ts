// SPDX-License-Identifier: GPL-3.0-or-later
import { StepPlanProposal, stepPlanProblem, taskContinuation, taskDiagnosis, taskInvestigation, taskSourceFingerprint, retestProposal, type CoordinationEvidence, type Delivery, type WorkOrder } from "@opendots/contracts";
import { describeDiagnosis } from "./diagnosis.ts";
import { z } from "zod";
import type { managedTools } from "../config-changes/tools.ts";

const empty = z.strictObject({});
const note = z.string().trim().min(1).max(1000);
const change = z.strictObject({ proposal: note, reason: note });
const denied = "任务范围或版本不符，请回到本单核对。未修改任何记录。";
const verdict = { passed: "已通过", failed: "未通过", pending: "待检查", na: "不适用" };

/** 仅限主控本版专业会话。调用端重新核对授权、依赖和会话。这里没有命令总线或其他范围的读取入口。 */
export function withGoalTools(base: ReturnType<typeof managedTools>, dl: Delivery, current: () => WorkOrder | undefined,
  options: { evidence?: () => CoordinationEvidence | undefined; summary?: () => string | undefined } = {}) {
  const b = dl.managed;
  const read = () => {
    if (!b || b.audience || b.sessionId !== dl.sessionId || b.dotId !== dl.dotId ||
        dl.userInputSource !== "user" || dl.kind !== "user_message") return;
    const o = current();
    const m = o?.managed;
    if (!m || !o || o.id !== b.workOrderId || o.dotId !== b.dotId || m.revision !== b.revision ||
        m.goalId !== b.goalId || m.paused || m.blockedBy || m.supersededBy || m.changedHead) return;
    return { o, m };
  };
  const snapshot = read();
  if (!snapshot) return base;
  const tool = (name: string, description: string, schema: z.ZodType) => ({
    name, description, parameters: z.toJSONSchema(schema, { target: "draft-7" }),
  });
  const tools = [
    tool("goal_current", "查看当前任务的目标、版本、范围、步骤与验收清单，不读取其他单。", empty),
    tool("goal_evidence", "查看本版各项验收状态、来源和可核对的证据编号。", empty),
    tool("goal_summary", "查看本人单独同意的本版最小交付摘要与仍待核对的验收，不读取原报告。", empty),
    tool("goal_diagnose", "核对本版执行、平台检查、验收与证据冲突，区分事实和未知原因，输出受影响验收项及待确认动作；不读取或转发原报告。", empty),
    tool("goal_continue", "重建本版接续简报，核对改口、跨日或重启后的下一步、未知结果和费用边界；不恢复旧版正文、批准或执行。", empty),
    tool("goal_propose", "仅按用户要求草拟本单变更和原因，保留原有禁止事项，不执行。", change),
  ];
  // No separate planning turn. The owner explicitly asks through the existing conversation.
  const canPlan = snapshot.m.scope.kind === "host" ||
    (snapshot.m.scope.kind === "project" && !!snapshot.m.scope.workspaceId);
  if (canPlan && !snapshot.m.workflowTurnsUsed && snapshot.o.executionPolicy.strategy !== "workflow")
    tools.push(tool("step_plan", "按本人当前要求建议本单可核对的步骤。criteria 使用验收项从1开始的序号，覆盖全部原验收项；依赖只能指向更早步骤。写明预期证据、必要的共享接口和预计写入区。独立审查只读且位于执行之后。不选择模型、执行器、账号、权限或费用；未派发、未授权、未验收。", StepPlanProposal));
  if (canPlan && !snapshot.m.workflowTurnsUsed && snapshot.o.executionPolicy.strategy !== "workflow")
    tools.push(tool("goal_retest", "本人要求失败后接续时，基于当前失败记录生成覆盖原验收的修订与重验草案。无参数，不选择执行器或费用，不重发；来源、版本和授权仍须在原修订入口核对。", empty));
  const activeStep = (o: WorkOrder) => o.plan.find(s => s.managed && s.status === "in_progress" &&
    o.managed?.agentId && s.agentIds[0] === o.managed.agentId);
  const step = activeStep(snapshot.o);
  const criteria = snapshot.m.criteria;
  // Use ordinal numbers in the same order as the isolated model input. The user sees trusted titles.
  const submit = z.strictObject({ criterion: z.int().positive().max(criteria.length), summary: note });
  if (step && criteria.length) tools.push(tool("step_submit",
    "为本单正在执行的步骤草拟待验结果。criterion 按输入验收项从 1 编号。不得代替执行回执或判定通过。", submit));
  return {
    tools: [...base.tools, ...tools],
    invoke(name: string, args: unknown): string {
      if (!tools.some(t => t.name === name)) return base.invoke(name, args);
      const fresh = read();
      if (!fresh) return denied;
      const { o, m } = fresh;
      const heading = [m.goalTitle, o.title, o.id, "第 " + m.revision + " 版"].join(" · ");
      if (name === "goal_continue" && empty.safeParse(args).success) {
        const evidence = options.evidence?.();
        const brief = taskContinuation(o, evidence);
        return [heading, "已修订旧版数 · " + brief.previousVersions.length,
          "下一步 · " + brief.next, brief.constraints, brief.authority,
          describeDiagnosis(taskDiagnosis(o, evidence)), taskInvestigation(o, evidence)?.text].filter(Boolean).join("\n");
      }
      if (name === "goal_summary" && empty.safeParse(args).success)
        return ["可用成果 · " + (options.summary?.() ?? "当前无有效的本人确认摘要，请先在原任务核对"),
          describeDiagnosis(taskDiagnosis(o, options.evidence?.())), "摘要不代替验收、授权或派发。"].join("\n");
      if (name === "goal_diagnose" && empty.safeParse(args).success) {
        const evidence = options.evidence?.();
        return [describeDiagnosis(taskDiagnosis(o, evidence)), taskInvestigation(o, evidence)?.text].filter(Boolean).join("\n");
      }
      if (name === "goal_retest" && empty.safeParse(args).success) {
        const proposal = retestProposal(o, options.evidence?.());
        if (!proposal) return "当前不能生成可采用重验草案。请先核对原执行、版本与来源，或沿用专用工作流审批。未修改或派发。";
        return JSON.stringify({ kind: "opendots.step-plan.v1", workOrderId: b!.workOrderId,
          revision: b!.revision, dotId: b!.dotId, goalId: b!.goalId, sessionId: b!.sessionId,
          generation: b!.generation, scopeId: b!.scopeId, sourceFingerprint: taskSourceFingerprint(o, options.evidence?.(), options.summary?.()), proposal });
      }
      if (name === "step_plan") {
        const p = StepPlanProposal.safeParse(args);
        if (taskContinuation(o, options.evidence?.()).stopAttempts)
          return "连续失败，已停止生成追加尝试。请本人先核对能区分原因的新事实与实际费用，再修订任务；未修改或派发。";
        if (!p.success || !canPlan || stepPlanProblem(o, p.data)) return denied;
        return JSON.stringify({ kind: "opendots.step-plan.v1", workOrderId: b!.workOrderId,
          revision: b!.revision, dotId: b!.dotId, goalId: b!.goalId, sessionId: b!.sessionId,
          generation: b!.generation, scopeId: b!.scopeId, sourceFingerprint: taskSourceFingerprint(o, options.evidence?.(), options.summary?.()), proposal: p.data });
      }
      if (name === "goal_current" && empty.safeParse(args).success) {
        return [heading, "仅限本单 · " + JSON.stringify(m.scope),
          describeDiagnosis(taskDiagnosis(o, options.evidence?.())),
          ...o.plan.map(s => "步骤 " + s.id + " · " + s.title + " · " + s.status),
          ...m.criteria.map((c, i) => (i + 1) + ". " + c.title + " · " + verdict[c.status]),
        ].join("\n");
      }
      if (name === "goal_evidence" && empty.safeParse(args).success) {
        return [heading, ...m.criteria.map(c => {
          if (c.evidenceExpiredAt) return c.title + " · 证据已过期，无法复核";
          if (c.evidenceClearedAt) return c.title + " · 证据已清除，无法复核";
          return [c.title, verdict[c.status], c.source === "owner" ? "本人核对" : c.source === "check" ? "平台检查" : null,
            c.reviewedAt, c.checkRunId && "检查 " + c.checkRunId, c.checkpointCommit && "提交 " + c.checkpointCommit,
            c.evidence && "依据 " + c.evidence.slice(0, 300)].filter(Boolean).join(" · ");
        })].join("\n");
      }
      if (name === "goal_propose") {
        const p = change.safeParse(args);
        if (p.success) return [heading, "变更草稿，原任务及禁止事项保持不变。请本人在详情中暂停后核对修订。",
          "提议 · " + p.data.proposal, "原因 · " + p.data.reason].join("\n");
      }
      if (name === "step_submit" && step) {
        const p = submit.safeParse(args);
        const now = activeStep(o);
        if (!p.success || now?.id !== step.id || o.managed?.agentId !== snapshot.m.agentId) return denied;
        const index = p.data.criterion - 1;
        const c = m.criteria[index];
        if (!c || c.id !== criteria[index]?.id || c.evidenceClearedAt || c.evidenceExpiredAt || c.status !== "pending") return denied;
        return [heading, "待验草稿 · 步骤 " + now.id + " · " + now.title + " → " + c.title,
          "模型说明 · " + p.data.summary, "尚未验收。请本人核对执行回执、步骤及验收项，不能将这份说明作为通过依据。"].join("\n");
      }
      return denied;
    },
  };
}
