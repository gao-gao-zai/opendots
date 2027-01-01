// SPDX-License-Identifier: GPL-3.0-or-later
// 整个应用：左边一条侧栏（components/Sidebar.tsx），右边按 hash 路由显示页面；没配对（401）时整页提示怎么配对（托盘菜单，或者终端里输入 p 回车）。
// 全局快捷键（D-278，lib/globalKeys.ts）在这里挂一次。
// 里程碑 5（m5-spec 第 8 节）：标题计数和图标红点（lib/titleBadge.ts）、密钥库锁定的通知（lib/gateNotice.ts）、
// 页内提示（components/Toasts.tsx）也在这里挂一次；系统通知本身由事件流驱动（api/services.ts）。
// 关口（m5-spec 9.9、10.6、10.8，pages/gate/gate.ts）：锁定时先显示解锁卡片，"先只看看"时照常显示、顶上一条只读横幅、
// 主区包在 <fieldset disabled> 里（会提交命令的按钮、输入框都置灰）；这个数据目录可能是复制来的时整页是确认搬家页；
// 正在搬、正在接着启动时整页是维护中页（服务重启后每秒重连，连上了整个网页重新拉）。
// 里程碑 6（m6-spec 10.2）：全局暂停时主区顶上一条暂停横幅（GatedMain 里，components/PlatformPause.tsx）。
import { Suspense } from "react";
import { lazyView } from "./components/lazyView.tsx";
import { Loading } from "./components/ui.tsx";
import { useSettings } from "./api/queries.ts";
import { useServices } from "./api/services.ts";
import { Button } from "./components/Button.tsx";
import { BrandMark } from "./components/icons.tsx";
import { Card } from "./components/Layout.tsx";
import { Sidebar, useSidebarCollapsed } from "./components/Sidebar.tsx";
import { Toasts } from "./components/Toasts.tsx";
import { useGateNotice } from "./lib/gateNotice.ts";
import { useGlobalKeys } from "./lib/globalKeys.ts";
import { useRoute } from "./lib/router.ts";
import { useStore } from "./lib/store.ts";
import { useTitleBadge } from "./lib/titleBadge.ts";
import { t } from "./i18n/zh.ts";
import { DotsPage } from "./pages/dots/DotsPage.tsx";
import { gateOf, gateScreen, useGateReopen, useGateSystem, useReadOnlyChosen } from "./pages/gate/gate.ts";
import { ConfirmMovePage } from "./pages/gate/ConfirmMovePage.tsx";
import { MaintenancePage } from "./pages/gate/MaintenancePage.tsx";
import { GatedMain, UnlockGate } from "./pages/gate/UnlockGate.tsx";

// 默认 Dot 页同步显示，按需加载其他页时保留关口、侧栏及全局通知。
const AgentsPage = lazyView(() => import("./pages/agents/AgentsPage.tsx").then(m => m.AgentsPage));
const HierarchyPage = lazyView(() => import("./pages/hierarchy/HierarchyPage.tsx").then(m => m.HierarchyPage));
const ActivityPage = lazyView(() => import("./pages/activity/ActivityPage.tsx").then(m => m.ActivityPage));
const InboxPage = lazyView(() => import("./pages/inbox/InboxPage.tsx").then(m => m.InboxPage));
const InfoPage = lazyView(() => import("./pages/info/InfoPage.tsx").then(m => m.InfoPage));
const MemoryPage = lazyView(() => import("./pages/memory/MemoryPage.tsx").then(m => m.MemoryPage));
const SettingsPage = lazyView(() => import("./pages/settings/SettingsPage.tsx").then(m => m.SettingsPage));
const SchedulesPage = lazyView(() => import("./pages/schedules/SchedulesPage.tsx").then(m => m.SchedulesPage));
const WorkOrdersPage = lazyView(() => import("./pages/work-orders/WorkOrdersPage.tsx").then(m => m.WorkOrdersPage));

/** 没有配对（401）：整页说怎么配对（m6-spec 5.6、10.2）。 */
export function PairingGate() {
  const { unauthorized, live, queryClient } = useServices();
  return (
    <div className="gate">
      <Card>
        <h1>
          <BrandMark />
          {t.auth.title}
        </h1>
        <p>{t.auth.body}</p>
        <Button
          variant="primary"
          onClick={() => {
            unauthorized.set(false);
            live.start();
            void queryClient.invalidateQueries();
          }}
        >
          {t.auth.retry}
        </Button>
      </Card>
    </div>
  );
}

export function App() {
  const { unauthorized } = useServices();
  const needsPairing = useStore(unauthorized);
  const [collapsed, setCollapsed] = useSidebarCollapsed();
  // 快捷键的"收起/展开侧栏"和侧栏上的收起键是同一个
  const toggleSidebar = () => setCollapsed(!collapsed);
  useGlobalKeys(toggleSidebar);
  if (needsPairing) return <PairingGate />;
  return <Shell collapsed={collapsed} toggleSidebar={toggleSidebar} />;
}

/** 配对过的整个应用（标题计数这些要读接口的钩子只在配对之后挂）。关口没开时先显示解锁卡片这类整页。 */
function Shell({ collapsed, toggleSidebar }: { collapsed: boolean; toggleSidebar: () => void }) {
  const route = useRoute();
  // 系统通知按服务端的设置弹（m5-spec 8.2、8.3）：设置常驻挂一个查询，停在哪个页面都读得到
  useSettings();
  useTitleBadge();
  useGateNotice();
  const system = useGateSystem();
  const gate = gateOf(system.data);
  useGateReopen(gate);
  const { screen, readOnly } = gateScreen(gate, useReadOnlyChosen());
  if (screen === "unlock") return <UnlockGate />;
  if (screen === "confirm_move") return <ConfirmMovePage />;
  if (screen === "maintenance") return <MaintenancePage />;
  const pages = (
    <Suspense key={route.page} fallback={<Loading />}>
      {route.page === "dots" && <DotsPage route={route} />}
      {route.page === "hierarchy" && <HierarchyPage />}
      {route.page === "workOrders" && <WorkOrdersPage route={route} />}
      {route.page === "agents" && <AgentsPage route={route} />}
      {route.page === "info" && <InfoPage route={route} />}
      {route.page === "inbox" && <InboxPage />}
      {route.page === "activity" && <ActivityPage route={route} />}
      {route.page === "memory" && <MemoryPage route={route} />}
      {route.page === "settings" && <SettingsPage route={route} />}
      {route.page === "schedules" && <SchedulesPage route={route} />}
    </Suspense>
  );
  return (
    <div className={`app${collapsed ? " sb-collapsed" : ""}`}>
      <Sidebar route={route} collapsed={collapsed} onToggle={toggleSidebar} />
      <GatedMain readOnly={readOnly}>{pages}</GatedMain>
      <Toasts />
    </div>
  );
}
