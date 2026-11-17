// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 记忆和压缩（m3-spec 8.6、9.2）：压缩触发点和硬上限（usage 组，键名不变）、压缩、记忆。
// 只保存这一页管的顶层段（MEMORY_KEYS）。改了不影响正在用的会话，下次压缩或新开会话时生效（D-118）。
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { links } from "../../lib/router.ts";
import { MEMORY_GROUPS, MEMORY_KEYS, memorySettingsProblems } from "./settingsForm.ts";
import { GroupFieldsets, SaveBar, useSettingsSection } from "./SettingFields.tsx";

export function MemorySettings() {
  const section = useSettingsSection(MEMORY_KEYS);
  const { settings, form, setForm, patch } = section;
  if (settings.isPending) return <Loading />;
  if (settings.error) return <ErrorBox error={settings.error} />;
  if (!form) return <Loading />;
  // 范围和相互关系和服务端同一份规则（审查 api-1）；服务端拒绝时的原话由 SaveBar 的 ErrorBox 显示
  const problems = memorySettingsProblems(form, settings.data);
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!problems.length && Object.keys(patch).length) section.save.mutate(patch);
      }}
    >
      <GroupFieldsets groups={MEMORY_GROUPS} form={form} setForm={setForm} />
      <p className="muted small" style={{ margin: 0 }}>
        每个 Dot 的记忆和用户档案在 <a href={links.memory()}>记忆</a> 页查看和修改。
      </p>
      <SaveBar section={section} problems={problems} />
    </form>
  );
}
