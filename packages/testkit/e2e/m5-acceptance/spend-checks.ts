// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 真实验收（花费、搬家、密钥库、外部程序令牌，e2e/real-m5-spend.ts）用的小工具，都是这一份验收自己的，不碰别的验收：
// - 检查的记录（期望、实际、软检查、要靠模型照做才测得到的、没跑的）和最后的摘要；
// - 去掉秘密的过滤器：DeepSeek 密钥、口令、外部程序令牌（odt_、ods_）、像 JWT 的字符串（ChatGPT 登录的令牌就是这个样子）；
//   文件扫描同一套规则；
// - 网页会话的 HTTP 客户端：读和密钥库接口不补 commandId（它们的请求体是 strict 的），命令路由用 command() 补一个；
// - 令牌页、pair 打印的那两行命令：拆成参数，换成 Codex 的 -c 覆盖（不跑 codex mcp add，不改 ~/.codex）、Claude 的 argv；
// - CODEX_HOME 的快照：只算 config.toml 的哈希、记新增的行，sessions/ 下只列文件名；auth.json 绝不打开；
// - 跑完删掉能解开密钥的东西。
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join, relative, resolve } from "node:path";
import { serialize } from "../m2-acceptance/run.ts";

// ---------------- 小工具 ----------------

export const clip = (s: string | null | undefined, n: number): string => {
  const t = s ?? "";
  return t.length > n ? `${t.slice(0, n)}…` : t;
};
export const oneLine = (s: string | null | undefined, n: number): string => clip((s ?? "").replace(/\s+/g, " ").trim(), n);
export const show = (v: unknown): string => (typeof v === "string" ? v : serialize(v));
export const rand = (n: number): string => Array.from({ length: n }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ---------------- 检查 ----------------

export interface M5Check {
  name: string;
  ok: boolean;
  step?: string;
  /** 只是提示，不通过也不挡验收。 */
  soft?: boolean;
  /** 要靠模型照做才测得到、这次模型没照做：不算通过，和"测了、坏了"分开记。 */
  unverified?: boolean;
  /** 没跑（干跑里没意义，或者这台机器上跑不了），带原因。 */
  notRun?: string;
  expected?: string;
  observed?: string;
  detail?: string;
}

export interface CheckOptions {
  step?: string;
  soft?: boolean;
  /** 没通过时记为"没验证到"（真跑里取决于模型的检查）。 */
  unverified?: boolean;
  expected?: string;
  observed?: unknown;
  detail?: unknown;
}

export type CheckFn = (name: string, ok: boolean, o?: CheckOptions) => void;

/** 检查的记录：报告里每一项都有名字、期望、实际。 */
export class Checks {
  readonly list: M5Check[] = [];
  private readonly scrub: (s: string) => string;
  constructor(scrub: (s: string) => string = (s) => s) {
    this.scrub = scrub;
  }
  private base(name: string, o: CheckOptions): Omit<M5Check, "ok"> {
    return {
      name,
      ...(o.step ? { step: o.step } : {}),
      ...(o.expected !== undefined ? { expected: o.expected } : {}),
      ...(o.observed !== undefined ? { observed: this.scrub(clip(show(o.observed), 2000)) } : {}),
      ...(o.detail !== undefined ? { detail: this.scrub(clip(show(o.detail), 4000)) } : {}),
    };
  }
  readonly check: CheckFn = (name, ok, o = {}) => {
    this.list.push({ ...this.base(name, o), ok, ...(o.soft && !o.unverified ? { soft: true } : {}), ...(!ok && o.unverified ? { unverified: true } : {}) });
  };
  /** 没跑的一项：报告里写明原因，不算失败。 */
  notRun(name: string, reason: string, o: CheckOptions = {}): void {
    this.list.push({ ...this.base(name, o), ok: true, notRun: this.scrub(reason) });
  }
  get passed(): boolean {
    return this.list.every((c) => c.ok || c.soft === true);
  }
  counts(): { total: number; passed: number; failed: number; soft: number; unverified: number; notRun: number } {
    const l = this.list;
    return {
      total: l.length,
      passed: l.filter((c) => c.ok && !c.notRun).length,
      failed: l.filter((c) => !c.ok && !c.soft && !c.unverified).length,
      soft: l.filter((c) => !c.ok && c.soft).length,
      unverified: l.filter((c) => !c.ok && c.unverified).length,
      notRun: l.filter((c) => c.notRun).length,
    };
  }
}

// ---------------- 秘密 ----------------

/** 像 JWT 的字符串：三段 base64url，前两段是 JSON（eyJ 开头）。ChatGPT 登录的令牌（auth.json 里的）就是这样。 */
export const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
/** 外部程序令牌和事件流的临时凭证（m5-spec 5.7 的脱敏规则）。 */
export const CLIENT_TOKEN_RE = /(?:odt|ods)_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g;

/** 去掉秘密：按名字记的原文（密钥、口令、令牌），加上两种模式。每个通道记命中次数。 */
export class SecretScrubber {
  readonly hits: Record<string, number> = {};
  private readonly secrets = new Map<string, string>();
  /** 记一个要去掉的原文；同名的覆盖。太短的（少于 8 个字符）不记，免得把普通的词换掉。 */
  add(name: string, value: string | null | undefined): void {
    if (typeof value === "string" && value.length >= 8) this.secrets.set(name, value);
  }
  names(): string[] {
    return [...this.secrets.keys()];
  }
  /** 扫描文件时用的原文（调用方不要打印）。 */
  needles(): Record<string, string> {
    return Object.fromEntries(this.secrets);
  }
  scrub(channel: string, text: string): string {
    let out = text;
    let n = 0;
    for (const [name, v] of this.secrets) {
      if (!out.includes(v)) continue;
      n += out.split(v).length - 1;
      out = out.replaceAll(v, `<已去掉:${name}>`);
    }
    for (const [name, re] of [
      ["jwt", JWT_RE],
      ["client_token", CLIENT_TOKEN_RE],
    ] as const) {
      const m = out.match(re);
      if (!m) continue;
      n += m.length;
      out = out.replace(re, `<已去掉:${name}>`);
    }
    if (n > 0) this.hits[channel] = (this.hits[channel] ?? 0) + n;
    return out;
  }
}

export interface ScanHit {
  /** 原文的名字（deepseek_key、passphrase、token:<名字>），或者模式（jwt、client_token）。 */
  what: string;
  file: string;
}

/**
 * 在这些路径下（递归，不跟符号链接）找原文和模式。只报"哪个文件里有哪一种"，不报内容。
 * 模式按 latin1 读（JWT、令牌都是 ASCII），SQLite 文件、日志一样扫。
 */
export function scanFiles(
  paths: readonly string[],
  o: { needles: Record<string, string>; patterns?: Record<string, RegExp>; exclude?: readonly string[]; maxBytes?: number },
): { hits: ScanHit[]; scanned: number; skipped: string[] } {
  const hits: ScanHit[] = [];
  const skipped: string[] = [];
  let scanned = 0;
  const maxBytes = o.maxBytes ?? 64 * 1024 * 1024;
  const exclude = (o.exclude ?? []).map((p) => resolve(p));
  const excluded = (p: string) => exclude.some((x) => p === x || p.startsWith(`${x}/`));
  const needles = Object.entries(o.needles)
    .filter(([, v]) => v.length >= 8)
    .map(([k, v]) => [k, Buffer.from(v, "utf8")] as const);
  const patterns = Object.entries(o.patterns ?? {}).map(([k, re]) => [k, new RegExp(re.source, re.flags.replace("g", ""))] as const);
  const visit = (p: string, depth: number): void => {
    const abs = resolve(p);
    if (excluded(abs)) return;
    let st;
    try {
      st = lstatSync(abs, { throwIfNoEntry: false });
    } catch {
      skipped.push(abs);
      return;
    }
    if (!st || st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      if (depth > 40) return void skipped.push(abs);
      let names: string[];
      try {
        names = readdirSync(abs);
      } catch {
        return void skipped.push(abs);
      }
      for (const n of names) visit(join(abs, n), depth + 1);
      return;
    }
    if (!st.isFile()) return;
    if (st.size > maxBytes) return void skipped.push(abs);
    let buf: Buffer;
    try {
      buf = readFileSync(abs);
    } catch {
      return void skipped.push(abs);
    }
    scanned += 1;
    for (const [k, n] of needles) if (buf.includes(n)) hits.push({ what: k, file: abs });
    if (patterns.length > 0) {
      const text = buf.toString("latin1");
      for (const [k, re] of patterns) if (re.test(text)) hits.push({ what: k, file: abs });
    }
  };
  for (const p of paths) if (existsSync(p)) visit(p, 0);
  return { hits, scanned, skipped };
}

// ---------------- 网页会话 ----------------

export interface HttpResult<T = any> {
  status: number;
  body: T;
  headers: Record<string, string | string[] | undefined>;
}

/** 网页：配对得来的 Cookie，写请求带同源的 Origin。用 node:http 直接连本机，不经代理。 */
export interface WebSession {
  port: number;
  get<T = any>(path: string): Promise<HttpResult<T>>;
  /** 原样发请求体（密钥库、搬家这些不是命令的接口，请求体是 strict 的，不能多带 commandId）。 */
  send<T = any>(method: "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: Record<string, unknown>): Promise<HttpResult<T>>;
  /** 命令路由：补一个新的 commandId。 */
  command<T = any>(method: "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: Record<string, unknown>): Promise<HttpResult<T>>;
}

export function httpCall(
  port: number,
  method: string,
  path: string,
  o: { cookie?: string; origin?: boolean; body?: string; headers?: Record<string, string>; timeoutMs?: number } = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }> {
  const headers: Record<string, string> = { Host: `127.0.0.1:${port}`, ...o.headers };
  if (o.cookie) headers.Cookie = o.cookie;
  if (o.origin) headers.Origin = `http://127.0.0.1:${port}`;
  if (o.body !== undefined) headers["Content-Type"] = "application/json";
  return new Promise((res, rej) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false }, (r) => {
      let text = "";
      r.setEncoding("utf8");
      r.on("data", (c: string) => (text += c));
      r.on("end", () => res({ status: r.statusCode ?? 0, headers: r.headers, text }));
    });
    req.on("error", rej);
    const ms = o.timeoutMs ?? 120_000;
    req.setTimeout(ms, () => req.destroy(new Error(`HTTP ${method} ${path} 超过 ${Math.round(ms / 1000)} 秒没有回应`)));
    if (o.body !== undefined) req.write(o.body);
    req.end();
  });
}

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

