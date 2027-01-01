// SPDX-License-Identifier: GPL-3.0-or-later
// 一个会话的对话（分页读到底，之后由事件流追加），以及还没送进去的投递和等你处理的请求。
// 消息按 thread.ts 整理成气泡、正文、折起来的状态更新和汇报卡片，画法在 Thread.tsx。
// 里程碑 3（m3-spec 9.2）：压缩产生的会话开头有一条分隔线（"压缩（自动）：N → M token，存了 K 条记忆，花费 $x"），
// 点开看摘要全文、存记忆那一轮、带过去的用户原话；种子消息默认折叠。
import { Fragment, useEffect, useMemo } from "react";
import type { Delivery, DotMessage, DotSession } from "@opendots/contracts";
import { useDotOutput } from "../../api/dotOutputStore.ts";
import { useServices } from "../../api/services.ts";
import { flattenPages, useDeliveries, useDotCompaction, useDotCompactions, useDotMessages, useDotMessagesFrom, useMemoryWrites, useRequests } from "../../api/queries.ts";
import { DotMessageView } from "../../components/DotMessageView.tsx";
import { EnvelopeItemCard } from "../../components/EnvelopeCards.tsx";
import { Icon } from "../../components/icons.tsx";
import { RequestCard } from "../../components/RequestCard.tsx";
import { ViaClient } from "../../components/ViaClient.tsx";
import { ErrorBox, Fold, Loading } from "../../components/ui.tsx";
import { parseEnvelope } from "../../lib/envelope.ts";
import type { EnvelopeItem } from "../../lib/envelope.ts";
import { links } from "../../lib/router.ts";
import { buildTranscript, textOf } from "../../lib/piMessage.ts";
import type { TranscriptEntry } from "../../lib/piMessage.ts";
import { deliveryStatus, label } from "../../i18n/zh.ts";
import { LazyFold } from "../memory/MemoryBits.tsx";
import { compactionDividerText, needsFlushMessages, savedMemoryCount, splitSeed, writesCoverCompaction } from "./compaction.ts";
import { buildThread } from "./thread.ts";
import { Prose, Thread } from "./Thread.tsx";
import { useWorkOrderIndex } from "./drawer/workOrderIndex.ts";

// Stable, newline-aligned blocks keep updates at the end of a long reply
// from re-laying out every previous paragraph. Each render uses this snapshot
// alone, including replacements and truncations after reconnect.
function StreamingText({ text }: { text: string }) {
  const blocks = [];
  for (let start = 0; start < text.length;) {
    const newline = text.indexOf("\n", start + 1024);
    const end = newline < 0 ? text.length : newline + 1;
    blocks.push(<span key={start}>{text.slice(start, end)}</span>);
    start = end;
  }
  return <div className="cv-stream-text">{blocks}</div>;
}

/** 只挂在当前会话：正式消息到达后用它替换临时回答，不重复显示。 */
function LiveReplies({ dotId, sessionId, messages }: { dotId: string; sessionId: string; messages: readonly DotMessage[] }) {
  const { dotOutput } = useServices();
  const frames = useDotOutput(dotOutput, dotId, sessionId);
  const idx = useWorkOrderIndex();
  const ordinals = new Set(messages.map((message) => message.ordinal));
  const persistedStreams = new Set(messages.map((row) => {
    const message = row.message as { opendots?: { streamId?: unknown } } | null;
    return message?.opendots?.streamId;
  }));
  return <>{frames.filter((frame) => !persistedStreams.has(frame.streamId) && (frame.status !== "complete" || frame.ordinal === null || !ordinals.has(frame.ordinal))).map((frame) => (
    <div className="cv-dot" key={frame.streamId} aria-busy={frame.status === "streaming"}>
      <div className="cv-dot-body">
        {frame.text ? (
          // Every in-progress frame is a complete snapshot. Parsing its whole
          // Markdown and rebuilding thousands of nodes blocks other input.
          // Keep short frames formatted. Beyond 8 Ki UTF-16 units, show all
          // text and line breaks until the normal final Markdown render.
          frame.status === "streaming" && frame.text.length > 8192
            ? <StreamingText text={frame.text} />
            : <Prose text={frame.text} idx={idx} />
        ) : <span className="muted">正在回复…</span>}
      </div>
    </div>
  ))}</>;
}

