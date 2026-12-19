// SPDX-License-Identifier: GPL-3.0-or-later
import * as acp from "@agentclientprotocol/sdk";
import type {
  AgentEvent,
  AgentSession,
  DriverItem,
  DriverRequest,
  McpServerSpec,
  OpenSessionInput,
  OutputDelta,
  RequestResponse,
  SpendSource,
  SteerResult,
} from "@opendots/contracts";
import { ids } from "@opendots/contracts";
import {
  AcpProtocolVersionError,
  AcpWire,
  ACP_SUPPORTED_PROTOCOL_VERSION,
  CLIENT_CAPABILITIES,
  CLIENT_INFO,
  InvalidResponseError,
  RequestNotLiveError,
  blockText,
  classifyError,
  clip,
  currentName,
  describeError,
  emptyTool,
  errorMessage,
  findCategory,
  isToolDone,
  matchEffort,
  matchModel,
  mergeTool,
  rpcErrorText,
  stopReasonOutcome,
  toolOutput,
  toolStatus,
  toolText,
  type AcpIo,
  type AdapterLogger,
  type ReportCheck,
  type RpcErrorBody,
  type ToolState,
  type WireFrame,
} from "@opendots/adapter-acp";
import { AntigravityOpenError, detectAgentExecutorError } from "./errors.ts";
import { evaluateAntigravityPermission, type PermissionPolicyContext } from "./policy.ts";
import { antigravityToolShape, extractPromptUsageEvent } from "./translate.ts";

type EventListener = (event: AgentEvent, seq: number) => void;
type ExitInfo = { code: number | null; signal: string | null };

interface LiveRequest {
  key: string;
  request: DriverRequest;
  turnId: string | null;
  optionIds: string[];
}

interface OpenText {
  type: "assistant_message" | "reasoning";
  base: string | null;
  nativeId: string;
  text: string;
}

export interface AntigravitySessionOptions {
  agentId: string;
  generation: number;
  child: AcpIo;
  logger: AdapterLogger;
  sandboxActive: boolean;
  auth: "oauth" | "api_key";
  stderrTailLines?: number;
  closeTimeoutMs?: number;
  terminateAfterCancel?: () => Promise<void>;
  timers?: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };
}

export interface AntigravityOpenParams {
  input: OpenSessionInput;
  checkReport: (spec: McpServerSpec) => Promise<ReportCheck>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function nativeOfKey(key: string): string {
  try {
    const v: unknown = JSON.parse(key);
    return typeof v === "string" || typeof v === "number" ? String(v) : key;
  } catch {
    return key;
  }
}

/**
 * Antigravity-specialized ACP session implementing deterministic `toolPermission: "strict"`
 * interception, executor error chunk detection, MCP underscore parsing, and exact PromptResponse usage.
 */
export class AntigravitySession implements AgentSession {
  readonly agentId: string;
  readonly generation: number;
  readonly child: AcpIo;
  readonly wire: AcpWire;
  readonly connection: acp.ClientConnection;
  private readonly logger: AdapterLogger;
  private readonly sandboxActive: boolean;
  private readonly auth: "oauth" | "api_key";
  private readonly timers: NonNullable<AntigravitySessionOptions["timers"]>;
  private readonly closeTimeoutMs: number;
  private readonly terminateAfterCancel?: () => Promise<void>;
  private cancelTimer: ReturnType<typeof setTimeout> | undefined;
  private cancelling = false;
  private closing = false;
  private closePromise: Promise<void> | null = null;

  private sessionId: string | null = null;
  private s8 = "";
  private init: acp.InitializeResponse | null = null;
  private configOptions: acp.SessionConfigOption[] = [];
  private availableModels: { modelId: string; name?: string }[] = [];
  private modelName: string | null = null;
  private contextWindow: number | null = null;
  private policyCtx: PermissionPolicyContext | null = null;
  private configuredServers: string[] = [];

  private seq = 0;
  private readonly eventListeners: EventListener[] = [];
  private backlog: [AgentEvent, number][] = [];
  private readonly outputListeners: ((d: OutputDelta) => void)[] = [];
  private readonly exitListeners: ((info: ExitInfo) => void)[] = [];
  private exitInfo: ExitInfo | null = null;

