// SPDX-License-Identifier: GPL-3.0-or-later
// 定时任务的表单（m5-spec 7.1～7.3、7.6、11.2）：新建（你直接建）、改（schedule.update，只带改过的）、"改了再批"（照 Dot 的申请预填，
// 提交带 fromRequestId 的 schedule.create，只带你改过的 edits）。时间构造器三选一：一次、每隔一段时间、每天几点（可选星期几）。
// 下面是预览（POST /schedules/preview）：时间的说法、接下来 3 次（任务时区一列、这个浏览器的时区一列）、30 天几次和粗估花费。
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import type { ScheduledTask } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useDots, useSettings } from "../../api/queries.ts";
import { useSchedulePreview } from "../../api/schedules.ts";
import type { PreviewInput } from "../../api/schedules.ts";
import { Button } from "../../components/Button.tsx";
import { Segmented } from "../../components/Controls.tsx";
import { FieldRow, FormRows, NumberInput, PickRow, TextAreaRow, TextRow } from "../../components/fields.tsx";
import { Section } from "../../components/Layout.tsx";
import { ErrorBox } from "../../components/ui.tsx";
import { links } from "../../lib/router.ts";
import { WEEKDAY_SHORT, scheduleCatchUp, scheduleKind } from "../../i18n/zh.ts";
import { sortDots } from "../dots/DotsPage.tsx";
import { CreateFooter, useSubmitAttempt } from "../settings/SettingFields.tsx";
import {
  INSTRUCTION_MAX,
  MAX_DAILY_TIMES,
  TITLE_MAX,
  UNIT_TEXT,
  approveEdits,
  browserTimeZone,
  estimateLine,
  formatInZone,
  scheduleCreateBody,
  scheduleFormIssues,
  scheduleInputOf,
  scheduleUpdateBody,
  syncEditForm,
} from "./scheduleForm.ts";
import type { IntervalUnit, ScheduleFormState, ScheduleKind, ScheduleRequestSpec } from "./scheduleForm.ts";

const KINDS: ScheduleKind[] = ["once", "interval", "daily"];
const UNITS: IntervalUnit[] = ["minutes", "hours", "days"];
const WORKDAYS = [1, 2, 3, 4, 5];

/** 输入停下来一会儿再算预览，不是每敲一个字就请求一次。 */
function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const h = window.setTimeout(() => setV(value), ms);
    return () => window.clearTimeout(h);
  }, [JSON.stringify(value), ms]);
  return v;
}

