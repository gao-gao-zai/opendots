// SPDX-License-Identifier: GPL-3.0-or-later
// 信息搜集页（m2-spec 8.2，#/info）：一栏 960 宽的任务列表（问题、模式、发起的 Dot、用时、花费、状态），可按 Dot、状态筛选。
// 点一条进详情页（#/info/<编号>，InfoDetail.tsx），详情里有好几张审计用的表格，放不进 400 宽的抽屉。
// 设计样稿 v2 没画这一页，照任务单、记忆列表的写法：页标题、筛选一行、说明、一行一条。
import type { InfoTaskStatus } from "@opendots/contracts";
import { useDots, useInfoTasks } from "../../api/queries.ts";
import { ButtonLink } from "../../components/Button.tsx";
import { EmptyState, ListLayout } from "../../components/Layout.tsx";
import { ErrorBox, Loading } from "../../components/ui.tsx";
import { hrefFor, links, navigate } from "../../lib/router.ts";
import type { InfoFilter, Route } from "../../lib/router.ts";
import { infoTaskStatus } from "../../i18n/zh.ts";
import { sortDots } from "../dots/DotsPage.tsx";
import { InfoDetail } from "./InfoDetail.tsx";
import { InfoTaskRow } from "./InfoBits.tsx";

const STATUSES = Object.keys(infoTaskStatus) as InfoTaskStatus[];

function InfoList({ filter }: { filter: InfoFilter }) {
  const tasks = useInfoTasks(filter);
  const dots = useDots();
  const go = (next: InfoFilter) => navigate(hrefFor({ page: "info", infoTaskId: null, filter: next }));
  // 服务端不认的筛选在本地再过一遍。
  const items = [...(tasks.data?.items ?? [])]
    .filter((t) => (!filter.dotId || t.dotId === filter.dotId) && (!filter.status || t.status === filter.status))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const filtered = !!(filter.dotId || filter.status);
  return (
    <ListLayout
      title="信息搜集"
      actions={
        <ButtonLink variant="ghost" icon="sliders" href={links.settings("info")}>
          信息搜集设置
        </ButtonLink>
      }
    >
      <div className="toolbar">
        <select className="filter" aria-label="按 Dot 筛选" value={filter.dotId ?? ""} onChange={(e) => go({ ...filter, dotId: e.target.value || undefined })}>
          <option value="">全部 Dot</option>
          {sortDots(dots.data?.items ?? []).map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}
            </option>
          ))}
        </select>
        <select className="filter" aria-label="按状态筛选" value={filter.status ?? ""} onChange={(e) => go({ ...filter, status: e.target.value || undefined })}>
          <option value="">全部状态</option>
          {STATUSES.map((s) => (
            <option key={s} value={s}>
              {infoTaskStatus[s]}
            </option>
          ))}
        </select>
        {!tasks.isPending && !tasks.error && <span className="push info-total">{items.length} 个任务</span>}
      </div>
      <p className="page-note">Dot 用 info_search 发起的搜集：联网查资料，或者读本机的文件。结果投回给发起的 Dot；发出去的搜索词和网址都记在详情里。</p>
      {tasks.isPending ? (
        <Loading />
      ) : tasks.error ? (
        <ErrorBox error={tasks.error} />
      ) : items.length === 0 ? (
        <EmptyState icon="globe" title={filtered ? "没有符合筛选的任务" : "还没有信息搜集任务"}>
          {filtered ? "换个 Dot 或状态试试。" : "Dot 用 info_search 发起，结果投回给它。"}
        </EmptyState>
      ) : (
        <div className="info-list" role="list" aria-label="信息搜集任务">
          {items.map((t) => (
            <div role="listitem" key={t.id}>
              <InfoTaskRow task={t} showDot filter={filter} />
            </div>
          ))}
        </div>
      )}
    </ListLayout>
  );
}

export function InfoPage({ route }: { route: Extract<Route, { page: "info" }> }) {
  const { filter, infoTaskId } = route;
  if (infoTaskId) return <InfoDetail key={infoTaskId} infoTaskId={infoTaskId} backHref={hrefFor({ page: "info", infoTaskId: null, filter })} />;
  return <InfoList filter={filter} />;
}
