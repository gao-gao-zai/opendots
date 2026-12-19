// SPDX-License-Identifier: MIT
// 测试用的假 SDK 和夹具读取。夹具（fixtures/*.jsonl）是 spike 环境里录的真 SDK 消息：SDK 0.3.326、claude 2.1.326、
// 127.0.0.1 上的假 Messages API、假密钥，没调真模型。每行一条 SDK 消息；`__pushed`、`__canUseTool`、
// `__interruptResult` 这几种是录制脚本记下的动作（推入的消息、canUseTool 的参数、interrupt() 的回执）。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  SdkAccountInfo,
  SdkContextUsage,
  SdkInitializeResponse,
  SdkInterruptResponse,
  SdkMessage,
  SdkModelInfo,
  SdkModule,
  SdkMcpToolDefinition,
  SdkZodSchema,
  SdkOptions,
  SdkQuery,
  SdkUserMessageIn,
} from "../src/sdk-types.ts";

const here = path.dirname(fileURLToPath(import.meta.url));

export type FixtureEntry =
  | { kind: "message"; message: SdkMessage }
  | { kind: "pushed"; message: SdkUserMessageIn }
  | { kind: "canUseTool"; toolName: string; input: Record<string, unknown>; opts: Record<string, unknown> }
  | { kind: "interrupt"; result: SdkInterruptResponse | null }
  | { kind: "other"; value: Record<string, unknown> };

export function loadFixture(name: string): FixtureEntry[] {
  const text = fs.readFileSync(path.join(here, "fixtures", `${name}.jsonl`), "utf8");
  const out: FixtureEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const v = JSON.parse(line) as Record<string, unknown>;
    if (v.__pushed) out.push({ kind: "pushed", message: v.__pushed as SdkUserMessageIn });
    else if (v.__canUseTool) {
      const c = v.__canUseTool as { toolName: string; input: Record<string, unknown>; opts: Record<string, unknown> };
      out.push({ kind: "canUseTool", toolName: c.toolName, input: c.input, opts: c.opts });
    } else if ("__interruptResult" in v) out.push({ kind: "interrupt", result: v.__interruptResult as SdkInterruptResponse | null });
    else if (typeof v.type === "string") out.push({ kind: "message", message: v as SdkMessage });
    else out.push({ kind: "other", value: v });
  }
  return out;
}

export function fixtureMessages(name: string): SdkMessage[] {
  return loadFixture(name).flatMap((e) => (e.kind === "message" ? [e.message] : []));
}

/** 让已经排队的异步处理跑完（不是计时等待）。 */
export async function tick(n = 5): Promise<void> {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r));
}

class Channel<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private wake: (() => void) | null = null;
  private closed = false;
  private error: unknown = null;
  push(v: T): void {
    this.items.push(v);
    this.wake?.();
  }
  close(error: unknown = null): void {
    this.closed = true;
    this.error = error;
    this.wake?.();
  }
  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    for (;;) {
      while (this.items.length) yield this.items.shift()!;
      if (this.closed) {
        if (this.error) throw this.error;
        return;
      }
      await new Promise<void>((r) => (this.wake = r));
      this.wake = null;
    }
  }
}

