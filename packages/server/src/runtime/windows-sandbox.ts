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
  /**
   * 选实现要看的设置（默认只有 mode；app 里还带上 codex 的位置和 CODEX_HOME）。和上一次选的时候不一样，
   * 就说明设置改了、重新探测还没开始（比如排在一个正在等 UAC 的初始化后面），这时不用上一次的结果。
   */
  selectionKey?: () => string;
  /** 读模型里上一次的状态（只用来保留自检结果和正在初始化的标记；实现一定要这次运行自己选，D-165）。 */
  stored: () => SystemStatus["codex"]["windowsSandbox"] | null | undefined;
  /** 对一种实现做一次就绪检查（`codex sandbox -P`，D-165）。 */
  probe: (impl: WindowsSandboxImpl) => Promise<SandboxProbeOutcome>;
  /** elevated 的 windowsSandbox/readiness（只读，不初始化）；读不到时抛错。 */
  elevatedReadiness: () => Promise<string | null>;
  /** 用 elevated 之前把拒绝读取列表里不存在的文件建好（docs/spikes/windows.md 4.1）；建不了时抛错。 */
  prepareElevated: () => void;
  /** windowsSandbox/setupStart（elevated）。失败时抛错。 */
  setup: (signal: AbortSignal) => Promise<SetupResult>;
}

export interface WindowsSandboxRuntime {
  /** 当前选定的实现：Agent 的 app-server 和项目检查都用它；不是 Windows、还在选（待定）时为 null。 */
  effective(): WindowsSandboxImpl | null;
  /**
   * 回到"待定"：接下来要重新选（启动时、设置改了、初始化完成）。之后要用沙箱的（Agent 打开、项目检查）
   * 都等下一次 select() 跑完。调了它就一定要跟着调 select()。
   */
  invalidate(): void;
  /** 重新选实现。不是 Windows 时返回 null。 */
  select(): Promise<WindowsSandboxSelection | null>;
  /** 等"待定"结束（没有在选时立即返回），再给出这次选定的实现；用 elevated 时先补建拒绝读取的文件，建不了就给出原因。 */
  acquire(): Promise<{ impl: WindowsSandboxImpl | null; unavailable?: string }>;
  /** 拼出要写进读模型的状态。 */
  status(sel: WindowsSandboxSelection | null, readiness: string | null): WindowsSandboxStatus | null;
  /** 项目检查用的 -c 配置；Windows 上没有选定实现时给出原因（检查直接失败）。先等"待定"结束。 */
  checkSandbox(): Promise<{ extraConfig?: string[]; unavailable?: string }>;
  /** 初始化入口；不是 Windows 时没有。 */
  setup: ((signal: AbortSignal) => Promise<SetupResult>) | undefined;
}

export const NO_WINDOWS_SANDBOX = "Windows 上没有选定 Codex 沙箱实现（mxc 或 elevated），或者沙箱的就绪检查没通过，检查命令不能在没有沙箱的情况下运行。见设置里的 Codex 状态。";

export function createWindowsSandboxRuntime(deps: WindowsSandboxRuntimeDeps): WindowsSandboxRuntime {
  const isWin = deps.platform === "win32";
  /** 这次运行里最近一次选出来的；还没选过或者在选（待定）时为 null。不用读模型里上一次的（D-165）。 */
  let selected: WindowsSandboxImpl | null = null;
  /** 每次 invalidate/select 加一；select 跑完时没有更新的请求，才结束"待定"。 */
  let epoch = 0;
  let gate: { promise: Promise<void>; resolve: () => void } | null = null;

  const markPending = (): number => {
    selected = null;
    if (!gate) {
      let resolve: () => void = () => {};
      const promise = new Promise<void>((r) => (resolve = r));
      gate = { promise, resolve };
    }
    return ++epoch;
  };
  const ready = async (): Promise<void> => {
    while (gate) await gate.promise;
  };

  const keyNow = deps.selectionKey ?? (() => deps.mode());
  /** selected 是按哪份设置选出来的；还没选过为 null。 */
  let selectedFor: string | null = null;

  const select = async (): Promise<WindowsSandboxSelection | null> => {
    if (!isWin) return null;
    const my = markPending();
    const key = keyNow();
    let sel: WindowsSandboxSelection | null = null;
    try {
      sel = await selectWindowsSandbox(deps.mode(), deps.probe, { readiness: deps.elevatedReadiness, prepare: deps.prepareElevated });
      return sel;
    } finally {
      // 选的过程中又有了新的请求（设置又改了）：这次的结果可能已经过时，接着等下一次。
      if (my === epoch) {
        selected = sel?.effective ?? null;
        selectedFor = key;
        const g = gate;
        gate = null;
        g?.resolve();
      }
    }
  };

  const acquire = async (): Promise<{ impl: WindowsSandboxImpl | null; unavailable?: string }> => {
    if (!isWin) return { impl: null };
    await ready();
    // 还没选过，或者设置改了而重新探测还没开始（system 队列里排在别的动作后面）：先自己选一次，不用旧的结果（D-165）。
    // 之后的探测会照常再选一次并更新状态。
    while (selectedFor !== keyNow()) {
      // 已经有人在选就跟着等，不再多跑一次就绪检查。
      if (!gate) void select().catch(() => undefined);
      await ready();
    }
    const impl = selected;
    if (impl === "elevated") {
      try {
        // 上次选的时候建好了，但可能被删了；每次用之前再补一遍（几次 stat，很便宜）。
        deps.prepareElevated();
      } catch (e) {
        return { impl: null, unavailable: `${NO_WINDOWS_SANDBOX}\n${(e as Error).message}` };
      }
    }
    return { impl };
  };

  return {
    effective: () => (isWin ? selected : null),
    invalidate() {
      if (isWin) markPending();
    },
    select,
    acquire,
    status(sel, readiness) {
      if (!isWin) return null;
      const prev = deps.stored();
      // 没用 mxc 时，网页上要看的是 elevated 的 readiness（初始化入口只对它有用）。
      const r = sel && sel.effective !== "mxc" && sel.elevatedReadiness !== undefined ? sel.elevatedReadiness : readiness;
      return {
        mode: deps.mode(),
        effective: sel ? sel.effective : selected,
        readiness: r,
        probeOk: sel ? sel.probeOk : (prev?.probeOk ?? null),
        probeMessage: sel ? sel.probeMessage : (prev?.probeMessage ?? null),
        setupInProgress: prev?.setupInProgress ?? false,
      };
    },
    async checkSandbox() {
      if (!isWin) return {};
      const a = await acquire();
      if (a.unavailable) return { unavailable: a.unavailable };
      return a.impl ? { extraConfig: [`windows.sandbox="${a.impl}"`] } : { unavailable: NO_WINDOWS_SANDBOX };
    },
    setup: isWin
      ? async (signal) => {
          try {
            // 初始化也是 elevated 在跑：先把拒绝读取的文件建好。
            deps.prepareElevated();
            return await deps.setup(signal);
          } catch (e) {
            // 重试会再弹一次 UAC，所以失败就是失败（D-164 第 4 点：只由你在网页上点）。
            throw new EffectFatalError("other", (e as Error).message);
          }
        }
      : undefined,
  };
}
