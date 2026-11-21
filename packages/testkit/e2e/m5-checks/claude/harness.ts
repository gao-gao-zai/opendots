// SPDX-License-Identifier: MIT
// 里程碑 5"0 核对"的 Claude 部分（m5-spec 12.3、17.1）：公共部分。
// - 许可证：loadSdk 在进程内 import 闭源的 Claude Agent SDK，所以本文件、调 loadSdk 的核对脚本和它们用到的
//   fake-anthropic.ts、fake-mcp.ts 和 claude-runner 一样按 MIT（D-39、D-83、D-263），只能 import Node 内置模块、
//   claude-runner 和本目录里 MIT 的文件，不能 import GPL 的代码（scripts/package/lib/spdx.test.ts 查）。
//   不加载 SDK 的（check-v16-mcp-add.ts、要 import adapter-acp 的 check-v33-dsh-user-mcp.ts、几个测试文件）仍是 GPL。
// - 真 SDK（`@anthropic-ai/claude-agent-sdk` 0.3.326）和它自带的 `claude` 2.1.326 从 OPENDOTS_CLAUDE_SDK_DIR
//   （默认 /tmp/m5chk-claude-sdk，`npm install --prefix` 的目录）运行时动态 import，不进仓库、不进锁文件。
// - 模型请求一律打到本机的假 Anthropic 接口（fake-anthropic.ts），密钥是假的；HOME、CLAUDE_CONFIG_DIR、TMPDIR
//   都在 /tmp/m5chk-claude-run/<名字>/ 下；四个关流量的环境变量一直带着。
// - 每个核对脚本开头调 assertOffline()：只有回环网卡（unshare -rn 的网络命名空间）才往下跑。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ALWAYS_DISALLOWED_TOOLS } from "../../../../claude-runner/src/options.ts";

export const TESTED_SDK_VERSION = "0.3.326";
export const TESTED_CLI_VERSION = "2.1.326";
export const SDK_DIR = path.resolve(process.env.OPENDOTS_CLAUDE_SDK_DIR ?? "/tmp/m5chk-claude-sdk");
export const RUN_ROOT = "/tmp/m5chk-claude-run";
export const OUT_ROOT = process.env.M5CHK_CLAUDE_OUT ?? "/tmp/m5chk-claude-out";
export const FAKE_KEY = "sk-fake-m5chk-not-a-real-key";
export const DOT_SERVER = "opendots_dot";
export const BASE_PATH = "/usr/local/bin:/usr/bin:/bin";

/** 关掉对外流量（m5-spec 12.3）。 */
export const NO_TRAFFIC_ENV: Readonly<Record<string, string>> = {
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  DISABLE_TELEMETRY: "1",
  DISABLE_ERROR_REPORTING: "1",
  DISABLE_AUTOUPDATER: "1",
};

/** 2.1.326 不设 canUseTool、不挂 MCP 时 init 列出的 22 个自带工具（claude 验证 4.1，V17 里再核对一遍）。 */
export const BUILTIN_TOOLS_2_1_326 = [
  "Task",
  "Bash",
  "Read",
  "Edit",
  "Write",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
  "ToolSearch",
  "Skill",
  "CronCreate",
  "CronDelete",
  "CronList",
  "ScheduleWakeup",
  "Monitor",
  "Workflow",
  "SendMessage",
  "ListAgents",
  "TaskStop",
  "EnterWorktree",
  "ExitWorktree",
  "ReportFindings",
] as const;

/** Dot 模式的第二层保险（m5-spec 4.3）：22 个自带工具加 D-273 的 12 个（去重后 24 个），照 spec 原样，不多加。 */
export const DOT_DISALLOWED_TOOLS: string[] = [...new Set<string>([...BUILTIN_TOOLS_2_1_326, ...ALWAYS_DISALLOWED_TOOLS])];

export function sdkEntry(dir: string = SDK_DIR): string | null {
  const p = path.join(dir, "node_modules", "@anthropic-ai", "claude-agent-sdk", "sdk.mjs");
  return fs.existsSync(p) ? p : null;
}

export function sdkVersion(dir: string = SDK_DIR): string | null {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, "node_modules", "@anthropic-ai", "claude-agent-sdk", "package.json"), "utf8")) as { version?: string };
    return j.version ?? null;
  } catch {
    return null;
  }
}

export function bundledCli(dir: string = SDK_DIR): string | null {
  const p = path.join(dir, "node_modules", "@anthropic-ai", `claude-agent-sdk-${process.platform}-${process.arch}`, "claude");
  return fs.existsSync(p) ? p : null;
}

/** 只有回环网卡时才往下跑（unshare -rn 里）。 */
export function assertOffline(): void {
  const names = Object.keys(os.networkInterfaces());
  const extra = names.filter((n) => n !== "lo");
  if (extra.length) throw new Error(`refusing to run: not in an isolated network namespace (interfaces: ${names.join(", ")})`);
}

