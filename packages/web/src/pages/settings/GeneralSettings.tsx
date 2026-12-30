// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useRef, useState } from "react";
import { Segmented } from "../../components/Controls.tsx";
import { FieldRow, FormRows, TextAreaRow } from "../../components/fields.tsx";
import { Section } from "../../components/Layout.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { t } from "../../i18n/zh.ts";
import { useThemeChoice } from "../../lib/theme.ts";
import type { ThemeChoice } from "../../lib/theme.ts";
import { ConfigChanges } from "./ConfigChanges.tsx";
import { GENERAL_KEYS, SETTING_GROUPS, settingsProblems } from "./settingsForm.ts";
import { GroupSections, SaveBar, useSettingsSection } from "./SettingFields.tsx";
import { PlatformPauseSection, StartupSection } from "./StartupSettings.tsx";
import { SystemInfoSection } from "./SystemInfoSection.tsx";

/** 外观：主题三选一，选了马上生效（存在这个浏览器的 localStorage，不进服务端的设置，也不算“改动”）。 */
function Appearance() {
  const [theme, setTheme] = useThemeChoice();
  return (
    <Section title={t.settings.appearance}>
      <FormRows>
        <FieldRow label={t.theme.label} hint={t.settings.themeHint}>
          <Segmented<ThemeChoice>
            label={t.theme.label}
            value={theme}
            onChange={setTheme}
            options={[
              { value: "system", label: t.theme.system, icon: "monitor" },
              { value: "light", label: t.theme.light, icon: "sun" },
              { value: "dark", label: t.theme.dark, icon: "moon" },
            ]}
          />
        </FieldRow>
      </FormRows>
    </Section>
  );
}

export function GeneralSettings({ showHistory = false }: { showHistory?: boolean } = {}) {
  const [expanded, expand] = useState(showHistory);
  const history = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (showHistory) {
      expand(true);
      history.current?.scrollIntoView({ block: "start" });
    }
  }, [showHistory]);
  return <>
    <Appearance />
    <PlatformPauseSection />
    <StartupSection />
    <details className="fold" ref={history} open={expanded} onToggle={e => expand(e.currentTarget.open)}>
      <summary>AI 方案与回执</summary>
      {expanded && <div className="fold-body set-stack"><ConfigChanges initialOrder={null} /></div>}
    </details>
    <SystemInfoSection />
  </>;
}

export function ExecutionSettings() {
  const section = useSettingsSection(GENERAL_KEYS);
  const { settings, form, setForm, patch } = section;
  if (settings.isPending) return <Loading />;
  if (settings.error) return <ErrorBox error={settings.error} />;
  if (!form) return <Loading />;
  const problems = settingsProblems(form);
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!problems.length && Object.keys(patch).length) section.save.mutate(patch);
      }}
    >
      <GroupSections groups={SETTING_GROUPS} form={form} setForm={setForm} />
      <Section title="编排指引">
        <FormRows>
          <TextAreaRow
            label="平台默认的编排指引"
            hint="专业 Dot 没有自己的编排指引时用它；为空用内置的。"
            rows={5}
            value={form.defaultOrchestrationGuide ?? ""}
            onChange={(s) => setForm({ ...form, defaultOrchestrationGuide: s.trim() ? s : null })}
          />
          <TextAreaRow
            label="总 Dot 的默认编排指引"
            hint="总 Dot 没有自己的编排指引时用它：怎么拆分、下单、跟进专业 Dot。为空用内置的。"
            rows={5}
            value={form.defaultChiefOrchestrationGuide ?? ""}
            onChange={(s) => setForm({ ...form, defaultChiefOrchestrationGuide: s.trim() ? s : null })}
          />
        </FormRows>
      </Section>
      <SaveBar section={section} problems={problems} groups={SETTING_GROUPS} />
    </form>
  );
}
