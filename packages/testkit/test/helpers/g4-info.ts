// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 53～56、62（信息搜集：联网、本地、上限、SSRF、远程 MCP）共用的便利方法：
// HTTP 调用和配对、停在半路的模型回复、工具调用和结果配对、找含某个字符串的文件和数据库行、info.run 的动作记录、
// 把 CONNECT 映射到本机服务器的假代理、解压不完的压缩流。都不联网：服务器只听 127.0.0.1。
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import { connect as netConnect, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import { createGzip } from "node:zlib";
import { getCurrentTools, getInitialSystemMessage, getSystemMessageText, type AssistantMessage, type Tool, type TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, textOf, type InfoStep, type Scenario } from "../../src/index.ts";
import { processTestHome } from "../../src/test-home.ts";

// ---------- HTTP（node:http，Host 头由测试决定） ----------

export interface HttpRes {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/** 调平台的 HTTP 接口。写请求默认带上同源的 Origin。 */
export function call(sc: Scenario, method: string, path: string, opts: { cookie?: string; body?: unknown; origin?: boolean } = {}): Promise<HttpRes> {
  const port = sc.app.http!.port;
  const headers: Record<string, string> = { Host: `127.0.0.1:${port}` };
  if (opts.cookie) headers.Cookie = opts.cookie;
  if (opts.origin !== false && method !== "GET") headers.Origin = `http://127.0.0.1:${port}`;
  const data = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  if (data !== undefined) headers["Content-Type"] = "application/json";
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}

/** 用配对链接换一个登录 Cookie。 */
export async function pair(sc: Scenario): Promise<string> {
  const link = new URL(sc.app.pairing!.issue());
  const res = await call(sc, "GET", link.pathname + link.search);
  if (res.status !== 302) throw new Error(`配对失败：HTTP ${res.status} ${res.body}`);
  return String(res.headers["set-cookie"]![0]).split(";")[0]!;
}

// ---------- 停在半路的模型回复 ----------

export interface HeldStep {
  /** 放进 FauxInfoModel 脚本的那一步。 */
  readonly step: InfoStep;
  /** 模型请求走到这一步时完成。 */
  readonly reached: Promise<TranscriptContext>;
  /** 给出回复（默认一句话，不调工具）。 */
  release(msg?: AssistantMessage): void;
}

/**
 * 一步以后才给的回复：信息搜集任务停在 running（模型请求在途），直到 release。
 * 停止、超时之后也要 release：faux 的回复不响应中止，不给的话运行器要等 5 秒（真实时间）才收尾。
 */
export function heldStep(): HeldStep {
  let give!: (m: AssistantMessage) => void;
  let reach!: (ctx: TranscriptContext) => void;
  const answer = new Promise<AssistantMessage>((r) => (give = r));
  const reached = new Promise<TranscriptContext>((r) => (reach = r));
  const held: HeldStep = {
    step: (ctx) => {
      reach(ctx);
      return answer;
    },
    reached,
    release: (msg = fauxAssistantMessage("先到这里。")) => {
      unreleased.delete(held);
      give(msg);
    },
  };
  unreleased.add(held);
  return held;
}

const unreleased = new Set<HeldStep>();

/**
 * 放掉所有还挂着的模型回复。每个用 heldStep 的文件在 afterEach 里、close 之前调：断言半路失败时挂着的回复没人放，
 * 平台关闭时要等信息搜集的运行器收尾（每个任务真实地等 5 秒），场景关得很慢，还可能超过钩子的时限、留下临时目录。
 */
export function releaseAllHeld(): void {
  for (const h of unreleased) h.release(); // 遍历 Set 时删掉当前项是安全的
}

// ---------- 工具调用和结果配对 ----------

export interface ToolExchange {
  id: string;
  name: string;
  args: Record<string, unknown>;
  /** 工具结果的文字（信息搜集的工具结果包着信封）。 */
  text: string;
}

/** 上下文里的每一次工具调用和它的结果（按 toolCallId 配对；并行执行时结果的先后不一定是调用的先后）。 */
export function toolExchanges(ctx: TranscriptContext): ToolExchange[] {
  const results = new Map<string, string>();
  for (const m of ctx.messages as { role?: string; toolCallId?: string }[]) {
    if (m.role === "toolResult" && m.toolCallId) results.set(m.toolCallId, textOf(m));
  }
  const out: ToolExchange[] = [];
  for (const m of ctx.messages as { role?: string; content?: unknown }[]) {
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const b of m.content as { type?: string; id?: string; name?: string; arguments?: Record<string, unknown> }[]) {
      if (b.type !== "toolCall" || !b.id) continue;
      out.push({ id: b.id, name: b.name ?? "", args: b.arguments ?? {}, text: results.get(b.id) ?? "" });
    }
  }
  return out;
}

/** 这次请求的系统提示词。 */
export function systemPromptOf(ctx: TranscriptContext): string {
  const m = getInitialSystemMessage(ctx.messages);
  return m ? getSystemMessageText(m) : "";
}

/** 这次请求里模型能用的工具（名字、说明、参数）。 */
export function toolsOf(ctx: TranscriptContext): Tool[] {
  return getCurrentTools(ctx.messages);
}

// ---------- 存储里找字符串 ----------

/** 目录下所有文件（递归，不跟符号链接）。 */
export function filesUnder(dir: string): string[] {
  const out: string[] = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(p));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

/** 目录下内容里含有 needle 的文件。 */
export function filesContaining(dir: string, needle: string): string[] {
  return filesUnder(dir).filter((f) => readFileSync(f).includes(needle));
}

/** 一张表的所有行（原样，payload_json 是字符串）。 */
export function tableRows(sc: Scenario, table: string): Record<string, unknown>[] {
  if (!/^[a-z_0-9]+$/.test(table)) throw new Error(`表名不对：${table}`);
  return sc.app.db.raw.prepare(`SELECT * FROM "${table}"`).all() as Record<string, unknown>[];
}

/** 某个信息搜集任务的 info.run 动作记录。 */
export function infoRunEffects(sc: Scenario, infoTaskId: string): { status: string; attempt_count: number; last_error: string | null }[] {
  return sc.app.db.raw
    .prepare("SELECT status, attempt_count, last_error FROM effects WHERE effect_type = 'info.run' AND queue_key = ? ORDER BY created_at")
    .all(`info:${infoTaskId}`) as { status: string; attempt_count: number; last_error: string | null }[];
}

// ---------- 把 CONNECT 映射到本机的假代理 ----------

export interface MappingProxy {
  /** 写进 HTTP_PROXY / HTTPS_PROXY 的地址。 */
  url: string;
  /** 收到的 CONNECT 目标（原样）。 */
  connects: string[];
  close(): Promise<void>;
}

/**
 * 只会 CONNECT 的假代理：目标（`IP:端口`，抓取钉住的是检查过的地址）在 map 里的接到本机 127.0.0.1 的那个端口，
 * 别的一律回 403。场景 56 不放行回环地址：本机网页服务器直接连不到，只能让"公网地址"经这个代理落到本机，
 * 测试照样不联网（map 里的公网地址从来不会真的去连）。
 */
export async function startMappingProxy(map: Record<string, number>): Promise<MappingProxy> {
  const connects: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((_req, res) => {
    res.statusCode = 405;
    res.end();
  });
  server.on("connection", (s: Socket) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  server.on("connect", (req: IncomingMessage, client: Socket, head: Buffer) => {
    const target = req.url ?? "";
    connects.push(target);
    const port = map[target];
    if (port === undefined) {
      client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const upstream = netConnect({ host: "127.0.0.1", port }, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    sockets.add(upstream);
    upstream.on("close", () => sockets.delete(upstream));
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    connects,
    close: () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  };
}

/** 平台自己的环境变量（和外壳默认的一样只给最少的几个），加上代理。 */
export function proxyHostEnv(proxyUrl: string): Record<string, string> {
  return { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: processTestHome(), LANG: "C.UTF-8", HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl };
}

// ---------- 解压不完的压缩流（场景 56 的压缩炸弹） ----------

export interface EndlessGzip {
  port: number;
  /** 收到的请求数。 */
  readonly requests: number;
  /** 写进压缩流的解压后字节数（每次 1 MB）。 */
  readonly plainBytesWritten: number;
  /** 全部写完了（没被客户端提前断开）。 */
  readonly finished: boolean;
  /** 客户端在写完之前就断开了连接。 */
  readonly clientClosed: Promise<void>;
  close(): Promise<void>;
}

/**
 * 一个只听 127.0.0.1 的服务器：回 `Content-Encoding: gzip` 的纯文本，解压后是 totalMb MB 的随机字母数字（base64），
 * 按 1 MB 一块边压边发（每块之后 flush），客户端断开就停。内容几乎压不小，所以发送受 TCP 背压牵制：
 * 平台按解压后的字节计数、到 fetchMaxBytes 就中止的话，服务器远没写完就看到连接断开；读完再截断的话会写到结尾。
 * （高压缩比的那一面由场景里 20 MB 的静态压缩炸弹测：压缩后远小于上限，解压后远超过上限。）
 */
export async function startEndlessGzip(totalMb = 64): Promise<EndlessGzip> {
  const sockets = new Set<Socket>();
  const block = Buffer.from(randomBytes(768 * 1024).toString("base64"));
  let requests = 0;
  let plain = 0;
  let finished = false;
  let markClosed!: () => void;
  const clientClosed = new Promise<void>((r) => (markClosed = r));
  const server = createServer((_req, res) => {
    requests++;
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "content-encoding": "gzip" });
    const gz = createGzip();
    gz.pipe(res);
    let stopped = false;
    res.on("close", () => {
      if (!finished) markClosed();
      stopped = true;
      gz.destroy();
    });
    let left = totalMb;
    const pump = (): void => {
      while (!stopped && left > 0) {
        left--;
        plain += block.length;
        const more = gz.write(block);
        gz.flush();
        if (!more) {
          gz.once("drain", pump);
          return;
        }
      }
      if (!stopped && left === 0) {
        finished = true;
        gz.end();
      }
    };
    pump();
  });
  server.on("connection", (s: Socket) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: (server.address() as AddressInfo).port,
    get requests() {
      return requests;
    },
    get plainBytesWritten() {
      return plain;
    },
    get finished() {
      return finished;
    },
    clientClosed,
    close: () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  };
}
