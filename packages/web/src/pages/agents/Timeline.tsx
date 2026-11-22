// SPDX-License-Identifier: GPL-3.0-or-later
// Agent 时间线（样稿 agent.html）：按轮次分组。每轮开头一行"第 N 轮 · 时间 · 状态"（还有检查点提交、改了几个文件、越界、检查点失败），
// 下面第一条是这一轮发给 Agent 的话（第 1 轮是任务简报），然后是条目（连着的推理并成一条收起），
// 最后是这一轮的结果：出错、汇报（摘要 + 全文收起）、越出改动范围的文件、项目检查。
import { useMemo, useState } from "react";
import type { ReactNode } from "react";
import type { AgentSpend, AgentTurn, Item } from "@opendots/contracts";
import { flattenPages, useAgentItems, useAgentTurns, useCheckRun, useTurnReport } from "../../api/queries.ts";
import { useServices } from "../../api/services.ts";
import { StatusDot } from "../../components/Status.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { checkRunStatus, label, reportStatus, turnEndKind, turnKind, turnStatus } from "../../i18n/zh.ts";
import { groupByTurn } from "../../lib/timeline.ts";
import { ItemView, LongText, OutFold, ReasoningGroup, TlEntry } from "./ItemView.tsx";
import { DayTime } from "../work-orders/WorkOrderBits.tsx";
import { SPEND_INCOMPLETE_TEXT, spendIncomplete, spendText, spendTitle } from "../dots/spend.ts";

function CheckRunView({ checkRunId, at }: { checkRunId: string; at: string | null }) {
  const { api } = useServices();
  const run = useCheckRun(checkRunId);
  if (!run.data) {
    return (
      <TlEntry iso={at} icon="check">
        <div className="ag-t-kind">项目检查</div>
        {run.error ? <ErrorBox error={run.error} /> : <Loading />}
      </TlEntry>
    );
  }
  const r = run.data;
  return (
    <TlEntry iso={at} icon="check">
      <div className="ag-t-line">
        <span className="ag-t-kind">项目检查</span>
        <StatusDot status={r.status} label={label(checkRunStatus, r.status)} />
      </div>
      {r.results.length === 0 && <div className="ag-t-meta">没有检查命令</div>}
      {r.results.map((res, i) => (
        <div key={i} className="ag-check">
          <div className="ag-t-line">
            <code className="ag-c" title={res.name}>
              {res.commandLine}
            </code>
          </div>
          <div className="ag-t-meta">
            <span>{res.name}</span>
            <StatusDot status={res.status} label={label(checkRunStatus, res.status)} />
            {res.exitCode !== null && <span className={res.exitCode !== 0 ? "ag-fail" : undefined}>退出码 {res.exitCode}</span>}
            <span>{(res.durationMs / 1000).toFixed(1)} 秒</span>
            <a className="link" href={api.url(`/check-runs/${encodeURIComponent(r.id)}/output`, { index: i })} target="_blank" rel="noreferrer">
              完整输出
            </a>
          </div>
          {res.outputTail && (
            <OutFold summary="输出的最后几行">
              <pre>{res.outputTail}</pre>
            </OutFold>
          )}
        </div>
      ))}
      {r.artifacts.length > 0 && <div className="ag-t-meta">新出现的产物：{r.artifacts.join("、")}</div>}
    </TlEntry>
  );
}

/** 汇报全文：展开时才去读。 */
function FullReport({ agentId, turnId }: { agentId: string; turnId: string }) {
  const [open, setOpen] = useState(false);
  const report = useTurnReport(agentId, turnId, open);
  return (
    <OutFold summary="汇报全文" onToggle={setOpen}>
      {report.isPending && open ? <Loading /> : null}
      <ErrorBox error={report.error} />
      {report.data?.fullText ? <div className="ag-out-text msg-text">{report.data.fullText}</div> : report.data && <span className="muted">没有另存的全文</span>}
    </OutFold>
  );
}

/** 汇报的状态按任务单的状态上色（完成、部分完成、失败、受阻）。 */
function reportDotStatus(s: string): string {
  return s === "done" ? "completed" : s === "partial" ? "partially_completed" : s;
}

/** 这一轮的花费和来源（m5-spec 6.2、6.8、11.2）；在跑的写"到现在"，进程中断的标最后几秒可能没记上。 */
function TurnSpend({ turn, spend }: { turn: AgentTurn; spend: AgentSpend }) {
  return (
    <>
      <span className="ag-spend num-tab" title={spendTitle(spend)}>
        {turn.status === "running" ? "到现在花费" : "花费"} {spendText(spend)}
      </span>
      {spendIncomplete(turn) && <span className="ag-fail">{SPEND_INCOMPLETE_TEXT}</span>}
    </>
  );
}

function RoundHead({ turn, index, host }: { turn: AgentTurn; index: number; host: boolean }) {
  return (
    <div className="ag-round" title={turn.completedAt ? `结束于 ${new Date(turn.completedAt).toLocaleString("zh-CN")}` : undefined}>
      <strong>第 {index} 轮</strong>
      <DayTime iso={turn.startedAt} />
      <StatusDot status={turn.status} label={label(turnStatus, turn.status)} />
      {turn.endKind && turn.endKind !== "normal" && <span>{label(turnEndKind, turn.endKind)}</span>}
      {!host && turn.checkpointCommit && (
        <span title="检查点提交">
          提交 <code>{turn.checkpointCommit.slice(0, 10)}</code>
        </span>
      )}
      {!host && turn.checkpointError && (
        <span className="ag-fail" title={turn.checkpointError}>
          检查点提交失败
        </span>
      )}
      {turn.spend && <TurnSpend turn={turn} spend={turn.spend} />}
      {!host && turn.scope && <span>改了 {turn.scope.changed.length} 个文件</span>}
      {!host && turn.scope && turn.scope.outOfScope.length > 0 && (
        <span className="ag-fail" title={turn.scope.outOfScope.join("\n")}>
          {turn.scope.outOfScope.length} 个越出改动范围
        </span>
      )}
    </div>
  );
}

