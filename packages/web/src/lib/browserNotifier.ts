// SPDX-License-Identifier: GPL-3.0-or-later
// 浏览器里的通知器（lib/notifier.ts 的 Notifier 加上真的 Notification、Web Locks、localStorage、焦点）。
// 由 api/services.ts 的 createBrowserServices 建一次，事件流的每个事件先交给它（在事件改缓存之前），再改缓存。
// - 负责弹的标签页：Web Locks 的 opendots-notifier 锁，拿到的那个一直拿着，关掉以后下一个接上；
// - 焦点信标：有焦点的标签页把自己的编号和时间写进 localStorage 的 opendots.notify.focus，每 2 秒续一次，
//   失去焦点时擦掉；别的标签页看它是不是 5 秒内续过，判断"有 OpenDots 标签页在前台"（第 8.2 节前台时不弹）。
import type { QueryClient } from "@tanstack/react-query";
import type { Agent, DotListItem, Notification as InboxNotification, Request, Settings } from "@opendots/contracts";
import type { ApiClient } from "../api/client.ts";
import { qk, settingsQuery } from "../api/keys.ts";
import type { ListPage } from "../api/keys.ts";
import { Notifier } from "./notifier.ts";
import type { KeyValueStorage, NotifierDeps, NotifyCandidate, NotifyShown, PermissionState } from "./notifier.ts";
import { navigate } from "./router.ts";
import { createStore } from "./store.ts";
import type { Store } from "./store.ts";

/** 页内提示（components/Toasts.tsx 显示）。 */
export type ToastStore = Store<NotifyShown[]>;

/** 同时最多几条页内提示（多了先进先出）。 */
export const TOAST_MAX = 4;

export function createToastStore(): ToastStore {
  return createStore<NotifyShown[]>([]);
}

export function pushToast(store: ToastStore, n: NotifyShown): void {
  store.set([...store.get().filter((x) => x.tag !== n.tag), n].slice(-TOAST_MAX));
}

export function dropToast(store: ToastStore, tag: string): void {
  store.set(store.get().filter((x) => x.tag !== tag));
}

/** 浏览器的通知权限；没有 Notification 的（老浏览器、不是安全上下文时的部分浏览器）算 unsupported。 */
export function notificationPermission(): PermissionState {
  if (typeof Notification === "undefined") return "unsupported";
  return Notification.permission;
}

export function safeStorage(): KeyValueStorage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

// ---------- 焦点信标 ----------

export const FOCUS_KEY = "opendots.notify.focus";
/** 有焦点的标签页多久续一次信标、多久没续算过期。 */
export const FOCUS_BEAT_MS = 2_000;
export const FOCUS_STALE_MS = 5_000;

interface FocusBeacon {
  tab: string;
  at: number;
}

export function readBeacon(storage: KeyValueStorage | null): FocusBeacon | null {
  try {
    const v = JSON.parse(storage?.getItem(FOCUS_KEY) ?? "null") as Partial<FocusBeacon> | null;
    return v && typeof v.tab === "string" && typeof v.at === "number" ? { tab: v.tab, at: v.at } : null;
  } catch {
    return null;
  }
}

/** 别的标签页在 FOCUS_STALE_MS 之内续过信标。 */
export function otherTabFocused(storage: KeyValueStorage | null, tab: string, now: number): boolean {
  const b = readBeacon(storage);
  return !!b && b.tab !== tab && now - b.at < FOCUS_STALE_MS;
}

/** 这个标签页有焦点时续信标，没焦点时擦掉自己的那一条。返回停止的函数。 */
function startBeacon(storage: KeyValueStorage | null, tab: string, focused: () => boolean): () => void {
  if (!storage) return () => {};
  const beat = () => {
    try {
      if (focused()) storage.setItem(FOCUS_KEY, JSON.stringify({ tab, at: Date.now() } satisfies FocusBeacon));
      else if (readBeacon(storage)?.tab === tab) storage.removeItem(FOCUS_KEY);
    } catch {
      // 存不下就算了：别的标签页照常弹系统通知
    }
  };
  const timer = window.setInterval(beat, FOCUS_BEAT_MS);
  const events = ["focus", "blur", "visibilitychange", "pagehide"] as const;
  for (const e of events) window.addEventListener(e, beat);
  beat();
  return () => {
    window.clearInterval(timer);
    for (const e of events) window.removeEventListener(e, beat);
  };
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

/** 事件来之前缓存里已经有的：待处理请求、未读通知（和侧栏同一份缓存）。 */
export function knownInCache(queryClient: QueryClient, c: NotifyCandidate): boolean {
  if (c.source === "request") {
    const list = queryClient.getQueryData<ListPage<Request>>(qk.requests({ status: "pending" }));
    return !!list?.items.some((r) => r.id === c.tag);
  }
  if (c.source === "notification") {
    const list = queryClient.getQueryData<ListPage<InboxNotification>>(qk.notifications({ status: "unread" }));
    return !!list?.items.some((n) => n.id === c.tag);
  }
  return false;
}

/**
 * 通知器读设置的两条路：先看缓存（GET /settings 的查询 gcTime 是 Infinity，App 里常驻挂着），没有就去服务端拉一次
 * （m5-spec 8.2：开关存在服务端；8.3：只显示种类）。拉不到时通知器不弹，不退回默认值。
 */
export function notifySettingsSource(queryClient: QueryClient, api: ApiClient): Pick<NotifierDeps, "settings" | "loadSettings"> {
  return {
    settings: () => queryClient.getQueryData<Settings>(qk.settings())?.notify,
    loadSettings: async () => (await queryClient.fetchQuery(settingsQuery(api))).notify,
  };
}

export function createBrowserNotifier(queryClient: QueryClient, api: ApiClient, isLive: () => boolean, toasts: ToastStore): Notifier {
  const isLeader = electLeader();
  const storage = safeStorage();
  const tab = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : String(Math.random());
  const focused = () => document.visibilityState === "visible" && document.hasFocus();
  startBeacon(storage, tab, focused);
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
    ...notifySettingsSource(queryClient, api),
    dotName,
    agentName,
    known: (c) => knownInCache(queryClient, c),
    storage,
    focused,
    otherFocused: () => otherTabFocused(storage, tab, Date.now()),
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
        // 有的浏览器（安卓 Chrome）只许经 Service Worker 弹：弹不出来就算了，标题计数照样有
      }
    },
    toast: (n) => pushToast(toasts, n),
    open: (href) => {
      window.focus();
      navigate(href);
    },
  });
}
