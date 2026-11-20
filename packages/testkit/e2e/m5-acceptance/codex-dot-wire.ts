// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 Codex 大脑验收（real-m5-codex-dot.ts）的旁听：包住平台的进程管理器，按行解析 codex app-server 的 JSON-RPC
// （Dot 的、Codex Agent 的、dotToolCheck 的、一次性摘要的短命 app-server 都在里面），只记判断 V44 和第 12.5 节要用的形状：
// 条目类型、mcpToolCall 的服务和工具名、插话、压缩、用量、额度推送、错误、account/read 的形状（只记布尔）、线程的模型和提供方。
// 不记请求体原文；记下的每个字符串先去掉 Bearer 令牌、像 JWT 的串、sk- 开头的串和邮箱（去掉 JWT 的次数单独计，验收时算失败）。
// 不开 Codex 的请求级调试日志（RUST_LOG），这里只看 app-server 的标准输入输出。
import { appendFileSync } from "node:fs";
import type { ManagedChild, SpawnSpec } from "@opendots/contracts";
import type { PlatformProcessManager, ProcessManagerDeps } from "@opendots/server";

export type WireDir = "to_codex" | "from_codex";

export interface CodexWireEntry {
  at: string;
  ms: number;
  processId: string;
  owner: string;
  ownerId: string;
  /** 这一行在协议里是什么：request（带 id 和 method）、response、notification、unparsed。 */
  kind: "request" | "response" | "notification" | "unparsed";
  dir: WireDir;
  id?: string | number;
  /** 请求和通知的方法；回复是对应请求的方法。 */
  method: string | null;
  summary: Record<string, unknown>;
}

export interface CodexSpawnRecord {
  at: string;
  processId: string | null;
  owner: string;
  ownerId: string;
  /** codex 的子命令和参数（参数里不会有密钥：平台只传 app-server、-c 覆盖、--disable 之类）。 */
  args: string[];
  /** 环境变量里有没有这几个（只记有没有）。 */
  env: { CODEX_HOME: string | null; HOME: string | null; RUST_LOG: boolean; OPENAI_API_KEY: boolean };
  exitedAt: string | null;
  exit: { code: number | null; signal: string | null } | null;
  error?: string;
}

/** 去掉的次数：jwt 不该出现（出现了验收失败），bearer 是平台自己发的 MCP 令牌（正常，照样去掉）。 */
export interface RedactHits {
  jwt: number;
  bearer: number;
  sk: number;
  email: number;
}

export const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?/g;

/** 去掉令牌、像 JWT 的串、sk- 串和邮箱。hits 给了就计数。 */
export function redactText(s: string, hits?: RedactHits): string {
  const count = (k: keyof RedactHits) => (m: string, rep: string) => {
    if (hits) hits[k]++;
    void m;
    return rep;
  };
  return s
    .replace(JWT_RE, (m) => count("jwt")(m, "<像 JWT 的串已去掉>"))
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/g, (m) => count("bearer")(m, "Bearer <已去掉>"))
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, (m) => count("sk")(m, "<sk-… 已去掉>"))
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, (m) => count("email")(m, "<邮箱已去掉>"));
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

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
    if (this.buf.length > 8 * 1024 * 1024) this.buf = "";
  }
}

export interface CodexWireTapOptions {
  /** 记录文件（jsonl），每条一行。 */
  file?: string;
}

export class CodexWireTap {
  readonly entries: CodexWireEntry[] = [];
  readonly spawns: CodexSpawnRecord[] = [];
  readonly hits: RedactHits = { jwt: 0, bearer: 0, sk: 0, email: 0 };
  private readonly started = Date.now();
  private readonly pending = new Map<string, string>();
  private readonly exitWaiters: { pred: (s: CodexSpawnRecord) => boolean; resolve: () => void }[] = [];

  private readonly opts: CodexWireTapOptions;

  constructor(opts: CodexWireTapOptions = {}) {
    this.opts = opts;
  }

