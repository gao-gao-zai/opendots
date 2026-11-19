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
import { CreateTokenForm, TokenDetail, TokensSettings, tokenDrawerItem } from "./pages/settings/TokensSettings.tsx";
import { rememberPairing } from "./api/tokens.ts";
import { tokenText } from "./i18n/zh.ts";
import { tokenView } from "./test/fixtures.ts";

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

describe("设置 → API 令牌（第 5 节、11.2）", () => {
  const tokens = {
    items: [
      tokenView(),
      tokenView({ id: "tok_2", name: "CI 脚本", scope: "read", status: "pending", claimedAt: null, lastUsedAt: null, expiresAt: null }),
      tokenView({ id: "tok_3", name: "旧的", scope: "admin", status: "revoked", revokedAt: "2026-11-19T07:00:00.000Z" }),
    ],
  };
  const sessions = {
    items: [
      { id: "aaaaaaaaaaaaaaaa", createdAt: "2026-11-18T01:00:00.000Z", expiresAt: "2026-12-18T01:00:00.000Z", lastSeenAt: "2026-11-19T08:00:00.000Z", current: true },
      { id: "bbbbbbbbbbbbbbbb", createdAt: "2026-11-10T01:00:00.000Z", expiresAt: "2026-12-10T01:00:00.000Z", lastSeenAt: "2026-11-11T08:00:00.000Z", current: false },
    ],
  };
  const fill = (qc: QueryClient) => {
    qc.setQueryData(qk.apiTokens(), tokens);
    qc.setQueryData(qk.webSessions(), sessions);
    qc.setQueryData(qk.apiTokenActivity("tok_1"), {
      items: [
        { commandId: "cmd:ext:tok_1:a", commandType: "dot.message.send", status: "accepted", at: "2026-11-19T06:00:00.000Z", error: null },
        { commandId: "cmd:ext:tok_1:b", commandType: "settings.update", status: "rejected", at: "2026-11-19T05:00:00.000Z", error: { code: "forbidden", message: "只读令牌不能做这件事" } },
      ],
    });
    qc.setQueryData(qk.apiTokenActivity("tok_2"), { items: [] });
  };

  it("列表：名字、档位、状态、建立、领取、最后使用、到期；吊销的没有吊销键；底下有网页会话和第 5.12 节的表", () => {
    const out = setup(fill)(createElement(TokensSettings));
    for (const s of ["笔记本上的 Claude Code", "CI 脚本", "旧的", "可操作", "只读", "管理", "有效", "等待领取", "已吊销", "建立", "领取", "最后使用", "到期", "永不"]) {
      expect(out).toContain(s);
    }
    expect(out).toContain('href="#/settings/tokens/tok_2"');
    expect(out).toContain('href="#/settings/tokens/new"');
    // 两个没吊销的令牌各一个吊销键和一个（关着的）确认框，两个网页会话各一个吊销键、共用一个确认框
    expect(out.match(/>吊销</g)?.length).toBe(2 * 2 + 2 + 1);
    expect(out).toContain(tokenText.webTitle);
    expect(out).toContain("这个浏览器");
    expect(out).toContain("浏览器 2");
    expect(out).toContain(tokenText.honestTitle);
    for (const [rule, strength] of tokenText.honestRows) {
      expect(out).toContain(rule);
      expect(out).toContain(strength);
    }
    expect(out).toContain("尽力而为");
    // 用户看到的文字不出现原始编号
    expect(out).not.toContain(">tok_");
  });

  it("新建：档位三选一，每档写能做什么、审批只能在网页上，管理档另写不能改的；有效期默认 90 天", () => {
    const out = setup(fill)(createElement(CreateTokenForm));
    expect(out.match(/type="radio"/g)?.length).toBe(3);
    expect(out.match(new RegExp(tokenText.approvalsWebOnly, "g"))?.length).toBe(3);
    expect(out.match(new RegExp(tokenText.adminLimit, "g"))?.length).toBe(1);
    for (const v of Object.values(tokenText.expiryChoices)) expect(out).toContain(v);
    expect(out).toMatch(/<option value="90d" selected="">90 天<\/option>/);
  });

  it("等待领取的令牌：配对码大字、倒计时、三个标签页的命令；没有配对码时给重新生成", () => {
    const render = setup(fill);
    const none = render(createElement(TokenDetail, { tokenId: "tok_2" }));
    expect(none).toContain(tokenText.pairingNone);
    expect(none).toContain(tokenText.regenerate);
    rememberPairing("tok_2", { code: "ABCD-EFGH-JKLM", expiresAt: new Date(Date.now() + 299_000).toISOString() });
    const out = render(createElement(TokenDetail, { tokenId: "tok_2" }));
    expect(out).toContain("ABCD-EFGH-JKLM");
    expect(out).toMatch(/还剩 [45]:\d\d/);
    for (const tab of Object.values(tokenText.tabs)) expect(out).toContain(tab);
    expect(out).toContain("opendots-mcp pair ABCD-EFGH-JKLM --url");
    expect(out).toContain("claude mcp add --scope user opendots");
  });

  it("有效的令牌：详情列最近的操作（命令种类写成人话，被拒的标出来带原因），有吊销键，不显示配对码", () => {
    const out = setup(fill)(createElement(TokenDetail, { tokenId: "tok_1" }));
    expect(out).toContain("给 Dot 发消息");
    expect(out).toContain("改设置");
    expect(out).toContain("被拒绝");
    expect(out).toContain("只读令牌不能做这件事");
    expect(out).toContain(">吊销<");
    expect(out).not.toContain(tokenText.pairingTitle);
  });

  it("抽屉打开什么按地址：new 是新建，别的是令牌编号", () => {
    expect(tokenDrawerItem(null)).toBeNull();
    expect(tokenDrawerItem("new")).toEqual({ kind: "new" });
    expect(tokenDrawerItem("tok_1")).toEqual({ kind: "token", id: "tok_1" });
  });
});
