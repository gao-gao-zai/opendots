// SPDX-License-Identifier: GPL-3.0-or-later
import type { PlatformQuota } from "@opendots/contracts";
import { useQuotaActions, useQuotas } from "../../api/quotas.ts";
import { Button } from "../../components/Button.tsx";
import { Switch } from "../../components/Controls.tsx";
import { Section } from "../../components/Layout.tsx";
import { StatusDot } from "../../components/Status.tsx";
import { Empty, ErrorBox, Loading } from "../../components/ui.tsx";
import { useReadOnly } from "../../lib/readOnly.ts";
import { links } from "../../lib/router.ts";
import { quotaAmount, quotaStatus, quotaTime } from "./quotaView.ts";
import "./quotas.css";

export function QuotaCard({ item, busy, refreshing, onRefresh }: {
  item: PlatformQuota; busy: boolean; refreshing: boolean; onRefresh: (id: string) => void;
}) {
  const status = item.refreshable && item.status === "waiting" ? { ...quotaStatus.waiting, label: "尚未查询" } : quotaStatus[item.status];
  const historical = item.status !== "ok";
  return (
    <article className="quota-card" aria-label={`${item.name}额度`}>
      <header className="quota-card-head">
        <div className="quota-identity"><p className="muted small">{item.platform} · {item.kind === "runtime" ? "外部智能体" : "模型供应商"}</p><h3>{item.name}</h3></div>
        <StatusDot kind={status.kind} label={status.label} />
      </header>
      {item.windows.length > 0 ? <div className="quota-windows">
        {item.windows.map((window, index) => <div className="quota-window" key={`${window.label}-${index}`}>
          <p className="muted small">{window.label}</p>
          <p className="quota-amount"><span className="small muted">{historical ? "上次剩余" : "剩余"}</span> {quotaAmount(window)}</p>
          {!historical && window.unit === "percent" && !window.unlimited && window.remaining !== null && Number.isFinite(window.remaining) && window.remaining >= 0 && window.remaining <= 100 &&
            <progress className="quota-progress" max={100} value={window.remaining} aria-label={`${window.label}剩余百分比`} />}
          {window.resetsAt && <p className="muted small">{quotaTime(window.resetsAt)} 重置</p>}
        </div>)}
      </div> : <p className="quota-unknown">剩余额度未知</p>}
      {historical && item.windows.length > 0 && <p className="muted small">保留上次快照，当前剩余额度待核实。</p>}
      {item.detail && <p className="quota-detail">{item.detail}</p>}
      {item.limitedUntil && <p className="muted small">额度受限至 {quotaTime(item.limitedUntil)}</p>}
      <footer className="quota-card-foot">
        <div className="muted small"><p>{item.source === "official" ? "官方接口" : item.source === "reported" ? "运行器上报" : "暂无数据来源"}</p><p>最近获取：{quotaTime(item.at)}</p></div>
        {item.refreshable && <Button size="sm" disabled={busy} onClick={() => onRefresh(item.id)} aria-label={`刷新 ${item.name} 额度`}>{refreshing ? "正在刷新…" : "刷新额度"}</Button>}
      </footer>
    </article>
  );
}

export function QuotasSettings() {
  const query = useQuotas();
  const readOnly = useReadOnly();
  const { refresh, automatic } = useQuotaActions();
  const data = query.data;
  const busy = refresh.isPending || automatic.isPending || !!data?.refreshing;
  return (
    <Section title="额度" desc="查看各平台最近报告的剩余额度。金额、点数与订阅窗口分别显示，不合并换算。" actions={<a className="link small" href={links.settings("budget")}>管理预算</a>}>
      <div className="set-stack quota-page">
        <div className="quota-toolbar">
          <p className="muted small">页面通常每 30 秒读取本地快照。主动刷新会访问平台，不发送模型消息。</p>
          <div className="actions-row">
            <Button size="sm" viewOnly disabled={query.isFetching} onClick={() => void query.refetch()}>重读快照</Button>
            <Button size="sm" disabled={!data || busy || !data.items.some(item => item.refreshable)} onClick={() => refresh.mutate(undefined)}>{data?.refreshing || refresh.isPending ? "正在刷新…" : "刷新全部额度"}</Button>
          </div>
        </div>
        {data && <div className="quota-automatic">
          <div><h3>每 10 分钟自动刷新</h3><p className="muted small">默认关闭。开启后会定时查询支持的官方接口，关闭页面后仍会继续。</p></div>
          <Switch label="每 10 分钟自动刷新额度" checked={data.automatic} disabled={automatic.isPending || refresh.isPending} onChange={enabled => automatic.mutate(enabled)} />
        </div>}
        <ErrorBox error={refresh.error ?? automatic.error ?? query.error} />
        {!data ? query.isPending ? <Loading /> : null : <>
          <p className="muted small" role="status">{busy ? "正在更新额度…" : `${data.items.length} 个条目 · 快照读取于 ${quotaTime(data.at)}`}</p>
          {data.items.length === 0 ? <Empty>{readOnly ? "解锁后可查看额度快照。" : "暂无额度数据。服务就绪后请重读快照。"}</Empty> : <div className="quota-grid">
            {data.items.map(item => <QuotaCard key={item.id} item={item} busy={busy} refreshing={refresh.isPending && (refresh.variables === undefined || refresh.variables === item.id)} onRefresh={id => refresh.mutate(id)} />)}
          </div>}
        </>}
      </div>
    </Section>
  );
}
