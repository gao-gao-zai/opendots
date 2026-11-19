// SPDX-License-Identifier: GPL-3.0-or-later
// 定时任务页（m5-spec 7、11.2，#/schedules）：一栏 960 宽的列表（标题、Dot、时间的说法、下一次、错过几次、来历），可按 Dot 筛选；
// #/schedules/new 新建（?dot= 预选 Dot；?request= 是"改了再批"，照 Dot 的申请预填），#/schedules/<编号> 看一个、暂停 / 恢复 / 删除、改。
// 下一次写任务时区的本地时间（服务端算的 nextRunLocal），悬停看这个浏览器的时间。经外部程序建的、改的标"经「名字」"。
import { useState } from "react";
import type { ScheduledTask } from "@opendots/contracts";
import { commands, useCommand } from "../../api/commands.ts";
import { qk } from "../../api/keys.ts";
import { useDots, useRequests } from "../../api/queries.ts";
import { useSchedules } from "../../api/schedules.ts";
import type { ScheduleRow } from "../../api/schedules.ts";
import { Button, ButtonLink } from "../../components/Button.tsx";
import { ConfirmDialog } from "../../components/Dialog.tsx";
import { ConversationLayout, EmptyState, ListLayout, Row, Rows, TopbarTitle } from "../../components/Layout.tsx";
import { DotLink } from "../../components/links.tsx";
import { StatusDot } from "../../components/Status.tsx";
import { ViaToken } from "../../components/ViaClient.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { label, scheduleCatchUp, scheduleStatus } from "../../i18n/zh.ts";
import { hrefFor, links, navigate } from "../../lib/router.ts";
import type { Route, ScheduleFilter } from "../../lib/router.ts";
import { sortDots } from "../dots/DotsPage.tsx";
import { DayTime, SumCell } from "../work-orders/WorkOrderBits.tsx";
import { ScheduleForm, newScheduleForm } from "./ScheduleForm.tsx";
import { EMPTY_SCHEDULE_FORM, browserTimeZone, formFromRequest, formFromTask, formatInZone, missedDotHint, missedText, scheduleOriginText, scheduleRequestOf, viaWords } from "./scheduleForm.ts";

type Page = Extract<Route, { page: "schedules" }>;

function statusKind(s: ScheduledTask["status"]): "run" | "wait" | "idle" {
  return s === "active" ? "run" : s === "paused" ? "wait" : "idle";
}

/** 下一次：任务时区的本地时间，悬停看这个浏览器的。 */
function NextRun({ t }: { t: Pick<ScheduleRow, "status" | "nextRunAt" | "nextRunLocal" | "timezone"> }) {
  if (t.status !== "active" || !t.nextRunAt || !t.nextRunLocal) return null;
  const browser = browserTimeZone();
  return (
    <span title={browser && browser !== t.timezone ? `这个浏览器（${browser}）：${formatInZone(t.nextRunAt, browser)}` : undefined}>
      {t.nextRunLocal}（{t.timezone}）
    </span>
  );
}

/**
 * 列表一行的小字。"下一次"是任务时区的本地时间：任务时区和这个浏览器的不一样时附上时区，免得当成本地时间读（审查 F-SC-8）。
 */
