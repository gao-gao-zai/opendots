// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 115～121、159（m5-spec 12.4，A 块：大脑是 Codex 的 Dot）共用：进程内的假 `codex app-server`（Dot 模式）。
// 经 OpenDotsOptions.dotBrains.codex 接进真的 OpenDots：
// - processManager：照样经真的进程管理器起一个子进程（登记 owner_kind=dot、结束走真代码；读到 "crash" 就以退出码 1 退出），
//   子进程的标准输入输出换成这里的 JSON-RPC 处理（和 Codex 一样不带 "jsonrpc" 字段，一行一帧）；
// - runToolCheck：dotToolCheck 换成假的（按现在的配置算指纹，ok 可以设成不过）；
// - bundledModels：模型目录用一个固定的小目录（不跑 `codex debug models`）。
// 开线程、恢复时，假 app-server 用线程配置里 opendots_dot 的地址和凭据，经真的 MCP SDK 客户端连平台的 /dot-mcp，
// 工具调用都走真的 HTTP；记下每个 JSON-RPC 请求的编号。线程、轮次、记录跨进程、跨平台重启都留着（同一个对象）。
// 不调模型、不连外网、不碰 ~/.codex：只连 127.0.0.1 上的平台。只在 testkit/test 里，不改共享的外壳。
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { dotConfigFingerprint } from "@opendots/adapter-codex";
import { CODEX_RUNTIME_ID, type DotToolCheck, type ManagedChild, type ProcessManager, type SpawnSpec } from "@opendots/contracts";
import type { OpenDotsOptions } from "@opendots/server";
import { ManualClock, Scenario, type ScenarioOptions } from "../src/index.ts";

type DotBrainsOverrides = NonNullable<OpenDotsOptions["dotBrains"]>;
type CodexOverrides = NonNullable<DotBrainsOverrides["codex"]>;
type ToolCheckOptions = Parameters<NonNullable<CodexOverrides["runToolCheck"]>>[0];

export const FAKE_CODEX_VERSION = "0.169.0";
export const CODEX_BRAIN = { kind: "codex", runtimeId: CODEX_RUNTIME_ID, model: null, effort: null, contextWindow: null } as const;

/** 子进程：读到 crash 就以退出码 1 退出，否则一直睡（和 FakeCodex 的一样）。 */
const CHILD_SRC = `process.stdin.on("data", (d) => { if (String(d).includes("crash")) process.exit(1); }); setInterval(() => {}, 3600_000);`;

/** 钩子返回它：回一个 JSON-RPC 错误。 */
export class RpcFail {
  readonly message: string;
  readonly data: unknown;
  constructor(message: string, data: unknown = null) {
    this.message = message;
    this.data = data;
  }
}

/** 钩子返回它：这个请求一直不回。 */
export const HANG = Symbol("hang");

/** 钩子：返回 undefined 照默认处理；HANG 不回；RpcFail 回错误；别的值原样当结果。 */
export type RpcHook = (params: Record<string, unknown>, proc: FakeDotProc) => unknown;

export interface Frame {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
}

export interface FakeThread {
  id: string;
  ephemeral: boolean;
  /** 开线程（或最近一次恢复）时的 developerInstructions。 */
  developerInstructions: string | null;
  turns: { id: string; items: Record<string, unknown>[] }[];
}

export interface McpRpc {
  method: string;
  id: number | string;
  name?: string;
}

