// SPDX-License-Identifier: GPL-3.0-or-later
// 时间线上的一条（m1-spec 4.3；样稿 agent.html 的 .tl）：左边时间（时:分）、图标，右边内容。
// 文字、推理（收起）、命令（输出收起）、文件改动（改了几个文件 + 增删行数）、审批、提问、工具调用、压缩、错误、说明。
// 进行中的命令和回复，从事件流的 output 帧里实时显示（D-145）。样子在 styles/agents-workorders.css（.ag-tl）。
import { useState } from "react";
import type { ReactNode } from "react";
import type { Item } from "@opendots/contracts";
import { useLiveOutput } from "../../api/outputStore.ts";
import { useServices } from "../../api/services.ts";
import { Icon } from "../../components/icons.tsx";
import type { IconName } from "../../components/icons.tsx";
import { StatusDot } from "../../components/Status.tsx";
import { links } from "../../lib/router.ts";
import { toolCallName } from "../../lib/timeline.ts";
import { useStickToBottom } from "../../lib/useStickToBottom.ts";
import { itemStatus, itemType, label } from "../../i18n/zh.ts";

const hm = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });

/** 左边一栏的时间：只写"时:分"（哪一天看轮次那一行），悬停看完整时间。 */
function TimeCell({ iso }: { iso: string | null | undefined }) {
  const d = iso ? new Date(iso) : null;
  if (!d || Number.isNaN(d.getTime())) return <span className="ag-t-time" />;
  return (
    <time className="ag-t-time" dateTime={iso ?? undefined} title={d.toLocaleString("zh-CN")}>
      {hm.format(d)}
    </time>
  );
}

/** 时间线上的一行：时间、图标、内容。 */
export function TlEntry({ iso, icon, children, id }: { iso: string | null | undefined; icon: IconName; children: ReactNode; id?: string }) {
  return (
    <li id={id}>
      <TimeCell iso={iso} />
      <span className="ag-t-icon">
        <Icon name={icon} size="sm" />
      </span>
      <div className="ag-t-main">{children}</div>
    </li>
  );
}

/** 收起的输出、推理：一行灰字，点开看全文。 */
export function OutFold({ summary, children, onToggle }: { summary: ReactNode; children: ReactNode; onToggle?: (open: boolean) => void }) {
  return (
    <details className="ag-out" onToggle={onToggle ? (e) => onToggle(e.currentTarget.open) : undefined}>
      <summary>
        {summary}
        <Icon name="chevRight" size="xs" />
      </summary>
      <div className="ag-out-body">{children}</div>
    </details>
  );
}