export function rowSub(t: ScheduleRow, dotName: string | null, browser: string | null = browserTimeZone()): string {
  const tz = browser && browser !== t.timezone ? `（${t.timezone}）` : "";
  return [
    dotName,
    t.describe,
    t.status === "active" && t.nextRunLocal ? `下一次 ${t.nextRunLocal}${tz}` : null,
    t.missedCount > 0 ? `错过 ${t.missedCount} 次` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

function ScheduleList({ filter }: { filter: ScheduleFilter }) {
  const q = useSchedules(filter.dotId ? { dotId: filter.dotId } : {});
  const dots = useDots();
  const nameOf = (id: string) => dots.data?.items.find((d) => d.id === id)?.name ?? null;
  const go = (next: ScheduleFilter) => navigate(hrefFor({ page: "schedules", scheduleId: null, filter: next }));
  const items = [...(q.data?.items ?? [])].filter((t) => t.status !== "deleted" && (!filter.dotId || t.dotId === filter.dotId));
  // 生效中的在前，然后暂停的、结束的；同类按下一次、再按建的时间
  const order = { active: 0, paused: 1, ended: 2, deleted: 3 } as const;
  items.sort((a, b) => order[a.status] - order[b.status] || (a.nextRunAt ?? "~").localeCompare(b.nextRunAt ?? "~") || b.createdAt.localeCompare(a.createdAt));
  return (
    <ListLayout
      title="定时任务"
      actions={
        <ButtonLink variant="primary" icon="plus" href={links.newSchedule(filter)}>
          新建定时任务
        </ButtonLink>
      }
    >
      <div className="toolbar">
        <select className="filter" aria-label="按 Dot 筛选" value={filter.dotId ?? ""} onChange={(e) => go({ dotId: e.target.value || undefined })}>
          <option value="">全部 Dot</option>
          {sortDots(dots.data?.items ?? []).map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}
            </option>
          ))}
        </select>
        {q.data && <span className="push info-total">{items.filter((t) => t.status === "active").length} 个生效中</span>}
      </div>
      <p className="page-note">
        到点时平台把指令原样投给 Dot，Dot 在跑就并进下一批，暂停着就等它恢复；同一个任务没送达的只留最新一条。Dot 可以申请（在收件箱里等你批准），也可以你直接建。
        平台没在运行时错过的，起来后按“错过了怎么办”补跑一次或跳过。
      </p>
      {q.isPending ? (
        <Loading />
      ) : q.error ? (
        <ErrorBox error={q.error} />
      ) : items.length === 0 ? (
        <EmptyState icon="clock" title={filter.dotId ? "这个 Dot 还没有定时任务" : "还没有定时任务"}>
          可以<a className="link" href={links.newSchedule(filter)}>新建一个</a>，或者等 Dot 申请。
        </EmptyState>
      ) : (
        <Rows label="定时任务">
          {items.map((t) => (
            <Row
              key={t.id}
              href={links.schedule(t.id, filter)}
              icon="clock"
              title={
                <>
                  {t.title}
                  {t.viaTokenId && (
                    <>
                      {" "}
                      <ViaToken tokenId={t.viaTokenId} {...viaWords(t)} />
                    </>
                  )}
                </>
              }
              titleAttr={t.instruction}
              sub={rowSub(t, nameOf(t.dotId))}
              status={<StatusDot kind={statusKind(t.status)} label={label(scheduleStatus, t.status)} />}
              chevron
            />
          ))}
        </Rows>
      )}
    </ListLayout>
  );
}

