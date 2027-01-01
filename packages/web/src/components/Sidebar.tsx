// SPDX-License-Identifier: GPL-3.0-or-later
// 侧栏（base.css 的 .sidebar）：整个应用只有这一条。上面是品牌和收起键、新建 Dot；
// “Dot”下面列出所有 Dot（总 Dot 在最前，状态点 + 等你处理的数量），标题右边是“层级图”；
// 状态点按 Dot 名下的事算（components/DotState.tsx）：有 Agent 在跑是绿，有审批、提问等你是琥珀。
// 分隔线下面是任务单、Agent（几个运行中）、收件箱（数量）、信息搜集、记忆、设置；底部是和本机服务的连接状态。
// 宽 260px，可以收成 64px 的图标栏，收起与否记在 localStorage 的 opendots-sidebar。
// 数据都来自已有的查询（和各页面共用缓存，靠事件流保持新鲜），不另外请求。
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import type { DotListItem, Notification, Request } from "@opendots/contracts";
import { useAgents, useDots, useNotifications, useRequests } from "../api/queries.ts";
import { useServices } from "../api/services.ts";
import { ActivityCount } from "../pages/activity/ActivityView.tsx";
import { useActivity } from "../api/activity.ts";
import { t } from "../i18n/zh.ts";
import { links } from "../lib/router.ts";
import type { Route } from "../lib/router.ts";
import { isOldToolset, statusDotKind } from "../lib/status.ts";
import type { DotKind } from "../lib/status.ts";
import { useStore } from "../lib/store.ts";
import { sortDots } from "../pages/dots/DotsPage.tsx";
import { IconButton } from "./Button.tsx";
import { useDotState } from "./DotState.tsx";
import type { DotState } from "./DotState.tsx";
import { BrandMark, Icon } from "./icons.tsx";
import type { IconName } from "./icons.tsx";
import { Avatar, Count } from "./Status.tsx";

export const SIDEBAR_KEY = "opendots-sidebar";

function readCollapsed(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_KEY) === "collapsed";
  } catch {
    return false;
  }
}

/** 侧栏是否收起：[收起了吗, 设置]。设置时记下来，下次打开还是这样。 */
export function useSidebarCollapsed(): [boolean, (collapsed: boolean) => void] {
  const [collapsed, setCollapsed] = useState(readCollapsed);
  // Leave the desktop preference alone when a narrow viewport needs room for the page.
  const [compact, setCompact] = useState<boolean | null>(null);
  useEffect(() => {
    const narrow = window.matchMedia?.("(max-width: 640px)");
    if (!narrow) return;
    const resize = () => setCompact(narrow.matches ? true : null);
    resize();
    narrow.addEventListener("change", resize);
    return () => narrow.removeEventListener("change", resize);
  }, []);
  const set = (next: boolean) => {
    if (compact !== null) return setCompact(next);
    setCollapsed(next);
    try {
      window.localStorage.setItem(SIDEBAR_KEY, next ? "collapsed" : "expanded");
    } catch {
      // 隐私模式下存不了，只在这一页生效
    }
  };
  return [compact ?? collapsed, set];
}

function Item({
  href,
  active,
  icon,
  lead,
  text,
  title,
  className,
  children,
}: {
  href: string;
  active: boolean;
  icon?: IconName;
  lead?: ReactNode;
  text: ReactNode;
  /** 悬停提示（收起成图标栏时只剩它说明这是什么）。 */
  title: string;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <a
      className={`sb-item${active ? " is-active" : ""}${className ? ` ${className}` : ""}`}
      href={href}
      title={title}
      aria-current={active ? "page" : undefined}
    >
      {lead ?? (icon && <Icon name={icon} />)}
      <span className="lbl">{text}</span>
      {children}
    </a>
  );
}

/** 每个 Dot 等你处理的：要你回复的请求 + 未读通知（按 dotId 归到 Dot 上）。 */
function countByDot(requests: readonly Request[], notifications: readonly Notification[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const x of [...requests, ...notifications]) if (x.dotId) m.set(x.dotId, (m.get(x.dotId) ?? 0) + 1);
  return m;
}

/** Dot 行的悬停提示：名字 · 状态（· 暂停原因 · 几件事等你回复 · 几个 Agent 在跑 · 旧会话）。 */
function dotTitle(d: DotListItem, state: DotState): string {
  const parts = [d.name, state.title];
  if (isOldToolset(d.toolsetVersion)) parts.push("旧会话（工具有更新，新开会话后可用）");
  return parts.join(" · ");
}

const CONN_KIND: Record<string, DotKind> = { live: "run", closed: "err", connecting: "wait", replaying: "wait", reconnecting: "wait" };

