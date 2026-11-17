// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 对话里的一条消息照原样显示：user/system 是平台拼的信封，assistant 是文字、思考和工具调用，工具结果挂在调用下面。
// 对话页平常按 pages/dots/thread.ts 整理成气泡、正文和折起来的事件；这里用在种子消息、存记忆那一轮、
// 事件展开后的原文（工具调用的参数和结果、认不出的消息）。样子在 styles/conversation.css（cv-msg、cv-call）。
import type { ReactNode } from "react";
import { parseEnvelope, parseToolResult } from "../lib/envelope.ts";
import { links } from "../lib/router.ts";
import { memoryToolSummary } from "../lib/memoryTool.ts";
import { textOf } from "../lib/piMessage.ts";
import type { Block, TranscriptEntry, ViewMessage } from "../lib/piMessage.ts";
import { EnvelopeCards, EnvelopeParts } from "./EnvelopeCards.tsx";
import { StatusDot, Tag } from "./Status.tsx";
import { Fold, Time, prettyJson } from "./ui.tsx";

/**
 * 正文里有信封（工具结果里包起来的外部内容）就显示成卡片，否则原样显示。查询工具的结果可能是好几段
 * 信封和平台文字交替出现，每段各自解析。带了工具结果里不该有的来源（user、platform）的整段按原文显示。
 */
function RichText({ text, nonce }: { text: string; nonce: string | null }) {
  const parts = parseToolResult(text, nonce);
  if (parts) return <EnvelopeParts parts={parts} />;
  return <div className="msg-text">{text}</div>;
}

export function ToolResultBody({ result, nonce }: { result: ViewMessage; nonce: string | null }) {
  const parts: ReactNode[] = [];
  result.blocks.forEach((b, i) => {
    if (b.type === "text") parts.push(<RichText key={i} text={b.text} nonce={nonce} />);
    else if (b.type === "image") parts.push(<div key={i} className="muted">［图片 {b.mimeType}］</div>);
    else parts.push(<pre key={i}>{prettyJson(b)}</pre>);
  });
  return parts.length ? <>{parts}</> : <span className="muted">（空）</span>;
}

/**
 * 记忆工具、档案工具的标题（m3-spec 9.2）：操作和记忆标题，链到记忆页的那一条。
 * 链接放在折叠区的标题里，点链接不展开（stopPropagation）。不是记忆工具时为 null。
 */
export function MemoryToolTitle({ block, result, dotId }: { block: Extract<Block, { type: "toolCall" }>; result: ViewMessage | undefined; dotId: string | null }) {
  const s = memoryToolSummary(block.name, block.args, result && !result.isError ? textOf(result) : null);
  if (!s) return null;
  const href = s.memoryId === "profile" ? links.profile(true) : s.memoryId && dotId ? links.memoryOf(dotId, s.memoryId) : null;
  const text = s.title ? `${s.op}：${s.title}` : s.op;
  return href ? (
    <a href={href} onClick={(e) => e.stopPropagation()}>
      {text}
    </a>
  ) : (
    <span>{text}</span>
  );
}

/** 工具调用的状态：等待结果、出错、完成（状态点 + 文字）。 */
export function ToolCallState({ result }: { result: ViewMessage | undefined }) {
  if (!result) return <StatusDot kind="wait" label="等待结果" />;
  if (result.isError) return <StatusDot kind="err" label="出错" />;
  return <StatusDot kind="idle" label="完成" />;
}

/** 工具调用的参数和结果（展开以后看到的）。 */
export function ToolCallDetail({ block, result, nonce }: { block: Extract<Block, { type: "toolCall" }>; result: ViewMessage | undefined; nonce: string | null }) {
  return (
    <div className="cv-call">
      <h4>参数</h4>
      <pre>{prettyJson(block.args)}</pre>
      {block.argsError && <div className="error-box">{block.argsError}</div>}
      {result && (
        <>
          <h4>结果</h4>
          <ToolResultBody result={result} nonce={nonce} />
        </>
      )}
    </div>
  );
}

