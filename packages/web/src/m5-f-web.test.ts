// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 F 块的网页（m5-spec 第 8 节、11.2）：设置页几节用服务端渲染跑一遍（node 环境，没有浏览器），
// 数据事先放进查询缓存，假的 REST 客户端不会被调用。
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DEFAULT_SETTINGS } from "@opendots/contracts";
import { qk } from "./api/keys.ts";
import { ServicesContext } from "./api/services.ts";
import type { Services } from "./api/services.ts";
import { Toasts } from "./components/Toasts.tsx";
import { notifyText } from "./i18n/zh.ts";
import { createToastStore, pushToast } from "./lib/browserNotifier.ts";
import type { ToastStore } from "./lib/browserNotifier.ts";
import { NotifySettings, pagePort, permissionView } from "./pages/settings/NotifySettings.tsx";

const empty = { items: [], nextCursor: null };

function setup(fill: (qc: QueryClient) => void = () => {}, toasts?: ToastStore) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
  qc.setQueryData(qk.settings(), DEFAULT_SETTINGS);
  qc.setQueryData(qk.dots(), empty);
  qc.setQueryData(qk.requests({ status: "pending" }), empty);
  qc.setQueryData(qk.notifications({ status: "unread" }), empty);
  fill(qc);
  const never = () => new Promise<never>(() => {});
  const services = {
    api: { url: (p: string) => p, get: never, getText: never, post: never, command: never },
    live: { isLive: () => true, lastSequence: 0 },
    queryClient: qc,
    toasts,
  } as unknown as Services;
  return (el: ReactElement) =>
    renderToStaticMarkup(createElement(ServicesContext.Provider, { value: services }, createElement(QueryClientProvider, { client: qc }, el)));
}

describe("设置 → 通知（第 8.1、8.5 节）", () => {
  it("权限三种状态各有说明；已拒绝的说去浏览器设置里改；未决定的才有'开启系统通知'", () => {
    expect(permissionView("granted", true, "7787")).toMatchObject({ kind: "run", state: "已允许", canRequest: false });
    expect(permissionView("default", true, "7787")).toMatchObject({ kind: "wait", state: "未决定", canRequest: true });
    const denied = permissionView("denied", true, "7787");
    expect(denied).toMatchObject({ kind: "err", state: "已拒绝", canRequest: false });
    expect(denied.hint).toContain("浏览器的网站设置");
  });

  it("不是安全上下文时提示改用 127.0.0.1 或 localhost（带上现在的端口），两个地址权限各开一次", () => {
    const v = permissionView("default", false, "8080");
    expect(v.canRequest).toBe(false);
    expect(v.hint).toContain("http://127.0.0.1:8080");
    expect(v.hint).toContain("http://localhost:8080");
    expect(v.hint).toContain("各开一次");
    expect(pagePort({ port: "", protocol: "http:" })).toBe("80");
    expect(pagePort({ port: "", protocol: "https:" })).toBe("443");
    expect(pagePort({ port: "7787", protocol: "http:" })).toBe("7787");
  });

  it("页面照实写只在开着网页时才弹；八个分类开关按默认值；有'前台时不弹'和'只显示种类'", () => {
    const out = setup()(createElement(NotifySettings));
    expect(out).toContain(notifyText.honest);
    for (const [title] of Object.values(notifyText.categories)) expect(out).toContain(title);
    expect(out).toContain("前台时不弹");
    expect(out).toContain("只显示种类");
    // 服务端渲染没有 Notification：算这个浏览器不支持
    expect(out).toContain("这个浏览器不支持");
    // 默认：六个开，定时任务触发、Agent 一轮结束和只显示种类关着；前台时不弹开着（7 个开着的开关）
    expect(out.match(/aria-checked="true"/g)?.length).toBe(7);
    expect(out.match(/aria-checked="false"/g)?.length).toBe(3);
  });

  it("改过的开关从服务端的设置读（所有浏览器共用）", () => {
    const out = setup((qc) => qc.setQueryData(qk.settings(), { ...DEFAULT_SETTINGS, notify: { ...DEFAULT_SETTINGS.notify, agentTurnEnded: true, kindOnly: true } }))(
      createElement(NotifySettings),
    );
    expect(out.match(/aria-checked="true"/g)?.length).toBe(9);
  });
});

describe("页内提示", () => {
  it("每条是去对应页面的链接，有关闭键；只显示种类时没有正文", () => {
    const store = createToastStore();
    pushToast(store, { tag: "req_1", title: "Agent 审批 · 前端 Dot", body: "要执行 npm test", href: "#/inbox" });
    pushToast(store, { tag: "ntf_1", title: "Dot 出错 · 前端 Dot", body: "", href: "#/dots/dot_1" });
    const out = setup(undefined, store)(createElement(Toasts));
    expect(out).toContain('role="status"');
    expect(out).toContain('href="#/inbox"');
    expect(out).toContain('href="#/dots/dot_1"');
    expect(out).toContain("要执行 npm test");
    expect(out.match(/class="toast-body"/g)?.length).toBe(1);
    expect(out).toContain(notifyText.toastClose);
  });
});
