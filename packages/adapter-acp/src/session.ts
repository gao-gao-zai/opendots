// SPDX-License-Identifier: GPL-3.0-or-later
// 一个 ACP 会话（m4-spec 4.3～4.6）：开会话、发 prompt、取消、权限请求，按到达顺序把 session/update 翻译成统一事件。
// 适配器只翻译协议，不做编排决定，也从不替你批准任何权限请求（第 15 节第 7 条）。
import * as acp from "@agentclientprotocol/sdk";
import type {
  AgentEvent,
  AgentPreset,
  AgentSession,
  DriverItem,
  DriverRequest,
  McpServerSpec,
  OpenSessionInput,
  OutputDelta,
  RequestResponse,
  SteerResult,
} from "@opendots/contracts";
import { ids } from "@opendots/contracts";
import { ACP_SUPPORTED_PROTOCOL_VERSION } from "./capabilities.ts";
import { AcpOpenError, AcpProtocolVersionError, InvalidResponseError, RequestNotLiveError, describeError } from "./errors.ts";
import { AcpLevelError } from "./launch.ts";
import { errorMessage, type AdapterLogger } from "./logger.ts";
import type { ReportCheck } from "./report-check.ts";
import {
  blockText,
  classifyError,
  clip,
  currentName,
  emptyTool,
  findCategory,
  isToolDone,
  matchEffort,
  matchModel,
  mergeTool,
  rpcErrorText,
  stopReasonOutcome,
  toolOutput,
  toolShape,
  toolStatus,
  toolText,
  type ToolState,
} from "./translate.ts";
import { AcpWire, type AcpIo, type RpcErrorBody, type WireFrame } from "./wire.ts";

type EventListener = (event: AgentEvent, seq: number) => void;
type ExitInfo = { code: number | null; signal: string | null };

export const CLIENT_INFO = { name: "opendots", title: "OpenDots", version: "0.1.0" } as const;

/** initialize 里声明的客户端能力（m4-spec 4.1）：不提供 fs、terminal；收 notice 和 compaction。 */
export const CLIENT_CAPABILITIES: acp.ClientCapabilities = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
  session: { notices: {}, compaction: {} },
};

export interface AcpSessionOptions {
  agentId: string;
  generation: number;
  child: AcpIo;
  logger: AdapterLogger;
  /** 按工具名映射的表（内置 dsh 的，m4-spec 4.5）。 */
  toolMap: Readonly<Record<string, "command" | "file_change">> | null;
  stderrTailLines?: number;
  /** session/close 等多久，默认 5 秒。 */
  closeTimeoutMs?: number;
  timers?: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };
}

/** 开会话要的东西（driver 算好传进来）。 */
export interface AcpOpenParams {
  input: OpenSessionInput;
  isDsh: boolean;
  /** 通用 ACP 这一档要切到的模式（m4-spec 3.7）。 */
  modeId: string | null;
  checkReport: (spec: McpServerSpec) => Promise<ReportCheck>;
}

interface LiveRequest {
  key: string;
  request: DriverRequest;
  turnId: string | null;
  optionIds: string[];
}

interface OpenText {
  type: "assistant_message" | "reasoning";
  /** 有 messageId 时的原生编号（不带续写后缀）。 */
  base: string | null;
  nativeId: string;
  text: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function intOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? Math.round(v) : null;
}

/** JSON-RPC 编号的键还原成给人看的编号（字符串编号去掉引号）。 */
function nativeOfKey(key: string): string {
  try {
    const v: unknown = JSON.parse(key);
    return typeof v === "string" || typeof v === "number" ? String(v) : key;
  } catch {
    return key;
  }
}

export class AcpSession implements AgentSession {
  readonly agentId: string;
  readonly generation: number;
  readonly child: AcpIo;
  readonly wire: AcpWire;
  readonly connection: acp.ClientConnection;
  private readonly logger: AdapterLogger;
  private readonly toolMap: AcpSessionOptions["toolMap"];
  private readonly timers: NonNullable<AcpSessionOptions["timers"]>;
  private readonly closeTimeoutMs: number;

  private sessionId: string | null = null;
  private s8 = "";
  private init: acp.InitializeResponse | null = null;
  private configOptions: acp.SessionConfigOption[] = [];
  private modelName: string | null = null;
  private preset: AgentPreset | null = null;

  private seq = 0;
  private readonly eventListeners: EventListener[] = [];
  private backlog: [AgentEvent, number][] = [];
  private readonly outputListeners: ((d: OutputDelta) => void)[] = [];
  private readonly exitListeners: ((info: ExitInfo) => void)[] = [];
  private exitInfo: ExitInfo | null = null;