/** 只删 /tmp/m5chk-* 下面的东西。 */
export function safeRm(p: string): void {
  const r = path.resolve(p);
  if (!r.startsWith("/tmp/m5chk-")) throw new Error(`refusing to delete ${r}`);
  fs.rmSync(r, { recursive: true, force: true });
}

export interface RunDirs {
  name: string;
  dir: string;
  home: string;
  config: string;
  work: string;
  tmp: string;
}

export function makeRun(name: string, { keep = false }: { keep?: boolean } = {}): RunDirs {
  const dir = path.join(RUN_ROOT, name);
  if (!keep) safeRm(dir);
  const d: RunDirs = { name, dir, home: path.join(dir, "home"), config: path.join(dir, "config"), work: path.join(dir, "work"), tmp: path.join(dir, "tmp") };
  for (const x of [d.home, d.config, d.work, d.tmp]) fs.mkdirSync(x, { recursive: true });
  return d;
}

/** claude 进程的环境，从零拼（SDK 的 env 是整个替换）。 */
export function baseEnv(run: RunDirs, apiUrl: string, extra: Record<string, string | undefined> = {}): Record<string, string> {
  const env: Record<string, string> = {
    PATH: BASE_PATH,
    HOME: run.home,
    LANG: "C.UTF-8",
    TMPDIR: run.tmp,
    SHELL: "/bin/bash",
    CLAUDE_CONFIG_DIR: run.config,
    ANTHROPIC_API_KEY: FAKE_KEY,
    ANTHROPIC_BASE_URL: apiUrl,
    CLAUDE_AGENT_SDK_CLIENT_APP: "opendots-m5chk/0",
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
    ...NO_TRAFFIC_ENV,
  };
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

export type Json = Record<string, unknown>;

export interface DotOptionsInput {
  run: RunDirs;
  apiUrl: string;
  mcp?: { url: string; token: string; tools: string[]; timeoutMs?: number } | null;
  systemPrompt?: string;
  hooks?: Json;
  sessionId?: string;
  resume?: string;
  /** CLAUDE_CODE_PROMPT_CACHE_TTL 的值；null 不设。 */
  cacheTtl?: string | null;
  env?: Record<string, string | undefined>;
  model?: string;
  extra?: Json;
}

export const DOT_SYSTEM_PROMPT = "You are an OpenDots Dot (offline check). Act only through the OpenDots MCP tools.";

/** m5-spec 4.3 的 Dot 模式 query 参数。 */
export function dotOptions(i: DotOptionsInput): Json {
  const env = baseEnv(i.run, i.apiUrl, {
    CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: "1",
    ENABLE_TOOL_SEARCH: "false",
    ...(i.cacheTtl === null ? {} : { CLAUDE_CODE_PROMPT_CACHE_TTL: i.cacheTtl ?? "1h" }),
    ...(i.env ?? {}),
  });
  const opts: Json = {
    cwd: i.run.work,
    env,
    pathToClaudeCodeExecutable: bundledCli(),
    settingSources: [],
    strictMcpConfig: true,
    includePartialMessages: true,
    tools: [],
    permissionMode: "dontAsk",
    allowedTools: (i.mcp?.tools ?? []).map((t) => `mcp__${DOT_SERVER}__${t}`),
    disallowedTools: DOT_DISALLOWED_TOOLS,
    systemPrompt: i.systemPrompt ?? DOT_SYSTEM_PROMPT,
    settings: { autoMemoryEnabled: false },
    skills: [],
    model: i.model ?? "claude-sonnet-5-5",
  };
  if (i.mcp) {
    opts.mcpServers = {
      [DOT_SERVER]: { type: "http", url: i.mcp.url, headers: { Authorization: `Bearer ${i.mcp.token}` }, alwaysLoad: true, ...(i.mcp.timeoutMs ? { timeout: i.mcp.timeoutMs } : {}) },
    };
    opts.mcpServersDelivery = "initialize";
  }
  if (i.hooks) opts.hooks = i.hooks;
  if (i.resume) opts.resume = i.resume;
  else if (i.sessionId) opts.sessionId = i.sessionId;
  return { ...opts, ...(i.extra ?? {}) };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type SdkModule = { query: (a: { prompt: unknown; options: Json }) => any };

export async function loadSdk(): Promise<SdkModule> {
  const entry = sdkEntry();
  if (!entry) throw new Error(`SDK not found under ${SDK_DIR}`);
  return (await import(pathToFileURL(entry).href)) as SdkModule;
}

export interface UserMsgExtra {
  uuid?: string;
  priority?: "now" | "next" | "later";
  client_composed?: true;
  shouldQuery?: boolean;
}

export function userMsg(text: string, extra: UserMsgExtra = {}): Json {
  return { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null, ...extra };
}

/** 流式输入队列。 */
export class InputQueue implements AsyncIterable<Json> {
  private items: Json[] = [];
  private wake: (() => void) | null = null;
  private closed = false;
  push(m: Json): void {
    this.items.push(m);
    this.wake?.();
  }
  close(): void {
    this.closed = true;
    this.wake?.();
  }
  async *[Symbol.asyncIterator](): AsyncIterator<Json> {
    for (;;) {
      while (this.items.length) yield this.items.shift()!;
      if (this.closed) return;
      await new Promise<void>((r) => (this.wake = r));
      this.wake = null;
    }
  }
}

export type SdkMsg = Json & { type: string; subtype?: string; dt: number };

/** 一个 query：收消息、等消息、记日志。 */
export class Session {
  readonly input = new InputQueue();
  readonly msgs: SdkMsg[] = [];
  readonly stderr: string[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly q: any;
  readonly t0 = Date.now();
  private waiters: { pred: (m: SdkMsg) => boolean; resolve: (m: SdkMsg | null) => void }[] = [];
  done = false;
  error: unknown = null;
  private pump: Promise<void>;
  private logFile: string;

  constructor(sdk: SdkModule, options: Json, logFile: string) {
    this.logFile = logFile;
    this.q = sdk.query({ prompt: this.input, options: { ...options, stderr: (d: string) => this.stderr.push(d) } });
    this.pump = (async () => {
      try {
        for await (const m of this.q as AsyncIterable<Json>) {
          const rec = { dt: Date.now() - this.t0, ...m } as SdkMsg;
          this.msgs.push(rec);
          fs.appendFileSync(logFile, `${JSON.stringify(rec)}\n`);
          for (const w of [...this.waiters]) {
            if (!w.pred(rec)) continue;
            this.waiters.splice(this.waiters.indexOf(w), 1);
            w.resolve(rec);
          }
        }
      } catch (e) {
        this.error = e;
        fs.appendFileSync(logFile, `${JSON.stringify({ pumpError: String((e as Error)?.stack ?? e) })}\n`);
      } finally {
        this.done = true;
        for (const w of this.waiters.splice(0)) w.resolve(null);
      }
    })();
  }

  push(text: string, extra: UserMsgExtra = {}): void {
    this.input.push(userMsg(text, extra));
  }

  waitFor(pred: (m: SdkMsg) => boolean, ms = 60_000, label = "message", since = 0): Promise<SdkMsg | null> {
    const hit = this.msgs.slice(since).find(pred);
    if (hit) return Promise.resolve(hit);
    if (this.done) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const w = {
        pred: (m: SdkMsg) => this.msgs.indexOf(m) >= since && pred(m),
        resolve: (m: SdkMsg | null) => {
          clearTimeout(timer);
          resolve(m);
        },
      };
      const timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(w), 1);
        reject(new Error(`timeout waiting for ${label} after ${ms}ms; stderr tail: ${this.stderr.join("").slice(-1500)}`));
      }, ms);
      this.waiters.push(w);
    });
  }

  results(): SdkMsg[] {
    return this.msgs.filter((m) => m.type === "result");
  }

  inits(): SdkMsg[] {
    return this.msgs.filter((m) => m.type === "system" && m.subtype === "init");
  }

  /** 等第 n 个 result（从 1 数）。 */
  async waitResult(n: number, ms = 90_000): Promise<SdkMsg> {
    await this.waitFor(() => this.results().length >= n, ms, `result #${n}`);
    const r = this.results()[n - 1];
    if (!r) throw new Error(`query ended before result #${n}; error=${String(this.error)} stderr=${this.stderr.join("").slice(-1500)}`);
    return r;
  }

  async close(): Promise<void> {
    this.input.close();
    try {
      this.q.close();
    } catch {
      // 已经关了
    }
    await Promise.race([this.pump, new Promise((r) => setTimeout(r, 10_000))]);
    fs.writeFileSync(`${this.logFile}.stderr.txt`, this.stderr.join(""));
  }
}

