// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 6 W 块的网页（m6-spec 10.2）：常规页的"启动和托盘"（自启各状态的显示和按钮，6.2、6.3、6.5、6.6）、"全局暂停"按钮（4.7），
// 每页顶上的暂停横幅（出现、消失、继续），系统信息里的安装方式（开发版的空字段），令牌页 opendots-mcp 命令的引号，
// 没有配对的页面、通知设置的两句话。
import { describe, expect, it } from "vitest";
import { createElement, isValidElement } from "react";
import type { ReactElement, ReactNode } from "react";
import { QueryClient } from "@tanstack/react-query";
import type { AutostartInfo, InstallInfo, PlatformPause, SystemInfo } from "@opendots/contracts";
import { App, PairingGate } from "./App.tsx";
import { autostartCalls } from "./api/autostart.ts";
import { applyCacheOps, planCacheOps } from "./api/cacheUpdates.ts";
import { createApiClient } from "./api/client.ts";
import { commands } from "./api/commands.ts";
import { qk } from "./api/keys.ts";
import { Button } from "./components/Button.tsx";
import { Switch } from "./components/Controls.tsx";
import { PauseBannerView, pausedFromResult, pauseText, refreshPause } from "./components/PlatformPause.tsx";
import { notifyText, t } from "./i18n/zh.ts";
import { GatedMain, unlockText } from "./pages/gate/UnlockGate.tsx";
import { GeneralSettings } from "./pages/settings/GeneralSettings.tsx";
import { AutostartControlView, PlatformPauseSection, PlatformPauseView, StartupSection, StartupView } from "./pages/settings/StartupSettings.tsx";
import type { StartupViewProps } from "./pages/settings/StartupSettings.tsx";
import { SystemInfoSection } from "./pages/settings/SystemInfoSection.tsx";
import { autostartView, channelText, orNone, startupText, switchAction, trayConnected, zipNotes } from "./pages/settings/startup.ts";
import { clientCommands, pairCommands } from "./pages/settings/tokens.ts";
import { stored } from "./test/fixtures.ts";
import { ssr } from "./test/ssr.ts";

// ---------- 小工具 ----------

/** 元素树里找出所有元素；expand 里的函数组件（不用钩子的）展开一层看它画了什么。 */
function elements(node: ReactNode, expand: readonly unknown[] = [], out: ReactElement[] = []): ReactElement[] {
  if (Array.isArray(node)) {
    for (const n of node) elements(n, expand, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  out.push(node);
  const props = node.props as { children?: ReactNode };
  if (typeof node.type === "function" && expand.includes(node.type)) elements((node.type as (p: unknown) => ReactNode)(node.props), expand, out);
  elements(props.children, expand, out);
  return out;
}

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement(node)) return textOf((node.props as { children?: ReactNode }).children);
  return "";
}

/** 树里文字是 label 的那个 Button 的 onClick。 */
function clickButton(tree: ReactNode, label: string, expand: readonly unknown[] = []): void {
  const b = elements(tree, expand).find((e) => e.type === Button && textOf((e.props as { children?: ReactNode }).children) === label);
  if (!b) throw new Error(`找不到按钮“${label}”`);
  (b.props as { onClick: () => void }).onClick();
}

const install = (over: Partial<InstallInfo> = {}): InstallInfo => ({
  channel: "installer",
  installDir: "C:\\Users\\张 O'Neil\\AppData\\Local\\Programs\\OpenDots",
  appDir: "C:\\Users\\张 O'Neil\\AppData\\Local\\Programs\\OpenDots\\app",
  nodePath: "C:\\Users\\张 O'Neil\\AppData\\Local\\Programs\\OpenDots\\node\\node.exe",
  nodeVersion: "26.13.1",
  arch: "x64",
  commit: "522cc43a1b2c3d4e5f60718293a4b5c6d7e8f901",
  builtAt: "2026-11-21T03:00:00.000Z",
  ...over,
});

const devInstall: InstallInfo = {
  channel: "dev",
  installDir: null,
  appDir: null,
  nodePath: "/usr/local/bin/node",
  nodeVersion: "26.13.1",
  arch: "x64",
  commit: null,
  builtAt: null,
};

const PAUSE: PlatformPause = { since: "2026-11-21T02:00:00.000Z", by: "tray", pauseId: "cmd_1" };

