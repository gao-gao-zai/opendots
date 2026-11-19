// SPDX-License-Identifier: MIT
// Dot 模式测试用的：假 SDK 上模拟 CLI 对推入消息的回应（照 V21、V22 录到的顺序），和直接喂行的 runner。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DOT_TOOL_PREFIX, RUNNER_PROTOCOL_VERSION, type DotSessionOpenParams, type RunnerDotParams } from "../src/protocol.ts";
import { Runner } from "../src/runner.ts";
import type { SdkMessage, SdkResultMessage, SdkUserMessageIn } from "../src/sdk-types.ts";
import { FakeSdk, ManualTimers, tick, type FakeQuery } from "./helpers.ts";

export const DOT_TOOLS = [`${DOT_TOOL_PREFIX}board_read`, `${DOT_TOOL_PREFIX}post_message`];

export function dotParams(over: Partial<DotSessionOpenParams> = {}, dot: Partial<RunnerDotParams> = {}): DotSessionOpenParams {
  return {
    role: "dot",
    dotId: "dot_1",
    generation: 3,
    cwd: "/data/dots/dot_1/claude/work",
    model: "claude-sonnet-5-5",
    reasoningEffort: "high",
    env: { PATH: "/usr/bin:/bin", HOME: "/home/u", LANG: "C.UTF-8" },
    tmpDir: "/data/dots/dot_1/claude/tmp",
    mcpServers: [{ name: "opendots_dot", url: "http://127.0.0.1:5000/dot-mcp", bearerToken: "tok-dot" }],
    sessionId: "bbbbbbbb-2222-4222-8222-000000000001",
    resume: null,
    auth: "api_key",
    configDir: "/data/dots/dot_1/claude/config",
    modelApi: { baseUrl: "http://127.0.0.1:6000/p/rt:claude", token: "tok-proxy" },
    clientApp: "opendots/0.5.0",
    dot: {
      systemPrompt: "你是 Dot。",
      allowedTools: [...DOT_TOOLS],
      disallowedTools: ["Bash", "Read"],
      preserveInstructions: "保留在办任务、没回复的问题。",
      cacheTtl: "1h",
      reseedMaxChars: 50,
      checkText: "（OpenDots：会话已打开）",
      mcpTimeoutMs: 120_000,
      ...dot,
    },
    ...over,
  };
}

export interface InitOver {
  tools?: unknown;
  permissionMode?: string;
  /** opendots_dot 的状态；null 表示 init 里没有它。 */
  mcp?: string | null;
  uuids?: string[];
}

export function initMsg(o: InitOver = {}): SdkMessage {
  const m: SdkMessage = {
    type: "system",
    subtype: "init",
    tools: o.tools === undefined ? [...DOT_TOOLS] : o.tools,
    permissionMode: o.permissionMode ?? "dontAsk",
    mcp_servers: o.mcp === null ? [] : [{ name: "opendots_dot", status: o.mcp ?? "connected" }],
    skills: ["a"],
    slash_commands: ["compact"],
  };
  if (o.uuids) m.user_message_uuids = o.uuids;
  return m;
}

export function lifecycle(uuid: string, state: "queued" | "started" | "completed" | "cancelled"): SdkMessage {
  return { type: "command_lifecycle", command_uuid: uuid, state };
}

export function resultMsg(over: Partial<SdkResultMessage> = {}): SdkResultMessage {
  return { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "ok", ...over };
}

/**
 * 模拟 CLI：不发请求的消息（shouldQuery: false）自动照 V21 回 lifecycle queued/started、init、num_turns 0 的 result、lifecycle completed。
 * 发请求的消息由测试自己喂。`cost` 是 SDK 累计的 total_cost_usd。
 */
export class CliSim {
  cost = 0.5;
  /** 下一次（以及之后每次）不发请求的消息回的 init。 */
  silentInit: InitOver = {};
  /** 不发请求的消息不自动回（测超时用）。 */
  holdSilent = false;
  readonly queries: FakeQuery[] = [];

  constructor(sdk: FakeSdk) {
    sdk.onQuery = (q) => {
      this.queries.push(q);
      q.onPush = (m) => this.onPush(q, m);
    };
  }

  get q(): FakeQuery {
    const q = this.queries[this.queries.length - 1];
    if (!q) throw new Error("还没有 query");
    return q;
  }

