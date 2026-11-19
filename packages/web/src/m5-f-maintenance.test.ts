// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 F 块的网页，维护中页（m5-spec 10.3、10.4、10.8）：关口是 maintenance 时整页显示。正在搬就显示进度；
// 服务重启时连不上，用最后一次的进度说正在用新位置（或者原地）重启；没在搬就是正在接着启动。关口没开时每秒重拉 GET /system，
// 变回 open 时整个网页重新拉（自动重连）。
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { ApiRequestError } from "./api/client.ts";
import type { ActiveRelocation } from "./api/dataDir.ts";
import { qk } from "./api/keys.ts";
import { GATE_POLL_MS, gatePollInterval, reopened } from "./pages/gate/gate.ts";
import { MaintenancePage, MaintenanceView, disconnectedText, exitedText, maintenanceState, maintenanceText, restartingText } from "./pages/gate/MaintenancePage.tsx";
import { dataDirView } from "./test/fixtures.ts";
import { ssr } from "./test/ssr.ts";

const active = (over: Partial<ActiveRelocation> = {}): ActiveRelocation => ({
  active: true,
  moveId: "move_1",
  from: "/home/u/.opendots",
  to: "/data/opendots",
  phase: "copying",
  copiedBytes: 268_435_456,
  totalBytes: 1_073_741_824,
  error: null,
  ...over,
});
const offline = new ApiRequestError(0, "network", "无法连接到 OpenDots 服务");

describe("显示什么", () => {
  it("正在搬：进度；连不上时按最后一次的进度说正在重启（搬完了在新位置，没搬成在原地）；没在搬：接着启动或者连不上", () => {
    const moving = dataDirView({ gate: "maintenance", relocation: active() });
    expect(maintenanceState(moving, null)).toEqual({ kind: "relocating", r: active() });
    expect(maintenanceState(dataDirView({ relocation: active({ phase: "restarting" }) }), offline)).toEqual({
      kind: "restarting",
      failed: false,
      to: "/data/opendots",
    });
    expect(maintenanceState(dataDirView({ relocation: active({ phase: "failed", error: "你取消了" }) }), offline)).toEqual({
      kind: "restarting",
      failed: true,
      to: "/home/u/.opendots",
    });
    expect(maintenanceState(dataDirView({ relocation: active({ phase: "switching" }) }), offline)).toMatchObject({ kind: "restarting", failed: false });
    expect(maintenanceState(dataDirView(), null)).toEqual({ kind: "starting" });
    expect(maintenanceState(undefined, null)).toEqual({ kind: "starting" });
    expect(maintenanceState(undefined, offline)).toEqual({ kind: "offline" });
    expect(restartingText({ failed: false, to: "/data/opendots" })).toBe("已经搬到 /data/opendots，正在用新位置重启。");
    expect(restartingText({ failed: true, to: "/home/u/.opendots" })).toContain("没搬成，正在原来的位置");
  });

  it("别的阶段断线不说已经搬到新位置（审查 F-01）：停下、复制、核对、放主密钥时只说断开了、搬家还没完成、数据还在原处", () => {
    for (const phase of ["quiescing", "copying", "verifying", "master_key"] as const) {
      const s = maintenanceState(dataDirView({ relocation: active({ phase }) }), offline);
      expect(s).toEqual({ kind: "disconnected", from: "/home/u/.opendots", phase });
    }
    const text = disconnectedText({ from: "/home/u/.opendots", phase: "copying" });
    expect(text).toContain("和服务断开了，搬家还没完成");
    expect(text).toContain("数据还在原来的位置 /home/u/.opendots");
    expect(text).not.toContain("已经搬到");
  });

  it("出了收拾不了的意外、服务退出了（exiting）：连着、断开都说已经退出，要你重新启动", () => {
    const exiting = dataDirView({ relocation: active({ phase: "exiting", error: "磁盘满了" }) });
    expect(maintenanceState(exiting, null)).toEqual({ kind: "exited", error: "磁盘满了" });
    expect(maintenanceState(exiting, offline)).toEqual({ kind: "exited", error: "磁盘满了" });
    expect(exitedText("磁盘满了")).toContain("OpenDots 已经退出，不会自己重启。重新启动它");
  });

  it("自动重连：关口没开时每秒重拉 /system，开着或者服务退出了不拉；从别的关口变回 open 才整个重拉", () => {
    expect(gatePollInterval({ gate: "maintenance" }, false)).toBe(GATE_POLL_MS);
    expect(gatePollInterval({ gate: "locked" }, false)).toBe(GATE_POLL_MS);
    expect(gatePollInterval({ gate: "open" }, false)).toBe(false);
    expect(gatePollInterval({ gate: "confirm_move" }, true)).toBe(false);
    expect(reopened("maintenance", "open")).toBe(true);
    expect(reopened("locked", "open")).toBe(true);
    expect(reopened(undefined, "open")).toBe(false);
    expect(reopened("open", "open")).toBe(false);
    expect(reopened("maintenance", "maintenance")).toBe(false);
  });
});

