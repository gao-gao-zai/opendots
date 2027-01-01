// SPDX-License-Identifier: MIT
// runner 的 JSON-RPC 服务端（m4-spec 5.4、m5-spec 4.2）：一行一条，处理 initialize、probe、oneshot.run 和会话的几个方法，
// 会话的事件以 event、output、log 通知发回核心。一个 runner 只承载一个会话：Agent 模式（RunnerSession）或 Dot 模式
// （DotRunnerSession）。I/O 由 main.ts 接到标准输入输出上，测试直接喂行。
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DotRunnerSession } from "./dot-session.ts";
import { nativeAutoVersionProblem } from "./native-auto-compat.ts";
import { claudeShimMessage, cliVersion as defaultCliVersion, envValue, findWindowsShim, readSdkVersion, resolveClaudeExecutable } from "./install-info.ts";
import { runOneshot } from "./oneshot.ts";
import { PreparedAnswer } from "./answer.ts";
import { ONESHOT_CHECK_TIMEOUT_MS } from "./oneshot.ts";
import { ALWAYS_DISALLOWED_TOOLS, inheritedEnv, isCacheTtl, isDotToolName, NO_BACKGROUND_ENV, systemPromptAppend, TRAFFIC_ENV } from "./options.ts";
import {
  classifyClaudeAccount,
  DOT_MCP_SERVER,
  RUNNER_ERRORS,
  RUNNER_FEATURES,
  RUNNER_METHODS,
  RUNNER_PROTOCOL_VERSION,
  type DotSessionOpenParams,
  type HookRespondParams,
  type InitializeParams,
  type InitializeResult,
  type JsonRpcId,
  type OneshotRunParams,
  type ProbeModel,
  type ProbeParams,
  type ProbeResult,
  type RunnerNotificationMap,
  type SessionOpenParams,
  type SessionAppendParams,
  type SessionCompactParams,
  type TurnInterruptParams,
  type TurnStartParams,
} from "./protocol.ts";
import type { SdkModule, SdkOptions, SdkZod } from "./sdk-types.ts";
import { accountInfoOf, errorText, MessageQueue, RunnerError, RunnerSession, type Timers } from "./session.ts";

export const RUNNER_VERSION = "0.1.0";

/** 检测时给 CLI 的假密钥和不可达的接口地址：万一真发了请求也出不去（m4-spec 5.4、第 15 节第 11 条）。 */
export const PROBE_API_KEY = "opendots-probe-no-model-call";
export const PROBE_BASE_URL = "http://127.0.0.1:9/opendots-probe";

export interface RunnerDeps {
  /** 写一行到标准输出（不带换行）。 */
  write(line: string): void;
  /** 等已写的输出送出去后结束进程。 */
  exit(code: number): void;
  /**
   * runner 自己的环境变量：在 PATH 里找 `claude`；服务器上的会话（remote）还从这里挑要继承的变量（m7-spec 8.2，临时助手从服务器的登录环境填的）。
   * 本机的会话不从这里拿任何值。
   */
  env: Record<string, string | undefined>;
  /** 测试用：按哪个系统找 `claude`（默认 process.platform）。 */
  platform?: string;
  isRoot: boolean;
  /** 命令行 `--sdk` 给的 SDK 入口；initialize 的 sdkPath 优先。 */
  sdkPathArg: string | null;
  loadSdk?(sdkPath: string): Promise<SdkModule>;
  cliVersion?(exe: string, env: Record<string, string>): Promise<string | null>;
  timers?: Timers;
  realpath?: (p: string) => string;
  uuid?: () => string;
  /** CLI 的 stderr 和 runner 自己的诊断输出。 */
  stderr(data: string): void;
}