  private onPush(q: FakeQuery, m: SdkUserMessageIn): void {
    if (m.shouldQuery !== false || this.holdSilent) return;
    q.emit(lifecycle(m.uuid, "queued"));
    q.emit(lifecycle(m.uuid, "started"));
    q.emit(initMsg({ ...this.silentInit, uuids: [m.uuid] }));
    q.emit(resultMsg({ num_turns: 0, result: "", user_message_uuids: [m.uuid], total_cost_usd: this.cost }));
    q.emit(lifecycle(m.uuid, "completed"));
  }

  /** 一段发请求的 CLI 轮次的开头：lifecycle started、init。 */
  begin(uuid: string, init: InitOver = {}): void {
    this.q.emit(lifecycle(uuid, "started"));
    this.q.emit(initMsg({ ...init, uuids: [uuid] }));
  }

  /** 一次采样：流式的 message_start、assistant（每块一条）、message_delta、message_stop。 */
  sample(id: string, blocks: Record<string, unknown>[], usage: { input: number; output: number; cacheRead?: number; cacheWrite?: number }): void {
    const q = this.q;
    const start = { input_tokens: usage.input, output_tokens: 1, cache_read_input_tokens: usage.cacheRead ?? 0, cache_creation_input_tokens: usage.cacheWrite ?? 0 };
    q.emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id, usage: start } } });
    for (const b of blocks) q.emit({ type: "assistant", parent_tool_use_id: null, message: { id, content: [b], usage: start } });
    q.emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_delta", usage: { output_tokens: usage.output } } });
    q.emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_stop" } });
  }

  toolResult(toolUseId: string, text: string, isError = false): void {
    this.q.emit({ type: "user", parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolUseId, content: [{ type: "text", text }], is_error: isError }] } });
  }

  /** 这段轮次结束：result（花费加 delta）、lifecycle completed。 */
  end(uuid: string, delta: number, over: Partial<SdkResultMessage> = {}): void {
    this.cost = Math.round((this.cost + delta) * 1e10) / 1e10;
    this.q.emit(resultMsg({ total_cost_usd: this.cost, modelUsage: { "claude-sonnet-5-5": { contextWindow: 200_000 } }, ...over }));
    this.q.emit(lifecycle(uuid, "completed"));
  }
}

export interface Frame {
  jsonrpc: "2.0";
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** 直接喂行的 runner，SDK 是假的（数据目录里放一个假 SDK 包，只为了 initialize 找得到文件）。 */
export function dotHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "od-runner-dot-"));
  const pkg = path.join(dir, "node_modules", "@anthropic-ai", "claude-agent-sdk");
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-agent-sdk", version: "0.3.326" }));
  const sdkPath = path.join(pkg, "sdk.mjs");
  fs.writeFileSync(sdkPath, "export {};\n");
  const frames: Frame[] = [];
  const exits: number[] = [];
  const stderr: string[] = [];
  const sdk = new FakeSdk();
  const sim = new CliSim(sdk);
  const timers = new ManualTimers();
  let uuidN = 0;
  const runner = new Runner({
    write: (line) => frames.push(JSON.parse(line) as Frame),
    exit: (c) => exits.push(c),
    env: { PATH: "/nonexistent-bin" },
    isRoot: false,
    sdkPathArg: sdkPath,
    loadSdk: async () => sdk,
    cliVersion: async () => "2.1.326",
    realpath: (p) => p,
    timers,
    uuid: () => `00000000-0000-4000-8000-${String(++uuidN).padStart(12, "0")}`,
    stderr: (d) => stderr.push(d),
  });
  let nextId = 1;
  const send = (method: string, params: unknown = {}): number => {
    const id = nextId++;
    runner.handleLine(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return id;
  };
  const reply = async (id: number): Promise<Frame> => {
    for (let i = 0; i < 80; i++) {
      const f = frames.find((x) => x.id === id);
      if (f) return f;
      await tick(1);
    }
    throw new Error(`请求 ${id} 没有回复`);
  };
  const call = async (method: string, params: unknown = {}): Promise<Frame> => reply(send(method, params));
  const init = () => call("initialize", { protocolVersion: RUNNER_PROTOCOL_VERSION, sdkPath, executable: null });
  const events = (): Record<string, unknown>[] => frames.filter((f) => f.method === "event").map((f) => f.params!);
  const cleanup = (): void => fs.rmSync(dir, { recursive: true, force: true });
  /** initialize 加 Dot 的 session.open，等开会话核对走完。 */
  const open = async (p: DotSessionOpenParams = dotParams()): Promise<Frame> => {
    await init();
    return call("session.open", p);
  };
  return { runner, frames, exits, stderr, sdk, sim, timers, send, reply, call, init, open, events, cleanup };
}