  /** 包住平台的进程管理器工厂（createOpenDots 的 processManager）。只旁听 codex 的进程，别的原样交过去。 */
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
            rec.error = redactText((e as Error).message, this.hits);
            throw e;
          }
          rec.processId = child.processId;
          child.exited.then(
            (x) => this.noteExit(rec, x),
            () => this.noteExit(rec, { code: null, signal: null }),
          );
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

  /** 等一个进程结束（已经结束的立刻返回）。 */
  waitExit(pred: (s: CodexSpawnRecord) => boolean): Promise<void> {
    if (this.spawns.some((s) => pred(s) && s.exitedAt !== null)) return Promise.resolve();
    return new Promise((resolve) => this.exitWaiters.push({ pred, resolve }));
  }

  private noteExit(rec: CodexSpawnRecord, x: { code: number | null; signal: string | null }): void {
    rec.exitedAt = new Date().toISOString();
    rec.exit = x;
    for (const w of this.exitWaiters.splice(0)) {
      if (w.pred(rec)) w.resolve();
      else this.exitWaiters.push(w);
    }
  }

  private recordSpawn(spec: SpawnSpec): CodexSpawnRecord {
    const rec: CodexSpawnRecord = {
      at: new Date().toISOString(),
      processId: null,
      owner: spec.owner.kind,
      ownerId: spec.owner.id,
      args: spec.args.map((a) => clip(redactText(a, this.hits), 300)),
      env: { CODEX_HOME: spec.env.CODEX_HOME ?? null, HOME: spec.env.HOME ?? null, RUST_LOG: spec.env.RUST_LOG !== undefined, OPENAI_API_KEY: spec.env.OPENAI_API_KEY !== undefined },
      exitedAt: null,
      exit: null,
    };
    this.spawns.push(rec);
    return rec;
  }

  private tapChild(child: ManagedChild, spec: SpawnSpec): ManagedChild {
    const meta = { processId: child.processId, owner: spec.owner.kind, ownerId: spec.owner.id };
    const out = new LineTap((l) => this.onLine(meta, "to_codex", l));
    const inn = new LineTap((l) => this.onLine(meta, "from_codex", l));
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
      // 进程管理器把监听者接上之前的输出只交给第一个监听者：旁听挂在第一个监听者里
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

  private onLine(meta: { processId: string; owner: string; ownerId: string }, dir: WireDir, line: string): void {
    const base = { at: new Date().toISOString(), ms: Date.now() - this.started, ...meta, dir };
    let msg: Record<string, unknown>;
    try {
      const m = JSON.parse(line) as unknown;
      if (!isRecord(m)) throw new Error("not an object");
      msg = m;
    } catch {
      // 不是 JSON 的行（dotToolCheck、debug models 的输出）：只记字数，顺便数一下有没有像 JWT 的串
      redactText(line, this.hits);
      return this.push({ ...base, kind: "unparsed", method: null, summary: { chars: line.length } });
    }
    const id = typeof msg.id === "string" || typeof msg.id === "number" ? msg.id : undefined;
    if (typeof msg.method === "string") {
      if (id !== undefined) this.pending.set(`${meta.processId}:${dir}:${String(id)}`, msg.method);
      return this.push({
        ...base,
        kind: id !== undefined ? "request" : "notification",
        ...(id !== undefined ? { id } : {}),
        method: msg.method,
        summary: this.summarizeCall(msg.method, msg.params),
      });
    }
    if (id !== undefined) {
      const other: WireDir = dir === "to_codex" ? "from_codex" : "to_codex";
      const key = `${meta.processId}:${other}:${String(id)}`;
      const method = this.pending.get(key) ?? null;
      this.pending.delete(key);
      return this.push({ ...base, kind: "response", id, method, summary: this.summarizeResult(method, msg) });
    }
    this.push({ ...base, kind: "unparsed", method: null, summary: { keys: Object.keys(msg).slice(0, 10) } });
  }

  private push(e: CodexWireEntry): void {
    this.entries.push(e);
    if (this.opts.file) {
      try {
        appendFileSync(this.opts.file, `${JSON.stringify(e)}\n`);
      } catch {
        // 只是记录
      }
    }
  }

  private r(s: unknown, n = 400): string | null {
    const t = str(s);
    return t === null ? null : clip(redactText(t, this.hits), n);
  }

  /** 请求和通知的参数：只挑要用的字段。 */
  private summarizeCall(method: string, params: unknown): Record<string, unknown> {
    const p = isRecord(params) ? params : {};
    // 先把整段参数过一遍，只为了数一下里面有没有像 JWT 的串（不记原文）
    try {
      const j = JSON.stringify(p);
      const local: RedactHits = { jwt: 0, bearer: 0, sk: 0, email: 0 };
      redactText(j, local);
      this.hits.jwt += local.jwt;
      this.hits.sk += local.sk;
    } catch {
      // 只是计数
    }
    switch (method) {
      case "thread/start":
      case "thread/resume": {
        const cfg = isRecord(p.config) ? p.config : {};
        const mcp = Object.keys(cfg)
          .filter((k) => k.startsWith("mcp_servers"))
          .flatMap((k) => (k === "mcp_servers" && isRecord(cfg[k]) ? Object.keys(cfg[k] as Record<string, unknown>) : [k.replace(/^mcp_servers\./, "")]));
        return {
          threadId: this.r(p.threadId, 80),
          model: this.r(p.model, 80),
          ephemeral: p.ephemeral ?? null,
          configKeys: Object.keys(cfg).map((k) => clip(k, 80)).slice(0, 60),
          mcpServers: mcp,
          modelContextWindow: cfg.model_context_window ?? null,
          autoCompactTokenLimit: cfg.model_auto_compact_token_limit ?? null,
          developerInstructionsChars: typeof p.developerInstructions === "string" ? p.developerInstructions.length : null,
        };
      }
      case "turn/start":
      case "turn/steer": {
        const input = Array.isArray(p.input) ? (p.input as unknown[]) : [];
        const text = input.map((x) => (isRecord(x) && typeof x.text === "string" ? x.text : "")).join("\n");
        return { threadId: this.r(p.threadId, 80), expectedTurnId: this.r(p.expectedTurnId, 80), chars: text.length, head: this.r(text.replace(/\s+/g, " "), 160) };
      }
      case "item/started":
      case "item/completed": {
        const it = isRecord(p.item) ? p.item : {};
        const type = str(it.type) ?? "?";
        const s: Record<string, unknown> = { threadId: this.r(p.threadId, 80), turnId: this.r(p.turnId, 80), type, itemId: this.r(it.id, 80) };
        if (type === "mcpToolCall") {
          s.server = this.r(it.server, 80);
          s.tool = this.r(it.tool, 80);
          s.status = it.status ?? null;
          const err = isRecord(it.error) ? it.error : null;
          if (err) s.error = this.r(err.message, 300);
        } else if (type === "agentMessage") {
          s.text = this.r(it.text, 600);
        } else if (type === "commandExecution") {
          s.command = this.r(it.command, 200);
        } else if (!["userMessage", "reasoning", "contextCompaction"].includes(type)) {
          s.keys = Object.keys(it).slice(0, 12);
        }
        return s;
      }
      case "thread/tokenUsage/updated": {
        const tu = isRecord(p.tokenUsage) ? p.tokenUsage : {};
        return { threadId: this.r(p.threadId, 80), turnId: this.r(p.turnId, 80), last: tu.last ?? null, total: tu.total ?? null, modelContextWindow: tu.modelContextWindow ?? null };
      }
      case "account/rateLimits/updated": {
        const rl = isRecord(p.rateLimits) ? p.rateLimits : {};
        const pick = (w: unknown) => (isRecord(w) ? { usedPercent: w.usedPercent ?? null, windowDurationMins: w.windowDurationMins ?? null, resetsAt: w.resetsAt ?? null } : null);
        return { primary: pick(rl.primary), secondary: pick(rl.secondary), rateLimitReachedType: rl.rateLimitReachedType ?? null, keys: Object.keys(rl).slice(0, 12) };
      }
      case "error": {
        const err = isRecord(p.error) ? p.error : {};
        return {
          threadId: this.r(p.threadId, 80),
          turnId: this.r(p.turnId, 80),
          willRetry: p.willRetry ?? null,
          message: this.r(err.message, 600),
          codexErrorInfo: this.r(JSON.stringify(err.codexErrorInfo ?? null), 400),
          additionalDetails: this.r(err.additionalDetails, 400),
        };
      }
      case "turn/started":
      case "turn/completed": {
        const t = isRecord(p.turn) ? p.turn : {};
        const err = isRecord(t.error) ? t.error : null;
        return { threadId: this.r(p.threadId, 80), turnId: this.r(t.id, 80), status: t.status ?? null, ...(err ? { error: this.r(err.message, 600), codexErrorInfo: this.r(JSON.stringify(err.codexErrorInfo ?? null), 300) } : {}) };
      }
      case "thread/compact/start":
      case "turn/interrupt":
      case "thread/unsubscribe":
        return { threadId: this.r(p.threadId, 80), turnId: this.r(p.turnId, 80) };
      case "account/read":
      case "config/read":
      case "initialize":
      case "model/list":
        return {};
      default: {
        // 警告、配置警告、MCP 服务状态之类：参数整段去掉令牌后截短；别的方法（审批请求等）只记键
        if (/arning|deprecation|mcpServer|startupStatus/i.test(method)) return { params: this.r(JSON.stringify(p), 500) };
        return { keys: Object.keys(p).slice(0, 12) };
      }
    }
  }

  /** 回复：只挑要用的字段。account/read 只记有没有邮箱、有没有套餐（不记邮箱）。 */
  private summarizeResult(method: string | null, msg: Record<string, unknown>): Record<string, unknown> {
    if (isRecord(msg.error)) return { error: { code: msg.error.code ?? null, message: this.r(msg.error.message, 500) } };
    const res = isRecord(msg.result) ? msg.result : {};
    try {
      const local: RedactHits = { jwt: 0, bearer: 0, sk: 0, email: 0 };
      redactText(JSON.stringify(res), local);
      this.hits.jwt += local.jwt;
      this.hits.sk += local.sk;
    } catch {
      // 只是计数
    }
    switch (method) {
      case "account/read": {
        const acc = isRecord(res.account) ? res.account : null;
        return {
          account: acc === null ? null : { type: str(acc.type), hasEmail: typeof acc.email === "string" && acc.email.length > 0, hasPlanType: acc.planType !== undefined && acc.planType !== null, keys: Object.keys(acc).sort() },
          requiresOpenaiAuth: res.requiresOpenaiAuth ?? null,
        };
      }
      case "config/read": {
        const cfg = isRecord(res.config) ? res.config : {};
        return { modelProvider: str(cfg.model_provider), model: str(cfg.model), hasOpenaiBaseUrl: typeof cfg.openai_base_url === "string" };
      }
      case "thread/start":
      case "thread/resume":
      case "thread/fork": {
        const th = isRecord(res.thread) ? res.thread : {};
        return { threadId: this.r(th.id, 80), model: this.r(res.model, 80), modelProvider: this.r(res.modelProvider, 80), reasoningEffort: res.reasoningEffort ?? null };
      }
      case "model/list": {
        const data = Array.isArray(res.data) ? (res.data as unknown[]) : [];
        return { count: data.length, ids: data.map((d) => (isRecord(d) ? (str(d.id) ?? str(d.model) ?? "?") : "?")).slice(0, 40) };
      }
      case "turn/start":
      case "turn/steer": {
        const t = isRecord(res.turn) ? res.turn : null;
        return { ok: true, turnId: this.r(t?.id ?? res.turnId ?? null, 80) };
      }
      case "initialize":
        return { userAgent: this.r(res.userAgent, 200) };
      default:
        return { ok: true, keys: Object.keys(res).slice(0, 12) };
    }
  }

  // ---------------- 查询 ----------------

  /** 某个主人（dot、agent、runtime）的条目；ownerId 不给就是这一类的全部。 */
  of(owner: string, ownerId?: string): CodexWireEntry[] {
    return this.entries.filter((e) => e.owner === owner && (ownerId === undefined || e.ownerId === ownerId));
  }

  /** 某个 Dot 的 app-server 里出现过的条目类型（item/started 和 item/completed）。 */
  itemTypes(dotId: string): Record<string, number> {
    const out: Record<string, number> = {};
    for (const e of this.of("dot", dotId)) {
      if (e.method !== "item/started" || e.kind !== "notification") continue;
      const t = String(e.summary.type);
      out[t] = (out[t] ?? 0) + 1;
    }
    return out;
  }
}
