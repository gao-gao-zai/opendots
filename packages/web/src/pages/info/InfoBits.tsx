// SPDX-License-Identifier: GPL-3.0-or-later
// 信息搜集任务的一行：问题开头，下面一行是模式、发起的 Dot、用时、花费；右边状态和时间（“今天 10:03”）。
// InfoTaskRow 用在信息搜集列表页（lists.css 的 .info-row，和记忆列表一样的一行一条）；
// InfoTaskList 用在 Dot 抽屉、总管抽屉、任务单详情里（Layout.tsx 的 Rows / Row，和抽屉里的任务单、Agent 一样）。
import type { InfoTask } from "@opendots/contracts";
import { Row, Rows } from "../../components/Layout.tsx";
import { DotName } from "../../components/links.tsx";
import { StatusDot } from "../../components/Status.tsx";
import { infoMode, infoTaskStatus, label } from "../../i18n/zh.ts";
import { hrefFor, links } from "../../lib/router.ts";
import type { InfoFilter } from "../../lib/router.ts";
import { When } from "../dots/When.tsx";
import { formatCost, formatDuration, infoDurationMs } from "./info.ts";

/** 问题的开头一行（列表、页标题里用）。 */
export function questionHead(q: string, n = 60): string {
  const one = q.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n)}…` : one;
}

const Sep = () => (
  <span className="req-sep" aria-hidden="true">
    ·
  </span>
);

export function InfoTaskRow({
  task: t,
  showDot = false,
  filter,
}: {
  task: InfoTask;
  showDot?: boolean;
  /** 列表页带着筛选条件跳转（详情页的“返回”回到同样的筛选）。 */
  filter?: InfoFilter;
}) {
  const href = filter ? hrefFor({ page: "info", infoTaskId: t.id, filter }) : links.infoTask(t.id);
  return (
    <a className="info-row" href={href} title={t.question}>
      <span className="info-row-main">
        <span className="info-row-q">{questionHead(t.question)}</span>
        <span className="info-row-sub">
          <span>{label(infoMode, t.mode)}</span>
          {showDot && (
            <>
              <Sep />
              <DotName dotId={t.dotId} />
            </>
          )}
          <Sep />
          <span>用时 {formatDuration(infoDurationMs(t, new Date()))}</span>
          <Sep />
          <span>花费 {formatCost(t.usage?.costUsd)}</span>
        </span>
      </span>
      <span className="info-row-status">
        <StatusDot status={t.status} label={label(infoTaskStatus, t.status)} />
      </span>
      <span className="info-row-time">
        <When iso={t.createdAt} />
      </span>
    </a>
  );
}

/** 抽屉、任务单详情里的信息搜集任务列表。 */
export function InfoTaskList({ tasks, showDot = false }: { tasks: readonly InfoTask[]; showDot?: boolean }) {
  return (
    <Rows label="信息搜集任务">
      {tasks.map((t) => (
        <Row
          key={t.id}
          href={links.infoTask(t.id)}
          icon={t.mode === "web" ? "globe" : "folder"}
          title={questionHead(t.question)}
          titleAttr={t.question}
          sub={
            <>
              {label(infoMode, t.mode)}
              {showDot && (
                <>
                  {" · "}
                  <DotName dotId={t.dotId} />
                </>
              )}
              {` · 用时 ${formatDuration(infoDurationMs(t, new Date()))} · 花费 ${formatCost(t.usage?.costUsd)}`}
            </>
          }
          status={<StatusDot status={t.status} label={label(infoTaskStatus, t.status)} />}
        />
      ))}
    </Rows>
  );
}
