// SPDX-License-Identifier: GPL-3.0-or-later
// 内置轻量助手（P0-B / P0-C 驱动）：实现条目探测（不调模型）和基于 pi-agent-core + 受管工具宿主的 AgentDriver。
import path from "node:path";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import {
  PRESET_LABEL,
  builtinCapabilities,
  builtinHostTaskProblem,
  supportedLevels,
  type AgentDriver,
  type AgentRuntime,
  type AgentSession,
  type DriverProbe,
  type ModelRef,
  type OpenSessionInput,
  type ProcessManager,
  type RuntimeSandboxStatus,
  type SystemInfo,
  type SystemStatus,
} from "@opendots/contracts";
import { validateHostEnvironment } from "../agents/host-environment.ts";
import type { Logger } from "../process/api.ts";
import type { DenyReadEntry } from "../runtime/env.ts";
import type { Layout } from "../runtime/layout.ts";
import type { RuntimeProbeOutcome } from "../runtimes/bindings.ts";
import { EffectFatalError, type Clock, type CommandSink, type Paths, type ReadStore } from "../types.ts";
import { localInstallHints } from "./install-hints.ts";
import { VERSION } from "../version.ts";
import { resolveToolHostEntry } from "./env.ts";
import { sessionConfig } from "./config.ts";
import {
  BuiltinHostLaunchError,
  launchManagedToolHost,
  type ManagedToolHostDeps,
} from "./host-manager.ts";
import { probeBuiltinSandbox } from "./sandbox.ts";
import { probeWindowsSandbox } from "./windows-native.ts";
import { BuiltinSession, generateBuiltinThreadId, type BuiltinTimers } from "./session.ts";

export interface BuiltinProbeDeps {
  runtime: AgentRuntime;
  paths: Pick<Paths, "tmpDir"> & Partial<Paths>;
  layout?: Pick<Layout, "nodeExe" | "appDir" | "installDir" | "builtinToolHost"> & Partial<Pick<Layout, "builtinSandboxExe" | "builtinSandboxBroker" | "builtinSandboxSdk" | "builtinSandboxSdkManifest" | "odjobExe">> | null;
  hostEnv?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  bwrapPath?: string | null;
  entryPath?: string | null;
  /** 检查密钥是否存在（不读取明文）。 */
  hasSecret?: (name: string) => boolean;
  /** 测试注入点：替换默认沙箱探测。 */
  probeSandbox?: (purpose?: "host_preview") => Promise<RuntimeSandboxStatus>;
  signal?: AbortSignal;
}

export interface BuiltinDriverDeps extends BuiltinProbeDeps {
  processes?: ProcessManager;
  home?: string;
  sink?: CommandSink;
  clock?: Clock;
  store?: ReadStore;
  getSystemChecks?: () => Promise<{ checks: SystemInfo["checks"]; codexWindowsSandbox: SystemStatus["codex"]["windowsSandbox"] }>;
  resolveModel?: (ref: ModelRef) => Promise<{ model: Model<any>; apiKey?: string }>;
  streamSimple?: StreamFn;
  odjobPath?: () => Promise<string>;
  codexHome?: string | null;
  claudeConfigDirs?: () => string[];
  extraDenyRead?: () => DenyReadEntry[];
  redactText?: (text: string) => string;
  timers?: BuiltinTimers;
  logger?: Logger;
  /** 测试注入点：替换受管工具宿主启动。 */
  launchHost?: typeof launchManagedToolHost;
  /** 测试注入点：替换底层沙箱构建/探测/重校验。 */
  buildLaunch?: ManagedToolHostDeps["buildLaunch"];
  probeLaunch?: ManagedToolHostDeps["probeLaunch"];
  revalidateLaunch?: ManagedToolHostDeps["revalidateLaunch"];
}

function isFullPaths(p: Pick<Paths, "tmpDir"> & Partial<Paths>): p is Paths {
  return (
    typeof p.dataDir === "string" &&
    typeof p.dbFile === "string" &&
    typeof p.worktreesDir === "string" &&
    typeof p.outputsDir === "string" &&
    typeof p.reportsDir === "string" &&
    typeof p.emptyHooksDir === "string" &&
    typeof p.masterKeyFile === "string" &&
    typeof p.logsDir === "string" &&
    typeof p.memoryDir === "string"
  );
}

