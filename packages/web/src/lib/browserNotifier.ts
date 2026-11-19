// SPDX-License-Identifier: GPL-3.0-or-later
// 浏览器里的通知器（lib/notifier.ts 的 Notifier 加上真的 Notification、Web Locks、localStorage、焦点）。
// 由 api/services.ts 的 createBrowserServices 建一次，事件流的每个事件交给它。
import type { QueryClient } from "@tanstack/react-query";
import type { Agent, DotListItem, Settings } from "@opendots/contracts";
import { qk } from "../api/keys.ts";
import type { ListPage } from "../api/keys.ts";
import { Notifier } from "./notifier.ts";
import type { KeyValueStorage, NotifyShown } from "./notifier.ts";
import { navigate } from "./router.ts";
import { createStore } from "./store.ts";
import type { Store } from "./store.ts";

/** 页内提示（components/Toasts.tsx 显示）。 */
export type ToastStore = Store<NotifyShown[]>;

export function createToastStore(): ToastStore {
  return createStore<NotifyShown[]>([]);
}

export function pushToast(store: ToastStore, n: NotifyShown): void {
  store.set([...store.get().filter((x) => x.tag !== n.tag), n].slice(-4));
}

export function dropToast(store: ToastStore, tag: string): void {
  store.set(store.get().filter((x) => x.tag !== tag));
}

/** 浏览器的通知权限；没有 Notification 的（老浏览器、不是安全上下文时的部分浏览器）算 unsupported。 */
export function notificationPermission(): NotificationPermission | "unsupported" {
  if (typeof Notification === "undefined") return "unsupported";
  return Notification.permission;
}

function safeStorage(): KeyValueStorage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Web Locks 选负责弹的标签页：拿到锁的那个一直拿着，关掉以后下一个接上。没有 Web Locks 时每个标签页都算。 */
function electLeader(): () => boolean {
  const locks = (navigator as Navigator & { locks?: LockManager }).locks;
  if (!locks) return () => true;
  let leader = false;
  void locks
    .request("opendots-notifier", () => {
      leader = true;
      return new Promise<void>(() => {});
    })
    .catch(() => {
      leader = true;
    });
  return () => leader;
}

export function createBrowserNotifier(queryClient: QueryClient, isLive: () => boolean, toasts: ToastStore): Notifier {
  const isLeader = electLeader();
  const dotName = (id: string) => {
    const dots = queryClient.getQueryData<ListPage<DotListItem>>(qk.dots());
    return dots?.items.find((d) => d.id === id)?.name ?? null;
  };
  const agentName = (id: string) => {
    const one = queryClient.getQueryData<Agent>(qk.agent(id));
    if (one) return one.title;
    const list = queryClient.getQueryData<ListPage<Agent>>(qk.agents({}));
    return list?.items.find((a) => a.id === id)?.title ?? null;
  };
  return new Notifier({
    isLive,
    settings: () => queryClient.getQueryData<Settings>(qk.settings())?.notify,
    dotName,
    agentName,
    storage: safeStorage(),
    focused: () => document.visibilityState === "visible" && document.hasFocus(),
    permission: notificationPermission,
    isLeader,
    showSystem: (n, onClick) => {
      try {
        const sys = new Notification(n.title, { body: n.body, tag: n.tag });
        sys.onclick = () => {
          onClick();
          sys.close();
        };
      } catch {
        // 有的浏览器（安卓 Chrome）只许经 Service Worker 弹：弹不出来就算了，页内提示也不补
      }
    },
    toast: (n) => pushToast(toasts, n),
    open: (href) => {
      window.focus();
      navigate(href);
    },
  });
}