const DEFAULT_CONFIG = (): Record<string, unknown> => ({
  model: "gpt-5.5",
  model_provider: "openai",
  model_context_window: 258_400,
  mcp_servers: { github: { url: "https://example.invalid/mcp" } },
  features: {},
});

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function inputText(input: unknown): string {
  if (!Array.isArray(input)) return "";
  return input
    .filter((c): c is { type: string; text: string } => isRecord(c) && c.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n");
}

function userMessageItem(id: string, text: string): Record<string, unknown> {
  return { type: "userMessage", id, content: [{ type: "text", text, text_elements: [] }] };
}

/** 一次 app-server 进程。 */
export class FakeDotProc {
  readonly n: number;
  /** 驱动交给进程管理器的原始参数（命令、参数、环境、归属）。 */
  readonly spec: SpawnSpec;
  readonly child: ManagedChild;
  /** 驱动发来的全部帧（请求、通知、对服务端请求的回应），按先后。 */
  readonly frames: Frame[] = [];
  /** 这个进程的 MCP 客户端发给 /dot-mcp 的 JSON-RPC 请求（编号）。 */
  readonly mcpRpcs: McpRpc[] = [];
  exited = false;
  exitCode: number | null = null;
  threadId: string | null = null;
  /** 开线程（恢复）时带的凭据。 */
  token: string | null = null;
  mcp: Client | null = null;
  mcpStatus: { runtimeStatus: string; tools: string[]; toolsError: string | null } | null = null;
  activeTurn: FakeTurn | null = null;
  private out: (chunk: string) => void = () => {};
  readonly serverWaiters = new Map<string, (resp: Frame) => void>();
  private readonly host: FakeDotAppServer;

  constructor(host: FakeDotAppServer, n: number, spec: SpawnSpec, child: ManagedChild) {
    this.host = host;
    this.n = n;
    this.spec = spec;
    this.child = child;
    void child.exited.then((info) => {
      this.exited = true;
      this.exitCode = info.code;
      const c = this.mcp;
      this.mcp = null;
      if (c) host.track(c.close().catch(() => {}));
      host.bump();
    });
  }

  setOut(l: (chunk: string) => void): void {
    this.out = l;
  }

  /** 推一帧给驱动（下一拍，按先后）。 */
  push(frame: unknown): void {
    setImmediate(() => {
      if (!this.exited) this.out(JSON.stringify(frame) + "\n");
    });
  }

  /** 驱动发来的帧中，这个方法的请求。 */
  requests(method: string): Frame[] {
    return this.frames.filter((f) => f.method === method && f.id !== undefined);
  }

  methods(): string[] {
    return this.frames.filter((f) => typeof f.method === "string").map((f) => f.method!);
  }

  /** 模拟进程意外退出。 */
  crash(): void {
    this.child.write("crash\n");
  }
}

export interface ToolCallOutcome {
  text: string;
  isError: boolean;
  /** 这次 tools/call 的 JSON-RPC 编号。 */
  rpcId: number | string | null;
}

/** 一个原生轮次：脚本用它推条目、读数、调 Dot 的工具、结束。 */
export class FakeTurn {
  readonly proc: FakeDotProc;
  readonly threadId: string;
  readonly id: string;
  /** turn/start 的输入文字。 */
  readonly text: string;
  done = false;
  private readonly host: FakeDotAppServer;
  private interruptedResolve: () => void = () => {};
  /** 驱动发来 turn/interrupt 时 resolve。 */
  readonly interrupted: Promise<void>;

  constructor(host: FakeDotAppServer, proc: FakeDotProc, threadId: string, id: string, text: string) {
    this.host = host;
    this.proc = proc;
    this.threadId = threadId;
    this.id = id;
    this.text = text;
    this.interrupted = new Promise((r) => (this.interruptedResolve = r));
  }

  noteInterrupt(): void {
    this.interruptedResolve();
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (this.done) return;
    this.proc.push({ method, params: { threadId: this.threadId, turnId: this.id, ...params } });
  }

  say(text: string): void {
    this.notify("item/completed", { item: { type: "agentMessage", id: this.host.itemId(), text, phase: null, memoryCitation: null } });
  }

  /** 一条 thread/tokenUsage/updated（last.inputTokens > 0 是真实读数）。 */
  usage(inputTokens = 2_000, outputTokens = 50): void {
    const last = { totalTokens: inputTokens + outputTokens, inputTokens, cachedInputTokens: 0, outputTokens, reasoningOutputTokens: 0 };
    this.notify("thread/tokenUsage/updated", { tokenUsage: { total: last, last, modelContextWindow: 258_400 } });
  }

  /** 调 Dot 的工具：item/started（mcpToolCall）→ 读数 → 真的 MCP tools/call → item/completed（complete 为 false 时不推）。 */
  async callTool(name: string, args: Record<string, unknown> = {}, opts: { complete?: boolean } = {}): Promise<ToolCallOutcome> {
    const itemId = this.host.itemId();
    const item = {
      type: "mcpToolCall",
      id: itemId,
      server: "opendots_dot",
      tool: name,
      status: "inProgress",
      arguments: args,
      appContext: null,
      mcpAppUi: null,
      pluginId: null,
      readOnlyHint: null,
      result: null,
      error: null,
      durationMs: null,
    };
    this.notify("item/started", { item });
    this.usage();
    const client = this.proc.mcp;
    if (!client) throw new Error("假 app-server：这个进程没有连上 /dot-mcp");
    const before = this.proc.mcpRpcs.length;
    const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
    const rpc = this.proc.mcpRpcs.slice(before).find((r) => r.method === "tools/call" && r.name === name) ?? null;
    const text = res.content.map((c) => (c.type === "text" ? c.text : JSON.stringify(c))).join("\n");
    const isError = res.isError === true;
    if (opts.complete !== false) {
      this.notify("item/completed", { item: { ...item, status: isError ? "failed" : "completed", result: { content: res.content, structuredContent: null }, durationMs: 1 } });
    }
    return { text, isError, rpcId: rpc ? rpc.id : null };
  }

  /** 自带工具的条目开始（commandExecution 等）。 */
  builtin(type: string, fields: Record<string, unknown> = {}): string {
    const id = this.host.itemId();
    this.notify("item/started", { item: { type, id, ...fields } });
    return id;
  }

  /** 服务端请求（审批等）：等驱动的回应。 */
  approval(method: string, params: Record<string, unknown>): Promise<Frame> {
    const id = `srv-${this.host.itemId()}`;
    const p = new Promise<Frame>((resolve) => this.proc.serverWaiters.set(id, resolve));
    this.proc.push({ id, method, params: { threadId: this.threadId, turnId: this.id, ...params } });
    return p;
  }

  /** account/rateLimits/updated：rateLimitReachedType 不为空就是额度用完；resetsAt 是秒。 */
  rateLimits(reachedType: string | null, resetsAtSec: number | null): void {
    this.proc.push({
      method: "account/rateLimits/updated",
      params: {
        rateLimits: {
          limitId: null,
          limitName: null,
          primary: { usedPercent: reachedType ? 100 : 40, windowDurationMins: 300, resetsAt: resetsAtSec },
          secondary: null,
          credits: null,
          planType: null,
          rateLimitReachedType: reachedType,
        },
      },
    });
  }

  /** turn/completed。 */
  end(status: "completed" | "interrupted" | "failed" = "completed", error: { message: string; codexErrorInfo: unknown } | null = null): void {
    if (this.done) return;
    this.proc.push({
      method: "turn/completed",
      params: { threadId: this.threadId, turn: { id: this.id, status, items: [], error: error ? { message: error.message, codexErrorInfo: error.codexErrorInfo, additionalDetails: null } : null } },
    });
    this.done = true;
    if (this.proc.activeTurn === this) this.proc.activeTurn = null;
    this.host.bump();
  }
}

export type TurnScript = (t: FakeTurn) => void | Promise<void>;

/** 默认的一轮：说一句、一条读数、结束。 */
export const replyTurn =
  (text = "好的。"): TurnScript =>
  (t) => {
    t.say(text);
    t.usage();
    t.end();
  };

export class FakeDotAppServer {
  /** config/read 返回的生效配置（可以改：改了指纹就变）。 */
  config: Record<string, unknown> = DEFAULT_CONFIG();
  /** config/read 返回的 origins。 */
  origins: Record<string, unknown> = {};
  /** account/read：chatgpt、apiKey、error（回错误）、hang（不回）。 */
  account: "chatgpt" | "apiKey" | "error" | "hang" = "chatgpt";
  /** 你的 MCP 服务在线程里的状态（默认 disabled）。 */
  userServerStatus: Record<string, string> = {};
  /** dotToolCheck 过不过。 */
  toolCheckOk = true;
  toolCheckMessage = "多了一个自带工具 shell";
  /** 跑过的 dotToolCheck（每次的版本、模型、当时的指纹，和那时最新的 app-server 进程收到过的方法）。 */
  readonly toolChecks: { version: string | null; model: string | null; fingerprint: string; procMethods: string[] }[] = [];
  /** turn/steer：confirm 照常并进这一轮（推 userMessage）；drop 回成功但不推（送达确认一直不来）。 */
  steerMode: "confirm" | "drop" = "confirm";
  readonly threads = new Map<string, FakeThread>();
  readonly procs: FakeDotProc[] = [];
  readonly errors: unknown[] = [];
  readonly hooks: Record<string, RpcHook> = {};
  private readonly scripts: TurnScript[] = [];
  defaultScript: TurnScript = replyTurn();
  private readonly running = new Set<Promise<void>>();
  private seq = 0;
  private threadSeq = 0;
  private turnSeq = 0;
  /** 每有一帧、一个脚本动作就加一（等"安静下来"用）。 */
  ticks = 0;
  private readonly listeners = new Set<() => void>();

  // ---------- 给 OpenDots 的替换 ----------

  /** OpenDotsOptions.dotBrains：假 app-server、外部大脑的定时器（场景的手动时钟）、退避间隔。 */
  overrides(clock: ManualClock, retryDelaysMs: number[] = [1_000, 2_000, 4_000]): DotBrainsOverrides {
    return {
      codex: {
        processManager: (real) => this.wrap(real),
        runToolCheck: (o) => this.runToolCheck(o),
        bundledModels: async () => JSON.stringify({ models: [{ slug: "gpt-5.5", display_name: "GPT-5.5", shell_type: "local", tool_mode: "x" }] }),
      },
      external: { timers: clock, retryDelaysMs },
    };
  }

  private async runToolCheck(o: ToolCheckOptions): Promise<DotToolCheck> {
    const fingerprint = dotConfigFingerprint(this.config);
    this.toolChecks.push({ version: o.version, model: o.model, fingerprint, procMethods: this.procs.at(-1)?.methods() ?? [] });
    this.bump();
    const ok = this.toolCheckOk;
    return {
      version: o.version ?? FAKE_CODEX_VERSION,
      model: o.model ?? (typeof this.config.model === "string" ? this.config.model : null),
      configFingerprint: fingerprint,
      ok,
      visibleTools: ok ? ["mcp__opendots_dot/capabilities"] : ["mcp__opendots_dot/capabilities", "shell"],
      message: ok ? null : this.toolCheckMessage,
      checkedAt: new Date().toISOString(),
    };
  }

  private wrap(real: ProcessManager): ProcessManager {
    return {
      spawn: async (spec) => {
        if (spec.owner.kind !== "dot") return real.spawn(spec);
        const child = await real.spawn({ ...spec, command: process.execPath, args: ["-e", CHILD_SRC], env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
        const wrapped: ManagedChild = {
          processId: child.processId,
          pid: child.pid,
          write: (data) => this.onInput(proc, data),
          closeStdin: () => child.closeStdin(),
          onStdout: (l) => proc.setOut(l),
          onStderr: (l) => child.onStderr(l),
          exited: child.exited,
        };
        const proc: FakeDotProc = new FakeDotProc(this, this.procs.length + 1, spec, child);
        this.procs.push(proc);
        this.bump();
        return wrapped;
      },
      terminate: (id, reason) => real.terminate(id, reason),
    };
  }

  // ---------- 脚本 ----------

  /** 排下一轮的脚本（按先后用；没有排的用 defaultScript）。 */
  onTurn(...scripts: TurnScript[]): void {
    this.scripts.push(...scripts);
  }

  hook(method: string, fn: RpcHook | null): void {
    if (fn) this.hooks[method] = fn;
    else delete this.hooks[method];
  }

  get lastProc(): FakeDotProc {
    const p = this.procs.at(-1);
    if (!p) throw new Error("假 app-server：还没有起过进程");
    return p;
  }

  /** 全部进程收到的某个方法的请求（按进程先后）。 */
  requests(method: string): Frame[] {
    return this.procs.flatMap((p) => p.requests(method));
  }

  /** 全部轮次（按开始先后）。 */
  readonly turns: FakeTurn[] = [];

  itemId(): string {
    return `item-${++this.seq}`;
  }

  track(p: Promise<unknown>): void {
    const t: Promise<void> = p.then(
      () => {},
      (e: unknown) => {
        this.errors.push(e);
      },
    );
    this.running.add(t);
    void t.finally(() => {
      this.running.delete(t);
      this.bump();
    });
  }

  bump(): void {
    this.ticks++;
    for (const l of [...this.listeners]) l();
  }

  /** 等脚本、后台连接都跑完。 */
  async idle(): Promise<void> {
    while (this.running.size > 0) await Promise.all([...this.running]);
  }

  /** 等某个条件成立（每有一帧、一个动作就看一次，不轮询）。 */
  until(what: string, cond: () => boolean, timeoutMs = 20_000): Promise<void> {
    if (cond()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.listeners.delete(check);
        reject(new Error(`假 app-server：等不到 ${what}`));
      }, timeoutMs);
      const check = () => {
        if (!cond()) return;
        clearTimeout(timer);
        this.listeners.delete(check);
        resolve();
      };
      this.listeners.add(check);
    });
  }

  /** 等某个方法的第 n 个请求（从 1 数，全部进程一起数）。 */
  waitRequest(method: string, n = 1, timeoutMs = 20_000): Promise<Frame> {
    return this.until(`第 ${n} 个 ${method}`, () => this.requests(method).length >= n, timeoutMs).then(() => this.requests(method)[n - 1]!);
  }

  /** 等第 n 个轮次开始（从 1 数）。 */
  async waitTurn(n: number, timeoutMs = 20_000): Promise<FakeTurn> {
    await this.until(`第 ${n} 个轮次`, () => this.turns.length >= n, timeoutMs);
    return this.turns[n - 1]!;
  }

  // ---------- JSON-RPC ----------

  private onInput(proc: FakeDotProc, data: string): void {
    for (const line of data.split("\n")) {
      if (!line.trim()) continue;
      let f: Frame;
      try {
        f = JSON.parse(line) as Frame;
      } catch (e) {
        this.errors.push(e);
        continue;
      }
      proc.frames.push(f);
      this.bump();
      if (f.method === undefined) {
        // 对服务端请求的回应。
        const w = f.id !== undefined ? proc.serverWaiters.get(String(f.id)) : undefined;
        if (w) {
          proc.serverWaiters.delete(String(f.id));
          w(f);
        }
        continue;
      }
      if (f.id === undefined) continue; // 通知（initialized）
      this.dispatch(proc, f);
    }
  }

  private dispatch(proc: FakeDotProc, f: Frame): void {
    const params = f.params ?? {};
    const method = f.method!;
    const reply = (r: unknown) => {
      if (r === HANG) return;
      if (r instanceof RpcFail) proc.push({ id: f.id, error: { code: -32000, message: r.message, data: r.data } });
      else proc.push({ id: f.id, result: r });
    };
    const hooked = this.hooks[method]?.(params, proc);
    if (hooked !== undefined) return reply(hooked);
    switch (method) {
      case "initialize":
        return reply({ userAgent: `codex/${FAKE_CODEX_VERSION}`, codexHome: "/nonexistent/fake-codex-home", platformFamily: "unix", platformOs: "linux" });
      case "config/read":
        return reply({ config: structuredClone(this.config), origins: structuredClone(this.origins), layers: null });
      case "thread/start":
      case "thread/resume":
        return this.openThread(proc, method, params, reply);
      case "mcpServerStatus/list":
        return reply({ data: this.statuses(proc, String(params.threadId ?? "")), nextCursor: null });
      case "account/read":
        if (this.account === "hang") return;
        if (this.account === "error") return reply(new RpcFail("failed to read account: workspace routing discovery timed out"));
        return reply({ account: { type: this.account, ...(this.account === "chatgpt" ? { email: "u@example.invalid", planType: "plus" } : {}) }, requiresOpenaiAuth: true });
      case "turn/start":
        return this.startTurn(proc, params, reply);
      case "turn/steer":
        return this.steer(proc, params, reply);
      case "turn/interrupt": {
        reply({});
        const t = proc.activeTurn;
        if (t && t.id === params.turnId) {
          t.noteInterrupt();
          t.end("interrupted");
        }
        return;
      }
      case "thread/unsubscribe":
        return reply({ status: "unsubscribed" });
      case "thread/turns/list": {
        const th = this.threads.get(String(params.threadId ?? ""));
        if (!th) return reply(new RpcFail(`thread not found: ${String(params.threadId)}`));
        return reply({ data: th.turns.map((t) => ({ id: t.id, items: t.items, status: "completed", error: null })), nextCursor: null });
      }
      case "thread/compact/start":
        return reply({});
      default:
        return reply(new RpcFail(`假 app-server 没有 ${method}`));
    }
  }

  private statuses(proc: FakeDotProc, threadId: string): Record<string, unknown>[] {
    const th = this.threads.get(threadId);
    const out: Record<string, unknown>[] = [];
    if (th && !th.ephemeral && proc.threadId === threadId && proc.mcpStatus) {
      const s = proc.mcpStatus;
      out.push({ name: "opendots_dot", runtimeStatus: s.runtimeStatus, tools: Object.fromEntries(s.tools.map((t) => [t, { name: t }])), toolsError: s.toolsError });
    }
    const mine = isRecord(this.config.mcp_servers) ? Object.keys(this.config.mcp_servers) : [];
    for (const name of mine) out.push({ name, runtimeStatus: this.userServerStatus[name] ?? "disabled", tools: {}, toolsError: null });
    return out;
  }

  private openThread(proc: FakeDotProc, method: string, params: Record<string, unknown>, reply: (r: unknown) => void): void {
    let th: FakeThread;
    if (method === "thread/resume") {
      const id = String(params.threadId ?? "");
      const found = this.threads.get(id);
      if (!found) return reply(new RpcFail(`no rollout found for thread id ${id}`));
      th = found;
      th.developerInstructions = typeof params.developerInstructions === "string" ? params.developerInstructions : null;
    } else {
      const ephemeral = params.ephemeral === true;
      th = {
        id: ephemeral ? `thr-tmp-${++this.threadSeq}` : `thr-${++this.threadSeq}`,
        ephemeral,
        developerInstructions: typeof params.developerInstructions === "string" ? params.developerInstructions : null,
        turns: [],
      };
      this.threads.set(th.id, th);
    }
    const resp = {
      thread: { id: th.id },
      model: "gpt-5.5",
      cwd: params.cwd ?? null,
      sandbox: { type: "readOnly", networkAccess: false },
      activePermissionProfile: { id: "opendots_dot" },
      approvalPolicy: "untrusted",
      approvalsReviewer: "user",
    };
    if (th.ephemeral) return reply(resp);
    proc.threadId = th.id;
    const config = isRecord(params.config) ? params.config : {};
    const servers = isRecord(config.mcp_servers) ? config.mcp_servers : {};
    const dot = isRecord(servers.opendots_dot) ? servers.opendots_dot : null;
    const headers = dot && isRecord(dot.http_headers) ? dot.http_headers : {};
    const auth = typeof headers.Authorization === "string" ? headers.Authorization : null;
    proc.token = auth ? auth.replace(/^Bearer\s+/i, "") : null;
    // 先连上 /dot-mcp（真的 HTTP）再回开线程的结果：自检第一次查状态就看到连上了（真的 Codex 是先回、后台连）。
    this.track(
      this.connectMcp(proc, dot && typeof dot.url === "string" ? dot.url : null, auth).finally(() => reply(resp)),
    );
  }

  private async connectMcp(proc: FakeDotProc, url: string | null, auth: string | null): Promise<void> {
    const old = proc.mcp;
    proc.mcp = null;
    if (old) await old.close().catch(() => {});
    if (!url) {
      proc.mcpStatus = { runtimeStatus: "failed", tools: [], toolsError: "线程配置里没有 opendots_dot" };
      return;
    }
    const fetchRecorded = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      if (init && typeof init.body === "string") {
        try {
          const body = JSON.parse(init.body) as unknown;
          for (const m of Array.isArray(body) ? body : [body]) {
            if (isRecord(m) && typeof m.method === "string" && (typeof m.id === "number" || typeof m.id === "string")) {
              const params = isRecord(m.params) ? m.params : {};
              proc.mcpRpcs.push({ method: m.method, id: m.id, ...(typeof params.name === "string" ? { name: params.name } : {}) });
            }
          }
        } catch {
          // 不是 JSON
        }
      }
      return fetch(input, init);
    };
    const client = new Client({ name: "codex-mcp-client", version: FAKE_CODEX_VERSION });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: auth ? { Authorization: auth } : {} }, fetch: fetchRecorded }),
      );
      const tools = (await client.listTools()).tools.map((t) => t.name);
      proc.mcp = client;
      proc.mcpStatus = { runtimeStatus: "connected", tools, toolsError: null };
    } catch (e) {
      await client.close().catch(() => {});
      proc.mcpStatus = { runtimeStatus: "failed", tools: [], toolsError: String((e as Error).message ?? e) };
    }
  }

  private startTurn(proc: FakeDotProc, params: Record<string, unknown>, reply: (r: unknown) => void): void {
    const threadId = String(params.threadId ?? "");
    const th = this.threads.get(threadId);
    if (!th) return reply(new RpcFail(`thread not found: ${threadId}`));
    const id = `turn-${++this.turnSeq}`;
    const text = inputText(params.input);
    const msgId = this.itemId();
    th.turns.push({ id, items: [userMessageItem(msgId, text)] });
    const t = new FakeTurn(this, proc, threadId, id, text);
    if (!th.ephemeral) proc.activeTurn = t;
    this.turns.push(t);
    reply({ turn: { id, status: "inProgress", items: [], error: null } });
    proc.push({ method: "turn/started", params: { threadId, turn: { id, status: "inProgress", items: [], error: null } } });
    proc.push({ method: "item/completed", params: { threadId, turnId: id, item: userMessageItem(msgId, text) } });
    const script = th.ephemeral ? replyTurn("（临时线程的摘要）") : (this.scripts.shift() ?? this.defaultScript);
    // 脚本在这些帧都推出去之后才开始（下下拍）。
    this.track(
      new Promise<void>((resolve) => setImmediate(() => setImmediate(resolve))).then(async () => {
        this.bump();
        await script(t);
      }),
    );
  }

  private steer(proc: FakeDotProc, params: Record<string, unknown>, reply: (r: unknown) => void): void {
    const t = proc.activeTurn;
    if (!t || t.done || t.id !== params.expectedTurnId) return reply(new RpcFail("no active turn to steer"));
    reply({ turnId: t.id });
    if (this.steerMode === "drop") return;
    const text = inputText(params.input);
    const msgId = this.itemId();
    this.threads.get(t.threadId)?.turns.find((x) => x.id === t.id)?.items.push(userMessageItem(msgId, text));
    proc.push({ method: "item/completed", params: { threadId: t.threadId, turnId: t.id, item: userMessageItem(msgId, text) } });
  }
}