function system(over: Partial<SystemInfo> = {}): SystemInfo {
  return {
    version: "0.6.0",
    dataDir: "C:\\Users\\u\\AppData\\Local\\OpenDots\\data",
    platform: "win32",
    checks: { node: { version: "26.13.1", ok: true }, sqlite: { version: "3.51.0", fts5: true, trigram: true }, git: { version: "git version 2.47.0", ok: true } },
    codex: { version: null, loggedIn: null, models: [], windowsSandbox: null, message: null },
    maxConcurrentAgents: 6,
    runningAgents: 0,
    gate: "open",
    install: install(),
    tray: { connected: true, trayVersion: "0.6.0" },
    paused: null,
    ...over,
  };
}

const info = (over: Partial<AutostartInfo> = {}): AutostartInfo => ({
  status: "off",
  command: '"C:\\Users\\u\\AppData\\Local\\Programs\\OpenDots\\OpenDots.exe" --autostart',
  otherPath: null,
  limitNote: null,
  ...over,
});

const noop = () => {};
const viewProps = (over: Partial<StartupViewProps> = {}): StartupViewProps => ({
  trayConnected: true,
  zipNotes: [],
  info: info(),
  loadError: null,
  pending: false,
  error: null,
  onApply: noop,
  ...over,
});
const renderView = (over: Partial<StartupViewProps> = {}) => ssr()(createElement(StartupView, viewProps(over)));

// ---------- 启动和托盘：自启 ----------

