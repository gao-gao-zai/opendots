// SPDX-License-Identifier: GPL-3.0-or-later
// 外部大脑的 Dot（m5-spec 第 2 节）：ExternalDotRuntime 的管理、启动时的记账和唤醒（2.14）、空闲停进程（2.13）。
// A 块的文件；app.ts 已经接好（启动在 Dot 的运行时之后，关闭时在它之后停）。
//
// - 建好就接到 DotRuntimeManager 上（attachExternal）：manager 按会话的大脑种类把 dot.wake、dot.session.rotate、dot.compact
//   和事件（Dot 的变化、投递、查询缓存失效）转过来（m5-spec 2.3）。start() 之前转来的对齐先不做，start() 时统一对齐一遍。
// - Dot 的 MCP 服务（mcp/dot-server.ts）挂在汇报服务的监听上，路径 /dot-mcp（2.5）。
// - 目录 `<数据目录>/dots/<dotId>/<codex|claude>/{work,tmp}`，0700（2.13）。
// - 额度用完的到点恢复（2.14，dot/external/limit-timer.ts）。
// - 驱动的可选生命周期（brain-hooks.ts）：Codex 的驱动在条目探测后重跑 dotToolCheck。
import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { type AgentRuntime, type Dot, type DotToolCheck, type ExternalBrain, type ExternalBrainKind, type StoredEvent } from "@opendots/contracts";
import { DOT_MCP_PATH, DOT_MCP_SESSION_ENDED, DotMcpServer } from "../mcp/dot-server.ts";
import { choosePrice, costOf, loadCatalog, loadedCatalog, type ModelCatalog } from "../proxy/pricing.ts";
import type { McpReportServer } from "../mcp/report-server.ts";
import { realTimers, type DotLogger, type Timers } from "./deps.ts";
import { DotLimitTimers } from "./external/limit-timer.ts";
import { ExternalDotRuntime, type DotProxyLedger, type ExternalBrainStatus, type ExternalRuntimeDeps, type TurnTokens } from "./external/runtime.ts";
import { BrainCheckUnavailable, brainHooks, type BrainUserInstructions } from "./brain-hooks.ts";
import { ownerOf, type DotRuntimeManager, type ExternalDotRouter } from "./manager.ts";
import { DEFAULT_RETRY_DELAYS_MS } from "./runtime.ts";
import type { BlockDeps, BlockService, DotBrainDrivers } from "../wiring.ts";

/** 测试用的替换（OpenDotsOptions.dotBrains.external）。 */
export interface ExternalDotsOverrides {
  /** 退避、空闲停进程、超时、额度到点恢复用的定时器。 */
  timers?: Timers;
  /** 大脑进程意外退出后的退避间隔（默认和 pi 的 DotRuntime 一样，DEFAULT_RETRY_DELAYS_MS）。 */
  retryDelaysMs?: number[];
}

export interface ExternalDotsDeps extends BlockDeps {
  /** API 大脑的 Dot 的运行时管理器（pi）。 */
  dots: DotRuntimeManager;
  /** 按种类的大脑驱动：Codex（A 块，dot/codex-brain.ts）、Claude（B 块，runtimes/claude-dot.ts）。 */
  brains: DotBrainDrivers;
  /** 汇报服务：Dot 的 MCP 服务挂在它的监听上，路径 /dot-mcp（m5-spec 2.5）。 */
  mcp: McpReportServer;
  overrides?: ExternalDotsOverrides;
}

/** 网页的大脑卡片（GET /api/dots/:id/brain，m5-spec 2.16）要的：运行时的状态加上 Dot 的大脑设置。 */
export interface ExternalBrainView extends ExternalBrainStatus {
  dotId: string;
  brain: ExternalBrain;
}

/** 外部大脑的 Dot 的管理。网页的 GET /api/dots/:id/brain 经 HttpAppDeps.externalDots 读 brainStatus。 */
export interface ExternalDots extends BlockService, ExternalDotRouter {
  /** 这个 Dot 的大脑状态；不是外部大脑的、不存在的返回 null。 */
  brainStatus(dotId: string): ExternalBrainView | null;
  /** 这种大脑会自己带进 Dot 上下文的用户级说明文件（m5-spec 2.16，D-314）；没有、没接上这种大脑的返回 null。 */
  brainUserInstructions(kind: ExternalBrainKind): Promise<BrainUserInstructions | null>;
  /**
   * 强制重跑这种大脑的自带工具核对（m5-spec 3.3 的"重新核对"），返回存下的结论。现在核对不了（没接上这种大脑、它没有核对、
   * 条目还不能用）抛 BrainCheckUnavailable。
   */
  recheckToolCheck(kind: ExternalBrainKind): Promise<DotToolCheck>;
}

