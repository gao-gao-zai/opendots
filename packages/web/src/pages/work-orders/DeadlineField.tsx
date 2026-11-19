// SPDX-License-Identifier: GPL-3.0-or-later
// 任务单截止时间的表单字段（m5-spec 6.7、11.2）：不设 / 到某个时间 / 多长时间；下面一行写换算出来的截止时间（这个浏览器的时区）。
// 提交时用 deadline.ts 的 deadlineValue(f, 提交那一刻) 换成带时区的截止时间。
// 现在还没有地方用它：网页没有新建任务单的入口（work_order.create 只有 Dot 能发），也没有改截止时间的命令；接口补上后放进新建表单。
import type { IntervalUnit } from "../schedules/scheduleForm.ts";
import { UNIT_TEXT } from "../schedules/scheduleForm.ts";
import { Segmented } from "../../components/Controls.tsx";
import { FieldRow, NumberInput } from "../../components/fields.tsx";
import { DEADLINE_MODE_TEXT, deadlineIssue, deadlinePreview } from "./deadline.ts";
import type { DeadlineFormState, DeadlineMode } from "./deadline.ts";

const MODES: readonly DeadlineMode[] = ["none", "at", "within"];
const UNITS: readonly IntervalUnit[] = ["minutes", "hours", "days"];

export function DeadlineField({ value: f, onChange, now }: { value: DeadlineFormState; onChange: (next: DeadlineFormState) => void; now: Date }) {
  const update = (patch: Partial<DeadlineFormState>) => onChange({ ...f, ...patch });
  const issue = deadlineIssue(f, now);
  const preview = deadlinePreview(f, now);
  return (
    <>
      <FieldRow label="截止时间" hint="到了只提醒你和 Dot 一次，任务单不作废">
        <Segmented<DeadlineMode> label="截止时间的写法" value={f.mode} onChange={(mode) => update({ mode })} options={MODES.map((m) => ({ value: m, label: DEADLINE_MODE_TEXT[m] }))} />
      </FieldRow>
      {f.mode === "at" && (
        <FieldRow label="日期和时间" hint="按这个浏览器的时区" error={issue ?? undefined}>
          <input className="input" type="datetime-local" aria-label="截止的日期和时间" value={f.at} onChange={(e) => update({ at: e.target.value.slice(0, 16) })} />
        </FieldRow>
      )}
      {f.mode === "within" && (
        <FieldRow label="多长时间" hint="从提交时算，提交时换成截止时间" error={issue ?? undefined}>
          <span className="sch-every">
            <NumberInput value={f.amount} onChange={(amount) => update({ amount })} min={1} step={1} ariaLabel="多长时间" invalid={!!issue} />
            <select className="select" aria-label="单位" value={f.unit} onChange={(e) => update({ unit: e.target.value as IntervalUnit })}>
              {UNITS.map((u) => (
                <option key={u} value={u}>
                  {UNIT_TEXT[u]}
                </option>
              ))}
            </select>
          </span>
        </FieldRow>
      )}
      {f.mode !== "none" && preview && <p className="set-note wo-deadline-preview">{preview}</p>}
    </>
  );
}