/** 配对（一次性链接 → Cookie）。pairingLink 是 app.pairing.issue() 给的。 */
export async function webSession(port: number, pairingLink: string): Promise<WebSession> {
  const link = new URL(pairingLink);
  if (link.hostname !== "127.0.0.1" || Number(link.port) !== port) throw new Error(`配对链接不是本机这个端口：${link.host}`);
  const r = await httpCall(port, "GET", link.pathname + link.search);
  if (r.status !== 302) throw new Error(`配对失败：HTTP ${r.status}`);
  const raw = r.headers["set-cookie"];
  const cookie = (Array.isArray(raw) ? raw : [String(raw ?? "")])
    .map((c) => c.split(";")[0])
    .filter(Boolean)
    .join("; ");
  if (!cookie) throw new Error("配对没有拿到 Cookie");
  const req = async <T>(method: string, path: string, body?: Record<string, unknown>): Promise<HttpResult<T>> => {
    const x = await httpCall(port, method, `/api/v1${path}`, { cookie, origin: method !== "GET", ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: x.status, body: parse(x.text) as T, headers: x.headers };
  };
  return {
    port,
    get: (path) => req("GET", path),
    send: (method, path, body) => req(method, path, body ?? {}),
    command: (method, path, body) => req(method, path, { commandId: `web-m5-${randomUUID()}`, ...body }),
  };
}

// ---------------- 令牌页、pair 打印的命令 ----------------

/** 拆开 pair 打印的一行命令：空格分开，双引号里的原样（\" 是引号）。只认这一种写法（mcp-shim.ts 的 quote）。 */
export function shellWords(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQ = false;
  let has = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQ) {
      if (ch === "\\" && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') inQ = false;
      else cur += ch;
    } else if (ch === '"') {
      inQ = true;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur !== "") out.push(cur);
      cur = "";
      has = false;
    } else {
      cur += ch;
      has = true;
    }
  }
  if (inQ) throw new Error(`引号没配对：${line}`);
  if (has || cur !== "") out.push(cur);
  return out;
}