/** 很长的一段话（任务简报）：先显示几行，"展开"看全文。 */
export function LongText({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 280 || text.split("\n").length > 6;
  return (
    <>
      <div className={`ag-t-text msg-text${long && !open ? " is-clamped" : ""}`}>{text}</div>
      {long && (
        <button type="button" className="link ag-more" onClick={() => setOpen(!open)}>
          {open ? "收起" : "展开全文"}
        </button>
      )}
    </>
  );
}

function LiveTerminal({ text }: { text: string }) {
  const ref = useStickToBottom<HTMLDivElement>();
  return (
    <div className="terminal ag-live" ref={ref}>
      {text}
    </div>
  );
}

function lineCount(text: string): number {
  return text.replace(/\n+$/, "").split("\n").length;
}

function CommandItem({ item }: { item: Item }) {
  const { output, api } = useServices();
  const live = useLiveOutput(output, item.id);
  const running = item.status === "in_progress";
  const text = running ? live || item.outputTail || "" : item.outputTail || "";
  const n = text ? lineCount(text) : 0;
  return (
    <>
      <div className="ag-t-line">
        <code className="ag-c" title={item.cwd ? `工作目录：${item.cwd}` : undefined}>
          {item.command ?? "（命令）"}
        </code>
      </div>
      <div className="ag-t-meta">
        <StatusDot status={item.status} label={label(itemStatus, item.status)} />
        {item.exitCode !== null && <span className={item.exitCode !== 0 ? "ag-fail" : undefined}>退出码 {item.exitCode}</span>}
        {!running && (item.outputFile || item.outputTail) && (
          <a className="link" href={api.url(`/agents/${encodeURIComponent(item.agentId)}/items/${encodeURIComponent(item.id)}/output`)} target="_blank" rel="noreferrer">
            完整输出
          </a>
        )}
      </div>
      {text &&
        (running ? (
          <LiveTerminal text={text} />
        ) : (
          <OutFold summary={item.outputFile ? `输出的最后 ${n} 行` : `输出 ${n} 行`}>
            <pre>{text}</pre>
          </OutFold>
        ))}
    </>
  );
}

function StreamingText({ item }: { item: Item }) {
  const { output } = useServices();
  const live = useLiveOutput(output, item.id);
  const text = item.status === "in_progress" && live ? live : (item.text ?? live);
  return <div className="ag-t-text msg-text">{text || <span className="muted">…</span>}</div>;
}

/** 推理的一段（收起的框里）：进行中的从事件流实时读。 */
function ReasoningText({ item }: { item: Item }) {
  const { output } = useServices();
  const live = useLiveOutput(output, item.id);
  const text = item.status === "in_progress" && live ? live : (item.text ?? live);
  return <pre>{text || "（没有内容）"}</pre>;
}

/** 连着的几段推理并成一条，收起来："推理 · 3 段"。 */
export function ReasoningGroup({ items }: { items: Item[] }) {
  const first = items[0];
  if (!first) return null;
  const running = items.some((it) => it.status === "in_progress");
  return (
    <TlEntry iso={first.createdAt} icon="bulb">
      <OutFold summary={`推理${items.length > 1 ? ` · ${items.length} 段` : ""}${running ? " · 进行中" : ""}`}>
        {items.map((it) => (
          <ReasoningText key={it.id} item={it} />
        ))}
      </OutFold>
    </TlEntry>
  );
}

function FileChangeItem({ item }: { item: Item }) {
  const files = item.files ?? [];
  return (
    <>
      <div className="ag-t-kind">
        改了 {files.length} 个文件
        {item.status !== "completed" && <StatusDot status={item.status} label={label(itemStatus, item.status)} />}
      </div>
      {files.length > 0 && (
        <div className="ag-diff">
          {files.map((f) => (
            <span key={f.path}>
              <span className="path">{f.path}</span>
              {f.kind !== "update" && <span className="kind">{f.kind === "add" ? "新文件" : "删除"}</span>}
              {f.added !== null && <span className={f.added ? "add" : "zero"}>+{f.added}</span>}
              {f.removed !== null && <span className={f.removed ? "del" : "zero"}>−{f.removed}</span>}
            </span>
          ))}
        </div>
      )}
    </>
  );
}

/** 审批、提问：有待处理的请求在本页上方时，点"回到上面的审批"滚过去；否则到收件箱处理。 */
function RequestItem({ item, onPage }: { item: Item; onPage: boolean }) {
  return (
    <>
      <div className="ag-t-line">
        <span className="ag-t-kind">{label(itemType, item.type)}</span>
        <StatusDot status={item.status} label={label(itemStatus, item.status)} />
        {item.requestId &&
          (onPage ? (
            <button
              type="button"
              className="link"
              onClick={() => document.getElementById(`ag-req-${item.requestId}`)?.scrollIntoView({ behavior: "smooth", block: "center" })}
            >
              回到上面的{item.type === "question" ? "提问" : "审批"}
            </button>
          ) : (
            <a className="link" href={links.inbox()}>
              到收件箱处理
            </a>
          ))}
      </div>
      {item.text && <div className="ag-t-text msg-text">{item.text}</div>}
    </>
  );
}

function ItemBody({ item, onPage }: { item: Item; onPage: boolean }) {
  switch (item.type) {
    case "command":
      return <CommandItem item={item} />;
    case "assistant_message":
      return (
        <>
          <div className="ag-t-kind">{label(itemType, item.type)}</div>
          <StreamingText item={item} />
        </>
      );
    case "reasoning":
      return (
        <OutFold summary={`推理${item.status === "in_progress" ? " · 进行中" : ""}`}>
          <ReasoningText item={item} />
        </OutFold>
      );
    case "file_change":
      return <FileChangeItem item={item} />;
    case "user_message":
      return (
        <>
          <div className="ag-t-kind">{label(itemType, item.type)}</div>
          <div className="ag-t-text msg-text">{item.text}</div>
        </>
      );
    case "approval_request":
    case "question":
      return <RequestItem item={item} onPage={onPage} />;
    // MCP 工具、动态工具、联网搜索（m2-spec 2.2）：正文是驱动写的一句说明（调用了什么、搜了什么、出错原因），直接显示；
    // OpenDots 自己的报告工具 server 是 opendots。
    case "tool_call": {
      const tool = toolCallName(item.tool);
      return (
        <>
          {(item.text || !tool) && <div className="ag-t-text msg-text">{item.text || "（工具调用）"}</div>}
          <div className="ag-t-meta">
            <StatusDot status={item.status} label={label(itemStatus, item.status)} />
            {tool && <code>{tool.name}</code>}
            {tool?.platform && <span>OpenDots 自己的工具，不算进工具调用次数</span>}
          </div>
        </>
      );
    }
    case "error":
      return <div className="error-box">{item.text}</div>;
    case "compaction":
    case "notice":
      return <div className="ag-t-text muted">{item.text || label(itemType, item.type)}</div>;
  }
}

const ICONS: Record<Item["type"], IconName> = {
  user_message: "message",
  assistant_message: "bot",
  reasoning: "bulb",
  command: "terminal",
  file_change: "file",
  approval_request: "shield",
  question: "message",
  tool_call: "sliders",
  compaction: "info",
  notice: "info",
  error: "alert",
};

/** 时间线上的一条。onPage：它的请求正显示在本页上方（审批卡片），链接改成"回到上面的审批"。 */
export function ItemView({ item, onPage = false }: { item: Item; onPage?: boolean }) {
  return (
    <TlEntry iso={item.createdAt} icon={ICONS[item.type] ?? "info"}>
      <ItemBody item={item} onPage={onPage} />
    </TlEntry>
  );
}
