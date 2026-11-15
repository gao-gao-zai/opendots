// SPDX-License-Identifier: GPL-3.0-or-later
// Windows 沙箱的运行时状态：选出来的实现马上生效（不用重启），选完之前要用沙箱的都等着（不用读模型里上一次的结果），
// 项目检查的 -c 配置，用 elevated 之前先建好拒绝读取的文件，初始化失败不重试。
import type { SystemStatus, WindowsSandboxMode } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { EffectFatalError } from "../types.ts";
import type { SandboxProbeOutcome, WindowsSandboxImpl } from "../workspace/sandbox-probe.ts";
import { NO_WINDOWS_SANDBOX, createWindowsSandboxRuntime, type WindowsSandboxRuntimeDeps } from "./windows-sandbox.ts";

type Stored = SystemStatus["codex"]["windowsSandbox"];

function make(over: Partial<WindowsSandboxRuntimeDeps> & { results?: Record<string, boolean> } = {}) {
  let mode: WindowsSandboxMode = "auto";
  let stored: Stored = null;
  const calls: string[] = [];
  const results = over.results ?? { mxc: false, elevated: true };
  const rt = createWindowsSandboxRuntime({
    platform: "win32",
    mode: () => mode,
    stored: () => stored,
    probe: async (impl) => {
      calls.push(impl);
      return results[impl] ? { ok: true, message: null } : { ok: false, message: `${impl} 的就绪检查没通过：超时` };
    },
    elevatedReadiness: async () => (calls.push("readiness"), "ready"),
    prepareElevated: () => void calls.push("prepare"),
    setup: async () => ({ readiness: "ready", message: null }),
    ...over,
  });
  return { rt, calls, setMode: (m: WindowsSandboxMode) => (mode = m), setStored: (s: Stored) => (stored = s) };
}

/** 手动放行的探测：probe(impl) 一直挂着，直到 release(impl, ok)。 */
function manualProbe() {
  const waiting = new Map<WindowsSandboxImpl, (r: SandboxProbeOutcome) => void>();
  return {
    probe: (impl: WindowsSandboxImpl) => new Promise<SandboxProbeOutcome>((resolve) => waiting.set(impl, resolve)),
    async release(impl: WindowsSandboxImpl, ok: boolean) {
      for (let i = 0; i < 20 && !waiting.has(impl); i++) await Promise.resolve();
      const r = waiting.get(impl);
      if (!r) throw new Error(`${impl} 没有在等`);
      waiting.delete(impl);
      r(ok ? { ok: true, message: null } : { ok: false, message: `${impl} 不行` });
    },
  };
}

async function settled<T>(p: Promise<T>): Promise<boolean> {
  let done = false;
  void p.then(() => (done = true));
  for (let i = 0; i < 20; i++) await Promise.resolve();
  return done;
}