describe("登录时自启：第 6.2 节的表", () => {
  it("on、off 给开关；disabled_by_you 给“重新打开”；other_copy、moved 给“改成这一份”；unsupported 只有一句说明", () => {
    expect(autostartView(info({ status: "on" }), true).control).toEqual({ kind: "switch", on: true });
    expect(autostartView(info({ status: "off" }), true).control).toEqual({ kind: "switch", on: false });
    expect(autostartView(info({ status: "disabled_by_you" }), true).control).toEqual({
      kind: "action",
      note: "你在任务管理器里关掉了",
      label: "重新打开",
      action: "reenable",
    });
    expect(autostartView(info({ status: "other_copy", otherPath: "D:\\OpenDots\\OpenDots.exe" }), true).control).toEqual({
      kind: "action",
      note: "自启指向另一份 OpenDots：D:\\OpenDots\\OpenDots.exe",
      label: "改成这一份",
      action: "repoint",
    });
    expect(autostartView(info({ status: "moved", otherPath: "E:\\旧的\\OpenDots.exe" }), true).control).toMatchObject({ label: "改成这一份", action: "repoint" });
    expect(autostartView(info({ status: "unsupported" }), true).control).toEqual({ kind: "unsupported", note: "这种运行方式不支持在这里设置" });
    expect(switchAction(true)).toBe("enable");
    expect(switchAction(false)).toBe("disable");
  });

  it("服务给的说明照写；没有托盘时“没有托盘连着”那条不再重复（这一节另写在终端里运行时不可用）", () => {
    const noTray = info({ status: "unsupported", command: null, limitNote: "这种运行方式不支持在这里设置：没有托盘连着（在终端里运行时，托盘和自启不可用）" });
    expect(autostartView(noTray, false).limitNote).toBeNull();
    expect(autostartView(info({ status: "unsupported", limitNote: "托盘 2 秒内没有回答，过一会儿再试" }), true).limitNote).toBe("托盘 2 秒内没有回答，过一会儿再试");
    expect(autostartView(info({ status: "on", limitNote: "命令超过 260 个字符，写不进去" }), true).limitNote).toBe("命令超过 260 个字符，写不进去");
    expect(trayConnected(system())).toBe(true);
    expect(trayConnected(system({ tray: { connected: false, trayVersion: null } }))).toBe(false);
    // 老的后台没有 tray：当作没有
    expect(trayConnected(system({ tray: undefined }))).toBe(false);
    expect(trayConnected(undefined)).toBe(false);
  });

  it("开着：开关是开的，拨一下提交 disable；关着：拨一下提交 enable", () => {
    const on = renderView({ info: info({ status: "on" }) });
    expect(on).toMatch(/<button type="button" class="switch" role="switch" aria-checked="true" aria-label="登录时启动"/);
    const off = renderView({ info: info({ status: "off" }) });
    expect(off).toMatch(/role="switch" aria-checked="false" aria-label="登录时启动"/);
    for (const [status, want] of [
      ["on", "disable"],
      ["off", "enable"],
    ] as const) {
      const got: string[] = [];
      const tree = AutostartControlView({ info: info({ status }), tray: true, pending: false, onApply: (a) => got.push(a) });
      const sw = elements(tree).find((e) => e.type === Switch);
      const p = sw!.props as { checked: boolean; onChange: (v: boolean) => void };
      p.onChange(!p.checked);
      expect(got).toEqual([want]);
    }
  });

  it("你在任务管理器里关掉了：写明，给“重新打开”（reenable），没有开关", () => {
    const out = renderView({ info: info({ status: "disabled_by_you" }) });
    expect(out).toContain("你在任务管理器里关掉了");
    expect(out).toContain(">重新打开</button>");
    expect(out).not.toContain('role="switch"');
    const got: string[] = [];
    clickButton(AutostartControlView({ info: info({ status: "disabled_by_you" }), tray: true, pending: false, onApply: (a) => got.push(a) }), "重新打开");
    expect(got).toEqual(["reenable"]);
  });

  it("指向另一份：写出那一份的路径，给“改成这一份”（repoint）；指向的已经不在了也给", () => {
    const out = renderView({ info: info({ status: "other_copy", otherPath: "D:\\Tools\\OpenDots\\OpenDots.exe" }) });
    expect(out).toContain("自启指向另一份 OpenDots：D:\\Tools\\OpenDots\\OpenDots.exe");
    expect(out).toContain(">改成这一份</button>");
    expect(out).not.toContain('role="switch"');
    const got: string[] = [];
    clickButton(AutostartControlView({ info: info({ status: "other_copy", otherPath: "D:\\x.exe" }), tray: true, pending: false, onApply: (a) => got.push(a) }), "改成这一份");
    clickButton(AutostartControlView({ info: info({ status: "moved", otherPath: "E:\\旧的\\OpenDots.exe" }), tray: true, pending: false, onApply: (a) => got.push(a) }), "改成这一份");
    expect(got).toEqual(["repoint", "repoint"]);
    expect(renderView({ info: info({ status: "moved", otherPath: "E:\\旧的\\OpenDots.exe" }) })).toContain("自启指向的那一份 OpenDots 已经不在了：E:\\旧的\\OpenDots.exe");
  });

  it("没有托盘（终端里运行）：写“在终端里运行时，托盘和自启不可用”和“这种运行方式不支持在这里设置”，不重复服务给的那条", () => {
    const out = renderView({
      trayConnected: false,
      info: info({ status: "unsupported", command: null, limitNote: "这种运行方式不支持在这里设置：没有托盘连着（在终端里运行时，托盘和自启不可用）" }),
    });
    expect(out).toContain('<p class="section-desc">在终端里运行时，托盘和自启不可用。</p>');
    expect(out).toContain("这种运行方式不支持在这里设置");
    expect(out).not.toContain("没有托盘连着");
    expect(out).not.toContain('role="switch"');
    // 有托盘、但不支持（比如托盘没回答）：不写终端那句，照写服务给的原因
    const slow = renderView({ info: info({ status: "unsupported", limitNote: "托盘 2 秒内没有回答，过一会儿再试" }) });
    expect(slow).not.toContain("在终端里运行时");
    expect(slow).toContain('<div class="autostart-limit">托盘 2 秒内没有回答，过一会儿再试</div>');
  });

  it("口令模式下的说明一直在；压缩包版才写删文件夹之前先关自启（和挪了文件夹以后第一次登录不会自启）", () => {
    const plain = renderView();
    expect(plain).toContain("口令模式下，开机后不解锁，Dot、Agent 和定时任务都不会跑。");
    expect(plain).not.toContain("删掉这个文件夹之前");
    expect(zipNotes(install({ channel: "zip" }))).toEqual([startupText.zipDelete, startupText.zipMove]);
    expect(zipNotes(install({ channel: "installer" }))).toEqual([]);
    expect(zipNotes(install({ channel: "tar" }))).toEqual([]);
    expect(zipNotes(devInstall)).toEqual([]);
    expect(zipNotes(undefined)).toEqual([]);
    const zip = renderView({ zipNotes: zipNotes(install({ channel: "zip" })) });
    expect(zip).toContain("删掉这个文件夹之前，先关掉“登录时启动”。");
    expect(zip).toContain("挪了这个文件夹的话，挪完以后的第一次登录不会自动启动");
    expect(zip).toContain("口令模式下，开机后不解锁");
  });

  it("还没问到写“正在问托盘……”；正在改时按钮、开关置灰；出错照服务端的说法显示", () => {
    expect(renderView({ info: undefined })).toContain("正在问托盘……");
    expect(renderView({ info: info({ status: "on" }), pending: true })).toMatch(/role="switch" aria-checked="true" aria-label="登录时启动" disabled=""/);
    expect(renderView({ info: info({ status: "disabled_by_you" }), pending: true })).toContain('disabled="">正在改……</button>');
    const err = new (class extends Error {})("托盘没能改登录时自启：拒绝访问");
    expect(renderView({ error: err })).toContain("托盘没能改登录时自启：拒绝访问");
  });

  it("接口：GET /api/v1/autostart，POST 带 {action}，都不带 commandId", async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const api = createApiClient({
      fetch: (async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        return new Response(JSON.stringify(info({ status: "on" })), { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch,
    });
    expect((await autostartCalls.info(api)).status).toBe("on");
    expect((await autostartCalls.apply(api, "reenable")).status).toBe("on");
    expect(calls[0]!.url).toBe("/api/v1/autostart");
    expect(calls[0]!.init?.method).toBeUndefined();
    expect(calls[1]!.url).toBe("/api/v1/autostart");
    expect(calls[1]!.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[1]!.init?.body))).toEqual({ action: "reenable" });
  });

  it("常规页里有“启动和托盘”：从缓存里的 GET /system 和 GET /autostart 画出来（压缩包版写删文件夹那句）", () => {
    const out = ssr((qc) => {
      qc.setQueryData(qk.system(), system({ install: install({ channel: "zip" }) }));
      qc.setQueryData(qk.autostart(), info({ status: "disabled_by_you" }));
    })(createElement(StartupSection));
    expect(out).toContain("<h2>启动和托盘</h2>");
    expect(out).toContain("你在任务管理器里关掉了");
    expect(out).toContain("删掉这个文件夹之前，先关掉“登录时启动”。");
    expect(out).not.toContain("在终端里运行时");
  });
});

