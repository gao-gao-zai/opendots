// SPDX-License-Identifier: GPL-3.0-or-later
// 一个会话的对话（分页读到底，之后由事件流追加），以及还没送进去的投递。
import { useMemo } from "react";
import type { Delivery } from "@opendots/contracts";
import { flattenPages, useDeliveries, useDotMessages } from "../../api/queries.ts";
import { DotMessageView } from "../../components/DotMessageView.tsx";
import { EnvelopeItemCard } from "../../components/EnvelopeCards.tsx";
import { Empty, ErrorBox, Loading } from "../../components/ui.tsx";
import { buildTranscript } from "../../lib/piMessage.ts";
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

export function DotConversation({
  dotId,
  sessionId,
  nonce,
  showPending,
}: {
  dotId: string;
  sessionId: string;
  nonce: string | null;
  showPending: boolean;
}) {
  const messages = useDotMessages(dotId, sessionId);
  const all = useMemo(() => flattenPages(messages.data), [messages.data]);
  const entries = useMemo(() => buildTranscript(all), [all]);
  const ref = useStickToBottom<HTMLDivElement>();
  return (
    <div className="stream" ref={ref}>
      {messages.isPending ? (
        <Loading />
      ) : messages.error ? (
        <ErrorBox error={messages.error} />
      ) : entries.length === 0 ? (
        <Empty>这个会话还没有消息</Empty>
      ) : (
        entries.map((e) => <DotMessageView key={e.message.ordinal} entry={e} nonce={nonce} />)
      )}
      {messages.isFetchingNextPage && <Loading what="正在读取更多消息…" />}
      {showPending && <PendingDeliveries dotId={dotId} />}
    </div>
  );
}
