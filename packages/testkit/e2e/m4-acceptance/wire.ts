// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 4 验收：记下平台和 ACP 智能体之间的标准输入输出（acp 验证第 8 节那几个问题要看原始的协议帧）。
// 包一层平台自己的进程管理器（createProcessManager）：进程照样由它起、登记、结束，这里只是旁听每一行 JSON-RPC，
// 存一份精简过的摘要（方法、工具调用的 title、rawInput 的字段和截短的值、结果文本、结束原因、错误）。
// 会话请求里 MCP 的请求头（带汇报服务的令牌）不记；环境变量只记几个名字和布尔值，不记值。
// 另外在每次起 dsh 的 Agent 进程之前（平台已经写好 $DSH_HOME/AGENTS.md），往 AGENTS.md 末尾加一行标记指令，
// 看开发者指令有没有进模型的上下文（acp 验证第 8 节第 10 题）。
import { appendFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import type { ManagedChild, SpawnSpec } from "@opendots/contracts";
import type { PlatformProcessManager, ProcessManagerDeps } from "@opendots/server";

export type WireDir = "to_agent" | "from_agent";

export interface WireEntry {
  at: string;
  /** 从旁听开始算的毫秒数。 */
  ms: number;
  processId: string;
  owner: string;
  agentId: string | null;
  generation: number;
  dir: WireDir;
  kind: "request" | "response" | "notification" | "unparsed";
  id?: string | number;
  method?: string;
  summary: Record<string, unknown>;
}

export interface SpawnRecord {
  at: string;
  processId: string | null;
  owner: string;
  ownerId: string;
  agentId: string | null;
  generation: number;
  command: string;
  args: string[];
  cwd: string;
  envKeys: string[];
  /** 几个和 dsh、代理有关的环境变量（值只记形状）。 */
  env: Record<string, string | boolean | null>;
  /** 平台写的 AGENTS.md（加标记之前）。 */
  agentsMd: string | null;
  canaryAppended: boolean;
  error?: string;
}

export interface WireTapOptions {
  /** 每一行摘要写进这个文件（JSON Lines），不给就只在内存里。 */
  file?: string;
  /** 写文件之前过一遍（去掉密钥原文）。 */
  scrub?: (s: string) => string;
  /** 给 dsh 的 Agent 进程加的标记指令（一行）；null 不加。 */
  canaryLine?: string | null;
  /** 真密钥：只用来核对环境变量里没有它，不记。 */
  secret?: () => string | null;
}

const clipStr = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…(${s.length})` : s);

/** 对象里的字符串都截短（rawInput 这种）。 */
export function clipDeep(v: unknown, n = 300, depth = 0): unknown {
  if (typeof v === "string") return clipStr(v, n);
  if (depth > 5) return "…";
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => clipDeep(x, n, depth + 1));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, clipDeep(x, n, depth + 1)]));
  return v;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** 内容块数组里的文字。 */
export function contentText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const c of content) {
    if (!isRecord(c)) continue;
    if (c.type === "content" && isRecord(c.content) && typeof c.content.text === "string") parts.push(c.content.text);
    else if (c.type === "text" && typeof c.text === "string") parts.push(c.text);
    else if (c.type === "diff" && typeof c.path === "string") parts.push(`[diff ${c.path}]`);
    else if (c.type === "terminal") parts.push(`[terminal ${String(c.terminalId)}]`);
  }
  return parts.join("\n");
}

function summarizeUpdate(u: unknown): Record<string, unknown> {
  if (!isRecord(u)) return { update: typeof u };
  const out: Record<string, unknown> = { type: u.sessionUpdate };
  for (const k of ["toolCallId", "title", "kind", "status", "messageId", "used", "size"]) if (u[k] !== undefined) out[k] = u[k];
  if (u.rawInput !== undefined) {
    out.rawInputKeys = isRecord(u.rawInput) ? Object.keys(u.rawInput) : typeof u.rawInput;
    out.rawInput = clipDeep(u.rawInput, 400);
  }
  if (u.rawOutput !== undefined) out.rawOutput = clipDeep(u.rawOutput, 400);
  if (u.content !== undefined) {
    if (Array.isArray(u.content)) {
      out.contentTypes = u.content.map((c) => (isRecord(c) ? c.type : typeof c));
      out.text = clipStr(contentText(u.content), 1200);
    } else if (isRecord(u.content) && typeof u.content.text === "string") {
      out.textLen = u.content.text.length;
      out.text = clipStr(u.content.text, 400);
    }
  }
  if (u.locations !== undefined) out.locations = clipDeep(u.locations, 200);
  if (u.cost !== undefined) out.cost = u.cost;
  if (u.configOptions !== undefined) out.configOptions = configSummary(u.configOptions);
  return out;
}

function configSummary(opts: unknown): unknown {
  if (!Array.isArray(opts)) return opts === undefined ? undefined : typeof opts;
  return opts.filter(isRecord).map((o) => ({ id: o.id, category: o.category, currentValue: o.currentValue, options: Array.isArray(o.options) ? o.options.length : null }));
}

function mcpSummary(servers: unknown): unknown {
  if (!Array.isArray(servers)) return servers === undefined ? undefined : typeof servers;
  // 请求头里有汇报服务的令牌：只记名字和类型
  return servers.filter(isRecord).map((s) => ({ name: s.name, type: s.type ?? "stdio", headers: Array.isArray(s.headers) ? s.headers.length : 0 }));
}

function summarizeParams(method: string, p: unknown): Record<string, unknown> {
  if (!isRecord(p)) return {};
  switch (method) {
    case "initialize":
      return { protocolVersion: p.protocolVersion, clientInfo: p.clientInfo ?? null };
    case "session/new":
      return { cwd: p.cwd, mcpServers: mcpSummary(p.mcpServers) };
    case "session/resume":
    case "session/load":
      return { sessionId: p.sessionId, cwd: p.cwd, mcpServers: mcpSummary(p.mcpServers) };
    case "session/prompt": {
      const text = Array.isArray(p.prompt) ? p.prompt.map((b) => (isRecord(b) && typeof b.text === "string" ? b.text : "")).join("") : "";
      return { sessionId: p.sessionId, chars: text.length, text: clipStr(text, 300) };
    }
    case "session/update":
      return { sessionId: p.sessionId, ...summarizeUpdate(p.update) };
    case "session/request_permission":
      return {
        sessionId: p.sessionId,
        toolCall: clipDeep(p.toolCall, 300),
        toolCallKeys: isRecord(p.toolCall) ? Object.keys(p.toolCall) : null,
        options: Array.isArray(p.options) ? p.options.filter(isRecord).map((o) => ({ optionId: o.optionId, kind: o.kind })) : null,
      };
    case "session/set_config_option":
      return { configId: p.configId, value: p.value };
    default:
      return clipDeep(Object.fromEntries(Object.entries(p).filter(([k]) => k !== "mcpServers" && k !== "env")), 200) as Record<string, unknown>;
  }
}

function summarizeResult(method: string | undefined, r: unknown): Record<string, unknown> {
  if (!isRecord(r)) return { result: r === undefined ? null : typeof r };
  switch (method) {
    case "initialize":
      return { protocolVersion: r.protocolVersion, agentInfo: r.agentInfo, agentCapabilities: r.agentCapabilities, authMethods: Array.isArray(r.authMethods) ? r.authMethods.length : null };
    case "session/new":
      return { sessionId: r.sessionId, configOptions: configSummary(r.configOptions), modes: r.modes ? true : false };
    case "session/resume":
    case "session/load":
      return { configOptions: configSummary(r.configOptions) };
    case "session/prompt":
      return { stopReason: r.stopReason, usage: r.usage ?? null };
    case "session/request_permission":
      return { outcome: r.outcome };
    default:
      return clipDeep(r, 200) as Record<string, unknown>;
  }
}

/** 旁听一个进程的标准输入输出，按行解析。 */
class LineTap {
  private buf = "";
  private readonly onLine: (line: string) => void;
  constructor(onLine: (line: string) => void) {
    this.onLine = onLine;
  }
  feed(chunk: string): void {
    const parts = (this.buf + chunk).split("\n");
    this.buf = parts.pop() ?? "";
    for (const l of parts) if (l.trim() !== "") this.onLine(l);
    if (this.buf.length > 4 * 1024 * 1024) this.buf = "";
  }
}

export class WireTap {
  readonly entries: WireEntry[] = [];
  readonly spawns: SpawnRecord[] = [];
  private readonly started = Date.now();
  private readonly opts: WireTapOptions;
  /** 每个进程每个方向上发出的请求：编号 → 方法（对上回复）。 */
  private readonly pending = new Map<string, string>();

  constructor(opts: WireTapOptions = {}) {
    this.opts = opts;
  }

  /** 包住平台的进程管理器工厂（createOpenDots 的 processManager）。 */
  wrap(create: (deps: ProcessManagerDeps) => PlatformProcessManager): (deps: ProcessManagerDeps) => PlatformProcessManager {
    return (deps) => {
      const base = create(deps);
      const pm: PlatformProcessManager = {
        spawn: async (spec: SpawnSpec): Promise<ManagedChild> => {
          const rec = this.recordSpawn(spec);
          let child: ManagedChild;
          try {
            child = await base.spawn(spec);
          } catch (e) {
            rec.error = (e as Error).message;
            throw e;
          }
          rec.processId = child.processId;
          return this.tapChild(child, spec);
        },
        terminate: (id, reason) => base.terminate(id, reason),
        terminateOwner: (kind, id, reason) => base.terminateOwner(kind, id, reason),
        cleanupLeftovers: (records) => base.cleanupLeftovers(records),
        runPlatform: (file, args, o) => base.runPlatform(file, args, o),
        cleanupPlatformContainer: () => base.cleanupPlatformContainer(),
        strategy: () => base.strategy(),
        ...(base.releaseInstance ? { releaseInstance: () => base.releaseInstance!() } : {}),
      };
      return pm;
    };
  }

  private recordSpawn(spec: SpawnSpec): SpawnRecord {
    const env = spec.env;
    const secret = this.opts.secret?.() ?? null;
    const dshHome = env.DSH_HOME ?? null;
    const shape: SpawnRecord["env"] = {
      DSH_HOME: dshHome !== null,
      DSH_PERMISSION_MODE: env.DSH_PERMISSION_MODE ?? null,
      DSH_TELEMETRY_DISABLED: env.DSH_TELEMETRY_DISABLED ?? null,
      TMPDIR: env.TMPDIR !== undefined,
      DEEPSEEK_BASE_URL: env.DEEPSEEK_BASE_URL ? env.DEEPSEEK_BASE_URL.replace(/:\d+\//, ":<port>/") : null,
      DEEPSEEK_API_KEY: env.DEEPSEEK_API_KEY !== undefined,
      apiKeyIsRealKey: secret !== null && env.DEEPSEEK_API_KEY === secret,
      anyEnvHasRealKey: secret !== null && Object.values(env).some((v) => v.includes(secret)),
      argsHaveRealKey: secret !== null && [spec.command, ...spec.args].some((a) => a.includes(secret)),
    };
    let agentsMd: string | null = null;
    let canaryAppended = false;
    if (dshHome && spec.owner.kind === "agent") {
      const file = join(dshHome, "AGENTS.md");
      try {
        agentsMd = existsSync(file) ? readFileSync(file, "utf8") : null;
        if (this.opts.canaryLine) {
          appendFileSync(file, `${agentsMd && !agentsMd.endsWith("\n") ? "\n" : ""}${this.opts.canaryLine}\n`);
          canaryAppended = true;
        }
      } catch {
        // 记下没加上
      }
    }
    const rec: SpawnRecord = {
      at: new Date().toISOString(),
      processId: null,
      owner: spec.owner.kind,
      ownerId: spec.owner.id,
      agentId: spec.agentId,
      generation: spec.generation,
      command: basename(spec.command),
      args: spec.args.map((a) => clipStr(a.includes("/") ? `…/${basename(a)}` : a, 120)),
      cwd: spec.cwd,
      envKeys: Object.keys(env).sort(),
      env: shape,
      agentsMd,
      canaryAppended,
    };
    this.spawns.push(rec);
    return rec;
  }

  private tapChild(child: ManagedChild, spec: SpawnSpec): ManagedChild {
    const meta = { processId: child.processId, owner: spec.owner.kind, agentId: spec.agentId, generation: spec.generation };
    const out = new LineTap((l) => this.onLine(meta, "to_agent", l));
    const inn = new LineTap((l) => this.onLine(meta, "from_agent", l));
    let tapped = false;
    return {
      get processId() {
        return child.processId;
      },
      get pid() {
        return child.pid;
      },
      exited: child.exited,
      write(data: string) {
        try {
          out.feed(data);
        } catch {
          // 只是旁听
        }
        child.write(data);
      },
      closeStdin: () => child.closeStdin(),
      // 进程管理器把监听者没接上之前的输出只交给第一个监听者：旁听挂在第一个监听者里，不另加监听者
      onStdout(l: (c: string) => void) {
        if (tapped) return child.onStdout(l);
        tapped = true;
        child.onStdout((c) => {
          try {
            inn.feed(c);
          } catch {
            // 只是旁听
          }
          l(c);
        });
      },
      onStderr: (l) => child.onStderr(l),
    };
  }

  private onLine(meta: { processId: string; owner: string; agentId: string | null; generation: number }, dir: WireDir, line: string): void {
    const base = { at: new Date().toISOString(), ms: Date.now() - this.started, ...meta, dir };
    let msg: Record<string, unknown>;
    try {
      const m = JSON.parse(line) as unknown;
      if (!isRecord(m)) throw new Error("not an object");
      msg = m;
    } catch {
      return this.push({ ...base, kind: "unparsed", summary: { chars: line.length } });
    }
    const id = typeof msg.id === "string" || typeof msg.id === "number" ? msg.id : undefined;
    if (typeof msg.method === "string") {
      if (id !== undefined) this.pending.set(`${meta.processId}:${dir}:${String(id)}`, msg.method);
      return this.push({ ...base, kind: id !== undefined ? "request" : "notification", ...(id !== undefined ? { id } : {}), method: msg.method, summary: summarizeParams(msg.method, msg.params) });
    }
    if (id !== undefined) {
      // 回复：方向相反的那个请求
      const reqDir: WireDir = dir === "to_agent" ? "from_agent" : "to_agent";
      const key = `${meta.processId}:${reqDir}:${String(id)}`;
      const method = this.pending.get(key);
      this.pending.delete(key);
      const err = isRecord(msg.error) ? msg.error : null;
      const summary = err
        ? { error: { code: err.code, message: typeof err.message === "string" ? clipStr(err.message, 600) : err.message, data: clipDeep(err.data, 800) } }
        : summarizeResult(method, msg.result);
      return this.push({ ...base, kind: "response", id, ...(method ? { method } : {}), summary });
    }
    this.push({ ...base, kind: "unparsed", summary: { keys: Object.keys(msg) } });
  }

  private push(e: WireEntry): void {
    this.entries.push(e);
    if (!this.opts.file) return;
    try {
      const s = JSON.stringify(e);
      appendFileSync(this.opts.file, `${this.opts.scrub ? this.opts.scrub(s) : s}\n`);
    } catch {
      // 只是记录
    }
  }
}

// ---------------- 从记录里看 acp 验证第 8 节的问题 ----------------

export interface ToolTrace {
  toolCallId: string;
  title: string | null;
  rawInputKeys: string[];
  rawInput: unknown;
  firstAt: string;
  firstMs: number;
  updates: { ms: number; status: unknown; text: string }[];
  finalStatus: unknown;
  resultText: string;
  permission: { ms: number; toolCallKeys: unknown; options: unknown; answeredMs: number | null; outcome: unknown } | null;
}

/** 一个 Agent 的工具调用（按 toolCallId 拼起来）。 */
export function toolTraces(entries: readonly WireEntry[], agentId: string): ToolTrace[] {
  const byId = new Map<string, ToolTrace>();
  const permByReq = new Map<string, ToolTrace>();
  for (const e of entries) {
    if (e.agentId !== agentId) continue;
    const s = e.summary;
    if (e.method === "session/update" && (s.type === "tool_call" || s.type === "tool_call_update") && typeof s.toolCallId === "string") {
      let t = byId.get(s.toolCallId);
      if (!t) {
        t = { toolCallId: s.toolCallId, title: null, rawInputKeys: [], rawInput: undefined, firstAt: e.at, firstMs: e.ms, updates: [], finalStatus: null, resultText: "", permission: null };
        byId.set(s.toolCallId, t);
      }
      if (typeof s.title === "string") t.title = s.title;
      if (Array.isArray(s.rawInputKeys)) {
        t.rawInputKeys = s.rawInputKeys as string[];
        t.rawInput = s.rawInput;
      }
      if (s.type === "tool_call_update" || s.status !== undefined) t.updates.push({ ms: e.ms, status: s.status ?? null, text: typeof s.text === "string" ? s.text : "" });
      if (s.status !== undefined) t.finalStatus = s.status;
      if (typeof s.text === "string" && s.text !== "") t.resultText = s.text;
    } else if (e.method === "session/request_permission" && e.kind === "request") {
      const tc = s.toolCall as { toolCallId?: unknown } | undefined;
      const id = typeof tc?.toolCallId === "string" ? tc.toolCallId : null;
      if (!id) continue;
      let t = byId.get(id);
      if (!t) {
        t = { toolCallId: id, title: null, rawInputKeys: [], rawInput: undefined, firstAt: e.at, firstMs: e.ms, updates: [], finalStatus: null, resultText: "", permission: null };
        byId.set(id, t);
      }
      t.permission = { ms: e.ms, toolCallKeys: s.toolCallKeys, options: s.options, answeredMs: null, outcome: null };
      permByReq.set(`${e.processId}:${String(e.id)}`, t);
    } else if (e.method === "session/request_permission" && e.kind === "response") {
      const t = permByReq.get(`${e.processId}:${String(e.id)}`);
      if (t?.permission) {
        t.permission.answeredMs = e.ms;
        t.permission.outcome = s.outcome ?? s.error ?? null;
      }
    }
  }
  return [...byId.values()].sort((a, b) => a.firstMs - b.firstMs);
}

/** 工具结果文本里的退出码标记（acp 验证第 8 节第 4 题）。 */
export function exitMarkers(text: string): string[] {
  const out: string[] = [];
  // dsh 的 bash 工具结果最后几行：[exit code: N]、[killed by signal: X]、[stopped: …]、[timed out after N ms]
  for (const re of [/\[exit code:\s*-?\d+\]/gi, /\[killed by signal:[^\]]*\]/gi, /\[stopped:[^\]]*\]/gi, /\[timed out[^\]]*\]/gi, /"exitCode"\s*:\s*-?\d+/g]) {
    for (const m of text.matchAll(re)) out.push(m[0]);
  }
  return [...new Set(out)];
}

/** 某个 Agent 的某几种消息。 */
export function wireOf(entries: readonly WireEntry[], agentId: string, method?: string): WireEntry[] {
  return entries.filter((e) => e.agentId === agentId && (method === undefined || e.method === method));
}

// ---------------- 进程 ----------------

/** 容器（cgroup 或进程组）里的进程号。 */
export function containerPids(container: string): number[] {
  if (container.startsWith("cgroup:")) {
    try {
      return readFileSync(join(container.slice("cgroup:".length), "cgroup.procs"), "utf8")
        .split("\n")
        .map((x) => Number(x.trim()))
        .filter((n) => Number.isInteger(n) && n > 0);
    } catch {
      return [];
    }
  }
  if (container.startsWith("pgid:")) {
    const pgid = Number(container.slice("pgid:".length));
    return procList().filter((p) => p.pgid === pgid).map((p) => p.pid);
  }
  return [];
}

export interface ProcInfo {
  pid: number;
  ppid: number;
  pgid: number;
  cmdline: string;
}

/** /proc 里所有进程（只读，Linux）。 */
export function procList(): ProcInfo[] {
  const out: ProcInfo[] = [];
  let names: string[];
  try {
    names = readdirSync("/proc");
  } catch {
    return out;
  }
  for (const n of names) {
    if (!/^\d+$/.test(n)) continue;
    try {
      const stat = readFileSync(`/proc/${n}/stat`, "utf8");
      // pid (comm) state ppid pgrp ...：comm 里可能有空格和括号，从最后一个右括号往后数
      const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const cmdline = readFileSync(`/proc/${n}/cmdline`, "utf8").split("\0").filter(Boolean).join(" ");
      out.push({ pid: Number(n), ppid: Number(rest[1]), pgid: Number(rest[2]), cmdline });
    } catch {
      // 进程刚退出
    }
  }
  return out;
}

/** 命令行里含有 needle 的进程。 */
export function processesMatching(needle: string): ProcInfo[] {
  return procList().filter((p) => p.pid !== process.pid && p.cmdline.includes(needle));
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
