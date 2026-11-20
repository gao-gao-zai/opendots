// SPDX-License-Identifier: GPL-3.0-or-later
// Claude 当 Dot 的大脑（m5-spec 第 4 节）在 server 这边的接线：adapter-claude 的 createClaudeDotDriver 加上每次 open 前的
// 启动参数（条目、认证、代理令牌、环境变量白名单、设置）。B 块的文件；app.ts 已经接好。
//
// 每次 open：
// - 条目：会话的大脑快照（DotSession.brain，会话内不变），没有时用 Dot.brain；种类必须是 claude。
// - 认证（m5-spec 4.11，和条目一致）：订阅登录用条目的配置目录、不走代理、花费 unmetered；API 密钥走代理（默认）时先确认密钥在，
//   按 owner {owner: "dot", dotId, dotSessionId} 发代理令牌，花费 proxy_estimate；关了代理时真密钥和上游地址进 Claude 进程的环境
//   （runner 自己的环境里没有，runnerProcessEnv），花费 agent_reported。API 密钥时配置目录是 `<stateDir>/config`（每个 Dot 一个）。
// - 配置不对（条目不在、不是 Claude、订阅登录没有配置目录、密钥没设、没有模型接口、平台发不了 Dot 的代理令牌）：
//   抛 ClaudeDotOpenError（brainError: config_rejected），message 是给你看的中文。
// - 会话结束（close、进程退出、打不开）时作废这次的令牌；同一个会话后来又开了新的一代时不作废（issueFor 已经作废了旧的）。
import path from "node:path";
import { ClaudeDotOpenError, createClaudeDotDriver, type ClaudeDotDriverDeps, type ClaudeDotLaunch, type ClaudeDotLaunchInput } from "@opendots/adapter-claude";
import type { AgentRuntime, CostSource, DotBrainDriver, ProcessManager } from "@opendots/contracts";
import type { ProxyOwner, ProxyOwnerBinding } from "../proxy/tokens.ts";
import { externalAgentEnv } from "../runtime/env.ts";
import { layout } from "../runtime/layout.ts";
import type { BlockDeps } from "../wiring.ts";
import { findClaudeSdk } from "./claude-install.ts";

/** Dot 的代理令牌绑定（m5-spec 4.11）。 */
export type DotProxyBinding = Extract<ProxyOwnerBinding, { owner: "dot" }>;

/** 模型接口代理里 Dot 要用的那几样。 */
export interface DotProxyAccess {
  /** http://127.0.0.1:<端口>/p/<条目>。 */
  baseUrl(runtimeId: string): string;
  /** 给这一代进程发令牌（同一个 owner、同一代、同一个条目重复调用返回同一个）。 */
  issue(binding: DotProxyBinding): string;
  /** 作废这个会话的令牌。 */
  revoke(binding: DotProxyBinding): void;
}

type OwnerTokens = { issueFor?(binding: ProxyOwnerBinding): string; revokeOwner?(owner: ProxyOwner): void };

/**
 * 默认接 ProxyTokens：issue → issueFor、revoke → revokeOwner（C 块在 server/src/proxy/tokens.ts 加的按 owner 的方法）。
 * 没有这两个方法时发不了令牌（失败即关闭，不拿 Agent 的 issue 冒充）。
 */
export function defaultDotProxyAccess(deps: Pick<BlockDeps, "proxyTokens" | "modelProxy">): DotProxyAccess {
  const tokens = deps.proxyTokens as unknown as OwnerTokens;
  return {
    baseUrl: (runtimeId) => deps.modelProxy.baseUrl(runtimeId),
    issue: (b) => {
      if (typeof tokens.issueFor !== "function") throw new Error("平台还不能给 Dot 发模型接口代理的令牌（ProxyTokens.issueFor 没有接上）");
      return tokens.issueFor(b);
    },
    revoke: (b) => {
      if (typeof tokens.revokeOwner !== "function") return;
      tokens.revokeOwner({ owner: "dot", dotId: b.dotId, dotSessionId: b.dotSessionId });
    },
  };
}