/** 时间构造器：三选一，每种几个框。 */
export function TimeBuilder({
  f,
  update,
  minIntervalMin,
  error,
}: {
  f: ScheduleFormState;
  update: (p: Partial<ScheduleFormState>) => void;
  minIntervalMin: number;
  error?: string;
}) {
  const setTime = (i: number, v: string) => update({ times: f.times.map((t, j) => (j === i ? v : t)) });
  const toggleDay = (w: number, on: boolean) => update({ weekdays: on ? [...f.weekdays, w].sort((a, b) => a - b) : f.weekdays.filter((x) => x !== w) });
  return (
    <>
      <FieldRow label="什么时候" hint="不用 cron：一次、每隔一段时间、每天几点三种写法" error={error}>
        <Segmented<ScheduleKind> label="时间的写法" value={f.kind} onChange={(kind) => update({ kind })} options={KINDS.map((k) => ({ value: k, label: scheduleKind[k] }))} />
      </FieldRow>
      {f.kind === "once" && (
        <FieldRow label="日期和时间" hint="按下面的时区解释">
          <input className="input" type="datetime-local" aria-label="日期和时间" value={f.onceAt} onChange={(e) => update({ onceAt: e.target.value.slice(0, 16) })} />
        </FieldRow>
      )}
      {f.kind === "interval" && (
        <FieldRow
          label="每隔"
          hint={
            <>
              最少 {minIntervalMin} 分钟（在设置的<a href={links.settings("schedules")}>定时任务</a>里可以改）。按经过的时间算，不管夏令时
            </>
          }
        >
          <span className="sch-every">
            <NumberInput value={f.everyValue} onChange={(everyValue) => update({ everyValue })} min={1} step={1} ariaLabel="每隔多久" />
            <select className="select" aria-label="单位" value={f.everyUnit} onChange={(e) => update({ everyUnit: e.target.value as IntervalUnit })}>
              {UNITS.map((u) => (
                <option key={u} value={u}>
                  {UNIT_TEXT[u]}
                </option>
              ))}
            </select>
          </span>
        </FieldRow>
      )}
      {f.kind === "daily" && (
        <>
          <FieldRow label="几点" hint={`最多 ${MAX_DAILY_TIMES} 个时刻，按下面的时区`}>
            <span className="sch-times">
              {f.times.map((t, i) => (
                <span key={i} className="sch-time">
                  <input className="input" type="time" aria-label={`第 ${i + 1} 个时刻`} value={t} onChange={(e) => setTime(i, e.target.value)} />
                  {f.times.length > 1 && (
                    <button type="button" className="link small" onClick={() => update({ times: f.times.filter((_, j) => j !== i) })}>
                      去掉
                    </button>
                  )}
                </span>
              ))}
              {f.times.length < MAX_DAILY_TIMES && (
                <button type="button" className="link small" onClick={() => update({ times: [...f.times, "18:00"] })}>
                  加一个时刻
                </button>
              )}
            </span>
          </FieldRow>
          <FieldRow label="星期几" hint="都不勾是每天">
            <span className="sch-days" role="group" aria-label="星期几">
              {[1, 2, 3, 4, 5, 6, 7].map((w) => (
                <label key={w} className={`sch-day${f.weekdays.includes(w) ? " is-on" : ""}`}>
                  <input type="checkbox" checked={f.weekdays.includes(w)} onChange={(e) => toggleDay(w, e.target.checked)} />
                  {WEEKDAY_SHORT[w]}
                </label>
              ))}
              <button type="button" className="link small" onClick={() => update({ weekdays: WORKDAYS })}>
                工作日
              </button>
              <button type="button" className="link small" onClick={() => update({ weekdays: [] })}>
                每天
              </button>
            </span>
          </FieldRow>
        </>
      )}
    </>
  );
}

