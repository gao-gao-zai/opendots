// SPDX-License-Identifier: GPL-3.0-or-later
// 仅用于 Scenario 的假智能体：不启动真的 codex、沙箱探测或 UAC。
// 真实命令检查保持不可用，不能把这个假边界当成系统隔离测试。
import type { OpenDotsOptions } from "@opendots/server";

export const MOCK_WINDOWS_SANDBOX_MESSAGE = "Scenario 的假 Windows 沙箱只支持假智能体，不运行真实项目检查";

export const mockWindowsSandboxRuntime: NonNullable<OpenDotsOptions["windowsSandboxRuntime"]> = (deps) => {
  let selected: "mxc" | "elevated" | null = null;
  const select = async () => {
    selected = deps.mode() === "elevated" ? "elevated" : "mxc";
    return { effective: selected, probeOk: true, probeMessage: MOCK_WINDOWS_SANDBOX_MESSAGE };
  };
  return {
    effective: () => selected,
    invalidate: () => { selected = null; },
    select,
    acquire: async () => { if (!selected) await select(); return { impl: selected }; },
    status: () => ({ mode: deps.mode(), effective: selected, readiness: null, probeOk: true, probeMessage: MOCK_WINDOWS_SANDBOX_MESSAGE, setupInProgress: false }),
    checkSandbox: async () => ({ unavailable: MOCK_WINDOWS_SANDBOX_MESSAGE }),
    setup: undefined,
  };
};