/** Dot 编号只用这些字符（拼目录前核对，防止路径穿越）。 */
const SAFE_ID = /^[A-Za-z0-9_-]+$/;

/** `<数据目录>/dots/<dotId>/<kind>/{work,tmp}`，每一层 0700（m5-spec 2.13）。stateDir 是 `<kind>/`（Claude 的 config/ 放在它下面）。 */
export async function ensureDotBrainDirs(dataDir: string, dotId: string, kind: ExternalBrainKind): Promise<{ cwd: string; stateDir: string; tmpDir: string }> {
  if (!SAFE_ID.test(dotId)) throw new Error(`Dot 编号不对：${dotId}`);
  const dots = join(dataDir, "dots");
  const root = join(dots, dotId, kind);
  const cwd = join(root, "work");
  const tmpDir = join(root, "tmp");
  for (const d of [dots, join(dots, dotId), root, cwd, tmpDir]) {
    await mkdir(d, { recursive: true, mode: 0o700 });
    // mkdir 的 mode 只管新建的，已经有的（以前建的、umask 改过的）照样收紧。
    await chmod(d, 0o700).catch(() => undefined);
  }
  return { cwd, stateDir: root, tmpDir };
}

/**
 * 花费来源是 token_estimate（Codex 用 API 密钥登录，m5-spec 2.15）时这一轮的花费：单价照 C 块的 proxy/pricing.ts
 * （choosePrice：条目里填了的单价优先，否则按模型名查 pi-ai 的模型目录），按 costOf 算。
 * Codex 报的输入 token 含缓存命中的部分，未命中的按输入单价算；缓存写入按 5 分钟的算（Codex 不报 1 小时的）。
 * 单价查不到返回 null（不记）。
 */
export function tokenEstimateCost(rt: AgentRuntime | null, model: string | null, t: TurnTokens, cat: ModelCatalog | null = loadedCatalog()): number | null {
  const choice = choosePrice(rt, model, cat);
  if (!choice) return null;
  const uncached = Math.max(0, t.input - t.cacheRead);
  return costOf({ inputTokens: uncached, outputTokens: t.output, cacheReadTokens: t.cacheRead, cacheWriteTokens: t.cacheWrite, cacheWrite1hTokens: 0 }, choice.price);
}

/**
 * 经模型接口代理的花费（costSource proxy_estimate，m5-spec 2.15、4.11、6.2 末条）：运行时的 DotProxyLedger 接到 C 块的代理上
 * （按 owner {owner: "dot", dotId, dotSessionId} 记的用量和令牌）。没接上时 Claude Dot 经代理的每一轮都记不上花费（costUsd 为 null，
 * 不计入上限），查上限时也加不上这一轮还没记下的钱，暂停时也不作废令牌（G2 场景 128 发现）。
 * 一个会话里有的请求查不到单价时，按查得到的那部分算（和 Agent 的花费一样，审查 C-MONEY-3）；一次都没查到为 null。
 */
export function dotProxyLedger(deps: Pick<BlockDeps, "modelProxy" | "proxyTokens">): DotProxyLedger {
  return {
    sessionCostUsd: (dotId, sessionId) => deps.modelProxy.dotSessionUsage(dotId, sessionId)?.costUsd ?? null,
    unrecordedCost: (dotId, sessionId) => deps.modelProxy.unrecordedDotCost(dotId, sessionId),
    markRecorded: (dotId, sessionId) => deps.modelProxy.markDotSessionRecorded(dotId, sessionId),
    revokeSession: (dotId, sessionId) => deps.proxyTokens.revokeOwner({ owner: "dot", dotId, dotSessionId: sessionId }),
    forgetSession: (dotId, sessionId) => deps.modelProxy.forgetDotSession(dotId, sessionId),
  };
}

/**
 * 这个外部大脑实际用的模型（按模型名查单价用）：大脑设置里选的；没选时和 Codex 的驱动开线程一样取 settings.codex.defaultModel；
 * 再没有时用条目的 dotToolCheck 记的模型（驱动开线程前按实际要用的模型核对过，见 adapter-codex 的 dot-driver.ts）。
 */
