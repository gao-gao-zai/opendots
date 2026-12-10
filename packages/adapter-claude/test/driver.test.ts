// SPDX-License-Identifier: GPL-3.0-or-later
// Claude 驱动：适配器接真的 runner（进程内，假 SDK），走一遍开会话、一轮、插话、审批、退出（m4-spec 5.3、5.4）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentEvent, AgentRuntime, OpenSessionInput } from "@opendots/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ClaudeOpenError, createClaudeDriver, sessionOpenParams } from "../src/driver.ts";
import { InvalidResponseError, RequestNotLiveError, type ClaudeSession } from "../src/session.ts";
import { CLAUDE_CAPABILITIES } from "../src/versions.ts";
import { FakeProcesses, InProcessRunner, runtime, sdkLayout, tick } from "./harness.ts";
import { fakeAutoInit } from "../../claude-runner/test/helpers.ts";

let dir: string;
let sdkEntry: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "od-adapter-claude-"));
  sdkEntry = sdkLayout(path.join(dir, "sdk"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});


function input(over: Partial<OpenSessionInput> = {}): OpenSessionInput {
  return {
    agentId: "agt_1",
    generation: 1,
    cwd: path.join(dir, "work"),
    model: "sonnet",
    reasoningEffort: null,
    preset: "ask",
    network: false,
    env: { PATH: "/usr/bin:/bin", HOME: "/home/u", LANG: "C.UTF-8", TMPDIR: "/data/tmp/agt_1", ANTHROPIC_API_KEY: "sk-real-proxy-off" },
    denyRead: ["/data"],
    tmpDir: "/data/tmp/agt_1",
    developerInstructions: "DEV",
    mcpServers: [{ name: "opendots", url: "http://127.0.0.1:5000/mcp", bearerToken: "tok-mcp" }],
    resume: null,
    sessionId: "aaaaaaaa-1111-4111-8111-000000000001",
    runtimeId: "rt:claude",
    stateDir: path.join(dir, "agents", "abc"),
    modelApi: { baseUrl: "http://127.0.0.1:6000/p/rt:claude", token: "tok-proxy" },
    ...over,
  };
}

let uuidN = 0;
function driverWith(processes: FakeProcesses, over: { runtime?: AgentRuntime; sdkEntry?: string | null; openTimeoutMs?: number; timers?: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout } } = {}) {
  uuidN = 0;
  return createClaudeDriver({
    processes,
    runtime: over.runtime ?? runtime(),
    nodePath: "/usr/bin/node",
    runnerEntry: "/opt/opendots/claude-runner/main.ts",
    sdkEntry: over.sdkEntry === undefined ? sdkEntry : over.sdkEntry,
    uuid: () => `u-${++uuidN}`,
    ...(over.openTimeoutMs ? { openTimeoutMs: over.openTimeoutMs } : {}),
    ...(over.timers ? { timers: over.timers } : {}),
  });
}

async function openWith(processes: FakeProcesses, inp = input()) {
  const d = driverWith(processes);
  const s = (await d.openSession(inp)) as ClaudeSession;
  const events: [AgentEvent, number][] = [];
  s.onEvent((e, seq) => events.push([e, seq]));
  return { d, s, events, r: processes.last };
}

