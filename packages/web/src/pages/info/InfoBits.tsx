// SPDX-License-Identifier: GPL-3.0-or-later
// 信息搜集任务的一行（列表、Dot 右栏、任务单详情共用）：状态、模式、问题开头、发起的 Dot、用时、花费。
import type { InfoTask } from "@opendots/contracts";
import { DotName } from "../../components/links.tsx";
import { StatusBadge, Time } from "../../components/ui.tsx";
import { infoMode, infoTaskStatus, label } from "../../i18n/zh.ts";
import { hrefFor, links } from "../../lib/router.ts";
import type { InfoFilter } from "../../lib/router.ts";
import { formatCost, formatDuration, infoDurationMs } from "./info.ts";

function head(q: string, n = 60): string {
  const one = q.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n)}…` : one;
}

export function InfoTaskRow({
  task: t,
  showDot = false,
  selected = false,
  filter,
}: {
  task: InfoTask;
  showDot?: boolean;
  selected?: boolean;
  /** 列表页带着筛选条件跳转。 */
  filter?: InfoFilter;
}) {
  const href = filter ? hrefFor({ page: "info", infoTaskId: t.id, filter }) : links.infoTask(t.id);
  return (
    <li>
      <a href={href} className={selected ? "active" : undefined}>
        <div className="title">
          <span title={t.question}>{head(t.question)}</span>
        </div>
        <div className="sub">
          <StatusBadge status={t.status} text={label(infoTaskStatus, t.status)} />
          <span>{label(infoMode, t.mode)}</span>
          {showDot && <DotName dotId={t.dotId} />}
          <span>{formatDuration(infoDurationMs(t, new Date()))}</span>
          <span>{formatCost(t.usage?.costUsd)}</span>
          <span className="spacer" />
          <Time iso={t.createdAt} />
        </div>
      </a>
    </li>
  );
}

/** 右栏、任务单详情里的信息搜集任务列表。 */
export function InfoTaskList({ tasks, showDot = false }: { tasks: readonly InfoTask[]; showDot?: boolean }) {
  return (
    <ul className="list card" style={{ padding: 2 }}>
      {tasks.map((t) => (
        <InfoTaskRow key={t.id} task={t} showDot={showDot} />
      ))}
    </ul>
  );
}