  private activeTurn: string | null = null;
  private readonly promptTurns = new Map<string, string>();
  private sendingTurn: string | null = null;
  private instructionsSuffix: string | null = null;
  private droppingReplay = false;
  private turnAssistantText = "";

  private openText: OpenText | null = null;
  private readonly closedText = new Map<string, number>();
  private readonly tools = new Map<string, ToolState>();
  private readonly openTools = new Set<string>();
  private readonly live = new Map<string, LiveRequest>();
  private syntheticCount = 0;

  private readonly stderrTail: string[] = [];
  private readonly stderrMax: number;
  private stderrPartial = "";

  constructor(opts: AntigravitySessionOptions) {
    this.agentId = opts.agentId;
    this.generation = opts.generation;
    this.child = opts.child;
    this.logger = opts.logger;
    this.sandboxActive = opts.sandboxActive;
    this.auth = opts.auth;
    this.timers = opts.timers ?? { setTimeout, clearTimeout };
    this.closeTimeoutMs = opts.closeTimeoutMs ?? 5_000;
    this.terminateAfterCancel = opts.terminateAfterCancel;
    this.stderrMax = opts.stderrTailLines ?? 40;

    this.wire = new AcpWire(opts.child, {
      onFrame: (f) => this.onFrame(f),
      onOutgoingRequest: (method, key) => {
        if (method === acp.methods.agent.session.prompt && this.sendingTurn !== null) {
          this.promptTurns.set(key, this.sendingTurn);
          this.sendingTurn = null;
        }
      },
      onProtocolError: (message, detail) => this.logger.warn(`Antigravity ACP：${message}`, { agentId: this.agentId, detail }),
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
    if (this.sessionId === null) throw new Error("Antigravity 会话尚未打开");
    return this.sessionId;
  }

  get initializeResponse(): acp.InitializeResponse | null {
    return this.init;
  }

  stderrText(): string {
    return [...this.stderrTail, this.stderrPartial].filter((l) => l !== "").join("\n");
  }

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

  async open(p: AntigravityOpenParams): Promise<void> {
    const { input } = p;
    const init = this.init ?? (await this.initialize());
    const ac = init.agentCapabilities ?? {};
    const sc = ac.sessionCapabilities ?? {};
    const agMeta = isRecord((ac as Record<string, unknown>)._meta)
      ? ((ac as Record<string, unknown>)._meta as Record<string, unknown>).antigravity
      : undefined;
    const supportsHttp = ac.mcpCapabilities?.http === true;

    const mcpServers: acp.McpServer[] = [];
    if (!supportsHttp && input.mcpServers.length > 0) {
      throw new AntigravityOpenError("Antigravity 未声明 HTTP MCP 支持，无法连接 OpenDots 汇报工具");
    }
    this.configuredServers = input.mcpServers.map((s) => s.name);
    const reportServerName = input.mcpServers[0]?.name ?? null;
    if (supportsHttp) {
      for (const s of input.mcpServers) {
        const check = await p.checkReport(s);
        if (!check.ok) throw new AntigravityOpenError(check.message);
        mcpServers.push({
          type: "http",
          name: s.name,
          url: s.url,
          headers: [{ name: "Authorization", value: `Bearer ${s.bearerToken}` }],
        });
      }
    }

    this.policyCtx = {
      preset: input.preset,
      network: input.network,
      cwd: input.cwd,
      writeRoots: input.writeRoots ?? [input.cwd],
      denyRead: input.denyRead,
      sandboxActive: this.sandboxActive,
      reportServerName,
      configuredServers: this.configuredServers,
      executionKind: input.executionKind,
    };

    const supportsAppendPrompt =
      Boolean(sc.systemPrompt) || (isRecord(agMeta) && isRecord(agMeta.systemPrompt) && agMeta.systemPrompt.append === true);
    const instructions = input.developerInstructions.trim();
    const systemPrompt: acp.SystemPrompt | null =
      supportsAppendPrompt && instructions !== "" ? { mode: "append", content: [{ type: "text", text: instructions }] } : null;
    this.instructionsSuffix = !supportsAppendPrompt && !input.resume && instructions !== "" ? instructions : null;
    const extra: Record<string, unknown> = systemPrompt ? { systemPrompt } : {};
    if (sc.additionalDirectories && input.writeRoots && input.writeRoots.length > 0) {
      extra.additionalDirectories = input.writeRoots.filter((r) => r !== input.cwd);
    }

    let resp: Record<string, unknown> | null = null;
    if (input.resume) {
      this.setSessionId(input.resume.nativeThreadId);
      const params = { sessionId: input.resume.nativeThreadId, cwd: input.cwd, mcpServers, ...extra };
      if (sc.resume) {
        resp = (await this.connection.agent.request(acp.methods.agent.session.resume, params)) as unknown as Record<string, unknown>;
      } else if (ac.loadSession === true) {
        this.droppingReplay = true;
        try {
          resp = (await this.connection.agent.request(acp.methods.agent.session.load, params)) as unknown as Record<string, unknown>;
        } finally {
          this.droppingReplay = false;
        }
      } else {
        throw new AntigravityOpenError("Antigravity 不支持会话恢复（resume/load）");
      }
    } else {
      const r = (await this.connection.agent.request(acp.methods.agent.session.new, {
        cwd: input.cwd,
        mcpServers,
        ...extra,
      })) as unknown as Record<string, unknown>;
      if (typeof r.sessionId !== "string" || r.sessionId === "") {
        throw new AntigravityOpenError("Antigravity session/new 未返回有效的 sessionId");
      }
      this.setSessionId(r.sessionId);
      resp = r;
    }

    const sessionId = this.nativeThreadId;
    this.configOptions = (resp && Array.isArray(resp.configOptions) ? (resp.configOptions as acp.SessionConfigOption[]) : []);
    const modes = resp && isRecord(resp.modes) ? (resp.modes as acp.SessionModeState) : null;
    const modelsState = resp && isRecord(resp.models) ? resp.models : null;
    if (modelsState && Array.isArray(modelsState.availableModels)) {
      this.availableModels = modelsState.availableModels
        .filter(isRecord)
        .filter((m) => typeof m.modelId === "string")
        .map((m) => ({ modelId: String(m.modelId), name: typeof m.name === "string" ? m.name : undefined }));
    }

    const targetMode =
      input.preset === "full_access"
        ? modes?.availableModes.find((m) => m.id === "auto")?.id ??
          modes?.availableModes.find((m) => m.id === "accept-edits")?.id ??
          "default"
        : "default";

    if (input.preset !== "full_access" && modes?.currentModeId !== "default") {
      if (modes && !modes.availableModes?.some((m) => m.id === "default")) {
        throw new AntigravityOpenError("Antigravity 未提供受限会话所需的 default 权限模式");
      }
      await this.connection.agent.request(acp.methods.agent.session.setMode, { sessionId, modeId: "default" });
    } else if (modes && modes.currentModeId !== targetMode && modes.availableModes.some((m) => m.id === targetMode)) {
      await this.connection.agent.request(acp.methods.agent.session.setMode, { sessionId, modeId: targetMode });
    }

    const notes: string[] = [];
    if (input.model) {
      const opt = findCategory(this.configOptions, "model");
      if (opt) {
        const matched = matchModel(opt, input.model);
        if (!matched) {
          notes.push(`Antigravity 没有模型「${input.model}」，继续使用「${currentName(opt) ?? "默认"}」`);
        } else if (opt.type === "select" && opt.currentValue !== matched.value) {
          const r = await this.connection.agent.request(acp.methods.agent.session.setConfigOption, {
            sessionId,
            configId: opt.id,
            value: matched.value,
          });
          if (r && Array.isArray(r.configOptions)) this.configOptions = r.configOptions;
        }
      } else if (this.availableModels.length > 0) {
        const w = input.model.toLowerCase();
        const found =
          this.availableModels.find((m) => m.modelId === input.model || m.name === input.model) ??
          this.availableModels.find((m) => m.modelId.toLowerCase() === w || m.name?.toLowerCase() === w);
        if (found) {
          await this.connection.agent.request("session/set_model" as never, { sessionId, modelId: found.modelId } as never);
          this.modelName = found.name ?? found.modelId;
        } else {
          notes.push(`Antigravity 没有模型「${input.model}」，使用会话默认模型`);
        }
      }
    }

    if (input.reasoningEffort) {
      const effOpt = findCategory(this.configOptions, "thought_level");
      if (effOpt) {
        const m = matchEffort(effOpt, input.reasoningEffort);
        if (!m) {
          notes.push(`Antigravity 没有思考强度「${input.reasoningEffort}」`);
        } else if (effOpt.type === "select" && effOpt.currentValue !== m.value) {
          const r = await this.connection.agent.request(acp.methods.agent.session.setConfigOption, {
            sessionId,
            configId: effOpt.id,
            value: m.value,
          });
          if (r && Array.isArray(r.configOptions)) this.configOptions = r.configOptions;
        }
      }
    }

    this.modelName =
      currentName(findCategory(this.configOptions, "model")) ??
      this.modelName ??
      (modelsState && typeof modelsState.currentModelId === "string" ? modelsState.currentModelId : null) ??
      input.model;

    const costSource: SpendSource = this.auth === "oauth" ? "unmetered" : "token_estimate";
    if (input.preset !== "full_access") notes.push("Antigravity 受限档使用工具权限规则，禁止执行终端命令");

    for (const n of notes) this.syntheticItem(null, "notice", n);
    this.emit({
      type: "session.updated",
      status: "ready",
      nativeThreadId: sessionId,
      model: this.modelName,
      sandbox: { preset: input.preset, osSandbox: this.sandboxActive },
      sandboxMatches: null,
      message: notes.length ? notes.join("；") : null,
      ...(costSource ? { costSource } : {}),
    });
  }

  private setSessionId(id: string): void {
    this.sessionId = id;
    this.s8 = id.slice(0, 8);
  }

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

  async startTurn(input: { turnId: string; text: string }): Promise<void> {
    const sessionId = this.nativeThreadId;
    if (this.wire.isEnded || this.exitInfo) throw new Error("Antigravity 进程已退出");
    if (this.closing) throw new Error("Antigravity 会话正在关闭");
    if (this.activeTurn !== null) throw new Error("已有进行中的轮次，Antigravity 同会话同时只能运行一个 prompt");
    const turnId = input.turnId;
    this.activeTurn = turnId;
    this.turnAssistantText = "";
    this.emit({ type: "turn.updated", turnId, status: "running", nativeTurnId: null });
    this.syntheticItem(turnId, "user_message", input.text);
    let text = input.text;
    if (this.instructionsSuffix !== null) {
      text = `${text}\n\n${this.instructionsSuffix}`;
      this.instructionsSuffix = null;
    }
    this.sendingTurn = turnId;
    this.connection.agent.request(acp.methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text }] }).catch((e: unknown) => {
      if (this.sendingTurn === turnId) this.sendingTurn = null;
      if (this.wire.isEnded || this.activeTurn !== turnId) return;
      if (e instanceof acp.RequestError) return;
      this.finishTurn(turnId, { status: "failed", failure: { kind: "other", message: `发送 prompt 失败：${errorMessage(e)}` }, notice: null });
    });
  }

