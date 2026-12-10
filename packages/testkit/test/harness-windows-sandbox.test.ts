// SPDX-License-Identifier: GPL-3.0-or-later
// 通用场景的假 Windows 边界；不验证真实沙箱隔离，真实探测由 server 的专用测试覆盖。
import { afterEach, expect, test, vi } from "vitest";
import { Scenario } from "../src/scenario.ts";
import { MOCK_WINDOWS_SANDBOX_MESSAGE, mockWindowsSandboxRuntime } from "../src/mock-windows-sandbox.ts";

let scenario: Scenario | null = null;
afterEach(async () => { await scenario?.close(); scenario = null; });

test("假 Windows 沙箱不会执行系统探测、readiness、初始化，也不放行真实检查命令", async () => {
  const realBoundary = vi.fn(() => { throw new Error("must not call a real sandbox boundary"); });
  const runtime = mockWindowsSandboxRuntime({
    platform: "win32", mode: () => "auto", stored: () => null,
    probe: realBoundary, elevatedReadiness: realBoundary, prepareElevated: realBoundary, setup: realBoundary,
  });
  await runtime.select();
  expect((await runtime.acquire()).impl).toBe("mxc");
  expect(await runtime.checkSandbox()).toEqual({ unavailable: MOCK_WINDOWS_SANDBOX_MESSAGE });
  expect(runtime.setup).toBeUndefined();
  expect(realBoundary).not.toHaveBeenCalled();
});

test.runIf(process.platform === "win32")("Windows Scenario 通过显式假边界启动，找不到真实 codex 也不影响假智能体流程", async () => {
  scenario = await Scenario.create({ app: { codexBinary: "C:\\opendots-test-no-real-codex\\codex.exe" } });
  expect(scenario.app.store.system()?.codex.windowsSandbox).toMatchObject({ effective: "mxc", probeMessage: MOCK_WINDOWS_SANDBOX_MESSAGE });
  expect(scenario.find("processes").filter((p) => p.ownerKind === "check_run")).toEqual([]);
});