export interface McpAddLine {
  /** codex 或 claude。 */
  program: string;
  /** 程序名后面的参数（原样，给 Claude 直接当 argv 用）。 */
  argv: string[];
  name: string;
  command: string;
  args: string[];
}

/** `codex mcp add <名字> -- <命令> <参数…>`、`claude mcp add --scope user <名字> -- <命令> <参数…>`。 */
export function parseMcpAddLine(line: string): McpAddLine {
  const w = shellWords(line.trim());
  const [program, mcp, add] = w;
  if (!program || mcp !== "mcp" || add !== "add") throw new Error(`不是 mcp add 的命令：${line}`);
  const dash = w.indexOf("--");
  if (dash < 0 || dash + 1 >= w.length) throw new Error(`没有 -- 和后面的命令：${line}`);
  const before = w.slice(3, dash);
  const name = before.filter((x, i) => !x.startsWith("-") && !(i > 0 && before[i - 1] === "--scope")).at(-1);
  if (!name) throw new Error(`没有服务名：${line}`);
  return { program, argv: w.slice(1), name, command: w[dash + 1]!, args: w.slice(dash + 2) };
}

/** TOML 的基本字符串：JSON 的转义 TOML 都认（JSON.stringify 不会出 \/）。 */
export const tomlString = (s: string): string => JSON.stringify(s);