/** 一个定时任务：概况、暂停 / 恢复 / 删除、改。 */
function ScheduleDetail({ scheduleId, filter }: { scheduleId: string; filter: ScheduleFilter }) {
  const q = useSchedules({});
  const t = q.data?.items.find((x) => x.id === scheduleId) ?? null;
  const [deleting, setDeleting] = useState(false);
  const invalidate = () => [qk.schedules()];
  const pause = useCommand(() => commands.schedulePause(scheduleId), { invalidate });
  const resume = useCommand(() => commands.scheduleResume(scheduleId), { invalidate });
  const del = useCommand(() => commands.scheduleDelete(scheduleId), { invalidate, onSuccess: () => navigate(links.schedules(filter)) });
  const back = links.schedules(filter);
  const loading = !t && q.isPending;
  const missed = t ? missedText(t) : null;
  // 错过的时候 Dot 正收不到（暂停、出错、上下文满）：提示去恢复（审查 F-SC-2）
  const dots = useDots();
  const dotStatus = t ? dots.data?.items.find((d) => d.id === t.dotId)?.status : null;
  const dotHint = missed ? missedDotHint(dotStatus) : null;
  return (
    <ConversationLayout
      variant="page"
      title={
        <TopbarTitle crumb={{ href: back, label: "定时任务" }} status={t && <StatusDot kind={statusKind(t.status)} label={label(scheduleStatus, t.status)} />}>
          {t?.title ?? ""}
        </TopbarTitle>
      }
    >
      {loading ? (
        <Loading />
      ) : !t ? (
        <>
          <ErrorBox error={q.error} />
          <div className="notice">没有这个定时任务（可能已经删了）。<a href={back}>回到列表</a></div>
        </>
      ) : (
        <div className="sch-detail">
          <dl className="card aw-sum">
            <SumCell k="Dot">
              <DotLink dotId={t.dotId} />
            </SumCell>
            <SumCell k="时间">{t.describe}</SumCell>
            <SumCell k="下一次">{t.status === "active" ? <NextRun t={t} /> : <span className="muted">{t.status === "paused" ? "暂停着" : "不再触发"}</span>}</SumCell>
            <SumCell k="上次">{t.lastFiredAt ? <DayTime iso={t.lastFiredAt} /> : <span className="muted">还没触发过</span>}</SumCell>
            <SumCell k="触发">{`${t.firedCount} 次`}</SumCell>
            <SumCell k="错过了" title={scheduleCatchUp[t.catchUp][1]}>
              {scheduleCatchUp[t.catchUp][0]}
              {t.missedCount > 0 && <span className="muted">· 错过 {t.missedCount} 次</span>}
            </SumCell>
          </dl>
          <p className="set-note">
            {scheduleOriginText(t)}
            {t.viaTokenId && (
              <>
                {"；"}
                <ViaToken tokenId={t.viaTokenId} {...viaWords(t)} />
              </>
            )}
            。
          </p>
          {missed && (
            <div className="notice">
              {missed}。
              {dotHint && t && (
                <>
                  {dotHint}：<a href={links.dot(t.dotId)}>去 Dot 页</a>。
                </>
              )}
            </div>
          )}
          {t.status !== "deleted" && (
            <div className="actions-row sch-actions">
              {t.status === "active" && (
                <Button disabled={pause.isPending} onClick={() => pause.mutate()} icon="pause">
                  暂停
                </Button>
              )}
              {t.status === "paused" && (
                <Button variant="primary" disabled={resume.isPending} onClick={() => resume.mutate()}>
                  恢复
                </Button>
              )}
              <Button variant="danger" onClick={() => setDeleting(true)} icon="trash">
                删除
              </Button>
              {t.status === "ended" && <span className="muted small">已经结束；改了时间、以后还会到的，保存后重新生效。</span>}
            </div>
          )}
          <ErrorBox error={pause.error ?? resume.error} />
          {t.status !== "deleted" && (
            <ScheduleForm key={t.id} mode={{ kind: "edit", task: t }} initial={formFromTask(t)} cancelHref={back} />
          )}
          <ConfirmDialog
            open={deleting}
            title={`删除定时任务「${t.title}」？`}
            confirmLabel="删除"
            pending={del.isPending}
            error={del.error}
            onConfirm={() => del.mutate()}
            onCancel={() => setDeleting(false)}
          >
            删除后不再触发；已经投给 Dot、还没送达的那一条也撤掉。Dot 会收到一条说明。
          </ConfirmDialog>
        </div>
      )}
    </ConversationLayout>
  );
}

/** 新建，或者"改了再批"（照申请预填）。 */
function ScheduleNew({ filter, requestId }: { filter: ScheduleFilter; requestId?: string }) {
  const requests = useRequests("pending");
  const back = requestId ? links.inbox() : links.schedules(filter);
  const r = requestId ? (requests.data?.items.find((x) => x.id === requestId && x.kind === "schedule_request") ?? null) : null;
  const spec = r ? scheduleRequestOf(r) : null;
  const initial = r ? formFromRequest(r) : null;
  const title = requestId ? "改了再批" : "新建定时任务";
  const onDone = (id: string | null) => navigate(id ? links.schedule(id, filter) : links.schedules(filter));
  return (
    <ConversationLayout variant="page" title={<TopbarTitle crumb={{ href: links.schedules(filter), label: "定时任务" }}>{title}</TopbarTitle>}>
      {requestId ? (
        requests.isPending ? (
          <Loading />
        ) : !r || !spec || !initial ? (
          <div className="notice">这条申请已经处理过或者不在了。<a href={back}>回到收件箱</a></div>
        ) : (
          <ScheduleForm mode={{ kind: "approve", requestId: r.id, spec }} initial={initial} cancelHref={back} onDone={onDone} />
        )
      ) : (
        <ScheduleForm mode={{ kind: "create" }} initial={newScheduleForm(filter.dotId, EMPTY_SCHEDULE_FORM)} cancelHref={back} onDone={onDone} />
      )}
    </ConversationLayout>
  );
}

export function SchedulesPage({ route }: { route: Page }) {
  if (route.creating) return <ScheduleNew filter={route.filter} requestId={route.requestId} />;
  if (route.scheduleId) return <ScheduleDetail key={route.scheduleId} scheduleId={route.scheduleId} filter={route.filter} />;
  return <ScheduleList filter={route.filter} />;
}
