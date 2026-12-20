// SPDX-License-Identifier: GPL-3.0-or-later
import { lazy, type ComponentType } from "react";
import { Button } from "./Button.tsx";

// 旧窗口里的资源链接可能在升级后失效。只替换加载失败的区域，避免自动刷新丢失输入。
export function LoadFailure({ close }: { close?: () => void }) {
  return <div className="empty" role="alert">
    <p>无法加载这部分内容。请先保存未发送的输入，再刷新页面。</p>
    {close && <Button viewOnly onClick={close}>关闭</Button>}
    <Button viewOnly onClick={() => window.location.reload()}>刷新页面</Button>
  </div>;
}

export function lazyView<P extends object>(load: () => Promise<ComponentType<P>>, fallback: ComponentType<P> = () => <LoadFailure />) {
  return lazy(async () => ({ default: await load().catch(() => fallback) }));
}