/**
 * 同一个 MCP 服务，换成 codex 的 -c 覆盖（每项是 -c 后面那一个参数）。approve：工具调用不用审批
 * （V13：codex exec 的审批策略是 never，不写这一项时 MCP 调用一律失败）。
 */
export function codexMcpOverrides(m: Pick<McpAddLine, "command" | "args">, name: string, o: { approve: boolean }): string[] {
  const k = `mcp_servers.${name}`;
  return [`${k}.command=${tomlString(m.command)}`, `${k}.args=[${m.args.map(tomlString).join(",")}]`, ...(o.approve ? [`${k}.default_tools_approval_mode="approve"`] : [])];
}

// ---------------- CODEX_HOME 的快照 ----------------

export interface CodexHomeSnapshot {
  dir: string;
  exists: boolean;
  config: { exists: boolean; sha256: string | null; bytes: number | null };
  /** config.toml 的各行（只在内存里，用来算新增的行；不进报告）。 */
  configLines: string[];
  /** 顶层的文件名（只列名字，auth.json 也只看名字）。 */
  topLevel: string[];
  /** sessions/ 下的文件（相对路径），只 lstat、不打开。 */
  sessions: string[];
}

function walkNames(dir: string, base: string, out: string[], depth = 0): void {
  if (depth > 8) return;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) {
    const p = join(dir, n);
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isDirectory()) walkNames(p, base, out, depth + 1);
    else out.push(relative(base, p));
  }
}

/** 拍一张 CODEX_HOME 的快照：只打开 config.toml（算哈希、记行），别的文件只看名字；auth.json 绝不打开。 */
export function snapshotCodexHome(dir: string): CodexHomeSnapshot {
  const exists = existsSync(dir);
  const cfg = join(dir, "config.toml");
  let config: CodexHomeSnapshot["config"] = { exists: false, sha256: null, bytes: null };
  let configLines: string[] = [];
  if (exists && existsSync(cfg)) {
    const buf = readFileSync(cfg);
    config = { exists: true, sha256: createHash("sha256").update(buf).digest("hex"), bytes: buf.length };
    configLines = buf.toString("utf8").split("\n");
  }
  const topLevel = exists ? readdirSync(dir).sort() : [];
  const sessions: string[] = [];
  const sdir = join(dir, "sessions");
  if (existsSync(sdir)) walkNames(sdir, sdir, sessions);
  return { dir, exists, config, configLines, topLevel, sessions: sessions.sort() };
}

