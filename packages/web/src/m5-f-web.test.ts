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
import { CreateTokenForm, TokenDetail, TokenDrawer, TokensSettings, tokenDrawerItem } from "./pages/settings/TokensSettings.tsx";
import { rememberPairing } from "./api/tokens.ts";
import { tokenText } from "./i18n/zh.ts";
import { dot, notification, runtime, tokenView } from "./test/fixtures.ts";
import { ssr } from "./test/ssr.ts";
import { NotificationCard, localizeIsoTimes } from "./components/NotificationCard.tsx";
import { ViaToken, viaTokenText } from "./components/ViaClient.tsx";
import { friendlyTime } from "./pages/dots/time.ts";
import { DotForm } from "./pages/dots/DotForm.tsx";
import { BrainSettings } from "./pages/settings/BrainSettings.tsx";
import { brainText } from "./i18n/zh.ts";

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
    // 状态写地址的问题，不写成浏览器不支持（审查 F-NT-4）
    expect(v.state).toBe("这个地址不能弹");
    expect(v.hint).toContain("http://127.0.0.1:8080");
    expect(v.hint).toContain("http://localhost:8080");
    expect(v.hint).toContain("各开一次");
    expect(pagePort({ port: "", protocol: "http:" })).toBe("80");
    expect(pagePort({ port: "", protocol: "https:" })).toBe("443");
    expect(pagePort({ port: "7787", protocol: "http:" })).toBe("7787");
  });

  it("页面照实写只在开着网页时才弹；九个分类开关（里程碑 7 加了“机器连接”）按默认值；有'前台时不弹'和'只显示种类'", () => {
    const out = setup()(createElement(NotifySettings));
    expect(out).toContain(notifyText.honest);
    for (const [title] of Object.values(notifyText.categories)) expect(out).toContain(title);
    expect(out).toContain("前台时不弹");
    expect(out).toContain("只显示种类");
    // 服务端渲染没有 Notification：算这个浏览器不支持
    expect(out).toContain("这个浏览器不支持");
    // 默认：七个开（含机器连接），定时任务触发、Agent 一轮结束和只显示种类关着；前台时不弹开着（8 个开着的开关）
    expect(out.match(/aria-checked="true"/g)?.length).toBe(8);
    expect(out.match(/aria-checked="false"/g)?.length).toBe(3);
  });

  it("改过的开关从服务端的设置读（所有浏览器共用）", () => {
    const out = setup((qc) => qc.setQueryData(qk.settings(), { ...DEFAULT_SETTINGS, notify: { ...DEFAULT_SETTINGS.notify, agentTurnEnded: true, kindOnly: true } }))(
      createElement(NotifySettings),
    );
    expect(out.match(/aria-checked="true"/g)?.length).toBe(10);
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
    mcpShim: { nodePath: "/usr/bin/node", scriptPath: "/opt/opendots/opendots-mcp.mjs", clientsDir: "/home/u/.config/opendots/clients", platform: "linux" },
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
    // 路径用服务端给的，复制就能运行（审查 F-TK-1）
    expect(out).toContain("&quot;/usr/bin/node&quot; &quot;/opt/opendots/opendots-mcp.mjs&quot; pair ABCD-EFGH-JKLM --url");
    expect(out).toContain(
      "claude mcp add --scope user opendots -- &quot;/usr/bin/node&quot; &quot;/opt/opendots/opendots-mcp.mjs&quot; --token-file &quot;/home/u/.config/opendots/clients/tok_2.json&quot;",
    );
    expect(out).not.toContain("&lt;node&gt;");
    expect(out).toContain(tokenText.pathsKnown);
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

  it("详情的名字一行能改名；吊销的不能改，写下一步：新建一个再重新配对；抽屉标题写令牌名（审查 F-TK-2）", () => {
    const render = setup((qc) => {
      fill(qc);
      qc.setQueryData(qk.apiTokenActivity("tok_3"), { items: [] });
    });
    const active = render(createElement(TokenDetail, { tokenId: "tok_1" }));
    expect(active).toMatch(/<dt>名字<\/dt><dd><span class="tok-name-row"><span>笔记本上的 Claude Code<\/span><button[^>]*>改名<\/button><\/span><\/dd>/);
    expect(active).not.toContain(tokenText.nextStep.revoked);
    const revoked = render(createElement(TokenDetail, { tokenId: "tok_3" }));
    expect(revoked).toContain("<span>旧的</span></span>");
    expect(revoked).not.toContain(">改名<");
    expect(revoked).toContain(tokenText.nextStep.revoked);
    expect(revoked).toContain('href="#/settings/tokens/new"');
    const drawer = render(createElement(TokenDrawer, { itemId: "tok_1" }));
    expect(drawer).toContain('<span class="kicker">令牌详情</span><span class="title">笔记本上的 Claude Code</span>');
  });

  it("抽屉打开什么按地址：new 是新建，别的是令牌编号", () => {
    expect(tokenDrawerItem(null)).toBeNull();
    expect(tokenDrawerItem("new")).toEqual({ kind: "new" });
    expect(tokenDrawerItem("tok_1")).toEqual({ kind: "token", id: "tok_1" });
  });
});