// ---------- 全局暂停 ----------

describe("全局暂停：横幅和常规页的按钮（第 4.7 节、10.2）", () => {
  it("横幅照 10.2 的原话，带“继续”；点“继续”调 onResume；正在继续时置灰；出错照服务端的说法（锁定时 423）", () => {
    expect(pauseText.banner).toBe("已暂停：Dot 不处理消息，排队的 Agent 和信息搜集不启动。Codex、dsh 已经在跑的命令会跑完。");
    let resumed = 0;
    clickButton(PauseBannerView({ pending: false, error: null, onResume: () => resumed++ }), "继续");
    expect(resumed).toBe(1);
    const out = ssr()(createElement(PauseBannerView, { pending: false, error: null, onResume: noop }));
    expect(out).toContain(pauseText.banner);
    expect(out).toContain('<button type="button" class="btn btn-primary btn-sm">继续</button>');
    expect(ssr()(createElement(PauseBannerView, { pending: true, error: null, onResume: noop }))).toContain('disabled="">正在继续……</button>');
    const locked = ssr()(createElement(PauseBannerView, { pending: false, error: new (class extends Error {})("已锁定：先解锁"), onResume: noop }));
    expect(locked).toContain("已锁定：先解锁");
  });

  it("每页顶上：GET /system 的 paused 有值才有横幅；platform.paused 来了出现，platform.resumed 来了消失，页面一直在 main-scope 里", () => {
    let qc!: QueryClient;
    const render = ssr((q) => {
      qc = q;
      q.setQueryData(qk.system(), system());
    });
    const page = createElement("p", null, "页面");
    const before = render(createElement(GatedMain, { readOnly: false, children: page }));
    expect(before).not.toContain(pauseText.banner);
    expect(before).toContain('<div class="main-scope"><p>页面</p></div>');
    applyCacheOps(qc, planCacheOps(stored({ type: "platform.paused", payload: PAUSE })));
    expect(qc.getQueryData<SystemInfo>(qk.system())?.paused).toEqual(PAUSE);
    const paused = render(createElement(GatedMain, { readOnly: false, children: page }));
    expect(paused).toContain(pauseText.banner);
    expect(paused).toContain('<div class="main-scope"><p>页面</p></div>');
    // 横幅在 main-banners 里、页面前面
    expect(paused.indexOf(pauseText.banner)).toBeLessThan(paused.indexOf("页面"));
    applyCacheOps(qc, planCacheOps(stored({ type: "platform.resumed", payload: { at: "2026-11-21T03:00:00.000Z", by: "web" } })));
    expect(qc.getQueryData<SystemInfo>(qk.system())?.paused).toBeNull();
    expect(render(createElement(GatedMain, { readOnly: false, children: page }))).not.toContain(pauseText.banner);
  });

  it("事件到缓存：先就地改 paused，再重拉一次 GET /system（正在飞的旧请求不会盖掉）", () => {
    expect(planCacheOps(stored({ type: "platform.paused", payload: PAUSE }))).toEqual([
      { op: "patch", key: ["system"], patch: { paused: PAUSE } },
      { op: "invalidate", key: ["system"] },
    ]);
    expect(planCacheOps(stored({ type: "platform.resumed", payload: { at: "x", by: "tray" } }))).toEqual([
      { op: "patch", key: ["system"], patch: { paused: null } },
      { op: "invalidate", key: ["system"] },
    ]);
  });

  it("只读模式（锁定后先只看看）：“继续”置灰，只读横幅的“解锁”照常能点", () => {
    const out = ssr((q) => q.setQueryData(qk.system(), system({ gate: "locked", paused: PAUSE })))(
      createElement(GatedMain, { readOnly: true, children: createElement("p", null, "x") }),
    );
    expect(out).toContain(unlockText.banner);
    expect(out).toContain(pauseText.banner);
    expect(out).toMatch(/<button type="button" class="btn btn-primary btn-sm">解锁<\/button>/);
    expect(out).toMatch(/<button type="button" class="btn btn-primary btn-sm" disabled="" title="只读模式：先解锁才能改">继续<\/button>/);
  });

  it("老的后台没有 paused：没有横幅，常规页也没有暂停那一节", () => {
    const old = system();
    delete old.paused;
    const render = ssr((q) => q.setQueryData(qk.system(), old));
    expect(render(createElement(GatedMain, { readOnly: false, children: "x" }))).not.toContain(pauseText.banner);
    expect(render(createElement(PlatformPauseSection))).toBe("");
  });

  it("常规页：没暂停时“暂停所有工作”按钮，旁边写同样的话；暂停着时换成横幅那句和“继续”", () => {
    const running = ssr((q) => q.setQueryData(qk.system(), system()))(createElement(PlatformPauseSection));
    expect(running).toContain("<h2>全局暂停</h2>");
    expect(running).toContain("暂停后：Dot 不处理消息，排队的 Agent 和信息搜集不启动。Codex、dsh 已经在跑的命令会跑完。");
    expect(running).toContain('<button type="button" class="btn">暂停所有工作</button>');
    const paused = ssr((q) => q.setQueryData(qk.system(), system({ paused: PAUSE })))(createElement(PlatformPauseSection));
    expect(paused).toContain(pauseText.banner);
    expect(paused).toContain('<button type="button" class="btn btn-primary">继续</button>');
    let p = 0;
    let r = 0;
    clickButton(PlatformPauseView({ paused: false, pending: false, error: null, onPause: () => p++, onResume: () => r++ }), "暂停所有工作");
    clickButton(PlatformPauseView({ paused: true, pending: false, error: null, onPause: () => p++, onResume: () => r++ }), "继续");
    expect([p, r]).toEqual([1, 1]);
    expect(ssr()(createElement(PlatformPauseView, { paused: false, pending: true, error: null, onPause: noop, onResume: noop }))).toContain('disabled="">正在暂停……</button>');
  });

  it("命令：POST /platform/pause、/platform/resume，请求体只有 commandId（via 由服务端固定成 web）", async () => {
    expect(commands.platformPause()).toEqual({ method: "POST", path: "/platform/pause", body: {} });
    expect(commands.platformResume()).toEqual({ method: "POST", path: "/platform/resume", body: {} });
    const calls: { url: string; body: unknown }[] = [];
    const api = createApiClient({
      newCommandId: () => "cmd_w1",
      fetch: (async (url: string, init?: RequestInit) => {
        calls.push({ url, body: JSON.parse(String(init?.body)) });
        return new Response(JSON.stringify({ commandId: "cmd_w1", sequence: 9, result: { resumedDotIds: [] } }), { status: 200 });
      }) as typeof fetch,
    });
    const s = commands.platformResume();
    await api.command(s.method, s.path, s.body);
    expect(calls).toEqual([{ url: "/api/v1/platform/resume", body: { commandId: "cmd_w1" } }]);
  });

  it("命令成功后马上改缓存里的 paused（继续 → null；暂停 → 结果里的标记），再重拉；失败只重拉", () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
    qc.setQueryData(qk.system(), system({ paused: PAUSE }));
    refreshPause(qc, null);
    expect(qc.getQueryData<SystemInfo>(qk.system())?.paused).toBeNull();
    expect(qc.getQueryState(qk.system())?.isInvalidated).toBe(true);
    const res = { commandId: "c", sequence: 1, result: { paused: PAUSE, alreadyPaused: false, pausedDotIds: [], interruptedAgentIds: [], stoppedInfoTaskIds: [] } };
    expect(pausedFromResult(res)).toEqual(PAUSE);
    expect(pausedFromResult({ commandId: "c", sequence: 1 })).toBeUndefined();
    refreshPause(qc, pausedFromResult(res));
    expect(qc.getQueryData<SystemInfo>(qk.system())?.paused).toEqual(PAUSE);
    refreshPause(qc);
    expect(qc.getQueryData<SystemInfo>(qk.system())?.paused).toEqual(PAUSE);
    // 缓存里没有 GET /system 时不凭空建一个
    const empty = new QueryClient();
    refreshPause(empty, null);
    expect(empty.getQueryData(qk.system())).toBeUndefined();
  });

  it("常规页把两节放在表单下面、系统信息上面", () => {
    const out = ssr((q) => {
      q.setQueryData(qk.system(), system());
      q.setQueryData(qk.autostart(), info({ status: "on" }));
    })(createElement(GeneralSettings));
    const at = (s: string) => out.indexOf(s);
    expect(at("<h2>全局暂停</h2>")).toBeGreaterThan(0);
    expect(at("<h2>启动和托盘</h2>")).toBeGreaterThan(at("<h2>全局暂停</h2>"));
    expect(at("安装方式")).toBeGreaterThan(at("<h2>启动和托盘</h2>"));
  });
});

