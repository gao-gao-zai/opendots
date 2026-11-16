// SPDX-License-Identifier: GPL-3.0-or-later
// 整个应用：左边导航，右边按 hash 路由显示页面；没配对（401）时整页提示去终端里打开配对链接。
import { useServices } from "./api/services.ts";
import { Nav } from "./components/Nav.tsx";
import { useRoute } from "./lib/router.ts";
import { useStore } from "./lib/store.ts";
import { t } from "./i18n/zh.ts";
import { AgentsPage } from "./pages/agents/AgentsPage.tsx";
import { DotsPage } from "./pages/dots/DotsPage.tsx";
import { HierarchyPage } from "./pages/hierarchy/HierarchyPage.tsx";
import { InboxPage } from "./pages/inbox/InboxPage.tsx";
import { InfoPage } from "./pages/info/InfoPage.tsx";
import { MemoryPage } from "./pages/memory/MemoryPage.tsx";
import { SettingsPage } from "./pages/settings/SettingsPage.tsx";
import { WorkOrdersPage } from "./pages/work-orders/WorkOrdersPage.tsx";

function PairingGate() {
  const { unauthorized, live, queryClient } = useServices();
  return (
    <div className="gate">
      <div className="card">
        <h1>{t.auth.title}</h1>
        <p>{t.auth.body}</p>
        <p className="muted small">{t.auth.hint}</p>
        <button
          type="button"
          className="primary"
          onClick={() => {
            unauthorized.set(false);
            live.start();
            void queryClient.invalidateQueries();
          }}
        >
          {t.auth.retry}
        </button>
      </div>
    </div>
  );
}

export function App() {
  const { unauthorized } = useServices();
  const needsPairing = useStore(unauthorized);
  const route = useRoute();
  if (needsPairing) return <PairingGate />;
  return (
    <div className="app">
      <Nav route={route} />
      <main className="main">
        {route.page === "dots" && <DotsPage route={route} />}
        {route.page === "hierarchy" && <HierarchyPage />}
        {route.page === "workOrders" && <WorkOrdersPage route={route} />}
        {route.page === "agents" && <AgentsPage route={route} />}
        {route.page === "info" && <InfoPage route={route} />}
        {route.page === "inbox" && <InboxPage />}
        {route.page === "memory" && <MemoryPage route={route} />}
        {route.page === "settings" && <SettingsPage route={route} />}
      </main>
    </div>
  );
}