describe("createClaudeDriver", () => {
  it("将原生 auto 开关传给 runner，默认不增加字段", () => {
    const config = { auth: "api_key" as const, configDir: "/claude", clientVersion: "test" };
    expect(sessionOpenParams(input(), config).nativeAutoReview).toBeUndefined();
    expect(sessionOpenParams(input({ nativeAutoReview: true }), config).nativeAutoReview).toBe(true);
    expect(sessionOpenParams(input({ nativeAutoReview: false }), config).nativeAutoReview).toBe(false);
  });

  it("原生 auto 经真实 runner 协议核对模式，拒绝理由直接作为 resolved 审计送回", async () => {
    const p = new FakeProcesses(() => {
      const r = new InProcessRunner();
      r.sdk.onQuery = (q) => { q.onPush = (m) => {
        if (m.shouldQuery !== false) return;
        q.emit(fakeAutoInit(q));
        q.emit({ type: "result", subtype: "success", is_error: false, num_turns: 0, user_message_uuids: [m.uuid] });
      }; };
      return r;
    });
    const { s, events, r } = await openWith(p, input({ nativeAutoReview: true }));
    expect(r.received).toContainEqual(expect.objectContaining({ method: "session.open", params: expect.objectContaining({ nativeAutoReview: true }) }));
    expect(r.sdk.last.options.permissionMode).toBe("auto");
    await s.startTurn({ turnId: "turn-native", text: "写代码" });
    await r.sdk.last.options.hooks!.PreToolUse![0]!.hooks[0]!({ hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: input().cwd + "/a" }, tool_use_id: "native-denied" }, "native-denied", { signal: new AbortController().signal });
    await r.sdk.last.options.hooks!.PermissionDenied![0]!.hooks[0]!({ hook_event_name: "PermissionDenied", tool_name: "Edit", tool_input: { file_path: "/work/a" }, tool_use_id: "native-denied", reason: "[Unwanted Actions]" }, "native-denied", { signal: new AbortController().signal });
    await tick();
    expect(events.map(([e]) => e)).toContainEqual(expect.objectContaining({ type: "request.updated", request: expect.objectContaining({ status: "resolved", nativeReview: { source: "native_claude", decision: "deny", reason: "[Unwanted Actions]" } }) }));
    expect(events.some(([e]) => e.type === "request.updated" && e.request.status === "pending")).toBe(false);
    await s.close();
  });

  it("种类、能力照 5.9", () => {
    const d = driverWith(new FakeProcesses());
    expect(d.kind).toBe("claude");
    expect(d.capabilities).toBe(CLAUDE_CAPABILITIES);
    expect(CLAUDE_CAPABILITIES).toEqual({
      execution: { hostReadOnly: false, hostWorkspaceWrite: false, hostFullAccess: false },
      turns: { steering: "after_tools", steeringMergesMessages: true, interruptStopsCommands: true, steerDuringCompaction: true },
      sessions: { resumable: true, resumeKeepsConfig: false, pendingRequestsSurviveRestart: false },
      context: { canCompact: true, compactAcceptsInstructions: true },
      workspace: { agentCanCommit: false },
      reports: { supportsMcp: true },
      usage: { reportsContextUsage: "estimated_after_compaction" },
    });
  });

  it("经进程管理器起 `node <runner> --sdk <SDK>`；runner 自己的环境里没有密钥；API 密钥时配置目录按 Agent 分开", async () => {
    const p = new FakeProcesses();
    const { s, events, r } = await openWith(p);
    expect(p.specs).toEqual([
      {
        machine: { kind: "local" },
        owner: { kind: "agent", id: "agt_1" },
        agentId: "agt_1",
        generation: 1,
        command: "/usr/bin/node",
        args: ["/opt/opendots/claude-runner/main.ts", "--sdk", sdkEntry],
        cwd: path.join(dir, "work"),
        env: { PATH: "/usr/bin:/bin", HOME: "/home/u", LANG: "C.UTF-8", TMPDIR: "/data/tmp/agt_1" },
      },
    ]);
    const cfg = path.join(dir, "agents", "abc", "claude");
    expect(fs.statSync(cfg).isDirectory()).toBe(true);
    expect(r.requests("initialize")[0]?.params).toEqual({ protocolVersion: 2, sdkPath: sdkEntry, executable: null });
    expect(r.requests("session.open")[0]?.params).toMatchObject({
      sessionId: "aaaaaaaa-1111-4111-8111-000000000001",
      resume: null,
      auth: "api_key",
      configDir: cfg,
      modelApi: { baseUrl: "http://127.0.0.1:6000/p/rt:claude", token: "tok-proxy" },
      clientApp: "opendots/0.1.0",
      env: input().env,
    });
    expect(s.nativeThreadId).toBe("aaaaaaaa-1111-4111-8111-000000000001");
    // 打开前攒下的 session.updated 给第一个监听器，序号从 1 开始。
    expect(events[0]).toEqual([
      {
        type: "session.updated",
        status: "ready",
        nativeThreadId: "aaaaaaaa-1111-4111-8111-000000000001",
        model: "sonnet",
        sandbox: { preset: "ask", network: false },
        sandboxMatches: null,
        message: null,
      },
      1,
    ]);
    // 传给 SDK 的环境里是代理令牌（runner 拼的）。
    expect(r.sdk.last.options.env.ANTHROPIC_API_KEY).toBe("tok-proxy");
    expect(r.sdk.last.options.env.CLAUDE_CONFIG_DIR).toBe(cfg);
  });

  it("订阅登录：用条目的配置目录，不传代理", async () => {
    const p = new FakeProcesses();
    const rt = runtime({ claude: { auth: "subscription", configDir: "/data/claude/rt_x/config", executable: "/opt/claude" } });
    const d = driverWith(p, { runtime: rt });
    await d.openSession(input());
    expect(p.last.requests("initialize")[0]?.params).toMatchObject({ executable: "/opt/claude" });
    expect(p.last.requests("session.open")[0]?.params).toMatchObject({ auth: "subscription", configDir: "/data/claude/rt_x/config", modelApi: null });
    await expect(driverWith(new FakeProcesses(), { runtime: runtime({ claude: { auth: "subscription", configDir: null, executable: null } }) }).openSession(input())).rejects.toThrow(
      "没有配置目录",
    );
  });

  it("恢复：传 resume，不传 sessionId", async () => {
    const p = new FakeProcesses();
    const d = driverWith(p);
    const s = await d.openSession(input({ resume: { nativeThreadId: "sess-old" } }));
    expect(p.last.requests("session.open")[0]?.params).toMatchObject({ resume: { nativeThreadId: "sess-old" }, sessionId: null });
    expect(s.nativeThreadId).toBe("sess-old");
    expect(p.last.sdk.last.options.resume).toBe("sess-old");
  });

  it("一轮：turn.start 带 uuid，事件按序号转发；插话、压缩、关会话", async () => {
    const p = new FakeProcesses();
    const { s, events, r } = await openWith(p);
    const outputs: unknown[] = [];
    s.onOutput((d) => outputs.push(d));
    await s.startTurn({ turnId: "turn-1", text: "hi" });
    expect(r.requests("turn.start")[0]?.params).toEqual({ turnId: "turn-1", text: "hi", uuid: "u-1" });
    expect(await s.steer({ turnId: "turn-1", text: "more" })).toBe("steered");
    expect(await s.steer({ turnId: "turn-9", text: "more" })).toBe("no_active_turn");
    await expect(s.startTurn({ turnId: "turn-2", text: "again" })).rejects.toThrow("已有进行中的轮次");
    const q = r.sdk.last;
    q.emit({ type: "command_lifecycle", command_uuid: "u-1", state: "started" });
    q.emit({
      type: "stream_event",
      parent_tool_use_id: null,
      event: { type: "message_start", message: { id: "msg_1" } },
    });
    q.emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
    q.emit({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "你好" } } });
    q.emit({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.01, user_message_uuids: ["u-1", "u-2"], usage: { input_tokens: 1, output_tokens: 1 } });
    await tick(5);
    const types = events.map(([e]) => e.type);
    expect(types[0]).toBe("session.updated");
    expect(types).toContain("turn.updated");
    expect(types[types.length - 1]).toBe("turn.terminal");
    expect(events.map(([, seq]) => seq)).toEqual(events.map((_, i) => i + 1));
    const term = events.find(([e]) => e.type === "turn.terminal")![0];
    expect(term).toEqual({ type: "turn.terminal", turnId: "turn-1", nativeTurnId: "u-1", status: "completed", failure: null });
    const usage = events.find(([e]) => e.type === "usage.updated")![0];
    expect(usage).toMatchObject({ costUsd: 0.01 });
    expect(outputs).toEqual([{ itemId: "itm:claude:agt_1:msg_1:0", kind: "assistant_text", chunk: "你好" }]);

    await s.compact({ instructions: "只留结论" });
    await tick(2);
    expect(q.pushed[q.pushed.length - 1]?.message.content).toBe("/compact 只留结论");

    await s.close();
    expect(q.closed).toBe(true);
    // 关会话不让 runner 自己退出：进程由进程管理器带着原因结束。
    expect(r.stdinClosed).toBe(false);
    await p.terminate("proc_1", "idle_close");
    await tick(2);
    expect(events[events.length - 1]![0]).toMatchObject({ type: "session.updated", status: "exited" });
  });

  it("审批：回复送到 runner；格式不对 → InvalidResponseError；不在等的 → RequestNotLiveError；进程退出时挂着的转为过期", async () => {
    const p = new FakeProcesses();
    const { s, events, r } = await openWith(p);
    await s.startTurn({ turnId: "turn-1", text: "hi" });
    const q = r.sdk.last;
    q.emit({ type: "command_lifecycle", command_uuid: "u-1", state: "started" });
    const ac = new AbortController();
    const first = q.options.canUseTool!("Bash", { command: "ls" }, { signal: ac.signal, toolUseID: "toolu_1" });
    void q.options.canUseTool!("Write", { file_path: "/w/a", content: "" }, { signal: ac.signal, toolUseID: "toolu_2" });
    await tick(5);
    const pending = events.filter(([e]) => e.type === "request.updated" && e.request.status === "pending").map(([e]) => (e.type === "request.updated" ? e.request : null)!);
    expect(pending.map((x) => x.id)).toEqual(["req:claude:agt_1:1:toolu_1", "req:claude:agt_1:1:toolu_2"]);
    expect(pending[0]!.grantsNetwork).toBe(false);
    await expect(s.respond({ requestId: pending[0]!.id, response: { kind: "answer", text: "好" } })).rejects.toBeInstanceOf(InvalidResponseError);
    await expect(s.respond({ requestId: "req:claude:agt_1:1:nope", response: { kind: "decision", optionId: "allow" } })).rejects.toBeInstanceOf(RequestNotLiveError);
    await s.respond({ requestId: pending[0]!.id, response: { kind: "decision", optionId: "allow" } });
    expect(await first).toEqual({ behavior: "allow", updatedInput: { command: "ls" } });
    await tick(3);
    await expect(s.respond({ requestId: pending[0]!.id, response: { kind: "decision", optionId: "allow" } })).rejects.toBeInstanceOf(RequestNotLiveError);

    const exits: unknown[] = [];
    s.onExit((i) => exits.push(i));
    r.kill(1, null);
    await tick(3);
    const tail = events.slice(-2).map(([e]) => e);
    expect(tail[0]).toMatchObject({ type: "request.updated", turnId: "turn-1", request: { id: "req:claude:agt_1:1:toolu_2", status: "expired" } });
    expect(tail[1]).toMatchObject({ type: "session.updated", status: "exited", nativeThreadId: "aaaaaaaa-1111-4111-8111-000000000001" });
    expect(exits).toEqual([{ code: 1, signal: null }]);
    await expect(s.steer({ turnId: "turn-1", text: "x" })).rejects.toThrow("claude-runner 已退出");
  });
});

