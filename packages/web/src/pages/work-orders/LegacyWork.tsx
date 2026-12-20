// SPDX-License-Identifier: GPL-3.0-or-later
import { useQuery } from "@tanstack/react-query";
import { useServices } from "../../api/services.ts";
import { links } from "../../lib/router.ts";

type Row = { id: string; kind: string; label: string };

function Pending({ dotId }: { dotId: string }) {
  const { api } = useServices();
  const result = useQuery({
    queryKey: ["legacy-work", dotId], refetchOnMount: "always", gcTime: 0,
    queryFn: () => api.get<Row[]>("/dots/" + encodeURIComponent(dotId) + "/legacy-work"),
  });
  if (result.error) return <p role="alert">未能预查普通会话，创建时将重新核对。</p>;
  if (!result.data?.length) return null;
  return <section role="alert">
    <p>请先在原会话收尾或暂停排程。原记录和权限不会转交给新任务。</p>
    <ul>{result.data.map(row => <li key={row.kind + row.id}>
      <a className="link" href={row.kind === "order" ? links.workOrder(row.id) : row.kind === "agent" || row.kind === "standalone" ? links.agent(row.id)
        : row.kind === "schedule" ? links.schedule(row.id) : row.kind === "request" ? links.inbox() : links.dot(dotId)}>
        {row.label} · {row.id}
      </a>
    </li>)}</ul>
    <button type="button" onClick={() => void result.refetch()}>重新核对</button>
  </section>;
}

export function LegacyWork({ items }: { items: readonly { dotId: string }[] }) {
  return <>{[...new Set(items.map(x => x.dotId))].map(id => <Pending key={id} dotId={id} />)}</>;
}