export function writeJsonl(file: string, rows: unknown[]): void {
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

/** 结果写进 OUT_ROOT/<名字>.json，并在标准输出的最后一行打出来（给 *.offline.test.ts 读）。 */
export function emitResult(name: string, result: unknown): void {
  fs.mkdirSync(OUT_ROOT, { recursive: true });
  fs.writeFileSync(path.join(OUT_ROOT, `${name}.json`), JSON.stringify(result, null, 2));
  process.stdout.write(`\nM5CHK-RESULT ${JSON.stringify(result)}\n`);
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 请求里 tools 的名字。 */
export function toolNames(body: { tools?: { name?: string }[] } | null | undefined): string[] {
  return (body?.tools ?? []).map((t) => String(t.name));
}

/** 整个请求的文字（system、所有消息），找字符串用。 */
export function bodyText(body: unknown): string {
  return JSON.stringify(body ?? null);
}

/** 跑一个核对脚本的 main：先查网络，再跑，出错时也写结果。 */
export async function runCheck(name: string, fn: () => Promise<unknown>): Promise<void> {
  assertOffline();
  try {
    const r = await fn();
    emitResult(name, { ok: true, ...(r as object) });
    process.exit(0);
  } catch (e) {
    emitResult(name, { ok: false, error: String((e as Error)?.stack ?? e) });
    process.exit(1);
  }
}