describe("createWindowsSandboxRuntime", () => {
  it("不是 Windows：不检查、不选、不等，没有初始化入口", async () => {
    const calls: string[] = [];
    const rt = createWindowsSandboxRuntime({
      platform: "linux",
      mode: () => "auto",
      stored: () => null,
      probe: async (impl) => (calls.push(impl), { ok: true, message: null }),
      elevatedReadiness: async () => (calls.push("readiness"), "ready"),
      prepareElevated: () => void calls.push("prepare"),
      setup: async () => ({ readiness: null, message: null }),
    });
    rt.invalidate();
    expect(await rt.select()).toBeNull();
    expect(rt.effective()).toBeNull();
    expect(rt.status(null, null)).toBeNull();
    expect(await rt.checkSandbox()).toEqual({});
    expect(await rt.acquire()).toEqual({ impl: null });
    expect(rt.setup).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("全新安装：选出来之后马上生效", async () => {
    const t = make();
    expect(t.rt.effective()).toBeNull();
    const sel = await t.rt.select();
    expect(sel).toMatchObject({ effective: "elevated", probeOk: true });
    expect(t.calls).toEqual(["mxc", "readiness", "prepare", "elevated"]);
    expect(t.rt.effective()).toBe("elevated");
    expect(await t.rt.checkSandbox()).toEqual({ extraConfig: ['windows.sandbox="elevated"'] });
    expect(t.rt.status(sel, "ready")).toEqual({
      mode: "auto",
      effective: "elevated",
      readiness: "ready",
      probeOk: true,
      probeMessage: "mxc 不可用，改用 elevated（mxc 的就绪检查没通过：超时）",
      setupInProgress: false,
    });
  });

  it("重启后不用读模型里上一次的实现：选完之前项目检查和 Agent 打开都等着（D-165）；保留正在初始化的标记", async () => {
    const m = manualProbe();
    const t = make({ probe: m.probe });
    t.setStored({ mode: "auto", effective: "mxc", readiness: "ready", probeOk: true, probeMessage: null, setupInProgress: true });
    expect(t.rt.effective()).toBeNull();
    // 启动时先回到"待定"，再起执行器。
    t.rt.invalidate();
    const check = t.rt.checkSandbox();
    const open = t.rt.acquire();
    const selecting = t.rt.select();
    expect(await settled(check)).toBe(false);
    expect(await settled(open)).toBe(false);
    await m.release("mxc", false);
    await m.release("elevated", true);
    const sel = await selecting;
    expect(await check).toEqual({ extraConfig: ['windows.sandbox="elevated"'] });
    expect(await open).toEqual({ impl: "elevated" });
    expect(t.rt.status(sel, "notConfigured")).toMatchObject({ effective: "elevated", setupInProgress: true, readiness: "ready" });
  });

  it("设置改了（auto → mxc）：回到待定，新的选择完成之前不用旧的实现", async () => {
    const m = manualProbe();
    const t = make({ probe: m.probe });
    const first = t.rt.select();
    await m.release("mxc", true);
    await first;
    expect(t.rt.effective()).toBe("mxc");
    t.setMode("mxc");
    t.rt.invalidate();
    expect(t.rt.effective()).toBeNull();
    const check = t.rt.checkSandbox();
    expect(await settled(check)).toBe(false);
    const second = t.rt.select();
    await m.release("mxc", false);
    await second;
    expect(await check).toEqual({ unavailable: NO_WINDOWS_SANDBOX });
  });

  it("选的过程中设置又改了：这次的结果不算，等下一次选完", async () => {
    const m = manualProbe();
    const t = make({ probe: m.probe });
    t.setMode("mxc");
    const a = t.rt.select();
    const check = t.rt.checkSandbox();
    t.rt.invalidate(); // 设置又改了，下一次探测已经排上
    await m.release("mxc", true);
    await a;
    expect(await settled(check)).toBe(false);
    expect(t.rt.effective()).toBeNull();
    t.setMode("elevated");
    const b = t.rt.select();
    await m.release("elevated", true);
    await b;
    expect(await check).toEqual({ extraConfig: ['windows.sandbox="elevated"'] });
  });

  it("还没选过就要用沙箱：先自己选一次，不直接判失败（D-165）", async () => {
    const t = make();
    const [check, open] = await Promise.all([t.rt.checkSandbox(), t.rt.acquire()]);
    expect(check).toEqual({ extraConfig: ['windows.sandbox="elevated"'] });
    expect(open).toEqual({ impl: "elevated" });
    // 两个一起等的只跑一次就绪检查（acquire 里还会补建一次文件）。
    expect(t.calls.filter((c) => c === "mxc" || c === "elevated")).toEqual(["mxc", "elevated"]);
  });

  it("设置改了、重新探测还没开始（排在正在等 UAC 的初始化后面）：不用按旧设置选出来的实现", async () => {
    const m = manualProbe();
    const t = make({ probe: m.probe });
    const first = t.rt.select();
    await m.release("mxc", true);
    await first;
    expect(await t.rt.checkSandbox()).toEqual({ extraConfig: ['windows.sandbox="mxc"'] });
    t.setMode("elevated"); // 没有 invalidate：system.probe 还在队列里
    const check = t.rt.checkSandbox();
    expect(await settled(check)).toBe(false);
    await m.release("elevated", true);
    expect(await check).toEqual({ extraConfig: ['windows.sandbox="elevated"'] });
    // 之后排到的探测照常再选一次
    const again = t.rt.select();
    await m.release("elevated", true);
    expect(await again).toMatchObject({ effective: "elevated" });
  });

  it("设置没变、初始化完成后重新探测：也回到待定，等这次选完（不按初始化之前的结果判失败）", async () => {
    let readiness = "notConfigured";
    const t = make({ elevatedReadiness: async () => readiness });
    await t.rt.select();
    expect(await t.rt.checkSandbox()).toEqual({ unavailable: NO_WINDOWS_SANDBOX });
    readiness = "ready";
    t.rt.invalidate();
    const check = t.rt.checkSandbox();
    expect(await settled(check)).toBe(false);
    await t.rt.select();
    expect(await check).toEqual({ extraConfig: ['windows.sandbox="elevated"'] });
  });

  it("设置改成指定实现：只检查它，不通过就没有实现", async () => {
    const t = make();
    t.setMode("mxc");
    const sel = await t.rt.select();
    expect(t.calls).toEqual(["mxc"]);
    expect(t.rt.effective()).toBeNull();
    expect(t.rt.status(sel, null)).toMatchObject({ mode: "mxc", effective: null, probeOk: false, probeMessage: "mxc 的就绪检查没通过：超时" });
  });

  it("elevated 没初始化：不跑它的就绪检查，状态里给出 elevated 的 readiness", async () => {
    const t = make({ elevatedReadiness: async () => "notConfigured" });
    const sel = await t.rt.select();
    expect(t.calls).toEqual(["mxc"]);
    expect(t.rt.status(sel, null)).toMatchObject({ effective: null, probeOk: false, readiness: "notConfigured" });
  });

  it("用 elevated 时每次都先补建拒绝读取的文件；建不了就不用（检查失败、Agent 打不开）", async () => {
    let broken = false;
    const prepared: string[] = [];
    const t = make({
      prepareElevated: () => {
        prepared.push("x");
        if (broken) throw new Error("没能先建好拒绝读取的文件：C:\\Users\\u\\.npmrc 不是文件");
      },
    });
    await t.rt.select();
    expect(prepared).toHaveLength(1);
    expect(await t.rt.acquire()).toEqual({ impl: "elevated" });
    expect(prepared).toHaveLength(2);
    broken = true;
    const c = await t.rt.checkSandbox();
    expect(c.extraConfig).toBeUndefined();
    expect(c.unavailable).toContain(".npmrc 不是文件");
    expect((await t.rt.acquire()).unavailable).toContain(".npmrc 不是文件");
  });

  it("初始化之前也先补建拒绝读取的文件；初始化失败：变成不重试的错误", async () => {
    const order: string[] = [];
    const ok = make({ prepareElevated: () => void order.push("prepare"), setup: async () => (order.push("setup"), { readiness: "ready", message: null }) });
    expect(await ok.rt.setup!(new AbortController().signal)).toEqual({ readiness: "ready", message: null });
    expect(order).toEqual(["prepare", "setup"]);
    const t = make({
      setup: async () => {
        throw new Error("Windows 沙箱初始化失败：UAC 被拒绝");
      },
    });
    const e = await t.rt.setup!(new AbortController().signal).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(EffectFatalError);
    expect((e as Error).message).toBe("Windows 沙箱初始化失败：UAC 被拒绝");
  });
});