export function brainModel(brain: ExternalBrain, rt: AgentRuntime | null, defaultModel: string | null): string | null {
  if (brain.model) return brain.model;
  if (brain.kind !== "codex") return null;
  return defaultModel ?? rt?.status.dotToolCheck?.model ?? null;
}

class ExternalDotsService implements ExternalDots {
  private readonly deps: ExternalDotsDeps;
  private readonly runtimes = new Map<string, ExternalDotRuntime>();
  private readonly dotMcp: DotMcpServer;
  private readonly limits: DotLimitTimers;
  private readonly rtDeps: ExternalRuntimeDeps;
  private readonly logger: DotLogger;
  private unsubscribe: (() => void) | null = null;
  private started = false;
  private stopped = false;

  constructor(deps: ExternalDotsDeps) {
    this.deps = deps;
    const logger = deps.logger;
    this.logger = { warn: (m, d) => logger.warn(`[dot-ext] ${m}`, d), error: (m, d) => logger.error(`[dot-ext] ${m}`, d) };
    const timers = deps.overrides?.timers ?? realTimers;
    this.dotMcp = new DotMcpServer({
      port: () => deps.mcp.port,
      call: async (binding, name, args, commandId) => {
        const rt = this.runtimes.get(binding.dotId);
        if (!rt) return { text: DOT_MCP_SESSION_ENDED, isError: true };
        return rt.mcpCall(binding, name, args, commandId);
      },
      logger,
      randomBytes: deps.randomBytes,
    });
    deps.mcp.mount(DOT_MCP_PATH, (req, res) => this.dotMcp.handle(req, res));
    this.limits = new DotLimitTimers({ store: deps.store, sink: deps.bus, feed: deps.bus, clock: deps.clock, scheduler: timers, logger: this.logger });
    const store = deps.store;
    this.rtDeps = {
      output: deps.dotOutput,
      sink: deps.bus,
      store,
      clock: deps.clock,
      ids: deps.ids,
      randomBytes: deps.randomBytes,
      driver: (kind) => deps.brains[kind] ?? null,
      tools: deps.dots.toolDeps(),
      mcp: { url: () => this.dotMcp.url(), issue: (b) => this.dotMcp.issue(b), revoke: (dotId) => this.dotMcp.revoke(dotId) },
      dirs: (dotId, kind) => ensureDotBrainDirs(deps.paths.dataDir, dotId, kind),
      denyRead: () => deps.denyRead(),
      dotCommands: (sessionId, since) => store.dotCommands(sessionId, since),
      estimateCostUsd: (brain, t) => {
        const rt = store.get("agentRuntimes", brain.runtimeId);
        return tokenEstimateCost(rt, brainModel(brain, rt, store.settings().codex.defaultModel), t);
      },
      // 测试里不带代理的（只测 Codex 的）不接。
      ...(deps.modelProxy && deps.proxyTokens ? { proxy: dotProxyLedger(deps) } : {}),
      timers,
      logger: this.logger,
      // 和 pi 的 DotRuntime 一样（executor 设置里没有间隔，只有次数 maxAttempts）。
      retryDelaysMs: deps.overrides?.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS,
    };
    deps.dots.attachExternal(this);
  }

  async start(): Promise<void> {
    if (this.started || this.stopped) return;
    this.started = true;
    // token_estimate 按模型目录查单价（tokenEstimateCost）：目录先加载着（代理的 start() 也加载，只加载一次）。
    void loadCatalog();
    this.unsubscribe = this.deps.bus.subscribe((e) => this.onEvent(e));
    for (const kind of ["codex", "claude"] as const) {
      const hooks = brainHooks(this.deps.brains[kind]);
      await hooks.start?.().catch((e: unknown) => this.logger.warn(`${kind} 大脑驱动启动失败`, { error: String(e) }));
      if (hooks.runtimeChanged) for (const rt of this.deps.store.find("agentRuntimes", { kind })) hooks.runtimeChanged(rt);
    }
    this.limits.start();
    // 外部大脑的 Dot 不急着起进程（2.14 第 2 步）：对齐时先记账（没结束的轮次记 aborted、读数标未知），有活的才起。
    const owned = this.deps.store.find("dots", {}).filter((d) => !d.archivedAt && this.owns(d));
    await Promise.all(owned.map((d) => this.runtime(d.id)?.reconcile()));
  }

