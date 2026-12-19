// SPDX-License-Identifier: MIT
// 一个 runner 承载的那个会话：把 SDK 的 query、canUseTool、映射和轮次边界接在一起（m4-spec 5.4、5.8）。
// SDK 由调用方注入（main.ts 动态 import，测试给假的），这里不 import 它。
import { randomUUID } from "node:crypto";
import { SdkMapper, resultOutcome, type MapOutput } from "./map.ts";
import { composedUserMessage, plainUserMessage, steerUserMessage } from "./messages.ts";
import { buildQueryOptions } from "./options.ts";
import { nativeAutoDenial } from "./native-auto.ts";
import { nativeAutoInitializationProblem } from "./native-auto-compat.ts";
import { createLocalSearchServer, LOCAL_SEARCH_MCP_SERVER, LOCAL_SEARCH_TOOLS, localSearchToolName, type LocalSearchTool } from "./local-search-mcp.ts";
import { executeLocalSearch, type SearchSnapshotReader } from "./local-search.ts";
import { approvalRequest, ASK_USER_QUESTION, decideToolUse, InvalidResponseError, type PermissionContext } from "./permissions.ts";
import {
  RUNNER_ERRORS,
  type RunnerAccountInfo,
  type RunnerAgentEvent,
  type RunnerDriverRequest,
  type RunnerLog,
  type RunnerOutputDelta,
  type RunnerRequestResponse,
  type RunnerSteerResult,
  type SessionCompactParams,
  type SessionOpenParams,
  type SessionOpenResult,
  type TurnInterruptParams,
  type TurnStartParams,
  type TurnSteerParams,
} from "./protocol.ts";
import type { SdkAccountInfo, SdkCanUseTool, SdkHookCallback, SdkMcpSdkServerConfig, SdkMessage, SdkModule, SdkPermissionResult, SdkQuery, SdkResultMessage, SdkUserMessageIn } from "./sdk-types.ts";
import { DROPPED_STEERS_NOTICE, INTERRUPT_TIMEOUT_MS, TurnTracker, type TrackerAction } from "./turns.ts";

/** 带 JSON-RPC 错误码的错误，rpc.ts 原样回给核心。`exitAfter`：回完这个错 runner 就退出（Dot 的工具锁定核对不过，m5-spec 4.4）。 */
export class RunnerError extends Error {
  readonly code: number;
  readonly data: unknown;
  readonly exitAfter: boolean;
  constructor(code: number, message: string, opts: { data?: unknown; exitAfter?: boolean } = {}) {
    super(message);
    this.name = "RunnerError";
    this.code = code;
    this.data = opts.data;
    this.exitAfter = opts.exitAfter ?? false;
  }
}

export interface SessionSink {
  event(e: RunnerAgentEvent): void;
  output(d: RunnerOutputDelta): void;
  log(l: RunnerLog): void;
}

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface RunnerSessionDeps {
  sdk: SdkModule;
  /** 解析好的 `claude` 程序路径。 */
  executablePath: string | null;
  isRoot: boolean;
  sink: SessionSink;
  /** 结束 runner 进程（中断超时、CLI 意外退出）。正常关闭不调它。 */
  exit(code: number): void;
  timers?: Timers;
  realpath?: (p: string) => string;
  uuid?: () => string;
  /** CLI 的 stderr。 */
  stderr?: (data: string) => void;
  /** 服务器上的会话（remote）从 runner 自己的环境里挑出来的变量（options.inheritedEnv）；本机的为空。 */
  inherited?: Readonly<Record<string, string>>;
  /** 测试替换文件系统后端；生产始终采用受控本地读取器。 */
  searchSnapshot?: SearchSnapshotReader;
}

/** 流式输入：推进去的 user 消息排队，query 读完一条再要下一条。 */
export class MessageQueue implements AsyncIterable<SdkUserMessageIn> {
  private readonly items: SdkUserMessageIn[] = [];
  private wake: (() => void) | null = null;
  private closed = false;

  push(m: SdkUserMessageIn): void {
    if (this.closed) throw new RunnerError(RUNNER_ERRORS.notReady, "会话已经关闭");
    this.items.push(m);
    this.wake?.();
  }