export interface CodexHomeDiff {
  configChanged: boolean;
  before: CodexHomeSnapshot["config"];
  after: CodexHomeSnapshot["config"];
  /** config.toml 新增的行（按多重集合比，不管顺序）。 */
  addedLines: string[];
  removedLineCount: number;
  newTopLevel: string[];
  newSessionFiles: string[];
}

export function diffCodexHome(before: CodexHomeSnapshot, after: CodexHomeSnapshot): CodexHomeDiff {
  const count = new Map<string, number>();
  for (const l of before.configLines) count.set(l, (count.get(l) ?? 0) + 1);
  const added: string[] = [];
  for (const l of after.configLines) {
    const n = count.get(l) ?? 0;
    if (n > 0) count.set(l, n - 1);
    else added.push(l);
  }
  const removed = [...count.values()].reduce((a, b) => a + b, 0);
  return {
    configChanged: before.config.sha256 !== after.config.sha256,
    before: before.config,
    after: after.config,
    addedLines: added.filter((l) => l.trim() !== ""),
    removedLineCount: removed,
    newTopLevel: after.topLevel.filter((n) => !before.topLevel.includes(n)),
    newSessionFiles: after.sessions.filter((n) => !before.sessions.includes(n)),
  };
}

/** 你的 config.toml 里有没有同名的 MCP 服务（只看表头，不报内容）。 */
export function configHasMcpServer(s: CodexHomeSnapshot, name: string): boolean {
  const re = new RegExp(`^\\s*\\[\\s*mcp_servers\\.(?:"${name}"|${name})(?:\\s*\\]|\\.)`);
  return s.configLines.some((l) => re.test(l));
}

// ---------------- 收尾 ----------------

/** 跑完删掉的目录：keys/（主密钥、指针、搬家记录、令牌文件）一律删；数据目录和各个临时 HOME 默认也删。 */
export const REMOVED_DIRS = ["keys", "data", "data-moved", "home", "claude-home", "codex-home", "tmp"] as const;

export function removeTempMaterial(root: string, o: { keepData: boolean }): { removed: string[]; kept: string[]; errors: string[] } {
  const removed: string[] = [];
  const kept: string[] = [];
  const errors: string[] = [];
  for (const name of REMOVED_DIRS) {
    const dir = join(root, name);
    if (!existsSync(dir)) continue;
    if (name !== "keys" && o.keepData) {
      kept.push(dir);
      continue;
    }
    try {
      rmSync(dir, { recursive: true, force: true });
      removed.push(dir);
    } catch (e) {
      errors.push(`${dir}：${(e as Error).message}`);
    }
  }
  return { removed, kept, errors };
}

/** 最后打印的摘要。 */
export function formatSummary(checks: readonly M5Check[], o: { mode: string; root: string; reportFile: string; failure: string | null; costUsd: number; elapsedSec: number }): string {
  const c = new Checks();
  c.list.push(...checks);
  const n = c.counts();
  const lines = [
    "",
    `==== 里程碑 5 验收（花费、搬家、密钥库、外部程序令牌）：${o.mode === "dry" ? "干跑" : "真实"} ====`,
    `检查 ${n.total} 项：通过 ${n.passed}，失败 ${n.failed}，软检查没过 ${n.soft}，没验证到 ${n.unverified}，没跑 ${n.notRun}`,
    `花费估算 $${o.costUsd.toFixed(4)}，用时 ${o.elapsedSec} 秒`,
  ];
  if (o.failure) lines.push(`出错：${oneLine(o.failure, 600)}`);
  for (const x of checks) {
    if (x.notRun) lines.push(`  - 没跑：${x.step ? `[${x.step.split("：")[0]}] ` : ""}${x.name}（${oneLine(x.notRun, 200)}）`);
    else if (!x.ok) lines.push(`  ${x.soft ? "!" : x.unverified ? "?" : "✗"} ${x.step ? `[${x.step.split("：")[0]}] ` : ""}${x.name}${x.observed ? `：${oneLine(x.observed, 300)}` : ""}${x.detail ? `（${oneLine(x.detail, 300)}）` : ""}`);
  }
  lines.push(`报告：${o.reportFile}`, `临时目录：${o.root}（主密钥已删；看完请整个删掉）`);
  return lines.join("\n");
}