  async stop(opts: { crash?: boolean } = {}): Promise<void> {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.limits.stop();
    const rts = [...this.runtimes.values()];
    this.runtimes.clear();
    await Promise.all(rts.map((r) => r.stop(opts).catch((e: unknown) => this.logger.warn("停外部大脑的运行时失败", { error: String(e) }))));
    this.dotMcp.revokeAll();
    for (const kind of ["codex", "claude"] as const) {
      await brainHooks(this.deps.brains[kind])
        .stop?.(opts)
        .catch((e: unknown) => this.logger.warn(`${kind} 大脑驱动关闭失败`, { error: String(e) }));
    }
  }

  // ================= manager 转来的（ExternalDotRouter） =================

  async reconcile(dotId: string): Promise<void> {
    if (!this.started) return;
    await this.runtime(dotId)?.reconcile();
  }

  deliver(dotId: string): void {
    if (!this.started) return;
    this.runtime(dotId)?.deliver();
  }

  noteChange(dotId: string): void {
    this.runtimes.get(dotId)?.noteChange();
  }

  async rotate(dotId: string, oldSessionId: string | null): Promise<void> {
    const rt = this.runtime(dotId);
    if (!rt) throw new Error("外部大脑的运行时已经停止");
    await rt.rotate(oldSessionId);
  }

  async compact(dotId: string, compactionId: string, signal?: AbortSignal): Promise<void> {
    const rt = this.runtime(dotId);
    if (!rt) throw new Error("外部大脑的运行时已经停止");
    await rt.compact(compactionId, signal);
  }

  async teardown(dotId: string): Promise<void> {
    const rt = this.runtimes.get(dotId);
    if (!rt) return;
    this.runtimes.delete(dotId);
    await rt.teardown();
    await rt.stop();
  }

  async whenSettled(dotId: string): Promise<void> {
    await this.runtimes.get(dotId)?.whenSettled();
  }

  brainStatus(dotId: string): ExternalBrainView | null {
    const dot = this.deps.store.get("dots", dotId);
    if (!dot || dot.brain.kind === "api") return null;
    // 还没有运行时（没起过进程）的照库里的数据给，进程是"停着"。
    const status = (this.runtimes.get(dotId) ?? new ExternalDotRuntime(dotId, this.rtDeps)).status();
    return { ...status, dotId, brain: dot.brain };
  }

  async brainUserInstructions(kind: ExternalBrainKind): Promise<BrainUserInstructions | null> {
    const find = brainHooks(this.deps.brains[kind]).userInstructions;
    if (!find) return null;
    try {
      return await find();
    } catch (e) {
      this.logger.warn("查用户级说明文件失败", { kind, error: String(e) });
      return null;
    }
  }

  recheckToolCheck(kind: ExternalBrainKind): Promise<DotToolCheck> {
    const recheck = brainHooks(this.deps.brains[kind]).recheckTools;
    if (!recheck) return Promise.reject(new BrainCheckUnavailable(this.deps.brains[kind] ? "这种大脑不用核对自带工具" : "这种大脑还没有接上"));
    return recheck();
  }

  // ================= 内部 =================

  private owns(d: Dot): boolean {
    const session = d.currentSessionId ? this.deps.store.get("dotSessions", d.currentSessionId) : null;
    return ownerOf(d, session) === "external";
  }

  private runtime(dotId: string): ExternalDotRuntime | null {
    if (this.stopped || this.deps.store.get("dots", dotId)?.archivedAt) return null;
    let rt = this.runtimes.get(dotId);
    if (!rt) {
      rt = new ExternalDotRuntime(dotId, this.rtDeps);
      this.runtimes.set(dotId, rt);
    }
    return rt;
  }

  private onEvent(e: StoredEvent): void {
    if (this.stopped) return;
    // 条目有变化（探测结果、启用、配置）：转给对应种类的驱动（Codex 的重跑 dotToolCheck）。
    if (e.body.type === "runtime.updated") {
      const rt = e.body.payload;
      if (rt.kind === "codex" || rt.kind === "claude") brainHooks(this.deps.brains[rt.kind]).runtimeChanged?.(rt);
    }
  }
}

export function createExternalDots(deps: ExternalDotsDeps): ExternalDots {
  return new ExternalDotsService(deps);
}
