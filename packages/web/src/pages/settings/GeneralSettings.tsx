// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 常规：并发、失控保护、用量提醒、看门狗、工作区、Codex、默认编排指引（GET/PATCH /settings）。
import { useEffect, useState } from "react";
import type { Settings, WindowsSandboxMode } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useSettings } from "../../api/queries.ts";
import { NumberField, SelectField, TextArea, TextField } from "../../components/fields.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { t, windowsSandboxMode } from "../../i18n/zh.ts";
import { SETTING_GROUPS, getPath, setPath, settingsPatch, settingsProblems } from "./settingsForm.ts";
import type { SettingField } from "./settingsForm.ts";

const SANDBOX_OPTIONS = (Object.keys(windowsSandboxMode) as WindowsSandboxMode[]).map((v) => ({ value: v, label: windowsSandboxMode[v] }));

function FieldInput({ f, form, setForm }: { f: SettingField; form: Settings; setForm: (s: Settings) => void }) {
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

/** 供应商列表在另一页改，这里不带，免得覆盖别处的改动。 */
function generalPatch(server: Settings, form: Settings): Partial<Settings> {
  const { providers: _ignored, ...rest } = settingsPatch(server, form);
  return rest;
}

export function GeneralSettings() {
  const settings = useSettings();
  const [form, setForm] = useState<Settings | null>(null);
  const [saved, setSaved] = useState(false);
  // 服务端的设置变了（包括别处改的），没有未保存的改动时跟着更新。
  const server = settings.data;
  const dirty = !!(form && server && Object.keys(generalPatch(server, form)).length);
  useEffect(() => {
    if (server && !dirty) setForm(server);
  }, [server]);
  const save = useCommand((patch: Partial<Settings>) => commands.settingsUpdate(patch), {
    invalidate: () => [qk.settings()],
    onSuccess: () => setSaved(true),
  });
  if (settings.isPending) return <Loading />;
  if (settings.error) return <ErrorBox error={settings.error} />;
  if (!form || !server) return <Loading />;
  const problems = settingsProblems(form);
  const patch = generalPatch(server, form);
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!problems.length && Object.keys(patch).length) save.mutate(patch);
      }}
    >
      {SETTING_GROUPS.map((g) => (
        <fieldset key={g.title}>
          <legend>{g.title}</legend>
          {g.hint && <p className="muted small" style={{ margin: "0 0 8px" }}>{g.hint}</p>}
          <div className="form-row">
            {g.fields.map((f) => (
              <FieldInput
                key={f.path}
                f={f}
                form={form}
                setForm={(s) => {
                  setSaved(false);
                  setForm(s);
                }}
              />
            ))}
          </div>
        </fieldset>
      ))}
      <TextArea
        label="平台默认的编排指引"
        hint="Dot 没有自己的编排指引时用它；为空用内置的。"
        rows={5}
        value={form.defaultOrchestrationGuide ?? ""}
        onChange={(s) => {
          setSaved(false);
          setForm({ ...form, defaultOrchestrationGuide: s.trim() ? s : null });
        }}
      />
      {problems.length > 0 && <div className="error-box">{problems.join("；")}</div>}
      <ErrorBox error={save.error} />
      <div className="actions-row">
        <button type="submit" className="primary" disabled={save.isPending || problems.length > 0 || !dirty}>
          {save.isPending ? t.common.saving : t.common.save}
        </button>
        {dirty && (
          <button type="button" onClick={() => setForm(server)}>
            放弃改动
          </button>
        )}
        {saved && !dirty && <span className="muted small">{t.common.saved}</span>}
      </div>
    </form>
  );
}
