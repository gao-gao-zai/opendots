// SPDX-License-Identifier: GPL-3.0-or-later
// Agent 时间线：按轮次分组，每轮开头是这一轮的情况（检查点提交、汇报、改动范围、项目检查），下面是条目。
import { useMemo, useState } from "react";
import type { AgentTurn } from "@opendots/contracts";
import { flattenPages, useAgentItems, useAgentTurns, useCheckRun, useTurnReport } from "../../api/queries.ts";
import { useServices } from "../../api/services.ts";
import { Empty, ErrorBox, Fold, Loading, StatusBadge, Time } from "../../components/ui.tsx";
import { checkRunStatus, label, reportStatus, turnEndKind, turnKind, turnStatus } from "../../i18n/zh.ts";
import { groupByTurn } from "../../lib/timeline.ts";
import { ItemView } from "./ItemView.tsx";

function CheckRunView({ checkRunId }: { checkRunId: string }) {
  const { api } = useServices();
  const run = useCheckRun(checkRunId);
  if (!run.data) return <ErrorBox error={run.error} />;
  const r = run.data;
  return (
    <Fold summary={<>项目检查 <StatusBadge status={r.status} text={label(checkRunStatus, r.status)} /></>}>
      {r.results.length === 0 && <span className="muted">没有检查命令</span>}
      {r.results.map((res, i) => (
        <div key={i} style={{ marginBottom: 8 }}>
          <div className="actions-row small">
            <strong>{res.name}</strong>
            <StatusBadge status={res.status} text={label(checkRunStatus, res.status)} />
            {res.exitCode !== null && <span className="muted">退出码 {res.exitCode}</span>}
            <span className="muted">{(res.durationMs / 1000).toFixed(1)} 秒</span>
            <a href={api.url(`/check-runs/${encodeURIComponent(r.id)}/output`, { index: i })} target="_blank" rel="noreferrer">
              完整输出
            </a>
          </div>
          <div className="cmdline">{res.commandLine}</div>
          {res.outputTail && <div className="terminal">{res.outputTail}</div>}
        </div>
      ))}
      {r.artifacts.length > 0 && <div className="small muted">新出现的产物：{r.artifacts.join("、")}</div>}
    </Fold>
  );
}

function FullReport({ agentId, turnId }: { agentId: string; turnId: string }) {
  const [open, setOpen] = useState(false);
  const report = useTurnReport(agentId, turnId, open);
  return (
    <details className="fold" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>汇报全文</summary>
      <div className="fold-body">
        {report.isPending && open ? <Loading /> : null}
        <ErrorBox error={report.error} />
        {report.data?.fullText ? <div className="msg-text">{report.data.fullText}</div> : report.data && <span className="muted">没有另存的全文</span>}
      </div>
    </details>
  );
}

function TurnHeader({ turn, index }: { turn: AgentTurn; index: number }) {
  const r = turn.report;
  return (
    <div className="turn-head">
      <strong>第 {index} 轮 · {label(turnKind, turn.kind)}</strong>
      <StatusBadge status={turn.status} text={label(turnStatus, turn.status)} />
      {turn.endKind && turn.endKind !== "normal" && <span className="tag">{label(turnEndKind, turn.endKind)}</span>}
      <span className="muted">
        <Time iso={turn.startedAt} />
        {turn.completedAt && <> – <Time iso={turn.completedAt} /></>}
      </span>
      {turn.checkpointCommit && (
        <span className="muted" title="检查点提交">
          提交 <code>{turn.checkpointCommit.slice(0, 10)}</code>
        </span>
      )}
      {turn.checkpointError && <span className="tag danger" title={turn.checkpointError}>检查点提交失败</span>}
      {turn.scope && turn.scope.outOfScope.length > 0 && (
        <span className="tag danger" title={turn.scope.outOfScope.join("\n")}>
          {turn.scope.outOfScope.length} 个文件越出改动范围
        </span>
      )}
      {turn.scope && <span className="muted">改了 {turn.scope.changed.length} 个文件</span>}
      {r && <StatusBadge status={r.status === "done" ? "completed" : r.status === "partial" ? "partially_completed" : r.status} text={`汇报：${label(reportStatus, r.status)}`} />}
    </div>
  );
}

function TurnDetails({ agentId, turn }: { agentId: string; turn: AgentTurn }) {
  const r = turn.report;
  const hasInput = turn.input && turn.kind !== "brief";
  if (!r && !turn.failure && !turn.checkRunId && !hasInput && !turn.scope?.outOfScope.length) return null;
  return (
    <div style={{ display: "grid", gap: 4, marginBottom: 8 }}>
      {hasInput && (
        <Fold summary="这一轮发给 Agent 的消息">
          <div className="msg-text">{turn.input}</div>
        </Fold>
      )}
      {turn.failure && <div className="error-box">{turn.failure.message}</div>}
      {r && (
        <div className="env src-agent">
          <div className="env-head">
            <span className="kind">汇报</span>
            <span className="muted">{label(reportStatus, r.status)}</span>
          </div>
          <div className="env-body">
            {r.summary}
            {r.changes && `\n\n改动：${r.changes}`}
            {r.openIssues && `\n\n遗留问题：${r.openIssues}`}
            {r.decisionsNeeded && `\n\n需要决定：${r.decisionsNeeded}`}
          </div>
        </div>
      )}
      {(r || turn.reportFile) && <FullReport agentId={agentId} turnId={turn.id} />}
      {turn.scope && turn.scope.outOfScope.length > 0 && (
        <Fold summary="越出改动范围的文件" className="error">
          <pre>{turn.scope.outOfScope.join("\n")}</pre>
        </Fold>
      )}
      {turn.checkRunId && <CheckRunView checkRunId={turn.checkRunId} />}
    </div>
  );
}

export function AgentTimeline({ agentId }: { agentId: string }) {
  const turns = useAgentTurns(agentId);
  const items = useAgentItems(agentId);
  const all = useMemo(() => flattenPages(items.data), [items.data]);
  const groups = useMemo(() => groupByTurn(turns.data?.items ?? [], all), [turns.data, all]);
  if (items.isPending || turns.isPending) return <Loading />;
  if (items.error || turns.error) return <ErrorBox error={items.error ?? turns.error} />;
  if (!groups.length) return <Empty>还没有动静</Empty>;
  return (
    <>
      {groups.map((g) => (
        <section className="turn" key={g.turn?.id ?? "loose"}>
          {g.turn && <TurnHeader turn={g.turn} index={g.index} />}
          {g.turn && <TurnDetails agentId={agentId} turn={g.turn} />}
          {g.items.map((it) => (
            <ItemView key={it.id} item={it} />
          ))}
        </section>
      ))}
      {items.isFetchingNextPage && <Loading what="正在读取更多条目…" />}
    </>
  );
}
