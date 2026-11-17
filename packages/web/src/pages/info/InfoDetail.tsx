// SPDX-License-Identifier: GPL-3.0-or-later
// 一个信息搜集任务（m2-spec 4.1、8.2）：问题、结果、来源、工具调用记录、"发出去的内容"、抓到的网页；
// awaiting_approval、queued、running 的可以停止（中性的描边“停止”在顶栏，点了先弹确认框，红色只在框里）。
// 和 Agent、任务单的详情页一个样子：顶栏是“信息搜集 / 问题开头”和状态（“信息搜集”回到列表，带着原来的筛选），
// 760 宽一栏，顶上一张概况卡片（发起、任务单、模式、模型、用时、登记），问题全文只在“问题”里写一次；各块是页面小节（Section）。
// 来源、搜索结果、网页正文都来自外部网页和模型：一律按纯文本显示，链接只认 http/https（components/External.tsx）。
import { useState } from "react";
import type { InfoPageSummary, InfoResult, InfoTask } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { flattenPages, useInfoLog, useInfoPage, useInfoPages, useInfoTask } from "../../api/queries.ts";
import { ExternalLink, ExternalText } from "../../components/External.tsx";
import { Button } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { ConversationLayout, Section, TopbarTitle } from "../../components/Layout.tsx";
import { StatusDot, Tag } from "../../components/Status.tsx";
import { Empty, ErrorBox, Fold, Loading, prettyJson } from "../../components/ui.tsx";
import { When } from "../dots/When.tsx";
import { INFO_TASK_STOPPABLE } from "../../lib/status.ts";
import { infoFailureKind, infoMode, infoSourceKind, infoTaskStatus, label } from "../../i18n/zh.ts";
import { links } from "../../lib/router.ts";
import { DayTime, DotChip, SumCell, WorkOrderRefLink } from "../work-orders/WorkOrderBits.tsx";
import { questionHead } from "./InfoBits.tsx";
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
    <div className="info-result">
      {!r.submitted && <div className="notice">模型没有用 submit_result 交回，下面是它最后一条回复。</div>}
      {/* 这里显示的是存下的结果：投递时截短的不在这里截（truncatedResultText）。 */}
      {r.truncated && <div className="notice">{truncatedResultText(t)}</div>}
      <ExternalText text={r.summary} block />
      {r.findings.length > 0 && (
        <>
          <h3 className="info-sub">结论</h3>
          <ol className="info-findings">
            {r.findings.map((f, i) => (
              <li key={i}>
                <span className="msg-text">{f.claim}</span>{" "}
                {findingSources(r, f.sourceRefs).map(({ n, source }) => (
                  <span key={n} className="info-ref" title={source ? source.ref : "来源列表里没有这个编号"}>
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
          <h3 className="info-sub">来源</h3>
          <ul className="info-sources">
            {r.sources.map((s) => (
              <li key={s.n}>
                <span className="info-ref">[{s.n}]</span> <Tag>{label(infoSourceKind, s.kind)}</Tag> <SourceRef s={s} />
              </li>
            ))}
          </ul>
        </>
      )}
      {r.gaps.length > 0 && (
        <>
          <h3 className="info-sub">没查到的</h3>
          <ul className="info-gaps">
            {r.gaps.map((g, i) => (
              <li key={i} className="msg-text">{g}</li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

function UsageView({ t }: { t: InfoTask }) {
  const u = t.usage;
  const l = t.limits;
  const row = (name: string, used: number, max: number | null) => (
    <>
      <dt>{name}</dt>
      <dd>
        {used.toLocaleString("zh-CN")}
        {max !== null ? ` / ${max.toLocaleString("zh-CN")}` : ""}
      </dd>
    </>
  );
  return (
    <dl className="kv info-usage">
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
      {h.error && <span className="info-err"> · {h.error}</span>}
    </li>
  );
}

/** 抓取的逐跳记录折叠在这一行下面：一次抓取只算一次，重定向到的网址在摘要里直接列出来。 */
function HopFold({ r }: { r: OutboundRow }) {
  if (r.hops.length === 0) return null;
  const redirects = redirectTargets(r);
  return (
    <details className="fold info-hops">
      <summary>
        连接记录（{r.hops.length} 跳）
        {redirects.length > 0 && <>，重定向到 {redirects.length} 个网址</>}
      </summary>
      <ol className="info-hop-list">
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
      <Section title="发出去的内容" desc={!missing && !failed ? `搜索词 ${counts.query} · 网址 ${counts.url} · MCP 参数 ${counts.mcp}` : undefined}>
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
                  <td className="info-num">{r.seq}</td>
                  <td>{OUTBOUND_LABEL[r.kind]}</td>
                  <td>
                    <code>{r.tool}</code>
                  </td>
                  <td className="ext-cell">
                    {r.kind === "url" ? <ExternalLink url={r.value} /> : <span className="msg-text">{r.value}</span>}
                    {r.error && <div className="info-err">{r.error}</div>}
                    <HopFold r={r} />
                  </td>
                  <td className="info-time">
                    <When iso={r.at} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Section>
      <Section title="工具调用记录" count={entries.length}>
        <Fold summary={`逐条看工具调用记录（${entries.length}）`}>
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
                    <td className="info-num">{e.seq}</td>
                    <td>
                      <code>{e.tool}</code>
                      {e.outbound && (
                        <>
                          {" "}
                          <Tag>外发</Tag>
                        </>
                      )}
                    </td>
                    <td className="ext-cell">
                      <pre className="ext-block small">{prettyJson(e.params)}</pre>
                    </td>
                    <td>{e.error ? <span className="info-err">{e.error}</span> : `${e.resultChars} 字`}</td>
                    <td className="info-time">{e.durationMs} ms</td>
                    <td className="info-time">
                      <When iso={e.at} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Fold>
      </Section>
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
        第 {n} 页{name ? <span className="info-page-name"> · {name}</span> : null}
      </summary>
      <div className="fold-body">
        {open && page.isPending && <Loading />}
        <ErrorBox error={page.error} />
        {page.data && (
          <>
            <div className="info-page-url">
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
    <Section title={`抓到的网页（${list.data ? pages.length : "…"}）`}>
      {list.isPending && <Loading />}
      <ErrorBox error={list.error} />
      {list.data && (pages.length ? <div className="info-pages">{pages.map((p) => <FetchedPage key={p.n} taskId={t.id} page={p} />)}</div> : <Empty>没有存下网页</Empty>)}
      {unsaved && <p className="info-note">{unsaved}</p>}
    </Section>
  );
}

/** 停止：中性的描边按钮，点了先弹确认框（红色只在框里）。已经要求停下的显示“正在停止”。 */
function StopButton({ t }: { t: InfoTask }) {
  const [asking, setAsking] = useState(false);
  const stop = useCommand(() => commands.infoStop(t.id), {
    invalidate: () => [qk.infoTask(t.id), qk.infoTasks({})],
    onSuccess: () => setAsking(false),
  });
  if (!INFO_TASK_STOPPABLE.includes(t.status)) return null;
  return (
    <>
      <Button icon="stop" disabled={stop.isPending || t.stopRequestedBy !== null} onClick={() => setAsking(true)}>
        {t.stopRequestedBy ? "正在停止" : "停止"}
      </Button>
      {asking && (
        <ConfirmDialog
          open
          title="停止这个信息搜集任务？"
          confirmLabel="停止"
          pending={stop.isPending}
          error={stop.error}
          onCancel={() => {
            stop.reset();
            setAsking(false);
          }}
          onConfirm={() => stop.mutate()}
        >
          <p>正在调用的工具会被打断，已经查到的不会交回给 Dot。</p>
        </ConfirmDialog>
      )}
    </>
  );
}

/** 顶栏上的短标题：问题的第一句（不长的话），不然取开头。全文在“问题”里。 */
function shortTitle(q: string): string {
  const one = q.replace(/\s+/g, " ").trim();
  const first = /^[^？?。！!；;]*[？?。！!；;]/.exec(one)?.[0];
  return first && first.length <= 32 ? first : questionHead(one, 28);
}

/** 顶上的概况卡片（和 Agent、任务单详情的一样）：发起的 Dot、挂的任务单、模式、模型、用时和花费、登记时间。 */
function Summary({ t }: { t: InfoTask }) {
  const model = `${t.model.provider}/${t.model.modelId}`;
  return (
    <dl className="card aw-sum">
      <SumCell k="发起">
        <DotChip dotId={t.dotId} />
      </SumCell>
      <SumCell k="任务单">{t.workOrderId ? <WorkOrderRefLink id={t.workOrderId} /> : <span className="muted">没有挂在任务单上</span>}</SumCell>
      <SumCell k="模式">{label(infoMode, t.mode)}</SumCell>
      <SumCell k="模型" title={model}>
        <span className="aw-ellipsis">{model}</span>
      </SumCell>
      <SumCell k="用时">
        {formatDuration(infoDurationMs(t, new Date()))}
        <span className="muted">· 花费 {formatCost(t.usage.costUsd)}</span>
      </SumCell>
      <SumCell k="登记">
        <DayTime iso={t.createdAt} />
      </SumCell>
    </dl>
  );
}

/** 一个信息搜集任务的详情页。backHref 是顶栏“信息搜集”回到的地方（列表页带着原来的筛选）。 */
export function InfoDetail({ infoTaskId, backHref = links.infoTasks() }: { infoTaskId: string; backHref?: string }) {
  const task = useInfoTask(infoTaskId);
  const t = task.data;
  const title = (
    <TopbarTitle crumb={{ href: backHref, label: "信息搜集" }} status={t && <StatusDot status={t.status} label={label(infoTaskStatus, t.status)} />}>
      {t ? <span title={t.question}>{shortTitle(t.question) || "信息搜集"}</span> : ""}
    </TopbarTitle>
  );
  if (!t) {
    return (
      <ConversationLayout variant="page" title={title}>
        {task.isPending ? <Loading /> : <ErrorBox error={task.error} />}
      </ConversationLayout>
    );
  }
  return (
    <ConversationLayout variant="page" title={title} actions={INFO_TASK_STOPPABLE.includes(t.status) && <StopButton t={t} />}>
      <div className="info-detail">
        {t.stopRequestedBy && <div className="notice info">{t.stopRequestedBy === "user" ? "你要求停下" : "挂的任务单结束了，要求停下"}</div>}
        <Summary t={t} />
        <Section title="问题">
          <div className="stack">
            <ExternalText text={t.question} block />
            {t.mode === "local" && (t.scope.roots.length > 0 || t.scope.paths.length > 0) && (
              <div className="info-scope">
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
          </div>
        </Section>
        <Section title="结果">
          {t.result ? <ResultView r={t.result} t={t} /> : <Empty>{INFO_TASK_STOPPABLE.includes(t.status) ? "还在查" : "没有结果"}</Empty>}
        </Section>
        <Section title="用量和上限">
          <UsageView t={t} />
        </Section>
        <LogView t={t} />
        {t.mode === "web" && <FetchedPages t={t} />}
      </div>
    </ConversationLayout>
  );
}