async function defaultLoadSdk(sdkPath: string): Promise<SdkModule> {
  const sdkUrl = pathToFileURL(path.resolve(sdkPath));
  const mod = (await import(sdkUrl.href)) as Partial<SdkModule>;
  if (typeof mod.query !== "function") throw new Error("SDK 里没有 query 函数");
  // Zod 是 SDK 安装目录中的对等依赖。惰性加载，未使用本地搜索的模式不增加启动条件；
  // 模块名先按 SDK 的位置解析成绝对路径，打包后的 runner 也不会误读自己的依赖。
  let zod: Promise<SdkZod> | undefined;
  return {
    ...mod,
    query: mod.query,
    loadZod: () => zod ??= (async () => {
      try {
        const entry = createRequire(sdkUrl).resolve("zod/v4");
        const loaded = await import(pathToFileURL(entry).href) as { z?: Partial<SdkZod>; default?: { z?: Partial<SdkZod> } & Partial<SdkZod> } & Partial<SdkZod>;
        const schema = loaded.z ?? loaded.default?.z ?? loaded.default ?? loaded;
        if (![schema.string, schema.number, schema.boolean, schema.unknown, schema.enum].every((fn) => typeof fn === "function")) {
          throw new Error("Zod 缺少创建工具输入 schema 的接口");
        }
        return schema as SdkZod;
      } catch (e) {
        throw new Error(`无法从 Claude SDK 安装目录加载 zod/v4，本地搜索不可用；请重新安装完整的 Claude SDK：${errorText(e)}`);
      }
    })(),
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function bad(message: string): RunnerError {
  return new RunnerError(RUNNER_ERRORS.invalidParams, message);
}

function isStr(v: unknown): v is string {
  return typeof v === "string";
}

function isStrList(v: unknown): v is string[] {
  return Array.isArray(v) && v.every(isStr);
}

function isEnv(v: unknown): v is Record<string, string> {
  return isRecord(v) && Object.values(v).every(isStr);
}

function isModelApi(v: unknown): boolean {
  return v === null || (isRecord(v) && isStr(v.baseUrl) && isStr(v.token));
}

/** 不给、null、空数组、空字符串都算"空"。 */
function isEmpty(v: unknown): boolean {
  return v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);
}

/** Dot 模式 session.open 的参数（m5-spec 4.2）：Agent 的那几项必须为空，MCP 只能有一个 opendots_dot。不对一律参数错误。 */
export function validateDotOpen(p: Record<string, unknown>): DotSessionOpenParams {
  for (const k of ["preset", "network", "denyRead", "developerInstructions", "stateDir", "nativeAutoReview"]) {
    if (!isEmpty(p[k])) throw bad(`Dot 模式的 session.open 不能带 ${k}`);
  }
  if (!isStr(p.dotId) || p.dotId === "") throw bad("dotId 不对");
  if (typeof p.generation !== "number" || !Number.isInteger(p.generation)) throw bad("generation 不对");
  if (!isStr(p.cwd) || p.cwd === "") throw bad("cwd 不对");
  if (p.model !== null && !isStr(p.model)) throw bad("model 不对");
  if (p.reasoningEffort !== null && !isStr(p.reasoningEffort)) throw bad("reasoningEffort 不对");
  if (!isEnv(p.env)) throw bad("env 不对");
  if (p.tmpDir !== null && !isStr(p.tmpDir)) throw bad("tmpDir 不对");
  const mcp = p.mcpServers;
  if (!Array.isArray(mcp) || mcp.length !== 1) throw bad(`Dot 模式只能挂一个 MCP 服务 ${DOT_MCP_SERVER}`);
  const m0: unknown = mcp[0];
  if (!isRecord(m0) || m0.name !== DOT_MCP_SERVER || !isStr(m0.url) || !isStr(m0.bearerToken) || m0.bearerToken === "") {
    throw bad(`Dot 模式只能挂一个 MCP 服务 ${DOT_MCP_SERVER}`);
  }
  if (p.sessionId !== null && !isStr(p.sessionId)) throw bad("sessionId 不对");
  if (p.resume !== null && !(isRecord(p.resume) && isStr(p.resume.nativeThreadId) && p.resume.nativeThreadId !== "")) throw bad("resume 不对");
  if (p.auth !== "api_key" && p.auth !== "subscription") throw bad("auth 不对");
  if (!isStr(p.configDir) || p.configDir === "") throw bad("configDir 不对");
  if (!isModelApi(p.modelApi)) throw bad("modelApi 不对");
  if (!isStr(p.clientApp)) throw bad("clientApp 不对");
  const d = p.dot;
  if (!isRecord(d)) throw bad("Dot 模式要带 dot");
  if (!isStr(d.systemPrompt) || d.systemPrompt === "") throw bad("dot.systemPrompt 不对");
  if (!isStrList(d.allowedTools) || !d.allowedTools.every(isDotToolName)) throw bad("dot.allowedTools 只能是 mcp__opendots_dot__<名字>");
  if (!isStrList(d.disallowedTools)) throw bad("dot.disallowedTools 不对");
  if (!isStr(d.preserveInstructions)) throw bad("dot.preserveInstructions 不对");
  if (!isCacheTtl(d.cacheTtl)) throw bad("dot.cacheTtl 只能是小写的 1h 或 5m");
  if (typeof d.reseedMaxChars !== "number" || !Number.isInteger(d.reseedMaxChars) || d.reseedMaxChars <= 0) throw bad("dot.reseedMaxChars 不对");
  if (!isStr(d.checkText) || d.checkText.trim() === "") throw bad("dot.checkText 不对");
  if (d.mcpTimeoutMs !== null && (typeof d.mcpTimeoutMs !== "number" || !Number.isFinite(d.mcpTimeoutMs))) throw bad("dot.mcpTimeoutMs 不对");
  return p as unknown as DotSessionOpenParams;
}

function isId(v: unknown): v is string {
  return isStr(v) && v !== "";
}

/**
 * Dot 模式各方法的参数，不对一律参数错误、不碰会话状态（漏了 text 或 uuid 的 turn.start 不能先开了一轮再卡住）。
 * Agent 模式的照旧由 RunnerSession 自己处理。
 */
function dotTurnParams(p: Record<string, unknown>): TurnStartParams {
  if (!isId(p.turnId)) throw bad("turnId 不对");
  if (!isId(p.uuid)) throw bad("uuid 不对");
  if (!isId(p.text)) throw bad("text 不对（不能为空）");
  return { turnId: p.turnId, uuid: p.uuid, text: p.text };
}

function dotInterruptParams(p: Record<string, unknown>): TurnInterruptParams {
  if (!isId(p.turnId)) throw bad("turnId 不对");
  return { turnId: p.turnId };
}

function dotCompactParams(p: Record<string, unknown>): SessionCompactParams {
  const ok = (v: unknown): v is string | null | undefined => v === undefined || v === null || isStr(v);
  if (!ok(p.instructions)) throw bad("instructions 不对");
  if (!ok(p.reseed)) throw bad("reseed 不对");
  return { instructions: p.instructions ?? null, reseed: p.reseed ?? null };
}

function dotAppendParams(p: Record<string, unknown>): SessionAppendParams {
  if (!isId(p.uuid)) throw bad("uuid 不对");
  if (!isId(p.text)) throw bad("text 不对（不能为空）");
  return { uuid: p.uuid, text: p.text };
}

function dotHookParams(p: Record<string, unknown>): HookRespondParams {
  if (!isId(p.hookRequestId)) throw bad("hookRequestId 不对");
  if (!isStr(p.text)) throw bad("text 不对");
  return { hookRequestId: p.hookRequestId, text: p.text };
}

/**
 * 服务器上的（m7-spec 8.2）：`remote` 不给或为 null 是本机的，configDir 必须有值；给了就核对继承的名字、前缀和开关，configDir 可以为 null
 * （不设 CLAUDE_CONFIG_DIR，claude 用 ~/.claude）。
 */
export function validateRemote(p: Record<string, unknown>, what: string): void {
  const r = p.remote;
  if (r === undefined || r === null) {
    if (!isStr(p.configDir) || p.configDir === "") throw bad(`${what} 的 configDir 不对`);
    return;
  }
  if (!isRecord(r) || typeof r.readUserSettings !== "boolean") throw bad(`${what} 的 remote 不对`);
  const ie = r.inheritEnv;
  if (!isRecord(ie) || !isStrList(ie.names) || !isStrList(ie.prefixes) || ie.prefixes.some((x) => x === "")) throw bad(`${what} 的 remote.inheritEnv 不对`);
  if (p.configDir !== null && (!isStr(p.configDir) || p.configDir === "")) throw bad(`${what} 的 configDir 不对`);
}

/** oneshot.run 的参数（m5-spec 4.2）。 */
export function validateOneshot(p: Record<string, unknown>): OneshotRunParams {
  if (p.model !== null && !isStr(p.model)) throw bad("model 不对");
  if (p.effort !== null && !isStr(p.effort)) throw bad("effort 不对");
  if (!isStr(p.systemPrompt) || p.systemPrompt === "") throw bad("systemPrompt 不对");
  if (!isStr(p.prompt) || p.prompt === "") throw bad("prompt 不对");
  if (p.auth !== "api_key" && p.auth !== "subscription") throw bad("auth 不对");
  if (!isStr(p.configDir) || p.configDir === "") throw bad("configDir 不对");
  if (!isModelApi(p.modelApi)) throw bad("modelApi 不对");
  if (!isStr(p.cwd) || p.cwd === "") throw bad("cwd 不对");
  if (!isEnv(p.env)) throw bad("env 不对");
  if (p.tmpDir !== null && !isStr(p.tmpDir)) throw bad("tmpDir 不对");
  if (!isStr(p.clientApp)) throw bad("clientApp 不对");
  if (!isStr(p.checkText) || p.checkText.trim() === "") throw bad("checkText 不对");
  if (!isStrList(p.disallowedTools)) throw bad("disallowedTools 不对");
  return p as unknown as OneshotRunParams;
}

const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"];

export class Runner {
  private readonly deps: RunnerDeps;
  private sdk: SdkModule | null = null;
  private installedVersions: Pick<InitializeResult, "sdkVersion" | "cliVersion"> = { sdkVersion: null, cliVersion: null };
  private executable: string | null = null;
  private protocolOk = false;
  private initializing = false;
  private session: RunnerSession | null = null;
  private dot: DotRunnerSession | null = null;
  private oneshotRunning = false;
  private answerClaimed = false;
  private answer: PreparedAnswer | null = null;
  private answerIdleTimer: unknown = null;
  private exiting = false;

  constructor(deps: RunnerDeps) {
    this.deps = deps;
  }

  /** 标准输入上的一行。 */
  handleLine(raw: string): void {
    const line = raw.trim();
    if (line === "") return;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      this.respondError(null, RUNNER_ERRORS.parseError, "无法解析的行");
      return;
    }
    if (!isRecord(msg) || typeof msg.method !== "string") {
      this.respondError(null, RUNNER_ERRORS.invalidRequest, "不是 JSON-RPC 请求");
      return;
    }
    const id = typeof msg.id === "number" || typeof msg.id === "string" ? msg.id : null;
    const params = isRecord(msg.params) ? msg.params : {};
    void this.dispatch(msg.method, params).then(
      (result) => {
        if (id !== null) this.send({ jsonrpc: "2.0", id, result: result ?? null });
      },
      (e: unknown) => {
        const code = e instanceof RunnerError ? e.code : RUNNER_ERRORS.internal;
        const data = e instanceof RunnerError ? e.data : undefined;
        if (id !== null) this.respondError(id, code, errorText(e), data);
        else this.log("warn", `通知 ${String(msg.method)} 处理失败：${errorText(e)}`);
        // Dot 的工具锁定核对不过：回完这个错就退出（m5-spec 4.4）。
        if (e instanceof RunnerError && e.exitAfter) this.finish(1);
      },
    );
  }

  /** 标准输入关了：关掉 query，退出（m4-spec 5.3）。 */
  async stdinClosed(): Promise<void> {
    this.closeAnswer();
    try {
      await this.session?.close();
      await this.dot?.close();
    } catch (e) {
      this.deps.stderr(`关闭会话出错：${errorText(e)}\n`);
    }
    this.finish(0);
  }

  notify<N extends keyof RunnerNotificationMap>(method: N, params: RunnerNotificationMap[N]): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  private log(level: "debug" | "info" | "warn" | "error", message: string, data?: unknown): void {
    this.notify("log", data === undefined ? { level, message } : { level, message, data });
  }

  private send(frame: unknown): void {
    if (this.exiting) return;
    this.deps.write(JSON.stringify(frame));
  }

  private respondError(id: JsonRpcId | null, code: number, message: string, data?: unknown): void {
    this.send({ jsonrpc: "2.0", id, error: data === undefined ? { code, message } : { code, message, data } });
  }

  private finish(code: number): void {
    if (this.exiting) return;
    this.exiting = true;
    this.deps.exit(code);
  }

  private async dispatch(method: string, p: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case RUNNER_METHODS.initialize:
        return this.initialize(p as unknown as InitializeParams);
      case RUNNER_METHODS.probe:
        if (p.remote !== undefined && p.remote !== null) validateRemote(p, "probe");
        return this.probe(p as unknown as ProbeParams);
      case RUNNER_METHODS.sessionOpen: {
        this.requireReady();
        if (this.session || this.dot || this.oneshotRunning || this.answerClaimed) throw new RunnerError(RUNNER_ERRORS.invalidRequest, "这个 runner 已经打开过会话");
        if (p.role === "dot") return this.openDot(validateDotOpen(p));
        if (p.role !== undefined && p.role !== "agent") throw new RunnerError(RUNNER_ERRORS.invalidParams, `role 只能是 agent 或 dot：${String(p.role)}`);
        if (p.nativeAutoReview !== undefined && typeof p.nativeAutoReview !== "boolean") throw bad("nativeAutoReview 必须是布尔值");
        validateRemote(p, "session.open");
        // SDK 采用兼容范围准入；每个实际 query 还须核对 CLI 的关键能力回执。
        if (p.nativeAutoReview) {
          const problem = nativeAutoVersionProblem(this.installedVersions);
          if (problem) throw new RunnerError(RUNNER_ERRORS.openFailed, problem);
        }
        const remote = (p as unknown as SessionOpenParams).remote ?? null;
        this.session = new RunnerSession({
          sdk: this.sdk!,
          executablePath: this.executable,
          isRoot: this.deps.isRoot,
          sink: {
            event: (e) => this.notify("event", e),
            output: (d) => this.notify("output", d),
            log: (l) => this.notify("log", l),
          },
          exit: (code) => this.finish(code),
          stderr: (d) => this.deps.stderr(d),
          ...(this.deps.timers ? { timers: this.deps.timers } : {}),
          ...(this.deps.realpath ? { realpath: this.deps.realpath } : {}),
          ...(this.deps.uuid ? { uuid: this.deps.uuid } : {}),
          ...(remote ? { inherited: inheritedEnv(remote, this.deps.env) } : {}),
        });
        return this.session.open(p as never);
      }
      case RUNNER_METHODS.turnStart:
        return this.withEither(
          (s) => s.turnStart(p as never),
          (d) => d.turnStart(dotTurnParams(p)),
          null,
        );
      case RUNNER_METHODS.turnSteer:
        return this.withEither(
          (s) => s.steer(p as never),
          (d) => d.steer(dotTurnParams(p)),
        );
      case RUNNER_METHODS.turnInterrupt:
        return this.withEither(
          (s) => s.interrupt(p as never),
          (d) => d.interrupt(dotInterruptParams(p)),
          null,
        );
      case RUNNER_METHODS.requestRespond:
        return this.withSession((s) => s.respond(p as never), null);
      case RUNNER_METHODS.sessionCompact:
        return this.withEither(
          (s) => s.compact(p as never),
          (d) => d.compact(dotCompactParams(p)),
          null,
        );
      case RUNNER_METHODS.sessionAppend:
        return this.withDot((d) => d.append(dotAppendParams(p)), null);
      case RUNNER_METHODS.hookRespond:
        return this.withDot((d) => d.hookRespond(dotHookParams(p)), null);
      case RUNNER_METHODS.sessionContextUsage:
        return this.withDot((d) => d.contextUsage());
      case RUNNER_METHODS.oneshotRun:
        return this.oneshot(p);
      case RUNNER_METHODS.answerPrepare:
        return this.prepareAnswer(p);
      case RUNNER_METHODS.answerRun:
        return this.runAnswer(p);
      case RUNNER_METHODS.sessionClose:
        this.closeAnswer();
        // 只关 query，不退出：进程由进程管理器带着原因结束，自己退出会被当成意外退出（m4-spec 5.3）。
        if (this.session) await this.session.close();
        if (this.dot) await this.dot.close();
        return null;
      default:
        throw new RunnerError(RUNNER_ERRORS.methodNotFound, `没有这个方法：${method}`);
    }
  }

  private async withSession<T>(fn: (s: RunnerSession) => T | Promise<T>, fixed?: unknown): Promise<unknown> {
    if (this.dot) throw new RunnerError(RUNNER_ERRORS.invalidRequest, "Dot 模式没有这个方法");
    if (!this.session || !this.session.isOpen) throw new RunnerError(RUNNER_ERRORS.notReady, "会话还没有打开");
    const r = await fn(this.session);
    return fixed === undefined ? r : fixed;
  }

  private async withDot<T>(fn: (d: DotRunnerSession) => T | Promise<T>, fixed?: unknown): Promise<unknown> {
    if (this.session) throw new RunnerError(RUNNER_ERRORS.invalidRequest, "只有 Dot 模式有这个方法");
    if (!this.dot || !this.dot.isOpen) throw new RunnerError(RUNNER_ERRORS.notReady, "会话还没有打开");
    const r = await fn(this.dot);
    return fixed === undefined ? r : fixed;
  }

  private withEither<T>(agent: (s: RunnerSession) => T | Promise<T>, dot: (d: DotRunnerSession) => T | Promise<T>, fixed?: unknown): Promise<unknown> {
    return this.dot ? this.withDot(dot, fixed) : this.withSession(agent, fixed);
  }

  /** Dot 模式的 session.open（m5-spec 4.2）。恢复的会话找不到时 runner 不退出，核心可以再开一次（同一个编号新开）。 */
  private async openDot(p: DotSessionOpenParams): Promise<unknown> {
    const d = new DotRunnerSession({
      sdk: this.sdk!,
      executablePath: this.executable,
      sink: {
        event: (e) => this.notify("event", e),
        log: (l) => this.notify("log", l),
      },
      exit: (code) => this.finish(code),
      stderr: (s) => this.deps.stderr(s),
      ...(this.deps.timers ? { timers: this.deps.timers } : {}),
      ...(this.deps.uuid ? { uuid: this.deps.uuid } : {}),
    });
    this.dot = d;
    try {
      return await d.open(p);
    } catch (e) {
      if (this.dot === d) this.dot = null;
      throw e;
    }
  }

  /** oneshot.run（m5-spec 4.2）：只在没开会话的 runner 里跑，一次一个。 */
  private async oneshot(raw: Record<string, unknown>): Promise<unknown> {
    this.requireReady();
    if (this.answerClaimed) throw new RunnerError(RUNNER_ERRORS.invalidRequest, "这个 runner 已用于独立回答");
    if (this.session || this.dot) throw new RunnerError(RUNNER_ERRORS.invalidRequest, "oneshot.run 要在单独的 runner 里跑");
    if (this.oneshotRunning) throw new RunnerError(RUNNER_ERRORS.invalidRequest, "已经有一个 oneshot.run 在跑");
    const p = validateOneshot(raw);
    this.oneshotRunning = true;
    try {
      return await runOneshot(p, {
        sdk: this.sdk!,
        executablePath: this.executable,
        log: (l) => this.notify("log", l),
        stderr: (s) => this.deps.stderr(s),
        ...(this.deps.timers ? { timers: this.deps.timers } : {}),
        ...(this.deps.uuid ? { uuid: this.deps.uuid } : {}),
      });
    } finally {
      this.oneshotRunning = false;
    }
  }

  private clearAnswerTimer(): void {
    if (this.answerIdleTimer === null) return;
    if (this.deps.timers) this.deps.timers.clearTimeout(this.answerIdleTimer);
    else clearTimeout(this.answerIdleTimer as ReturnType<typeof setTimeout>);
    this.answerIdleTimer = null;
  }

  private closeAnswer(): void {
    this.clearAnswerTimer();
    this.answer?.close();
    this.answer = null;
  }

  private async prepareAnswer(raw: Record<string, unknown>): Promise<{ ready: true }> {
    this.requireReady();
    if (this.session || this.dot || this.oneshotRunning || this.answerClaimed) throw new RunnerError(RUNNER_ERRORS.invalidRequest, "独立回答必须使用空的短命 runner");
    // prepare 不接收问题；授权前连 runner 都拿不到问题正文。
    if ("prompt" in raw) throw bad("answer.prepare 不接受 prompt");
    const { prompt: _unused, ...p } = validateOneshot({ ...raw, prompt: "prepare" });
    this.answerClaimed = true;
    try {
      const answer = new PreparedAnswer(p, {
        sdk: this.sdk!, executablePath: this.executable,
        log: (l) => this.notify("log", l), stderr: (s) => this.deps.stderr(s),
        ...(this.deps.timers ? { timers: this.deps.timers } : {}),
        ...(this.deps.uuid ? { uuid: this.deps.uuid } : {}),
      }, (u) => this.notify("answer.usage", u));
      this.answer = answer;
      await answer.prepare();
      if (this.exiting || this.answer !== answer) throw new RunnerError(RUNNER_ERRORS.notReady, "独立回答已关闭");
      const expire = (): void => { this.closeAnswer(); this.finish(1); };
      this.answerIdleTimer = this.deps.timers ? this.deps.timers.setTimeout(expire, ONESHOT_CHECK_TIMEOUT_MS) : setTimeout(expire, ONESHOT_CHECK_TIMEOUT_MS);
      return { ready: true };
    } catch (e) {
      this.closeAnswer();
      if (e instanceof RunnerError) throw new RunnerError(e.code, e.message, { data: e.data, exitAfter: true });
      throw new RunnerError(RUNNER_ERRORS.oneshotFailed, `准备独立回答失败：${errorText(e)}`, { data: { kind: "other" }, exitAfter: true });
    }
  }

  private async runAnswer(p: Record<string, unknown>): Promise<unknown> {
    this.requireReady();
    if (!this.answer || this.oneshotRunning) throw new RunnerError(RUNNER_ERRORS.invalidRequest, "没有已核对的独立回答，或者已经发送");
    if (!isStr(p.prompt) || !p.prompt.trim()) throw bad("prompt 不对");
    this.clearAnswerTimer();
    this.oneshotRunning = true;
    try { return await this.answer.run(p.prompt); }
    finally { this.oneshotRunning = false; this.closeAnswer(); }
  }

  private requireReady(): void {
    if (!this.protocolOk || !this.sdk) throw new RunnerError(RUNNER_ERRORS.notReady, "还没有 initialize，或者协议版本不一致");
  }

  private async initialize(p: InitializeParams): Promise<InitializeResult> {
    const base: InitializeResult = {
      protocolVersion: RUNNER_PROTOCOL_VERSION,
      features: [...RUNNER_FEATURES],
      runnerVersion: RUNNER_VERSION,
      sdkVersion: null,
      cliVersion: null,
    };
    if (this.protocolOk || this.initializing) throw new RunnerError(RUNNER_ERRORS.invalidRequest, "这个 runner 已经初始化或正在初始化，不能再次 initialize");
    // 协议版本不一致时照样回自己的版本，由核心提示重新安装（m4-spec 5.10）；之后的方法一律拒绝。
    if (p.protocolVersion !== RUNNER_PROTOCOL_VERSION) return base;
    this.initializing = true;
    try {
      const sdkPath = typeof p.sdkPath === "string" && p.sdkPath ? p.sdkPath : this.deps.sdkPathArg;
      if (!sdkPath || !fs.existsSync(sdkPath)) throw new RunnerError(RUNNER_ERRORS.sdkNotFound, `找不到 Claude Agent SDK：${sdkPath ?? "（没有给路径）"}`);
      let sdk: SdkModule;
      try {
        sdk = await (this.deps.loadSdk ?? defaultLoadSdk)(sdkPath);
      } catch (e) {
        throw new RunnerError(RUNNER_ERRORS.sdkLoadFailed, `加载 Claude Agent SDK 失败：${errorText(e)}`);
      }
      const platform = this.deps.platform ?? process.platform;
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(this.deps.env)) if (typeof v === "string") env[k] = v;
      // Windows 上 PATH 叫 Path：拷成普通对象以后变量名分大小写了，不分大小写地取
      const pathVar = envValue(env, "PATH", platform);
      const executable = resolveClaudeExecutable(sdkPath, typeof p.executable === "string" && p.executable ? p.executable : null, pathVar, platform);
      // 只找到 npm 装的 claude.cmd：明确说清楚（和 codex.cmd 一样，D-329），不当成"找不到 claude"
      const shim = executable ? null : findWindowsShim("claude", pathVar, platform);
      if (shim) throw new RunnerError(RUNNER_ERRORS.internal, claudeShimMessage(shim));
      const cli = executable ? await (this.deps.cliVersion ?? ((exe, e) => defaultCliVersion(exe, e, undefined, platform)))(executable, env) : null;
      const versions = { sdkVersion: readSdkVersion(sdkPath), cliVersion: cli };
      // 所有异步检查完成后一次性发布，避免 SDK 与准入版本来自不同初始化。
      this.sdk = sdk;
      this.executable = executable;
      this.installedVersions = versions;
      this.protocolOk = true;
      return { ...base, ...versions };
    } finally {
      this.initializing = false;
    }
  }

  /** 开一个不发消息的 query，读模型列表和认证状态，然后关掉。不调模型（m4-spec 5.4、12.3）。 */
  private async probe(p: ProbeParams): Promise<ProbeResult> {
    this.requireReady();
    const remote = p.remote ?? null;
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "opendots-claude-probe-"));
    // 服务器上的：配置目录只听条目的（为空不设，claude 用 ~/.claude），不建临时的
    const configDir = remote ? p.configDir : (p.configDir ?? path.join(scratch, "config"));
    const cwd = path.join(scratch, "work");
    fs.mkdirSync(cwd, { recursive: true });
    if (!remote && !p.configDir && configDir) fs.mkdirSync(configDir, { recursive: true });
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(p.env ?? {})) {
      if (k.startsWith("ANTHROPIC_") || k === "CLAUDE_CONFIG_DIR") continue;
      env[k] = v;
    }
    // 服务器上的用服务器自己的登录和密钥（助手从登录环境填进 runner 的环境）：不填假密钥，认证方式按账号信息判断（8.2）
    if (remote) Object.assign(env, inheritedEnv(remote, this.deps.env));
    Object.assign(env, TRAFFIC_ENV, NO_BACKGROUND_ENV);
    if (configDir) env.CLAUDE_CONFIG_DIR = configDir;
    if (!remote && p.auth === "api_key") {
      env.ANTHROPIC_API_KEY = PROBE_API_KEY;
      env.ANTHROPIC_BASE_URL = PROBE_BASE_URL;
    }
    const queue = new MessageQueue();
    const options: SdkOptions = {
      cwd,
      env,
      settingSources: remote?.readUserSettings ? ["user"] : [],
      strictMcpConfig: true,
      includePartialMessages: false,
      permissionMode: "default",
      allowedTools: [],
      disallowedTools: [...ALWAYS_DISALLOWED_TOOLS],
      mcpServers: {},
      mcpServersDelivery: "initialize",
      systemPrompt: { type: "preset", preset: "claude_code", append: systemPromptAppend("") },
      stderr: (d) => this.deps.stderr(d),
    };
    if (this.executable) options.pathToClaudeCodeExecutable = this.executable;
    if (p.auth === "subscription" || remote) options.settings = { autoMemoryEnabled: false };
    const q = this.sdk!.query({ prompt: queue, options });
    // 消息流要有人读，不然 CLI 的输出会堵住；探测期间不该有消息。
    const drain = (async () => {
      try {
        for await (const m of q) this.log("debug", `检测期间收到 SDK 消息 ${m.type}`);
      } catch {
        // 关掉时会抛
      }
    })();
    try {
      const init = await q.initializationResult();
      const models = await q.supportedModels().catch(() => init.models ?? []);
      const acct = await q.accountInfo().catch(() => init.account ?? {});
      const list: ProbeModel[] = (models.length ? models : (init.models ?? [])).map((m) => ({
        id: m.value,
        displayName: m.displayName ?? null,
        efforts: (m.supportedEffortLevels ?? []).filter((e) => EFFORT_ORDER.includes(e)),
      }));
      const apiKeySource = acct.apiKeySource ?? null;
      const tokenSource = acct.tokenSource ?? null;
      if (remote) {
        const account = accountInfoOf({ ...init.account, ...acct }) ?? { apiKeySource: null, tokenSource: null, apiProvider: null, subscriptionType: null };
        const kind = classifyClaudeAccount(account);
        return {
          models: list,
          apiKeySource: account.apiKeySource,
          tokenSource: account.tokenSource,
          authenticated: kind !== "unknown",
          message:
            kind === "unknown"
              ? "服务器上的 Claude 没有登录：在服务器上跑 claude 然后 /login，或者在登录环境（~/.profile 之类）里设 ANTHROPIC_API_KEY，再点重新检测"
              : null,
          account,
        };
      }
      const authenticated = p.auth === "api_key" ? apiKeySource === "ANTHROPIC_API_KEY" : tokenSource !== null && tokenSource !== "" && tokenSource !== "none";
      let message: string | null = null;
      if (!authenticated) {
        message =
          p.auth === "api_key"
            ? `Claude 没有用上 ANTHROPIC_API_KEY（apiKeySource=${String(apiKeySource)}）`
            : `订阅登录的配置目录里没有登录凭据，请在终端里跑 CLAUDE_CONFIG_DIR=${configDir} claude，然后 /login`;
      }
      return { models: list, apiKeySource, tokenSource, authenticated, message };
    } catch (e) {
      throw new RunnerError(RUNNER_ERRORS.internal, `检测 Claude 失败：${errorText(e)}`);
    } finally {
      queue.close();
      try {
        q.close();
      } catch {
        // 已经关了
      }
      await Promise.race([drain, new Promise((r) => setTimeout(r, 5000).unref?.())]);
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }
}
