// SPDX-License-Identifier: GPL-3.0-or-later
// 一个 Dot 的中间和右边两栏：顶部按钮和横幅、对话、输入框，以及右边的任务单和 Agent。
import type { Dot } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useDot, useDotSessions } from "../../api/queries.ts";
import { Composer } from "../../components/Composer.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { DotBanners, DotHeader } from "./DotHeader.tsx";
import { DotConversation } from "./DotConversation.tsx";
import { ChiefSidePanel } from "./ChiefSidePanel.tsx";
import { DotSidePanel } from "./DotSidePanel.tsx";

function composerBlock(dot: Dot, viewingId: string | null): string | null {
  if (viewingId && viewingId !== dot.currentSessionId) return "旧会话只读，回到当前会话才能发消息";
  if (dot.rotating) return "正在换会话，稍等";
  // 正在压缩时照样能发（投递先排着，换完会话送进新会话，m3-spec 7.7），不挡输入框
  return null;
}

export function DotView({ dotId, sessionId }: { dotId: string; sessionId: string | null }) {
  const dot = useDot(dotId);
  const sessions = useDotSessions(dotId);
  const send = useCommand((text: string) => commands.dotSend(dotId, text), {
    invalidate: () => [qk.deliveries(dotId, "pending")],
  });

  if (dot.isPending) return <div className="column center"><Loading /></div>;
  if (dot.error) return <div className="column center" style={{ padding: 16 }}><ErrorBox error={dot.error} /></div>;
  const d = dot.data;
  const all = sessions.data?.items ?? [];
  const viewingId = sessionId ?? d.currentSessionId;
  const viewing = all.find((s) => s.id === viewingId) ?? null;
  const isCurrent = !!viewingId && viewingId === d.currentSessionId;

  return (
    <>
      <section className="column center">
        <DotHeader dot={d} sessions={all} viewingId={viewingId} />
        <DotBanners dot={d} current={all.find((s) => s.id === d.currentSessionId) ?? null} />
        {viewingId ? (
          <DotConversation dotId={dotId} sessionId={viewingId} nonce={viewing?.nonce ?? null} showPending={isCurrent} session={viewing} />
        ) : (
          <div className="stream"><div className="empty">还没有会话。发出第一条消息后，Dot 会开始工作。</div></div>
        )}
        <Composer
          placeholder={`给 ${d.name} 发消息`}
          disabledReason={composerBlock(d, viewingId)}
          onSend={(text) => send.mutateAsync(text)}
          pending={send.isPending}
          error={send.error}
        />
      </section>
      <aside className="column side right">
        {/* 总 Dot 和专业 Dot 用同一个对话组件，右栏不同（m2-spec 8.2）。 */}
        {d.role === "chief" ? <ChiefSidePanel dotId={dotId} /> : <DotSidePanel dotId={dotId} />}
      </aside>
    </>
  );
}
