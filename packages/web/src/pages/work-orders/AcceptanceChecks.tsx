// SPDX-License-Identifier: GPL-3.0-or-later
import { coordinationAgentIds, coordinationEvidence, type AgentTurn, type CheckRun, type ManagedOrder, type WorkOrder } from "@opendots/contracts";
import { useQueries } from "@tanstack/react-query";
import { qk, type ListPage } from "../../api/keys.ts";
import { useAgent } from "../../api/queries.ts";
import { useServices } from "../../api/services.ts";
import { ErrorBox } from "../../components/ui.tsx";
import { label, checkRunStatus, reportStatus, turnStatus } from "../../i18n/zh.ts";
import { links } from "../../lib/router.ts";

export function ProofReferences({ proof }: { proof: Pick<ManagedOrder["criteria"][number], "turnId" | "checkRunId" | "checkpointCommit" | "checkTree"> }) {
  return <div className="goal-summary">
    {proof.turnId && <p>轮次编号 · <code>{proof.turnId}</code></p>}
    {proof.checkRunId && <p>检查编号 · <code>{proof.checkRunId}</code></p>}
    {proof.checkpointCommit && <p>检查点提交 · <code>{proof.checkpointCommit}</code></p>}
    {proof.checkTree && <p>检查文件树 · <code>{proof.checkTree}</code></p>}
  </div>;
}

function blockReason(turn?: AgentTurn, run?: CheckRun) {
  if (!turn) return "尚未收到本次执行记录";
  if (turn.finishLost) return "平台收尾未完成。请核对原工作区并修订任务。";
  if (turn.status !== "completed") return turn.failure?.message || "执行尚未正常结束";
  if (turn.checkpointError) return "检查点异常 · " + turn.checkpointError;
  if (turn.scope?.outOfScope.length) return "存在超出任务范围的改动";
  if (turn.report?.status !== "done") return turn.report?.openIssues || "尚无成功报告";
  if (!turn.checkRunId) return null;
  if (!run) return "尚未取得与本轮及工作区匹配的平台检查";
  if (run.status !== "passed") return "平台检查" + label(checkRunStatus, run.status);
  if (!run.completedAt || !run.results.length || run.results.some((r) => r.status !== "passed")) return "平台检查不完整或有子项未通过";
  return null;
}

// UI 只做拦截和提示。服务端会在用户提交核对结论时再次检查本版执行与授权。
export function useAttemptEvidence(order: WorkOrder) {
  const { api } = useServices();
  const m = order.managed!;
  const agent = useAgent(m.agentId ?? null);
  const queries = useQueries({ queries: coordinationAgentIds(order).map(agentId => ({
    queryKey: qk.agentTurns(agentId), queryFn: () => api.get<ListPage<AgentTurn>>("/agents/" + encodeURIComponent(agentId) + "/turns"),
  })) });
  const turns = queries.flatMap(q => q.error ? [] : (q.data?.items ?? []).filter(t => t.workOrderId === order.id)
    .sort((a, b) => b.ordinal - a.ordinal || b.id.localeCompare(a.id)).slice(0, 2));
  const checkIds = [...new Set(turns.map(t => t.checkRunId).filter((id): id is string => !!id))];
  const checks = useQueries({ queries: checkIds.map(id => ({ queryKey: qk.checkRun(id),
    queryFn: () => api.get<CheckRun>("/check-runs/" + encodeURIComponent(id)),
  })) });
  const evidence = coordinationEvidence(order, turns, checks.flatMap(q => q.error || !q.data ? [] : [q.data]),
    !agent.error && agent.data?.workOrderId === order.id ? agent.data.queuedReason : undefined, !agent.error ? agent.data ?? undefined : undefined);
  const { turn, run } = evidence;
  const blocked = m.agentId ? blockReason(turn, run) : null;
  return { turn, run, blocked, evidence, pending: queries.some(q => q.isPending) || checks.some(q => q.isPending),
    error: agent.error ?? queries.find(q => q.error)?.error ?? checks.find(q => q.error)?.error };
}

export function AttemptEvidence({ agentId, attempt }: { agentId: string; attempt: ReturnType<typeof useAttemptEvidence> }) {
  const { api } = useServices();
  const { turn, run, blocked } = attempt;
  return <div className="goal-summary">
    <a className="link" href={links.agent(agentId)}>本版执行与检查记录</a>
    <ErrorBox error={attempt.error} />
    {turn && <>
      <p>第 {turn.ordinal + 1} 轮 · {label(turnStatus, turn.status)} · Agent 报告{turn.report ? label(reportStatus, turn.report.status) : "未收到"}</p>
      <ProofReferences proof={{ turnId: turn.id, checkRunId: turn.checkRunId ?? undefined, checkpointCommit: turn.checkpointCommit ?? undefined, checkTree: run?.tree ?? undefined }} />
      {turn.report && <details className="fold">
        <summary>查看本轮报告</summary>
        <div className="fold-body msg-text">{turn.report.summary}{turn.report.openIssues && <p>遗留问题 · {turn.report.openIssues}</p>}</div>
      </details>}
      {!turn.checkRunId && <p className="muted">本轮没有关联的平台检查。</p>}
    </>}
    {blocked && <p className="notice" role="status">{blocked}，不能记录通过。</p>}
    {run && <details className="fold" open={!!blocked}>
      <summary>平台检查 · {label(checkRunStatus, run.status)} · {run.results.length} 项</summary>
      <div className="fold-body goal-summary">
        {run.results.map((r, i) => <div key={i}>
          <strong>{r.name} · {r.status === "skipped" ? "跳过" : label(checkRunStatus, r.status)}</strong>
          {r.exitCode !== null && <span> · 退出码 {r.exitCode}</span>}
          {r.outputFile && <> · <a className="link" href={api.url("/check-runs/" + encodeURIComponent(run.id) + "/output", { index: i })} target="_blank" rel="noreferrer">完整输出</a></>}
          {r.status !== "passed" && r.outputTail && <p className="msg-text">{r.outputTail}</p>}
        </div>)}
      </div>
    </details>}
  </div>;
}
