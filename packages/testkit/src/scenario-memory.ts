// SPDX-License-Identifier: GPL-3.0-or-later
// 记忆和压缩的场景（m3-spec 10.2，场景 68–89）共用的便利方法：
// - 记忆仓库的目录、git 历史（用系统的 git 命令行读，不经过平台的 isomorphic-git）、对象库里有没有某段文字；
// - 按 rev 排好的写入记录，核对"git 历史和写入记录一一对应"（场景 89）；
// - 网页上的操作（配对换 Cookie，写接口自动带 commandId）；
// - 以某个 Dot 的身份直接提交命令（编号照 Dot 工具调用的格式 cmd:dot:<会话>:…，决策函数靠它认调用方）；
// - 系统提示词、某一节、送进 Dot 的批次的角色。
// 都不联网：HTTP 只连本机起的服务。
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getInitialSystemMessage, getSystemMessageText, type TranscriptContext } from "@earendil-works/pi-ai";
import type { CommandBodyInput, CommandOutcome, MemoryWrite } from "@opendots/contracts";
import { envelopeItems, type EnvelopeItem } from "./envelope.ts";
import { textOf } from "./faux-dot.ts";
import type { Scenario } from "./scenario.ts";

// ---------- 记忆仓库和 git ----------

/** 一个记忆仓库的目录：memory/dots/<Dot 编号>，或者 memory/profile（m3-spec 3.3）。 */
export function memoryRepoDir(sc: Scenario, scope: string): string {
  return scope === "profile" ? join(sc.app.paths.memoryDir, "profile") : join(sc.app.paths.memoryDir, "dots", scope);
}

/** 用系统的 git 读仓库（不读用户的全局配置）。 */
function gitIn(dir: string, args: string[], maxBuffer = 64 * 1024 * 1024): string {
  return execFileSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    maxBuffer,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", LANG: "C.UTF-8" },
  });
}

/** git 历史里的一次提交。 */
export interface MemoryCommit {
  oid: string;
  /** 第一行。 */
  subject: string;
  /** 完整的提交信息。 */
  message: string;
  /** 尾注 OpenDots-Write。 */
  writeId: string | null;
  /** 尾注 OpenDots-Rev。 */
  rev: number | null;
  /** 尾注 OpenDots-By（`dot dot_…` 或 `user`）。 */
  by: string | null;
  authorName: string;
  authorEmail: string;
  /** 作者、提交者时间（秒）。 */
  authorTime: number;
  committerTime: number;
  /** 作者时间的时区（`+0000`）。 */
  authorTz: string;
}

/** 提交信息末尾的尾注（OpenDots-Write / Rev / By）。 */
export function commitTrailers(message: string): { writeId: string | null; rev: number | null; by: string | null } {
  const w = /^OpenDots-Write: (\S+)$/m.exec(message)?.[1] ?? null;
  const r = /^OpenDots-Rev: (\d+)$/m.exec(message)?.[1];
  const b = /^OpenDots-By: (.+)$/m.exec(message)?.[1] ?? null;
  return { writeId: w, rev: r === undefined ? null : Number(r), by: b };
}

/** 仓库的 git 历史，从旧到新（当前分支）。没有 .git 或者还没有提交时返回空数组。 */
export function memoryGitLog(dir: string): MemoryCommit[] {
  if (!existsSync(join(dir, ".git"))) return [];
  let out: string;
  try {
    out = gitIn(dir, ["log", "--reverse", "--format=%H%x00%an%x00%ae%x00%at%x00%ct%x00%ad%x00%B%x1e", "--date=format:%z"]);
  } catch {
    return [];
  }
  return out
    .split("\x1e")
    .map((s) => s.replace(/^\n/, ""))
    .filter((s) => s.trim() !== "")
    .map((rec) => {
      const [oid, an, ae, at, ct, tz, ...rest] = rec.split("\x00");
      const message = rest.join("\x00").replace(/\n+$/, "");
      return {
        oid: oid!,
        subject: message.split("\n")[0] ?? "",
        message,
        ...commitTrailers(message),
        authorName: an!,
        authorEmail: ae!,
        authorTime: Number(at),
        committerTime: Number(ct),
        authorTz: tz!,
      };
    });
}

/** 工作区干不干净（git status --porcelain 为空）。 */
export function memoryGitClean(dir: string): boolean {
  return gitIn(dir, ["status", "--porcelain"]).trim() === "";
}

