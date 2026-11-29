// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 真实验收（e2e/real-m5-spend.ts）里和 Codex、Claude Code 的命令行打交道的部分：
// - 搬家前后的 Codex 线程：直接用平台的 Codex 驱动（createCodexDriver）开会话，只做 thread/start、thread/resume，
//   默认不发 turn/start（不调模型）；没有 turn 的线程 Codex 不写 rollout、之后恢复不了，所以要核对恢复时可以先做一小轮。
//   恢复时是新起的 app-server 进程（V14：同一个进程里线程还加载着时新 cwd 不生效）。
//   旁听 app-server 的标准输出，取 thread/start、thread/resume 的响应里的 cwd。进程只结束这里自己起的。
// - codex mcp list --json：只留我们那一条（你 config.toml 里别的服务不进报告）。
// - codex exec：一次。标准输入不给（不然它等标准输入），--json 的事件只留工具调用和最后一条回复。
// - Claude Code 的 mcp add / list / get：临时的 HOME 和 CLAUDE_CONFIG_DIR，不调模型（不用 -p）。
// 一律用异步的 spawn：MCP 小程序要连本进程里的平台 HTTP 服务，spawnSync 会卡住事件循环、谁也等不到谁。
import { spawn, type ChildProcess } from "node:child_process";
import { createCodexDriver } from "@opendots/adapter-codex";
import type { ManagedChild, OpenSessionInput, ProcessManager, SpawnSpec } from "@opendots/contracts";
import { clip, oneLine } from "./spend-checks.ts";

// ---------------- 一个子进程 ----------------

export interface ProcResult {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  ms: number;
  timedOut: boolean;
  error: string | null;
}

/** 跑一个命令到结束：超时或中断时先 SIGTERM，5 秒后还在就 SIGKILL。只结束自己起的这一个。 */
export function runProcess(command: string, args: readonly string[], o: { env: Record<string, string>; cwd?: string; timeoutMs: number; signal?: AbortSignal; maxOutput?: number }): Promise<ProcResult> {
  const t0 = Date.now();
  const max = o.maxOutput ?? 8 * 1024 * 1024;
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(command, [...args], { env: o.env, cwd: o.cwd, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      resolve({ code: null, signal: null, stdout: "", stderr: "", ms: 0, timedOut: false, error: (e as Error).message });
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let error: string | null = null;
    child.stdout!.setEncoding("utf8");
    child.stderr!.setEncoding("utf8");
    child.stdout!.on("data", (c: string) => {
      if (stdout.length < max) stdout += c;
    });
    child.stderr!.on("data", (c: string) => {
      if (stderr.length < max) stderr += c;
    });
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const stop = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      killTimer ??= setTimeout(() => child.kill("SIGKILL"), 5000);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, o.timeoutMs);
    const onAbort = () => stop();
    o.signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (e) => {
      error = e.message;
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      o.signal?.removeEventListener("abort", onAbort);
      resolve({ code, signal, stdout, stderr, ms: Date.now() - t0, timedOut, error });
    });
  });
}

// ---------------- 直接开 Codex 线程 ----------------

