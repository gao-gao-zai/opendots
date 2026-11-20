// SPDX-License-Identifier: GPL-3.0-or-later
// 小程序 opendots-mcp（m5-spec 5.9）：让你终端里的 Claude Code、Codex 经 stdio 用 OpenDots 的 /mcp。
// 发布时单独打成 opendots-mcp.mjs，用安装包附带的 Node 跑：只用 Node 内置模块和 fetch，不依赖 MCP SDK，也不引用别的源文件
// （配置目录的算法照抄 runtime/master-key.ts 的 masterKeyConfigDir，单测核对两者一致）。
//
// 子命令：
//   pair <配对码> [--url <地址>]     领取令牌，写令牌文件，打印下一步的命令（令牌本身不打印）
//   --token-file <路径> [--url <地址>] 桥接：标准输入一行一条 JSON-RPC 消息，POST 到 <url>/mcp，响应写到标准输出
//   status --token-file <路径>       调 GET /api/v1/api-tokens/self，打印名字、档位、到期时间
// 令牌不出现在命令行、环境变量、stderr 里。
//
// 这个文件只当库用（runShim、processIo 和测试用的函数），不判断"是不是主模块"（m6-spec 3.2 第 3 步、m6-checks F13）：
// 那个判断经符号链接跑时不成立（什么都不做、以 0 退出），打成单文件后又和入口自己的调用叠在一起跑两遍。
// 入口是只做 runShim(processIo(...)) 的 cli/mcp-shim-main.ts：开发时 `node packages/server/src/cli/mcp-shim-main.ts`，
// 打包后是它打成的 app/opendots-mcp.mjs。
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { createInterface } from "node:readline";

export const SHIM_DEFAULT_URL = "http://127.0.0.1:7787";
export const SHIM_SERVER_NAME = "opendots";
export const TOKEN_FILE_VERSION = 1;
export const NOT_RUNNING = "OpenDots 没有在运行";
export const TOKEN_INVALID = "令牌已失效（吊销或过期），请在网页上重新建";
/** 令牌编号（tok_<uuidv7>）和令牌原文（odt_ 后跟 43 个 base64url 字符）的样子：领取的响应不对就不写文件（审查 D-MCP-3）。 */
const TOKEN_ID_RE = /^tok_[A-Za-z0-9_-]{1,100}$/;
const CLIENT_TOKEN_RE = /^odt_[A-Za-z0-9_-]{43}$/;
export const PRIVATE_TMP_REFUSAL =
  "opendots-mcp 拒绝启动：TMPDIR 在 OpenDots 数据目录的私有临时目录下，说明是 OpenDots 自己的 Agent 或 Dot 启动了它。它们不能用你的令牌。";

export interface ShimIo {
  argv: string[];
  env: Readonly<Record<string, string | undefined>>;
  platform: NodeJS.Platform;
  home: string;
  stdin: NodeJS.ReadableStream;
  stdout: { write(s: string): unknown };
  stderr: { write(s: string): unknown };
  fetch: typeof fetch;
  /** 打印给 claude / codex 的命令里用的 Node 和脚本路径。 */
  nodePath: string;
  scriptPath: string;
}

export interface TokenFile {
  version: 1;
  url: string;
  tokenId: string;
  token: string;
}

function pathFor(platform: NodeJS.Platform) {
  return platform === "win32" ? win32 : posix;
}

/** OpenDots 的配置目录（D-171 第 1 点），和 runtime/master-key.ts 的 masterKeyConfigDir 一样。 */
export function shimConfigDir(env: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform, home: string): string {
  const p = pathFor(platform);
  if (platform === "win32") return p.join(env.APPDATA || p.join(home, "AppData", "Roaming"), "OpenDots");
  if (platform === "darwin") return p.join(home, "Library", "Application Support", "OpenDots");
  const xdg = env.XDG_CONFIG_HOME;
  const base = xdg && p.isAbsolute(xdg) ? xdg : p.join(home, ".config");
  return p.join(base, "opendots");
}

/** 令牌文件所在的目录：`<配置目录>/clients`。这个目录在 Agent 的拒绝读取清单里（api-tokens.ts 的 clientTokenDenyEntries）。 */
export function clientTokenDir(env: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform, home: string): string {
  return pathFor(platform).join(shimConfigDir(env, platform, home), "clients");
}

