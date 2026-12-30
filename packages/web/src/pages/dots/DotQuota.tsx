// SPDX-License-Identifier: GPL-3.0-or-later
import { Suspense, useRef, useState, type ComponentProps } from "react";
import type { PlatformQuota } from "@opendots/contracts";
import { useQuotas } from "../../api/quotas.ts";
import { Button, IconButton } from "../../components/Button.tsx";
import { Icon } from "../../components/icons.tsx";
import { lazyView } from "../../components/lazyView.tsx";
import { hasQuotaAmount, quotaAmount, quotaStatus, quotaTime } from "../../components/quotas/quotaView.ts";
import { Loading } from "../../components/ui.tsx";
import type { DotQuotaPanel } from "./DotQuotaPanel.tsx";
import "./dotQuota.css";

const Panel = lazyView<ComponentProps<typeof DotQuotaPanel>>(() => import("./DotQuotaPanel.tsx").then(m => m.DotQuotaPanel));

// Separate windows aren't additive. Surface the tightest percentage with its label,
// or one explicitly named balance. Never present an old result as current.
export function quotaPreview(item?: PlatformQuota): { label: string; amount?: string; percent?: number } {
  if (!item) return { label: "平台额度" };
  if (item.limitedUntil) return { label: "额度受限" };
  if (item.status !== "ok") {
    const status = item.status === "waiting" && item.refreshable ? "待查询" : quotaStatus[item.status].label;
    return { label: "额度 · " + status };
  }
  const known = item.windows.filter(hasQuotaAmount);
  const percentages = known.filter(w => w.unit === "percent");
  if (percentages.length) {
    const tightest = percentages.reduce((a, b) => a.remaining <= b.remaining ? a : b);
    return { label: tightest.label, amount: quotaAmount(tightest), percent: tightest.remaining };
  }
  const balance = known[0] ?? (item.windows.length === 1 && item.windows[0]?.unlimited ? item.windows[0] : undefined);
  return balance ? { label: balance.label, amount: quotaAmount(balance) } : { label: "额度未知" };
}

export function DotQuota({ dotId }: { dotId: string }) {
  const query = useQuotas(dotId);
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const { data } = query;
  const current = data?.items.find(item => item.id === data.currentId);
  const preview = query.isError ? { label: "额度 · 读取失败" } : quotaPreview(current);
  const title = current && !query.isError
    ? [
        current.name + " · 账户共享额度",
        ...current.windows.map(w => w.label + (current.status === "ok" ? " 剩余 " : " 上次剩余 ") + quotaAmount(w)),
        current.detail,
        current.limitedUntil && "额度受限至 " + quotaTime(current.limitedUntil),
        "最近获取 " + quotaTime(current.at),
      ].filter(Boolean).join("\n")
    : "查看各平台额度";
  return <>
    <Button viewOnly variant="ghost" className="dot-quota-trigger" title={title}
      aria-label={["查看平台额度", preview.label, preview.amount && "剩余 " + preview.amount].filter(Boolean).join(" ")}
      aria-haspopup="dialog" aria-expanded={open}
      onClick={event => {
        event.currentTarget.focus({ preventScroll: true });
        setOpen(true);
        dialog.current?.showModal();
      }}>
      {preview.percent !== undefined ? <svg className="dot-quota-ring" viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="10" cy="10" r="8" stroke="var(--border-strong)" />
        <circle cx="10" cy="10" r="8" pathLength="100" stroke="currentColor" strokeDasharray={`${preview.percent} 100`} />
      </svg> : <Icon name="activity" size="sm" />}
      {preview.amount && <span className="dot-quota-caption">额度</span>}
      <span className="dot-quota-label">{preview.label}</span>
      {preview.amount && <strong>剩 {preview.amount}</strong>}
      <Icon name="chevDown" size="sm" />
    </Button>
    <dialog className="dialog dot-quota-dialog" aria-label="平台额度" ref={dialog} onClose={() => setOpen(false)}>
      <header><h2>平台额度</h2><IconButton viewOnly icon="x" label="关闭平台额度" onClick={() => dialog.current?.close()} /></header>
      {open && <Suspense fallback={<Loading />}><Panel query={query} current={current} /></Suspense>}
    </dialog>
  </>;
}