describe("打不开的情况", () => {
  it("SDK 没装 → ClaudeOpenError，不起进程", async () => {
    const p = new FakeProcesses();
    await expect(driverWith(p, { sdkEntry: null }).openSession(input())).rejects.toThrow("还没有安装 Claude Agent SDK");
    expect(p.specs).toEqual([]);
  });

  it("runner 是协议 v1 的旧版 → 提示重新安装，关掉 stdin", async () => {
    const p = new FakeProcesses(
      () => new InProcessRunner({ rewrite: (f) => (f.id === 1 && f.result ? { ...f, result: { ...(f.result as object), protocolVersion: 1 } } : f) }),
    );
    const e = await driverWith(p).openSession(input()).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ClaudeOpenError);
    expect((e as Error).message).toContain("重新安装");
    expect(p.last.stdinClosed).toBe(true);
    expect(p.last.requests("session.open")).toEqual([]);
  });

  it("claude 低于最低版本 → 打不开", async () => {
    const p = new FakeProcesses(() => new InProcessRunner({ cliVersion: "2.1.200" }));
    await expect(driverWith(p).openSession(input())).rejects.toThrow("低于最低要求的 2.1.261");
  });

  it("CLI 起不来（initializationResult 失败）→ 带 stderr 的 ClaudeOpenError", async () => {
    const p = new FakeProcesses(() => {
      const r = new InProcessRunner();
      r.sdk.onQuery = (q) => {
        q.initError = new Error("CLI 退出了");
        r.writeStderr("claude: something broke\n");
      };
      return r;
    });
    const e = await driverWith(p).openSession(input()).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ClaudeOpenError);
    expect((e as ClaudeOpenError).message).toContain("打开 Claude 会话失败：Claude CLI 没有起来：CLI 退出了");
    expect((e as ClaudeOpenError).stderr).toContain("claude: something broke");
  });

  it("runner 不回话 → 超时", async () => {
    const p = new FakeProcesses(() => new InProcessRunner({ inbound: () => null }));
    let fire: (() => void) | null = null;
    const timers = {
      setTimeout: ((fn: () => void) => {
        fire = fn;
        return 1;
      }) as unknown as typeof setTimeout,
      clearTimeout: (() => {}) as typeof clearTimeout,
    };
    const opening = driverWith(p, { timers }).openSession(input());
    await tick(3);
    fire!();
    await expect(opening).rejects.toThrow("超时（120000 毫秒）");
    expect(p.last.stdinClosed).toBe(true);
  });

  it("runner 一启动就退出 → claude-runner 提前退出", async () => {
    const p = new FakeProcesses(() => {
      const r = new InProcessRunner({ inbound: () => null });
      r.kill(1, null);
      return r;
    });
    await expect(driverWith(p).openSession(input())).rejects.toThrow("claude-runner 提前退出");
  });
});