function under(p: ReturnType<typeof pathFor>, child: string, parent: string, platform: NodeJS.Platform): boolean {
  const norm = (s: string) => (platform === "win32" ? p.resolve(s).toLowerCase() : p.resolve(s));
  const rel = p.relative(norm(parent), norm(child));
  return rel === "" || (!rel.startsWith("..") && !p.isAbsolute(rel));
}

/** Dot 的大脑进程的私有临时目录 `<数据目录>/dots/<dotId>/<codex|claude>/tmp`（m5-spec 2.13）：是这个形状就返回数据目录。 */
function dotTmpDataDir(p: ReturnType<typeof pathFor>, dir: string, platform: NodeJS.Platform): string | null {
  const name = (s: string) => (platform === "win32" ? p.basename(s).toLowerCase() : p.basename(s));
  const brainDir = p.dirname(dir);
  const dotDir = p.dirname(brainDir);
  const dotsDir = p.dirname(dotDir);
  if (name(dir) !== "tmp" || !DOT_BRAIN_DIRS.includes(name(brainDir)) || name(dotsDir) !== "dots" || dotDir === dotsDir) return null;
  const data = p.dirname(dotsDir);
  return data === dotsDir ? null : data;
}

const DOT_BRAIN_DIRS: readonly string[] = ["codex", "claude"];

/**
 * TMPDIR 是不是在某个 OpenDots 数据目录的私有临时目录下（m5-spec 5.10 第 3 点）：`<数据目录>/tmp`（D-170，Agent 的），
 * 或者 `<数据目录>/dots/<dotId>/<codex|claude>/tmp`（2.13，Dot 的大脑进程的）。
 * 数据目录认三种：OPENDOTS_DATA_DIR、默认的 ~/.opendots、往上找到的有 opendots.db 的目录（搬到别处、用指针文件的）。
 */
export function inPrivateTmp(env: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform, home: string, fileExists: (path: string) => boolean = existsSync): boolean {
  const p = pathFor(platform);
  const dirs = [env.TMPDIR, env.TMP, env.TEMP].filter((d): d is string => typeof d === "string" && d.trim() !== "" && p.isAbsolute(d));
  const dataDirs = [env.OPENDOTS_DATA_DIR, p.join(home, ".opendots")].filter((d): d is string => typeof d === "string" && d.trim() !== "" && p.isAbsolute(d));
  const isDataDir = (d: string) => fileExists(p.join(d, "opendots.db")) || dataDirs.some((data) => under(p, d, data, platform) && under(p, data, d, platform));
  for (const dir of dirs) {
    if (dataDirs.some((data) => under(p, dir, p.join(data, "tmp"), platform))) return true;
    let cur = p.resolve(dir);
    for (;;) {
      const parent = p.dirname(cur);
      if (parent === cur) break;
      if (p.basename(cur) === "tmp" && fileExists(p.join(parent, "opendots.db"))) return true;
      const data = dotTmpDataDir(p, cur, platform);
      if (data !== null && isDataDir(data)) return true;
      cur = parent;
    }
  }
  return false;
}

interface Parsed {
  command: "pair" | "status" | "bridge" | "help";
  code?: string;
  url?: string;
  tokenFile?: string;
  error?: string;
}

export function parseArgs(argv: readonly string[]): Parsed {
  const out: Parsed = { command: "bridge" };
  const rest = [...argv];
  if (rest[0] === "pair" || rest[0] === "status") out.command = rest.shift() as "pair" | "status";
  else if (rest[0] === "help" || rest[0] === "--help" || rest[0] === "-h") return { command: "help" };
  while (rest.length > 0) {
    const a = rest.shift()!;
    if (a === "--url") out.url = rest.shift();
    else if (a === "--token-file") out.tokenFile = rest.shift();
    else if (out.command === "pair" && out.code === undefined && !a.startsWith("--")) out.code = a;
    else return { ...out, error: `不认识的参数：${a}` };
  }
  if (out.command === "pair" && !out.code) out.error = "要给配对码：opendots-mcp pair <配对码> [--url <地址>]";
  if ((out.command === "bridge" || out.command === "status") && !out.tokenFile) out.error = "要给 --token-file <令牌文件>";
  return out;
}