/** 还没送进 Dot 的投递：你发的话是淡一点的气泡，别的照信封卡片显示。 */
function PendingDeliveries({ dotId }: { dotId: string }) {
  const pending = useDeliveries(dotId, "pending");
  const held = useDeliveries(dotId, "held");
  const items: Delivery[] = [...(pending.data?.items ?? []), ...(held.data?.items ?? [])].sort((a, b) =>
    a.createdAt.localeCompare(b.createdAt),
  );
  if (!items.length) return null;
  return (
    <div className="cv-pending">
      <div className="cv-pending-head">
        <Icon name="clock" size="sm" />
        还没送进 Dot 的（{items.length}），会在下一个空档一起送进去
      </div>
      {items.map((d) =>
        d.source === "user" && (d.kind === "user_message" || d.kind === "user_reply") ? (
          <Fragment key={d.id}>
            <div className="cv-user is-pending" title={label(deliveryStatus, d.status)}>
              {d.text}
            </div>
            {d.attrs["via_client"] && <ViaClient name={d.attrs["via_client"]} />}
          </Fragment>
        ) : (
          <div key={d.id} className="cv-pending-item">
            <EnvelopeItemCard item={{ source: d.source, kind: d.kind, attrs: d.attrs, text: d.text }} />
            <div className="cv-pending-st">{label(deliveryStatus, d.status)}</div>
          </div>
        ),
      )}
    </div>
  );
}

/** 这个 Dot 名下等你处理的请求（审批、提问），钉在对话最后。 */
function PendingRequests({ dotId }: { dotId: string }) {
  const requests = useRequests("pending");
  const mine = (requests.data?.items ?? []).filter((r) => r.dotId === dotId).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return (
    <>
      {mine.map((r) => (
        <RequestCard key={r.id} request={r} inDotId={dotId} />
      ))}
    </>
  );
}

/** 种子消息里带过去的用户原话（source=user kind=earlier_user_message，m3-spec 7.6）。 */
export function earlierUserItems(seed: readonly TranscriptEntry[], nonce: string | null): EnvelopeItem[] {
  const out: EnvelopeItem[] = [];
  for (const e of seed) {
    const parsed = parseEnvelope(textOf(e.message), nonce);
    if (parsed) out.push(...parsed.items.filter((i) => i.kind === "earlier_user_message"));
  }
  return out;
}

/** 存记忆那一轮：旧会话里从 flushFromOrdinal 起、没排除的消息（排除的是摘要请求）。展开时才读，只读这一段；和分隔线数记忆共用缓存。 */
function FlushTurn({ dotId, sessionId, fromOrdinal, nonce }: { dotId: string; sessionId: string; fromOrdinal: number; nonce: string | null }) {
  const messages = useDotMessagesFrom(dotId, sessionId, fromOrdinal);
  const all = flattenPages(messages.data).filter((m) => m.ordinal >= fromOrdinal && !m.excluded);
  if (messages.isPending) return <Loading />;
  if (messages.error) return <ErrorBox error={messages.error} />;
  if (all.length === 0) return <div className="muted small">没有找到存记忆那一轮的消息</div>;
  return (
    <>
      {buildTranscript(all).map((e) => (
        <DotMessageView key={e.message.ordinal} entry={e} nonce={nonce} dotId={dotId} />
      ))}
    </>
  );
}

function SummaryText({ compactionId }: { compactionId: string }) {
  const c = useDotCompaction(compactionId);
  if (c.isPending) return <Loading />;
  if (c.error) return <ErrorBox error={c.error} />;
  return <div className="msg-text">{c.data.summary ?? "（没有摘要）"}</div>;
}

/**
 * 压缩产生的会话前面的分隔线（m3-spec 9.2）。存了几条记忆按这个 Dot 仓库的写入数（savedMemoryCount）；
 * 写入按页读，读到比这次压缩更早的一条为止（看旧会话时，那次压缩可能不在第一页）。
 * 外部大脑新开会话接替（m5-spec 2.12）时存记忆那一轮在旧的外部大脑会话里，MCP 编号没有消息序号：读到这种写入才去读
 * 旧会话从 flushFromOrdinal 起的消息来对（needsFlushMessages），API 大脑不多发请求。
 */
