// SPDX-License-Identifier: GPL-3.0-or-later
import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { approvedDeliverySummary, taskContinuation, taskSourceFingerprint, stepDraftMatches, type CoordinationEvidence, stepPlanProblem, type Dot, type ManagedContextView, type StepPlanDraft, type WorkOrder } from "@opendots/contracts";
import { useServices } from "../../api/services.ts";
import { Button } from "../../components/Button.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { useReadOnly } from "../../lib/readOnly.ts";
import { useGoalDisconnected } from "./GoalControls.tsx";

/** Preserve original instructions verbatim. Proposed evidence and interfaces become reviewable requirements. */
export function stepSuggestionDescription(order: WorkOrder, draft: StepPlanDraft): string {
  return order.description + "\n\n步骤执行约定草案（原范围、禁止项与权限上限继续有效）：\n" + draft.proposal.steps.map((s, i) => [
    `${i + 1}. ${s.title} · 对应验收项 ${s.criteria.join("、")}`,
    "预期证据：" + s.expectedEvidence,
    s.writeArea && "预计写入区（仍需核对许可）：" + s.writeArea,
    s.sharedInterface && "共享接口：" + s.sharedInterface,
  ].filter(Boolean).join("\n")).join("\n");
}

export function usableStepSuggestion(order: WorkOrder, dot: Dot, view: ManagedContextView | undefined, draft: StepPlanDraft, evidence?: CoordinationEvidence, chief?: Dot): string | null {
  if (taskContinuation(order, evidence).stopAttempts) return "连续失败，请本人先核对新事实与费用并修订任务，不能继续采用追加尝试";
  if (!view || view.dotId !== dot.id || view.workOrderId !== order.id || view.revision !== order.managed?.revision ||
      view.generation !== (dot.contextGeneration ?? 1) || !stepDraftMatches(draft, view) ||
      !view.stepDrafts?.some(s => JSON.stringify(s.draft) === JSON.stringify(draft)))
    return "建议来源或会话已变化，请重新核对；原文字仍可查阅";
  const disclosed = chief && chief.role === "chief" && !chief.archivedAt && !chief.rotating && !chief.compacting && !dot.rotating
    ? approvedDeliverySummary(order, { sourceSessionId: view.sessionId, sourceGeneration: view.generation,
      coordinatorId: chief.id, coordinatorSessionId: chief.currentSessionId, coordinatorGeneration: chief.contextGeneration ?? 1 }, evidence)
    : undefined;
  if (!draft.sourceFingerprint || draft.sourceFingerprint !== taskSourceFingerprint(order, evidence, disclosed))
    return "建议的来源证据已变化或旧版未记录指纹，请重新生成本版草案";
  return stepPlanProblem(order, draft.proposal);
}

export function StepSuggestion({ order, dot, conversationId, renderDraft, evidence, chief }: {
  order: WorkOrder; dot: Dot; conversationId: string; evidence?: CoordinationEvidence; chief?: Dot;
  renderDraft: (draft: StepPlanDraft, blocked: string | null, done: () => void, messageId: string) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<{ messageId: string; draft: StepPlanDraft } | null>(null);
  const { api } = useServices();
  const readOnly = useReadOnly();
  const disconnected = useGoalDisconnected();
  const m = order.managed!;
  const generation = dot.contextGeneration ?? 1;
  const context = useQuery({
    queryKey: ["managed-context", dot.id, generation, order.id, m.revision],
    queryFn: async () => {
      const v = await api.get<ManagedContextView>("/dots/" + encodeURIComponent(dot.id) + "/managed-context", { workOrderId: order.id, revision: m.revision });
      if (v.workOrderId !== order.id || v.dotId !== dot.id || v.goalId !== m.goalId || v.revision !== m.revision || v.generation !== generation)
        throw new Error("建议所属会话已更新，请刷新任务");
      return v;
    },
    enabled: open && !readOnly && !disconnected, gcTime: 0, retry: false, refetchInterval: open && !disconnected ? 5000 : false,
  });
  const view = !context.error && !disconnected && !readOnly ? context.data : undefined;
  const drafts = view?.stepDrafts ?? [];
  const blocked = selected ? disconnected ? "实时状态中断，请刷新后重新核对" : usableStepSuggestion(order, dot, view, selected.draft, evidence, chief) : null;
  const ask = () => {
    const container = document.getElementById(conversationId);
    const details = container?.querySelector("details");
    if (details) details.open = true;
    container?.scrollIntoView({ behavior: "smooth", block: "start" });
    container?.querySelector("summary")?.focus();
  };
  return <details className="fold" open={open} onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>负责人步骤建议 · 预览后人工确认</summary>
    {open && <div className="fold-body goal-summary">
      <p>在本版隔离会话向负责人提出“请为本单建议执行步骤，列出依赖、预期证据和共享接口”。沿用你主动发送的那一轮，不额外启动规划模型。</p>
      <Button viewOnly size="sm" onClick={ask}>打开本单隔离会话</Button>
      <p>建议不会选择账号、授权执行或判定通过。采用后仍要核对修订，逐步确认派发与费用。重启或授权变化后无法核实来源的旧建议仅保留为文字。</p>
      <ErrorBox error={context.error} />
      {context.isPending && !disconnected && !readOnly && <Loading />}
      {(readOnly || disconnected) && <p role="status">{readOnly ? "解锁后可查看建议" : "实时状态中断，不能采用建议"}</p>}
      {view && !drafts.length && <p>当前没有可采用的本版步骤建议。可先向负责人提问，或在“修订或重做”手动规划。</p>}
      {drafts.map(({ messageId, draft }) => <section className="card goal-summary" key={messageId}>
        <strong>本单第 {draft.revision} 版 · {draft.proposal.steps.length} 步</strong>
        <p>建议依据 · {draft.proposal.reason}</p>
        <ol>{draft.proposal.steps.map((s, i) => <li key={i}>
          {s.title} · {s.kind === "review" ? "独立只读审查" : "执行"}
          <p>{s.dependsOn.length ? "等待步骤 " + s.dependsOn.map(n => n + 1).join("、") : "无单内前置步骤"} · 对应验收项 {s.criteria.join("、")}</p>
          <p>预期证据 · {s.expectedEvidence}</p>
          {s.writeArea && <p>预计写入区 · {s.writeArea}（待本人核对）</p>}
          {s.sharedInterface && <p>共享接口 · {s.sharedInterface}</p>}
        </li>)}</ol>
        <Button disabled={!!usableStepSuggestion(order, dot, view, draft, evidence, chief)} onClick={() => setSelected({ messageId, draft })}>载入修订预览</Button>
      </section>)}
      {selected && <section className="goal-summary">
        {blocked && <p role="alert">{blocked}</p>}
        {!blocked && renderDraft(selected.draft, blocked, () => { setSelected(null); void context.refetch(); }, selected.messageId)}
        <Button viewOnly size="sm" onClick={() => setSelected(null)}>放弃本次建议预览</Button>
      </section>}
      <Button viewOnly size="sm" disabled={context.isFetching || readOnly || disconnected} onClick={() => { void context.refetch(); }}>刷新步骤建议</Button>
    </div>}
  </details>;
}
