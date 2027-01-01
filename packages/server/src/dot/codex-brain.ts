// SPDX-License-Identifier: GPL-3.0-or-later
// Codex 当 Dot 的大脑（m5-spec 第 3 节）：app-server 的 Dot 驱动、buildDotThreadParams、dotToolCheck、自检。
// A 块的文件；app.ts 已经接好。
//
// 这里只做接线：驱动本身在 adapter-codex 的 dot-driver.ts（开线程、自检、事件翻译），核对在 runtimes/codex-dot-check.ts。
// - 模型目录（3.3）：`<数据目录>/dots/codex-catalog/<版本>.json`，用 `codex debug models --bundled` 的输出生成（离线，不调模型）。
// - dotToolCheck（3.3）：平常的探测结果里没有它，core 的 runtime.probe_result 在版本没变、探测是 ready 时留着存着的结论，
//   版本变了、不是 ready 时清掉（carryDotToolCheck）。条目探测后（rt:codex 的 runtime.updated）存着的不是这个版本的（清掉了、
//   版本变了）才重跑一次；结果也作为 runtime.probe_result 提交，带上条目现在的状态（它的 status 是整份的，没有单记核对结果的命令），
//   提交以后的 runtime.updated 版本对得上，不会再跑一次。开线程、恢复之前驱动再要一次（ensureToolCheck）：
//   存着的结果和这次的版本、模型、配置指纹都对得上就直接用，否则重跑、落库。同一个版本和模型同时只跑一个。
import { join } from "node:path";
import { createCodexDotDriver, createDotCatalogs, findCodexUserInstructions, type DotToolCheckRequest } from "@opendots/adapter-codex";
import { CODEX_RUNTIME_ID, type AgentRuntime, type DotToolCheck, type ProcessManager } from "@opendots/contracts";
import { codexBaseEnv, hostHomeDir } from "../runtime/env.ts";
import { runCodexDotToolCheck, type CodexDotCheckOptions } from "../runtimes/codex-dot-check.ts";
import type { BlockDeps } from "../wiring.ts";
import { BrainCheckUnavailable, type HookedDotBrainDriver } from "./brain-hooks.ts";

/** 测试用的替换（OpenDotsOptions.dotBrains.codex）：场景测试换成假的 app-server。 */
export interface CodexDotBrainOverrides {
  /** 包一层进程管理器：假 app-server 照样经真的进程管理器起一个子进程（登记、结束走真代码），标准输入输出接到进程内的假对象。 */
  processManager?: (real: ProcessManager) => ProcessManager;
  /** 换掉 dotToolCheck（单测用）。 */
  runToolCheck?: (o: CodexDotCheckOptions) => Promise<DotToolCheck>;
  /** 换掉 `codex debug models --bundled`（单测用）。 */
  bundledModels?: (version: string) => Promise<string>;
}

/** `codex debug models --bundled` 最多等多久。 */
const BUNDLED_MODELS_TIMEOUT_MS = 60_000;

type CheckDeps = Pick<BlockDeps, "store" | "bus" | "clock" | "ids" | "logger" | "settings" | "paths" | "platform"> & {
  processes: ProcessManager;
  codexBinary(): string;
  codexHome(): string;
  baseEnv: Record<string, string>;
  windowsSandbox(): "mxc" | "elevated" | null;
  modelCatalog(version: string): Promise<string>;
  run(o: CodexDotCheckOptions): Promise<DotToolCheck>;
};

/** 跑 dotToolCheck、存结果（m5-spec 3.3）。 */
export class CodexDotToolChecker {
  private readonly deps: CheckDeps;
  private readonly inflight = new Map<string, Promise<DotToolCheck>>();
  private abort = new AbortController();
  private stopped = false;

  constructor(deps: CheckDeps) {
    this.deps = deps;
  }

  /** 驱动开线程、恢复之前要的结果：存着的对得上就用，否则重跑。 */
  async ensure(req: DotToolCheckRequest): Promise<DotToolCheck> {
    const stored = this.stored();
    if (!req.force && stored && stored.version === req.version && stored.configFingerprint === req.fingerprint && stored.model === req.model) return stored;
    return this.run(req.version, req.model);
  }

  /** 条目探测后：版本知道了、存着的结果不是这个版本的（版本变了，或者探测不是 ready 时 core 清掉了），重跑一次。 */
  noteRuntime(rt: AgentRuntime): void {
    if (this.stopped || rt.id !== CODEX_RUNTIME_ID || !rt.enabled || rt.status.state !== "ready") return;
    const version = rt.status.version;
    if (!version) return;
    const stored = rt.status.dotToolCheck ?? null;
    if (stored && stored.version === version) return;
    void this.run(version, this.deps.settings().codex.defaultModel ?? null).catch((e: unknown) =>
      this.deps.logger.warn("Codex 的 dotToolCheck 没跑成", { version, error: String(e) }),
    );
  }

