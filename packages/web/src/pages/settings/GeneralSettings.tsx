// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 常规：外观（主题，只存在这个浏览器里）、并发、失控保护、看门狗、工作区、默认编排指引（GET/PATCH /settings），
// 最下面是系统信息和自检（GET /system）。用量（压缩触发点）在"记忆和压缩"里，Codex 的几项在"外部智能体"的 Codex 卡片里。
// 里程碑 2 加总 Dot 的默认编排指引（m2-spec 3.4）。只保存这一页管的顶层段（GENERAL_KEYS）。
// 里程碑 6（m6-spec 10.2）：表单下面、系统信息上面加"全局暂停"和"启动和托盘"两节（StartupSettings.tsx），马上生效，不进"保存"。
import { Segmented } from "../../components/Controls.tsx";
import { FieldRow, FormRows, TextAreaRow } from "../../components/fields.tsx";
import { Section } from "../../components/Layout.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { t } from "../../i18n/zh.ts";
import { useThemeChoice } from "../../lib/theme.ts";
import type { ThemeChoice } from "../../lib/theme.ts";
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

export function GeneralSettings() {
  const section = useSettingsSection(GENERAL_KEYS);
  const { settings, form, setForm, patch } = section;
  if (settings.isPending) return <Loading />;
  if (settings.error) return <ErrorBox error={settings.error} />;
  if (!form) return <Loading />;
  const problems = settingsProblems(form);
  return (
    <>
      <Appearance />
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
      <PlatformPauseSection />
      <StartupSection />
      <SystemInfoSection />
    </>
  );
}