export const FAKE_MODELS: SdkModelInfo[] = [
  { value: "default", displayName: "Default", supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
  { value: "sonnet", displayName: "Sonnet", supportedEffortLevels: ["low", "medium", "high"] },
];

export class FakeQuery implements SdkQuery {
  readonly options: SdkOptions;
  readonly pushed: SdkUserMessageIn[] = [];
  readonly interruptCalls: number[] = [];
  /** 下一次 interrupt() 的回执；不给就是 still_queued 为空。 */
  nextInterrupt: SdkInterruptResponse | null = null;
  account: SdkAccountInfo = { tokenSource: "none", apiKeySource: "ANTHROPIC_API_KEY", apiProvider: "firstParty" };
  initError: Error | null = null;
  /** 覆盖当前 query 的初始化能力回执，用于协议缺失和降级回归。 */
  initResponse: Partial<SdkInitializeResponse> = {};
  closed = false;
  /** 推进来一条消息时调用（Dot 测试用它模拟 CLI 的回应）。 */
  onPush: ((m: SdkUserMessageIn) => void) | null = null;
  /** getContextUsage({detail: "summary"}) 的返回；调用记在 contextUsageCalls。 */
  contextUsage: SdkContextUsage = { maxTokens: 200_000, rawMaxTokens: 200_000, autoCompactThreshold: 167_000, isAutoCompactEnabled: true, totalTokens: 1200 };
  readonly contextUsageCalls: unknown[] = [];
  private readonly chan = new Channel<SdkMessage>();

  constructor(prompt: AsyncIterable<SdkUserMessageIn>, options: SdkOptions) {
    this.options = options;
    void (async () => {
      for await (const m of prompt) {
        this.pushed.push(m);
        this.onPush?.(m);
      }
    })();
  }

  async getContextUsage(opts: { detail: "summary" }): Promise<SdkContextUsage> {
    this.contextUsageCalls.push(opts);
    return this.contextUsage;
  }

  emit(m: SdkMessage): void {
    this.chan.push(m);
  }

  /** 模拟 CLI 退出（消息流结束）。 */
  end(error: unknown = null): void {
    this.chan.close(error);
  }

  [Symbol.asyncIterator](): AsyncIterator<SdkMessage> {
    return this.chan[Symbol.asyncIterator]();
  }

  async interrupt(): Promise<SdkInterruptResponse> {
    this.interruptCalls.push(this.interruptCalls.length + 1);
    const r = this.nextInterrupt ?? { still_queued: [] };
    this.nextInterrupt = null;
    return r;
  }

  async initializationResult(): Promise<SdkInitializeResponse> {
    if (this.initError) throw this.initError;
    return { models: FAKE_MODELS, account: this.account, claude_code_version: "2.1.326",
      ...(this.options.hooks ? { hooks_applied: true, hook_on_failure_supported: true } : {}),
      ...(Object.values(this.options.mcpServers ?? {}).some((server) => server.type !== "sdk") ? { mcp_servers_applied: true } : {}),
      ...this.initResponse };
  }

  async supportedModels(): Promise<SdkModelInfo[]> {
    return FAKE_MODELS;
  }

  async accountInfo(): Promise<SdkAccountInfo> {
    return this.account;
  }

  close(): void {
    this.closed = true;
    this.chan.close();
  }
}

export class FakeSdk implements SdkModule {
  readonly queries: FakeQuery[] = [];
  readonly searchTools = new Map<string, SdkMcpToolDefinition>();
  searchServerClosed = false;
  loadZod: NonNullable<SdkModule["loadZod"]> = async () => {
    const schema: SdkZodSchema = { optional: () => schema };
    return { string: () => schema, number: () => schema, boolean: () => schema, unknown: () => schema, enum: () => schema };
  };
  tool: NonNullable<SdkModule["tool"]> = (name, description, inputSchema, handler) => {
    const tool = { name, description, inputSchema, handler };
    this.searchTools.set(name, tool);
    return tool;
  };
  createSdkMcpServer: NonNullable<SdkModule["createSdkMcpServer"]> = (options) => ({ type: "sdk", name: options.name, instance: { close: async () => { this.searchServerClosed = true; } } });
  /** 新建 query 时调用（测试改 account、initError 用）。 */
  onQuery: ((q: FakeQuery) => void) | null = null;
  query(args: { prompt: AsyncIterable<SdkUserMessageIn>; options: SdkOptions }): FakeQuery {
    const q = new FakeQuery(args.prompt, args.options);
    this.queries.push(q);
    this.onQuery?.(q);
    return q;
  }
  get last(): FakeQuery {
    const q = this.queries[this.queries.length - 1];
    if (!q) throw new Error("还没有 query");
    return q;
  }
}

/** 假 CLI 的 auto 初始化清单；按实际配置报告进程内 MCP，而非跳过安全启动校验。 */
export function fakeAutoInit(q: FakeQuery, permissionMode = "auto"): SdkMessage {
  const search = q.options.mcpServers?.opendots_local_search;
  return { type: "system", subtype: "init", permissionMode,
    tools: search ? ["mcp__opendots_local_search__Grep", "mcp__opendots_local_search__Glob", "mcp__opendots_local_search__LS"] : [],
    mcp_servers: search ? [{ name: "opendots_local_search", status: "connected" }] : [],
  };
}

/** 手动推进的计时器（中断超时用）。 */
export class ManualTimers {
  private next = 1;
  readonly pending = new Map<number, { fn: () => void; ms: number }>();
  setTimeout = (fn: () => void, ms: number): unknown => {
    const id = this.next++;
    this.pending.set(id, { fn, ms });
    return id;
  };
  clearTimeout = (h: unknown): void => {
    this.pending.delete(h as number);
  };
  fireAll(): void {
    for (const [id, t] of Array.from(this.pending)) {
      this.pending.delete(id);
      t.fn();
    }
  }
}
