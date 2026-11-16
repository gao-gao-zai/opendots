// SPDX-License-Identifier: GPL-3.0-or-later
// 设置页（m1-spec 8）：分几个标签。里程碑 2 加"巡检"和"信息搜集"（m2-spec 8.2），里程碑 3 加"记忆和压缩"（m3-spec 9.2）。
import type { ReactNode } from "react";
import { links } from "../../lib/router.ts";
import type { Route, SettingsSection } from "../../lib/router.ts";
import { CodexStatus } from "./CodexStatus.tsx";
import { DotsSettings, PurgeLeak } from "./DotsSettings.tsx";
import { GeneralSettings } from "./GeneralSettings.tsx";
import { InfoSettings } from "./InfoSettings.tsx";
import { MemorySettings } from "./MemorySettings.tsx";
import { PatrolSettings } from "./PatrolSettings.tsx";
import { ProjectsSettings } from "./ProjectsSettings.tsx";
import { ProvidersSecrets } from "./ProvidersSecrets.tsx";
import { WorkspacesSettings } from "./WorkspacesSettings.tsx";

const TABS: { id: SettingsSection; label: string }[] = [
  { id: "general", label: "常规" },
  { id: "providers", label: "供应商和密钥" },
  { id: "projects", label: "项目" },
  { id: "workspaces", label: "工作区" },
  { id: "dots", label: "Dot" },
  { id: "patrol", label: "巡检" },
  { id: "info", label: "信息搜集" },
  { id: "memory", label: "记忆和压缩" },
  { id: "codex", label: "系统和 Codex" },
  { id: "purge", label: "清除泄露" },
];

function Section({ route }: { route: Extract<Route, { page: "settings" }> }): ReactNode {
  switch (route.section) {
    case "general":
      return <GeneralSettings />;
    case "providers":
      return <ProvidersSecrets />;
    case "projects":
      return <ProjectsSettings itemId={route.itemId} />;
    case "workspaces":
      return <WorkspacesSettings />;
    case "dots":
      return <DotsSettings itemId={route.itemId} />;
    case "patrol":
      return <PatrolSettings />;
    case "info":
      return <InfoSettings />;
    case "memory":
      return <MemorySettings />;
    case "codex":
      return <CodexStatus />;
    case "purge":
      return <PurgeLeak />;
  }
}

export function SettingsPage({ route }: { route: Extract<Route, { page: "settings" }> }) {
  return (
    <div className="page">
      <div className="page-head">
        <h1>设置</h1>
      </div>
      <nav className="tabs">
        {TABS.map((tab) => (
          <a key={tab.id} href={links.settings(tab.id)} className={route.section === tab.id ? "active" : undefined}>
            {tab.label}
          </a>
        ))}
      </nav>
      <Section route={route} />
    </div>
  );
}