export function CompactionDivider({ dotId, session, seed, nonce }: { dotId: string; session: DotSession; seed: readonly TranscriptEntry[]; nonce: string | null }) {
  const compactions = useDotCompactions(dotId);
  const writes = useMemoryWrites({ scope: dotId });
  const c = compactions.data?.items.find((x) => x.id === session.compactionId) ?? null;
  const loaded = flattenPages(writes.data);
  const covered = !c || writesCoverCompaction(c, loaded, writes.hasNextPage);
  const { isFetchingNextPage, isError, fetchNextPage } = writes;
  useEffect(() => {
    if (!covered && !isFetchingNextPage && !isError) void fetchNextPage();
  }, [covered, isFetchingNextPage, isError, fetchNextPage]);
  const flush = useDotMessagesFrom(dotId, c?.sessionId ?? "", c?.flushFromOrdinal ?? 0, !!c && needsFlushMessages(c, loaded));
  if (!session.compactionId) return null;
  const earlier = earlierUserItems(seed, nonce);
  const saved = c ? savedMemoryCount(c, loaded, flattenPages(flush.data)) : 0;
  return (
    <div className="cv-divider">
      <div className="cv-divider-line">
        <span>{c ? compactionDividerText(c, saved) : "压缩产生的新会话"}</span>
        {session.parentSessionId && (
          <a className="link" href={links.dot(dotId, session.parentSessionId)}>
            压缩前的会话
          </a>
        )}
      </div>
      <div className="cv-divider-folds">
        <LazyFold summary={<span>摘要全文</span>}>{() => <SummaryText compactionId={session.compactionId!} />}</LazyFold>
        {c && c.flushFromOrdinal !== null && c.memoryFlush !== "skipped" && (
          <LazyFold summary={<span>存记忆那一轮</span>}>
            {() => <FlushTurn dotId={dotId} sessionId={c.sessionId} fromOrdinal={c.flushFromOrdinal!} nonce={nonce} />}
          </LazyFold>
        )}
        <Fold summary={<span>带过去的用户原话（{earlier.length}）</span>}>
          {earlier.length === 0 ? (
            <div className="muted small">没有带原话</div>
          ) : (
            earlier.map((item, i) => <EnvelopeItemCard key={i} item={item} />)
          )}
        </Fold>
      </div>
    </div>
  );
}

/**
 * 一个会话的对话。不自己滚动：放在 ConversationLayout 的滚动区里（DotView 挂贴底）。
 * showPending：看的是当前会话时，最后接上还没送进去的投递和等你处理的请求。
 */
export function DotConversation({
  dotId,
  sessionId,
  nonce,
  showPending,
  session = null,
}: {
  dotId: string;
  sessionId: string;
  nonce: string | null;
  showPending: boolean;
  /** 正在看的会话：压缩产生的显示分隔线，种子消息折叠（m3-spec 9.2）。 */
  session?: DotSession | null;
}) {
  const messages = useDotMessages(dotId, sessionId);
  const all = useMemo(() => flattenPages(messages.data), [messages.data]);
  const entries = useMemo(() => buildTranscript(all), [all]);
  const seedCount = session?.seedCount ?? 0;
  const { seed, rest } = useMemo(() => splitSeed(entries, seedCount), [entries, seedCount]);
  const blocks = useMemo(() => buildThread(rest, nonce), [rest, nonce]);
  return (
    <>
      {session?.compactionId && <CompactionDivider dotId={dotId} session={session} seed={seed} nonce={nonce} />}
      {messages.isPending ? (
        <Loading />
      ) : messages.error ? (
        <ErrorBox error={messages.error} />
      ) : entries.length === 0 ? (
        <div className="cv-empty">这个会话还没有消息</div>
      ) : (
        <>
          {seed.length > 0 && (
            <div className="cv-seed">
              <Fold summary={<span className="muted">种子消息（{seed.length} 条）：压缩时写进新会话的摘要和原话</span>}>
                {seed.map((e) => (
                  <DotMessageView key={e.message.ordinal} entry={e} nonce={nonce} dotId={dotId} />
                ))}
              </Fold>
            </div>
          )}
          <Thread blocks={blocks} dotId={dotId} nonce={nonce} />
        </>
      )}
      {messages.isFetchingNextPage && <Loading what="正在读取更多消息…" />}
      {showPending && <LiveReplies dotId={dotId} sessionId={sessionId} messages={all} />}
      {showPending && <PendingDeliveries dotId={dotId} />}
      {showPending && <PendingRequests dotId={dotId} />}
    </>
  );
}
