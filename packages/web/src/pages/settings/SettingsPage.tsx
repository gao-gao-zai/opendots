// SPDX-License-Identifier: GPL-3.0-or-later
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ListLayout } from "../../components/Layout.tsx";
import { t } from "../../i18n/zh.ts";
import { links, navigate, type Route } from "../../lib/router.ts";
import { SettingsNav } from "./SettingsNav.tsx";
import { tabs, type SettingHit } from "./settingsCatalog.ts";
import { BotSettings } from "./BotSettings.tsx";
import { BrainSettings } from "./BrainSettings.tsx";
import { ApprovalReviewSettings } from "./ApprovalReviewSettings.tsx";
import { QuotasSettings } from "./QuotasSettings.tsx";
import { BudgetSettings } from "./BudgetSettings.tsx";
import { DataDirSettings } from "./DataDirSettings.tsx";
import { DotsSettings, PurgeLeak } from "./DotsSettings.tsx";
import { ExecutionSettings, GeneralSettings } from "./GeneralSettings.tsx";
import { InfoSettings } from "./InfoSettings.tsx";
import { MemorySettings } from "./MemorySettings.tsx";
import { SkillsSettings } from "./SkillsSettings.tsx";
import { MachinesSettings } from "./MachinesSettings.tsx";
import { ModelProfilesSettings } from "./ModelProfilesSettings.tsx";
import { NotifySettings } from "./NotifySettings.tsx";
import { PatrolSettings } from "./PatrolSettings.tsx";
import { PrivateConsoleSettings } from "./PrivateConsoleSettings.tsx";
import { ProjectsSettings } from "./ProjectsSettings.tsx";
import { ProvidersSecrets } from "./ProvidersSecrets.tsx";
import { RuntimeDrawer, RuntimesSettings, runtimeDrawerItem } from "./RuntimesSettings.tsx";
import { SchedulesSettings } from "./SchedulesSettings.tsx";
import { ShortcutsSettings } from "./ShortcutsSettings.tsx";
import { TokenDrawer, TokensSettings } from "./TokensSettings.tsx";
import { VaultSettings } from "./VaultSettings.tsx";
import { WorkspacesSettings } from "./WorkspacesSettings.tsx";

function Section({ route }: { route: Extract<Route, { page: "settings" }> }): ReactNode {
  switch (route.section) {
    case "general":
      return <GeneralSettings showHistory={route.itemId === "ai"} />;
    case "execution":
      return <ExecutionSettings />;
    case "shortcuts":
      return <ShortcutsSettings />;
    case "private-bots":
      return <BotSettings selected={route.itemId === "qq" ? "qq" : "telegram"}
        onSelect={platform => navigate(links.settings("private-bots", platform))} />;
    case "notify":
      return <NotifySettings />;
    case "providers":
      return <ProvidersSecrets />;
    case "private-console":
      return <PrivateConsoleSettings />;
    case "machines":
      return <MachinesSettings itemId={route.itemId} />;
    case "projects":
      return <ProjectsSettings itemId={route.itemId} />;
    case "workspaces":
      return <WorkspacesSettings />;
    case "dots":
      return <DotsSettings itemId={route.itemId} />;
    case "brain":
      return <BrainSettings />;
    case "approval-review":
      return <ApprovalReviewSettings />;
    case "skills":
      return <SkillsSettings />;
    case "models":
      return <ModelProfilesSettings />;
    case "quotas":
      return <QuotasSettings />;
    case "budget":
      return <BudgetSettings />;
    case "patrol":
      return <PatrolSettings />;
    case "schedules":
      return <SchedulesSettings />;
    case "info":
      return <InfoSettings />;
    case "memory":
      return <MemorySettings />;
    case "runtimes":
    case "codex":
      return <RuntimesSettings />;
    case "tokens":
      return <TokensSettings />;
    case "vault":
      return <VaultSettings />;
    case "datadir":
      return <DataDirSettings />;
    case "purge":
      return <PurgeLeak />;
  }
}

export function SettingsPage({ route }: { route: Extract<Route, { page: "settings" }> }) {
  const tab = route.section === "codex" ? "runtimes" : route.section;
  const drawer =
    tab === "runtimes" ? <RuntimeDrawer item={runtimeDrawerItem(route.itemId)} /> : tab === "tokens" ? <TokenDrawer itemId={route.itemId} /> : undefined;
  const main = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const pending = useRef<SettingHit | undefined>(undefined);
  const [attempt, retry] = useState(0);
  useLayoutEffect(() => {
    const root = main.current;
    if (!root) return;
    if (scroll.current) scroll.current.scrollTop = 0;
    const target = pending.current;
    pending.current = undefined;
    if (!target || target.tab !== tab || (target.itemId ?? null) !== route.itemId) return;
    if (!target.target) {
      root.focus({ preventScroll: true });
      return;
    }
    // 分区可能还在等本地数据。只在目标分区查找静态标题，命中后立即停止观察。
    const locate = () => {
      const title = Array.from(root.querySelectorAll<HTMLElement>(".lab > .h, .section-head > h2, h3, summary"))
        .find(el => el.textContent?.trim() === target.target);
      if (!title) return false;
      const row = title.closest<HTMLElement>(".set-row") ?? title;
      row.tabIndex = -1;
      row.focus({ preventScroll: true });
      row.scrollIntoView({ block: "center" });
      return true;
    };
    if (locate()) return;
    const observer = new MutationObserver(() => { if (locate()) observer.disconnect(); });
    observer.observe(root, { childList: true, subtree: true });
    const timer = setTimeout(() => observer.disconnect(), 5000);
    return () => { observer.disconnect(); clearTimeout(timer); };
  }, [tab, route.itemId, attempt]);
  return (
    <ListLayout title={t.settings.title} drawer={drawer} scrollRef={scroll}>
      <div className="settings">
        <div className="settings-grid">
          <SettingsNav tab={tab} choose={hit => {
            pending.current = hit;
            if (hit.tab === tab && (hit.itemId ?? null) === route.itemId) retry(i => i + 1);
            navigate(links.settings(hit.tab, hit.itemId));
          }} />
          <div className="settings-main" role="region" ref={main} tabIndex={-1} aria-label={tabs[tab].label}>
            <Section route={route} />
          </div>
        </div>
      </div>
    </ListLayout>
  );
}
