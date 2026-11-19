// SPDX-License-Identifier: GPL-3.0-or-later
// 对话的样子（设计稿 dot.html、chief.html）：thread.ts 整理好的一块块画出来。
// - 你说的话：右边浅灰气泡；Dot 写的字：一段正文，没有头像和名字，悬停时右下角出现时间；
// - 总 Dot 下的单：一张"下了 N 张任务单"的卡片，每张一行（编号、标题、截止、交给谁）；
// - 状态更新、Dot 调用的工具、思考：同一段里并成一行"N 条状态更新 · M 个操作 · 今天 09:14 – 09:31"，点开一条条看，
//   每条还能再展开看原文；紧挨在回复前面、只有 Dot 自己操作的那一组不占一行，悬停回复时右下角"N 个操作"点开看（thread.ts）；
// - Agent 汇报、Dot 发来的消息、任务单往来、信息搜集结果：折成一行的卡片，点开看全文；
// - 任务单和 Agent 的链接点了在右边抽屉里打开（DotView 在外层拦下点击）。
// 样子在 styles/conversation.css（cv-）。
import { Fragment, useId, useState } from "react";
import type { ReactNode } from "react";
import { useAgent, useDotCompactions } from "../../api/queries.ts";
import { AssistantError, DotMessageBody, MemoryToolTitle, ToolCallDetail, roleLabel } from "../../components/DotMessageView.tsx";
import { EnvelopeItemCard } from "../../components/EnvelopeCards.tsx";
import { ViaClient } from "../../components/ViaClient.tsx";
import { Icon } from "../../components/icons.tsx";
import type { IconName } from "../../components/icons.tsx";
import { AgentLink, DotName } from "../../components/links.tsx";
import { Row } from "../../components/Layout.tsx";
import { StatusDot, Tag } from "../../components/Status.tsx";
import type { EnvelopeItem } from "../../lib/envelope.ts";
import { memoryToolSummary } from "../../lib/memoryTool.ts";
import { links } from "../../lib/router.ts";
import { dotMailKind, envelopeKind, infoMode, label, reportStatus, workOrderStatus } from "../../i18n/zh.ts";
import { brainMarkerNote } from "./compaction.ts";
import { argString, argsOf, eventCounts, reportStatusOf, resultJson } from "./thread.ts";
import type { DispatchCall, ThreadBlock, ThreadEvent, ToolCallBlock } from "./thread.ts";
import { clockTime, dayKey, dayLabel, friendlyTime, fullTime } from "./time.ts";
import { When } from "./When.tsx";
import { numLabel, useWorkOrderIndex } from "./drawer/workOrderIndex.ts";
import type { WorkOrderIndex } from "./drawer/workOrderIndex.ts";

// ---------- 正文：段落、列表、`代码`、**加粗**、「任务单标题」链到任务单 ----------

type Para = { type: "p"; lines: string[] } | { type: "ol"; start: number; items: string[] } | { type: "ul"; items: string[] };

/** 按空行分段；以"1. ""- "开头的连续几行是列表。 */
export function paragraphs(text: string): Para[] {
  const out: Para[] = [];
  for (const chunk of text.split(/\n[ \t]*\n/)) {
    let cur: Para | null = null;
    for (const line of chunk.split("\n")) {
      const ol = /^\s*(\d{1,3})[.、)）]\s*(.*)$/.exec(line);
      const ul = ol ? null : /^\s*[-*•]\s+(.*)$/.exec(line);
      if (ol) {
        if (cur?.type === "ol") cur.items.push(ol[2]!);
        else out.push((cur = { type: "ol", start: Number(ol[1]), items: [ol[2]!] }));
      } else if (ul) {
        if (cur?.type === "ul") cur.items.push(ul[1]!);
        else out.push((cur = { type: "ul", items: [ul[1]!] }));
      } else if (cur && cur.type !== "p" && /^\s{2,}\S/.test(line)) {
        cur.items[cur.items.length - 1] += `\n${line.trim()}`;
      } else if (line.trim() !== "" || cur?.type === "p") {
        if (cur?.type === "p") cur.lines.push(line);
        else out.push((cur = { type: "p", lines: [line] }));
      }
    }
  }
  return out;
}