export function Sidebar({ route, collapsed, onToggle }: { route: Route; collapsed: boolean; onToggle: () => void }) {
  const { live } = useServices();
  const conn = useStore(live.status);
  const dots = useDots();
  // 和 Agent 页默认（不带筛选）用同一份缓存
  const agents = useAgents({});
  const requests = useRequests("pending");
  const notifications = useNotifications("unread");
  const activity = useActivity({ all: true, bucket: "attention", q: "", limit: 1 });
  const dotState = useDotState();

  const items = sortDots(dots.data?.items ?? []);
  const hasChief = items.some((d) => d.role === "chief");
  const reqItems = requests.data?.items ?? [];
  const ntfItems = notifications.data?.items ?? [];
  const perDot = countByDot(reqItems, ntfItems);
  const running = (agents.data?.items ?? []).filter((a) => statusDotKind(a.status) === "run").length;

  const onDots = route.page === "dots";
  const creating = onDots && route.creating;
  const creatingChief = creating && route.create?.role === "chief";
  // Dot 页没指定哪个时，页面显示排在最前的那个
  const activeDotId = onDots && !route.creating ? (route.dotId ?? items[0]?.id ?? null) : null;

  const toggleLabel = collapsed ? t.shell.expand : t.shell.collapse;
  const connTitle = `${t.stream[conn.state]}${conn.lastSequence !== null ? ` · 事件 #${conn.lastSequence}` : ""}`;

  return (
    <aside className="sidebar" aria-label={t.shell.nav}>
      <div className="sb-top">
        <a className="brand" href={links.dots()} title={t.appName}>
          <BrandMark />
          <span>{t.appName}</span>
        </a>
        <IconButton icon="panelLeft" label={toggleLabel} aria-expanded={!collapsed} onClick={onToggle} />
      </div>
      <div className="sb-scroll">
        <Item href={links.newDot()} active={creating && !creatingChief} icon="plus" text={t.shell.newDot} title={t.shell.newDot} className="sb-new" />
        <div className="sb-label">
          <span>{t.shell.dotSection}</span>
          <a className={`sb-label-link${route.page === "hierarchy" ? " is-active" : ""}`} href={links.hierarchy()} aria-current={route.page === "hierarchy" ? "page" : undefined}>
            <Icon name="hierarchy" size="xs" />
            {t.nav.hierarchy}
          </a>
        </div>
        <nav className="sb-group" aria-label={t.shell.dotSection}>
          {!hasChief && !dots.isPending && (
            <Item
              href={links.newDot({ role: "chief" })}
              active={creatingChief}
              lead={<Avatar name="总" empty />}
              text={t.shell.createChief}
              title={t.shell.createChiefTitle}
            />
          )}
          {items.map((d) => {
            const on = d.id === activeDotId;
            const n = perDot.get(d.id) ?? 0;
            const state = dotState(d);
            return (
              <Item key={d.id} href={links.dot(d.id)} active={on} lead={<Avatar name={d.name} kind={state.kind} />} text={d.name} title={dotTitle(d, state)}>
                {!on && <Count n={n} title={t.shell.dotPending(n)} />}
              </Item>
            );
          })}
          {dots.isSuccess && items.length === 0 && <div className="sb-note">{t.shell.noDots}</div>}
          {dots.error ? <div className="sb-note">{t.common.networkError}</div> : null}
        </nav>
        <div className="sb-divider" />
        <nav className="sb-group" aria-label={t.shell.workSection}>
          <Item href={links.activity()} active={route.page === "activity"} icon="activity" text="活动" title="本人可见活动">
            <span className="sub"><ActivityCount /></span>
          </Item>
          <Item href={links.workOrders()} active={route.page === "workOrders"} icon="clipboard" text={t.nav.workOrders} title={t.nav.workOrders} />
          <Item
            href={links.agents()}
            active={route.page === "agents"}
            icon="bot"
            text={t.nav.agents}
            title={running > 0 ? `${t.nav.agents} · ${t.shell.agentsRunning(running)}` : t.nav.agents}
          >
            {running > 0 && <span className="sub">{t.shell.agentsRunning(running)}</span>}
          </Item>
          <Item href={links.inbox()} active={route.page === "inbox"} icon="inbox" text={t.nav.inbox} title={t.nav.inbox}>
            <Count n={activity.error ? 0 : activity.data?.counts.attention ?? 0} title="活动中需要你处理的事项（按统一投影去重）" />
            <Count n={ntfItems.length} quiet title={t.shell.inboxUnread(ntfItems.length)} />
          </Item>
          <Item href={links.infoTasks()} active={route.page === "info"} icon="search" text={t.nav.info} title={t.nav.info} />
          <Item href={links.memory()} active={route.page === "memory"} icon="book" text={t.nav.memory} title={t.nav.memory} />
          <Item href={links.schedules()} active={route.page === "schedules"} icon="clock" text={t.nav.schedules} title={t.nav.schedules} />
          <Item href={links.settings("general")} active={route.page === "settings"} icon="sliders" text={t.nav.settings} title={t.nav.settings} />
        </nav>
      </div>
      <div className="sb-foot">
        <span className="conn" title={connTitle}>
          <i className={`st st-${CONN_KIND[conn.state] ?? "wait"}`} aria-hidden="true" />
          <span>{t.shell.conn[conn.state]}</span>
        </span>
      </div>
    </aside>
  );
}