const HOST_PREVIEW_ENV = "OPENDOTS_BUILTIN_HOST_PREVIEW";

function hostPreviewEnabled(deps: BuiltinProbeDeps): boolean {
  const platform = deps.platform ?? process.platform;
  return (platform === "linux" || platform === "win32") && (deps.hostEnv ?? process.env)[HOST_PREVIEW_ENV] === "1";
}

/** 构造只读平台状态摘要（用于 opendots_status 工具，不含任何密钥、令牌或其他 Dot 的消息）。 */
export function buildPlatformStatusSummary(input: {
  store: ReadStore;
  preset: OpenSessionInput["preset"];
  sandboxed: boolean;
  sandboxStatus: RuntimeSandboxStatus;
  platform: NodeJS.Platform;
  systemChecks?: { checks: SystemInfo["checks"]; codexWindowsSandbox: SystemStatus["codex"]["windowsSandbox"] };
}): string {
  const runtimes = input.store.find("agentRuntimes", {});
  const lines: string[] = [
    `OpenDots 版本：${VERSION}`,
    `运行平台：${input.platform}`,
    `当前轻量助手会话：档位=${PRESET_LABEL[input.preset]}（${input.preset}），系统沙箱=${input.sandboxed ? `已启用（${input.sandboxStatus.mode}）` : `未启用（${input.sandboxStatus.reason ?? "无可用沙箱"}）`}`,
    "",
    "已登记的运行时条目：",
  ];
  for (const rt of runtimes) {
    const scope = rt.machineId ? `远端(${rt.machineId})` : "本机";
    const ver = rt.status.version ? ` v${rt.status.version}` : "";
    const msg = rt.status.message ? ` — ${rt.status.message}` : "";
    const sb = rt.kind === "builtin" && rt.status.sandbox
      ? ` [沙箱:${rt.status.sandbox.available ? rt.status.sandbox.mode : "无"}]`
      : "";
    lines.push(`- ${rt.name} (${rt.id}, ${rt.kind}, ${scope}): ${rt.enabled ? "已启用" : "已停用"}, 状态=${rt.status.state}${ver}${sb}${msg}`);
  }
  lines.push("", "平台启动自检摘要：");
  if (input.systemChecks) {
    const { checks: c, codexWindowsSandbox: w } = input.systemChecks;
    lines.push(
      "- Node: " + c.node.version + "，" + (c.node.ok ? "通过" : "未通过"),
      "- SQLite: " + (c.sqlite.version ?? "未知") + "，FTS5=" + c.sqlite.fts5 + "，trigram=" + c.sqlite.trigram,
      "- Git: " + (c.git.version ?? "未知") + "，" + (c.git.ok ? "通过" : "未通过"),
    );
    if (input.platform === "win32") lines.push(w ? "- Codex Windows 沙箱：配置=" + w.mode + "，实际=" + (w.effective ?? "未确定") + "，就绪=" + (w.readiness ?? "未知") + "，探测=" + (w.probeOk === null ? "未检测" : w.probeOk ? "通过" : "失败") : "- Codex Windows 沙箱：尚无检测记录");
  } else lines.push("- 当前没有可用的自检快照，请在网页查看平台自检。");
  lines.push("", ...localInstallHints(input.platform));
  return lines.join("\n");
}

/**
 * 探测内置轻量助手条目（不调用模型）：
 * 1. 校验 builtin 模型配置与密钥引用；
 * 2. 在本机实际探测 bwrap（Linux）或 MXC（Windows），其他系统返回明确说明；
 * 3. 返回包含 sandbox 状态与能力的 RuntimeProbeOutcome。
 */