  /**
   * "重新核对"（m5-spec 3.3）：不看存着的结论，按各个 Codex 大脑的 Dot 实际用的模型各跑一次（和驱动开线程时一样解析：
   * Dot 选的模型，没选用 settings.codex.defaultModel，再没有让 Codex 用 config.toml 里的）。一个一个跑，每个都落库；
   * 条目只存一份结论，有不过的最后把不过的那一份再存一次，网页看到的是要你处理的那个。
   */
  async recheck(): Promise<DotToolCheck> {
    if (this.stopped) throw new BrainCheckUnavailable("平台正在关闭");
    const rt = this.deps.store.get("agentRuntimes", CODEX_RUNTIME_ID);
    if (!rt || !rt.enabled) throw new BrainCheckUnavailable("Codex 条目没有启用");
    const version = rt.status.version;
    if (rt.status.state !== "ready" || !version) throw new BrainCheckUnavailable("Codex 现在不能用（没装、没登录或者还没检测完），先在这里检测 Codex");
    const results: DotToolCheck[] = [];
    for (const model of this.modelsInUse()) results.push(await this.run(version, model));
    const last = results.at(-1)!;
    const failed = results.find((r) => !r.ok);
    if (failed && failed !== last && !this.stopped) await this.save(failed);
    return failed ?? last;
  }

  /** 各个 Codex 大脑的 Dot 实际用的模型（去重）；没有这种 Dot 时按设置的默认模型核对一次。 */
  modelsInUse(): (string | null)[] {
    const fallback = this.deps.settings().codex.defaultModel ?? null;
    const models = new Set<string | null>();
    for (const dot of this.deps.store.find("dots", {})) {
      if (!dot.archivedAt && dot.brain.kind === "codex") models.add(dot.brain.model ?? fallback);
    }
    if (models.size === 0) models.add(fallback);
    return [...models];
  }

  stop(): void {
    this.stopped = true;
    this.abort.abort();
    this.abort = new AbortController();
  }

  private stored(): DotToolCheck | null {
    return this.deps.store.get("agentRuntimes", CODEX_RUNTIME_ID)?.status.dotToolCheck ?? null;
  }

