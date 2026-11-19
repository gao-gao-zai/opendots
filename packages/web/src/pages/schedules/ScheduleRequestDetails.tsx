// SPDX-License-Identifier: GPL-3.0-or-later
// 收件箱里 Dot 申请定时任务的卡片内容（m5-spec 7.3、7.6、11.2；标题在卡片的标题行里）：完整的指令、时间的说法、接下来 3 次（任务时区，悬停看这个浏览器的）、
// 错过了怎么办、每次唤醒的粗估花费（标"粗估"），以及 Dot 写的理由（标明是 Dot 写的）。批准、改了再批、拒绝在 RequestCard 里。
// 接下来几次用服务端现在算的（申请放久了，申请时算的可能已经过去）；照申请这样批不了的写原因和下一步，"批准"置灰（审查 F-SC-4）。
import type { Request } from "@opendots/contracts";
import { useSchedulePreview } from "../../api/schedules.ts";
import type { SchedulePreview } from "../../api/schedules.ts";
import { scheduleCatchUp } from "../../i18n/zh.ts";
import { browserTimeZone, estimateLine, formatInZone, scheduleRequestOf } from "./scheduleForm.ts";

/**
 * 按 Dot 现在的上下文问服务端（POST /schedules/preview）：粗估，和现在算的接下来几次。只在申请还待处理时问。
 * 卡片的"批准"按钮也用它（同一个查询）：算不出来（比如一次性的时间已经过去了）时置灰（审查 F-SC-4）。
 */
export function useScheduleRequestPreview(r: Request | null) {
  const spec = r ? scheduleRequestOf(r) : null;
  const pending = r?.status === "pending";
  return useSchedulePreview(pending && spec && r?.dotId ? { dotId: r.dotId, schedule: spec.schedule, timezone: spec.timezone } : null);
}

/** 照申请这样批不了时的说法（算不出来的原因 + 下一步）。还没算出来、算得出来的为 null。 */
export function scheduleRequestBlocked(p: SchedulePreview | undefined): string | null {
  if (!p || p.ok) return null;
  return `照申请这样批不了：${p.reason}。点“改了再批”改一下，或者拒绝。`;
}

/** 接下来几次：服务端现在算的优先；还没算出来时用申请时算的，已经过去的标灰（审查 F-SC-4）。 */
export function upcomingRuns(
  spec: { nextRuns: readonly string[]; nextRunsLocal: readonly string[] },
  p: SchedulePreview | undefined,
  now: Date = new Date(),
): { iso: string | null; local: string; past: boolean }[] {
  if (p?.ok) return p.nextRunsLocal.map((local, i) => ({ iso: p.nextRuns[i] ?? null, local, past: false }));
  return spec.nextRunsLocal.map((local, i) => {
    const iso = spec.nextRuns[i] ?? null;
    return { iso, local, past: iso !== null && Date.parse(iso) <= now.getTime() };
  });
}

function Estimate({ pending, q }: { pending: boolean; q: ReturnType<typeof useSchedulePreview> }) {
  if (!pending) return null;
  const p = q.data;
  if (!p) return <span className="muted">{q.error ? "算不出来" : "正在算…"}</span>;
  if (!p.ok) return <span className="muted">{p.reason}</span>;
  return (
    <span title={p.estimate?.note}>
      {estimateLine(p)}
      {p.estimate && p.estimate.per30DaysUsd !== null && <span className="muted">（粗估，不是账单）</span>}
    </span>
  );
}

export function ScheduleRequestDetails({ r }: { r: Request }) {
  const spec = scheduleRequestOf(r);
  const q = useScheduleRequestPreview(r);
  if (!spec) return <p className="approval-why msg-text">{r.body}</p>;
  const browser = browserTimeZone();
  const pending = r.status === "pending";
  const runs = upcomingRuns(spec, pending ? q.data : undefined);
  const blocked = pending ? scheduleRequestBlocked(q.data) : null;
  return (
    <dl className="kv sch-req">
      <dt>指令</dt>
      <dd className="msg-text">{spec.instruction}</dd>
      <dt>时间</dt>
      <dd>{spec.when || spec.timezone}</dd>
      <dt>接下来</dt>
      <dd>
        {runs.length === 0 ? (
          <span className="muted">不会再到了</span>
        ) : (
          <ol className="sch-req-runs">
            {runs.map(({ iso, local, past }, i) => {
              const mine = iso && browser && browser !== spec.timezone ? formatInZone(iso, browser) : null;
              return (
                <li key={i} className={`num-tab${past ? " muted" : ""}`}>
                  {local}
                  {past ? <span className="muted">（已经过去了）</span> : mine && <span className="muted">（这个浏览器 {mine}）</span>}
                </li>
              );
            })}
          </ol>
        )}
        {blocked && <p className="cv-req-hint is-danger">{blocked}</p>}
      </dd>
      <dt>错过了</dt>
      <dd title={scheduleCatchUp[spec.catchUp][1]}>{scheduleCatchUp[spec.catchUp][0]}</dd>
      <dt>花费</dt>
      <dd>
        <Estimate pending={pending} q={q} />
      </dd>
      <dt>理由</dt>
      <dd className="msg-text">
        {spec.reason || <span className="muted">（没写）</span>}
        <span className="muted small"> · Dot 写的</span>
      </dd>
    </dl>
  );
}