/** 最小的进程管理器：照 spec 起子进程，记下每个进程标准输出的每一行（JSON-RPC），只结束自己起的。 */
class TapProcesses implements ProcessManager {
  readonly lines = new Map<string, string[]>();
  private readonly kids = new Map<string, ChildProcess>();
  private n = 0;
  async spawn(spec: SpawnSpec): Promise<ManagedChild> {
    const cp = spawn(spec.command, spec.args, { cwd: spec.cwd, env: spec.env, stdio: ["pipe", "pipe", "pipe"] });
    const id = `m5p${++this.n}`;
    this.kids.set(id, cp);
    const lines: string[] = [];
    this.lines.set(id, lines);
    let buf = "";
    cp.stdout!.setEncoding("utf8");
    cp.stderr!.setEncoding("utf8");
    cp.stdout!.on("data", (c: string) => {
      buf += c;
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        lines.push(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    const exited = new Promise<{ code: number | null; signal: string | null }>((r) => cp.once("exit", (code, signal) => r({ code, signal })));
    cp.on("error", () => {});
    return {
      processId: id,
      pid: cp.pid ?? 0,
      write: (d: string) => void cp.stdin!.write(d),
      closeStdin: () => void cp.stdin!.end(),
      onStdout: (l: (c: string) => void) => void cp.stdout!.on("data", l),
      onStderr: (l: (c: string) => void) => void cp.stderr!.on("data", l),
      exited,
    };
  }
  async terminate(id: string): Promise<void> {
    const cp = this.kids.get(id);
    if (!cp || cp.exitCode !== null || cp.signalCode !== null) return;
    const gone = new Promise((r) => cp.once("exit", r));
    cp.kill("SIGTERM");
    const t = setTimeout(() => cp.kill("SIGKILL"), 5000);
    await gone;
    clearTimeout(t);
  }
  async terminateAll(): Promise<void> {
    await Promise.all([...this.kids.keys()].map((id) => this.terminate(id)));
  }
}

export interface CodexThreadResult {
  ok: boolean;
  method: "thread/start" | "thread/resume";
  threadId: string | null;
  /** 响应里的 cwd（app-server 认的工作目录）。 */
  cwd: string | null;
  /** 响应里的模型提供方、沙箱（只记形状）。 */
  modelProvider: string | null;
  sandbox: unknown;
  ms: number;
  /** 开线程后做的那一轮（只在 turnText 给了时）：没有 turn 的线程 Codex 不写 rollout，之后恢复不了。 */
  turn: { status: string | null; failure: string | null; ms: number } | null;
  error: string | null;
  stderrTail: string | null;
}

export interface CodexThreadOptions {
  codexBin: string;
  /** CODEX_HOME（真跑：你的 ~/.codex；干跑：临时目录）。 */
  codexHome: string;
  /** app-server 的基础环境（codexBaseEnv 算好的：PATH、HOME、LANG、代理变量）。 */
  baseEnv: Record<string, string>;
  cwd: string;
  agentId: string;
  resume: string | null;
  /** 开好线程后发这一轮（调一次模型：干跑是假的 Responses，真跑是你的 ChatGPT 额度）；null 不发。 */
  turnText?: string | null;
  turnTimeoutMs?: number;
  /** 会话的环境变量（OpenSessionInput.env；干跑：假 Responses 的"密钥"，codexBaseEnv 不传它）。 */
  sessionEnv?: Record<string, string>;
  log?: (level: "debug" | "warn" | "error", msg: string, data?: unknown) => void;
}

/** 一次 thread/start 或 thread/resume（只读、不联网的档位；给了 turnText 才发一轮），然后关掉会话、结束进程。 */
export async function codexThread(o: CodexThreadOptions): Promise<CodexThreadResult> {
  const pm = new TapProcesses();
  const method = o.resume ? "thread/resume" : "thread/start";
  const t0 = Date.now();
  const driver = createCodexDriver({
    machine: { kind: "local" },
    processManager: pm,
    codexBinary: o.codexBin,
    codexHome: o.codexHome,
    platform: process.platform,
    windowsSandbox: null,
    baseEnv: o.baseEnv,
    ...(o.log
      ? { logger: { debug: (m: string, d?: unknown) => o.log!("debug", `[codex] ${m}`, d), warn: (m: string, d?: unknown) => o.log!("warn", `[codex] ${m}`, d), error: (m: string, d?: unknown) => o.log!("error", `[codex] ${m}`, d) } }
      : {}),
    openTimeoutMs: 90_000,
  });
  const input: OpenSessionInput = {
    agentId: o.agentId,
    generation: 1,
    cwd: o.cwd,
    model: null,
    reasoningEffort: null,
    preset: "read_only",
    network: false,
    env: o.sessionEnv ?? {},
    denyRead: [],
    developerInstructions: "OpenDots 里程碑 5 验收：只开线程、不发消息。",
    mcpServers: [],
    resume: o.resume ? { nativeThreadId: o.resume } : null,
  };
  let stderrTail: string | null = null;
  try {
    const session = await driver.openSession(input);
    const threadId = session.nativeThreadId;
    // 从旁听到的标准输出里找这次的响应：result.thread.id 是这个线程的那一条
    let resp: Record<string, unknown> | null = null;
    for (const lines of pm.lines.values()) {
      for (const l of lines) {
        let j: { id?: unknown; result?: Record<string, unknown> };
        try {
          j = JSON.parse(l) as typeof j;
        } catch {
          continue;
        }
        const th = j.result?.thread as { id?: unknown } | undefined;
        if (j.id !== undefined && th && th.id === threadId) resp = j.result!;
      }
    }
    let turn: CodexThreadResult["turn"] = null;
    if (o.turnText) {
      const t1 = Date.now();
      const turnId = `m5-thread-turn-${t1}`;
      const done = new Promise<{ status: string; failure: string | null }>((res) =>
        session.onEvent((ev) => {
          if (ev.type === "turn.terminal" && ev.turnId === turnId) res({ status: ev.status, failure: ev.failure ? `${ev.failure.kind}: ${ev.failure.message}` : null });
        }),
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<{ status: string; failure: string | null }>((res) => (timer = setTimeout(() => res({ status: "timeout", failure: null }), o.turnTimeoutMs ?? 120_000)));
      try {
        await session.startTurn({ turnId, text: o.turnText });
        const r = await Promise.race([done, timeout]);
        turn = { status: r.status, failure: r.failure ? clip(r.failure, 600) : null, ms: Date.now() - t1 };
      } catch (e) {
        turn = { status: "error", failure: clip((e as Error).message, 600), ms: Date.now() - t1 };
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    await session.close().catch(() => {});
    const cwd = typeof resp?.cwd === "string" ? resp.cwd : typeof (resp?.thread as { cwd?: unknown } | undefined)?.cwd === "string" ? ((resp!.thread as { cwd: string }).cwd) : null;
    return {
      ok: true,
      method,
      threadId,
      cwd,
      modelProvider: typeof resp?.modelProvider === "string" ? resp.modelProvider : null,
      sandbox: resp?.sandbox ?? null,
      ms: Date.now() - t0,
      turn,
      error: null,
      stderrTail,
    };
  } catch (e) {
    const err = e as Error & { stderr?: string };
    stderrTail = typeof err.stderr === "string" ? clip(err.stderr.slice(-1500), 1500) : null;
    return { ok: false, method, threadId: null, cwd: null, modelProvider: null, sandbox: null, ms: Date.now() - t0, turn: null, error: err.message, stderrTail };
  } finally {
    await pm.terminateAll();
  }
}

// ---------------- codex mcp list ----------------

export interface CodexMcpListResult {
  code: number | null;
  ms: number;
  /** 只有我们那一条（command、args、enabled、approval）；别的服务只数个数。 */
  entry: { name: string; enabled: unknown; command: unknown; args: unknown; transport: unknown } | null;
  otherServers: number;
  error: string | null;
}

export async function codexMcpList(o: { bin: string; env: Record<string, string>; overrides: readonly string[]; name: string; timeoutMs: number; signal?: AbortSignal }): Promise<CodexMcpListResult> {
  const args = ["mcp", "list", "--json", ...o.overrides.flatMap((c) => ["-c", c])];
  const r = await runProcess(o.bin, args, { env: o.env, timeoutMs: o.timeoutMs, ...(o.signal ? { signal: o.signal } : {}) });
  let list: unknown;
  try {
    list = JSON.parse(r.stdout);
  } catch {
    return { code: r.code, ms: r.ms, entry: null, otherServers: 0, error: r.error ?? `输出不是 JSON（退出码 ${r.code}）：${oneLine(r.stderr.slice(-600), 600)}` };
  }
  const items = Array.isArray(list) ? (list as Record<string, unknown>[]) : [];
  const mine = items.find((x) => x.name === o.name) ?? null;
  const tr = (mine?.transport ?? null) as { type?: unknown; command?: unknown; args?: unknown } | null;
  return {
    code: r.code,
    ms: r.ms,
    entry: mine ? { name: o.name, enabled: mine.enabled, command: tr?.command ?? null, args: tr?.args ?? null, transport: tr?.type ?? null } : null,
    otherServers: items.filter((x) => x.name !== o.name).length,
    error: r.code === 0 ? null : oneLine(r.stderr.slice(-600), 600),
  };
}

// ---------------- codex exec ----------------

export interface McpCallRecord {
  server: string | null;
  tool: string | null;
  status: string | null;
  error: string | null;
  arguments: unknown;
  result: string | null;
}

export interface CodexExecResult {
  code: number | null;
  signal: string | null;
  ms: number;
  timedOut: boolean;
  /** 事件种类和条数。 */
  eventTypes: Record<string, number>;
  mcpCalls: McpCallRecord[];
  /** 别的条目（命令、文件改动……）的种类，模型不该跑命令。 */
  otherItems: string[];
  lastMessage: string | null;
  usage: unknown;
  errors: string[];
  stderrTail: string;
}

/** 跑一次 codex exec。args 是 exec 后面、提示词前面的全部参数。 */
export async function codexExec(o: { bin: string; env: Record<string, string>; args: readonly string[]; prompt: string; timeoutMs: number; signal?: AbortSignal }): Promise<CodexExecResult> {
  const r = await runProcess(o.bin, ["exec", ...o.args, o.prompt], { env: o.env, timeoutMs: o.timeoutMs, ...(o.signal ? { signal: o.signal } : {}) });
  const eventTypes: Record<string, number> = {};
  const mcpCalls: McpCallRecord[] = [];
  const otherItems: string[] = [];
  const errors: string[] = [];
  let lastMessage: string | null = null;
  let usage: unknown = null;
  for (const line of r.stdout.split("\n")) {
    if (!line.trim()) continue;
    let ev: { type?: string; item?: Record<string, unknown>; usage?: unknown; message?: unknown; error?: { message?: unknown } };
    try {
      ev = JSON.parse(line) as typeof ev;
    } catch {
      continue;
    }
    const t = String(ev.type ?? "?");
    eventTypes[t] = (eventTypes[t] ?? 0) + 1;
    if (t === "item.completed" && ev.item) {
      const it = ev.item;
      if (it.type === "mcp_tool_call") {
        const res = it.result as { content?: { text?: unknown }[] } | null;
        mcpCalls.push({
          server: typeof it.server === "string" ? it.server : null,
          tool: typeof it.tool === "string" ? it.tool : null,
          status: typeof it.status === "string" ? it.status : null,
          error: (it.error as { message?: unknown } | null)?.message ? String((it.error as { message: unknown }).message) : null,
          arguments: it.arguments ?? null,
          result: res?.content ? clip(res.content.map((c) => String(c.text ?? "")).join("\n"), 600) : null,
        });
      } else if (it.type === "agent_message") lastMessage = typeof it.text === "string" ? it.text : lastMessage;
      else if (it.type !== "reasoning") otherItems.push(String(it.type));
    }
    if (t === "turn.completed") usage = ev.usage ?? null;
    if (t === "error" || t === "turn.failed") errors.push(clip(String(ev.message ?? ev.error?.message ?? line), 500));
  }
  return {
    code: r.code,
    signal: r.signal,
    ms: r.ms,
    timedOut: r.timedOut,
    eventTypes,
    mcpCalls,
    otherItems,
    lastMessage: lastMessage === null ? null : clip(lastMessage, 2000),
    usage,
    errors,
    stderrTail: clip(r.stderr.slice(-1500), 1500),
  };
}

// ---------------- Claude Code（不调模型） ----------------

export interface ClaudeMcpResult {
  version: string | null;
  add: { code: number | null; out: string };
  list: { code: number | null; line: string | null; out: string };
  get: { code: number | null; status: string | null; out: string };
  connected: boolean;
  error: string | null;
}

/** 照 pair 打印的 claude mcp add 加上（临时的配置目录），再 mcp list、mcp get 看健康检查。 */
export async function claudeMcp(o: { bin: string; env: Record<string, string>; removeArgv: readonly string[]; addArgv: readonly string[]; name: string; timeoutMs: number; signal?: AbortSignal }): Promise<ClaudeMcpResult> {
  const run = (args: readonly string[]) => runProcess(o.bin, args, { env: o.env, timeoutMs: o.timeoutMs, ...(o.signal ? { signal: o.signal } : {}) });
  const v = await run(["--version"]);
  const version = v.code === 0 ? oneLine(v.stdout, 100) : null;
  if (version === null) {
    return { version: null, add: { code: null, out: "" }, list: { code: null, line: null, out: "" }, get: { code: null, status: null, out: "" }, connected: false, error: `claude --version 失败：${oneLine(v.error ?? v.stderr, 400)}` };
  }
  // 重新配对时先删（这里是新的配置目录，删不掉是正常的）
  await run(o.removeArgv);
  const a = await run(o.addArgv);
  const l = await run(["mcp", "list"]);
  const g = await run(["mcp", "get", o.name]);
  const line = l.stdout.split("\n").find((x) => x.startsWith(`${o.name}:`)) ?? null;
  const status = /Status:\s*(.+)/.exec(g.stdout)?.[1]?.trim() ?? null;
  const connected = !!line && /connected/i.test(line) && !/fail|error/i.test(line);
  return {
    version,
    add: { code: a.code, out: oneLine(`${a.stdout}\n${a.stderr}`, 600) },
    list: { code: l.code, line: line ? oneLine(line, 400) : null, out: oneLine(`${l.stdout}\n${l.stderr}`, 600) },
    get: { code: g.code, status, out: oneLine(g.stdout, 800) },
    connected,
    error: a.code === 0 ? null : `claude mcp add 失败：${oneLine(a.stderr || a.stdout, 400)}`,
  };
}