  private run(version: string, model: string | null): Promise<DotToolCheck> {
    const key = `${version}\u0000${model ?? ""}`;
    const hit = this.inflight.get(key);
    if (hit) return hit;
    const p = this.runOnce(version, model).finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  private async runOnce(version: string, model: string | null): Promise<DotToolCheck> {
    if (this.stopped) throw new Error("平台正在关闭");
    const d = this.deps;
    // 中止信号在开头取：stop() 会换一个新的，等完模型目录再取就拿到没中止的那个了。
    const signal = this.abort.signal;
    const settings = d.settings();
    const modelCatalogJson = await d.modelCatalog(version);
    // 生成模型目录（`codex debug models --bundled`）的时候平台关闭了：不再起核对的 app-server（没人会结束它们）。
    if (this.stopped || signal.aborted) throw new Error("平台正在关闭");
    const check = await d.run({
      processes: d.processes,
      codexBinary: d.codexBinary(),
      codexHome: d.codexHome(),
      baseEnv: d.baseEnv,
      platform: d.platform,
      windowsSandbox: d.windowsSandbox(),
      tmpRoot: d.paths.tmpDir,
      version,
      model,
      modelCatalogJson,
      toolTimeoutSec: settings.dotBrain.toolTimeoutSec,
      now: () => d.clock.now(),
      signal,
      logger: { warn: (m, extra) => d.logger.warn(`[codex-dot-check] ${m}`, { extra }) },
    });
    if (!this.stopped) await this.save(check);
    return check;
  }

  /**
   * 记下核对结果：runtime.probe_result 的 status 是整份的，带上条目现在的状态、换上这次的结论（core 用结果自己带的结论）。
   * 提交以后的 runtime.updated 里结论的版本对得上，noteRuntime 不再跑。
   */
  private async save(check: DotToolCheck): Promise<void> {
    const d = this.deps;
    const rt = d.store.get("agentRuntimes", CODEX_RUNTIME_ID);
    if (!rt) return;
    const out = await d.bus.submit({
      commandId: `cmd:rtdotcheck:${d.ids.newId("event")}`,
      actor: "runtime",
      issuedAt: d.clock.now(),
      body: { type: "runtime.probe_result", payload: { runtimeId: CODEX_RUNTIME_ID, status: { ...rt.status, dotToolCheck: check }, reason: "probe" } },
    });
    if (out.status === "rejected") d.logger.warn("记录 Codex 的 dotToolCheck 被拒绝", { message: out.message });
  }
}

/** 跑 `codex debug models --bundled`，返回标准输出（经进程管理器，归 rt:codex）。 */
async function bundledModelsVia(processes: ProcessManager, command: string, env: Record<string, string>, cwd: string): Promise<string> {
  const child = await processes.spawn({ machine: { kind: "local" }, owner: { kind: "runtime", id: CODEX_RUNTIME_ID }, agentId: null, generation: 0, command, args: ["debug", "models", "--bundled"], cwd, env });
  let out = "";
  let err = "";
  child.onStdout((c) => {
    out += c;
  });
  child.onStderr((c) => {
    if (err.length < 4000) err += c;
  });
  child.closeStdin();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), BUNDLED_MODELS_TIMEOUT_MS);
  });
  try {
    const r = await Promise.race([child.exited, timeout]);
    if (r === "timeout") {
      await processes.terminate(child.processId, "check_timeout").catch(() => {});
      throw new Error("codex debug models 超时");
    }
    if (r.code !== 0) throw new Error(`codex debug models 失败（退出码 ${String(r.code)}）：${err.trim().slice(0, 500)}`);
    return out;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function createCodexDotBrain(
  deps: BlockDeps,
  local: { binary: () => string; waitForProbe?: () => Promise<void> },
  overrides: CodexDotBrainOverrides = {},
): HookedDotBrainDriver | null {
  const codexBinary = local.binary;
  const settings = deps.settings;
  const processes = overrides.processManager ? overrides.processManager(deps.processes) : deps.processes;
  const baseEnv = codexBaseEnv(deps.hostEnv, deps.platform);
  const codexHomeSetting = () => settings().codex.codexHome;
  // dotToolCheck 从这里复制 config.toml（只复制这一个文件）。没设置时和 Codex 一样：CODEX_HOME，再不然 ~/.codex。
  // ~ 是平台环境里的主目录（hostEnv 的 HOME，app-server 拿到的也是它），不是 os.homedir()：场景测试给的干净主目录也照它算。
  const codexHome = () => codexHomeSetting() ?? baseEnv.CODEX_HOME ?? join(hostHomeDir(deps.hostEnv, deps.platform), ".codex");
  const windowsSandbox = () => (deps.platform === "win32" ? (deps.store.system()?.codex.windowsSandbox?.effective ?? null) : null);
  const env = () => {
    const home = codexHomeSetting();
    return home ? { ...baseEnv, CODEX_HOME: home } : { ...baseEnv };
  };
  const catalogs = createDotCatalogs({
    dataDir: deps.paths.dataDir,
    bundledModels: overrides.bundledModels ?? ((_version) => bundledModelsVia(processes, codexBinary(), env(), deps.paths.tmpDir)),
  });
  const modelCatalog = (version: string) => catalogs.path(version);
  const checker = new CodexDotToolChecker({
    store: deps.store,
    bus: deps.bus,
    clock: deps.clock,
    ids: deps.ids,
    logger: deps.logger,
    settings,
    paths: deps.paths,
    platform: deps.platform,
    processes,
    codexBinary,
    codexHome,
    baseEnv,
    windowsSandbox,
    modelCatalog,
    run: overrides.runToolCheck ?? runCodexDotToolCheck,
  });
  const runtime = () => deps.store.get("agentRuntimes", CODEX_RUNTIME_ID);
  const driver = createCodexDotDriver({
    processManager: processes,
    codexBinary,
    ...(local.waitForProbe && { waitForProbe: local.waitForProbe }),
    codexHome: codexHomeSetting,
    platform: deps.platform,
    windowsSandbox,
    baseEnv,
    version: () => runtime()?.status.version ?? deps.store.system()?.codex.version ?? null,
    defaultModel: () => settings().codex.defaultModel ?? null,
    autoCompactFraction: () => settings().dotBrain.codexAutoCompactFraction,
    toolTimeoutSec: () => settings().dotBrain.toolTimeoutSec,
    summaryTimeoutMs: () => settings().dotBrain.summaryTimeoutSec * 1000,
    modelCatalog,
    ensureToolCheck: (req) => checker.ensure(req),
    logger: { warn: (m, d) => deps.logger.warn(`[codex-dot] ${m}`, d), error: (m, d) => deps.logger.error(`[codex-dot] ${m}`, d) },
  });
  return Object.assign(driver, {
    runtimeChanged: (rt: AgentRuntime) => checker.noteRuntime(rt),
    stop: async () => checker.stop(),
    // Dot 的 app-server 用的就是这个 CODEX_HOME（3.1）；Codex 每一轮重新读，这里每次现查（D-314）。
    userInstructions: () => findCodexUserInstructions(codexHome()),
    recheckTools: async () => {
      if (local.waitForProbe) await local.waitForProbe();
      return checker.recheck();
    },
  });
}
