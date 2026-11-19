// SPDX-License-Identifier: GPL-3.0-or-later
// 全局服务：REST 客户端、事件流、流式输出缓存、登录状态。由 main.tsx 创建，经 React context 提供给页面。
// 里程碑 5：系统通知器和页内提示（m5-spec 第 8 节，lib/notifier.ts）。测试里的假服务可以不带这两个。
import { createContext, useContext } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { createBrowserNotifier, createToastStore } from "../lib/browserNotifier.ts";
import type { ToastStore } from "../lib/browserNotifier.ts";
import type { Notifier } from "../lib/notifier.ts";
import { createStore } from "../lib/store.ts";
import type { Store } from "../lib/store.ts";
import { API_BASE, createApiClient } from "./client.ts";
import type { ApiClient } from "./client.ts";
import { applyCacheOps, planCacheOps } from "./cacheUpdates.ts";
import { LiveEvents } from "./eventStream.ts";
import { OutputStore } from "./outputStore.ts";

export interface Services {
  api: ApiClient;
  live: LiveEvents;
  output: OutputStore;
  /** true：服务端返回了 401，要先配对（7.4）。 */
  unauthorized: Store<boolean>;
  queryClient: QueryClient;
  /** 系统通知器（m5-spec 第 8 节）。 */
  notifier?: Notifier;
  /** 页内提示（前台时不弹系统通知，只在页面右下角提示）。 */
  toasts?: ToastStore;
}

export const ServicesContext = createContext<Services | null>(null);

export function useServices(): Services {
  const s = useContext(ServicesContext);
  if (!s) throw new Error("ServicesContext 没有提供");
  return s;
}

/** 浏览器里用的那一套。 */
export function createBrowserServices(queryClient: QueryClient): Services {
  const unauthorized = createStore(false);
  const api = createApiClient({ onUnauthorized: () => unauthorized.set(true) });
  const output = new OutputStore();
  const toasts = createToastStore();
  // 先建事件流再建通知器：通知器要问事件流是不是 live（回放的不弹）
  let notifier: Notifier | null = null;
  const live = new LiveEvents({
    url: `${API_BASE}/events`,
    createSource: (url) => new EventSource(url, { withCredentials: true }),
    scheduler: {
      setTimeout: (fn, ms) => window.setTimeout(fn, ms),
      clearTimeout: (h) => window.clearTimeout(h as number),
    },
    onEvent: (event) => {
      applyCacheOps(queryClient, planCacheOps(event));
      notifier?.handleEvent(event);
    },
    onOutput: (frame) => output.append(frame),
    onResync: () => void queryClient.invalidateQueries(),
    onFirstSync: () => void queryClient.invalidateQueries(),
    checkAuth: async () => {
      const res = await fetch(`${API_BASE}/system`, { credentials: "same-origin" });
      if (res.status === 401) {
        unauthorized.set(true);
        return false;
      }
      return true;
    },
  });
  notifier = createBrowserNotifier(queryClient, () => live.isLive(), toasts);
  return { api, live, output, unauthorized, queryClient, notifier, toasts };
}