const USAGE = [
  "用法：",
  "  opendots-mcp pair <配对码> [--url <地址>]",
  "  opendots-mcp --token-file <令牌文件> [--url <地址>]",
  "  opendots-mcp status --token-file <令牌文件>",
  "",
].join("\n");

function trimUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

/** 先写临时文件再改名；目录 0700，文件 0600（m5-spec 5.9）。 */
export function writeTokenFile(dir: string, platform: NodeJS.Platform, data: TokenFile): string {
  const p = pathFor(platform);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (platform !== "win32") chmodSync(dir, 0o700);
  const file = p.join(dir, `${data.tokenId}.json`);
  // 文件名来自服务端给的 tokenId：不管它长什么样，都只能落在 clients 目录里面（审查 D-MCP-3）。
  if (!TOKEN_ID_RE.test(data.tokenId) || p.dirname(p.resolve(file)) !== p.resolve(dir)) throw new Error("令牌编号的格式不对");
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    if (platform !== "win32") chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  return file;
}

export function readTokenFile(path: string): TokenFile {
  const v = JSON.parse(readFileSync(path, "utf8")) as Partial<TokenFile>;
  if (v.version !== TOKEN_FILE_VERSION || typeof v.url !== "string" || typeof v.token !== "string" || typeof v.tokenId !== "string") {
    throw new Error("令牌文件的格式不对");
  }
  return v as TokenFile;
}

function quote(s: string): string {
  return `"${s.replace(/"/g, '\\"')}"`;
}

/** pair 之后打印的命令（网页上也显示）：先删掉同名的（重新配对时，V16：同名再加一次会失败），再加。 */
export function nextStepCommands(nodePath: string, scriptPath: string, tokenFile: string): string[] {
  const tail = `-- ${quote(nodePath)} ${quote(scriptPath)} --token-file ${quote(tokenFile)}`;
  return [
    `claude mcp remove --scope user ${SHIM_SERVER_NAME}`,
    `claude mcp add --scope user ${SHIM_SERVER_NAME} ${tail}`,
    `codex mcp remove ${SHIM_SERVER_NAME}`,
    `codex mcp add ${SHIM_SERVER_NAME} ${tail}`,
  ];
}

async function apiError(res: Response): Promise<string> {
  try {
    const v = (await res.json()) as { error?: { message?: unknown } };
    if (typeof v.error?.message === "string") return v.error.message;
  } catch {
    // 不是 JSON
  }
  return `HTTP ${res.status}`;
}

async function pair(io: ShimIo, code: string, urlArg: string | undefined): Promise<number> {
  const url = trimUrl(urlArg ?? SHIM_DEFAULT_URL);
  let res: Response;
  try {
    res = await io.fetch(`${url}/api/v1/api-tokens/claim`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) });
  } catch {
    io.stderr.write(`${NOT_RUNNING}（${url}）\n`);
    return 1;
  }
  if (!res.ok) {
    io.stderr.write(`领取失败：${await apiError(res)}\n`);
    return 1;
  }
  const v = (await res.json().catch(() => null)) as { tokenId?: unknown; token?: unknown; name: string; scope: string; expiresAt: string | null } | null;
  // 文件名用的是 tokenId：核对过样子再写（审查 D-MCP-3）。
  if (!v || typeof v.tokenId !== "string" || !TOKEN_ID_RE.test(v.tokenId) || typeof v.token !== "string" || !CLIENT_TOKEN_RE.test(v.token)) {
    io.stderr.write("领取失败：服务端的响应不对\n");
    return 1;
  }
  const dir = clientTokenDir(io.env, io.platform, io.home);
  const file = writeTokenFile(dir, io.platform, { version: TOKEN_FILE_VERSION, url, tokenId: v.tokenId, token: v.token });
  const lines = [
    `已领取令牌「${v.name}」（档位 ${v.scope}，${v.expiresAt ? `到期 ${v.expiresAt}` : "永不过期"}）。`,
    `令牌文件：${file}（只有你能读）`,
    "",
    "接到 Claude Code（重新配对时先运行第一条删掉旧的）：",
    ...nextStepCommands(io.nodePath, io.scriptPath, file)
      .slice(0, 2)
      .map((s) => `  ${s}`),
    "接到 Codex（重新配对时先运行第一条）：",
    ...nextStepCommands(io.nodePath, io.scriptPath, file)
      .slice(2)
      .map((s) => `  ${s}`),
    "",
  ];
  io.stdout.write(lines.join("\n"));
  return 0;
}

