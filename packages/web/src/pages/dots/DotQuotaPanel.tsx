// SPDX-License-Identifier: GPL-3.0-or-later
import type { PlatformQuota } from "@opendots/contracts";
import { useQuotaActions, type useQuotas } from "../../api/quotas.ts";
import { Button } from "../../components/Button.tsx";
import { QuotaCard } from "../../components/quotas/QuotaCard.tsx";
import { Empty, ErrorBox, Loading } from "../../components/ui.tsx";
import { useReadOnly } from "../../lib/readOnly.ts";
import { links } from "../../lib/router.ts";

export function DotQuotaPanel({ query, current }: {
  query: ReturnType<typeof useQuotas>; current?: PlatformQuota;
}) {
  const readOnly = useReadOnly();
  const { refresh } = useQuotaActions();
  const { data } = query;
  const busy = refresh.isPending || !!data?.refreshing;
  const card = (item: PlatformQuota) => <QuotaCard key={item.id} item={item} busy={busy}
    refreshing={refresh.isPending && (refresh.variables === undefined || refresh.variables === item.id)}
    onRefresh={id => refresh.mutate(id)} />;
  const others = data?.items.filter(item => item !== current) ?? [];
  return <div className="dot-quota-content">
    <div className="quota-toolbar">
      <p className="muted small">随会话上报更新，前台每 10 秒重读本地快照。主动刷新会访问平台。{" "}
        <a href={links.settings("quotas")}>{data?.automatic ? "每 10 分钟自动刷新" : "设置自动刷新"}</a>
      </p>
      <Button size="sm" disabled={busy || !data?.items.some(item => item.refreshable)}
        onClick={() => refresh.mutate(undefined)}>{busy ? "正在刷新…" : "刷新全部额度"}</Button>
    </div>
    <ErrorBox error={refresh.error ?? query.error} />
    {query.isPending && <Loading />}
    {query.isError ? <Button viewOnly size="sm" onClick={() => void query.refetch()}>重读快照</Button> : data && <>
      {current ? <section className="dot-quota-current">
        <h3>当前 Dot · 账户共享额度</h3>
        {card(current)}
      </section> : <Empty>{readOnly ? "解锁后可查看额度快照。" : "当前 Dot 暂无关联的额度账户。"}</Empty>}
      {others.length > 0 && <section>
        <h3>{current ? "其他平台与账户" : "全部平台与账户"}</h3>
        <div className="quota-grid">{others.map(card)}</div>
      </section>}
    </>}
  </div>;
}
