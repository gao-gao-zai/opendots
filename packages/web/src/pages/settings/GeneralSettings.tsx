// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 常规：并发、失控保护、看门狗、工作区、Codex、默认编排指引（GET/PATCH /settings）。用量（压缩触发点）在"记忆和压缩"里。
// 里程碑 2 加总 Dot 的默认编排指引（m2-spec 3.4）。只保存这一页管的顶层段（GENERAL_KEYS）。
import { TextArea } from "../../components/fields.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { GENERAL_KEYS, SETTING_GROUPS, settingsProblems } from "./settingsForm.ts";
import { GroupFieldsets, SaveBar, useSettingsSection } from "./SettingFields.tsx";

export function GeneralSettings() {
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
      <GroupFieldsets groups={SETTING_GROUPS} form={form} setForm={setForm} />
      <TextArea
        label="平台默认的编排指引"
        hint="专业 Dot 没有自己的编排指引时用它；为空用内置的。"
        rows={5}
        value={form.defaultOrchestrationGuide ?? ""}
        onChange={(s) => setForm({ ...form, defaultOrchestrationGuide: s.trim() ? s : null })}
      />
      <TextArea
        label="总 Dot 的默认编排指引"
        hint="总 Dot 没有自己的编排指引时用它：怎么拆分、下单、跟进专业 Dot。为空用内置的。"
        rows={5}
        value={form.defaultChiefOrchestrationGuide ?? ""}
        onChange={(s) => setForm({ ...form, defaultChiefOrchestrationGuide: s.trim() ? s : null })}
      />
      <SaveBar section={section} problems={problems} />
    </form>
  );
}