describe("Dot 的大脑（m5-spec 2.1、11.2）", () => {
  const st = runtime().status;
  const runtimes = {
    items: [
      runtime(),
      runtime({ id: "rt_c2", name: "工作机的 Codex", status: { ...st, dotToolCheck: { ...st.dotToolCheck!, ok: false, message: "多出了 shell 工具" } } }),
      runtime({ id: "rt_c3", name: "停用的 Codex", enabled: false }),
      runtime({ id: "rt:claude", kind: "claude", name: "Claude Code", claude: { auth: "subscription", configDir: null, executable: null }, status: { ...st, efforts: [], dotToolCheck: null } }),
      runtime({ id: "rt:acp", kind: "acp", name: "dsh" }),
    ],
  };
  const fill = (qc: QueryClient) => {
    qc.setQueryData(qk.projects(), empty);
    qc.setQueryData(qk.runtimes(), runtimes);
  };
  const codexDot = dot({
    model: null,
    brain: { kind: "codex", runtimeId: "rt:codex", model: "gpt-5.5-mini", effort: "high", contextWindow: null, readOnlyCommandsAck: false },
  });

  it("新建表单：大脑三选一，默认直接调模型 API，显示供应商这些", () => {
    const out = setup(fill)(createElement(DotForm, {}));
    for (const [title] of Object.values(brainText.kinds)) expect(out).toContain(title);
    expect(out).toMatch(/name="brain" checked=""/);
    expect(out).toContain(">供应商<");
    expect(out).toContain(">密钥名<");
    // 直接调模型 API 的不写"没有用真模型验收过"
    expect(out).not.toContain(brainText.notAccepted);
  });

  it("选了 Codex、Claude：写明这个大脑还没有用真模型验收过（话说得直白，不带规格编号和字段名）", () => {
    const claudeDot = dot({ model: null, brain: { kind: "claude", runtimeId: "rt:claude", model: null, effort: null, contextWindow: null, readOnlyCommandsAck: false } });
    for (const d of [codexDot, claudeDot]) {
      const out = setup(fill)(createElement(DotForm, { dot: d }));
      expect(out).toContain(`<div class="notice brain-not-accepted"><p>${brainText.notAccepted}</p></div>`);
    }
    expect(brainText.notAccepted).toContain("还没有用真模型验收过");
    expect(brainText.notAccepted).not.toMatch(/[A-Za-z_]|第 \d+ 节|m5|spec/);
  });

  it("外部大脑：隐藏供应商、接口地址、密钥；列 Codex 条目，用不了的灰着写原因；模型下拉带'用默认'", () => {
    const out = setup(fill)(createElement(DotForm, { dot: codexDot }));
    expect(out).not.toContain(">供应商<");
    expect(out).not.toContain(">接口地址<");
    expect(out).not.toContain(">密钥名<");
    expect(out).toContain("工作机的 Codex");
    expect(out).toContain("自带工具关不干净：多出了 shell 工具");
    expect(out).toContain("停用的 Codex");
    expect(out).toContain("已停用");
    // ACP 条目、Claude 条目不在 Codex 的列表里
    expect(out).not.toContain("dsh");
    expect(out.match(/<input[^>]*disabled=""[^>]*>/g)?.filter((x) => x.includes("brain-runtime")).length).toBe(2);
    expect(out).toContain("用默认（gpt-5.5-codex）");
    expect(out).toMatch(/<option value="gpt-5.5-mini" selected="">/);
    expect(out).toMatch(/<option value="high" selected="">/);
    expect(out).toContain("上下文窗口");
    // 改了大脑时的确认框（关着）
    expect(out).toContain(brainText.confirm);
  });

  it("订阅登录的 Claude 条目：再显示一次 D-149 的条款提示，'命令能读到登录凭据'分开写，花费标'订阅，不计费'", () => {
    const claudeDot = dot({ model: null, brain: { kind: "claude", runtimeId: "rt:claude", model: null, effort: null, contextWindow: null, readOnlyCommandsAck: false } });
    const out = setup(fill)(createElement(DotForm, { dot: claudeDot }));
    expect(out).toContain(brainText.subscriptionTerms);
    expect(out).toContain(brainText.subscriptionCreds);
    expect(out).toContain("订阅，不计费");
    // Claude 没探测到强度：不显示强度这一行
    expect(out).not.toContain(brainText.effort);
  });

  it("设置 → Dot 的大脑：dotBrain 的几项按默认值", () => {
    const out = setup()(createElement(BrainSettings));
    for (const k of ["idleStopMin", "codexAutoCompactFraction", "toolTimeoutSec", "compactTimeoutSec", "summaryTimeoutSec", "reseedMaxChars"] as const) {
      expect(out).toContain(brainText[k][0]);
    }
    expect(out).toContain(brainText.claudeCacheTtl[0]);
    expect(out).toMatch(/<option value="1h" selected="">1 小时<\/option>/);
    expect(out).toContain('value="30"');
    expect(out).toContain('value="600"');
  });
});