/** 测试用的替换（场景测试换成假的 runner、假的代理）。 */
export interface ClaudeDotBrainOverrides {
  /** 包一层进程管理器：假 runner 照样经真的进程管理器登记（testkit 的 FakeClaudeRunner.wrap）。 */
  processManager?: (real: ProcessManager) => ProcessManager;
  proxy?: DotProxyAccess;
  /** 默认 process.execPath。 */
  nodePath?: string;
  /** 默认按 layout（m6-spec 4.1）：开发时是 claude-runner 的 src/main.ts，打包后是 app/claude-runner.mjs。 */
  runnerEntry?: string;
  /** 默认数据目录里装好的 SDK（findClaudeSdk）。 */
  sdkEntry?: () => string | null;
  timers?: ClaudeDotDriverDeps["timers"];
  uuid?: () => string;
  openTimeoutMs?: number;
}

function rejected(message: string): ClaudeDotOpenError {
  return new ClaudeDotOpenError(message, { brainError: "config_rejected" });
}

/** 会话的大脑快照里的条目编号；没有会话（还没落库）时用 Dot 现在的大脑。 */
function brainOf(deps: Pick<BlockDeps, "store">, input: ClaudeDotLaunchInput): { runtimeId: string; generation: number; pending: boolean } {
  const s = deps.store.get("dotSessions", input.sessionId);
  const dot = deps.store.get("dots", input.dotId);
  const brain = s && s.brain.kind !== "api" ? s.brain : dot && dot.brain.kind !== "api" ? dot.brain : null;
  if (!brain) throw rejected(`Dot ${input.dotId} 的大脑不是外部大脑，开不了 Claude 会话`);
  if (brain.kind !== "claude") throw rejected(`Dot ${input.dotId} 的大脑是 ${brain.kind}，不是 Claude`);
  return { runtimeId: brain.runtimeId, generation: s?.brainGeneration ?? 0, pending: s?.nativeThreadPending ?? false };
}

/** createClaudeDotLauncher 用到的那几样依赖。 */
export type ClaudeDotLauncherDeps = Pick<BlockDeps, "store" | "vault" | "settings" | "hostEnv" | "platform" | "logger">;

function prefixed(logger: BlockDeps["logger"]): NonNullable<ClaudeDotDriverDeps["logger"]> {
  return {
    warn: (m: string, d?: Record<string, unknown>) => logger.warn(`[claude-dot] ${m}`, d),
    error: (m: string, d?: Record<string, unknown>) => logger.error(`[claude-dot] ${m}`, d),
  };
}

