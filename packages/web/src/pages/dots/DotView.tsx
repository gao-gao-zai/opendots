// SPDX-License-Identifier: GPL-3.0-or-later
// 一个 Dot 的对话页（设计稿 dot.html、chief.html）：顶栏是名字、状态、"详情"和"…"；中间 760 宽的对话，
// 底部输入框；右边的抽屉放 Dot 的详情（用量、会话、任务单、Agent……），对话里点任务单、Agent 的链接也在抽屉里打开，
// 抽屉里还能一层层点进去，再返回。总 Dot 和专业 Dot 用同一个对话，抽屉里的内容不同（m2-spec 8.2）。
import { useState } from "react";
import type { ActivityBucket, Dot, DotSession } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useDotCosts } from "../../api/costs.ts";
import { useDot, useDotCompactions, useDotSessions, useMemories, useNotifications, useSettings } from "../../api/queries.ts";
import { Button, ButtonLink } from "../../components/Button.tsx";
import { GoalComposer } from "./GoalComposer.tsx";
import { LegacyGoalComposer } from "./LegacyGoalComposer.tsx";
import { DialogueHistory } from "./DialogueHistory.tsx";
import { RestrictedDialogue } from "./RestrictedDialogue.tsx";
import type { ConversationPlanChoice, ReplyReference } from "./dialogue.ts";
import { DotStateBadge } from "../../components/DotState.tsx";
import { Drawer, DrawerPanel, DrawerSection, useDrawerStack } from "../../components/Drawer.tsx";
import { ConversationLayout, TopbarTitle } from "../../components/Layout.tsx";
import { Menu } from "../../components/Menu.tsx";
import type { MenuEntry } from "../../components/Menu.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { dotRole } from "../../i18n/zh.ts";
import { links, navigate, type ActivityReplyTarget } from "../../lib/router.ts";
import { ActivityView, ActivityCount } from "../activity/ActivityView.tsx";
import { ActivityReply } from "../activity/ActivityReply.tsx";
import { WatchNotice } from "../activity/WatchNotice.tsx";
import { useStickToBottom } from "../../lib/useStickToBottom.ts";
import { BrainCard } from "./BrainCard.tsx";
import { ChiefSidePanel } from "./ChiefSidePanel.tsx";
import { NEW_SESSION_TITLE, activeCompaction, compactTitle } from "./compaction.ts";
import { brainOfDot } from "./dotForm.ts";
import { DotQuota } from "./DotQuota.tsx";
import { DotConversation } from "./DotConversation.tsx";
import { BrainTag, DotBanners, DotHeader, useDotControls } from "./DotHeader.tsx";
import { CompactionRecords, DotSchedules } from "./DotExtras.tsx";
import { DotSidePanel } from "./DotSidePanel.tsx";
import { SpendCard } from "./SpendCard.tsx";
import { pauseBanner } from "./pauseBanner.ts";
import { isCostPause, overCapForPause } from "./spend.ts";
import { AgentPanel } from "../agents/AgentPanel.tsx";
import { GoalButton } from "../work-orders/GoalButton.tsx";
import { WorkOrderPanel } from "../work-orders/WorkOrderPanel.tsx";
import { entityClickHandler } from "./drawer/entityLinks.ts";
import { friendlyTime } from "./time.ts";

/** 抽屉里的一层：Dot 详情、一张任务单、一个 Agent。 */
type Panel = { kind: "activity"; bucket?: ActivityBucket } | { kind: "dot" } | { kind: "wo"; id: string } | { kind: "agent"; id: string };

function composerBlock(dot: Dot, viewingId: string | null): string | null {
  if (viewingId && viewingId !== dot.currentSessionId) return "旧会话只读，回到当前会话才能发消息";
  if (dot.rotating) return "正在换会话，稍等";
  // 正在压缩时照样能发（投递先排着，换完会话送进新会话，m3-spec 7.7），不挡输入框
  return null;
}