export async function probeBuiltinRuntime(deps: BuiltinProbeDeps): Promise<RuntimeProbeOutcome> {
  const rt = deps.runtime;
  if (rt.machineId !== null || rt.source === "machine") {
    return {
      state: "error",
      version: VERSION,
      versionMessage: null,
      models: [],
      efforts: [],
      supportedLevels: supportedLevels(rt),
      capabilities: builtinCapabilities(),
      sandbox: { mode: "none", available: false, reason: "内置轻量助手首版只支持本机" },
      message: "内置轻量助手首版只支持本机，不能在服务器上运行",
    };
  }

  const nodePath = deps.layout?.nodeExe ?? process.execPath;
  const entryPath = resolveToolHostEntry({ layout: deps.layout, override: deps.entryPath });
  const platform = deps.platform ?? process.platform;
  const windowsProbe = {
    dataDir: deps.paths.dataDir ?? deps.paths.tmpDir,
    nodePath, entryPath, helperPath: deps.layout?.builtinSandboxExe ?? undefined,
    odjobPath: deps.layout?.odjobExe ?? undefined,
    brokerPath: deps.layout?.builtinSandboxBroker ?? undefined,
    sdkEntry: deps.layout?.builtinSandboxSdk ?? undefined,
    sdkManifestPath: deps.layout?.builtinSandboxSdkManifest ?? undefined,
    hostEnv: deps.hostEnv,
  };
  const sandbox = deps.probeSandbox
    ? await deps.probeSandbox()
    : platform === "win32"
      ? await probeWindowsSandbox(windowsProbe)
      : await probeBuiltinSandbox({
        nodePath,
        entryPath,
        hostEnv: deps.hostEnv,
        bwrapPath: deps.bwrapPath,
        platform: deps.platform,
        probeBaseDir: path.join(deps.paths.tmpDir, "runs"),
      });

  const model = rt.builtin?.model ?? null;
  if (!model || !model.provider.trim() || !model.modelId.trim()) {
    return {
      state: "needs_auth",
      version: VERSION,
      versionMessage: null,
      models: [],
      efforts: [],
      supportedLevels: supportedLevels({ ...rt, status: { sandbox } }),
      capabilities: builtinCapabilities(),
      sandbox,
      message: "还没选模型：请先在条目里配置轻量助手使用的模型和密钥",
    };
  }

  if (model.apiKeySecret && deps.hasSecret && !deps.hasSecret(model.apiKeySecret)) {
    return {
      state: "needs_auth",
      version: VERSION,
      versionMessage: null,
      models: [model.modelId],
      efforts: [],
      supportedLevels: supportedLevels({ ...rt, status: { sandbox } }),
      capabilities: builtinCapabilities(),
      sandbox,
      message: `密钥库里没有密钥「${model.apiKeySecret}」：录入后重新检测`,
    };
  }

  const sandboxNote = sandbox.available
    ? `系统沙箱（${sandbox.mode === "windows_mxc" ? "Windows MXC，离线私有工作副本" : sandbox.mode}）探测通过；仅建议用于配环境与轻量任务`
    : `${sandbox.reason ?? "当前系统没有可用沙箱，命令按档位逐条审批"}；仅建议用于配环境与轻量任务`;

  const capabilities = builtinCapabilities();
  const expectedHostMode = platform === "win32" ? "windows_mxc" : "bwrap";
  const hostProbe = hostPreviewEnabled(deps) && sandbox.mode === expectedHostMode && sandbox.available
    ? await (deps.probeSandbox ? deps.probeSandbox("host_preview") : platform === "win32" ? probeWindowsSandbox({ ...windowsProbe, hostPreview: true }) : probeBuiltinSandbox({
      nodePath, entryPath, hostEnv: deps.hostEnv, bwrapPath: deps.bwrapPath, platform: deps.platform,
      probeBaseDir: path.join(deps.paths.tmpDir, "runs"), hostPreview: true,
    }))
    : null;
  const hostReady = hostProbe?.mode === expectedHostMode && hostProbe.available;
  if (hostReady) capabilities.execution = { hostReadOnly: true, hostWorkspaceWrite: true, hostFullAccess: expectedHostMode === "bwrap" };
  return {
    state: (deps.platform ?? process.platform) === "win32" && !sandbox.available ? "error" : "ready",
    version: VERSION,
    versionMessage: null,
    models: [model.modelId],
    efforts: [],
    supportedLevels: supportedLevels({ ...rt, status: { sandbox } }),
    capabilities,
    sandbox,
    message: `${sandboxNote}；电脑任务${hostReady ? "预览已开启" : `未开放（${hostProbe?.reason ?? "需要启用预览且通过本机电脑任务探测"}）`}`,
  };
}

/**
 * 构造内置轻量助手驱动（P0-C）：
 * - probe() 校验模型/密钥并探测系统沙箱（不调模型）；
 * - openSession() 解析模型与真密钥（保留在平台进程内），经 ProcessManager 启动受管 builtin-toolhost，
 *   并创建基于 pi-agent-core 的 BuiltinSession。
 */
