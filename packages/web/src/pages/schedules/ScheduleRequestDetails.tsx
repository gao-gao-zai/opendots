// SPDX-License-Identifier: GPL-3.0-or-later
// 收件箱里 Dot 申请定时任务的卡片内容（m5-spec 7.3、7.6、11.2）：完整的指令、时间的说法、接下来 3 次（任务时区，悬停看这个浏览器的）、
// 错过了怎么办、每次唤醒的粗估花费（标"粗估"），以及 Dot 写的理由（标明是 Dot 写的）。批准、改了再批、拒绝在 RequestCard 里。
import type { Request } from "@opendots/contracts";
import { useSchedulePreview } from "../../api/schedules.ts";
import { scheduleCatchUp } from "../../i18n/zh.ts";
import { browserTimeZone, estimateLine, formatInZone, scheduleRequestOf } from "./scheduleForm.ts";

/** 粗估：按 Dot 现在的上下文问服务端（POST /schedules/preview）。只在申请还待处理时问。 */
function Estimate({ r }: { r: Request }) {
  const spec = scheduleRequestOf(r);
  const pending = r.status === "pending";
  const q = useSchedulePreview(pending && spec && r.dotId ? { dotId: r.dotId, schedule: spec.schedule, timezone: spec.timezone } : null);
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
  if (!spec) return <p className="approval-why msg-text">{r.body}</p>;
  const browser = browserTimeZone();
  return (
    <dl className="kv sch-req">
      <dt>标题</dt>
      <dd>{spec.title}</dd>
      <dt>指令</dt>
      <dd className="msg-text">{spec.instruction}</dd>
      <dt>时间</dt>
      <dd>{spec.when || spec.timezone}</dd>
      <dt>接下来</dt>
      <dd>
        {spec.nextRunsLocal.length === 0 ? (
          <span className="muted">不会再到了</span>
        ) : (
          <ol className="sch-req-runs">
            {spec.nextRunsLocal.map((local, i) => {
              const iso = spec.nextRuns[i];
              const mine = iso && browser && browser !== spec.timezone ? formatInZone(iso, browser) : null;
              return (
                <li key={i} className="num-tab">
                  {local}
                  {mine && <span className="muted">（这个浏览器 {mine}）</span>}
                </li>
              );
            })}
          </ol>
        )}
      </dd>
      <dt>错过了</dt>
      <dd title={scheduleCatchUp[spec.catchUp][1]}>{scheduleCatchUp[spec.catchUp][0]}</dd>
      <dt>花费</dt>
      <dd>
        <Estimate r={r} />
      </dd>
      <dt>理由</dt>
      <dd className="msg-text">
        {spec.reason || <span className="muted">（没写）</span>}
        <span className="muted small"> · Dot 写的</span>
      </dd>
    </dl>
  );
}
