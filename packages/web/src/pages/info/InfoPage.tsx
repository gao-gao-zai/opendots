// SPDX-License-Identifier: GPL-3.0-or-later
// 信息搜集页（m2-spec 8.2，#/info）：左边任务列表（发起的 Dot、模式、状态、用时、花费），可按 Dot、状态筛选；右边详情。
import type { InfoTaskStatus } from "@opendots/contracts";
import { useDots, useInfoTasks } from "../../api/queries.ts";
import { Empty, ErrorBox, Loading } from "../../components/ui.tsx";
import { hrefFor, links, navigate } from "../../lib/router.ts";
import type { InfoFilter, Route } from "../../lib/router.ts";
import { infoTaskStatus } from "../../i18n/zh.ts";
import { InfoDetail } from "./InfoDetail.tsx";
import { InfoTaskRow } from "./InfoBits.tsx";

const STATUSES = Object.keys(infoTaskStatus) as InfoTaskStatus[];

export function InfoPage({ route }: { route: Extract<Route, { page: "info" }> }) {
  const { filter, infoTaskId } = route;
  const tasks = useInfoTasks(filter);
  const dots = useDots();
  const go = (next: InfoFilter) => navigate(hrefFor({ page: "info", infoTaskId, filter: next }));
  // 服务端不认的筛选在本地再过一遍。
  const items = [...(tasks.data?.items ?? [])]
    .filter((t) => (!filter.dotId || t.dotId === filter.dotId) && (!filter.status || t.status === filter.status))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return (
    <div className="split agents">
      <aside className="column side" style={{ padding: 0 }}>
        <div className="column-head">
          <h2>信息搜集</h2>
          <span className="muted small">{items.length}</span>
          <span className="spacer" />
          <a href={links.settings("info")}>设置</a>
        </div>
        <div style={{ display: "grid", gap: 6, padding: 8, borderBottom: "1px solid var(--border)" }}>
          <select aria-label="按 Dot 筛选" value={filter.dotId ?? ""} onChange={(e) => go({ ...filter, dotId: e.target.value || undefined })}>
            <option value="">全部 Dot</option>
            {dots.data?.items.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
          <select aria-label="按状态筛选" value={filter.status ?? ""} onChange={(e) => go({ ...filter, status: e.target.value || undefined })}>
            <option value="">全部状态</option>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {infoTaskStatus[s]}
              </option>
            ))}
          </select>
        </div>
        {tasks.isPending ? (
          <Loading />
        ) : tasks.error ? (
          <div style={{ padding: 8 }}>
            <ErrorBox error={tasks.error} />
          </div>
        ) : items.length === 0 ? (
          <Empty>没有信息搜集任务。Dot 用 info_search 发起，结果投回给它。</Empty>
        ) : (
          <ul className="list">
            {items.map((t) => (
              <InfoTaskRow key={t.id} task={t} showDot selected={t.id === infoTaskId} filter={filter} />
            ))}
          </ul>
        )}
      </aside>
      {infoTaskId ? (
        <InfoDetail key={infoTaskId} infoTaskId={infoTaskId} />
      ) : (
        <section className="column center">
          <Empty>从左边选一个任务</Empty>
        </section>
      )}
    </div>
  );
}
