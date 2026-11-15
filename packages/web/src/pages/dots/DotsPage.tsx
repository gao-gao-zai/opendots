// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 对话页（m1-spec 8）：左边 Dot 列表，中间对话，右边任务单、Agent、合并记录。
import { useDots } from "../../api/queries.ts";
import { Empty, ErrorBox, Loading, StatusBadge } from "../../components/ui.tsx";
import { dotPauseReason, dotStatus, label } from "../../i18n/zh.ts";
import { links, navigate } from "../../lib/router.ts";
import type { Route } from "../../lib/router.ts";
import { DotForm } from "./DotForm.tsx";
import { DotView } from "./DotView.tsx";

function DotList({ selectedId, creating }: { selectedId: string | null; creating: boolean }) {
  const dots = useDots();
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
      ) : dots.data.items.length === 0 ? (
        <Empty>还没有 Dot</Empty>
      ) : (
        <ul className="list">
          {dots.data.items.map((d) => (
            <li key={d.id}>
              <a href={links.dot(d.id)} className={d.id === selectedId ? "active" : undefined}>
                <div className="title">
                  <span>{d.name}</span>
                </div>
                <div className="sub">
                  <StatusBadge status={d.status} text={label(dotStatus, d.status)} />
                  {d.status === "paused" && d.pauseReason && d.pauseReason !== "user" && (
                    <span title={label(dotPauseReason, d.pauseReason)}>失控保护</span>
                  )}
                  <span>{d.model.modelId}</span>
                </div>
              </a>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}

export function DotsPage({ route }: { route: Extract<Route, { page: "dots" }> }) {
  const dots = useDots();
  const selectedId = route.creating ? null : (route.dotId ?? dots.data?.items[0]?.id ?? null);
  return (
    <div className="split dots">
      <DotList selectedId={selectedId} creating={route.creating} />
      {route.creating ? (
        <div className="column" style={{ gridColumn: "2 / 4" }}>
          <div className="page">
            <div className="page-head">
              <h1>新建 Dot</h1>
            </div>
            <DotForm onDone={(id) => navigate(id ? links.dot(id) : links.dots())} />
          </div>
        </div>
      ) : selectedId ? (
        <DotView key={selectedId} dotId={selectedId} sessionId={route.sessionId} />
      ) : (
        <div className="column" style={{ gridColumn: "2 / 4" }}>
          {dots.isPending ? <Loading /> : <Empty>还没有 Dot。点左上角的"新建"建一个。</Empty>}
        </div>
      )}
    </div>
  );
}
