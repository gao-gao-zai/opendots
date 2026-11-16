// SPDX-License-Identifier: GPL-3.0-or-later
// HTTP 层测试用的假实现：读模型（基于 core 的 MemoryState）、命令队列、事件源、时钟、定时器。
import { sep } from "node:path";
import { eventStream, type Command, type CommandOutcome, type EventBody, type Item, type DotMessage, type StoredEvent } from "@opendots/contracts";
// 直接引用 memory.ts：core 的入口还会加载 decide 和各 handler，这里用不到
import { MemoryState } from "../../../core/src/memory.ts";
import type {
  Clock,
  CommandSink,
  EventFeed,
  OutputChunk,
  MemorySearchOptions,
  MemorySearchResult,
  OutputFeed,
  ReadStore,
  Receipt,
  SecretVault,
  WebSession,
  WebSessionStore,
} from "../types.ts";
import { PairingManager } from "./auth.ts";
import { createHttpApp } from "./app.ts";
import { memoryMatches, searchTerms } from "./memory-reads.ts";
import type { HttpAppDeps } from "./deps.ts";
import type { Scheduler } from "./sse.ts";

export const PORT = 4100;
export const BASE = `http://127.0.0.1:${PORT}`;
export const T0 = Date.parse("2026-11-15T00:00:00.000Z");

export class FakeClock implements Clock {
  ms: number;
  constructor(ms = T0) {
    this.ms = ms;
  }
  now(): string {
    return new Date(this.ms).toISOString();
  }
  nowMs(): number {
    return this.ms;
  }
  advance(ms: number): void {
    this.ms += ms;
  }
}

/** 内存读模型加上回执、事件分页、Dot 消息和条目分页。 */
export class FakeReadStore extends MemoryState implements ReadStore {
  readonly receipts = new Map<string, Receipt>();
  readonly stored: StoredEvent[] = [];
  /** eventsAfter 每次被调用时触发（模拟补发期间有新事件提交）。 */
  onEventsAfter: ((after: number) => void) | null = null;
  eventsAfterCalls = 0;

  append(body: EventBody, commandId: string | null = null): StoredEvent {
    this.applyEvent(body, commandId);
    const s = eventStream(body);
    const e: StoredEvent = {
      sequence: this.sequence,
      eventId: `evt_${this.sequence}`,
      streamKind: s.kind,
      streamId: s.id,
      streamVersion: 1,
      commandId,
      occurredAt: new Date(T0).toISOString(),
      body,
    };
    this.stored.push(e);
    return e;
  }

  receipt(commandId: string): Receipt | null {
    return this.receipts.get(commandId) ?? null;
  }

  eventsAfter(after: number, limit: number, streams?: { kind: string; id: string }[]): StoredEvent[] {
    this.eventsAfterCalls += 1;
    this.onEventsAfter?.(after);
    return this.stored
      .filter((e) => e.sequence > after)
      .filter((e) => !streams || streams.length === 0 || streams.some((s) => s.kind === e.streamKind && s.id === e.streamId))
      .slice(0, limit);
  }

  /** searchMemories 收到的参数（测试核对用）。 */
  readonly searchCalls: { dotId: string; query: string; opts: MemorySearchOptions }[] = [];
  /** 逐条扫描 live 的记忆（和 SQLite 版的扫描办法一样，按更新时间倒序）。 */
  searchMemories(dotId: string, query: string, opts: MemorySearchOptions): MemorySearchResult {
    this.searchCalls.push({ dotId, query, opts });
    const terms = searchTerms(query);
    const rows = this.find("memories", { dotId, status: "live" }, { orderBy: "updatedAt", desc: true })
      .filter((m) => !opts.type || m.type === opts.type)
      .filter((m) => memoryMatches(m, terms))
      .slice(0, opts.limit);
    return { hits: rows.map((memory) => ({ memory, snippet: memory.description })), method: "scan" };
  }

  dotMessages(sessionId: string, after: number, limit: number): DotMessage[] {
    return this.find("dotMessages", { sessionId }, { orderBy: "ordinal" })
      .filter((m) => m.ordinal > after)
      .slice(0, limit);
  }

  items(agentId: string, after: number, limit: number): Item[] {
    return this.find("items", { agentId }, { orderBy: "ordinal" })
      .filter((m) => m.ordinal > after)
      .slice(0, limit);
  }
}