/** 每次 open 前算启动参数（见文件开头）。单独导出给单测。 */
export function createClaudeDotLauncher(deps: ClaudeDotLauncherDeps, proxy: DotProxyAccess): (input: ClaudeDotLaunchInput) => Promise<ClaudeDotLaunch> {
  /** 每个 Dot 会话最近一次 open 的代数：旧的一代结束时不去作废新一代的令牌。 */
  const latest = new Map<string, number>();
  const logger = prefixed(deps.logger);
  const secret = (name: string): string | null => {
    try {
      return deps.vault.reveal(name);
    } catch (e) {
      logger.warn("读密钥失败", { name, error: String(e) });
      return null;
    }
  };

  async function launch(input: ClaudeDotLaunchInput): Promise<ClaudeDotLaunch> {
    const b = brainOf(deps, input);
    const rt: AgentRuntime | null = deps.store.get("agentRuntimes", b.runtimeId);
    if (!rt) throw rejected(`Dot 的大脑用的条目 ${b.runtimeId} 不存在`);
    if (rt.kind !== "claude") throw rejected(`Dot 的大脑用的条目 ${rt.name} 不是 Claude`);
    const auth = rt.claude?.auth ?? "api_key";
    const subscription = auth === "subscription";
    let configDir: string;
    if (subscription) {
      if (!rt.claude?.configDir) throw rejected(`订阅登录的条目 ${rt.name} 没有配置目录`);
      configDir = rt.claude.configDir;
    } else {
      configDir = path.join(input.dirs.stateDir, "config");
    }
    const api = rt.modelApi;
    const viaProxy = !subscription && api !== null && api.useProxy;
    // Dot 没有联网的工具（tools: []），代理变量只影响 CLI 自己调模型接口：经平台的代理时用不着，直接连时要。
    const env = externalAgentEnv({ hostEnv: deps.hostEnv, platform: deps.platform, network: !viaProxy, tmpDir: input.dirs.tmpDir });
    const secretName = (api?.secretName as string | null | undefined) || null;
    const reveal = (name: string | null, what: string): string => {
      const v = name ? secret(name) : null;
      if (v === null || v === "") throw rejected(`条目 ${rt.name} 还没有设置${what}的密钥`);
      return v;
    };
    let modelApi: { baseUrl: string; token: string } | null = null;
    let costSource: CostSource;
    let binding: DotProxyBinding | null = null;
    // 只给 Claude 进程、不给 runner 进程的密钥变量名（驱动在 runner 的环境里去掉它们）。
    const secretEnvNames: string[] = [];
    if (subscription) {
      costSource = "unmetered";
    } else if (viaProxy) {
      // 先确认密钥在，免得每个请求都 401。
      reveal(secretName, "模型接口");
      binding = { owner: "dot", dotId: input.dotId, dotSessionId: input.sessionId, generation: b.generation, runtimeId: rt.id };
      let token: string;
      try {
        token = proxy.issue(binding);
      } catch (e) {
        throw rejected(e instanceof Error ? e.message : String(e));
      }
      latest.set(input.sessionId, b.generation);
      modelApi = { baseUrl: proxy.baseUrl(rt.id), token };
      costSource = "proxy_estimate";
    } else {
      // 关了代理（m4-spec 9.2 末段）：真密钥进 Claude 进程的环境变量。
      const secretEnv = Object.entries(rt.launch?.secretEnv ?? {});
      if (!api && secretEnv.length === 0) throw rejected(`条目 ${rt.name} 没有配置模型接口`);
      for (const [name, ref] of secretEnv) {
        env[name] = reveal(ref, ` ${name} `);
        secretEnvNames.push(name);
      }
      if (api) {
        env.ANTHROPIC_API_KEY = reveal(secretName, "模型接口");
        secretEnvNames.push("ANTHROPIC_API_KEY");
        env.ANTHROPIC_BASE_URL = api.upstreamUrl;
      }
      costSource = "agent_reported";
    }
    const settings = deps.settings().dotBrain;
    const issued = binding;
    return {
      runtimeId: rt.id,
      generation: b.generation,
      auth,
      configDir,
      executable: rt.claude?.executable ?? null,
      env,
      secretEnvNames,
      modelApi,
      costSource,
      nativeThreadPending: b.pending,
      defaultModel: rt.defaultModel,
      cacheTtl: settings.claudeCacheTtl,
      reseedMaxChars: settings.reseedMaxChars,
      mcpTimeoutMs: settings.toolTimeoutSec * 1000,
      release: () => {
        if (!issued) return;
        if (latest.get(issued.dotSessionId) !== issued.generation) return;
        latest.delete(issued.dotSessionId);
        proxy.revoke(issued);
      },
    };
  }
  return launch;
}

export function createClaudeDotBrain(deps: BlockDeps, overrides: ClaudeDotBrainOverrides = {}): DotBrainDriver | null {
  const processes = overrides.processManager ? overrides.processManager(deps.processes) : deps.processes;
  const proxy = overrides.proxy ?? defaultDotProxyAccess(deps);
  return createClaudeDotDriver({
    processes,
    nodePath: overrides.nodePath ?? process.execPath,
    runnerEntry: overrides.runnerEntry ?? layout().claudeRunnerEntry,
    sdkEntry: overrides.sdkEntry ?? (() => findClaudeSdk(deps.paths.dataDir)),
    launch: createClaudeDotLauncher(deps, proxy),
    logger: prefixed(deps.logger),
    summaryTimeoutMs: () => deps.settings().dotBrain.summaryTimeoutSec * 1000,
    ...(overrides.timers ? { timers: overrides.timers } : {}),
    ...(overrides.uuid ? { uuid: overrides.uuid } : {}),
    ...(overrides.openTimeoutMs ? { openTimeoutMs: overrides.openTimeoutMs } : {}),
  });
}