  close(): void {
    this.closed = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SdkUserMessageIn> {
    for (;;) {
      while (this.items.length) yield this.items.shift()!;
      if (this.closed) return;
      await new Promise<void>((r) => (this.wake = r));
      this.wake = null;
    }
  }
}

interface LiveRequest {
  request: RunnerDriverRequest;
  turnId: string | null;
  toolUseId: string | null;
  answer(r: RunnerRequestResponse): SdkPermissionResult;
  resolve(r: SdkPermissionResult): void;
}

/** SDK 的 AccountInfo → 协议里的那几项（缺的为 null）；整个没有为 null。 */
export function accountInfoOf(a: SdkAccountInfo | null | undefined): RunnerAccountInfo | null {
  if (!a || typeof a !== "object") return null;
  const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v.slice(0, 200) : null);
  return { apiKeySource: str(a.apiKeySource), tokenSource: str(a.tokenSource), apiProvider: str(a.apiProvider), subscriptionType: str(a.subscriptionType) };
}

export class RunnerSession {
  private readonly deps: RunnerSessionDeps;
  private readonly timers: Timers;
  private readonly uuid: () => string;
  private params: SessionOpenParams | null = null;
  private query: SdkQuery | null = null;
  private readonly queue = new MessageQueue();
  private mapper: SdkMapper | null = null;
  private readonly tracker = new TurnTracker();
  private sessionId = "";
  private readonly live = new Map<string, LiveRequest>();
  private interruptTimer: unknown = null;
  private closing = false;
  private cancelOpening: (() => void) | null = null;
  private pumpDone: Promise<void> | null = null;
  private readonly unknownTypes = new Set<string>();
  private requestCount = 0;
  private nativeReady = false;
  private nativeInit: { resolve(m: SdkMessage): void; reject(e: Error): void } | null = null;
  private nativeProbe: { uuid: string; resolve(r: SdkResultMessage): void } | null = null;
  private readonly nativeInputs = new Map<string, Record<string, unknown>>();
  private readonly nativeTurns = new Map<string, string | null>();
  private readonly nativeDenied = new Set<string>();
  private localSearchServer: SdkMcpSdkServerConfig | undefined;
  private searchAbort = new AbortController();
  private readonly searchPermits = new Map<string, { id: string; turnId: string; tool: LocalSearchTool; input: string; signal: AbortSignal }>();

