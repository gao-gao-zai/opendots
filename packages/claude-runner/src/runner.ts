// SPDX-License-Identifier: MIT
// runner 的 JSON-RPC 服务端（m4-spec 5.4）：一行一条，处理 initialize、probe 和会话的几个方法，
// 会话的事件以 event、output、log 通知发回核心。I/O 由 main.ts 接到标准输入输出上，测试直接喂行。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { cliVersion as defaultCliVersion, readSdkVersion, resolveClaudeExecutable } from "./install-info.ts";
import { ALWAYS_DISALLOWED_TOOLS, NO_BACKGROUND_ENV, systemPromptAppend, TRAFFIC_ENV } from "./options.ts";
import {
  RUNNER_ERRORS,
  RUNNER_METHODS,
  RUNNER_PROTOCOL_VERSION,
  type InitializeParams,
  type InitializeResult,
  type JsonRpcId,
  type ProbeModel,
  type ProbeParams,
  type ProbeResult,
  type RunnerNotificationMap,
} from "./protocol.ts";
import type { SdkModule, SdkOptions } from "./sdk-types.ts";
import { errorText, MessageQueue, RunnerError, RunnerSession, type Timers } from "./session.ts";

export const RUNNER_VERSION = "0.1.0";

/** 检测时给 CLI 的假密钥和不可达的接口地址：万一真发了请求也出不去（m4-spec 5.4、第 15 节第 11 条）。 */
export const PROBE_API_KEY = "opendots-probe-no-model-call";
export const PROBE_BASE_URL = "http://127.0.0.1:9/opendots-probe";

export interface RunnerDeps {
  /** 写一行到标准输出（不带换行）。 */
  write(line: string): void;
  /** 等已写的输出送出去后结束进程。 */
  exit(code: number): void;
  /** runner 自己的环境变量，只用来在 PATH 里找 `claude`。 */
  env: Record<string, string | undefined>;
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
  const mod = (await import(pathToFileURL(path.resolve(sdkPath)).href)) as Partial<SdkModule>;
  if (typeof mod.query !== "function") throw new Error("SDK 里没有 query 函数");
  return mod as SdkModule;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"];

export class Runner {
  private readonly deps: RunnerDeps;
  private sdk: SdkModule | null = null;
  private executable: string | null = null;
  private protocolOk = false;
  private session: RunnerSession | null = null;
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
        if (msg.method === RUNNER_METHODS.sessionClose) this.finish(0);
      },
      (e: unknown) => {
        const code = e instanceof RunnerError ? e.code : RUNNER_ERRORS.internal;
        if (id !== null) this.respondError(id, code, errorText(e));
        else this.log("warn", `通知 ${String(msg.method)} 处理失败：${errorText(e)}`);
      },
    );
  }

  /** 标准输入关了：关掉 query，退出（m4-spec 5.3）。 */
  async stdinClosed(): Promise<void> {
    try {
      await this.session?.close();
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

  private respondError(id: JsonRpcId | null, code: number, message: string): void {
    this.send({ jsonrpc: "2.0", id, error: { code, message } });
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
        return this.probe(p as unknown as ProbeParams);
      case RUNNER_METHODS.sessionOpen: {
        this.requireReady();
        if (this.session) throw new RunnerError(RUNNER_ERRORS.invalidRequest, "这个 runner 已经打开过会话");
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
        });
        return this.session.open(p as never);
      }
      case RUNNER_METHODS.turnStart:
        return this.withSession((s) => s.turnStart(p as never), null);
      case RUNNER_METHODS.turnSteer:
        return this.withSession((s) => s.steer(p as never));
      case RUNNER_METHODS.turnInterrupt:
        return this.withSession(async (s) => {
          await s.interrupt(p as never);
          return null;
        });
      case RUNNER_METHODS.requestRespond:
        return this.withSession((s) => s.respond(p as never), null);
      case RUNNER_METHODS.sessionCompact:
        return this.withSession((s) => s.compact(p as never), null);
      case RUNNER_METHODS.sessionClose:
        if (this.session) await this.session.close();
        return null;
      default:
        throw new RunnerError(RUNNER_ERRORS.methodNotFound, `没有这个方法：${method}`);
    }
  }

  private async withSession<T>(fn: (s: RunnerSession) => T | Promise<T>, fixed?: unknown): Promise<unknown> {
    if (!this.session || !this.session.isOpen) throw new RunnerError(RUNNER_ERRORS.notReady, "会话还没有打开");
    const r = await fn(this.session);
    return fixed === undefined ? r : fixed;
  }

  private requireReady(): void {
    if (!this.protocolOk || !this.sdk) throw new RunnerError(RUNNER_ERRORS.notReady, "还没有 initialize，或者协议版本不一致");
  }

  private async initialize(p: InitializeParams): Promise<InitializeResult> {
    const base: InitializeResult = { protocolVersion: RUNNER_PROTOCOL_VERSION, runnerVersion: RUNNER_VERSION, sdkVersion: null, cliVersion: null };
    // 协议版本不一致时照样回自己的版本，由核心提示重新安装（m4-spec 5.10）；之后的方法一律拒绝。
    if (p.protocolVersion !== RUNNER_PROTOCOL_VERSION) return base;
    const sdkPath = typeof p.sdkPath === "string" && p.sdkPath ? p.sdkPath : this.deps.sdkPathArg;
    if (!sdkPath || !fs.existsSync(sdkPath)) throw new RunnerError(RUNNER_ERRORS.sdkNotFound, `找不到 Claude Agent SDK：${sdkPath ?? "（没有给路径）"}`);
    try {
      this.sdk = await (this.deps.loadSdk ?? defaultLoadSdk)(sdkPath);
    } catch (e) {
      throw new RunnerError(RUNNER_ERRORS.sdkLoadFailed, `加载 Claude Agent SDK 失败：${errorText(e)}`);
    }
    this.protocolOk = true;
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(this.deps.env)) if (typeof v === "string") env[k] = v;
    this.executable = resolveClaudeExecutable(sdkPath, typeof p.executable === "string" && p.executable ? p.executable : null, env.PATH);
    const cli = this.executable ? await (this.deps.cliVersion ?? defaultCliVersion)(this.executable, env) : null;
    return { ...base, sdkVersion: readSdkVersion(sdkPath), cliVersion: cli };
  }

  /** 开一个不发消息的 query，读模型列表和认证状态，然后关掉。不调模型（m4-spec 5.4、12.3）。 */
  private async probe(p: ProbeParams): Promise<ProbeResult> {
    this.requireReady();
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "opendots-claude-probe-"));
    const configDir = p.configDir ?? path.join(scratch, "config");
    const cwd = path.join(scratch, "work");
    fs.mkdirSync(cwd, { recursive: true });
    if (!p.configDir) fs.mkdirSync(configDir, { recursive: true });
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(p.env ?? {})) {
      if (k.startsWith("ANTHROPIC_") || k === "CLAUDE_CONFIG_DIR") continue;
      env[k] = v;
    }
    Object.assign(env, TRAFFIC_ENV, NO_BACKGROUND_ENV, { CLAUDE_CONFIG_DIR: configDir });
    if (p.auth === "api_key") {
      env.ANTHROPIC_API_KEY = PROBE_API_KEY;
      env.ANTHROPIC_BASE_URL = PROBE_BASE_URL;
    }
    const queue = new MessageQueue();
    const options: SdkOptions = {
      cwd,
      env,
      settingSources: [],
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
    if (p.auth === "subscription") options.settings = { autoMemoryEnabled: false };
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