const ID_RE = "(?:wo|ag)_[0-9a-f][0-9a-f-]{15,}";
const INLINE = new RegExp(`\`([^\`\\n]+)\`|\\*\\*([^*\\n]+)\\*\\*|「([^」\\n]{1,80})」(?:（(${ID_RE})）)?|(${ID_RE})`, "g");

/** 平台写的编号（wo_…、ag_…）换成任务单编号、Agent 名字；其余的编号括号去掉（界面上不出现内部编号）。 */
const OTHER_IDS = /（(?:dot|inf|mem|dml|mrg|req|ws|prj|dlv|mwr|dcp|dss)_[0-9a-f][0-9a-f-]{15,}）|\b(?:dot|inf|mem|dml|mrg|req|ws|prj|dlv|mwr|dcp|dss)_[0-9a-f][0-9a-f-]{15,}\b/g;

function WoRef({ id, title, idx }: { id: string; title?: string; idx: WorkOrderIndex }) {
  const wo = idx.byId.get(id);
  const n = numLabel(idx.numberOf(id));
  const t = title ?? wo?.title;
  return (
    <a className="link cv-ref" href={links.workOrder(id)} title={t}>
      {n}
      {n && t ? " " : ""}
      {t ?? (n || "任务单")}
    </a>
  );
}

function AgentName({ agentId }: { agentId: string }) {
  const a = useAgent(agentId);
  return <>{a.data?.title ?? "Agent"}</>;
}

/** 一行字里的 `代码`、**加粗**、「任务单」。 */
export function Inline({ text, idx }: { text: string; idx: WorkOrderIndex }) {
  const out: ReactNode[] = [];
  const clean = text.replace(OTHER_IDS, "");
  let last = 0;
  let k = 0;
  for (const m of clean.matchAll(INLINE)) {
    const at = m.index;
    if (at > last) out.push(clean.slice(last, at));
    last = at + m[0].length;
    const [, code, bold, quoted, quotedId, bareId] = m;
    if (code !== undefined) out.push(<code key={k++}>{code}</code>);
    else if (bold !== undefined) out.push(<strong key={k++}>{bold}</strong>);
    else if (quoted !== undefined) {
      const id = quotedId ?? idx.byTitle.get(quoted)?.id;
      if (id && quotedId?.startsWith("ag_")) out.push(<span key={k++}>「<AgentLink agentId={quotedId} />」</span>);
      else if (id) out.push(<WoRef key={k++} id={id} title={quoted} idx={idx} />);
      else out.push(`「${quoted}」`);
    } else if (bareId) {
      out.push(
        bareId.startsWith("wo_") ? (
          <WoRef key={k++} id={bareId} idx={idx} />
        ) : (
          <a key={k++} className="link" href={links.agent(bareId)}>
            <AgentName agentId={bareId} />
          </a>
        ),
      );
    }
  }
  if (last < clean.length) out.push(clean.slice(last));
  return <>{out}</>;
}

/** Dot 写的一段话（也用在汇报的正文里）。 */
export function Prose({ text, idx }: { text: string; idx: WorkOrderIndex }) {
  return (
    <>
      {paragraphs(text).map((p, i) =>
        p.type === "p" ? (
          <p key={i}>
            <Inline text={p.lines.join("\n")} idx={idx} />
          </p>
        ) : p.type === "ol" ? (
          <ol key={i} start={p.start === 1 ? undefined : p.start}>
            {p.items.map((t, j) => (
              <li key={j}>
                <Inline text={t} idx={idx} />
              </li>
            ))}
          </ol>
        ) : (
          <ul key={i}>
            {p.items.map((t, j) => (
              <li key={j}>
                <Inline text={t} idx={idx} />
              </li>
            ))}
          </ul>
        ),
      )}
    </>
  );
}

// ---------- 总 Dot 下的单 ----------