  private activeTurn: string | null = null;
  /** prompt 请求编号 → 轮次。 */
  private readonly promptTurns = new Map<string, string>();
  /** 发出去的 prompt 对应哪一轮：startTurn 发请求时记下，请求真正写出时取走。 */
  private sendingTurn: string | null = null;
  /** 新会话的第一条 prompt 末尾要拼的平台要求（没声明 systemPrompt 的通用 ACP，m4-spec 4.4）。 */
  private instructionsSuffix: string | null = null;
  /** session/load 还没返回：回放的更新一律丢掉（m4-spec 4.3）。 */
  private droppingReplay = false;
  private droppedReplays = 0;

  private openText: OpenText | null = null;
  /** 已经完成的、有 messageId 的文字条目：同一 messageId 晚到的分片另起一条续写，不改已经完成的条目。 */
  private readonly closedText = new Map<string, number>();
  private readonly tools = new Map<string, ToolState>();
  private readonly openTools = new Set<string>();
  private readonly compactions = new Map<string, string>();
  private readonly live = new Map<string, LiveRequest>();
  private syntheticCount = 0;
  private unknownCount = 0;
  private readonly unknownVariants = new Map<string, number>();

  private readonly stderrTail: string[] = [];
  private readonly stderrMax: number;
  private stderrPartial = "";

  constructor(opts: AcpSessionOptions) {
    this.agentId = opts.agentId;
    this.generation = opts.generation;
    this.child = opts.child;
    this.logger = opts.logger;
    this.toolMap = opts.toolMap;
    this.timers = opts.timers ?? { setTimeout, clearTimeout };
    this.closeTimeoutMs = opts.closeTimeoutMs ?? 5_000;
    this.stderrMax = opts.stderrTailLines ?? 40;
    this.wire = new AcpWire(opts.child, {
      onFrame: (f) => this.onFrame(f),
      onOutgoingRequest: (method, key) => {
        if (method === acp.methods.agent.session.prompt && this.sendingTurn !== null) {
          this.promptTurns.set(key, this.sendingTurn);
          this.sendingTurn = null;
        }
      },
      onProtocolError: (message, detail) => this.logger.warn(`ACP 智能体：${message}`, { agentId: this.agentId, detail }),
    });
    const app = acp
      .client({ name: "opendots" })
      .onRequest(
        acp.methods.client.session.requestPermission,
        (p: unknown) => p,
        ({ requestId }) => this.wire.permissionAnswer(requestId),
      )
      .onRequest("*", ({ method }) => {
        throw acp.RequestError.methodNotFound(method);
      })
      .onNotification("*", () => {});
    this.connection = app.connect(this.wire.stream);
    opts.child.onStderr((chunk) => this.onStderr(chunk));
    void opts.child.exited.then(
      (info) => this.onProcessExit(info),
      () => this.onProcessExit({ code: null, signal: null }),
    );
  }

  get nativeThreadId(): string {
    if (this.sessionId === null) throw new Error("ACP 会话还没有打开");
    return this.sessionId;
  }

  get initializeResponse(): acp.InitializeResponse | null {
    return this.init;
  }

  /** 认不出的 session/update 有几条（m4-spec 4.1：只计数，不入库）。 */
  get unknownUpdateCount(): number {
    return this.unknownCount;
  }

  /** session/load 回放时丢掉的更新条数。 */
  get droppedReplayCount(): number {
    return this.droppedReplays;
  }

  /** 最近的 stderr，用在出错信息里。 */
  stderrText(): string {
    return [...this.stderrTail, this.stderrPartial].filter((l) => l !== "").join("\n");
  }

  // ---------- 开会话（m4-spec 4.3） ----------

  async initialize(): Promise<acp.InitializeResponse> {
    const init = await this.connection.agent.request(acp.methods.agent.initialize, {
      protocolVersion: ACP_SUPPORTED_PROTOCOL_VERSION,
      clientCapabilities: CLIENT_CAPABILITIES,
      clientInfo: { ...CLIENT_INFO },
    });
    if (init.protocolVersion !== ACP_SUPPORTED_PROTOCOL_VERSION) throw new AcpProtocolVersionError(init.protocolVersion);
    this.init = init;
    return init;
  }