export function createBuiltinDriver(deps: BuiltinDriverDeps): AgentDriver {
  const caps = builtinCapabilities();
  return {
    kind: "builtin",
    get capabilities() {
      const runtime = deps.store?.get("agentRuntimes", deps.runtime.id) ?? deps.runtime;
      return hostPreviewEnabled(deps) && builtinHostTaskProblem(runtime, "read_only", false) === null
        ? runtime.status.capabilities ?? caps
        : caps;
    },
    async probe(): Promise<DriverProbe> {
      const outcome = await probeBuiltinRuntime(deps);
      return {
        version: outcome.version,
        loggedIn: outcome.state === "ready",
        models: outcome.models,
        windowsSandbox: null,
        message: outcome.message,
        versionMessage: outcome.versionMessage,
        state: outcome.state,
        efforts: outcome.efforts,
        supportedLevels: outcome.supportedLevels,
        capabilities: outcome.capabilities ?? caps,
        sandbox: outcome.sandbox ?? null,
      };
    },
    async openSession(input: OpenSessionInput): Promise<AgentSession> {
      const currentRt = deps.store?.get("agentRuntimes", deps.runtime.id) ?? deps.runtime;
      if (currentRt.machineId !== null || currentRt.source === "machine") {
        throw new EffectFatalError("config_mismatch", "内置轻量助手首版只支持本机，不能在服务器上运行");
      }
      let hostWorkRoot: string | undefined;
      let hostEnvironmentGeneration: number | undefined;
      if (input.executionKind === "host") {
        if (!hostPreviewEnabled(deps)) throw new EffectFatalError("config_mismatch", "内置轻量助手的电脑任务预览未开启或系统尚未验收");
        const problem = builtinHostTaskProblem(currentRt, input.preset, input.network);
        if (problem) throw new EffectFatalError("config_mismatch", problem);
        const agent = deps.store?.get("agents", input.agentId);
        if (!isFullPaths(deps.paths) || !agent || agent.executionKind !== "host" || agent.machineId !== null || agent.workspaceId !== null ||
          agent.driver !== "builtin" || agent.runtimeId !== currentRt.id || agent.preset !== input.preset || agent.network !== input.network ||
          agent.generation !== input.generation || agent.hostEnvironment?.state !== "ready") {
          throw new EffectFatalError("environment_missing", "电脑任务工作环境未就绪或代数已变化");
        }
        const dirs = await validateHostEnvironment(deps.paths.dataDir, agent.id, agent.hostEnvironment.generation).catch(() => {
          throw new EffectFatalError("environment_missing", "电脑任务工作环境不存在或无法验证");
        });
        if (input.cwd !== dirs.cwd || input.tmpDir !== dirs.tmpDir || input.hostOutputDir !== dirs.outputDir) {
          throw new EffectFatalError("config_mismatch", "轻量助手收到的目录不是当前受管电脑任务工作环境");
        }
        hostWorkRoot = path.dirname(dirs.agentRoot);
        hostEnvironmentGeneration = agent.hostEnvironment.generation;
      }
      let builtinCfg;
      try {
        builtinCfg = await sessionConfig({ stateDir: input.stateDir ?? null, resume: input.resume !== null, current: currentRt.builtin, model: input.model, reasoning: input.reasoningEffort });
      } catch (err) {
        throw new EffectFatalError("config_mismatch", `轻量助手配置快照不可用：${err instanceof Error ? err.message : String(err)}`);
      }
      if (!builtinCfg?.model || !builtinCfg.model.provider.trim() || !builtinCfg.model.modelId.trim()) {
        throw new EffectFatalError("config_mismatch", "内置轻量助手还没配置模型：请先在运行时设置里填写模型和密钥");
      }
      if (!deps.processes || !deps.sink || !deps.clock || !deps.resolveModel || !isFullPaths(deps.paths) || !deps.home) {
        throw new EffectFatalError("config_mismatch", "内置轻量助手驱动缺少平台运行时依赖");
      }

      const modelRef: ModelRef = { ...builtinCfg.model };

      let resolved: { model: Model<any>; apiKey?: string };
      try {
        resolved = await deps.resolveModel(modelRef);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const kind = /密钥|api\s*key|auth/i.test(msg) ? "auth" : "config_mismatch";
        throw new EffectFatalError(kind, `内置轻量助手模型解析失败：${msg}`);
      }

      // 防止静默放宽：若派发时按“有系统沙箱”免批放行（非 full_access），启动前 bwrap 探测失败时必须拒绝静默降级
      const platform = deps.platform ?? process.platform;
      const allowUnconfinedFallback = !hostWorkRoot && platform !== "win32" && (!currentRt.status.sandbox?.available || input.preset === "full_access");
      const launchFn = deps.launchHost ?? launchManagedToolHost;

      let host;
      try {
        host = await launchFn(
          {
            processes: deps.processes,
            paths: deps.paths,
            home: deps.home,
            hostEnv: deps.hostEnv,
            platform,
            entryPath: deps.entryPath ?? undefined,
            layout: deps.layout ?? null,
            codexHome: deps.codexHome ?? null,
            claudeConfigDirs: deps.claudeConfigDirs?.() ?? [],
            extraDenyRead: deps.extraDenyRead?.() ?? [],
            odjobPath: deps.odjobPath,
            bwrapPath: deps.bwrapPath,
            logger: deps.logger,
            buildLaunch: deps.buildLaunch,
            probeLaunch: deps.probeLaunch,
            revalidateLaunch: deps.revalidateLaunch,
          },
          {
            agentId: input.agentId,
            generation: input.generation,
            root: input.cwd,
            tmpDir: input.tmpDir ?? null,
            ...(hostWorkRoot ? { hostWorkRoot, outputDir: input.hostOutputDir, hostEnvironmentGeneration } : {}),
            preset: input.preset,
            network: input.network,
            allowUnconfinedFallback,
          },
        );
      } catch (err) {
        if (err instanceof BuiltinHostLaunchError) {
          throw new EffectFatalError("config_mismatch", err.message);
        }
        throw err;
      }

      const expectedSandbox = platform === "win32" ? "windows_mxc" : "bwrap";
      if (hostWorkRoot && (!host.sandboxed || host.sandboxStatus.mode !== expectedSandbox)) {
        await host.stop("stop");
        throw new EffectFatalError("config_mismatch", `电脑任务未得到已验证的 ${expectedSandbox} 沙箱，已停止工具宿主`);
      }

      const nativeThreadId = input.resume?.nativeThreadId ?? generateBuiltinThreadId(input.sessionId);
      const providerEntry = deps.store?.settings().providers.find((p) => p.provider === modelRef.provider) ?? null;
      const priceRef = providerEntry?.price ? `provider:${providerEntry.provider}` : null;

      try {
        return await BuiltinSession.create({
          agentId: input.agentId,
          generation: input.generation,
          nativeThreadId,
          preset: input.preset,
          root: host.dirs.root,
          executionKind: input.executionKind ?? "workspace",
          developerInstructions: hostWorkRoot
            ? `${input.developerInstructions}\n当前电脑任务的结果目录：${host.dirs.outputDir}${platform === "win32" ? input.preset === "read_only" ? "（只读任务在此保留临时命令输出）" : `（写入通过校验后同步到 ${input.hostOutputDir}）` : ""}`
            : input.developerInstructions,
          stateDir: input.stateDir ?? null,
          resume: input.resume !== null,
          host,
          model: resolved.model,
          apiKey: resolved.apiKey,
          reasoning: modelRef.reasoning,
          contextWindow: modelRef.contextWindow,
          priceRef,
          maxModelRequests: builtinCfg.maxModelRequests,
          maxDurationMin: builtinCfg.maxDurationMin,
          sink: deps.sink,
          clock: deps.clock,
          paths: deps.paths,
          streamSimple: deps.streamSimple,
          timers: deps.timers,
          redactText: deps.redactText,
          ...(deps.store
            ? {
                getPlatformStatus: async () =>
                  buildPlatformStatusSummary({
                    store: deps.store!,
                    preset: input.preset,
                    sandboxed: host.sandboxed,
                    sandboxStatus: host.sandboxStatus,
                    platform,
                    systemChecks: await deps.getSystemChecks?.(),
                  }),
              }
            : {}),
          logger: deps.logger,
        });
      } catch (err) {
        await host.stop("stop").catch(() => {});
        throw err;
      }
    },
  };
}
