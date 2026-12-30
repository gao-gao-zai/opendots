// SPDX-License-Identifier: GPL-3.0-or-later
import type { PlatformQuota } from "@opendots/contracts";
import { Button } from "../Button.tsx";
import { StatusDot } from "../Status.tsx";
import { hasQuotaAmount, quotaAmount, quotaStatus, quotaTime } from "./quotaView.ts";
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
          {!historical && window.unit === "percent" && hasQuotaAmount(window) &&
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