  async open(p: AcpOpenParams): Promise<void> {
    const { input } = p;
    this.preset = input.preset;
    const init = this.init ?? (await this.initialize());
    const ac = init.agentCapabilities ?? {};
    const sc = ac.sessionCapabilities ?? {};
    const supportsHttp = ac.mcpCapabilities?.http === true;

    // 汇报服务：不支持 HTTP MCP 的不放，汇报退回"按格式写最后一条回复"（m4-spec 4.3）。
    // session/new 失败统一回 -32603，分不出连不上和令牌错，所以先自己连一次。
    const mcpServers: acp.McpServer[] = [];
    if (supportsHttp) {
      for (const s of input.mcpServers) {
        const r = await p.checkReport(s);
        if (!r.ok) throw new AcpOpenError(r.message);
        mcpServers.push({ type: "http", name: s.name, url: s.url, headers: [{ name: "Authorization", value: `Bearer ${s.bearerToken}` }] });
      }
    }

    // 平台的要求（m4-spec 4.4）：dsh 写在 AGENTS.md（driver 已经写好）；声明了 systemPrompt 的用 append；
    // 其他的拼在新会话第一条 prompt 的末尾。
    const instructions = input.developerInstructions.trim();
    const systemPrompt: acp.SystemPrompt | null =
      !p.isDsh && sc.systemPrompt && instructions !== "" ? { mode: "append", content: [{ type: "text", text: instructions }] } : null;
    this.instructionsSuffix = !p.isDsh && !sc.systemPrompt && !input.resume && instructions !== "" ? instructions : null;
    const extra = systemPrompt ? { systemPrompt } : {};

    let resp: acp.NewSessionResponse | acp.ResumeSessionResponse | acp.LoadSessionResponse | void;
    if (input.resume) {
      // 以 OpenDots 自己记的编号为准（m4-spec 4.3）；cwd 不变；汇报服务每代一个新令牌，每次都重传。
      this.setSessionId(input.resume.nativeThreadId);
      const params = { sessionId: input.resume.nativeThreadId, cwd: input.cwd, mcpServers, ...extra };
      if (sc.resume) {
        resp = await this.connection.agent.request(acp.methods.agent.session.resume, params);
      } else if (ac.loadSession === true) {
        this.droppingReplay = true;
        try {
          resp = await this.connection.agent.request(acp.methods.agent.session.load, params);
        } finally {
          this.droppingReplay = false;
        }
      } else {
        throw new AcpOpenError("这个智能体既不支持 session/resume 也不支持 session/load，不能恢复会话");
      }
    } else {
      const r = await this.connection.agent.request(acp.methods.agent.session.new, { cwd: input.cwd, mcpServers, ...extra });
      this.setSessionId(r.sessionId);
      resp = r;
    }
    const sessionId = this.nativeThreadId;
    this.configOptions = (resp && resp.configOptions) ?? [];
    const modes = (resp && resp.modes) ?? null;

    // 档位的模式（m4-spec 3.7）：配了模式编号却切不过去就失败，不悄悄放宽。
    if (p.modeId !== null) {
      if (!modes || !modes.availableModes.some((m) => m.id === p.modeId)) {
        throw new AcpLevelError(`智能体没有声明模式「${p.modeId}」，不能用这一档开会话`);
      }
      if (modes.currentModeId !== p.modeId) await this.connection.agent.request(acp.methods.agent.session.setMode, { sessionId, modeId: p.modeId });
    }

    // 模型和思考强度（m4-spec 4.3）：恢复时也总是重传（6.2）。找不到的写一个说明，不算失败。
    const notes: string[] = [];
    const setOption = async (category: string, wanted: string | null, what: string, match: typeof matchModel) => {
      if (!wanted) return;
      const o = findCategory(this.configOptions, category);
      if (!o) {
        notes.push(`这个智能体没有可选的${what}，忽略指定的「${wanted}」`);
        return;
      }
      const m = match(o, wanted);
      if (!m) {
        notes.push(`智能体没有${what}「${wanted}」，用它当前的「${currentName(o) ?? "默认"}」`);
        return;
      }
      if (o.type === "select" && o.currentValue === m.value) return;
      const r = await this.connection.agent.request(acp.methods.agent.session.setConfigOption, { sessionId, configId: o.id, value: m.value });
      if (r && Array.isArray(r.configOptions)) this.configOptions = r.configOptions;
    };
    await setOption("model", input.model, "模型", matchModel);
    await setOption("thought_level", input.reasoningEffort, "思考强度", matchEffort);
    this.modelName = currentName(findCategory(this.configOptions, "model")) ?? input.model;

    for (const n of notes) this.syntheticItem(null, "notice", n);
    this.emit({
      type: "session.updated",
      status: "ready",
      nativeThreadId: sessionId,
      model: this.modelName,
      sandbox: { preset: input.preset },
      sandboxMatches: null,
      message: notes.length ? notes.join("；") : null,
    });
  }

