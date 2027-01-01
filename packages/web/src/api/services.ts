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
import { qk } from "./keys.ts";
import { activityPrefix, activityEventInvalidates } from "./activityState.ts";
import { LiveEvents } from "./eventStream.ts";
import { OutputStore } from "./outputStore.ts";
import { DotOutputStore } from "./dotOutputStore.ts";

export interface Services {
  api: ApiClient;
  live: LiveEvents;
  output: OutputStore;
  dotOutput: DotOutputStore;
  /** true：服务端返回了 401，要先配对（7.4）。 */
  unauthorized: Store<boolean>;
  queryClient: QueryClient;
  /** 系统通知器（m5-spec 第 8 节）。 */
  notifier?: Notifier;
  /** 页内提示（前台时不弹系统通知，只在页面右下角提示，components/Toasts.tsx）。 */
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
  const dotOutput = new DotOutputStore();
  const toasts = createToastStore();
  // 先建事件流再建通知器：通知器要问事件流是不是 live（回放的不弹）
  let notifier: Notifier | null = null;
  // Coalesce bursts of progress without postponing the last refresh indefinitely.
  // Decisions and changes to the source conversation invalidate immediately.
  let pendingActivity: ReturnType<typeof setTimeout> | undefined;
  const refreshActivity = () => {
    clearTimeout(pendingActivity);
    pendingActivity = undefined;
    void queryClient.invalidateQueries({ queryKey: activityPrefix });
  };
  const refreshExperience = () => {
    // This ephemeral signal is repeated on reconnect. Discard stale derivatives
    // before fetching again, including inactive search results.
    for (const prefix of ["experiences", "restrictedDialogue", "conversationPlans"])
      void queryClient.resetQueries({ queryKey: [prefix] });
    void queryClient.resetQueries({ queryKey: activityPrefix });
  };
  const live = new LiveEvents({
    onExperienceChanged: refreshExperience,
    url: `${API_BASE}/events`,
    createSource: (url) => new EventSource(url, { withCredentials: true }),
    scheduler: {
      setTimeout: (fn, ms) => window.setTimeout(fn, ms),
      clearTimeout: (h) => window.clearTimeout(h as number),
    },
    onEvent: (event) => {
      // 通知器先看：它要知道这一条在事件来之前是不是已经在缓存里了（只弹新出现的）
      notifier?.handleEvent(event);
      applyCacheOps(queryClient, planCacheOps(event));
      if (/purge|cleared/.test(event.body.type)) {
        void queryClient.resetQueries({ queryKey: ["watches"] });
        refreshExperience();
      }
      if (activityEventInvalidates(event.body.type)) {
        if (/^(request|dot_session|dot\.updated|settings)|purge|cleared/.test(event.body.type)) refreshActivity();
        else pendingActivity ??= setTimeout(refreshActivity, 250);
      }
    },
    onOutput: (frame) => output.append(frame),
    onDotOutput: (update) => dotOutput.apply(update),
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
  // 设置常驻缓存：系统通知按服务端的开关弹（m5-spec 8.2），事件写进来的 settings 也不能过五分钟就被清掉
  queryClient.setQueryDefaults(qk.settings(), { gcTime: Infinity });
  notifier = createBrowserNotifier(queryClient, api, () => live.isLive(), toasts);
  // 断线重连回到 live（比如服务重启过）：关口可能变了（口令模式重启后是 locked），重新拉 GET /system，
  // App 的 useGateNotice 看到变成 locked 时弹"密钥库已锁定"（第 8.2 节）。第一次 live 由 onFirstSync 整个重拉。
  let wasLive = false;
  let prevState = live.status.get().state;
  live.status.subscribe(() => {
    const state = live.status.get().state;
    if (state === "live" && prevState !== "live" && wasLive) {
      void queryClient.invalidateQueries({ queryKey: qk.system() });
      void queryClient.invalidateQueries({ queryKey: activityPrefix });
    }
    if (state === "live") wasLive = true;
    prevState = state;
  });
  return { api, live, output, dotOutput, unauthorized, queryClient, notifier, toasts };
}
