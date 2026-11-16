// SPDX-License-Identifier: GPL-3.0-or-later
// 左边的导航：Dot、层级图、任务单、Agent、信息搜集、记忆、收件箱、设置。收件箱带角标（要你回复的请求、未读通知），底部是事件流状态。
import type { ReactNode } from "react";
import { useNotifications, useRequests } from "../api/queries.ts";
import { useServices } from "../api/services.ts";
import { useStore } from "../lib/store.ts";
import type { Route } from "../lib/router.ts";
import { links } from "../lib/router.ts";
import { t } from "../i18n/zh.ts";

function NavLink({ href, active, children }: { href: string; active: boolean; children: ReactNode }) {
  return (
    <a href={href} className={active ? "active" : undefined} aria-current={active ? "page" : undefined}>
      {children}
    </a>
  );
}

export function Nav({ route }: { route: Route }) {
  const { live } = useServices();
  const status = useStore(live.status);
  const requests = useRequests("pending");
  const notifications = useNotifications("unread");
  const reqCount = requests.data?.items.length ?? 0;
  const ntfCount = notifications.data?.items.length ?? 0;
  return (
    <nav className="nav">
      <div className="nav-brand">
        <span className="dots" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
        {t.appName}
      </div>
      <NavLink href={links.dots()} active={route.page === "dots"}>
        {t.nav.dots}
      </NavLink>
      <NavLink href={links.hierarchy()} active={route.page === "hierarchy"}>
        {t.nav.hierarchy}
      </NavLink>
      <NavLink href={links.workOrders()} active={route.page === "workOrders"}>
        {t.nav.workOrders}
      </NavLink>
      <NavLink href={links.agents()} active={route.page === "agents"}>
        {t.nav.agents}
      </NavLink>
      <NavLink href={links.infoTasks()} active={route.page === "info"}>
        {t.nav.info}
      </NavLink>
      <NavLink href={links.memory()} active={route.page === "memory"}>
        {t.nav.memory}
      </NavLink>
      <NavLink href={links.inbox()} active={route.page === "inbox"}>
        <span>{t.nav.inbox}</span>
        <span className="nav-badges">
          {reqCount > 0 && (
            <span className="count strong" title={`${reqCount} 件事要你回复`}>
              {reqCount}
            </span>
          )}
          {ntfCount > 0 && (
            <span className="count" title={`${ntfCount} 条未读通知`}>
              {ntfCount}
            </span>
          )}
        </span>
      </NavLink>
      <NavLink href={links.settings("general")} active={route.page === "settings"}>
        {t.nav.settings}
      </NavLink>
      <div className="nav-footer">
        <span className={`badge tone-${status.state === "live" ? "ok" : status.state === "closed" ? "bad" : "wait"}`}>
          {t.stream[status.state]}
        </span>
        {status.lastSequence !== null && <div className="mono">#{status.lastSequence}</div>}
      </div>
    </nav>
  );
}
