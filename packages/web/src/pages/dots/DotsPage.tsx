// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 对话页（m1-spec 8）：左边 Dot 列表，中间对话，右边任务单、Agent、合并记录。
// 里程碑 2（m2-spec 8.2）：列表最上面是总 Dot，还没有时显示"创建总 Dot"；M1 留下旧会话的 Dot 标"旧会话"。
import type { DotListItem } from "@opendots/contracts";
import { useDots } from "../../api/queries.ts";
import { Empty, ErrorBox, Loading, StatusBadge } from "../../components/ui.tsx";
import { isOldToolset } from "../../lib/status.ts";
import { dotPauseReason, dotStatus, label } from "../../i18n/zh.ts";
import { links, navigate } from "../../lib/router.ts";
import type { Route } from "../../lib/router.ts";
import { DotForm } from "./DotForm.tsx";
import { DotView } from "./DotView.tsx";

/** 总 Dot 排最前（m2-spec 8.2），其余照服务端给的顺序（创建先后，和里程碑 1 一样；默认选中的也还是最早建的那个）。 */
export function sortDots(list: readonly DotListItem[]): DotListItem[] {
  return [...list].sort((a, b) => Number(b.role === "chief") - Number(a.role === "chief"));
}

function DotRow({ d, selected }: { d: DotListItem; selected: boolean }) {
  return (
    <li>
      <a href={links.dot(d.id)} className={selected ? "active" : undefined}>
        <div className="title">
          <span>{d.name}</span>
          {d.role === "chief" && <span className="tag">总 Dot</span>}
        </div>
        <div className="sub">
          <StatusBadge status={d.status} text={label(dotStatus, d.status)} />
          {d.status === "paused" && d.pauseReason && d.pauseReason !== "user" && (
            <span title={label(dotPauseReason, d.pauseReason)}>失控保护</span>
          )}
          {isOldToolset(d.toolsetVersion) && (
            <span className="tag warn" title="工具有更新，新开会话后可用。新开会话之前，总 Dot 不能给它下单、发消息">
              旧会话
            </span>
          )}
          <span>{d.model.modelId}</span>
        </div>
      </a>
    </li>
  );
}

function DotList({ selectedId, creating }: { selectedId: string | null; creating: boolean }) {
  const dots = useDots();
  const items = sortDots(dots.data?.items ?? []);
  const hasChief = items.some((d) => d.role === "chief");
  return (
    <aside className="column side left" style={{ padding: 0 }}>
      <div className="column-head">
        <h2>Dot</h2>
        <span className="spacer" />
        <a href={links.newDot()} className={creating ? "active" : undefined}>
          新建
        </a>
      </div>
      {dots.isPending ? (
        <Loading />
      ) : dots.error ? (
        <div style={{ padding: 8 }}>
          <ErrorBox error={dots.error} />
        </div>
      ) : (
        <ul className="list">
          {!hasChief && (
            <li>
              <a href={links.newDot({ role: "chief" })} title="总 Dot 把你交代的事分给各个专业 Dot。只能有一个">
                <div className="title">
                  <span>创建总 Dot</span>
                </div>
                <div className="sub">
                  <span>还没有总 Dot。建的时候可以顺便设日花费上限</span>
                </div>
              </a>
            </li>
          )}
          {items.map((d) => (
            <DotRow key={d.id} d={d} selected={d.id === selectedId} />
          ))}
          {items.length === 0 && <Empty>还没有 Dot</Empty>}
        </ul>
      )}
    </aside>
  );
}

export function DotsPage({ route }: { route: Extract<Route, { page: "dots" }> }) {
  const dots = useDots();
  const first = sortDots(dots.data?.items ?? [])[0];
  const selectedId = route.creating ? null : (route.dotId ?? first?.id ?? null);
  const chief = route.create?.role === "chief";
  return (
    <div className="split dots">
      <DotList selectedId={selectedId} creating={route.creating} />
      {route.creating ? (
        <div className="column" style={{ gridColumn: "2 / 4" }}>
          <div className="page">
            <div className="page-head">
              <h1>{chief ? "创建总 Dot" : route.create?.proposal ? "按总 Dot 的建议新建 Dot" : "新建 Dot"}</h1>
            </div>
            <DotForm
              key={`${route.create?.role ?? ""}:${route.create?.proposal ?? ""}`}
              create={route.create}
              onDone={(id) => navigate(id ? links.dot(id) : links.dots())}
            />
          </div>
        </div>
      ) : selectedId ? (
        <DotView key={selectedId} dotId={selectedId} sessionId={route.sessionId} />
      ) : (
        <div className="column" style={{ gridColumn: "2 / 4" }}>
          {dots.isPending ? <Loading /> : <Empty>还没有 Dot。点左上角的"新建"建一个，或者先创建总 Dot。</Empty>}
        </div>
      )}
    </div>
  );
}