  private setSessionId(id: string): void {
    this.sessionId = id;
    this.s8 = id.slice(0, 8);
  }

  // ---------- 监听 ----------

  /** 第一个监听器会先收到注册之前攒下的事件（比如 session.updated）。 */
  onEvent(listener: EventListener): void {
    this.eventListeners.push(listener);
    if (this.backlog.length) {
      const b = this.backlog;
      this.backlog = [];
      for (const [e, s] of b) this.callListener(listener, e, s);
    }
  }

  onOutput(listener: (delta: OutputDelta) => void): void {
    this.outputListeners.push(listener);
  }

  onExit(listener: (info: ExitInfo) => void): void {
    if (this.exitInfo) {
      listener(this.exitInfo);
      return;
    }
    this.exitListeners.push(listener);
  }

  // ---------- 控制（m4-spec 4.4） ----------

  /** 发 session/prompt，不等结果；结果到了再发 turn.terminal。 */
  async startTurn(input: { turnId: string; text: string }): Promise<void> {
    const sessionId = this.nativeThreadId;
    if (this.wire.isEnded || this.exitInfo) throw new Error("ACP 智能体进程已经退出");
    if (this.activeTurn !== null) throw new Error("已有进行中的轮次，ACP 同一会话同时只能有一个 prompt");
    const turnId = input.turnId;
    this.activeTurn = turnId;
    this.emit({ type: "turn.updated", turnId, status: "running", nativeTurnId: null });
    this.syntheticItem(turnId, "user_message", input.text);
    let text = input.text;
    if (this.instructionsSuffix !== null) {
      text = `${text}\n\n${this.instructionsSuffix}`;
      this.instructionsSuffix = null;
    }
    this.sendingTurn = turnId;
    this.connection.agent.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text }] }).catch((e: unknown) => {
      // 有响应的结果（包括错误）由队列处理。这里只管没有响应就失败的：进程退出由退出处理，别的记成失败。
      if (this.sendingTurn === turnId) this.sendingTurn = null;
      if (this.wire.isEnded || this.activeTurn !== turnId) return;
      if (e instanceof acp.RequestError) return;
      this.logger.warn("发送 session/prompt 失败", { agentId: this.agentId, error: errorMessage(e) });
      this.finishTurn(turnId, { status: "failed", failure: { kind: "other", message: `发送 prompt 失败：${errorMessage(e)}` }, notice: null });
    });
  }

  /** ACP v1 没有中途插话（m4-spec 4.4）。 */
  async steer(_input: { turnId: string; text: string }): Promise<SteerResult> {
    return "not_steerable";
  }

  /** 先用 cancelled 回答挂着的权限请求，再发 session/cancel；prompt 随后以 cancelled 结束（m4-spec 4.4）。 */
  async interrupt(input: { turnId: string }): Promise<void> {
    if (this.activeTurn === null || this.activeTurn !== input.turnId || this.sessionId === null) return;
    this.expireWhere(() => true);
    if (this.wire.isEnded) return;
    try {
      await this.connection.agent.notify(acp.methods.agent.session.cancel, { sessionId: this.sessionId });
    } catch (e) {
      if (this.wire.isEnded) return;
      throw e;
    }
  }

  async respond(input: { requestId: string; response: RequestResponse }): Promise<void> {
    const lr = this.live.get(input.requestId);
    if (!lr) throw new RequestNotLiveError(input.requestId);
    if (input.response.kind !== "decision") throw new InvalidResponseError("ACP 的权限请求只能选它给的选项之一");
    const optionId = input.response.optionId;
    if (!lr.optionIds.includes(optionId)) throw new InvalidResponseError(`没有选项「${optionId}」，可选的是：${lr.optionIds.join("、")}`);
    this.live.delete(input.requestId);
    if (!this.wire.answer(lr.key, { outcome: { outcome: "selected", optionId } })) throw new RequestNotLiveError(input.requestId);
    this.emit({ type: "request.updated", turnId: lr.turnId, request: { ...lr.request, status: "resolved" } });
  }

  /** 挂着的请求按取消回答；支持的话发 session/close，然后关标准输入。进程由进程管理器结束（m4-spec 4.3）。 */
  async close(): Promise<void> {
    this.expireWhere(() => true);
    if (this.wire.isEnded) return;
    const sc = this.init?.agentCapabilities?.sessionCapabilities;
    if (sc?.close && this.sessionId !== null) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<void>((resolve) => {
        timer = this.timers.setTimeout(resolve, this.closeTimeoutMs);
      });
      try {
        await Promise.race([this.connection.agent.request(acp.methods.agent.session.close, { sessionId: this.sessionId }).then(() => {}), timeout]);
      } catch (e) {
        this.logger.debug?.("session/close 失败", { agentId: this.agentId, error: describeError(e) });
      } finally {
        if (timer !== undefined) this.timers.clearTimeout(timer);
      }
    }
    try {
      this.child.closeStdin();
    } catch {
      // 已经关了
    }
  }

  // ---------- 事件 ----------

  private callListener(l: EventListener, e: AgentEvent, seq: number): void {
    try {
      l(e, seq);
    } catch (err) {
      this.logger.warn(`事件监听器出错：${errorMessage(err)}`, { agentId: this.agentId, type: e.type });
    }
  }

  private emit(event: AgentEvent): void {
    const seq = ++this.seq;
    if (this.eventListeners.length === 0) {
      this.backlog.push([event, seq]);
      return;
    }
    for (const l of this.eventListeners) this.callListener(l, event, seq);
  }

  private output(delta: OutputDelta): void {
    for (const l of this.outputListeners) {
      try {
        l(delta);
      } catch (err) {
        this.logger.warn(`输出监听器出错：${errorMessage(err)}`, { agentId: this.agentId });
      }
    }
  }

  private itemId(nativeId: string): string {
    return ids.driverItem("acp", this.agentId, nativeId);
  }

  private emitItem(item: Omit<DriverItem, "id" | "command" | "cwd" | "exitCode" | "output" | "files" | "requestId"> & Partial<DriverItem>): void {
    this.emit({
      type: "item.updated",
      turnId: this.activeTurn,
      item: { command: null, cwd: null, exitCode: null, output: null, files: null, requestId: null, ...item, id: this.itemId(item.nativeId) },
    });
  }

  /** 平台自己记的条目（用户消息、说明、错误）：没有原生编号，按代次和计数编一个。 */
  private syntheticItem(turnId: string | null, type: "user_message" | "notice" | "error", text: string): void {
    const tag = type === "user_message" ? "u" : type === "notice" ? "n" : "e";
    const nativeId = `${this.s8}:g${this.generation}-${tag}${++this.syntheticCount}`;
    this.emit({
      type: "item.updated",
      turnId,
      item: {
        id: this.itemId(nativeId),
        nativeId,
        type,
        status: type === "error" ? "failed" : "completed",
        text,
        command: null,
        cwd: null,
        exitCode: null,
        output: null,
        files: null,
        requestId: null,
      },
    });
  }

  // ---------- 按到达顺序处理（m4-spec 4.1） ----------

  private onFrame(f: WireFrame): void {
    switch (f.kind) {
      case "update":
        return this.onUpdateFrame(f.params);
      case "permission":
        return this.onPermission(f.key, f.params);
      case "response":
        if (f.method === acp.methods.agent.session.load) {
          this.droppingReplay = false;
          return;
        }
        if (f.method === acp.methods.agent.session.prompt) return this.onPromptResponse(f.key, f.result, f.error);
        return;
    }
  }

  private countUnknown(variant: string): void {
    this.unknownCount += 1;
    this.unknownVariants.set(variant, (this.unknownVariants.get(variant) ?? 0) + 1);
    const n = this.unknownCount;
    // 只计数；按 1、2、4、8… 条记一次日志，免得刷屏。
    if ((n & (n - 1)) === 0) {
      this.logger.warn(`有 ${n} 条 session/update 没认出来`, { agentId: this.agentId, variants: Object.fromEntries(this.unknownVariants) });
    }
  }

  private onUpdateFrame(params: unknown): void {
    if (!isRecord(params) || !isRecord(params.update)) return this.countUnknown("(格式不对)");
    if (typeof params.sessionId === "string" && this.sessionId !== null && params.sessionId !== this.sessionId) {
      this.logger.debug?.("忽略别的会话的更新", { agentId: this.agentId, sessionId: params.sessionId });
      return;
    }
    if (this.droppingReplay) {
      this.droppedReplays += 1;
      return;
    }
    this.onUpdate(params.update);
  }

  private onUpdate(u: Record<string, unknown>): void {
    const variant = typeof u.sessionUpdate === "string" ? u.sessionUpdate : "(没有 sessionUpdate)";
    switch (variant) {
      case "agent_message_chunk":
        return this.onText("assistant_message", u);
      case "agent_thought_chunk":
        return this.onText("reasoning", u);
      case "user_message_chunk":
        // 用户消息由平台在 startTurn 时记；回显的不重复记。
        return;
      case "tool_call":
        return this.onToolCall(u, true);
      case "tool_call_update":
        return this.onToolCall(u, false);
      case "usage_update":
        return this.onUsage(u);
      case "notice":
        return this.onNotice(u);
      case "compaction_update":
        return this.onCompaction(u);
      case "compaction_summary_chunk":
        return this.onCompactionChunk(u);
      case "config_option_update":
        return this.onConfigOptions(u);
      case "plan":
      case "available_commands_update":
      case "current_mode_update":
      case "session_info_update":
        return;
      default:
        return this.countUnknown(variant);
    }
  }

  private onText(type: OpenText["type"], u: Record<string, unknown>): void {
    const messageId = typeof u.messageId === "string" && u.messageId !== "" ? u.messageId : null;
    const chunk = blockText(u.content);
    const tag = type === "assistant_message" ? "m" : "r";
    const base = messageId !== null ? `${this.s8}:${tag}:${messageId}` : null;
    const cur = this.openText;
    // 有 messageId 的按它聚合；没有的，连续的同类分片聚成一条（m4-spec 4.5）。
    const same = cur !== null && cur.type === type && cur.base === base;
    if (!same) {
      this.closeText();
      let nativeId: string;
      if (base !== null) {
        const n = this.closedText.get(base);
        nativeId = n === undefined ? base : `${base}:${n + 1}`;
        if (n !== undefined) this.closedText.set(base, n + 1);
      } else {
        nativeId = `${this.s8}:g${this.generation}-${tag}${++this.syntheticCount}`;
      }
      this.openText = { type, base, nativeId, text: "" };
      this.emitItem({ nativeId, type, status: "in_progress", text: null });
    }
    const t = this.openText!;
    if (chunk === "") return;
    t.text += chunk;
    this.output({ itemId: this.itemId(t.nativeId), kind: type === "assistant_message" ? "assistant_text" : "reasoning", chunk });
  }

  /** 正在聚合的文字条目完成：别的条目开始或这一轮结束时。 */
  private closeText(): void {
    const t = this.openText;
    if (!t) return;
    this.openText = null;
    if (t.base !== null && !this.closedText.has(t.base)) this.closedText.set(t.base, 1);
    this.emitItem({ nativeId: t.nativeId, type: t.type, status: "completed", text: t.text });
  }

  private toolNativeId(toolCallId: string): string {
    return `${this.s8}:t:${toolCallId}`;
  }

  private onToolCall(u: Record<string, unknown>, isNew: boolean): void {
    const id = typeof u.toolCallId === "string" ? u.toolCallId : null;
    if (id === null) return this.countUnknown(`${String(u.sessionUpdate)}(没有 toolCallId)`);
    if (isNew) this.closeText();
    const prev = this.tools.get(id);
    const t = mergeTool(isNew || !prev ? emptyTool(id) : prev, u);
    if (!isNew && prev === undefined) this.closeText();
    this.tools.set(id, t);
    if (isToolDone(t.status)) this.openTools.delete(id);
    else this.openTools.add(id);
    this.emitTool(t);
  }

  private emitTool(t: ToolState, forceStatus?: "completed" | "failed"): void {
    const shape = toolShape(t, this.toolMap);
    const status = forceStatus ?? toolStatus(t.status);
    const done = status !== "in_progress";
    this.emitItem({
      nativeId: this.toolNativeId(t.toolCallId),
      type: shape.type,
      status,
      text: shape.type === "tool_call" ? toolText(t) : null,
      command: shape.command,
      files: shape.files,
      output: done ? toolOutput(t) : null,
      tool: shape.tool,
    });
  }

  private onUsage(u: Record<string, unknown>): void {
    const cost = isRecord(u.cost) && typeof u.cost.amount === "number" && String(u.cost.currency).toUpperCase() === "USD" ? u.cost.amount : null;
    this.emit({ type: "usage.updated", contextTokens: intOrNull(u.used), isEstimate: true, totalTokens: null, window: intOrNull(u.size), costUsd: cost });
  }

  private onNotice(u: Record<string, unknown>): void {
    this.closeText();
    const title = typeof u.title === "string" ? u.title : "";
    const desc = typeof u.description === "string" ? u.description : "";
    this.syntheticItem(this.activeTurn, "notice", [title, desc].filter((x) => x !== "").join("\n") || "智能体发来一条说明");
  }

  private onCompaction(u: Record<string, unknown>): void {
    const cid = typeof u.compactionId === "string" ? u.compactionId : "";
    this.closeText();
    const st = String(u.status ?? "");
    const status: DriverItem["status"] = st === "completed" ? "completed" : st === "failed" || st === "cancelled" ? "failed" : "in_progress";
    const summary = Array.isArray(u.summary) ? u.summary.map(blockText).join("") : "";
    const text = summary || this.compactions.get(cid) || (typeof u.error === "string" ? u.error : "") || null;
    if (status !== "in_progress") this.compactions.delete(cid);
    this.emitItem({ nativeId: `${this.s8}:c:${cid}`, type: "compaction", status, text });
  }

  private onCompactionChunk(u: Record<string, unknown>): void {
    const cid = typeof u.compactionId === "string" ? u.compactionId : "";
    const prev = this.compactions.get(cid);
    this.compactions.set(cid, (prev ?? "") + blockText(u.content));
    if (prev === undefined) {
      this.closeText();
      this.emitItem({ nativeId: `${this.s8}:c:${cid}`, type: "compaction", status: "in_progress", text: null });
    }
  }

  private onConfigOptions(u: Record<string, unknown>): void {
    if (!Array.isArray(u.configOptions)) return;
    this.configOptions = u.configOptions as acp.SessionConfigOption[];
    const name = currentName(findCategory(this.configOptions, "model"));
    if (name === null || name === this.modelName || this.sessionId === null) return;
    this.modelName = name;
    this.emit({
      type: "session.updated",
      status: "ready",
      nativeThreadId: this.sessionId,
      model: name,
      sandbox: this.preset ? { preset: this.preset } : null,
      sandboxMatches: null,
      message: null,
    });
  }

  // ---------- 权限请求（m4-spec 4.6） ----------

  private onPermission(key: string, params: unknown): void {
    if (!isRecord(params) || !Array.isArray(params.options)) {
      this.logger.warn("格式不对的权限请求，按取消回答", { agentId: this.agentId, params });
      this.wire.answer(key, { outcome: { outcome: "cancelled" } });
      return;
    }
    if (typeof params.sessionId === "string" && this.sessionId !== null && params.sessionId !== this.sessionId) {
      this.wire.answer(key, { outcome: { outcome: "cancelled" } });
      return;
    }
    const options = (params.options as unknown[]).filter(isRecord).filter((o) => typeof o.optionId === "string");
    const tc = isRecord(params.toolCall) ? params.toolCall : {};
    const toolCallId = typeof tc.toolCallId === "string" ? tc.toolCallId : null;
    let tool: ToolState | null = null;
    if (toolCallId !== null) {
      // dsh 的请求只带 toolCallId（acp 验证 4.4）：从已经收到的同编号工具调用补全标题和命令。
      const prev = this.tools.get(toolCallId);
      tool = mergeTool(prev ?? emptyTool(toolCallId), tc);
      this.tools.set(toolCallId, tool);
      if (!prev && tool.title !== null) {
        this.closeText();
        this.openTools.add(toolCallId);
        this.emitTool(tool);
      }
    }
    const known = tool !== null && (tool.title !== null || tool.rawInput !== undefined);
    const shape = tool ? toolShape(tool, this.toolMap) : null;
    let what: string | null = null;
    if (known && shape && tool) {
      if (shape.type === "command") what = `运行命令：${clip(shape.command ?? "", 300)}`;
      else if (shape.type === "file_change") what = `修改文件：${(shape.files ?? []).map((f) => f.path).join("、")}`;
      else if (shape.tool?.server) what = `调用工具 ${shape.tool.server}/${shape.tool.name}`;
      else what = tool.title ?? shape.tool?.name ?? null;
    }
    const title = what ? `智能体请求权限：${clip(what, 200)}` : "智能体请求更高的权限";
    const body = [
      what ? `智能体请求权限：${what}` : "智能体请求更高的权限，没有说明要做什么。",
      tool && tool.rawInput !== undefined ? `参数：\n${clip(JSON.stringify(tool.rawInput, null, 2), 4000)}` : null,
      `选项：${options.map((o) => (typeof o.name === "string" ? o.name : String(o.optionId))).join("、")}`,
      `原始请求：\n${clip(JSON.stringify(params.toolCall ?? null, null, 2), 4000)}`,
    ]
      .filter((x) => x !== null)
      .join("\n\n");
    const request: DriverRequest = {
      id: ids.driverRequest("acp", this.agentId, this.generation, nativeOfKey(key)),
      kind: "agent_approval",
      status: "pending",
      nativeMethod: acp.methods.client.session.requestPermission,
      nativeParams: params,
      title,
      body,
      hasFullText: true,
      isBlocking: true,
      options: options.map((o) => ({ id: String(o.optionId), label: typeof o.name === "string" ? o.name : String(o.optionId) })),
      itemNativeId: toolCallId !== null ? this.toolNativeId(toolCallId) : null,
      grantsNetwork: false,
    };
    this.live.set(request.id, { key, request, turnId: this.activeTurn, optionIds: request.options.map((o) => o.id) });
    // 审批一律进你的收件箱；适配器不替你批准（m4-spec 4.6）。
    this.emit({ type: "request.updated", turnId: this.activeTurn, request });
  }

  /** 挂着的请求按取消回答，转为过期（D-142、D-155）。 */
  private expireWhere(pred: (lr: LiveRequest) => boolean): void {
    for (const [id, lr] of Array.from(this.live)) {
      if (!pred(lr)) continue;
      this.live.delete(id);
      this.wire.answer(lr.key, { outcome: { outcome: "cancelled" } });
      this.emit({ type: "request.updated", turnId: lr.turnId, request: { ...lr.request, status: "expired" } });
    }
  }

  // ---------- 轮次结束（m4-spec 4.5） ----------

  private onPromptResponse(key: string, result: unknown, error: RpcErrorBody | null): void {
    const turnId = this.promptTurns.get(key) ?? null;
    this.promptTurns.delete(key);
    if (turnId === null || turnId !== this.activeTurn) {
      this.logger.debug?.("不对应进行中轮次的 prompt 结果", { agentId: this.agentId, turnId });
      return;
    }
    if (error) {
      if (error.code === -32800) return this.finishTurn(turnId, { status: "interrupted", failure: null, notice: null });
      const text = rpcErrorText(error);
      const kind = classifyError(text);
      if (kind === "usage_limit") this.emit({ type: "limit.reached", resetsAt: null, message: text });
      return this.finishTurn(turnId, { status: "failed", failure: { kind, message: text }, notice: null });
    }
    const stopReason = isRecord(result) ? result.stopReason : undefined;
    this.finishTurn(turnId, stopReasonOutcome(stopReason));
  }

  private finishTurn(turnId: string, o: ReturnType<typeof stopReasonOutcome>): void {
    this.closeText();
    // 没报完成的工具调用：这一轮已经结束，按结果收尾，免得一直显示进行中。
    for (const id of Array.from(this.openTools)) {
      const t = this.tools.get(id);
      this.openTools.delete(id);
      if (t) this.emitTool(t, o.status === "completed" ? "completed" : "failed");
    }
    this.expireWhere((lr) => lr.turnId === turnId);
    if (o.notice) this.syntheticItem(turnId, "notice", o.notice);
    this.activeTurn = null;
    this.emit({ type: "turn.terminal", turnId, nativeTurnId: null, status: o.status, failure: o.failure });
  }

  // ---------- 进程 ----------

  private onStderr(chunk: string): void {
    const parts = (this.stderrPartial + chunk).split("\n");
    this.stderrPartial = parts.pop() ?? "";
    for (const line of parts) {
      if (line.trim() === "") continue;
      this.stderrTail.push(line);
      if (this.stderrTail.length > this.stderrMax) this.stderrTail.shift();
      this.logger.debug?.("ACP 智能体 stderr", { agentId: this.agentId, line });
    }
  }

  private onProcessExit(info: ExitInfo): void {
    if (this.exitInfo) return;
    // 先把已经收到的输出处理完，再关连接：挂着的请求按取消回答，转为过期（m4-spec 4.6）。
    this.wire.end();
    this.expireWhere(() => true);
    this.connection.close();
    this.emit({
      type: "session.updated",
      status: "exited",
      nativeThreadId: this.sessionId,
      model: this.modelName,
      sandbox: null,
      sandboxMatches: null,
      message: `ACP 智能体进程已退出（code=${String(info.code)}，signal=${String(info.signal)}）`,
    });
    this.exitInfo = info;
    for (const l of this.exitListeners.splice(0)) {
      try {
        l(info);
      } catch (err) {
        this.logger.warn(`退出监听器出错：${errorMessage(err)}`, { agentId: this.agentId });
      }
    }
  }
}
