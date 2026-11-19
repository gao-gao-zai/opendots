// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → Dot 的大脑（m5-spec 2.1、11.2）：settings.dotBrain 的几项，只对跑在 Codex、Claude 上的 Dot 起作用。
// 数字照别的分区用 GroupSections；Claude 的缓存时长是两选一，单独一行。
import type { Settings } from "@opendots/contracts";
import { FormRows, SelectRow } from "../../components/fields.tsx";
import { Section } from "../../components/Layout.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { brainText } from "../../i18n/zh.ts";
import { settingsProblems } from "./settingsForm.ts";
import type { SettingGroup } from "./settingsForm.ts";
import { GroupSections, SaveBar, useSettingsSection } from "./SettingFields.tsx";

export const BRAIN_KEYS: readonly (keyof Settings)[] = ["dotBrain"];

const f = (k: keyof typeof brainText & keyof Settings["dotBrain"]) => brainText[k] as readonly [string, string];

export const BRAIN_GROUPS: SettingGroup[] = [
  {
    title: "进程",
    fields: [
      { path: "dotBrain.idleStopMin", label: f("idleStopMin")[0], hint: f("idleStopMin")[1], kind: "number", min: 0, step: 1, unit: "分钟" },
      {
        path: "dotBrain.codexAutoCompactFraction",
        label: f("codexAutoCompactFraction")[0],
        hint: f("codexAutoCompactFraction")[1],
        kind: "number",
        min: 0.05,
        max: 1,
        step: 0.05,
      },
    ],
  },
  {
    title: "超时",
    fields: [
      { path: "dotBrain.toolTimeoutSec", label: f("toolTimeoutSec")[0], hint: f("toolTimeoutSec")[1], kind: "int", min: 1, unit: "秒" },
      { path: "dotBrain.compactTimeoutSec", label: f("compactTimeoutSec")[0], hint: f("compactTimeoutSec")[1], kind: "int", min: 1, unit: "秒" },
      { path: "dotBrain.summaryTimeoutSec", label: f("summaryTimeoutSec")[0], hint: f("summaryTimeoutSec")[1], kind: "int", min: 1, unit: "秒" },
    ],
  },
  {
    title: "Claude",
    fields: [{ path: "dotBrain.reseedMaxChars", label: f("reseedMaxChars")[0], hint: f("reseedMaxChars")[1], kind: "int", min: 1, max: 10_000, unit: "字" }],
  },
];

type CacheTtl = Settings["dotBrain"]["claudeCacheTtl"];

export function BrainSettings() {
  const section = useSettingsSection(BRAIN_KEYS);
  const { settings, form, setForm, patch } = section;
  if (settings.isPending) return <Loading />;
  if (settings.error) return <ErrorBox error={settings.error} />;
  if (!form) return <Loading />;
  const problems = settingsProblems(form, BRAIN_GROUPS);
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!problems.length && Object.keys(patch).length) section.save.mutate(patch);
      }}
    >
      <p className="set-note set-lead">{brainText.settingsDesc}</p>
      <GroupSections groups={BRAIN_GROUPS} form={form} setForm={setForm} />
      <Section title="缓存">
        <FormRows>
          <SelectRow<CacheTtl>
            label={brainText.claudeCacheTtl[0]}
            hint={brainText.claudeCacheTtl[1]}
            value={form.dotBrain.claudeCacheTtl}
            options={(["1h", "5m"] as const).map((v) => ({ value: v, label: brainText.cacheTtl[v] }))}
            onChange={(v) => setForm({ ...form, dotBrain: { ...form.dotBrain, claudeCacheTtl: v } })}
          />
        </FormRows>
      </Section>
      <SaveBar section={section} problems={problems} groups={BRAIN_GROUPS} />
    </form>
  );
}