  constructor(deps: RunnerSessionDeps) {
    this.deps = deps;
    this.timers = deps.timers ?? { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) };
    this.uuid = deps.uuid ?? randomUUID;
  }

  get isOpen(): boolean {
    return this.query !== null;
  }

  async open(p: SessionOpenParams): Promise<SessionOpenResult> {
    if (this.params) throw new RunnerError(RUNNER_ERRORS.invalidRequest, "这个 runner 已经打开过会话");
    this.params = p;
    this.mapper = new SdkMapper({ agentId: p.agentId, generation: p.generation, cwd: p.cwd });
    this.sessionId = p.resume?.nativeThreadId ?? p.sessionId ?? this.uuid();
    if (p.nativeAutoReview && !p.network) {
      try {
        if (p.mcpServers.some((server) => server.name === LOCAL_SEARCH_MCP_SERVER)) throw new Error("MCP 名称 opendots_local_search 由平台保留");
        this.localSearchServer = await createLocalSearchServer(this.deps.sdk, p, { execute: (tool, input, signal) => this.runLocalSearch(tool, input, signal) });
      } catch (e) {
        throw new RunnerError(RUNNER_ERRORS.openFailed, `无法准备离线本地搜索：${errorText(e)}`, { exitAfter: true });
      }
    }
    if (this.closing) {
      await this.localSearchServer?.instance.close();
      throw new RunnerError(RUNNER_ERRORS.openFailed, "会话已关闭", { exitAfter: !!p.nativeAutoReview });
    }
    const options = buildQueryOptions(p, {
      executablePath: this.deps.executablePath,
      isRoot: this.deps.isRoot,
      canUseTool: this.canUseTool,
      preToolUse: this.preToolUse,
      permissionDenied: this.permissionDenied,
      ...(this.localSearchServer ? { localSearchServer: this.localSearchServer } : {}),
      ...(this.deps.stderr ? { stderr: this.deps.stderr } : {}),
      ...(this.deps.inherited ? { inherited: this.deps.inherited } : {}),
    });
    if (!p.resume && !p.sessionId) options.sessionId = this.sessionId;
    let q: SdkQuery;
    try {
      q = this.deps.sdk.query({ prompt: this.queue, options });
    } catch (e) {
      await this.localSearchServer?.instance.close();
      throw new RunnerError(RUNNER_ERRORS.openFailed, `启动 Claude 失败：${errorText(e)}`);
    }
    this.query = q;
    let ended: (e: unknown) => void = () => {};
    const endedEarly = new Promise<never>((_, reject) => (ended = reject));
    endedEarly.catch(() => {});
    this.cancelOpening = () => ended(new Error("会话已关闭"));
    this.pumpDone = this.pump(q, ended);
    let init: Awaited<ReturnType<SdkQuery["initializationResult"]>>;
    try {
      // 等 CLI 起来（MCP 连上，alwaysLoad 会等它），不发消息、不调模型。
      if (p.nativeAutoReview) {
        let timer: unknown;
        const timeout = new Promise<never>((_, reject) => {
          timer = this.timers.setTimeout(() => reject(new Error("Claude 原生 auto 关键能力协商超时，拒绝启动")), 30_000);
        });
        try {
          init = await Promise.race([q.initializationResult(), endedEarly, timeout]);
        } finally {
          if (timer !== undefined) this.timers.clearTimeout(timer);
        }
        if (this.closing) throw new Error("会话已关闭");
        // SDK 进程内服务走 sdkMcpServers 控制通道，不产生外部 MCP 的应用回执；
        // 本地搜索另由下面的静默 init 核对三个别名及 connected 状态。
        const externalMcpRequired = Object.values(options.mcpServers ?? {}).some((server) => server.type !== "sdk");
        const problem = nativeAutoInitializationProblem(init, externalMcpRequired);
        if (problem) throw new Error(problem);
        await this.checkNativeAuto(endedEarly);
      } else init = await Promise.race([q.initializationResult(), endedEarly]);
      if (this.closing) throw new Error("会话已关闭");
    } catch (e) {
      if (p.nativeAutoReview) await this.closeFailedOpen();
      throw new RunnerError(RUNNER_ERRORS.openFailed, `Claude CLI 没有起来：${errorText(e)}`, { exitAfter: !!p.nativeAutoReview });
    } finally {
      this.cancelOpening = null;
    }
    this.event({
      type: "session.updated",
      status: "ready",
      nativeThreadId: this.sessionId,
      model: p.model,
      sandbox: { preset: p.preset, network: p.network },
      sandboxMatches: null,
      message: null,
      // 服务器上的：初始化结果里的账号信息（不额外调模型），平台据此记花费（m7-spec 8.2，字段 X10 待实测）
      ...(p.remote ? { account: accountInfoOf(init?.account) } : {}),
    });
    return { nativeThreadId: this.sessionId };
  }

  turnStart(p: TurnStartParams): void {
    const mapper = this.ready();
    try {
      this.tracker.startTurn(p.turnId, p.uuid, p.text);
    } catch (e) {
      throw new RunnerError(RUNNER_ERRORS.invalidRequest, errorText(e));
    }
    this.cancelSearches();
    this.searchAbort = new AbortController();
    this.event({ type: "turn.updated", turnId: p.turnId, status: "running", nativeTurnId: p.uuid });
    this.event(mapper.userMessage(p.turnId, p.uuid, p.text));
    this.queue.push(composedUserMessage(p.text, p.uuid, this.sessionId));
  }

  steer(p: TurnSteerParams): RunnerSteerResult {
    const mapper = this.ready();
    const r = this.tracker.steer(p.turnId, p.uuid, p.text);
    if (r !== "steered") return r;
    this.event(mapper.userMessage(p.turnId, p.uuid, p.text));
    // next：等当前工具结束后送达；不用 now，它会杀掉正在跑的命令（m4-spec 5.8）。
    this.queue.push(steerUserMessage(p.text, p.uuid, this.sessionId));
    return "steered";
  }

  async interrupt(p: TurnInterruptParams): Promise<void> {
    this.ready();
    if (!this.tracker.requestInterrupt(p.turnId)) return;
    this.cancelSearches();
    if (this.interruptTimer === null) {
      this.interruptTimer = this.timers.setTimeout(() => {
        this.log("error", `中断后 ${INTERRUPT_TIMEOUT_MS / 1000} 秒这一轮还没结束，结束 runner 进程`);
        this.deps.exit(1);
      }, INTERRUPT_TIMEOUT_MS);
    }
    await this.callInterrupt();
  }

  respond(p: { requestId: string; response: RunnerRequestResponse }): void {
    const lr = this.live.get(p.requestId);
    if (!lr) throw new RunnerError(RUNNER_ERRORS.requestNotLive, `请求 ${p.requestId} 已经不在等待回复`);
    let result: SdkPermissionResult;
    try {
      result = lr.answer(p.response);
    } catch (e) {
      if (e instanceof InvalidResponseError) throw new RunnerError(RUNNER_ERRORS.invalidResponse, e.message);
      throw e;
    }
    this.live.delete(p.requestId);
    if (result.behavior === "deny" && lr.toolUseId) this.mapper?.noteDenied(lr.toolUseId);
    this.event({ type: "request.updated", turnId: lr.turnId, request: { ...lr.request, status: "resolved" } });
    lr.resolve(result);
  }

  compact(p: SessionCompactParams): void {
    const mapper = this.ready();
    const uuid = this.uuid();
    this.tracker.startCompact(uuid);
    this.event(mapper.startCompaction(this.tracker.turnIdForItems(), uuid));
    const text = p.instructions && p.instructions.trim() ? `/compact ${p.instructions.trim()}` : "/compact";
    // runner 自己推的 /compact 不带 client_composed，要 CLI 当命令执行（m5-spec 4.5）。
    this.queue.push(plainUserMessage(text, uuid, this.sessionId));
  }

  /** 关掉 query，等消息流结束。 */
  async close(): Promise<void> {
    this.closing = true;
    this.nativeReady = false;
    this.cancelOpening?.();
    this.cancelSearches();
    this.queue.close();
    try {
      this.query?.close();
    } catch {
      // 已经关了
    }
    if (this.pumpDone) await this.pumpDone;
    await this.localSearchServer?.instance.close();
  }

  // ---------- 内部 ----------

  /** 失败回复必须送达，让调用方按 exitAfter 结束进程；不能卡在故障 SDK 的消息流上。 */
  private async closeFailedOpen(): Promise<void> {
    let timer: unknown;
    try {
      await Promise.race([
        this.close().catch((e: unknown) => { this.log("warn", `启动失败后的关闭出错：${errorText(e)}`); }),
        new Promise<void>((resolve) => {
          timer = this.timers.setTimeout(() => {
            this.log("warn", "启动失败后 SDK 未在 5 秒内关闭，返回失败并结束 runner");
            resolve();
          }, 5_000);
        }),
      ]);
    } finally {
      if (timer !== undefined) this.timers.clearTimeout(timer);
    }
  }

  private ready(): SdkMapper {
    if (!this.query || !this.mapper || this.closing) throw new RunnerError(RUNNER_ERRORS.notReady, "会话还没有打开，或者已经关闭");
    if (this.params?.nativeAutoReview && !this.nativeReady) throw new RunnerError(RUNNER_ERRORS.notReady, "会话尚未通过原生 auto 能力核对");
    return this.mapper;
  }

  private event(e: RunnerAgentEvent): void {
    this.deps.sink.event(e);
  }

  private log(level: RunnerLog["level"], message: string, data?: unknown): void {
    this.deps.sink.log(data === undefined ? { level, message } : { level, message, data });
  }

  private emitMapped(out: MapOutput): void {
    for (const e of out.events) this.event(e);
    for (const d of out.outputs) this.deps.sink.output(d);
  }

  private async callInterrupt(): Promise<void> {
    const q = this.query;
    if (!q) return;
    try {
      const r = await q.interrupt();
      const still = r && Array.isArray(r.still_queued) ? r.still_queued : [];
      this.apply(this.tracker.interruptReceipt(still));
    } catch (e) {
      this.log("warn", `调用 interrupt 失败：${errorText(e)}`);
    }
  }

  /** 和 Dot 的工具核对一样：shouldQuery:false 获取 init，不发模型请求。 */
  private async checkNativeAuto(ended: Promise<never>): Promise<void> {
    const init = new Promise<SdkMessage>((resolve, reject) => { this.nativeInit = { resolve, reject }; });
    const uuid = this.uuid();
    const done = new Promise<SdkResultMessage>((resolve) => { this.nativeProbe = { uuid, resolve }; });
    this.tracker.addSilent(uuid);
    let timer: unknown;
    const timeout = new Promise<never>((_, reject) => { timer = this.timers.setTimeout(() => reject(new Error("无法确认 Claude 原生 auto 权限模式，已停止会话")), 30_000); });
    this.queue.push(composedUserMessage("平台原生 auto 权限模式核对：仅追加上下文，不执行任务。", uuid, this.sessionId, false));
    try {
      const [m, r] = await Promise.race([Promise.all([init, done]), ended, timeout]);
      if (m.permissionMode !== "auto") throw new Error(`Claude 未启用原生 auto（实际 ${String(m.permissionMode)}），禁止降级执行`);
      if (this.localSearchServer) this.checkSearchInit(m);
      if (r.is_error || r.subtype !== "success" || r.num_turns !== 0) throw new Error("原生 auto 的无模型核对未成功，已停止会话");
      if (this.closing) throw new Error("会话已关闭");
      this.nativeReady = true;
    } finally {
      if (timer !== undefined) this.timers.clearTimeout(timer);
      this.nativeInit = null;
      this.nativeProbe = null;
    }
  }

  private checkSearchInit(m: SdkMessage): void {
    const tools = Array.isArray(m.tools) ? m.tools : [];
    const servers = Array.isArray(m.mcp_servers) ? m.mcp_servers : [];
    if (!LOCAL_SEARCH_TOOLS.every((tool) => tools.includes(localSearchToolName(tool))) || LOCAL_SEARCH_TOOLS.some((tool) => tools.includes(tool))) throw new Error("无法确认平台本地搜索工具已替换原生递归搜索，已停止会话");
    if (!servers.some((server) => isRecord(server) && server.name === LOCAL_SEARCH_MCP_SERVER && server.status === "connected")) throw new Error("平台本地搜索 MCP 未连接，已停止会话");
  }

  private cancelSearches(): void {
    this.searchAbort.abort();
    this.searchPermits.clear();
  }

  private async runLocalSearch(tool: LocalSearchTool, supplied: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
    const { __opendots_search_permit: token, ...input } = supplied;
    const permit = typeof token === "string" ? this.searchPermits.get(token) : undefined;
    if (typeof token === "string") this.searchPermits.delete(token);
    const current = this.tracker.turnIdForItems();
    if (!permit || !this.nativeReady || this.closing || !current || current !== permit.turnId || permit.tool !== tool || permit.input !== searchInputKey(input)) throw new Error("本地搜索缺少当前轮次的一次性权限核对，拒绝执行");
    const bounded = AbortSignal.any([this.searchAbort.signal, permit.signal, ...(signal ? [signal] : [])]);
    try {
      const result = await executeLocalSearch(tool, input, this.permissionContext(), bounded, this.deps.searchSnapshot);
      bounded.throwIfAborted();
      if (this.tracker.turnIdForItems() !== permit.turnId) throw new Error("搜索所属轮次已结束，拒绝返回结果");
      return result;
    } catch (e) {
      this.auditNativeDenial(permit.id, localSearchToolName(tool), input, errorText(e), "platform");
      throw e;
    }
  }

  private permissionContext(): PermissionContext {
    const p = this.params!;
    return { agentId: p.agentId, generation: p.generation, preset: p.preset, cwd: p.cwd, denyRead: p.denyRead, tmpDir: p.tmpDir, stateDir: p.stateDir ?? null,
      ...(this.deps.realpath ? { realpath: this.deps.realpath } : {}) };
  }

  private auditNativeDenial(nativeId: string, tool: string, input: Record<string, unknown>, reason: string, source: "platform" | "native_claude"): void {
    if (this.nativeDenied.has(nativeId)) return;
    const current = this.tracker.turnIdForItems();
    const turnId = this.nativeTurns.get(nativeId);
    // 核对消息、外来轮次和上一轮迟到的拒绝不能冒记给当前工作。
    if (!turnId || turnId !== current) return;
    reason = reason.trim().slice(0, 2000) || NATIVE_DENIAL_NO_REASON;
    this.nativeDenied.add(nativeId);
    this.mapper?.noteDenied(nativeId);
    const d = approvalRequest(this.permissionContext(), nativeId, tool, input, { signal: new AbortController().signal, toolUseID: nativeId });
    if (d.action !== "ask") return;
    this.event({ type: "request.updated", turnId, request: {
      ...d.request, status: "resolved", isBlocking: false, body: `${d.request.body}\n拒绝原因：${reason}`,
      nativeReview: { source, decision: "deny", reason },
    } });
  }

  private preToolUse: SdkHookCallback = async (raw, toolUseId, opts) => {
    const id = typeof raw.tool_use_id === "string" ? raw.tool_use_id : toolUseId ?? `hook-${++this.requestCount}`;
    const tool = typeof raw.tool_name === "string" ? raw.tool_name : "未知工具";
    const input = isRecord(raw.tool_input) ? raw.tool_input : {};
    this.nativeInputs.set(id, input);
    if (!this.nativeTurns.has(id)) this.nativeTurns.set(id, this.tracker.turnIdForItems());
    let reason: string | null;
    try {
      reason = this.closing ? "会话正在关闭，平台拒绝执行" : this.tracker.interrupting ? "当前轮次正在中断，平台拒绝执行" : !this.nativeReady ? "原生 auto 权限模式尚未核对，平台拒绝执行" : opts.signal.aborted ? "平台权限检查已取消，拒绝执行" : !this.tracker.turnIdForItems() || this.nativeTurns.get(id) !== this.tracker.turnIdForItems() ? "工具请求不属于当前平台轮次，拒绝执行" : nativeAutoDenial(this.params!, this.permissionContext(), tool, input);
    } catch (e) {
      reason = `平台无法完成权限检查，拒绝执行：${errorText(e)}`;
    }
    if (!reason) {
      const search = this.localSearchServer && LOCAL_SEARCH_TOOLS.find((name) => tool === localSearchToolName(name));
      if (search) {
        const { __opendots_search_permit: _old, ...searchInput } = input;
        const token = randomUUID();
        if (this.searchPermits.size >= 1000) reason = "本轮待执行搜索过多，平台拒绝执行";
        else {
          this.searchPermits.set(token, { id, turnId: this.tracker.turnIdForItems()!, tool: search, input: searchInputKey(searchInput), signal: opts.signal });
          return { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { ...searchInput, __opendots_search_permit: token } } };
        }
      } else return {};
    }
    this.auditNativeDenial(id, tool, input, reason, "platform");
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
  };

  private permissionDenied: SdkHookCallback = async (raw, toolUseId) => {
    const id = typeof raw.tool_use_id === "string" ? raw.tool_use_id : toolUseId ?? `deny-${++this.requestCount}`;
    const tool = typeof raw.tool_name === "string" ? raw.tool_name : "未知工具";
    const reason = typeof raw.reason === "string" && raw.reason.trim() ? raw.reason : NATIVE_DENIAL_NO_REASON;
    this.auditNativeDenial(id, tool, isRecord(raw.tool_input) ? raw.tool_input : this.nativeInputs.get(id) ?? {}, reason, "native_claude");
    return { hookSpecificOutput: { hookEventName: "PermissionDenied", retry: false } };
  };

  private canUseTool: SdkCanUseTool = (toolName, input, opts) => {
    const p = this.params!;
    const ctx = this.permissionContext();
    let nativeId = opts.toolUseID ?? opts.requestId ?? `cu-${this.requestCount + 1}`;
    if (this.live.has(`req:claude:${p.agentId}:${p.generation}:${nativeId}`)) nativeId = `${nativeId}-${this.requestCount + 1}`;
    this.requestCount += 1;
    if (p.nativeAutoReview && !this.nativeTurns.has(nativeId)) this.nativeTurns.set(nativeId, this.tracker.turnIdForItems());
    const staleNative = !this.tracker.turnIdForItems() || this.nativeTurns.get(nativeId) !== this.tracker.turnIdForItems();
    if (p.nativeAutoReview && (this.closing || this.tracker.interrupting || !this.nativeReady || staleNative || opts.signal.aborted || toolName !== ASK_USER_QUESTION)) {
      let hard: string | null;
      try { hard = nativeAutoDenial(p, ctx, toolName, input); }
      catch (e) { hard = `平台无法完成权限检查：${errorText(e)}`; }
      const reason = this.closing ? "会话正在关闭，平台拒绝执行" : this.tracker.interrupting ? "当前轮次正在中断，平台拒绝执行" : !this.nativeReady ? "原生 auto 权限模式尚未核对，平台拒绝执行" : staleNative ? "工具请求不属于当前平台轮次，拒绝执行" : opts.signal.aborted ? "权限请求已取消，平台拒绝执行" : hard ?? "Claude 原生 auto 未直接批准此操作，平台拒绝执行；未提供分类器拒绝详情";
      this.auditNativeDenial(nativeId, toolName, input, reason, "platform");
      return Promise.resolve({ behavior: "deny", message: reason });
    }
    const d = decideToolUse(ctx, nativeId, toolName, input, opts);
    if (d.action === "allow") return Promise.resolve(d.result);
    if (d.action === "deny") {
      if (opts.toolUseID) this.mapper?.noteDenied(opts.toolUseID);
      this.log("info", `自动拒绝 ${toolName}`, { reason: d.result.behavior === "deny" ? d.result.message : null });
      return Promise.resolve(d.result);
    }
    return new Promise<SdkPermissionResult>((resolve) => {
      const id = d.request.id;
      const turnId = this.tracker.turnIdForItems();
      this.live.set(id, { request: d.request, turnId, toolUseId: opts.toolUseID ?? null, answer: d.answer, resolve });
      this.event({ type: "request.updated", turnId, request: d.request });
      // CLI 不再等了（轮次被中断等）：请求转为过期（D-142）。
      const onAbort = (): void => void this.expire(id);
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    });
  };

  /** 请求转为过期，给 SDK 一个拒绝。 */
  private expire(id: string): boolean {
    const lr = this.live.get(id);
    if (!lr) return false;
    this.live.delete(id);
    this.event({ type: "request.updated", turnId: lr.turnId, request: { ...lr.request, status: "expired" } });
    lr.resolve({ behavior: "deny", message: "请求已过期" });
    return true;
  }

  private async pump(q: SdkQuery, ended: (e: unknown) => void): Promise<void> {
    let error: unknown = null;
    try {
      for await (const m of q) this.handle(m);
    } catch (e) {
      error = e;
    }
    for (const id of Array.from(this.live.keys())) this.expire(id);
    if (this.closing) {
      // 正常关闭：进程由调用方在回复 session.close 之后结束。
      ended(new Error("会话已关闭"));
      return;
    }
    const why = error === null ? "Claude 进程意外结束" : `Claude 进程出错：${errorText(error)}`;
    ended(new Error(why));
    this.log("error", why);
    this.deps.exit(1);
  }

  /** 一条 SDK 消息。处理出错只记日志，不让消息流断掉。 */
  handle(m: SdkMessage): void {
    const mapper = this.mapper;
    if (!mapper || this.closing) return;
    try {
      if (this.params?.nativeAutoReview && m.type === "system" && m.subtype === "init") {
        let initError: Error | null = m.permissionMode !== "auto" ? new Error(`Claude 权限模式已变成 ${String(m.permissionMode)}，原生 auto 不可用，已停止会话`) : null;
        if (!initError && this.localSearchServer) {
          try { this.checkSearchInit(m); } catch (e) { initError = e instanceof Error ? e : new Error(errorText(e)); }
        }
        if (initError) {
          const error = initError;
          if (this.nativeInit) this.nativeInit.reject(error);
          else {
            this.nativeReady = false;
            this.cancelSearches();
            const turnId = this.tracker.activeTurnId;
            if (turnId) this.event({ type: "turn.terminal", turnId, nativeTurnId: null, status: "failed", failure: { kind: "other", message: error.message } });
            this.closing = true;
            this.queue.close();
            this.query?.close();
            this.deps.exit(1);
          }
        } else {
          this.nativeInit?.resolve(m);
          this.apply(this.tracker.observe(m));
          this.emitMapped(mapper.map(m, this.tracker.turnIdForItems()));
        }
        return;
      }
      if (this.params?.nativeAutoReview && m.type === "system" && m.subtype === "permission_denied" && typeof m.tool_use_id === "string") {
        const reason = typeof m.decision_reason === "string" && m.decision_reason.trim() ? m.decision_reason : typeof m.message === "string" && m.message.trim() ? m.message : NATIVE_DENIAL_NO_REASON;
        this.auditNativeDenial(m.tool_use_id, typeof m.tool_name === "string" ? m.tool_name : "未知工具", this.nativeInputs.get(m.tool_use_id) ?? {}, reason, "native_claude");
      }
      if (m.type === "result") {
        const r = m as SdkResultMessage;
        if (this.params?.nativeAutoReview) for (const d of r.permission_denials ?? []) {
          this.auditNativeDenial(d.tool_use_id, d.tool_name, d.tool_input, NATIVE_DENIAL_NO_REASON, "native_claude");
        }
        if (this.nativeProbe) {
          this.apply(this.tracker.onResult(r, resultOutcome(r, mapper.lastError, { auth: this.params!.auth, rateLimitResetsAt: mapper.rateLimitResetsAt() })));
          return;
        }
        const foreign = this.tracker.isForeign;
        const out = mapper.map(r, this.tracker.turnIdForItems());
        if (!foreign) this.emitMapped(out);
        const outcome = resultOutcome(r, mapper.lastError, { auth: this.params!.auth, rateLimitResetsAt: mapper.rateLimitResetsAt() });
        this.apply(this.tracker.onResult(r, outcome));
        return;
      }
      this.apply(this.tracker.observe(m));
      if (this.params?.nativeAutoReview && m.type === "assistant" && isRecord(m.message) && Array.isArray(m.message.content)) {
        for (const block of m.message.content) if (isRecord(block) && block.type === "tool_use" && typeof block.id === "string") {
          if (!this.nativeTurns.has(block.id)) this.nativeTurns.set(block.id, this.tracker.turnIdForItems());
          if (isRecord(block.input)) this.nativeInputs.set(block.id, block.input);
        }
      }
      const out = mapper.map(m, this.tracker.turnIdForItems());
      if (!this.tracker.isForeign) this.emitMapped(out);
      if (!KNOWN_TYPES.has(m.type) && !this.unknownTypes.has(m.type)) {
        // 不认识的消息类型只记日志（m4-spec 5.10）。
        this.unknownTypes.add(m.type);
        this.log("debug", `不认识的 SDK 消息类型 ${m.type}`);
      }
    } catch (e) {
      this.log("warn", `处理 SDK 消息出错：${errorText(e)}`, { type: m.type });
    }
  }

  private apply(actions: TrackerAction[]): void {
    for (const a of actions) {
      switch (a.type) {
        case "interrupt":
          void this.callInterrupt();
          break;
        case "log":
          this.log(a.level, a.message, a.data);
          break;
        case "clear_interrupt_timer":
          if (this.interruptTimer !== null) this.timers.clearTimeout(this.interruptTimer);
          this.interruptTimer = null;
          break;
        case "silent_done":
          if (this.nativeProbe?.uuid === a.uuid) this.nativeProbe.resolve(a.result);
          break;
        case "terminal": {
          this.cancelSearches();
          for (const [id, lr] of Array.from(this.live)) if (lr.turnId === a.turnId) this.expire(id);
          if (a.dropped.length) {
            const list = a.dropped.map((t) => `- ${t.length > 200 ? `${t.slice(0, 200)}…` : t}`).join("\n");
            this.event(this.mapper!.notice(a.turnId, `${DROPPED_STEERS_NOTICE}：\n${list}`));
          }
          if (a.limit) this.event({ type: "limit.reached", resetsAt: a.limit.resetsAt, message: a.limit.message });
          this.event({ type: "turn.terminal", turnId: a.turnId, nativeTurnId: a.nativeTurnId, status: a.status, failure: a.failure });
          break;
        }
      }
    }
  }
}

const NATIVE_DENIAL_NO_REASON = "Claude Code 原生权限检查拒绝了此操作；SDK 未提供具体拒绝理由";
function isRecord(v: unknown): v is Record<string, unknown> { return typeof v === "object" && v !== null && !Array.isArray(v); }
function searchInputKey(input: Record<string, unknown>): string {
  return JSON.stringify(Object.fromEntries(Object.keys(input).sort().map((key) => [key, input[key]])));
}

const KNOWN_TYPES: ReadonlySet<string> = new Set([
  "assistant",
  "user",
  "result",
  "system",
  "stream_event",
  "command_lifecycle",
  "rate_limit_event",
  "tool_progress",
  "tool_use_summary",
  "auth_status",
  "prompt_suggestion",
]);

export function errorText(e: unknown): string {
  if (e instanceof Error) return e.message || e.name;
  return String(e);
}
