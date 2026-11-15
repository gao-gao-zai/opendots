// SPDX-License-Identifier: GPL-3.0-or-later
// 外部智能体的探测结果（4.4）：可选模型进读模型、登录和版本通知去重、哪些情况要重新探测。
import { describe, expect, it } from "vitest";
import { CoreSim } from "../src/testing.ts";

function status(s: CoreSim, codex: Record<string, unknown>) {
  return s.run("runtime", { type: "system.status", payload: { codex } });
}

const OK = { version: "0.169.0", loggedIn: true, models: ["gpt-a", "gpt-b"], windowsSandbox: null, message: null, versionMessage: null };

function notes(s: CoreSim, kind: string) {
  return s.state.find("notifications", {}).filter((n) => n.kind === kind);
}

describe("system.status", () => {
  it("可选模型存进读模型；versionMessage 不进读模型", () => {
    const s = new CoreSim();
    status(s, OK);
    const sys = s.state.system()!;
    expect(sys.codex.models).toEqual(["gpt-a", "gpt-b"]);
    expect(sys.codex).not.toHaveProperty("versionMessage");
    // 只带部分字段时其余的保留
    status(s, { loggedIn: false });
    expect(s.state.system()!.codex.models).toEqual(["gpt-a", "gpt-b"]);
  });

  it("没登录时发一次 codex_login_required，一直没登录不重复发，登录后再掉线再发", () => {
    const s = new CoreSim();
    status(s, { ...OK, loggedIn: false });
    expect(notes(s, "codex_login_required")).toHaveLength(1);
    expect(notes(s, "codex_login_required")[0]).toMatchObject({ status: "unread", title: "Codex 没有登录" });
    status(s, { ...OK, loggedIn: false });
    status(s, { ...OK, loggedIn: false });
    expect(notes(s, "codex_login_required")).toHaveLength(1);
    status(s, OK);
    expect(notes(s, "codex_login_required")).toHaveLength(1);
    status(s, { ...OK, loggedIn: false });
    expect(notes(s, "codex_login_required")).toHaveLength(2);
  });

  it("登录状态读不到（null）不发通知", () => {
    const s = new CoreSim();
    status(s, { ...OK, loggedIn: null });
    expect(notes(s, "codex_login_required")).toHaveLength(0);
  });

  it("版本和测试过的不同时发 driver_version，每个版本只发一次", () => {
    const s = new CoreSim();
    status(s, OK);
    expect(notes(s, "driver_version")).toHaveLength(0);
    const vm = "Codex 0.170.0 高于测试过的 0.169.0，建议先跑一遍回放测试（D-142）";
    status(s, { ...OK, version: "0.170.0", versionMessage: vm, message: vm });
    status(s, { ...OK, version: "0.170.0", versionMessage: vm, message: vm });
    expect(notes(s, "driver_version")).toHaveLength(1);
    expect(notes(s, "driver_version")[0]).toMatchObject({ title: "Codex 版本 0.170.0", body: vm });
    status(s, { ...OK, version: "0.171.0", versionMessage: "Codex 0.171.0 高于测试过的 0.169.0" });
    expect(notes(s, "driver_version")).toHaveLength(2);
    // 找不到 codex（版本为空）不算版本通知
    status(s, { ...OK, version: null, versionMessage: "找不到 codex，或者读不到它的版本" });
    expect(notes(s, "driver_version")).toHaveLength(2);
  });
  it("版本读不到（改错了 codex 的位置、探测出错）之后恢复：同一个版本不再发 driver_version", () => {
    const s = new CoreSim();
    const vm = "Codex 0.170.0 高于测试过的 0.169.0，建议先跑一遍回放测试（D-142）";
    status(s, { ...OK, version: "0.170.0", versionMessage: vm });
    expect(notes(s, "driver_version")).toHaveLength(1);
    status(s, { ...OK, version: null, loggedIn: null, versionMessage: null, message: "找不到 codex，或者读不到它的版本" });
    expect(s.state.system()!.codex.version).toBeNull();
    status(s, { ...OK, version: "0.170.0", versionMessage: vm });
    expect(notes(s, "driver_version")).toHaveLength(1);
    // 通知已读了也不再发
    s.run("user", { type: "notification.read", payload: { notificationId: notes(s, "driver_version")[0]!.id } });
    status(s, { ...OK, version: null, versionMessage: null });
    status(s, { ...OK, version: "0.170.0", versionMessage: vm });
    expect(notes(s, "driver_version")).toHaveLength(1);
  });

  it("探测本身出错时只带 message：不冲掉已知的版本和登录状态，一直没登录不重复发", () => {
    const s = new CoreSim();
    status(s, { ...OK, loggedIn: false });
    expect(notes(s, "codex_login_required")).toHaveLength(1);
    status(s, { message: "探测失败：超时" });
    expect(s.state.system()!.codex).toMatchObject({ version: "0.169.0", loggedIn: false, message: "探测失败：超时" });
    status(s, { ...OK, loggedIn: false });
    expect(notes(s, "codex_login_required")).toHaveLength(1);
  });
});

describe("重新探测（system.probe）", () => {
  it("codex 的位置、CODEX_HOME、Windows 沙箱的实现改了才重新探测", () => {
    const s = new CoreSim();
    s.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 3 } } });
    expect(s.pending("system.probe")).toHaveLength(0);
    s.run("user", { type: "settings.update", payload: { patch: { codex: { windowsSandbox: "mxc" } } } });
    expect(s.pending("system.probe")).toHaveLength(1);
    s.succeed(s.one("system.probe"));
    s.run("user", { type: "settings.update", payload: { patch: { codex: { windowsSandbox: "mxc" } } } });
    expect(s.pending("system.probe")).toHaveLength(0);
    s.run("user", { type: "settings.update", payload: { patch: { codex: { binary: "/opt/codex" } } } });
    s.succeed(s.one("system.probe"));
    s.run("user", { type: "settings.update", payload: { patch: { codex: { codexHome: "/home/u/.codex2" } } } });
    expect(s.pending("system.probe")).toHaveLength(1);
  });

  it("Windows 沙箱初始化成功后重新探测；失败时不探测，保留失败原因", () => {
    const s = new CoreSim();
    const ws = { mode: "auto", effective: null, readiness: "notConfigured", probeOk: false, probeMessage: "没通过", setupInProgress: false };
    status(s, { ...OK, windowsSandbox: ws });
    s.run("user", { type: "codex.windows_sandbox.setup", payload: {} });
    expect(s.state.system()!.codex.windowsSandbox!.setupInProgress).toBe(true);
    s.succeed(s.one("codex.windows_sandbox_setup"), { readiness: "ready", message: null });
    expect(s.state.system()!.codex.windowsSandbox).toMatchObject({ setupInProgress: false, readiness: "ready" });
    expect(s.pending("system.probe")).toHaveLength(1);
    s.succeed(s.one("system.probe"));

    s.run("user", { type: "codex.windows_sandbox.setup", payload: {} });
    s.fail(s.one("codex.windows_sandbox_setup"), "你在 UAC 里点了取消");
    expect(s.state.system()!.codex.windowsSandbox).toMatchObject({ setupInProgress: false, probeMessage: expect.stringContaining("取消") });
    expect(s.pending("system.probe")).toHaveLength(0);
  });
});