describe("维护中页", () => {
  it("正在搬：标题、进度条、阶段、取消", () => {
    const out = ssr((qc) => qc.setQueryData(qk.dataDir(), dataDirView({ gate: "maintenance", relocation: active() })))(createElement(MaintenancePage));
    expect(out).toContain(maintenanceText.relocating);
    expect(out).toContain("<code>/home/u/.opendots</code>");
    expect(out).toContain("<code>/data/opendots</code>");
    expect(out).toContain('role="progressbar"');
    expect(out).toContain("25%");
    expect(out).toContain("正在复制：256 MB / 1.0 GB");
    expect(out).toContain(">取消搬家</button>");
    // 照实说：在跑的 Agent 记为"已中断"，由 Dot 决定接着做；只有 Dot 和定时任务搬完接着跑
    expect(out).toContain("在跑的 Agent 记为“已中断”，搬完后 Dot 会收到通知，由它决定让哪些接着做；Dot 和定时任务搬完接着跑");
  });

  it("切换以后不能取消；没搬成写原因", () => {
    const out = ssr()(createElement(MaintenanceView, { state: { kind: "relocating", r: active({ phase: "failed", error: "核对没过：worktrees/a 变了" }) } }));
    expect(out).toContain("没搬成，正在原地重启");
    expect(out).toContain("核对没过：worktrees/a 变了");
    expect(out).not.toContain("取消搬家");
    // 没搬成时不画进度条，免得满格的进度条旁边写着没搬成（审查 F-14）
    expect(out).not.toContain('role="progressbar"');
  });

  it("重启中、接着启动、连不上：都写连上后自动刷新", () => {
    const restarting = ssr()(createElement(MaintenanceView, { state: { kind: "restarting", failed: false, to: "/data/opendots" } }));
    expect(restarting).toContain("已经搬到 /data/opendots，正在用新位置重启。");
    expect(restarting).toContain(maintenanceText.reconnect);
    const starting = ssr()(createElement(MaintenanceView, { state: { kind: "starting" } }));
    expect(starting).toContain(maintenanceText.starting);
    expect(starting).toContain(maintenanceText.startingBody);
    expect(starting).not.toContain("解锁");
    const off = ssr()(createElement(MaintenanceView, { state: { kind: "offline" } }));
    expect(off).toContain(maintenanceText.offlineTitle);
    expect(off).not.toContain(maintenanceText.starting);
    expect(off).toContain(maintenanceText.offline);
    expect(off).toContain(maintenanceText.reconnect);
    expect(off).not.toContain(maintenanceText.longOffline);
  });

  it("连不上超过 30 秒补一句可能已经退出了；退出了的不再让你等", () => {
    const off = ssr()(createElement(MaintenanceView, { state: { kind: "offline" }, longOffline: true }));
    expect(off).toContain(maintenanceText.longOffline);
    const cut = ssr()(createElement(MaintenanceView, { state: { kind: "disconnected", from: "/home/u/.opendots", phase: "copying" }, longOffline: true }));
    expect(cut).toContain(maintenanceText.disconnected);
    expect(cut).toContain(maintenanceText.longOfflineMoving);
    const exited = ssr()(createElement(MaintenanceView, { state: { kind: "exited", error: null }, longOffline: true }));
    expect(exited).toContain(maintenanceText.exited);
    expect(exited).not.toContain(maintenanceText.longOffline);
  });
});
