// SPDX-License-Identifier: GPL-3.0-or-later
// Windows 沙箱的运行时状态（m1-spec 4.4，D-164、D-165）：按设置选实现、做就绪检查、给项目检查和 Agent 提供
// 当前选定的实现、初始化（setupStart）。其他平台上什么都不做。实现的检查和初始化由外面注入，这里只管怎么接。
import type { EffectResultOf, SystemStatus, WindowsSandboxMode } from "@opendots/contracts";
import { EffectFatalError } from "../types.ts";
import { selectWindowsSandbox, type SandboxProbeOutcome, type WindowsSandboxImpl, type WindowsSandboxSelection } from "../workspace/sandbox-probe.ts";

type WindowsSandboxStatus = NonNullable<SystemStatus["codex"]["windowsSandbox"]>;
type SetupResult = EffectResultOf<"codex.windows_sandbox_setup">;

export interface WindowsSandboxRuntimeDeps {
  platform: NodeJS.Platform;
  /** 设置里的 codex.windowsSandbox。 */
  mode: () => WindowsSandboxMode;
  /** 读模型里上一次的状态（重启后、这次探测完之前用它）。 */
  stored: () => SystemStatus["codex"]["windowsSandbox"] | null | undefined;
  /** 对一种实现做一次就绪检查（`codex sandbox -P`，D-165）。 */
  probe: (impl: WindowsSandboxImpl) => Promise<SandboxProbeOutcome>;
  /** windowsSandbox/setupStart（elevated）。失败时抛错。 */
  setup: (signal: AbortSignal) => Promise<SetupResult>;
}

export interface WindowsSandboxRuntime {
  /** 当前选定的实现：Agent 的 app-server 和项目检查都用它；不是 Windows 时为 null。 */
  effective(): WindowsSandboxImpl | null;
  /** 重新选实现。不是 Windows 时返回 null。 */
  select(): Promise<WindowsSandboxSelection | null>;
  /** 拼出要写进读模型的状态。 */
  status(sel: WindowsSandboxSelection | null, readiness: string | null): WindowsSandboxStatus | null;
  /** 项目检查用的 -c 配置；Windows 上没有选定实现时给出原因（检查直接失败）。 */
  checkSandbox(): { extraConfig?: string[]; unavailable?: string };
  /** 初始化入口；不是 Windows 时没有。 */
  setup: ((signal: AbortSignal) => Promise<SetupResult>) | undefined;
}

export const NO_WINDOWS_SANDBOX = "Windows 上没有选定 Codex 沙箱实现（mxc 或 elevated），或者沙箱的就绪检查没通过，检查命令不能在没有沙箱的情况下运行。见设置里的 Codex 状态。";

export function createWindowsSandboxRuntime(deps: WindowsSandboxRuntimeDeps): WindowsSandboxRuntime {
  const isWin = deps.platform === "win32";
  /** 这次运行里最近一次选出来的；undefined 表示还没选过，用读模型里的。 */
  let selected: WindowsSandboxImpl | null | undefined;

  const effective = (): WindowsSandboxImpl | null => {
    if (!isWin) return null;
    return selected !== undefined ? selected : (deps.stored()?.effective ?? null);
  };

  return {
    effective,
    async select() {
      if (!isWin) return null;
      const sel = await selectWindowsSandbox(deps.mode(), deps.probe);
      selected = sel.effective;
      return sel;
    },
    status(sel, readiness) {
      if (!isWin) return null;
      const prev = deps.stored();
      return {
        mode: deps.mode(),
        effective: sel ? sel.effective : effective(),
        readiness,
        probeOk: sel ? sel.probeOk : (prev?.probeOk ?? null),
        probeMessage: sel ? sel.probeMessage : (prev?.probeMessage ?? null),
        setupInProgress: prev?.setupInProgress ?? false,
      };
    },
    checkSandbox() {
      if (!isWin) return {};
      const eff = effective();
      return eff ? { extraConfig: [`windows.sandbox="${eff}"`] } : { unavailable: NO_WINDOWS_SANDBOX };
    },
    setup: isWin
      ? async (signal) => {
          try {
            return await deps.setup(signal);
          } catch (e) {
            // 重试会再弹一次 UAC，所以失败就是失败（D-164 第 4 点：只由你在网页上点）。
            throw new EffectFatalError("other", (e as Error).message);
          }
        }
      : undefined,
  };
}
