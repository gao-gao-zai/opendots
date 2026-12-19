// SPDX-License-Identifier: GPL-3.0-or-later
// 按条目取驱动（m4-spec 2.5）：Codex 只有一个（带沙箱就绪等待的那个），Claude 和 ACP 一个条目一个，按需建好缓存，
// 条目的配置变了（runtime.updated）或删了就扔掉，下次开会话时用新的；已经打开的会话不受影响。
import { BUILTIN_RUNTIME_ID, CODEX_RUNTIME_ID, type AgentDriver, type AgentRuntime, type DriverRegistry } from "@opendots/contracts";
import { EffectFatalError } from "../types.ts";

export interface RuntimeDriverRegistryDeps {
  /** Codex 的驱动（rt:codex 和所有 kind 为 codex 的条目）。 */
  codex: AgentDriver;
  /** 从读模型取条目（停用的照样取得到）。 */
  runtime: (id: string) => AgentRuntime | null;
  /** 给本机条目建驱动（Codex 除外）。 */
  build: (runtime: AgentRuntime) => AgentDriver;
  /**
   * 里程碑 7（m7-spec 3.2、12.3）：给服务器上的条目（machineId 不为 null）建驱动。Codex 的按 Linux 建、不包 Windows 沙箱的
   * 就绪等待；不给时服务器上的条目一律 config_mismatch。
   */
  buildRemote?: (runtime: AgentRuntime) => AgentDriver;
}

export class RuntimeDriverRegistry implements DriverRegistry {
  readonly #deps: RuntimeDriverRegistryDeps;
  /** 条目编号 → 驱动和建它时的条目快照（快照变了就重建）。 */
  readonly #cache = new Map<string, { runtime: AgentRuntime; driver: AgentDriver }>();

  constructor(deps: RuntimeDriverRegistryDeps) {
    this.#deps = deps;
  }

  /**
   * 停用的条目照样给（已经派出的 Agent 要能开会话、恢复会话）；不存在时抛错，执行器按"配置不可用"处理。
   * machineId 是 Agent 所在的机器（本机为 null，m7-spec 12.3）：和条目的 machineId 对不上时抛 config_mismatch，
   * 本机的 Agent 拿不到服务器上的驱动，服务器上的 Agent 也拿不到本机的。
   */
  driverFor(runtimeId: string, machineId: string | null): AgentDriver {
    if (runtimeId === CODEX_RUNTIME_ID) {
      if (machineId !== null) throw new EffectFatalError("config_mismatch", `服务器 ${machineId} 上的 Agent 不能用本机的 Codex`);
      return this.#deps.codex;
    }
    if (runtimeId === BUILTIN_RUNTIME_ID && machineId !== null) {
      throw new EffectFatalError("config_mismatch", `服务器 ${machineId} 上的 Agent 不能用本机的内置轻量助手`);
    }
    const rt = this.#deps.runtime(runtimeId);
    if (!rt) {
      this.#cache.delete(runtimeId);
      throw new EffectFatalError("config_mismatch", `外部智能体条目 ${runtimeId} 不存在`);
    }
    const rtMachine = rt.machineId ?? null;
    if (rtMachine !== machineId) {
      throw new EffectFatalError(
        "config_mismatch",
        machineId === null ? `条目 ${rt.name} 在服务器上，本机的 Agent 不能用` : `条目 ${rt.name} 不在服务器 ${machineId} 上，那台机器上的 Agent 不能用`,
      );
    }
    if (rt.kind === "builtin" && rtMachine !== null) {
      throw new EffectFatalError("config_mismatch", `内置轻量助手首版只支持本机，不能在服务器 ${rtMachine} 上运行`);
    }
    if (rt.kind === "antigravity" && rtMachine !== null) {
      throw new EffectFatalError("config_mismatch", `Antigravity 只支持本机，不能在服务器 ${rtMachine} 上运行`);
    }
    if (rt.kind === "codex" && rtMachine === null) return this.#deps.codex;
    const hit = this.#cache.get(runtimeId);
    if (hit && sameConfig(hit.runtime, rt)) return hit.driver;
    let driver: AgentDriver;
    if (rtMachine !== null) {
      if (!this.#deps.buildRemote) throw new EffectFatalError("config_mismatch", `平台没有接上服务器上的智能体，开不了 ${rt.name}`);
      driver = this.#deps.buildRemote(rt);
    } else {
      driver = this.#deps.build(rt);
    }
    this.#cache.set(runtimeId, { runtime: rt, driver });
    return driver;
  }

  /**
   * 条目更新了（runtime.updated）：影响驱动的配置变了才扔掉缓存的驱动，下次开会话时按新的建；
   * 名字、启用开关及与驱动无关的检测结果变了，留着原来的驱动。
   */
  reload(runtime: AgentRuntime): void {
    const hit = this.#cache.get(runtime.id);
    if (hit && !sameConfig(hit.runtime, runtime)) this.#cache.delete(runtime.id);
  }

  /** 条目删掉了。 */
  forget(runtimeId: string): void {
    this.#cache.delete(runtimeId);
  }

  /** 全部扔掉（装好了 Claude SDK，入口文件变了）。 */
  reloadAll(): void {
    this.#cache.clear();
  }
}

/** Antigravity 驱动在创建时读取沙箱探测结果与能力。 */
function antigravityProbeConfig(rt: AgentRuntime) {
  if (rt.kind !== "antigravity") return null;
  const sandbox = rt.status.antigravitySandbox;
  return [sandbox?.available === true && sandbox.mode === "os", rt.status.capabilities];
}

/** 影响驱动的配置。 */
function sameConfig(a: AgentRuntime, b: AgentRuntime): boolean {
  return (
    a.kind === b.kind &&
    JSON.stringify([a.launch, a.modelApi, a.claude, a.builtin ?? null, a.antigravity ?? null, a.defaultModel, a.machineId ?? null, a.remote ?? null, antigravityProbeConfig(a)]) ===
      JSON.stringify([b.launch, b.modelApi, b.claude, b.builtin ?? null, b.antigravity ?? null, b.defaultModel, b.machineId ?? null, b.remote ?? null, antigravityProbeConfig(b)])
  );
}