/** 仓库对象库（松散的和打包的都算）里有没有这段文字：逐个对象解压出来找（场景 86 的"git 历史里没有原值"）。 */
export function gitObjectsContain(dir: string, needle: string): boolean {
  if (!existsSync(join(dir, ".git"))) return false;
  const all = execFileSync("git", ["cat-file", "--batch-all-objects", "--batch"], {
    cwd: dir,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
  return all.includes(Buffer.from(needle, "utf8"));
}

/** 仓库里某个文件在某个提交时的内容（`git show <提交>:<路径>`）。 */
export function gitShow(dir: string, rev: string, path: string): string {
  return gitIn(dir, ["show", `${rev}:${path}`]);
}

/** 一个仓库的写入记录，按 rev 排。 */
export function memoryWritesOf(sc: Scenario, scope: string): MemoryWrite[] {
  return sc.find("memoryWrites", { scope }).sort((a, b) => a.rev - b.rev);
}

/**
 * 核对 git 历史和写入记录一一对应（m3-spec 3.3、场景 89）：提交数等于写入数，第 i 个提交的尾注是第 i 次写入的编号和 rev，
 * 作者、提交者时间是写入时间（秒，向下取整），时区 +0000，作者 OpenDots <opendots@localhost>。一样返回 null，不一样返回说明。
 */
export function repoHistoryMismatch(sc: Scenario, scope: string): string | null {
  const writes = memoryWritesOf(sc, scope);
  const log = memoryGitLog(memoryRepoDir(sc, scope));
  if (log.length !== writes.length) {
    return `提交 ${log.length} 个，写入记录 ${writes.length} 条：\n  提交：${log.map((c) => `${c.rev}:${c.writeId}`).join(" ")}\n  写入：${writes.map((w) => `${w.rev}:${w.id}`).join(" ")}`;
  }
  for (let i = 0; i < writes.length; i++) {
    const w = writes[i]!;
    const c = log[i]!;
    const sec = Math.floor(Date.parse(w.at) / 1000);
    if (c.writeId !== w.id || c.rev !== w.rev) return `第 ${i + 1} 个提交的尾注是 ${c.rev}:${c.writeId}，应该是 ${w.rev}:${w.id}`;
    if (c.authorTime !== sec || c.committerTime !== sec) return `第 ${i + 1} 个提交的时间是 ${c.authorTime}/${c.committerTime}，应该是 ${sec}（${w.at}）`;
    if (c.authorTz !== "+0000") return `第 ${i + 1} 个提交的时区是 ${c.authorTz}`;
    if (c.authorName !== "OpenDots" || c.authorEmail !== "opendots@localhost") return `第 ${i + 1} 个提交的作者是 ${c.authorName} <${c.authorEmail}>`;
    const by = w.by === "user" ? "user" : `dot ${w.byDotId}`;
    if (c.by !== by) return `第 ${i + 1} 个提交的 OpenDots-By 是 ${c.by}，应该是 ${by}`;
  }
  return null;
}

/** 等到一个仓库的写入全部提交进 git（MemoryRepo.committedRev 追上 headRev）。 */
export async function waitCommitted(sc: Scenario, scope: string): Promise<void> {
  await sc.until(`记忆仓库 ${scope} 提交完`, () => {
    const r = sc.app.store.get("memoryRepos", scope);
    return !!r && r.committedRev === r.headRev;
  });
}

/** 读仓库里的一个文件（不存在返回 null）。 */
export function repoFile(sc: Scenario, scope: string, path: string): string | null {
  const f = join(memoryRepoDir(sc, scope), path);
  return existsSync(f) ? readFileSync(f, "utf8") : null;
}

/** 记忆文件开头的 frontmatter（`---` 之间的 `键: 值`，值原样，不去引号）和正文。 */
export function parseEntryFile(text: string): { front: Record<string, string>; body: string } {
  const m = /^---\n([\s\S]*?)\n---\n\n?([\s\S]*)$/.exec(text);
  if (!m) throw new Error(`不是带 frontmatter 的记忆文件：${text.slice(0, 80)}`);
  const front: Record<string, string> = {};
  for (const line of m[1]!.split("\n")) {
    const i = line.indexOf(": ");
    if (i > 0) front[line.slice(0, i)] = line.slice(i + 2);
  }
  return { front, body: m[2]! };
}

// ---------- 网页上的操作 ----------

export interface WebResponse<T = any> {
  status: number;
  body: T;
}

/** 你在网页上操作：配对过的会话（Cookie），写接口没给 commandId 时自动补一个。 */
export interface WebClient {
  cookie: string;
  get<T = any>(path: string): Promise<WebResponse<T>>;
  post<T = any>(path: string, body?: Record<string, unknown>): Promise<WebResponse<T>>;
  patch<T = any>(path: string, body?: Record<string, unknown>): Promise<WebResponse<T>>;
  request<T = any>(method: string, path: string, body?: Record<string, unknown>): Promise<WebResponse<T>>;
}

/**
 * 用一次性配对码换会话 Cookie，返回网页客户端。场景要用 `http: true` 建。路径不带 `/api/v1` 前缀。
 * 写请求带同源的 Origin。响应体按 JSON 解析（不是 JSON 的给原文）。
 */
export async function webClient(sc: Scenario): Promise<WebClient> {
  if (!sc.app.http) throw new Error("这个场景没有起 HTTP：Scenario.create 时给 http: true");
  const base = `http://127.0.0.1:${sc.app.http.port}`;
  const pairRes = await fetch(sc.app.pairing!.issue(), { redirect: "manual" });
  if (pairRes.status !== 302) throw new Error(`配对失败：HTTP ${pairRes.status}`);
  const cookie = pairRes.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const request = async <T>(method: string, path: string, body?: Record<string, unknown>): Promise<WebResponse<T>> => {
    const headers: Record<string, string> = { cookie };
    let data: string | undefined;
    if (method !== "GET") {
      headers.origin = base;
      headers["content-type"] = "application/json";
      data = JSON.stringify({ commandId: `web-${randomUUID()}`, ...(body ?? {}) });
    }
    const r = await fetch(`${base}/api/v1${path}`, { method, headers, ...(data !== undefined ? { body: data } : {}) });
    const text = await r.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // 不是 JSON 的给原文
    }
    return { status: r.status, body: parsed as T };
  };
  return {
    cookie,
    request,
    get: (path) => request("GET", path),
    post: (path, body) => request("POST", path, body),
    patch: (path, body) => request("PATCH", path, body),
  };
}

// ---------- 以 Dot 的身份提交 ----------

/**
 * Dot 工具调用格式的命令编号：cmd:dot:<这个 Dot 当前的会话>:<随机>:0。决策函数按它认调用方（callerDot）；
 * Scenario.try 只在载荷里有 dotId 时能自己推出来，memory.update / delete 这类载荷里没有 dotId 的用它。
 */
export function dotCommandId(sc: Scenario, dotId: string): string {
  const sid = sc.get("dots", dotId).currentSessionId;
  if (!sid) throw new Error(`Dot ${dotId} 没有当前会话`);
  return `cmd:dot:${sid}:${randomUUID()}:0`;
}

/** 以某个 Dot 的身份直接提交一条命令（不经过模型），返回结果（被拒绝不抛错）。 */
export function dotSubmit(sc: Scenario, dotId: string, body: CommandBodyInput): Promise<CommandOutcome> {
  return sc.try("dot", body, dotCommandId(sc, dotId));
}

// ---------- 系统提示词和批次 ----------

/** 请求开头的系统提示词。 */
export function systemPromptText(ctx: TranscriptContext): string {
  const sys = getInitialSystemMessage(ctx.messages);
  return sys ? getSystemMessageText(sys) : "";
}

/** 系统提示词里的一节（`# 标题` 到下一个 `# ` 一级标题为止，不含标题行）。没有这一节返回 null。 */
export function promptSection(prompt: string, title: string): string | null {
  const head = `# ${title}\n`;
  const at = prompt.startsWith(head) ? 0 : prompt.indexOf(`\n${head}`);
  if (at < 0) return null;
  const start = (at === 0 ? 0 : at + 1) + head.length;
  const next = prompt.indexOf("\n# ", start);
  return prompt.slice(start, next < 0 ? undefined : next).trim();
}

/** 系统提示词里某一节拆出的信封条目。 */
export function promptSectionItems(prompt: string, title: string): EnvelopeItem[] {
  return envelopeItems(promptSection(prompt, title) ?? "");
}

/** 一次请求里平台送进去的批次（不算开头的系统提示词）：角色、文字、拆出的条目，按先后。 */
export function requestBatches(ctx: TranscriptContext): { index: number; role: "user" | "system"; text: string; items: EnvelopeItem[] }[] {
  const sys = getInitialSystemMessage(ctx.messages);
  const out: { index: number; role: "user" | "system"; text: string; items: EnvelopeItem[] }[] = [];
  ctx.messages.forEach((m, index) => {
    if (m === sys || (m.role !== "user" && m.role !== "system")) return;
    const text = m.role === "system" ? getSystemMessageText(m) : textOf(m);
    out.push({ index, role: m.role, text, items: envelopeItems(text) });
  });
  return out;
}