function DispatchCard({ dispatch, idx }: { dispatch: DispatchCall[]; idx: WorkOrderIndex }) {
  return (
    <div className="card cv-dispatch">
      <div className="cv-dispatch-head">
        <Icon name="arrowRight" size="sm" />
        下了 {dispatch.length} 张任务单
      </div>
      {dispatch.map(({ call, result }) => {
        const r = resultJson(result);
        const woId = typeof r?.workOrderId === "string" ? r.workOrderId : null;
        const to = argString(call, "toDotId") ?? argString(call, "dotId");
        const deadline = argString(call, "deadline");
        return (
          <Row
            key={call.id}
            href={woId ? links.workOrder(woId) : undefined}
            icon="clipboard"
            num={woId ? numLabel(idx.numberOf(woId)) || undefined : undefined}
            title={argString(call, "title") ?? "（没写标题）"}
            sub={deadline ? `截止 ${friendlyTime(deadline)}` : undefined}
            status={
              !result ? (
                <StatusDot kind="wait" label="等待结果" />
              ) : result.isError ? (
                <StatusDot kind="err" label="没有下成" title={result.blocks.map((b) => (b.type === "text" ? b.text : "")).join("")} />
              ) : undefined
            }
            trailing={to ? <span className="cv-to"><DotName dotId={to} /></span> : undefined}
          />
        );
      })}
    </div>
  );
}

// ---------- 折起来的一行：状态更新、操作、思考 ----------