async function status(io: ShimIo, tokenFile: string, urlArg: string | undefined): Promise<number> {
  const tf = readTokenFile(tokenFile);
  const url = trimUrl(urlArg ?? tf.url);
  let res: Response;
  try {
    res = await io.fetch(`${url}/api/v1/api-tokens/self`, { headers: { Authorization: `Bearer ${tf.token}` } });
  } catch {
    io.stderr.write(`${NOT_RUNNING}（${url}）\n`);
    return 1;
  }
  if (res.status === 401) {
    io.stderr.write(`${TOKEN_INVALID}\n`);
    return 1;
  }
  if (!res.ok) {
    io.stderr.write(`查询失败：${await apiError(res)}\n`);
    return 1;
  }
  const v = (await res.json()) as { name: string; scope: string; expiresAt: string | null };
  io.stdout.write(`令牌「${v.name}」，档位 ${v.scope}，${v.expiresAt ? `到期 ${v.expiresAt}` : "永不过期"}\n`);
  return 0;
}

type JsonRpcId = string | number | null;

function rpcError(id: JsonRpcId, code: number, message: string): string {
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
}

/** 这一行要不要等响应：有 id 的请求要；通知（没有 id）不等（批量里有一条请求就等）。 */
function requestIds(msg: unknown): JsonRpcId[] {
  const list = Array.isArray(msg) ? msg : [msg];
  const out: JsonRpcId[] = [];
  for (const m of list) {
    if (m && typeof m === "object" && "id" in m && "method" in m) out.push((m as { id: JsonRpcId }).id);
  }
  return out;
}

/** text/event-stream 的响应里的每条消息（enableJsonResponse 时不会有，以防万一）。 */
function sseMessages(text: string): string[] {
  const out: string[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trimStart())
      .join("\n");
    if (data.trim() !== "") out.push(data);
  }
  return out;
}

function oneLine(json: string): string {
  try {
    return JSON.stringify(JSON.parse(json));
  } catch {
    return json.replace(/\r?\n/g, " ");
  }
}

interface RpcReply {
  id?: JsonRpcId;
  result?: { protocolVersion?: unknown };
  error?: { code?: unknown; message?: unknown };
}

/** 服务端对整条请求的错误：id 是 null，带 error。 */
function isWholeRequestError(x: RpcReply | null): x is RpcReply & { error: { code?: unknown; message?: unknown } } {
  return !!x && typeof x === "object" && x.id === null && !!x.error && typeof x.error === "object";
}

class FatalTokenError extends Error {}

