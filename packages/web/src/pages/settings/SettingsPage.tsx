// SPDX-License-Identifier: GPL-3.0-or-later
// 设置页（m1-spec 8）：分几个标签。里程碑 2 加"巡检"和"信息搜集"（m2-spec 8.2），里程碑 3 加"记忆和压缩"（m3-spec 9.2），
// 里程碑 4 把"系统和 Codex"换成"外部智能体"（m4-spec 11.2；旧地址 #/settings/codex 照样打开它）。
// "快捷键"（D-278）紧跟在"常规"后面：和外观一样只存在这个浏览器里，改了马上生效。
// 里程碑 5（m5-spec 11.2）：加"通知"（第 8 节）、"Dot 的大脑"（dotBrain.*）、"API 令牌"（第 5 节）、"预算"（第 6 节）、"密钥库"（第 9 节）、"数据目录"（第 10 节）。
// 里程碑 7（m7-spec 13.1）：加"机器"，放在"项目"前面。
// 样子照样稿 settings.html：960 栏，22px 标题，左边一列分类，右边成组的设置行，有改动时底部出现保存条。
import type { ReactNode } from "react";
import { ListLayout } from "../../components/Layout.tsx";
import { brainText, kbText, notifyText, rtText, t, tokenText } from "../../i18n/zh.ts";
import { links } from "../../lib/router.ts";
import type { Route, SettingsSection } from "../../lib/router.ts";
import { BotSettings } from "./BotSettings.tsx";
import { BrainSettings } from "./BrainSettings.tsx";
import { ApprovalReviewSettings } from "./ApprovalReviewSettings.tsx";
import { QuotasSettings } from "./QuotasSettings.tsx";
import { BudgetSettings } from "./BudgetSettings.tsx";
import { dataDirText } from "./dataDir.ts";
import { DataDirSettings } from "./DataDirSettings.tsx";
import { DotsSettings, PurgeLeak } from "./DotsSettings.tsx";
import { GeneralSettings } from "./GeneralSettings.tsx";
import { InfoSettings } from "./InfoSettings.tsx";
import { MemorySettings } from "./MemorySettings.tsx";
import { SkillsSettings } from "./SkillsSettings.tsx";
import { machinesText } from "./machines.ts";
import { MachinesSettings } from "./MachinesSettings.tsx";
import { ModelProfilesSettings } from "./ModelProfilesSettings.tsx";
import { NotifySettings } from "./NotifySettings.tsx";
import { PatrolSettings } from "./PatrolSettings.tsx";
import { PrivateConsoleSettings } from "./PrivateConsoleSettings.tsx";
import { ConfigChanges } from "./ConfigChanges.tsx";
import { ProjectsSettings } from "./ProjectsSettings.tsx";
import { ProvidersSecrets } from "./ProvidersSecrets.tsx";
import { RuntimeDrawer, RuntimesSettings, runtimeDrawerItem } from "./RuntimesSettings.tsx";
import { SchedulesSettings } from "./SchedulesSettings.tsx";
import { ShortcutsSettings } from "./ShortcutsSettings.tsx";
import { TokenDrawer, TokensSettings } from "./TokensSettings.tsx";
import { vaultText } from "./vault.ts";
import { VaultSettings } from "./VaultSettings.tsx";
import { WorkspacesSettings } from "./WorkspacesSettings.tsx";

const TABS: { id: SettingsSection; label: string }[] = [
  { id: "general", label: "常规" },
  { id: "config-changes", label: "配置代改" },
  { id: "shortcuts", label: kbText.section },
  { id: "notify", label: notifyText.section },
  { id: "private-bots", label: "私用机器人" },
  { id: "providers", label: "供应商和密钥" },
  { id: "machines", label: machinesText.section },
  { id: "private-console", label: "私网浏览器" },
  { id: "projects", label: "项目" },
  { id: "workspaces", label: "工作区" },
  { id: "dots", label: "Dot" },
  { id: "brain", label: brainText.section },
  { id: "approval-review", label: "自动审核" },
  { id: "skills", label: "Skills" },
  { id: "models", label: "模型资料" },
  { id: "budget", label: "预算" },
  { id: "quotas", label: "额度" },
  { id: "patrol", label: "巡检" },
  { id: "schedules", label: "定时任务" },
  { id: "info", label: "信息搜集" },
  { id: "memory", label: "记忆和压缩" },
  { id: "runtimes", label: rtText.section },
  { id: "tokens", label: tokenText.section },
  { id: "vault", label: vaultText.section },
  { id: "datadir", label: dataDirText.section },
  { id: "purge", label: "清除泄露" },
];

function Section({ route }: { route: Extract<Route, { page: "settings" }> }): ReactNode {
  switch (route.section) {
    case "general":
      return <GeneralSettings />;
    case "shortcuts":
      return <ShortcutsSettings />;
    case "private-bots":
      return <BotSettings />;
    case "notify":
      return <NotifySettings />;
    case "providers":
      return <ProvidersSecrets />;
    case "private-console":
      return <PrivateConsoleSettings />;
    case "config-changes":
      return <ConfigChanges key={route.itemId} initialOrder={route.itemId} />;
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

/** 地址里的分区对应左边哪一项（旧的 codex 算"外部智能体"）。 */
function tabOf(section: SettingsSection): SettingsSection {
  return section === "codex" ? "runtimes" : section;
}

export function SettingsPage({ route }: { route: Extract<Route, { page: "settings" }> }) {
  const tab = tabOf(route.section);
  const drawer =
    tab === "runtimes" ? <RuntimeDrawer item={runtimeDrawerItem(route.itemId)} /> : tab === "tokens" ? <TokenDrawer itemId={route.itemId} /> : undefined;
  return (
    <ListLayout title={t.settings.title} drawer={drawer}>
      <div className="settings">
        <div className="settings-grid">
          <nav className="subnav" aria-label={t.settings.sections}>
            {TABS.map((tab) => {
              const on = tabOf(route.section) === tab.id;
              return (
                <a key={tab.id} href={links.settings(tab.id)} className={on ? "is-active" : undefined} aria-current={on ? "page" : undefined}>
                  {tab.label}
                </a>
              );
            })}
          </nav>
          <div className="settings-main">
            <Section route={route} />
          </div>
        </div>
      </div>
    </ListLayout>
  );
}