// ---------- 系统信息 ----------

describe("系统信息里的安装方式（10.2）", () => {
  it("安装版：安装方式、安装位置、架构、commit 和构建时间；Node 版本在自检那一行", () => {
    const out = ssr((q) => q.setQueryData(qk.system(), system()))(createElement(SystemInfoSection));
    expect(out).toContain("安装方式</div><div class=\"v\">安装版</div>");
    expect(out).toContain("<code>C:\\Users\\张 O&#x27;Neil\\AppData\\Local\\Programs\\OpenDots</code>");
    expect(out).toContain("架构</div><div class=\"v\">x64</div>");
    expect(out).toContain("<code>522cc43a1b2c3d4e5f60718293a4b5c6d7e8f901</code>");
    expect(out).toContain("构建于 ");
    expect(out).toContain("Node</div><div class=\"v\"><span>26.13.1</span>");
  });

  it("开发版：安装位置、commit 是 null，照实写“没有（开发版直接跑源码）”，不写构建时间", () => {
    const out = ssr((q) => q.setQueryData(qk.system(), system({ install: devInstall })))(createElement(SystemInfoSection));
    expect(out).toContain("安装方式</div><div class=\"v\">开发版（直接跑源码）</div>");
    expect(out).toContain("安装位置</div><div class=\"v\">没有（开发版直接跑源码）</div>");
    expect(out).toContain("commit</div><div class=\"v\">没有（开发版直接跑源码）</div>");
    expect(out).not.toContain("构建于");
    expect(out).not.toContain("null");
  });

  it("各种安装方式的文字；不是开发版却缺了写“不知道”；老的后台没有 install 不写这几行", () => {
    expect(channelText("installer")).toBe("安装版");
    expect(channelText("zip")).toBe("压缩包版（Windows）");
    expect(channelText("tar")).toBe("压缩包版（Linux）");
    expect(channelText("dev")).toBe("开发版（直接跑源码）");
    expect(channelText("msix")).toBe("msix");
    expect(orNone(null, "dev")).toBe("没有（开发版直接跑源码）");
    expect(orNone(null, "zip")).toBe("不知道");
    expect(orNone("D:\\x", "zip")).toBe("D:\\x");
    const out = ssr((q) => q.setQueryData(qk.system(), system({ install: undefined })))(createElement(SystemInfoSection));
    expect(out).not.toContain("安装方式");
    expect(out).toContain("数据目录");
  });
});

