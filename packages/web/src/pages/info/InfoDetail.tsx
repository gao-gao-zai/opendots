// SPDX-License-Identifier: GPL-3.0-or-later
// 一个信息搜集任务（m2-spec 4.1、8.2）：问题、结果、来源、工具调用记录、"发出去的内容"、抓到的网页；
// awaiting_approval、queued、running 的可以停止。
// 来源、搜索结果、网页正文都来自外部网页和模型：一律按纯文本显示，链接只认 http/https（components/External.tsx）。
import { useState } from "react";
import type { InfoPageSummary, InfoResult, InfoTask } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { flattenPages, useInfoLog, useInfoPage, useInfoPages, useInfoTask } from "../../api/queries.ts";
import { ExternalLink, ExternalText } from "../../components/External.tsx";
import { DotLink, WorkOrderLink } from "../../components/links.tsx";
import { ConfirmButton, Empty, ErrorBox, Fold, Loading, MetaLine, StatusBadge, Time, prettyJson } from "../../components/ui.tsx";
import { INFO_TASK_STOPPABLE } from "../../lib/status.ts";
import { infoFailureKind, infoMode, infoSourceKind, infoTaskStatus, label } from "../../i18n/zh.ts";
import {
  OUTBOUND_LABEL,
  fetchedPages,
  findingSources,
  formatCost,
  formatDuration,
  infoDurationMs,
  logGapText,
  outboundCounts,
  outboundRows,
  redirectTargets,
  truncatedResultText,
  unsavedFetchText,
} from "./info.ts";
import type { FetchHop, OutboundRow } from "./info.ts";

function SourceRef({ s }: { s: InfoResult["sources"][number] }) {
  if (s.kind === "url") return <ExternalLink url={s.ref}>{s.title || s.ref}</ExternalLink>;
  return (
    <>
      <code>{s.ref}</code>
      {s.title && <span className="muted"> {s.title}</span>}
    </>
  );
}