// ---------- 场景 ----------

/** 建场景：不建 API Dot，等条目 rt:codex 的 dotToolCheck 落库，插话合并窗口设成 0（不用推进时间）。 */
export async function codexDotScenario(h: FakeDotAppServer, opts: ScenarioOptions & { retryDelaysMs?: number[] } = {}): Promise<Scenario> {
  const { retryDelaysMs, app, ...rest } = opts;
  const clock = opts.clock instanceof ManualClock ? opts.clock : new ManualClock();
  const sc = await Scenario.create({ dots: [], ...rest, clock, app: { ...app, dotBrains: h.overrides(clock, retryDelaysMs) } });
  await waitToolCheck(sc);
  await sc.run("user", { type: "settings.update", payload: { patch: { executor: { steerMergeWindowMs: 0 } } } });
  return sc;
}

/** 重启（默认模拟崩溃），换上同一个假 app-server。 */
export async function restartCodex(sc: Scenario, h: FakeDotAppServer, opts: { crash?: boolean; retryDelaysMs?: number[]; beforeStart?: (dataDir: string) => void | Promise<void> } = {}): Promise<Scenario> {
  const clock = sc.clock ?? new ManualClock();
  return sc.restart({ crash: opts.crash ?? true, app: { dotBrains: h.overrides(clock, opts.retryDelaysMs) }, ...(opts.beforeStart ? { beforeStart: opts.beforeStart } : {}) });
}

