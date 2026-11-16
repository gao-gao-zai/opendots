// SPDX-License-Identifier: GPL-3.0-or-later
// 时间线上的一条（m1-spec 4.3）：文字、推理、命令、文件改动、审批、提问、压缩、错误、说明。
// 进行中的命令和回复，从事件流的 output 帧里实时显示（D-145）。
import type { Item } from "@opendots/contracts";
import { useLiveOutput } from "../../api/outputStore.ts";
import { useServices } from "../../api/services.ts";
import { Fold, StatusBadge, Time } from "../../components/ui.tsx";
import { links } from "../../lib/router.ts";
import { toolCallName } from "../../lib/timeline.ts";
import { useStickToBottom } from "../../lib/useStickToBottom.ts";
import { itemStatus, itemType, label } from "../../i18n/zh.ts";

function LiveTerminal({ text }: { text: string }) {
  const ref = useStickToBottom<HTMLDivElement>();
  return (
    <div className="terminal" ref={ref}>
      {text}
    </div>
  );
}

function CommandItem({ item }: { item: Item }) {
  const { output, api } = useServices();
  const live = useLiveOutput(output, item.id);
  const running = item.status === "in_progress";
  const text = running ? live || item.outputTail || "" : item.outputTail || "";
  return (
    <>
      <div className="cmdline">{item.command ?? "（命令）"}</div>
      <div className="actions-row small muted">
        <StatusBadge status={item.status} text={label(itemStatus, item.status)} />
        {item.exitCode !== null && <span>退出码 {item.exitCode}</span>}
        {item.cwd && <code title="工作目录">{item.cwd}</code>}
        {!running && (item.outputFile || item.outputTail) && (
          <a href={api.url(`/agents/${encodeURIComponent(item.agentId)}/items/${encodeURIComponent(item.id)}/output`)} target="_blank" rel="noreferrer">
            完整输出
          </a>
        )}
      </div>
      {text && (running ? <LiveTerminal text={text} /> : <Fold summary={`输出（最后 ${text.split("\n").length} 行）`}><pre>{text}</pre></Fold>)}
    </>
  );
}

function StreamingText({ item, folded }: { item: Item; folded: boolean }) {
  const { output } = useServices();
  const live = useLiveOutput(output, item.id);
  const text = item.status === "in_progress" && live ? live : (item.text ?? live);
  if (folded) {
    return (
      <Fold summary={<span className="muted">推理{item.status === "in_progress" ? "（进行中）" : ""}</span>}>
        <div className="msg-text muted">{text || "（没有内容）"}</div>
      </Fold>
    );
  }
  return <div className="msg-text">{text || <span className="muted">…</span>}</div>;
}

function FileChangeItem({ item }: { item: Item }) {
  const files = item.files ?? [];
  return (
    <>
      <div className="actions-row small">
        <StatusBadge status={item.status} text={label(itemStatus, item.status)} />
        <span className="muted">{files.length} 个文件</span>
      </div>
      <ul className="files">
        {files.map((f) => (
          <li key={f.path}>
            <span className={f.kind === "add" ? "add" : f.kind === "delete" ? "del" : ""}>
              {f.kind === "add" ? "A" : f.kind === "delete" ? "D" : "M"}
            </span>{" "}
            {f.path}{" "}
            {f.added !== null && <span className="add">+{f.added}</span>} {f.removed !== null && <span className="del">−{f.removed}</span>}
          </li>
        ))}
      </ul>
    </>
  );
}

function ItemBody({ item }: { item: Item }) {
  switch (item.type) {
    case "command":
      return <CommandItem item={item} />;
    case "assistant_message":
      return <StreamingText item={item} folded={false} />;
    case "reasoning":
      return <StreamingText item={item} folded />;
    case "file_change":
      return <FileChangeItem item={item} />;
    case "user_message":
      return (
        <div className="env src-user">
          <div className="env-body">{item.text}</div>
        </div>
      );
    case "approval_request":
    case "question":
      return (
        <>
          <div className="msg-text">{item.text}</div>
          <div className="actions-row small">
            <StatusBadge status={item.status} text={label(itemStatus, item.status)} />
            {item.requestId && <a href={links.inbox()}>到收件箱处理</a>}
          </div>
        </>
      );
    // MCP 工具、动态工具、联网搜索（m2-spec 2.2）：正文是驱动写的一句说明（调用了什么、搜了什么、出错原因），直接显示；
    // OpenDots 自己的报告工具 server 是 opendots。
    case "tool_call": {
      const tool = toolCallName(item.tool);
      return (
        <>
          {(item.text || !tool) && <div className="msg-text">{item.text || "（工具调用）"}</div>}
          <div className="actions-row small">
            <StatusBadge status={item.status} text={label(itemStatus, item.status)} />
            {tool && <code>{tool.name}</code>}
            {tool?.platform && <span className="muted">OpenDots 自己的工具，不算进工具调用次数</span>}
          </div>
        </>
      );
    }
    case "error":
      return <div className="error-box">{item.text}</div>;
    case "compaction":
    case "notice":
      return <div className="msg-text muted">{item.text || label(itemType, item.type)}</div>;
  }
}

export function ItemView({ item }: { item: Item }) {
  return (
    <div className={`item ${item.type === "error" || item.status === "failed" ? "error" : ""}`}>
      <div className="item-type">
        {label(itemType, item.type)}
        <br />
        <Time iso={item.createdAt} />
      </div>
      <div className="item-main">
        <ItemBody item={item} />
      </div>
    </div>
  );
}