function ToolCallView({
  block,
  result,
  nonce,
  dotId,
}: {
  block: Extract<Block, { type: "toolCall" }>;
  result: ViewMessage | undefined;
  nonce: string | null;
  dotId: string | null;
}) {
  return (
    <Fold
      className={result?.isError ? "error" : ""}
      summary={
        <>
          <code>{block.name}</code>
          <MemoryToolTitle block={block} result={result} dotId={dotId} />
          <ToolCallState result={result} />
        </>
      }
    >
      <ToolCallDetail block={block} result={result} nonce={nonce} />
    </Fold>
  );
}

/** 模型请求出错、被中止（对话里不折起来）。 */
export function AssistantError({ message: m }: { message: ViewMessage }) {
  if (m.stopReason !== "error" && m.stopReason !== "aborted") return null;
  return (
    <div className="error-box">
      {m.stopReason === "aborted" ? "这次请求被中止" : "模型请求出错"}
      {m.errorMessage ? `：${m.errorMessage}` : ""}
    </div>
  );
}

function AssistantBody({ entry, nonce, dotId }: { entry: TranscriptEntry; nonce: string | null; dotId: string | null }) {
  const m = entry.message;
  return (
    <div className="cv-msg-body">
      {m.blocks.map((b, i) => {
        switch (b.type) {
          case "text":
            return b.text ? <div key={i} className="msg-text">{b.text}</div> : null;
          case "thinking":
            return (
              <Fold key={i} summary={<span className="muted">思考{b.redacted ? "（已隐去）" : ""}</span>}>
                <div className="msg-text muted">{b.text}</div>
              </Fold>
            );
          case "toolCall":
            return <ToolCallView key={i} block={b} result={entry.results[b.id]} nonce={nonce} dotId={dotId} />;
          case "image":
            return <div key={i} className="muted">［图片 {b.mimeType}］</div>;
          default:
            return <pre key={i}>{prettyJson(b.raw)}</pre>;
        }
      })}
      <AssistantError message={m} />
    </div>
  );
}

export function roleLabel(m: ViewMessage): string {
  switch (m.role) {
    case "assistant":
      return m.model ? `Dot · ${m.model}` : "Dot";
    case "user":
      return "送进 Dot 的一批";
    case "system":
      return "平台通知（system）";
    case "toolResult":
      return `工具结果 ${m.toolName ?? ""}`;
    default:
      return m.role;
  }
}

/** 一条消息的内容（不带头上那一行）。 */
export function DotMessageBody({ entry, nonce, dotId = null }: { entry: TranscriptEntry; nonce: string | null; dotId?: string | null }) {
  const m = entry.message;
  if (m.role === "assistant") return <AssistantBody entry={entry} nonce={nonce} dotId={dotId} />;
  if (m.role === "toolResult")
    return (
      <div className="cv-msg-body">
        <Fold className={m.isError ? "error" : ""} summary={<code>{m.toolName ?? "?"}</code>}>
          <ToolResultBody result={m} nonce={nonce} />
        </Fold>
      </div>
    );
  const text = textOf(m);
  const parsed = parseEnvelope(text, nonce);
  return (
    <div className="cv-msg-body">
      {parsed ? <EnvelopeCards parsed={parsed} /> : <div className="cv-env src-user"><div className="cv-env-body">{text}</div></div>}
      {m.blocks.some((b) => b.type === "image") && <div className="muted">［含图片］</div>}
    </div>
  );
}

/** dotId：记忆工具的卡片链到这个 Dot 的记忆页（m3-spec 9.2）。 */
export function DotMessageView({ entry, nonce, dotId = null }: { entry: TranscriptEntry; nonce: string | null; dotId?: string | null }) {
  const m = entry.message;
  return (
    <article className={`cv-msg cv-msg-${m.role}${m.excluded ? " is-excluded" : ""}`}>
      <div className="cv-msg-meta">
        <span>{roleLabel(m)}</span>
        <span>#{m.ordinal}</span>
        <Time iso={m.createdAt} />
        {m.excluded && <Tag>不进入上下文</Tag>}
      </div>
      <DotMessageBody entry={entry} nonce={nonce} dotId={dotId} />
    </article>
  );
}
