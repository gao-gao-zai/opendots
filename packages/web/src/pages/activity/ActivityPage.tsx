// SPDX-License-Identifier: GPL-3.0-or-later
import { useDots } from "../../api/queries.ts";
import { ListLayout } from "../../components/Layout.tsx";
import { links, navigate, type Route } from "../../lib/router.ts";
import { ActivityView } from "./ActivityView.tsx";

export function ActivityPage({ route }: { route: Extract<Route, { page: "activity" }> }) {
  const dots = useDots();
  return <ListLayout title="活动" actions={<a className="link" href={links.inbox()}>收件箱与通知</a>}>
    <label>活动范围 <select aria-label="活动范围" value={route.dotId ?? ""} onChange={event => navigate(links.activity(event.target.value || undefined))}>
      <option value="">全部本人可见活动</option>
      {(dots.data?.items ?? []).map(dot => <option key={dot.id} value={dot.id}>{dot.name}</option>)}
      {route.dotId && !dots.data?.items.some(dot => dot.id === route.dotId) && <option value={route.dotId}>当前 Dot</option>}
    </select></label>
    <ActivityView key={route.dotId ?? "all"} dotId={route.dotId} />
  </ListLayout>;
}