/** 最近改过的三条记忆，链到记忆页。 */
function RecentMemories({ dotId }: { dotId: string }) {
  const memories = useMemories(dotId);
  const items = [...(memories.data?.items ?? [])].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return (
    <DrawerSection title="最近的记忆" count={memories.data ? items.length : null} more={<a className="link" href={links.memoryOf(dotId)}>管理</a>}>
      {items.length ? (
        <ul className="cv-activity">
          {items.slice(0, 3).map((m) => (
            <li key={m.id}>
              <a className="what" href={links.memoryOf(dotId, m.id)} title={m.description}>
                {m.title}
              </a>
              <span className="time">{friendlyTime(m.updatedAt)}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="cv-hint">{memories.data ? "还没有记忆" : "…"}</p>
      )}
    </DrawerSection>
  );
}

function DotPanel({ dot, sessions, viewingId }: { dot: Dot; sessions: DotSession[]; viewingId: string | null }) {
  return (
    <DrawerPanel kicker={dot.role === "chief" ? dotRole.chief : "Dot"} title={dot.name}>
      <DotHeader dot={dot} sessions={sessions} viewingId={viewingId} />
      {/* 里程碑 5（m5-spec 11.2）：外部大脑的卡片、花费卡 */}
      <BrainCard dot={dot} />
      <SpendCard dot={dot} />
      {/* 总 Dot 和专业 Dot 用同一个对话组件，详情不同（m2-spec 8.2）。 */}
      {dot.role === "chief" ? <ChiefSidePanel dotId={dot.id} /> : <DotSidePanel dotId={dot.id} />}
      <DotSchedules dot={dot} />
      <CompactionRecords dotId={dot.id} external={brainOfDot(dot).kind !== "api"} />
      <RecentMemories dotId={dot.id} />
    </DrawerPanel>
  );
}

function DotScreen({ dot: d, sessions, sessionId, activityReply }: { dot: Dot; sessions: DotSession[]; sessionId: string | null; activityReply?: ActivityReplyTarget }) {
  const [legacy, setLegacy] = useState(!!sessionId && sessionId !== d.currentSessionId);
  const [attached, setAttached] = useState(false);
  const pendingReply = !attached && activityReply;
  const [reference, setReference] = useState<ReplyReference | null>(null);
  const [suggestedPlan, setSuggestedPlan] = useState<ConversationPlanChoice | null>(null);
  const send = useCommand((text: string) => commands.dotSend(d.id, text), {
    invalidate: () => [qk.deliveries(d.id, "pending")],
  });
  const c = useDotControls(d);
  const over = useCommand((kind: "daily" | "monthly") => commands.dotResumeOverCap(d.id, kind), {
    invalidate: () => [qk.dot(d.id), qk.dots(), qk.dotCosts(d.id)],
  });
  const overCap = d.status === "paused" ? overCapForPause(d.pauseReason, d.pausedPeriod) : null;
  const compactions = useDotCompactions(d.id);
  const drawer = useDrawerStack<Panel>();
  const scrollRef = useStickToBottom<HTMLDivElement>();
  const viewingId = sessionId ?? d.currentSessionId;
  const viewing = sessions.find((s) => s.id === viewingId) ?? null;
  const isCurrent = !!viewingId && viewingId === d.currentSessionId;
  const compacting = d.compacting || activeCompaction(compactions.data?.items ?? []) !== null;
  const locked = c.busy || d.rotating || compacting;
  const lockedWhy = d.rotating ? "正在换会话" : compacting ? "正在压缩" : undefined;
  // 暂停横幅按原因写下一步（审查 DOT-5）：花费上限要花了多少、上限多少（服务端算好的），自带工具要那条通知写的工具种类
  const paused = d.status === "paused";
  const costs = useDotCosts(d.id, { enabled: paused && isCostPause(d.pauseReason) });
  const settings = useSettings();
  const unread = useNotifications("unread");
  const builtinNotice =
    paused && d.pauseReason === "builtin_tool"
      ? ([...(unread.data?.items ?? [])].filter((n) => n.kind === "dot_builtin_tool" && n.dotId === d.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]?.body ?? null)
      : null;
  const brain = brainOfDot(d);
  const pause = paused
    ? pauseBanner({
        reason: d.pauseReason,
        pausedPeriod: d.pausedPeriod,
        pausedUntil: d.pausedUntil,
        brainKind: brain.kind,
        caps: costs.data?.caps ?? null,
        autoResume: settings.data?.budget.autoResume ?? null,
        compacting,
        builtinNotice,
      })
    : null;
  const chief = d.role === "chief";

  const menu: MenuEntry[] = [
    { label: legacy ? "返回普通对话" : "高级普通会话（可用工具）", icon: "message", viewOnly: true, onSelect: () => { setLegacy(value => !value); setReference(null); } },
    (d.status === "idle" || d.status === "running") && { label: "暂停", icon: "pause", disabled: c.busy, onSelect: c.pause },
    d.status === "paused" && { label: "恢复", icon: "arrowRight", disabled: c.busy, onSelect: c.resume },
    d.status === "error" && { label: "重试", icon: "activity", disabled: c.busy, onSelect: c.retry },
    !!d.currentSessionId &&
      d.status !== "context_full" && { label: "现在压缩", icon: "file", disabled: locked, title: lockedWhy ?? compactTitle(brainOfDot(d).kind), onSelect: c.askCompact },
    { label: "新开会话", icon: "plus", disabled: locked, title: lockedWhy ?? NEW_SESSION_TITLE, onSelect: c.askNewSession },
    "separator",
    { label: "记忆", icon: "book", href: links.memoryOf(d.id) },
    chief && { label: "层级图", icon: "hierarchy", href: links.hierarchy() },
    { label: "Dot 设置", icon: "sliders", href: links.settings("dots", d.id) },
  ];

  // 和侧栏的头像点一个颜色：按 Dot 名下的事算（运行中 / 等你 / 空闲，components/DotState.tsx）
  const status = <DotStateBadge dot={d} />;

  // 抽屉里点"去处理"滚到对话里的请求卡之后：窄屏（< 1200px）抽屉浮在对话上面会挡住卡片，收起来
  const closeIfFloating = () => {
    if (window.matchMedia("(max-width: 1199px)").matches) drawer.close();
  };

  const panel = (p: Panel) =>
    p.kind === "activity" ? (
      <DrawerPanel kicker="活动" title={d.name} footer={<a className="link" href={links.activity(d.id)}>在活动页打开</a>}>
        <div className="activity-drawer"><ActivityView key={p.bucket ?? "attention"} dotId={d.id} initialBucket={p.bucket} onContinue={item => {
          if (!item.orderId || !item.revision || !item.dotId) return;
          if (item.dotId !== d.id) {
            drawer.close();
            navigate(links.activityReply({ dotId: item.dotId, kind: item.kind, id: item.id, orderId: item.orderId, revision: item.revision }));
            return;
          }
          setLegacy(false);
          if (sessionId && sessionId !== d.currentSessionId) {
            navigate(links.activityReply({ dotId: d.id, kind: item.kind, id: item.id, orderId: item.orderId, revision: item.revision }));
          } else setReference({ reference: { kind: "work_order", id: item.orderId, revision: item.revision }, title: item.title, updatedAt: item.updatedAt });
          drawer.close();
        }} /></div>
      </DrawerPanel>
    ) : p.kind === "dot" ? (
      <DotPanel dot={d} sessions={sessions} viewingId={viewingId} />
    ) : p.kind === "wo" ? (
      <WorkOrderPanel key={p.id} workOrderId={p.id} onOpenAgent={(id) => drawer.push({ kind: "agent", id })} />
    ) : (
      <AgentPanel key={p.id} agentId={p.id} onOpenWorkOrder={(id) => drawer.push({ kind: "wo", id })} onReveal={closeIfFloating} />
    );

  const banner = (
    <>
      <WatchNotice dotId={d.id} onOpen={() => drawer.open({ kind: "activity", bucket: "watching" })} />
      {!legacy && pendingReply && <ActivityReply dot={d} target={pendingReply} onReady={value => {
        if (value) { setReference(value); setAttached(true); }
      }} />}
      {legacy && <div className="notice cv-bar">高级普通会话保留原有工具能力，消息可能交给可执行工具。普通对话正文不会自动转入。<Button viewOnly size="sm" onClick={() => setLegacy(false)}>返回普通对话</Button></div>}
      {pause && (
        <div className="notice cv-bar">
          <span className="grow">{pause.text}</span>
          {/* 因花费上限暂停的（m5-spec 6.6）：放行这个周期；恢复也行，但下一次请求前查到还在上限就再暂停 */}
          {overCap && (
            <Button size="sm" variant="primary" disabled={c.busy || over.isPending} onClick={() => over.mutate(overCap)}>
              {overCap === "daily" ? "今天放行" : "本月放行"}
            </Button>
          )}
          {pause.link === "dotCap" && (
            <ButtonLink size="sm" href={links.settings("dots", d.id)}>
              改上限
            </ButtonLink>
          )}
          {pause.link === "totalCap" && (
            <ButtonLink size="sm" href={links.settings("budget")}>
              改上限
            </ButtonLink>
          )}
          {pause.link === "runtime" && brain.kind !== "api" && (
            <ButtonLink size="sm" href={links.settings("runtimes", brain.runtimeId)}>
              去外部智能体核对
            </ButtonLink>
          )}
          <Button size="sm" variant={pause.resumePrimary && !overCap ? "primary" : undefined} disabled={c.busy} onClick={c.resume}>
            恢复
          </Button>
        </div>
      )}
      <ErrorBox error={over.error} />
      {d.status === "error" && (
        <div className="notice danger cv-bar">
          <span className="grow">出错{d.errorMessage ? `：${d.errorMessage}` : ""}</span>
          <Button size="sm" variant="primary" disabled={c.busy} onClick={c.retry}>
            重试
          </Button>
        </div>
      )}
      {viewingId && !isCurrent && (
        <div className="notice info cv-bar">
          <span className="grow">
            你在看旧会话{viewing ? `（${friendlyTime(viewing.startedAt)} – ${viewing.endedAt ? friendlyTime(viewing.endedAt) : "—"}）` : ""}，只读。
          </span>
          <ButtonLink size="sm" href={links.dot(d.id)}>
            回到当前会话
          </ButtonLink>
        </div>
      )}
      <DotBanners dot={d} current={sessions.find((s) => s.id === d.currentSessionId) ?? null} />
      {c.error ? <ErrorBox error={c.error} /> : null}
    </>
  );

  return (
    <ConversationLayout
      title={
        <TopbarTitle
          status={
            <>
              {status}
              <BrainTag dot={d} />
            </>
          }
        >
          {d.name}
        </TopbarTitle>
      }
      actions={
        <>
          <DotQuota key={d.id} dotId={d.id} />
          <Button viewOnly size="sm" icon="activity" title="活动：需要你、进行中、持续关注、已完成"
            aria-expanded={drawer.isOpen && drawer.top?.kind === "activity"} onClick={() => drawer.toggle({ kind: "activity" })}>
            <ActivityCount dotId={d.id} compact />
          </Button>
          {!legacy && (d.status === "running" || d.status === "idle") && <Button size="sm" icon="pause" aria-label="紧急暂停 Dot" title="阻止本 Dot 新工作。仍需核对在途 Agent 及其他 Dot，不代表全部已经停妥。" disabled={c.busy} onClick={c.pause}><span className="dialogue-stop-label">暂停 Dot</span></Button>}
          {legacy && (!viewingId || isCurrent) && <GoalButton key={JSON.stringify([d.id, viewingId, d.contextGeneration])} owner={chief ? "" : d.id} origin={{ dotId: d.id, sessionId: viewingId }} />}
          <Button
            viewOnly
            icon="panelRight"
            aria-expanded={drawer.isOpen && drawer.top?.kind === "dot"}
            onClick={() => drawer.toggle({ kind: "dot" })}
            title="用量、会话、任务单、Agent"
          >
            详情
          </Button>
          <Menu items={menu} label="更多" />
          {c.dialogs}
        </>
      }
      banner={banner}
      scrollRef={scrollRef}
      composer={
        legacy ? <LegacyGoalComposer key={JSON.stringify([d.id, viewingId, isCurrent, d.contextGeneration])} dot={d}
          disabledReason={composerBlock(d, viewingId)}
          send={(text) => send.mutateAsync(text)}
          pending={send.isPending}
          error={send.error}
        /> : <GoalComposer key={JSON.stringify([d.id, viewingId, isCurrent, d.contextGeneration])} dot={d} disabledReason={pendingReply ? "核实活动引用后才能发送，可取消接续。" : composerBlock(d, viewingId)} reference={reference} onReferenceChange={setReference} suggestedPlan={suggestedPlan} onSuggestionHandled={() => setSuggestedPlan(null)} />
      }
      drawer={
        <Drawer open={drawer.isOpen} onClose={drawer.close} onBack={drawer.canBack ? drawer.back : undefined} label="详情">
          <div
            className="cv-contents"
            onClick={entityClickHandler({ workOrder: (id) => drawer.push({ kind: "wo", id }), agent: (id) => drawer.push({ kind: "agent", id }) })}
          >
            {drawer.top && panel(drawer.top)}
          </div>
        </Drawer>
      }
    >
      <div
        className="cv-contents"
        onClick={entityClickHandler({ workOrder: (id) => drawer.open({ kind: "wo", id }), agent: (id) => drawer.open({ kind: "agent", id }) })}
      >
        {legacy && viewingId ? (
          <DotConversation dotId={d.id} sessionId={viewingId} nonce={viewing?.nonce ?? null} showPending={isCurrent} session={viewing} />
        ) : (
          viewingId ? <DialogueHistory key={JSON.stringify([d.id,viewingId,d.contextGeneration])} dotId={d.id} sessionId={viewingId} nonce={viewing?.nonce ?? null} onReference={setReference} /> : null
        )}
        {!legacy && (!viewingId || isCurrent) && <RestrictedDialogue dot={d} onReference={setReference} disabledReason={pendingReply ? "请先核实活动引用。" : composerBlock(d, viewingId)} onProposal={setSuggestedPlan} />}
      </div>
    </ConversationLayout>
  );
}

export function DotView({ dotId, sessionId, activityReply }: { dotId: string; sessionId: string | null; activityReply?: ActivityReplyTarget }) {
  const dot = useDot(dotId);
  const sessions = useDotSessions(dotId);
  if (dot.isPending || dot.error) {
    return (
      <ConversationLayout title={<TopbarTitle>{dot.error ? "Dot" : "…"}</TopbarTitle>}>
        {dot.error ? <ErrorBox error={dot.error} /> : <Loading />}
      </ConversationLayout>
    );
  }
  if (dot.data.archivedAt) {
    const history = [...(sessions.data?.items ?? [])].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    const current = sessionId ? history.find((s) => s.id === sessionId) : history[0];
    return (
      <ConversationLayout
        title={<TopbarTitle>{dot.data.name} · 已归档（只读）</TopbarTitle>}
        actions={
          <>
            <a className="link" href={links.memoryOf(dotId)}>记忆</a>
            <select aria-label="历史会话" value={current?.id ?? ""} onChange={(e) => navigate(links.dot(dotId, e.target.value))}>
              {history.map((s) => <option key={s.id} value={s.id}>{friendlyTime(s.startedAt)} 开始</option>)}
            </select>
          </>
        }
      >
        {sessions.isPending ? <Loading /> : sessions.error ? <ErrorBox error={sessions.error} /> : current ? (
          <DotConversation key={current.id} dotId={dotId} sessionId={current.id} nonce={current.nonce} showPending={false} session={current} />
        ) : <div className="cv-empty">没有找到历史会话。</div>}
      </ConversationLayout>
    );
  }
  return <DotScreen key={JSON.stringify([dot.data.id, sessionId, dot.data.currentSessionId, dot.data.contextGeneration, activityReply])} dot={dot.data} sessions={sessions.data?.items ?? []} sessionId={sessionId} activityReply={activityReply} />;
}
