// SPDX-License-Identifier: GPL-3.0-or-later
// 一个会话的对话（分页读到底，之后由事件流追加），以及还没送进去的投递。
// 里程碑 3（m3-spec 9.2）：压缩产生的会话开头有一条分隔线（"压缩（自动）：N → M token，存了 K 条记忆，花费 $x"），
// 点开看摘要全文、存记忆那一轮、带过去的用户原话；种子消息默认折叠。
import { useEffect, useMemo } from "react";
import type { Delivery, DotSession } from "@opendots/contracts";
import { flattenPages, useDeliveries, useDotCompaction, useDotCompactions, useDotMessages, useMemoryWrites } from "../../api/queries.ts";
import { DotMessageView } from "../../components/DotMessageView.tsx";
import { EnvelopeItemCard } from "../../components/EnvelopeCards.tsx";
import { Empty, ErrorBox, Fold, Loading } from "../../components/ui.tsx";
import { parseEnvelope } from "../../lib/envelope.ts";
import type { EnvelopeItem } from "../../lib/envelope.ts";
import { links } from "../../lib/router.ts";
import { buildTranscript, textOf } from "../../lib/piMessage.ts";
import type { TranscriptEntry } from "../../lib/piMessage.ts";
import { LazyFold } from "../memory/MemoryBits.tsx";
import { compactionDividerText, savedMemoryCount, splitSeed, writesCoverCompaction } from "./compaction.ts";
import { useStickToBottom } from "../../lib/useStickToBottom.ts";
import { deliveryStatus, label } from "../../i18n/zh.ts";

function PendingDeliveries({ dotId }: { dotId: string }) {
  const pending = useDeliveries(dotId, "pending");
  const held = useDeliveries(dotId, "held");
  const items: Delivery[] = [...(pending.data?.items ?? []), ...(held.data?.items ?? [])].sort((a, b) =>
    a.createdAt.localeCompare(b.createdAt),
  );
  if (!items.length) return null;
  return (
    <div className="msg">
      <div className="msg-meta">还没送进 Dot 的（{items.length}），会在下一个空档一起送进去</div>
      <div className="msg-body" style={{ display: "grid", gap: 6 }}>
        {items.map((d) => (
          <div key={d.id} style={{ opacity: 0.8 }}>
            <EnvelopeItemCard item={{ source: d.source, kind: d.kind, attrs: d.attrs, text: d.text }} />
            <div className="muted small">{label(deliveryStatus, d.status)}</div>
          </div>
        ))}
      </div>
    </div>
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

/** 存记忆那一轮：旧会话里从 flushFromOrdinal 起、没排除的消息（排除的是摘要请求）。展开时才读旧会话。 */
function FlushTurn({ dotId, sessionId, fromOrdinal, nonce }: { dotId: string; sessionId: string; fromOrdinal: number; nonce: string | null }) {
  const messages = useDotMessages(dotId, sessionId);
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
 * 压缩产生的会话前面的分隔线（m3-spec 9.2）。存了几条记忆按这个 Dot 仓库的写入数（存记忆那一轮的工具命令编号带着旧会话和消息序号）；
 * 写入按页读，读到比这次压缩更早的一条为止（看旧会话时，那次压缩可能不在第一页）。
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
  if (!session.compactionId) return null;
  const earlier = earlierUserItems(seed, nonce);
  const saved = c ? savedMemoryCount(c, loaded) : 0;
  return (
    <div className="msg system">
      <div className="msg-meta">
        <span>{c ? compactionDividerText(c, saved) : "压缩产生的新会话"}</span>
        {session.parentSessionId && <a href={links.dot(dotId, session.parentSessionId)}>压缩前的会话</a>}
      </div>
      <div className="msg-body">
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
  const { seed, rest } = splitSeed(entries, session?.seedCount ?? 0);
  const ref = useStickToBottom<HTMLDivElement>();
  return (
    <div className="stream" ref={ref}>
      {session?.compactionId && <CompactionDivider dotId={dotId} session={session} seed={seed} nonce={nonce} />}
      {messages.isPending ? (
        <Loading />
      ) : messages.error ? (
        <ErrorBox error={messages.error} />
      ) : entries.length === 0 ? (
        <Empty>这个会话还没有消息</Empty>
      ) : (
        <>
          {seed.length > 0 && (
            <Fold summary={<span className="muted">种子消息（{seed.length} 条）：压缩时写进新会话的摘要和原话</span>}>
              {seed.map((e) => (
                <DotMessageView key={e.message.ordinal} entry={e} nonce={nonce} dotId={dotId} />
              ))}
            </Fold>
          )}
          {rest.map((e) => (
            <DotMessageView key={e.message.ordinal} entry={e} nonce={nonce} dotId={dotId} />
          ))}
        </>
      )}
      {messages.isFetchingNextPage && <Loading what="正在读取更多消息…" />}
      {showPending && <PendingDeliveries dotId={dotId} />}
    </div>
  );
}