  async steer(_input: { turnId: string; text: string }): Promise<SteerResult> {
    return "not_steerable";
  }

  async interrupt(input: { turnId: string }): Promise<void> {
    if (this.activeTurn !== input.turnId || this.cancelling || this.closing || this.sessionId === null || this.wire.isEnded) return;
    this.cancelling = true;
    this.expireWhere(() => true);
    if (this.terminateAfterCancel) {
      this.cancelTimer = this.timers.setTimeout(() => {
        if (!this.cancelling || this.activeTurn !== input.turnId) return;
        // A late prompt result can arrive while the process tree is being terminated.
        this.closing = true;
        void this.terminateAfterCancel?.().catch((e: unknown) => {
          this.logger.warn(`Antigravity 取消超时，结束进程失败：${errorMessage(e)}`, { agentId: this.agentId });
        });
      }, this.closeTimeoutMs);
    }
    try {
      await this.connection.agent.notify(acp.methods.agent.session.cancel, { sessionId: this.sessionId });
    } catch (e) {
      if (!this.wire.isEnded) throw e;
    }
  }

  async respond(input: { requestId: string; response: RequestResponse }): Promise<void> {
    const lr = this.live.get(input.requestId);
    if (!lr || this.closing || this.cancelling) throw new RequestNotLiveError(input.requestId);
    if (input.response.kind !== "decision") throw new InvalidResponseError("Antigravity 权限请求只能选择所提供的选项之一");
    const optionId = input.response.optionId;
    if (!lr.optionIds.includes(optionId)) throw new InvalidResponseError(`无效选项「${optionId}」`);
    this.live.delete(input.requestId);
    if (!this.wire.answer(lr.key, { outcome: { outcome: "selected", optionId } })) throw new RequestNotLiveError(input.requestId);
    this.emit({ type: "request.updated", turnId: lr.turnId, request: { ...lr.request, status: "resolved" } });
  }