/** 这一轮的结果：出错、汇报、越界的文件、项目检查。 */
function TurnEnd({ agentId, turn, host }: { agentId: string; turn: AgentTurn; host: boolean }) {
  const r = turn.report;
  const at = turn.completedAt ?? null;
  return (
    <>
      {turn.failure && (
        <TlEntry iso={at} icon="alert">
          <div className="error-box">{turn.failure.message}</div>
        </TlEntry>
      )}
      {(r || turn.reportFile) && (
        <TlEntry iso={at} icon="clipboard">
          <div className="ag-t-line">
            <span className="ag-t-kind">汇报</span>
            {r && <StatusDot status={reportDotStatus(r.status)} label={label(reportStatus, r.status)} />}
          </div>
          {r && (
            <div className="ag-report">
              <div className="ag-t-text msg-text">{r.summary}</div>
              {r.changes && (
                <div className="ag-t-text msg-text">
                  <span className="muted">改动：</span>
                  {r.changes}
                </div>
              )}
              {r.openIssues && (
                <div className="ag-t-text msg-text">
                  <span className="muted">遗留问题：</span>
                  {r.openIssues}
                </div>
              )}
              {r.decisionsNeeded && (
                <div className="ag-t-text msg-text">
                  <span className="muted">需要决定：</span>
                  {r.decisionsNeeded}
                </div>
              )}
            </div>
          )}
          <FullReport agentId={agentId} turnId={turn.id} />
        </TlEntry>
      )}
      {!host && turn.scope && turn.scope.outOfScope.length > 0 && (
        <TlEntry iso={at} icon="alert">
          <div className="ag-t-kind ag-fail">{turn.scope.outOfScope.length} 个文件越出改动范围</div>
          <OutFold summary="看是哪些文件">
            <pre>{turn.scope.outOfScope.join("\n")}</pre>
          </OutFold>
        </TlEntry>
      )}
      {!host && turn.checkRunId && <CheckRunView checkRunId={turn.checkRunId} at={at} />}
    </>
  );
}

/** 一组条目：连着的推理并成一条（"推理 · 3 段"），和这一轮开头那句一样的"发给 Agent"不再重复显示。 */
function Entries({ items, input, pendingRequestIds }: { items: Item[]; input: string | null; pendingRequestIds: ReadonlySet<string> }) {
  const out: ReactNode[] = [];
  let run: Item[] = [];
  const flush = () => {
    if (run.length) out.push(<ReasoningGroup key={`r:${run[0]?.id}`} items={run} />);
    run = [];
  };
  for (const it of items) {
    if (it.type === "reasoning") {
      run.push(it);
      continue;
    }
    flush();
    if (it.type === "user_message" && input !== null && (it.text ?? "").trim() === input.trim()) continue;
    out.push(<ItemView key={it.id} item={it} onPage={!!it.requestId && pendingRequestIds.has(it.requestId)} />);
  }
  flush();
  return <>{out}</>;
}

export function AgentTimeline({
  agentId,
  brief,
  createdAt,
  pendingRequestIds = [],
  executionKind = "workspace",
}: {
  agentId: string;
  /** 还一轮都没开始时，先把任务简报列出来。 */
  brief?: string;
  createdAt?: string;
  /** 正显示在本页上方的待处理请求。 */
  pendingRequestIds?: readonly string[];
  executionKind?: "workspace" | "host";
}) {
  const turns = useAgentTurns(agentId);
  const items = useAgentItems(agentId);
  const all = useMemo(() => flattenPages(items.data), [items.data]);
  const groups = useMemo(() => groupByTurn(turns.data?.items ?? [], all), [turns.data, all]);
  const onPage = new Set(pendingRequestIds);
  if (items.isPending || turns.isPending) return <Loading />;
  if (items.error || turns.error) return <ErrorBox error={items.error ?? turns.error} />;
  if (!groups.some((g) => g.turn)) {
    return (
      <section className="ag-timeline" aria-label="时间线">
        <div className="ag-round">
          <strong>还没开始</strong>
        </div>
        <ol className="ag-tl">
          {brief && (
            <TlEntry iso={createdAt} icon="message">
              <div className="ag-t-kind">任务简报</div>
              <LongText text={brief} />
            </TlEntry>
          )}
          {groups.map((g) => (
            <Entries key="loose" items={g.items} input={null} pendingRequestIds={onPage} />
          ))}
        </ol>
        {!groups.length && <p className="ag-tl-empty">还没有动静</p>}
      </section>
    );
  }
  return (
    <section className="ag-timeline" aria-label="时间线">
      {groups.map((g) => (
        <div key={g.turn?.id ?? "loose"}>
          {g.turn && <RoundHead turn={g.turn} index={g.index} host={executionKind === "host"} />}
          <ol className="ag-tl">
            {g.turn && g.turn.input && (
              <TlEntry iso={g.turn.startedAt} icon="message">
                <div className="ag-t-kind">{label(turnKind, g.turn.kind)}</div>
                <LongText text={g.turn.input} />
              </TlEntry>
            )}
            <Entries items={g.items} input={g.turn?.input ?? null} pendingRequestIds={onPage} />
            {g.turn && <TurnEnd agentId={agentId} turn={g.turn} host={executionKind === "host"} />}
          </ol>
        </div>
      ))}
      {items.isFetchingNextPage && <Loading what="正在读取更多条目…" />}
    </section>
  );
}
