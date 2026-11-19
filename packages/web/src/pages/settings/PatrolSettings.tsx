// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 巡检（m2-spec 5.2–5.4、3.3、3.5、8.2）：默认巡检间隔、停滞判定次数、规则检查的阈值、Dot 之间的限频和总闸。
// 默认间隔改了会影响所有没设自己间隔的专业 Dot：和它们模型的缓存有效期不合时，服务端拒绝保存，这里先列出来。
import { useDots } from "../../api/queries.ts";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { cacheTtlMin, patrolIntervalProblem } from "../../lib/patrol.ts";
import { links } from "../../lib/router.ts";
import { PATROL_GROUPS, PATROL_KEYS, patrolDefaultConflicts, settingsProblems } from "./settingsForm.ts";
import { GroupSections, SaveBar, useSettingsSection } from "./SettingFields.tsx";

export function PatrolSettings() {
  const section = useSettingsSection(PATROL_KEYS);
  const dots = useDots();
  const { settings, form, setForm, patch } = section;
  if (settings.isPending) return <Loading />;
  if (settings.error) return <ErrorBox error={settings.error} />;
  if (!form) return <Loading />;
  const interval = form.patrol.intervalMin;
  const list = dots.data?.items ?? [];
  const conflicts = Number.isFinite(interval) ? patrolDefaultConflicts(interval, list, patrolIntervalProblem, settings.data?.patrol.intervalMin) : [];
  const unknownTtl = list.filter((d) => d.role !== "chief" && (d.patrolIntervalMin ?? null) === null && d.model !== null && cacheTtlMin(d.model) === null);
  const problems = [...settingsProblems(form, PATROL_GROUPS), ...conflicts];
  return (
    <form
      className="form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!problems.length && Object.keys(patch).length) section.save.mutate(patch);
      }}
    >
      {unknownTtl.length > 0 && (
        <div className="notice set-lead">
          不确定这些 Dot 的模型缓存多久：{unknownTtl.map((d) => d.name).join("、")}。间隔太长时每次巡检都要重写缓存。
        </div>
      )}
      <GroupSections groups={PATROL_GROUPS} form={form} setForm={setForm} />
      <p className="set-note">
        单个 Dot 的巡检间隔在 <a href={links.settings("dots")}>Dot</a> 分区里设。
      </p>
      <SaveBar section={section} problems={problems} groups={PATROL_GROUPS} />
    </form>
  );
}