function short(s: string, n = 72): string {
  const one = s.replace(OTHER_IDS, "").replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n)}…` : one;
}

function firstLine(text: string): string {
  return text.split("\n").find((l) => l.trim() !== "" && !l.startsWith("#")) ?? "";
}

/** 工具调用写成一句话（常用的工具）。 */
function callLine(call: ToolCallBlock): ReactNode {
  const s = (k: string) => argString(call, k);
  const a = argsOf(call);
  switch (call.name) {
    case "work_order_open":
      return `登记任务单「${s("title") ?? "…"}」`;
    case "work_order_create":
      return `下任务单「${s("title") ?? "…"}」`;
    case "work_order_update":
      return `任务单改为${label(workOrderStatus, s("status") ?? "")}${s("progress") ? `：${short(s("progress")!, 40)}` : ""}`;
    case "plan_update":
      return `更新计划（${Array.isArray(a.steps) ? a.steps.length : 0} 步）`;
    case "agent_spawn":
      return `派出 Agent「${s("title") ?? "…"}」`;
    case "agent_send":
      return "给 Agent 发消息";
    case "agent_stop":
      return "停下 Agent";
    case "workspace_request":
      return `申请工作区${s("shortName") ? `「${s("shortName")}」` : ""}`;
    case "branch_merge":
      return "提交合并";
    case "dot_send":
      return `给 Dot 发消息「${s("title") ?? "…"}」`;
    case "info_search":
      return `发起信息搜集：${short(s("question") ?? "", 48)}`;
    case "ask_user":
      return `问你：${short(s("question") ?? "", 48)}`;
    case "dot_propose":
      return `建议新建 Dot「${s("name") ?? "…"}」`;
  }
  return (
    <>
      调用 <code>{call.name}</code>
    </>
  );
}

function itemLine(item: EnvelopeItem): ReactNode {
  const kind = label(envelopeKind, item.kind);
  if (item.kind === "status_update") {
    const n = item.text.split("\n").filter((l) => l.startsWith("- ")).length;
    return n ? `状态更新：${n} 项变化` : "状态更新";
  }
  if (item.kind === "status_board") return "完整状态板";
  if (item.kind === "interim" && item.attrs["agent"])
    return (
      <>
        Agent「<AgentName agentId={item.attrs["agent"]} />」：{short(item.text, 56)}
      </>
    );
  const line = short(firstLine(item.text));
  return line ? `${kind}：${line}` : kind;
}

function EventLine({ e, dotId }: { e: ThreadEvent; dotId: string }) {
  switch (e.kind) {
    case "item":
      return <>{itemLine(e.item)}</>;
    case "call": {
      const isMemory = memoryToolSummary(e.call.name, e.call.args, null) !== null;
      return (
        <>
          {isMemory ? <MemoryToolTitle block={e.call} result={e.result} dotId={dotId} /> : callLine(e.call)}
          {!e.result && <StatusDot kind="wait" label="等待结果" />}
          {e.result?.isError && <StatusDot kind="err" label="出错" />}
        </>
      );
    }
    case "thinking":
      return <>思考{e.redacted ? "（已隐去）" : ""}</>;
    case "message":
      return <>{e.text !== undefined ? `信封外的文字：${short(e.text, 48)}` : roleLabel(e.entry.message)}</>;
  }
}

function EventDetail({ e, dotId, nonce }: { e: ThreadEvent; dotId: string; nonce: string | null }) {
  switch (e.kind) {
    case "item":
      return <EnvelopeItemCard item={e.item} />;
    case "call":
      return <ToolCallDetail block={e.call} result={e.result} nonce={nonce} />;
    case "thinking":
      return <div className="msg-text">{e.text || "（模型没有给出思考的内容）"}</div>;
    case "message":
      return e.text !== undefined ? <div className="msg-text">{e.text}</div> : <DotMessageBody entry={e.entry} nonce={nonce} dotId={dotId} />;
  }
}

/** 折起来的一行里的一条条：时间、一句话，点开看原文。 */
function EventList({ events, dotId, nonce }: { events: ThreadEvent[]; dotId: string; nonce: string | null }) {
  return (
    <ul>
      {events.map((e) => (
        <li key={e.key} className={e.excluded ? "is-excluded" : undefined}>
          <details className="cv-ev">
            <summary>
              <time className="time" dateTime={e.at} title={fullTime(e.at)}>
                {clockTime(e.at)}
              </time>
              <span className="what">
                <EventLine e={e} dotId={dotId} />
              </span>
            </summary>
            <div className="cv-ev-body">
              {e.excluded && <Tag>不进入上下文</Tag>}
              <EventDetail e={e} dotId={dotId} nonce={nonce} />
            </div>
          </details>
        </li>
      ))}
    </ul>
  );
}

/** ["3 条状态更新", "2 个操作"]。 */
function countParts(events: readonly ThreadEvent[]): string[] {
  const c = eventCounts(events);
  return [
    c.items && `${c.items} 条状态更新`,
    c.calls && `${c.calls} 个操作`,
    c.thinking && `思考 ${c.thinking} 次`,
    c.other && `${c.other} 条其他消息`,
  ].filter((x): x is string => !!x);
}

/** "3 条状态更新 · 2 个操作"。 */
function countText(events: readonly ThreadEvent[]): string {
  return countParts(events).join(" · ");
}

/** 时间范围"今天 09:14 – 09:31"；同一分钟只写一个，跨天的两头都写日期。 */
export function rangeText(from: string, to: string, now: Date = new Date()): string {
  const a = friendlyTime(from, now);
  if (clockTime(from) === clockTime(to) && dayKey(from) === dayKey(to)) return a;
  return `${a} – ${dayKey(from) === dayKey(to) ? clockTime(to) : friendlyTime(to, now)}`;
}

function EventsLine({ events, dotId, nonce }: { events: ThreadEvent[]; dotId: string; nonce: string | null }) {
  const c = eventCounts(events);
  const from = events[0]!.at;
  const to = events.at(-1)!.at;
  return (
    <details className="cv-sys">
      <summary>
        <Icon name="activity" size="sm" />
        {countParts(events).map((t) => (
          <Fragment key={t}>
            <span>{t}</span>
            <span aria-hidden="true">·</span>
          </Fragment>
        ))}
        {c.errors > 0 && (
          <>
            <StatusDot kind="err" label={`${c.errors} 个出错`} />
            <span aria-hidden="true">·</span>
          </>
        )}
        <span className="num-tab" title={`${fullTime(from) ?? ""} – ${fullTime(to) ?? ""}`}>
          {rangeText(from, to)}
        </span>
        <Icon name="chevRight" size="xs" className="chev" />
      </summary>
      <EventList events={events} dotId={dotId} nonce={nonce} />
    </details>
  );
}

/**
 * Dot 的一段回复：纯正文。悬停时右下角出现时间；回复前面有 Dot 自己的操作时，时间前面多一个"N 个操作"，
 * 点了在回复下面展开那几条（键盘聚焦到它时也会出现）。
 */
function DotReply({ b, dotId, nonce, idx }: { b: Extract<ThreadBlock, { type: "dot" }>; dotId: string; nonce: string | null; idx: WorkOrderIndex }) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const hasOps = b.ops.length > 0;
  return (
    <div className={`cv-dot${b.excluded ? " is-excluded" : ""}${open ? " is-ops-open" : ""}`}>
      <div className="cv-dot-body">
        <Prose text={b.text} idx={idx} />
      </div>
      {b.dispatch.length > 0 && <DispatchCard dispatch={b.dispatch} idx={idx} />}
      {hasOps && (
        <div className="cv-sys cv-ops" id={listId} hidden={!open}>
          <EventList events={b.ops} dotId={dotId} nonce={nonce} />
        </div>
      )}
      <div className="cv-meta">
        {hasOps && (
          <>
            <button
              type="button"
              className="cv-ops-btn"
              aria-expanded={open}
              aria-controls={listId}
              title={`回复前 Dot 做的事（${rangeText(b.ops[0]!.at, b.ops.at(-1)!.at)}）`}
              onClick={() => setOpen((v) => !v)}
            >
              {countText(b.ops)}
              <Icon name="chevRight" size="xs" className="chev" />
            </button>
            <span aria-hidden="true">·</span>
          </>
        )}
        <When iso={b.at} />
      </div>
    </div>
  );
}

// ---------- 要你看的：Agent 汇报、Dot 的消息、任务单往来、信息搜集结果 ----------

function reportIcon(kind: string): IconName {
  if (kind.startsWith("work_order")) return "clipboard";
  if (kind === "dot_mail") return "message";
  if (kind.startsWith("info_")) return "search";
  if (kind === "agent_error" || kind === "agent_no_report") return "alert";
  return "bot";
}

/** 卡片标题和后面的状态（"· 完成"）。 */
/** 信封里的截止时间：能解析就写成"11月20日 18:00"，不能就照原样。 */
function deadlineText(raw: string): string {
  const t = friendlyTime(raw);
  return t === "—" ? raw : t;
}

function reportHead(item: EnvelopeItem, idx: WorkOrderIndex): { title: ReactNode; status: string | null } {
  const a = item.attrs;
  const agent = a["agent"] ? <AgentName agentId={a["agent"]} /> : "…";
  const dot = a["from_dot"] ? <DotName dotId={a["from_dot"]} /> : "Dot";
  const woId = a["work_order"];
  const wo = woId ? `${numLabel(idx.numberOf(woId))} ${idx.byId.get(woId)?.title ?? ""}`.trim() : "";
  const st = reportStatusOf(item.text);
  switch (item.kind) {
    case "agent_report":
      return { title: <>Agent「{agent}」交回汇报</>, status: st ? label(reportStatus, st) : null };
    case "forwarded_report":
      return { title: <>转交的 Agent「{agent}」原始汇报</>, status: st ? label(reportStatus, st) : null };
    case "agent_no_report":
      return { title: <>Agent「{agent}」没有交回汇报</>, status: null };
    case "agent_error":
      return { title: <>Agent「{agent}」出了异常</>, status: null };
    case "agent_question":
      return { title: <>Agent「{agent}」问了一个问题</>, status: null };
    case "dot_mail": {
      const subject = firstLine(item.text).replace(/^【[^】]*】\s*/, "");
      return {
        title: (
          <>
            {dot}：{subject || "发来消息"}
          </>
        ),
        status: a["mail_kind"] ? label(dotMailKind, a["mail_kind"]) : null,
      };
    }
    case "work_order":
      return { title: <>{dot}下了任务单 {wo}</>, status: a["deadline"] ? `截止 ${deadlineText(a["deadline"])}` : null };
    case "work_order_update":
      return { title: <>{dot}更新了任务单 {wo}</>, status: a["status"] ? label(workOrderStatus, a["status"]) : null };
    case "work_order_result":
      return { title: <>{dot}交回了任务单 {wo}</>, status: a["status"] ? label(workOrderStatus, a["status"]) : null };
    case "work_order_canceled":
      return { title: <>{dot}取消了任务单 {wo}</>, status: null };
    case "info_result":
      return { title: <>信息搜集的结果{wo ? `（${wo}）` : ""}</>, status: a["mode"] ? label(infoMode, a["mode"]) : null };
    case "info_failed":
      return { title: <>信息搜集没有完成</>, status: item.source === "external" ? "出错的原文" : null };
  }
  return { title: label(envelopeKind, item.kind), status: null };
}

interface Section {
  key: string | null;
  text: string;
}

/** "做了什么：…"这样的行分成一节节；"状态："不要（写在标题后面）。 */
function sections(text: string): Section[] {
  const out: Section[] = [];
  let cur: Section | null = null;
  for (const line of text.split("\n")) {
    const m = /^([\p{Script=Han}A-Za-z]{1,8})：\s*(.*)$/u.exec(line);
    if (m) {
      cur = { key: m[1]!, text: m[2]! };
      out.push(cur);
    } else if (cur) cur.text += `\n${line}`;
    else out.push((cur = { key: null, text: line }));
  }
  return out.filter((s) => s.key !== "状态" && (s.key !== null || s.text.trim() !== ""));
}

function ReportBody({ item, idx }: { item: EnvelopeItem; idx: WorkOrderIndex }) {
  let text = item.text;
  // 标题里已经写了的第一行（"任务单「…」交回结果：完成"、"【求助】…"）不再重复
  if (item.kind.startsWith("work_order") || item.kind === "dot_mail") text = text.split("\n").slice(1).join("\n");
  return (
    <>
      {sections(text).map((s, i) =>
        s.key ? (
          <div key={i}>
            <h4>{s.key}</h4>
            <Prose text={s.text.trim()} idx={idx} />
          </div>
        ) : (
          <div key={i}>
            <Prose text={s.text.trim()} idx={idx} />
          </div>
        ),
      )}
    </>
  );
}

function ReportCard({ item, at, excluded, idx }: { item: EnvelopeItem; at: string; excluded: boolean; idx: WorkOrderIndex }) {
  const { title, status } = reportHead(item, idx);
  const a = item.attrs;
  return (
    <details className={`card cv-report${excluded ? " is-excluded" : ""}`}>
      <summary>
        <Icon name={reportIcon(item.kind)} size="sm" />
        <span className="cv-report-title">{title}</span>
        {status && <span className="cv-report-st">· {status}</span>}
        <Icon name="chevRight" size="xs" className="chev" />
      </summary>
      <div className="cv-report-body">
        <ReportBody item={item} idx={idx} />
        <p className="cv-report-meta">
          <When iso={at} />
          {a["work_order"] && (
            <>
              {" · 任务单 "}
              <WoRef id={a["work_order"]} idx={idx} />
            </>
          )}
          {a["agent"] && (
            <>
              {" · Agent "}
              <AgentLink agentId={a["agent"]} />
            </>
          )}
          {a["info"] && (
            <>
              {" · "}
              <a className="link" href={links.infoTask(a["info"])}>
                看信息搜集详情
              </a>
            </>
          )}
          {excluded && <Tag>不进入上下文</Tag>}
        </p>
      </div>
    </details>
  );
}

// ---------- 整个对话 ----------

export function Thread({ blocks, dotId, nonce }: { blocks: readonly ThreadBlock[]; dotId: string; nonce: string | null }) {
  const idx = useWorkOrderIndex();
  // 只有对话里有对方压缩的标记时才拉压缩记录（悬停说明按是谁发起的分开写，审查 DOT-3）
  const compactions = useDotCompactions(blocks.some((b) => b.type === "marker") ? dotId : null);
  return (
    <>
      {blocks.map((b) => {
        switch (b.type) {
          case "day":
            return (
              <div key={b.key} className="cv-day">
                {dayLabel(b.at)}
              </div>
            );
          case "user": {
            // 外部程序以你的名义发的（m5-spec 5.7）：气泡下面标"经「名字」"
            const via = b.item.attrs["via_client"];
            return (
              <Fragment key={b.key}>
                <div className={`cv-user${b.excluded ? " is-excluded" : ""}`} title={fullTime(b.at)}>
                  {b.item.text.trim()}
                </div>
                {via && <ViaClient name={via} />}
              </Fragment>
            );
          }
          case "marker":
            return (
              <div key={b.key} className="cv-marker" title={`${fullTime(b.at)}。${brainMarkerNote(b.at, compactions.data?.items ?? null)}；这条标记不进入上下文`}>
                {b.text}
              </div>
            );
          case "dot":
            return <DotReply key={b.key} b={b} dotId={dotId} nonce={nonce} idx={idx} />;
          case "dispatch":
            return <DispatchCard key={b.key} dispatch={b.dispatch} idx={idx} />;
          case "events":
            return <EventsLine key={b.key} events={b.events} dotId={dotId} nonce={nonce} />;
          case "report":
            return <ReportCard key={b.key} item={b.item} at={b.at} excluded={b.excluded} idx={idx} />;
          case "error":
            return <AssistantError key={b.key} message={b.message} />;
        }
      })}
    </>
  );
}