describe("收件箱里令牌、定时任务的通知（审查 F-NT-2）", () => {
  it("令牌被领取、快到期的带去令牌页的链接，正文里的 UTC 时间换成本地时间；错过的定时任务链到这个 Dot 的定时任务", () => {
    const now = new Date("2026-11-20T00:00:00Z");
    expect(localizeIsoTimes("到期时间 2026-11-27T00:00:00.000Z。到期后……", now)).toBe(`到期时间 ${friendlyTime("2026-11-27T00:00:00.000Z", now)}。到期后……`);
    expect(localizeIsoTimes("没有时间")).toBe("没有时间");
    const render = (n: Parameters<typeof notification>[0]) => ssr()(createElement(NotificationCard, { notification: notification(n) }));
    const claimed = render({ kind: "api_token_claimed", dotId: null, title: "令牌「笔记本」已被领取", body: "如果不是你刚做的，请在设置的令牌页把它吊销。" });
    expect(claimed).toContain('href="#/settings/tokens"');
    expect(claimed).toContain("不是你做的就吊销");
    const expiring = render({ kind: "api_token_expiring", dotId: null, title: "令牌「笔记本」7 天后到期", body: "到期时间 2026-11-27T00:00:00.000Z。" });
    expect(expiring).not.toContain("2026-11-27T00:00:00.000Z");
    expect(expiring).toContain('href="#/settings/tokens"');
    const missed = render({ kind: "schedule_missed", title: "定时任务错过了", body: "错过 2 次" });
    expect(missed).toContain('href="#/schedules?dot=dot_1"');
  });
});

describe("经「名字」查不到名字时不写编号（审查 F-SC-7）", () => {
  it("列表还没读到写“经外部程序”；读到了却没有这个令牌写“经一个已经不在的令牌”，编号只在悬停提示里", () => {
    expect(viaTokenText({ kind: "loading" }, "经", "新建")).toBe("经外部程序新建");
    expect(viaTokenText({ kind: "gone" }, "由外部程序", "新建")).toBe("由外部程序一个已经不在的令牌新建");
    expect(viaTokenText({ kind: "named", name: "CI 脚本" }, "经", "修改")).toBe("经「CI 脚本」修改");
    const loading = setup()(createElement(ViaToken, { tokenId: "tok_9", suffix: "新建" }));
    expect(loading).toContain(">经外部程序新建<");
    expect(loading).not.toContain("tok_9");
    const gone = ssr((qc) => qc.setQueryData(qk.apiTokens(), { items: [tokenView()], nextCursor: null }))(createElement(ViaToken, { tokenId: "tok_9", suffix: "新建" }));
    expect(gone).toContain(">经一个已经不在的令牌新建<");
    expect(gone).toContain('title="外部程序用 API 令牌以你的名义做的（令牌编号 tok_9，已经不在列表里）"');
  });
});
