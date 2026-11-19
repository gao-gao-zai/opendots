// SPDX-License-Identifier: GPL-3.0-or-later
// 整个应用：左边一条侧栏（components/Sidebar.tsx），右边按 hash 路由显示页面；没配对（401）时整页提示去终端里打开配对链接。
// 全局快捷键（D-278，lib/globalKeys.ts）在这里挂一次。
// 里程碑 5（m5-spec 第 8 节）：标题计数和图标红点（lib/titleBadge.ts）、密钥库锁定的通知（lib/gateNotice.ts）、
// 页内提示（components/Toasts.tsx）也在这里挂一次；系统通知本身由事件流驱动（api/services.ts）。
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
import { AgentsPage } from "./pages/agents/AgentsPage.tsx";
import { DotsPage } from "./pages/dots/DotsPage.tsx";
import { HierarchyPage } from "./pages/hierarchy/HierarchyPage.tsx";
import { InboxPage } from "./pages/inbox/InboxPage.tsx";
import { InfoPage } from "./pages/info/InfoPage.tsx";
import { MemoryPage } from "./pages/memory/MemoryPage.tsx";
import { SettingsPage } from "./pages/settings/SettingsPage.tsx";
import { SchedulesPage } from "./pages/schedules/SchedulesPage.tsx";
import { WorkOrdersPage } from "./pages/work-orders/WorkOrdersPage.tsx";

function PairingGate() {
  const { unauthorized, live, queryClient } = useServices();
  return (
    <div className="gate">
      <Card>
        <h1>
          <BrandMark />
          {t.auth.title}
        </h1>
        <p>{t.auth.body}</p>
        <p className="small">{t.auth.hint}</p>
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

/** 配对过的整个应用（标题计数这些要读接口的钩子只在配对之后挂）。 */
function Shell({ collapsed, toggleSidebar }: { collapsed: boolean; toggleSidebar: () => void }) {
  const route = useRoute();
  useTitleBadge();
  useGateNotice();
  return (
    <div className={`app${collapsed ? " sb-collapsed" : ""}`}>
      <Sidebar route={route} collapsed={collapsed} onToggle={toggleSidebar} />
      <main className="main">
        {route.page === "dots" && <DotsPage route={route} />}
        {route.page === "hierarchy" && <HierarchyPage />}
        {route.page === "workOrders" && <WorkOrdersPage route={route} />}
        {route.page === "agents" && <AgentsPage route={route} />}
        {route.page === "info" && <InfoPage route={route} />}
        {route.page === "inbox" && <InboxPage />}
        {route.page === "memory" && <MemoryPage route={route} />}
        {route.page === "settings" && <SettingsPage route={route} />}
        {route.page === "schedules" && <SchedulesPage route={route} />}
      </main>
      <Toasts />
    </div>
  );
}
