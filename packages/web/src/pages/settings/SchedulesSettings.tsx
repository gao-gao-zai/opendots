// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 定时任务（m5-spec 7.1、11.1，审查 F-SC-1）：settings.schedules 的两项，走 settings.update。
// 最小间隔 15～1440 分钟（默认 60）：每隔一段时间的任务不能比它更密；每个 Dot 最多几个生效中的任务（默认 10）。
// 改小最小间隔不影响已有的任务；改大了，已有的照旧按原来的间隔跑，新建、修改时才按新的核对。
import { SCHEDULE_MIN_INTERVAL_RANGE, type Settings } from "@opendots/contracts";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { links } from "../../lib/router.ts";
import { settingsProblems } from "./settingsForm.ts";
import type { SettingGroup } from "./settingsForm.ts";
import { GroupSections, SaveBar, useSettingsSection } from "./SettingFields.tsx";

export const SCHEDULE_KEYS: readonly (keyof Settings)[] = ["schedules"];

export const SCHEDULE_GROUPS: SettingGroup[] = [
  {
    title: "定时任务",
    hint: "到点把一段指令交给 Dot。改了以后，新建、修改任务时按新的核对；已有的任务照旧。",
    fields: [
      {
        path: "schedules.minIntervalMin",
        label: "最小间隔",
        hint: `“每隔一段时间”的任务最少隔多久，${SCHEDULE_MIN_INTERVAL_RANGE.min}～${SCHEDULE_MIN_INTERVAL_RANGE.max} 分钟。太密会让 Dot 一直被唤醒、花钱`,
        kind: "int",
        min: SCHEDULE_MIN_INTERVAL_RANGE.min,
        max: SCHEDULE_MIN_INTERVAL_RANGE.max,
        unit: "分钟",
      },
      { path: "schedules.maxPerDot", label: "每个 Dot 最多", hint: "生效中的任务（暂停、删掉的不算）", kind: "int", min: 1, unit: "个" },
    ],
  },
];

export function SchedulesSettings() {
  const section = useSettingsSection(SCHEDULE_KEYS);
  const { settings, form, setForm, patch } = section;
  if (settings.isPending) return <Loading />;
  if (settings.error) return <ErrorBox error={settings.error} />;
  if (!form) return <Loading />;
  const problems = settingsProblems(form, SCHEDULE_GROUPS);
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!problems.length && Object.keys(patch).length) section.save.mutate(patch);
      }}
    >
      <GroupSections groups={SCHEDULE_GROUPS} form={form} setForm={setForm} />
      <p className="set-note">
        任务本身在 <a href={links.schedules()}>定时任务</a> 页里建和改。
      </p>
      <SaveBar section={section} problems={problems} groups={SCHEDULE_GROUPS} />
    </form>
  );
}