// ---------- 令牌页的命令 ----------

describe("令牌页：opendots-mcp 的命令照 mcpShim 拼（10.2）", () => {
  const dir = "C:\\Users\\张 O'Neil\\AppData\\Local\\Programs\\OpenDots";
  const shim = {
    nodePath: `${dir}\\node\\node.exe`,
    scriptPath: `${dir}\\app\\opendots-mcp.mjs`,
    clientsDir: "C:\\Users\\张 O'Neil\\AppData\\Roaming\\OpenDots\\clients",
    platform: "win32",
  };

  it("安装版：PowerShell 是 & \"<安装目录>\\node\\node.exe\" \"<安装目录>\\app\\opendots-mcp.mjs\"；空格、中文、单引号照原样在双引号里", () => {
    expect(pairCommands("ABCD-EFGH-JKLM", "http://127.0.0.1:7787", shim)).toEqual([
      {
        shell: "powershell",
        text: `& "${dir}\\node\\node.exe" "${dir}\\app\\opendots-mcp.mjs" pair ABCD-EFGH-JKLM --url http://127.0.0.1:7787`,
      },
      { shell: "cmd", text: `"${dir}\\node\\node.exe" "${dir}\\app\\opendots-mcp.mjs" pair ABCD-EFGH-JKLM --url http://127.0.0.1:7787` },
    ]);
    // 接到 Claude Code、Codex 的命令和小程序 pair 打印的一字不差（server 的 nextStepCommands）
    const c = clientCommands("tok_1", shim);
    expect(c.claude[1]).toBe(
      `claude mcp add --scope user opendots -- "${dir}\\node\\node.exe" "${dir}\\app\\opendots-mcp.mjs" --token-file "C:\\Users\\张 O'Neil\\AppData\\Roaming\\OpenDots\\clients\\tok_1.json"`,
    );
    expect(c.codex[1]).toBe(
      `codex mcp add opendots -- "${dir}\\node\\node.exe" "${dir}\\app\\opendots-mcp.mjs" --token-file "C:\\Users\\张 O'Neil\\AppData\\Roaming\\OpenDots\\clients\\tok_1.json"`,
    );
  });

  it("PowerShell 的双引号里 $、反引号、弯双引号前加反引号（cmd 那条照原样）；弯单引号不用管", () => {
    const odd = { ...shim, nodePath: "D:\\a$b`c\\我的“工具”\\it’s\\node\\node.exe", scriptPath: "D:\\x\\app\\opendots-mcp.mjs" };
    const [ps, cmd] = pairCommands("ABCD-EFGH-JKLM", "http://127.0.0.1:7787", odd);
    expect(ps!.text).toBe('& "D:\\a`$b``c\\我的`“工具`”\\it’s\\node\\node.exe" "D:\\x\\app\\opendots-mcp.mjs" pair ABCD-EFGH-JKLM --url http://127.0.0.1:7787');
    expect(cmd!.text).toBe('"D:\\a$b`c\\我的“工具”\\it’s\\node\\node.exe" "D:\\x\\app\\opendots-mcp.mjs" pair ABCD-EFGH-JKLM --url http://127.0.0.1:7787');
  });
});

// ---------- 没有配对、通知设置 ----------

describe("没有配对的页面、通知设置的那句话（10.2）", () => {
  it("没有配对：托盘菜单的“配对新的浏览器”，终端里输入 p 回车", () => {
    expect(t.auth.body).toBe("在任务栏右下角的 OpenDots 图标上点右键，选“配对新的浏览器”。在终端里运行的，输入 p 回车。");
    const out = ssr()(createElement(PairingGate));
    expect(out).toContain(t.auth.title);
    expect(out).toContain(t.auth.body);
    expect(out).not.toContain("一次性的配对链接");
    expect(App).toBeTypeOf("function");
  });

  it("通知：关掉网页后由托盘弹出气泡（只在 Windows 的安装版和压缩包版里），不再说关掉网页就收不到", () => {
    expect(notifyText.honest).toContain("关掉网页后由托盘弹出气泡（只在 Windows 的安装版和压缩包版里）");
    expect(notifyText.honest).not.toContain("就收不到");
    expect(notifyText.honest).not.toContain("要等托盘程序");
  });
});
