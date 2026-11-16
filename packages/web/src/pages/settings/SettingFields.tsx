// SPDX-License-Identifier: GPL-3.0-or-later
// 设置各分区共用的部件：按字段说明画输入框、按组画 fieldset、只保存这一分区管的顶层段。
import { useEffect, useState } from "react";
import type { Settings, WindowsSandboxMode } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useSettings } from "../../api/queries.ts";
import { NumberField, SelectField, TextField } from "../../components/fields.tsx";
import { ErrorBox } from "../../components/ui.tsx";
import { t, windowsSandboxMode } from "../../i18n/zh.ts";
import { getPath, pickPatch, setPath } from "./settingsForm.ts";
import type { SettingField, SettingGroup } from "./settingsForm.ts";

const SANDBOX_OPTIONS = (Object.keys(windowsSandboxMode) as WindowsSandboxMode[]).map((v) => ({ value: v, label: windowsSandboxMode[v] }));

export function FieldInput({ f, form, setForm }: { f: SettingField; form: Settings; setForm: (s: Settings) => void }) {
  const v = getPath(form, f.path);
  const set = (next: unknown) => setForm(setPath(form, f.path, next));
  switch (f.kind) {
    case "int":
    case "number":
    case "nullableNumber":
      return (
        <NumberField
          label={f.label}
          hint={f.hint}
          value={typeof v === "number" ? v : null}
          min={f.min}
          max={f.max}
          step={f.kind === "int" ? 1 : (f.step ?? "any")}
          onChange={(n) => set(n === null ? (f.kind === "nullableNumber" ? null : Number.NaN) : n)}
        />
      );
    case "string":
    case "nullableString":
      return (
        <TextField
          label={f.label}
          hint={f.hint}
          value={typeof v === "string" ? v : ""}
          onChange={(s) => set(f.kind === "nullableString" && !s.trim() ? null : s)}
        />
      );
    case "windowsSandbox":
      return <SelectField label={f.label} hint={f.hint} value={(v as WindowsSandboxMode) ?? "auto"} options={SANDBOX_OPTIONS} onChange={set} />;
  }
}

export function GroupFieldsets({ groups, form, setForm }: { groups: readonly SettingGroup[]; form: Settings; setForm: (s: Settings) => void }) {
  return (
    <>
      {groups.map((g) => (
        <fieldset key={g.title}>
          <legend>{g.title}</legend>
          {g.hint && <p className="muted small" style={{ margin: "0 0 8px" }}>{g.hint}</p>}
          <div className="form-row">
            {g.fields.map((f) => (
              <FieldInput key={f.path} f={f} form={form} setForm={setForm} />
            ))}
          </div>
        </fieldset>
      ))}
    </>
  );
}

/**
 * 一个设置分区的表单状态：服务端的设置变了（包括别处改的），没有未保存的改动时跟着更新；
 * 保存时只带 keys 里改过的顶层段。
 */
export function useSettingsSection(keys: readonly (keyof Settings)[]) {
  const settings = useSettings();
  // 缓存里已经有设置时直接用它起步，不闪一下"加载中"。
  const [form, setFormRaw] = useState<Settings | null>(() => settings.data ?? null);
  const [saved, setSaved] = useState(false);
  const server = settings.data;
  const patch = form && server ? pickPatch(server, form, keys) : {};
  const dirty = Object.keys(patch).length > 0;
  useEffect(() => {
    if (server && !dirty) setFormRaw(server);
    // 只在服务端的设置变化时同步；dirty 跟着 form 变，放进依赖会把刚改的值冲掉。
  }, [server]);
  const save = useCommand((p: Partial<Settings>) => commands.settingsUpdate(p), {
    invalidate: () => [qk.settings()],
    onSuccess: () => setSaved(true),
  });
  const setForm = (s: Settings) => {
    setSaved(false);
    setFormRaw(s);
  };
  return { settings, server, form, setForm, patch, dirty, save, saved, reset: () => server && setFormRaw(server) };
}

export function SaveBar({
  section,
  problems,
}: {
  section: Pick<ReturnType<typeof useSettingsSection>, "save" | "dirty" | "saved" | "reset">;
  problems: readonly string[];
}) {
  return (
    <>
      {problems.length > 0 && <div className="error-box">{problems.join("；")}</div>}
      <ErrorBox error={section.save.error} />
      <div className="actions-row">
        <button type="submit" className="primary" disabled={section.save.isPending || problems.length > 0 || !section.dirty}>
          {section.save.isPending ? t.common.saving : t.common.save}
        </button>
        {section.dirty && (
          <button type="button" onClick={() => section.reset()}>
            放弃改动
          </button>
        )}
        {section.saved && !section.dirty && <span className="muted small">{t.common.saved}</span>}
      </div>
    </>
  );
}