export async function waitToolCheck(sc: Scenario): Promise<void> {
  await sc.waitFor("rt:codex 的 dotToolCheck", () => !!sc.app.store.get("agentRuntimes", CODEX_RUNTIME_ID)?.status.dotToolCheck);
}

/** 建一个大脑是 Codex 的 Dot（专业 Dot 绑定场景的项目），设成 sc.dotId。 */
export async function createCodexDot(sc: Scenario, input: { name?: string; role?: "chief" | "specialist"; budget?: Record<string, unknown> } = {}): Promise<string> {
  const role = input.role ?? "specialist";
  const r = (await sc.run("user", {
    type: "dot.create",
    payload: {
      name: input.name ?? "码点",
      charter: "帮你管项目",
      model: null,
      brain: { ...CODEX_BRAIN },
      projectIds: role === "chief" ? [] : [sc.projectId],
      role,
      ...(input.budget ? { budget: input.budget } : {}),
    },
  } as never)) as { dotId: string };
  if (role === "specialist" || !sc.dotId) sc.dotId = r.dotId;
  await sc.settle();
  return r.dotId;
}

/** 等假 app-server 和平台都停下来：脚本跑完、settle，再没有新动作为止。 */
export async function settleAll(sc: Scenario, h: FakeDotAppServer, rounds = 50): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    const before = h.ticks;
    const seq = sc.app.store.lastSequence();
    await h.idle();
    await sc.settle();
    await new Promise<void>((r) => setImmediate(r));
    if (h.ticks === before && sc.app.store.lastSequence() === seq) return;
  }
  throw new Error("假 app-server 和平台一直没有停下来");
}

/** 一个 Dot 当前会话。 */
export function currentSession(sc: Scenario, dotId = sc.dotId) {
  const dot = sc.get("dots", dotId);
  if (!dot.currentSessionId) throw new Error(`Dot ${dotId} 没有当前会话`);
  return sc.get("dotSessions", dot.currentSessionId);
}

/** 命令回执（command_receipts）里 Dot 的 MCP 调用的命令，按接受先后。 */
export function dotMcpReceipts(sc: Scenario): { commandId: string; commandType: string; status: string }[] {
  const rows = sc.app.db.raw
    .prepare("SELECT command_id, command_type, status FROM command_receipts WHERE command_id LIKE 'cmd:dot:%:mcp:%' ORDER BY accepted_at, rowid")
    .all() as { command_id: string; command_type: string; status: string }[];
  return rows.map((r) => ({ commandId: r.command_id, commandType: r.command_type, status: r.status }));
}