/** 预览：接下来 3 次（任务时区、这个浏览器的时区两列）、30 天几次、粗估花费。没填好时不算。 */
export function SchedulePreviewView({ input }: { input: PreviewInput | null }) {
  const debounced = useDebounced(input, 400);
  const q = useSchedulePreview(debounced);
  const browser = browserTimeZone();
  if (!input) return <p className="set-note">把时间填好后，这里列出接下来 3 次。</p>;
  const p = q.data;
  if (!p) return q.error ? <ErrorBox error={q.error} /> : <p className="set-note">正在算接下来几次…</p>;
  if (!p.ok) return <div className="notice danger">{p.reason}</div>;
  return (
    <div className="sch-preview">
      <p className="sch-describe">
        {p.describe}
        <span className="muted">（{p.runsPer30Days > 0 ? estimateLine(p) : "30 天内不会再到"}）</span>
      </p>
      {p.nextRuns.length === 0 ? (
        <p className="set-note">这个时间以后不会再到了。</p>
      ) : (
        <table className="sch-runs">
          <thead>
            <tr>
              <th scope="col">接下来</th>
              <th scope="col">任务的时区（{p.timezone}）</th>
              <th scope="col">这个浏览器（{browser ?? "本地"}）</th>
            </tr>
          </thead>
          <tbody>
            {p.nextRuns.map((iso, i) => (
              <tr key={iso}>
                <td>第 {i + 1} 次</td>
                <td className="num-tab">{p.nextRunsLocal[i] ?? "—"}</td>
                <td className="num-tab">{formatInZone(iso, browser ?? undefined)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {p.estimate && <p className="set-note">{p.estimate.note}</p>}
      <p className="set-note">两次唤醒隔得久，Dot 的缓存多半已经过期，每次唤醒要重写整个上下文的缓存，花费不小；能合并的任务合并，间隔最好 ≥ 1 小时。</p>
    </div>
  );
}

type Mode = { kind: "create" } | { kind: "edit"; task: ScheduledTask } | { kind: "approve"; requestId: string; spec: ScheduleRequestSpec };

/** 改的时候任务在别处被改了（审查 F-SC-5）。 */
export const STALE_EDIT_NOTE =
  "这个任务刚在别处被改过（标题、指令或时间）。保存的话以表单里的为准，会盖掉那边的改动；要看现在的样子就点“重新载入”，你没保存的改动会丢掉。";

/** 改了 Dot 写的指令（审查 F-SC-6）。 */
export const DOT_INSTRUCTION_EDIT_NOTE = "改了指令以后，这条指令算你写的：到点时以你的名义投给 Dot，Dot 不能自己撤销。";

/** 新建、改、改了再批共用的表单。onDone 收到新建或改的定时任务编号（批准时服务端返回的）。 */
export function ScheduleForm({ mode, initial, cancelHref, onDone }: { mode: Mode; initial: ScheduleFormState; cancelHref: string; onDone?: (scheduleId: string | null) => void }) {
  const [f, setF] = useState(initial);
  // 改的时候任务在别处变了（审查 F-SC-5）：表单不再随 seq 重新挂载。服务端的值变了而你没改过的，换成新的；
  // 你改过的不动，提示一句，给"重新载入"。只是到点触发了（表单里的几项没变）的什么都不做。
  const [base, setBase] = useState(initial);
  const [seen, setSeen] = useState(() => JSON.stringify(initial));
  const [stale, setStale] = useState(false);
  const initialKey = JSON.stringify(initial);
  if (mode.kind === "edit" && seen !== initialKey) {
    const next = syncEditForm({ f, base, seen, stale }, initial);
    setSeen(next.seen);
    setStale(next.stale);
    if (next.f !== f) setF(next.f);
    if (next.base !== base) setBase(next.base);
  }
  const reload = () => {
    setF(initial);
    setBase(initial);
    setStale(false);
  };
  const settings = useSettings();
  const dots = useDots();
  const minInterval = settings.data?.schedules?.minIntervalMin ?? 60;
  const update = (p: Partial<ScheduleFormState>) => setF((x) => ({ ...x, ...p }));
  const issues = scheduleFormIssues(f, minInterval);
  const attempt = useSubmitAttempt(issues);
  const done = (res: { result?: unknown }) => {
    const r = res.result as { scheduleId?: unknown } | null | undefined;
    onDone?.(typeof r?.scheduleId === "string" ? r.scheduleId : null);
  };
  const invalidate = () => [qk.schedules(), qk.requests({ status: "pending" })];
  const create = useCommand(() => commands.scheduleCreate(scheduleCreateBody(f)!), { invalidate, onSuccess: done });
  const save = useCommand(
    (v: { task: ScheduledTask; form: ScheduleFormState }) => commands.scheduleUpdate(v.task.id, scheduleUpdateBody(v.task, v.form) ?? {}),
    {
      invalidate,
      onSuccess: (res, v) => {
        // 存下的就是新的基准：服务端回来的新值和它一样，不算"在别处被改过"
        setBase(v.form);
        setStale(false);
        done(res);
      },
    },
  );
  const approve = useCommand((m: { requestId: string; spec: ScheduleRequestSpec }) => commands.scheduleApprove(m.requestId, approveEdits(m.spec, f)), {
    invalidate,
    onSuccess: done,
  });
  const pending = create.isPending || save.isPending || approve.isPending;
  const unchanged = mode.kind === "edit" && scheduleUpdateBody(mode.task, f) === null;
  const instructionEdited = mode.kind === "approve" && f.instruction !== mode.spec.instruction;
  // 改 Dot 写的任务的指令：保存后算你写的，Dot 不能自己撤销（core 的 schedule.update 把 author 改成 user，审查 F-SC-6）
  const dotInstructionEdited = mode.kind === "edit" && mode.task.author === "dot" && f.instruction !== mode.task.instruction;
  const schedule = scheduleInputOf(f);
  const preview: PreviewInput | null = schedule ? { schedule, ...(f.dotId ? { dotId: f.dotId } : {}), ...(f.timezone.trim() ? { timezone: f.timezone.trim() } : {}) } : null;
  const browser = browserTimeZone();
  const dotName = dots.data?.items.find((d) => d.id === f.dotId)?.name ?? f.dotId;
  const submitLabel = mode.kind === "create" ? "建好" : mode.kind === "edit" ? "保存" : "批准";

  let lead: ReactNode = null;
  if (mode.kind === "approve")
    lead = (
      <div className="notice info">
        「{dotName}」申请的定时任务，照申请预填好了。改了再批：只带你改过的项；改了指令的，之后到点时这条指令算你写的，Dot 不能自己撤销。
        {mode.spec.reason && <div className="msg-text">它的理由（Dot 写的）：{mode.spec.reason}</div>}
      </div>
    );

  return (
    <form
      className="form set-form sch-form"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (!attempt.check(e.currentTarget) || pending) return;
        if (mode.kind === "create") create.mutate();
        else if (mode.kind === "edit") {
          if (!unchanged) save.mutate({ task: mode.task, form: f });
        } else approve.mutate({ requestId: mode.requestId, spec: mode.spec });
      }}
    >
      {lead}
      {stale && (
        <div className="notice info">
          {STALE_EDIT_NOTE}{" "}
          <Button size="sm" viewOnly onClick={reload}>
            重新载入
          </Button>
        </div>
      )}
      <Section title="做什么">
        <FormRows>
          {mode.kind === "create" ? (
            <FieldRow label="交给哪个 Dot" hint="到点时把指令投给它" error={attempt.errorOf("dotId")}>
              <select className="select" aria-label="交给哪个 Dot" aria-invalid={attempt.errorOf("dotId") ? true : undefined} value={f.dotId} onChange={(e) => update({ dotId: e.target.value })}>
                <option value="">选一个 Dot</option>
                {sortDots(dots.data?.items ?? []).map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
            </FieldRow>
          ) : (
            <FieldRow label="Dot">
              <span className="dot-form-value">{dotName}</span>
            </FieldRow>
          )}
          <TextRow label="标题" hint={`一行，最多 ${TITLE_MAX} 字`} value={f.title} maxLength={TITLE_MAX} onChange={(title) => update({ title })} error={attempt.errorOf("title")} wide />
          <TextAreaRow
            label="指令"
            hint={`到点时原样投给 Dot，最多 ${INSTRUCTION_MAX} 字`}
            rows={4}
            value={f.instruction}
            onChange={(instruction) => update({ instruction })}
            error={attempt.errorOf("instruction")}
          />
          {instructionEdited && <p className="set-note">你改了指令：批准后这条指令算你写的。</p>}
          {dotInstructionEdited && <p className="set-note">{DOT_INSTRUCTION_EDIT_NOTE}</p>}
        </FormRows>
      </Section>
      <Section title="什么时候">
        <FormRows>
          <TimeBuilder f={f} update={update} minIntervalMin={minInterval} error={attempt.errorOf("time")} />
          <TextRow
            label="时区"
            hint={
              <>
                IANA 时区名，比如 Asia/Shanghai；不填用平台的时区。
                {browser && f.timezone !== browser && (
                  <>
                    {" "}
                    <button type="button" className="link" onClick={() => update({ timezone: browser })}>
                      用这个浏览器的（{browser}）
                    </button>
                  </>
                )}
              </>
            }
            mono
            value={f.timezone}
            placeholder="平台的时区"
            onChange={(timezone) => update({ timezone })}
          />
          <div role="radiogroup" aria-label="错过了怎么办" className="set-radios">
            {(["once", "skip"] as const).map((c) => (
              <PickRow key={c} type="radio" name="catchUp" label={`错过了：${scheduleCatchUp[c][0]}`} hint={scheduleCatchUp[c][1]} checked={f.catchUp === c} onChange={() => update({ catchUp: c })} />
            ))}
          </div>
        </FormRows>
      </Section>
      <Section title="接下来几次">
        <SchedulePreviewView input={preview} />
      </Section>
      {mode.kind === "edit" ? (
        <div className="set-form-foot">
          <ErrorBox error={save.error} />
          <div className="actions-row">
            <Button variant="primary" type="submit" disabled={pending || unchanged}>
              {save.isPending ? "正在保存…" : submitLabel}
            </Button>
            <span className="set-form-note" role="status">
              {attempt.note ?? (unchanged ? "还没有改动" : null)}
            </span>
          </div>
        </div>
      ) : (
        <CreateFooter submitLabel={submitLabel} pending={pending} cancelHref={cancelHref} note={attempt.note} error={create.error ?? approve.error} />
      )}
    </form>
  );
}

/** 新建时的空表单：从 Dot 详情点进来的预选那个 Dot。 */
export function newScheduleForm(dotId: string | undefined, base: ScheduleFormState): ScheduleFormState {
  return { ...base, dotId: dotId ?? "" };
}