function ResultView({ r, t }: { r: InfoResult; t: Pick<InfoTask, "limits" | "stopRequestedBy"> }) {
  return (
    <>
      {!r.submitted && <div className="notice">模型没有用 submit_result 交回，下面是它最后一条回复。</div>}
      {/* 这里显示的是存下的结果：投递时截短的不在这里截（truncatedResultText）。 */}
      {r.truncated && <div className="notice">{truncatedResultText(t)}</div>}
      <ExternalText text={r.summary} block />
      {r.findings.length > 0 && (
        <>
          <h4>结论</h4>
          <ol style={{ margin: 0, paddingLeft: 18 }}>
            {r.findings.map((f, i) => (
              <li key={i}>
                <span className="msg-text">{f.claim}</span>{" "}
                {findingSources(r, f.sourceRefs).map(({ n, source }) => (
                  <span key={n} className="small muted" title={source ? source.ref : "来源列表里没有这个编号"}>
                    [{n}]
                  </span>
                ))}
              </li>
            ))}
          </ol>
        </>
      )}
      {r.sources.length > 0 && (
        <>
          <h4>来源</h4>
          <ul className="small" style={{ margin: 0, paddingLeft: 18, listStyle: "none" }}>
            {r.sources.map((s) => (
              <li key={s.n}>
                [{s.n}] <span className="tag">{label(infoSourceKind, s.kind)}</span> <SourceRef s={s} />
              </li>
            ))}
          </ul>
        </>
      )}
      {r.gaps.length > 0 && (
        <>
          <h4>没查到的</h4>
          <ul style={{ margin: 0, paddingLeft: 18 }}>
            {r.gaps.map((g, i) => (
              <li key={i} className="msg-text">{g}</li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}

function UsageView({ t }: { t: InfoTask }) {
  const u = t.usage;
  const l = t.limits;
  const row = (name: string, used: number, max: number | null) => (
    <>
      <dt>{name}</dt>
      <dd>
        {used}
        {max !== null ? ` / ${max}` : ""}
      </dd>
    </>
  );
  return (
    <dl className="kv small">
      {row("模型请求", u.modelRequests, l.maxModelRequests)}
      {row("工具调用", u.toolCalls, l.maxToolCalls)}
      {t.mode === "web" && row("抓取的网页", u.pagesFetched, l.maxPages)}
      {row("读入的字数", u.charsRead, l.maxCharsRead)}
      {row("输入 token", u.inputTokens, l.maxInputTokens)}
      {row("输出 token", u.outputTokens, null)}
      <dt>花费</dt>
      <dd>
        {formatCost(u.costUsd)}
        {l.maxCostUsd !== null ? ` / ${formatCost(l.maxCostUsd)}` : "（没设上限）"}
      </dd>
      <dt>超时</dt>
      <dd>{l.timeoutMin} 分钟</dd>
    </dl>
  );
}

/** 一跳：网址、连到的地址（走代理时注明）、状态码或错误。网址是对方给的（重定向），按外部链接显示。 */
function HopLine({ h }: { h: FetchHop }) {
  return (
    <li>
      {h.url ? <ExternalLink url={h.url} /> : <span className="muted">（参数太长，日志里截断了，看不到网址）</span>}
      <span className="muted">
        {" "}
        {h.address ? `→ ${h.address}${h.via === "proxy" ? "（经代理）" : ""}` : "（没有连出去）"}
        {h.status !== null && ` · HTTP ${h.status}`}
      </span>
      {h.error && <span style={{ color: "var(--tone-bad)" }}> · {h.error}</span>}
    </li>
  );
}

/** 抓取的逐跳记录折叠在这一行下面：一次抓取只算一次，重定向到的网址在摘要里直接列出来。 */
function HopFold({ r }: { r: OutboundRow }) {
  if (r.hops.length === 0) return null;
  const redirects = redirectTargets(r);
  return (
    <details className="fold small">
      <summary>
        连接记录（{r.hops.length} 跳）
        {redirects.length > 0 && <>，重定向到 {redirects.length} 个网址</>}
      </summary>
      <ol style={{ margin: "4px 0 0", paddingLeft: 18 }}>
        {r.hops.map((h) => (
          <HopLine key={h.seq} h={h} />
        ))}
      </ol>
    </details>
  );
}

/**
 * 工具调用记录和"发出去的内容"（日志里 outbound 的条目，m2-spec 4.1 第 7 条）。
 * 记录找不到（logGapText）时只说没有记录，不显示计数、不说"没有发出去的内容"。
 * 读记录出错（一页都没读到，或者读到一半）时也一样：只显示错误，记录不全，不能据此说没有发出去的内容。
 */
function LogView({ t }: { t: InfoTask }) {
  const log = useInfoLog(t.id);
  const entries = flattenPages(log.data);
  const gap = log.data ? logGapText(t, entries.length, log.data.pages.some((p) => p.missing)) : null;
  const missing = gap !== null;
  const failed = log.isError;
  const out = outboundRows(entries);
  const counts = outboundCounts(out);
  return (
    <>
      <h3 className="section-head">
        发出去的内容
        {!missing && !failed && (
          <span className="muted small" style={{ fontWeight: 400 }}>
            {" "}
            搜索词 {counts.query} · 网址 {counts.url} · MCP 参数 {counts.mcp}
          </span>
        )}
      </h3>
      <ErrorBox error={log.error} />
      {log.isPending ? (
        <Loading />
      ) : missing ? (
        <Empty>{gap}</Empty>
      ) : out.length === 0 ? (
        failed ? null : <Empty>没有发出去的内容</Empty>
      ) : (
        <table className="grid">
          <thead>
            <tr>
              <th>#</th>
              <th>种类</th>
              <th>工具</th>
              <th>内容</th>
              <th>时间</th>
            </tr>
          </thead>
          <tbody>
            {out.map((r) => (
              <tr key={r.seq}>
                <td>{r.seq}</td>
                <td>{OUTBOUND_LABEL[r.kind]}</td>
                <td><code>{r.tool}</code></td>
                <td className="ext-cell">
                  {r.kind === "url" ? <ExternalLink url={r.value} /> : <span className="msg-text">{r.value}</span>}
                  {r.error && <div className="small" style={{ color: "var(--tone-bad)" }}>{r.error}</div>}
                  <HopFold r={r} />
                </td>
                <td><Time iso={r.at} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <Fold summary={`工具调用记录（${entries.length}）`}>
        {entries.length === 0 ? (
          <Empty>{missing ? gap : failed ? "工具调用记录读不出来" : "还没有工具调用"}</Empty>
        ) : (
          <table className="grid">
            <thead>
              <tr>
                <th>#</th>
                <th>工具</th>
                <th>参数（脱敏后）</th>
                <th>结果</th>
                <th>用时</th>
                <th>时间</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => (
                <tr key={e.seq}>
                  <td>{e.seq}</td>
                  <td>
                    <code>{e.tool}</code>
                    {e.outbound && <span className="tag warn">外发</span>}
                  </td>
                  <td className="ext-cell"><pre className="ext-block small">{prettyJson(e.params)}</pre></td>
                  <td>{e.error ? <span style={{ color: "var(--tone-bad)" }}>{e.error}</span> : `${e.resultChars} 字`}</td>
                  <td>{e.durationMs} ms</td>
                  <td><Time iso={e.at} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Fold>
    </>
  );
}

/** 抓到的一个网页：展开时才拉；正文按纯文本显示（Markdown 里的 HTML 不渲染）。 */
function FetchedPage({ taskId, page: saved }: { taskId: string; page: InfoPageSummary }) {
  const n = saved.n;
  const [open, setOpen] = useState(false);
  const page = useInfoPage(taskId, n, open);
  const name = page.data ? page.data.title || page.data.url : saved.title || saved.url;
  return (
    <details className="fold" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        第 {n} 页{name ? <span className="muted small"> · {name}</span> : null}
      </summary>
      <div className="fold-body">
        {open && page.isPending && <Loading />}
        <ErrorBox error={page.error} />
        {page.data && (
          <>
            <div className="small">
              <ExternalLink url={page.data.url} />
            </div>
            <ExternalText text={page.data.markdown} block />
          </>
        )}
      </div>
    </details>
  );
}

/** 抓到的网页：只列服务端实际存下的（抓取失败的占了编号、计入抓取页数，但没有网页，不列）。 */
function FetchedPages({ t }: { t: InfoTask }) {
  const list = useInfoPages(t.id, true);
  const pages = fetchedPages(list.data?.items);
  const unsaved = list.data ? unsavedFetchText(t, pages.length) : null;
  return (
    <>
      <h3 className="section-head">抓到的网页（{list.data ? pages.length : "…"}）</h3>
      {list.isPending && <Loading />}
      <ErrorBox error={list.error} />
      {list.data && (pages.length ? pages.map((p) => <FetchedPage key={p.n} taskId={t.id} page={p} />) : <Empty>没有存下网页</Empty>)}
      {unsaved && <div className="muted small">{unsaved}</div>}
    </>
  );
}

function StopButton({ t }: { t: InfoTask }) {
  const stop = useCommand(() => commands.infoStop(t.id), { invalidate: () => [qk.infoTask(t.id), qk.infoTasks({})] });
  if (!INFO_TASK_STOPPABLE.includes(t.status)) return null;
  return (
    <>
      <ConfirmButton confirmText="确认停止" disabled={stop.isPending || t.stopRequestedBy !== null} onConfirm={() => stop.mutate()}>
        {t.stopRequestedBy ? "正在停止" : "停止"}
      </ConfirmButton>
      <ErrorBox error={stop.error} />
    </>
  );
}

export function InfoDetail({ infoTaskId }: { infoTaskId: string }) {
  const task = useInfoTask(infoTaskId);
  if (task.isPending) return <section className="column center"><Loading /></section>;
  if (task.error) return <section className="column center" style={{ padding: 16 }}><ErrorBox error={task.error} /></section>;
  const t = task.data;
  return (
    <section className="column center">
      <div className="column-head" style={{ flexWrap: "wrap" }}>
        <h1>信息搜集</h1>
        <StatusBadge status={t.status} text={label(infoTaskStatus, t.status)} />
        <span className="tag">{label(infoMode, t.mode)}</span>
        {t.stopRequestedBy && (
          <span className="muted small">{t.stopRequestedBy === "user" ? "你要求停下" : "挂的任务单结束了，要求停下"}</span>
        )}
        <span className="spacer" />
        <StopButton t={t} />
      </div>
      <div className="stream">
        <MetaLine
          parts={[
            <>发起：<DotLink dotId={t.dotId} /></>,
            t.workOrderId && <>任务单：<WorkOrderLink workOrderId={t.workOrderId} /></>,
            <>模型 {t.model.provider}/{t.model.modelId}</>,
            <>用时 {formatDuration(infoDurationMs(t, new Date()))}</>,
            <>花费 {formatCost(t.usage.costUsd)}</>,
            <>登记 <Time iso={t.createdAt} /></>,
          ]}
        />
        <h3 className="section-head">问题</h3>
        <ExternalText text={t.question} block />
        {t.mode === "local" && (t.scope.roots.length > 0 || t.scope.paths.length > 0) && (
          <div className="small">
            读的范围：
            {[...t.scope.roots, ...t.scope.paths].map((p) => (
              <code key={p}>{p} </code>
            ))}
          </div>
        )}
        {t.failure && (
          <div className="notice danger">
            <strong>{label(infoFailureKind, t.failure.kind)}：</strong>
            <span className="msg-text">{t.failure.message}</span>
          </div>
        )}
        <h3 className="section-head">结果</h3>
        {t.result ? <ResultView r={t.result} t={t} /> : <Empty>{INFO_TASK_STOPPABLE.includes(t.status) ? "还在查" : "没有结果"}</Empty>}
        <h3 className="section-head">用量和上限</h3>
        <UsageView t={t} />
        <LogView t={t} />
        {t.mode === "web" && <FetchedPages t={t} />}
      </div>
    </section>
  );
}