  close(): Promise<void> {
    this.closing = true;
    return this.closePromise ??= Promise.resolve().then(() => this.closeSession());
  }

  private async closeSession(): Promise<void> {
    this.expireWhere(() => true);
    if (this.wire.isEnded) return;
    const sc = this.init?.agentCapabilities?.sessionCapabilities;
    if (this.sessionId && sc?.close) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const closing = this.connection.agent.request(acp.methods.agent.session.close, { sessionId: this.sessionId });
        closing.catch(() => {});
        const timeout = new Promise<void>((resolve) => {
          timer = this.timers.setTimeout(resolve, this.closeTimeoutMs);
        });
        await Promise.race([closing, timeout]);
      } catch {
        // 退订超时或进程已退出
      } finally {
        if (timer) this.timers.clearTimeout(timer);
      }
    }
    try {
      this.child.closeStdin();
    } catch {
      // 已经关闭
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

  private callListener(l: EventListener, event: AgentEvent, seq: number): void {
    try {
      l(event, seq);
    } catch (e) {
      this.logger.warn(`事件监听器出错：${errorMessage(e)}`, { agentId: this.agentId, type: event.type });
    }
  }

  private output(delta: OutputDelta): void {
    for (const l of this.outputListeners) {
      try {
        l(delta);
      } catch {
        // 忽略输出回调异常
      }
    }
  }

  private itemId(nativeId: string): string {
    return ids.driverItem("antigravity", this.agentId, nativeId);
  }

  private emitItem(fields: Omit<DriverItem, "id" | "command" | "cwd" | "exitCode" | "output" | "files" | "requestId"> & Partial<DriverItem>): void {
    const item: DriverItem = {
      id: this.itemId(fields.nativeId),
      command: null,
      cwd: null,
      exitCode: null,
      output: null,
      files: null,
      requestId: null,
      ...fields,
    };
    this.emit({ type: "item.updated", turnId: this.activeTurn, item });
  }

  private syntheticItem(turnId: string | null, type: DriverItem["type"], text: string, status: DriverItem["status"] = "completed"): void {
    const nativeId = `${this.s8 || "pre"}:g${this.generation}-s${++this.syntheticCount}`;
    const item: DriverItem = {
      id: this.itemId(nativeId),
      nativeId,
      type,
      status,
      text,
      command: null,
      cwd: null,
      exitCode: null,
      output: null,
      files: null,
      requestId: null,
    };
    this.emit({ type: "item.updated", turnId, item });
  }

  private onFrame(frame: WireFrame): void {
    if (frame.kind === "update") return this.onUpdateFrame(frame.params);
    if (frame.kind === "permission") return this.onPermissionFrame(frame.key, frame.params);
    if (frame.kind === "response" && frame.method === acp.methods.agent.session.prompt) {
      this.onPromptResponse(frame.key, frame.result, frame.error);
    }
  }

  private onUpdateFrame(params: unknown): void {
    if (!isRecord(params) || !isRecord(params.update)) return;
    if (typeof params.sessionId === "string" && this.sessionId !== null && params.sessionId !== this.sessionId) return;
    if (this.droppingReplay) return;
    this.onUpdate(params.update);
  }

  private onUpdate(u: Record<string, unknown>): void {
    const variant = typeof u.sessionUpdate === "string" ? u.sessionUpdate : "";
    switch (variant) {
      case "agent_message_chunk":
        return this.onText("assistant_message", u);
      case "agent_thought_chunk":
        return this.onText("reasoning", u);
      case "tool_call":
        return this.onToolCall(u, true);
      case "tool_call_update":
        return this.onToolCall(u, false);
      case "usage_update":
        return this.onUsageUpdate(u);
      case "notice":
        if (typeof u.message === "string" && u.message !== "") this.syntheticItem(this.activeTurn, "notice", u.message);
        return;
      default:
        return;
    }
  }

  private onText(type: OpenText["type"], u: Record<string, unknown>): void {
    const messageId = typeof u.messageId === "string" && u.messageId !== "" ? u.messageId : null;
    const chunk = blockText(u.content);
    if (type === "assistant_message" && chunk !== "") this.turnAssistantText += chunk;

    const tag = type === "assistant_message" ? "m" : "r";
    const base = messageId !== null ? `${this.s8}:${tag}:${messageId}` : null;
    const cur = this.openText;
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

  private emitTool(t: ToolState, forcedStatus?: DriverItem["status"]): void {
    const shape = antigravityToolShape(t, this.configuredServers);
    const status = forcedStatus ?? toolStatus(t.status);
    const done = status === "completed" || status === "failed" || status === "declined";
    this.emitItem({
      nativeId: this.toolNativeId(t.toolCallId),
      type: shape.type,
      status,
      text: shape.type === "tool_call" ? toolText(t) : null,
      command: shape.command,
      files: shape.files,
      tool: shape.tool,
      output: done ? toolOutput(t) : null,
    });
  }

  private onToolCall(u: Record<string, unknown>, isNew: boolean): void {
    const toolCallId = typeof u.toolCallId === "string" && u.toolCallId !== "" ? u.toolCallId : null;
    if (!toolCallId) return;
    const prev = this.tools.get(toolCallId);
    const next = mergeTool(prev ?? emptyTool(toolCallId), u);
    this.tools.set(toolCallId, next);
    if (!prev || isNew) this.closeText();
    const status = toolStatus(next.status);
    if (isToolDone(next.status)) this.openTools.delete(toolCallId);
    else this.openTools.add(toolCallId);
    this.emitTool(next, status);
  }

  private onUsageUpdate(u: Record<string, unknown>): void {
    const size = typeof u.size === "number" && Number.isFinite(u.size) ? Math.round(u.size) : null;
    const used = typeof u.used === "number" && Number.isFinite(u.used) ? Math.round(u.used) : null;
    if (size !== null) this.contextWindow = size;
    if (used === null && size === null) return;
    this.emit({
      type: "usage.updated",
      contextTokens: used,
      isEstimate: true,
      totalTokens: used,
      window: this.contextWindow,
      costUsd: null,
    });
  }

  private onPermissionFrame(key: string, params: unknown): void {
    if (this.activeTurn === null || this.cancelling || this.closing || !isRecord(params) || params.sessionId !== this.sessionId ||
      !Array.isArray(params.options) || params.options.length === 0) {
      this.wire.answer(key, { outcome: { outcome: "cancelled" } });
      return;
    }
    const rawOptions = params.options.filter(isRecord).filter((o) => typeof o.optionId === "string" && o.optionId !== "");
    if (new Set(rawOptions.map((o) => o.optionId)).size !== rawOptions.length) {
      this.wire.answer(key, { outcome: { outcome: "cancelled" } });
      return;
    }
    const options = rawOptions.map((o) => ({
      optionId: String(o.optionId),
      name: typeof o.name === "string" ? o.name : undefined,
      kind: typeof o.kind === "string" ? o.kind : undefined,
    }));

    const tc = isRecord(params.toolCall) ? params.toolCall : null;
    const toolCallId = tc && typeof tc.toolCallId === "string" && tc.toolCallId !== "" ? tc.toolCallId : null;
    let tool = toolCallId ? (this.tools.get(toolCallId) ?? emptyTool(toolCallId)) : emptyTool(`perm_${nativeOfKey(key)}`);
    if (tc) tool = mergeTool(tool, tc);
    if (toolCallId) {
      const hadPrev = this.tools.has(toolCallId);
      this.tools.set(toolCallId, tool);
      if (!hadPrev && (tool.title !== null || tool.name !== null)) {
        this.closeText();
        this.openTools.add(toolCallId);
      }
      this.emitTool(tool);
    }

    const ctx = this.policyCtx;
    if (!ctx) {
      this.wire.answer(key, { outcome: { outcome: "cancelled" } });
      return;
    }

    const decision = evaluateAntigravityPermission(ctx, tool, options);
    if (decision.action === "allow") {
      this.wire.answer(key, { outcome: { outcome: "selected", optionId: decision.optionId } });
      return;
    }
    if (decision.action === "deny") {
      this.wire.answer(key, decision.optionId === null
        ? { outcome: { outcome: "cancelled" } }
        : { outcome: { outcome: "selected", optionId: decision.optionId } });
      if (toolCallId) this.emitTool(tool, "declined");
      this.syntheticItem(this.activeTurn, "notice", `已拦截工具「${tool.title ?? tool.name ?? tool.toolCallId}」：${decision.reason}`);
      return;
    }

    const shape = antigravityToolShape(tool, this.configuredServers);
    let what: string | null = null;
    if (shape.type === "command" && shape.command) what = `运行命令：${clip(shape.command, 300)}`;
    else if (shape.type === "file_change" && shape.files?.length) what = `修改文件：${shape.files.map((f) => f.path).join("、")}`;
    else if (shape.tool?.server) what = `调用工具 ${shape.tool.server}/${shape.tool.name}`;
    else what = tool.title ?? shape.tool?.name ?? decision.reason;

    const title = `Antigravity 请求权限：${clip(what ?? decision.reason, 200)}`;
    const body = [
      decision.reason,
      what ? `操作：${what}` : null,
      tool.rawInput !== undefined ? `参数：\n${clip(JSON.stringify(tool.rawInput, null, 2), 4000)}` : null,
      `选项：${decision.options.map((o) => o.label).join("、")}`,
    ]
      .filter((x) => x !== null)
      .join("\n\n");

    const nativeParams = {
      ...(params as Record<string, unknown>),
      opendotsWorkspaceWrite: decision.workspaceWrite === true && toolCallId !== null && shape.type === "file_change",
      options: decision.options.map((o) => ({ optionId: o.id, name: o.label, kind: o.kind ?? undefined })),
    };

    const request: DriverRequest = {
      id: ids.driverRequest("antigravity", this.agentId, this.generation, nativeOfKey(key)),
      kind: "agent_approval",
      status: "pending",
      nativeMethod: "antigravity/tool_approval",
      nativeParams,
      title,
      body,
      hasFullText: true,
      isBlocking: true,
      options: decision.options.map((o) => ({ id: o.id, label: o.label })),
      itemNativeId: toolCallId !== null ? this.toolNativeId(toolCallId) : null,
      grantsNetwork: decision.grantsNetwork,
    };
    this.live.set(request.id, {
      key,
      request,
      turnId: this.activeTurn,
      optionIds: request.options.map((o) => o.id),
    });
    this.emit({ type: "request.updated", turnId: this.activeTurn, request });
  }

  private expireWhere(pred: (lr: LiveRequest) => boolean): void {
    for (const [id, lr] of Array.from(this.live)) {
      if (!pred(lr)) continue;
      this.live.delete(id);
      this.wire.answer(lr.key, { outcome: { outcome: "cancelled" } });
      this.emit({ type: "request.updated", turnId: lr.turnId, request: { ...lr.request, status: "expired" } });
    }
  }

  private onPromptResponse(key: string, result: unknown, error: RpcErrorBody | null): void {
    const turnId = this.promptTurns.get(key) ?? null;
    this.promptTurns.delete(key);
    if (turnId === null || turnId !== this.activeTurn) return;

    const usageEv = extractPromptUsageEvent(result, turnId, this.contextWindow);
    if (usageEv) this.emit(usageEv);

    if (this.cancelling && this.closing) {
      this.finishTurn(turnId, { status: "interrupted", failure: null, notice: null });
      return;
    }

    if (error) {
      if (error.code === -32800) {
        this.finishTurn(turnId, { status: "interrupted", failure: null, notice: null });
        return;
      }
      const text = rpcErrorText(error);
      const kind = classifyError(text);
      if (kind === "usage_limit") this.emit({ type: "limit.reached", resetsAt: null, message: text });
      this.finishTurn(turnId, { status: "failed", failure: { kind, message: text }, notice: null });
      return;
    }

    const detected = detectAgentExecutorError(this.turnAssistantText);
    if (detected) {
      if (detected.isRateLimit || detected.kind === "usage_limit") {
        this.emit({ type: "limit.reached", resetsAt: null, message: detected.message });
      }
      this.finishTurn(turnId, {
        status: "failed",
        failure: { kind: detected.kind, message: detected.message },
        notice: null,
      });
      return;
    }

    const stopReason = isRecord(result) ? result.stopReason : undefined;
    this.finishTurn(turnId, stopReasonOutcome(stopReason));
  }

  private finishTurn(turnId: string, o: ReturnType<typeof stopReasonOutcome>): void {
    if (this.cancelTimer !== undefined) this.timers.clearTimeout(this.cancelTimer);
    this.cancelTimer = undefined;
    this.cancelling = false;
    this.closeText();
    for (const id of Array.from(this.openTools)) {
      const t = this.tools.get(id);
      this.openTools.delete(id);
      if (t) this.emitTool(t, o.status === "completed" ? "completed" : "failed");
    }
    this.expireWhere((lr) => lr.turnId === turnId);
    if (o.notice) this.syntheticItem(turnId, "notice", o.notice);
    this.activeTurn = null;
    this.turnAssistantText = "";
    this.emit({ type: "turn.terminal", turnId, nativeTurnId: null, status: o.status, failure: o.failure });
  }

  private onStderr(chunk: string): void {
    const parts = (this.stderrPartial + chunk).split("\n");
    this.stderrPartial = parts.pop() ?? "";
    for (const line of parts) {
      if (line.trim() === "") continue;
      this.stderrTail.push(line);
      if (this.stderrTail.length > this.stderrMax) this.stderrTail.shift();
      this.logger.debug?.("Antigravity ACP stderr", { agentId: this.agentId, line });
    }
  }

  private onProcessExit(info: ExitInfo): void {
    if (this.exitInfo) return;
    this.exitInfo = info;
    this.wire.end();
    if (this.activeTurn !== null) {
      this.finishTurn(this.activeTurn, this.cancelling || this.closing
        ? { status: "interrupted", failure: null, notice: null }
        : { status: "failed", failure: { kind: "other", message: "Antigravity 进程在轮次完成前退出" }, notice: null });
    }
    this.expireWhere(() => true);
    this.connection.close();
    this.emit({
      type: "session.updated",
      status: "exited",
      nativeThreadId: this.sessionId,
      model: this.modelName,
      sandbox: null,
      sandboxMatches: null,
      message: `Antigravity 进程已退出（code=${String(info.code)}，signal=${String(info.signal)}）`,
    });
    for (const l of this.exitListeners.splice(0)) {
      try {
        l(info);
      } catch (err) {
        this.logger.warn(`退出监听器出错：${errorMessage(err)}`, { agentId: this.agentId });
      }
    }
  }
}

export function describeAntigravityOpenError(e: unknown, stderrTail = ""): string {
  const msg = describeError(e);
  return stderrTail && !msg.includes(stderrTail) ? `${msg}\n${stderrTail}` : msg;
}