export class FakeFeed implements EventFeed, OutputFeed {
  readonly listeners = new Set<(e: StoredEvent) => void>();
  readonly outputListeners = new Set<(c: OutputChunk) => void>();
  subscribe(listener: (e: StoredEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  publish(e: StoredEvent): void {
    for (const l of this.listeners) l(e);
  }
  publishOutput(chunk: OutputChunk): void {
    for (const l of this.outputListeners) l(chunk);
  }
  subscribeOutput(listener: (c: OutputChunk) => void): () => void {
    this.outputListeners.add(listener);
    return () => this.outputListeners.delete(listener);
  }
}

export class FakeSink implements CommandSink {
  readonly commands: Command[] = [];
  respond: (cmd: Command) => CommandOutcome = (cmd) => ({
    status: "accepted",
    commandId: cmd.commandId,
    sequence: 7,
    result: null,
    duplicate: false,
  });
  async submit(cmd: Command): Promise<CommandOutcome> {
    this.commands.push(cmd);
    return this.respond(cmd);
  }
  get last(): Command | undefined {
    return this.commands[this.commands.length - 1];
  }
}

export class FakeSessions implements WebSessionStore {
  readonly rows = new Map<string, WebSession>();
  touches = 0;
  put(s: WebSession): void {
    this.rows.set(s.sessionHash, s);
  }
  get(h: string): WebSession | null {
    return this.rows.get(h) ?? null;
  }
  touch(h: string, at: string): void {
    const s = this.rows.get(h);
    if (s) {
      this.touches += 1;
      this.rows.set(h, { ...s, lastSeenAt: at });
    }
  }
  delete(h: string): void {
    this.rows.delete(h);
  }
}

export class FakeVault implements SecretVault {
  readonly encrypted: string[] = [];
  encrypt(plaintext: string): { ciphertext: string; nonce: string } {
    this.encrypted.push(plaintext);
    const n = this.encrypted.length;
    return { ciphertext: `ct-${n}`, nonce: `nonce-${n}` };
  }
  reveal(): string | null {
    return null;
  }
  /** 已知的密钥值（测试脱敏用）。 */
  secretValues: { name: string; value: string }[] = [];
  values(): { name: string; value: string }[] {
    return this.secretValues;
  }
}

/** 手动触发的定时器。 */
export class ManualScheduler implements Scheduler {
  private next = 1;
  readonly timers = new Map<number, { fn: () => void; ms: number }>();
  setInterval(fn: () => void, ms: number): unknown {
    const id = this.next++;
    this.timers.set(id, { fn, ms });
    return id;
  }
  clearInterval(h: unknown): void {
    this.timers.delete(h as number);
  }
  tick(): void {
    for (const t of this.timers.values()) t.fn();
  }
}

export interface Harness {
  app: ReturnType<typeof createHttpApp>;
  deps: HttpAppDeps;
  store: FakeReadStore;
  sink: FakeSink;
  feed: FakeFeed;
  clock: FakeClock;
  sessions: FakeSessions;
  vault: FakeVault;
  pairing: PairingManager;
  scheduler: ManualScheduler;
  files: Map<string, string>;
  /** 配对后拿到的 Cookie 头（"od_session=…"）。 */
  cookie: string;
  request(method: string, path: string, init?: RequestOptions): Promise<Response>;
}

export interface RequestOptions {
  body?: unknown;
  headers?: Record<string, string>;
  /** 默认带上配对得到的 Cookie。 */
  cookie?: string | null;
  origin?: string | null;
  host?: string;
}

export async function makeHarness(overrides: Partial<HttpAppDeps> = {}): Promise<Harness> {
  const clock = new FakeClock();
  const store = new FakeReadStore();
  const sink = new FakeSink();
  const feed = new FakeFeed();
  const sessions = new FakeSessions();
  const vault = new FakeVault();
  const scheduler = new ManualScheduler();
  const pairing = new PairingManager({ port: PORT, clock });
  const files = new Map<string, string>();
  const deps: HttpAppDeps = {
    sink,
    feed,
    output: feed,
    store,
    clock,
    ids: { newId: (kind) => `${kind}_x` },
    vault,
    sessions,
    pairing,
    systemInfo: async () => ({
      version: "0.1.0",
      dataDir: "/data",
      platform: "linux",
      checks: {
        node: { version: "26.0.0", ok: true },
        sqlite: { version: "3.50", fts5: true, trigram: true },
        git: { version: "2.50", ok: true },
      },
      codex: { version: "0.169.0", loggedIn: true, models: [], windowsSandbox: null, message: null },
      maxConcurrentAgents: 4,
      runningAgents: 0,
    }),
    port: PORT,
    readTextFile: async (p) => {
      const v = files.get(p);
      if (v === undefined) throw new Error(`ENOENT: ${p}`);
      return v;
    },
    // 按 files 里的路径列出目录下一层的名字；一个都没有时当目录不存在（code=ENOENT，和 fs.readdir 一样）
    listDir: async (dir) => {
      const prefix = dir.endsWith(sep) ? dir : `${dir}${sep}`;
      const names = new Set<string>();
      for (const k of files.keys()) if (k.startsWith(prefix)) names.add(k.slice(prefix.length).split(sep)[0]!);
      if (names.size === 0) throw Object.assign(new Error(`ENOENT: ${dir}`), { code: "ENOENT" });
      return [...names];
    },
    scheduler,
    ...overrides,
  };
  const app = createHttpApp(deps);
  const h: Harness = {
    app,
    deps,
    store,
    sink,
    feed,
    clock,
    sessions,
    vault,
    pairing,
    scheduler,
    files,
    cookie: "",
    request(method, path, init = {}) {
      const headers: Record<string, string> = { Host: init.host ?? `127.0.0.1:${PORT}`, ...init.headers };
      const cookie = init.cookie === undefined ? h.cookie : init.cookie;
      if (cookie) headers.Cookie = cookie;
      const origin = init.origin === undefined ? BASE : init.origin;
      if (origin) headers.Origin = origin;
      let body: string | undefined;
      if (init.body !== undefined) {
        body = typeof init.body === "string" ? init.body : JSON.stringify(init.body);
        headers["Content-Type"] = "application/json";
      }
      return Promise.resolve(app.request(`${BASE}${path}`, { method, headers, body }));
    },
  };
  h.cookie = await pair(h);
  return h;
}

/** 走一遍配对，返回 Cookie 头。 */
export async function pair(h: Pick<Harness, "pairing" | "request">): Promise<string> {
  const url = new URL(h.pairing.issue());
  const res = await h.request("GET", `${url.pathname}${url.search}`, { cookie: null, origin: null });
  const set = res.headers.get("set-cookie") ?? "";
  const first = set.split(";")[0] ?? "";
  if (res.status !== 302 || !first.startsWith("od_session=")) throw new Error(`配对失败：${res.status}`);
  return first;
}

// ---- SSE 读取 ----

export interface ParsedFrame {
  id?: string;
  event?: string;
  data?: string;
  comment?: string;
}

export function parseFrames(text: string): ParsedFrame[] {
  const out: ParsedFrame[] = [];
  for (const block of text.split("\n\n")) {
    if (block === "") continue;
    const f: ParsedFrame = {};
    for (const line of block.split("\n")) {
      if (line.startsWith(":")) f.comment = line.slice(1).trim();
      else if (line.startsWith("id: ")) f.id = line.slice(4);
      else if (line.startsWith("event: ")) f.event = line.slice(7);
      else if (line.startsWith("data: ")) f.data = f.data === undefined ? line.slice(6) : `${f.data}\n${line.slice(6)}`;
    }
    out.push(f);
  }
  return out;
}

/** 逐块读 SSE，攒够 n 帧就返回（只在确定已有数据时调用，不等待时间）。 */
export class SseReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder = new TextDecoder();
  private text = "";
  private consumed = 0;
  constructor(body: ReadableStream<Uint8Array>) {
    this.reader = body.getReader();
  }
  async frames(n: number): Promise<ParsedFrame[]> {
    for (;;) {
      const complete = this.text.slice(this.consumed);
      const end = complete.lastIndexOf("\n\n");
      if (end >= 0) {
        const got = parseFrames(complete.slice(0, end + 2));
        if (got.length >= n) {
          // 只消费前 n 帧
          const blocks = complete.slice(0, end + 2).split("\n\n").filter((b) => b !== "");
          const used = blocks.slice(0, n).join("\n\n").length + 2;
          this.consumed += used;
          return got.slice(0, n);
        }
      }
      const { value, done } = await this.reader.read();
      if (done) throw new Error("SSE 流已结束");
      this.text += this.decoder.decode(value, { stream: true });
    }
  }
  async cancel(): Promise<void> {
    await this.reader.cancel();
  }
}
