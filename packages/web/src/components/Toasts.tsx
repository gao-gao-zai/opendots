// SPDX-License-Identifier: GPL-3.0-or-later
// 页内提示（m5-spec 8.2）：页面在前台而且有焦点时，通知器不弹系统通知，在右下角排一条提示，8 秒后自己消失。
// 点提示跳到对应页面。屏幕阅读器经 role="status" 读到。
import { useEffect } from "react";
import { useServices } from "../api/services.ts";
import { notifyText } from "../i18n/zh.ts";
import { dropToast } from "../lib/browserNotifier.ts";
import type { ToastStore } from "../lib/browserNotifier.ts";
import type { NotifyShown } from "../lib/notifier.ts";
import { createStore, useStore } from "../lib/store.ts";
import { IconButton } from "./Button.tsx";

const TOAST_MS = 8000;
const EMPTY: ToastStore = createStore<NotifyShown[]>([]);

function Toast({ n, store }: { n: NotifyShown; store: ToastStore }) {
  useEffect(() => {
    const h = window.setTimeout(() => dropToast(store, n.tag), TOAST_MS);
    return () => window.clearTimeout(h);
  }, [n.tag, store]);
  return (
    <div className="toast">
      <a className="toast-main" href={n.href} onClick={() => dropToast(store, n.tag)}>
        <span className="toast-title">{n.title}</span>
        {n.body && <span className="toast-body">{n.body}</span>}
      </a>
      <IconButton icon="x" size="sm" label={notifyText.toastClose} onClick={() => dropToast(store, n.tag)} />
    </div>
  );
}

export function Toasts() {
  const { toasts } = useServices();
  const store = toasts ?? EMPTY;
  const list = useStore(store);
  return (
    <div className="toasts" role="status" aria-label={notifyText.toastRegion}>
      {list.map((n) => (
        <Toast key={n.tag} n={n} store={store} />
      ))}
    </div>
  );
}
