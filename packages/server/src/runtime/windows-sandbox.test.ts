// SPDX-License-Identifier: GPL-3.0-or-later
// Windows 沙箱的运行时状态：选出来的实现马上生效（不用重启），项目检查的 -c 配置，初始化失败不重试。
import type { SystemStatus, WindowsSandboxMode } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { EffectFatalError } from "../types.ts";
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
    setup: async () => ({ readiness: "ready", message: null }),
    ...over,
  });
  return { rt, calls, setMode: (m: WindowsSandboxMode) => (mode = m), setStored: (s: Stored) => (stored = s) };
}

describe("createWindowsSandboxRuntime", () => {
  it("不是 Windows：不检查、不选、没有初始化入口", async () => {
    const calls: string[] = [];
    const rt = createWindowsSandboxRuntime({
      platform: "linux",
      mode: () => "auto",
      stored: () => null,
      probe: async (impl) => (calls.push(impl), { ok: true, message: null }),
      setup: async () => ({ readiness: null, message: null }),
    });
    expect(await rt.select()).toBeNull();
    expect(rt.effective()).toBeNull();
    expect(rt.status(null, null)).toBeNull();
    expect(rt.checkSandbox()).toEqual({});
    expect(rt.setup).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("全新安装：探测完之前没有实现（检查直接失败），选出来之后马上生效", async () => {
    const t = make();
    expect(t.rt.effective()).toBeNull();
    expect(t.rt.checkSandbox()).toEqual({ unavailable: NO_WINDOWS_SANDBOX });
    const sel = await t.rt.select();
    expect(sel).toMatchObject({ effective: "elevated", probeOk: true });
    expect(t.calls).toEqual(["mxc", "elevated"]);
    expect(t.rt.effective()).toBe("elevated");
    expect(t.rt.checkSandbox()).toEqual({ extraConfig: ['windows.sandbox="elevated"'] });
    expect(t.rt.status(sel, "ready")).toEqual({
      mode: "auto",
      effective: "elevated",
      readiness: "ready",
      probeOk: true,
      probeMessage: "mxc 不可用，改用 elevated（mxc 的就绪检查没通过：超时）",
      setupInProgress: false,
    });
  });

  it("重启后探测完之前用读模型里上一次的结果；保留正在初始化的标记", async () => {
    const t = make();
    t.setStored({ mode: "auto", effective: "mxc", readiness: "ready", probeOk: true, probeMessage: null, setupInProgress: true });
    expect(t.rt.effective()).toBe("mxc");
    expect(t.rt.checkSandbox()).toEqual({ extraConfig: ['windows.sandbox="mxc"'] });
    const sel = await t.rt.select();
    expect(t.rt.status(sel, "notConfigured")).toMatchObject({ effective: "elevated", setupInProgress: true, readiness: "notConfigured" });
  });

  it("设置改成指定实现：只检查它，不通过就没有实现", async () => {
    const t = make();
    t.setMode("mxc");
    const sel = await t.rt.select();
    expect(t.calls).toEqual(["mxc"]);
    expect(t.rt.effective()).toBeNull();
    expect(t.rt.status(sel, null)).toMatchObject({ mode: "mxc", effective: null, probeOk: false, probeMessage: "mxc 的就绪检查没通过：超时" });
  });

  it("初始化失败：变成不重试的错误", async () => {
    const t = make({
      setup: async () => {
        throw new Error("Windows 沙箱初始化失败：UAC 被拒绝");
      },
    });
    const e = await t.rt.setup!(new AbortController().signal).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(EffectFatalError);
    expect((e as Error).message).toBe("Windows 沙箱初始化失败：UAC 被拒绝");
    expect(await make().rt.setup!(new AbortController().signal)).toEqual({ readiness: "ready", message: null });
  });
});