async function bridge(io: ShimIo, tokenFile: string, urlArg: string | undefined): Promise<number> {
  const tf = readTokenFile(tokenFile);
  const url = `${trimUrl(urlArg ?? tf.url)}/mcp`;
  let protocolVersion: string | null = null;
  let fatal = false;
  const pending = new Set<Promise<void>>();
  const write = (line: string) => io.stdout.write(`${line}\n`);

  async function forward(line: string): Promise<void> {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      write(rpcError(null, -32700, "Parse error"));
      return;
    }
    const idsOf = requestIds(msg);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${tf.token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (protocolVersion) headers["MCP-Protocol-Version"] = protocolVersion;
    let res: Response;
    try {
      res = await io.fetch(url, { method: "POST", headers, body: line });
    } catch {
      // 连不上：对这个请求回错误，不退出，下一次请求再试
      for (const id of idsOf) write(rpcError(id, -32000, NOT_RUNNING));
      return;
    }
    if (res.status === 401) {
      for (const id of idsOf) write(rpcError(id, -32001, TOKEN_INVALID));
      throw new FatalTokenError(TOKEN_INVALID);
    }
    // 通知：不等响应体
    if (idsOf.length === 0) {
      void res.body?.cancel().catch(() => {});
      return;
    }
    const text = await res.text();
    const ct = res.headers.get("content-type") ?? "";
    const bodies = ct.includes("text/event-stream") ? sseMessages(text) : [text];
    let wrote = false;
    const answered = new Set<JsonRpcId>();
    // id:null 的错误说的是整条请求（请求体太大、格式不对）：客户端认不出是回哪条的，会一直等。
    // 不原样转出，换成这一行里还没回的请求的 id，每条各回一个（审查 D-MCP-2）。
    let whole: { code: number; message: string } | null = null;
    for (const b of bodies) {
      let v: unknown;
      try {
        v = JSON.parse(b);
      } catch {
        continue;
      }
      if (v && typeof v === "object" && ("jsonrpc" in v || Array.isArray(v))) {
        const r = (Array.isArray(v) ? v : [v]) as RpcReply[];
        for (const x of r) if (typeof x?.result?.protocolVersion === "string") protocolVersion = x.result.protocolVersion;
        const kept = r.filter((x) => !isWholeRequestError(x));
        for (const x of r) {
          if (isWholeRequestError(x)) whole ??= { code: typeof x.error.code === "number" ? x.error.code : -32000, message: typeof x.error.message === "string" ? x.error.message : `OpenDots 回了 HTTP ${res.status}` };
          else if (x && typeof x === "object" && "id" in x) answered.add(x.id ?? null);
        }
        if (kept.length === 0) continue;
        write(kept.length === r.length ? oneLine(b) : JSON.stringify(Array.isArray(v) ? kept : kept[0]));
        wrote = true;
      }
    }
    if (whole) {
      for (const id of idsOf) if (!answered.has(id)) write(rpcError(id, whole.code, whole.message));
    } else if (!wrote) {
      let message = `OpenDots 回了 HTTP ${res.status}`;
      try {
        const v = JSON.parse(text) as { error?: { message?: unknown } };
        if (typeof v.error?.message === "string") message = v.error.message;
      } catch {
        // 不是 JSON
      }
      for (const id of idsOf) write(rpcError(id, -32000, message));
    }
  }

  const rl = createInterface({ input: io.stdin, crlfDelay: Infinity });
  let exitCode = 0;
  for await (const raw of rl) {
    if (fatal) break;
    const line = raw.trim();
    if (line === "") continue;
    const p = forward(line)
      .catch((err: unknown) => {
        if (err instanceof FatalTokenError) {
          if (!fatal) io.stderr.write(`${TOKEN_INVALID}\n`);
          fatal = true;
          exitCode = 1;
          rl.close();
        } else {
          io.stderr.write(`opendots-mcp 出错：${err instanceof Error ? err.message : String(err)}\n`);
        }
      })
      .finally(() => pending.delete(p));
    pending.add(p);
  }
  await Promise.all(pending);
  return exitCode;
}

export async function runShim(io: ShimIo): Promise<number> {
  if (inPrivateTmp(io.env, io.platform, io.home)) {
    io.stderr.write(`${PRIVATE_TMP_REFUSAL}\n`);
    return 2;
  }
  const a = parseArgs(io.argv);
  if (a.command === "help") {
    io.stdout.write(USAGE);
    return 0;
  }
  if (a.error) {
    io.stderr.write(`${a.error}\n${USAGE}`);
    return 2;
  }
  try {
    if (a.command === "pair") return await pair(io, a.code!, a.url);
    if (a.command === "status") return await status(io, a.tokenFile!, a.url);
    return await bridge(io, a.tokenFile!, a.url);
  } catch (err) {
    // 错误信息里不带令牌：只有文件路径和原因
    io.stderr.write(`opendots-mcp 出错：${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

/**
 * 真的进程的标准输入输出、环境（入口 mcp-shim-main.ts 用）。scriptPath 是入口文件自己的路径（入口的 fileURLToPath(import.meta.url)，
 * Node 跑主模块时已经解析过链接）：pair 打印的命令照它拼，所以必须是能直接跑的入口，不能是这个库文件。
 */
export function processIo(scriptPath: string): ShimIo {
  return {
    argv: process.argv.slice(2),
    env: process.env,
    platform: process.platform,
    home: homedir(),
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    fetch: globalThis.fetch,
    nodePath: process.execPath,
    scriptPath,
  };
}
