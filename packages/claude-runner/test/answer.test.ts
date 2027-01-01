// SPDX-License-Identifier: MIT
// 完全离线：真实 runner 协议接假 SDK，不启动 CLI，不调用模型。
import { afterEach, describe, expect, it } from "vitest";
import { RUNNER_ERRORS } from "../src/protocol.ts";
import type { SdkMessage, SdkResultMessage } from "../src/sdk-types.ts";
import { dotHarness, resultMsg } from "./dot-sim.ts";
import { tick } from "./helpers.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const f of cleanups.splice(0)) f(); });

function harness(opts: { init?: Partial<SdkMessage>; lateInit?: Partial<SdkMessage>; result?: Partial<SdkResultMessage>; noReply?: boolean } = {}) {
  const x = dotHarness();
  cleanups.push(x.cleanup);
  const orig = x.sdk.onQuery;
  x.sdk.onQuery = (q) => {
    orig?.(q);
    q.onPush = (m) => {
      const silent = m.shouldQuery === false;
      q.emit({ type: "system", subtype: "init", tools: [], permissionMode: "dontAsk", mcp_servers: [], skills: [], ...(silent ? opts.init : opts.lateInit) });
      if (!silent && opts.noReply) return;
      q.emit(resultMsg(silent ? { num_turns: 0, result: "", total_cost_usd: 0 } : { result: "answer", total_cost_usd: 0.02, usage: { input_tokens: 7, output_tokens: 3 }, ...opts.result }));
    };
  };
  return x;
}

const params = () => ({
  model: "sonnet", effort: "high", systemPrompt: "只回答纯文本。", auth: "api_key",
  configDir: "/private/config", modelApi: { baseUrl: "http://127.0.0.1:9", token: "fake-token" },
  cwd: "/private/empty", env: { PATH: "/bin" }, tmpDir: "/private/tmp", clientApp: "test",
  checkText: "OpenDots check", disallowedTools: [],
});

describe("独立回答内部握手", () => {
  it("prepare 只有无查询核对；run 才发真实问题且仅能发送一次", async () => {
    const x = harness(); await x.init();
    expect((await x.call("answer.run", { prompt: "must not send" })).error?.code).toBe(RUNNER_ERRORS.invalidRequest);
    expect((await x.call("answer.prepare", params())).result).toEqual({ ready: true });
    expect(x.sim.q.pushed).toHaveLength(1);
    expect(x.sim.q.pushed[0]!.shouldQuery).toBe(false);
    expect(x.sim.q.options).toMatchObject({ tools: [], mcpServers: {}, skills: [], settingSources: [], persistSession: false, settings: { autoMemoryEnabled: false } });
    const result = await x.call("answer.run", { prompt: "/literal @path" });
    expect(result.result).toMatchObject({ text: "answer", usage: { inputTokens: 7, outputTokens: 3 }, costUsd: 0.02 });
    expect(x.sim.q.pushed[1]).toMatchObject({ client_composed: true, message: { content: "/literal @path" } });
    expect(x.sim.q.closed).toBe(true);
    expect((await x.call("answer.run", { prompt: "again" })).error?.code).toBe(RUNNER_ERRORS.invalidRequest);
    expect((await x.call("oneshot.run", { ...params(), prompt: "fallback" })).error?.code).toBe(RUNNER_ERRORS.invalidRequest);
    expect(x.frames.filter((f) => f.method === "answer.usage").map((f) => f.params)).toEqual([{ inputTokens: 7, outputTokens: 3, costUsd: 0.02 }]);
  });

  it("没有后续发送者时准备自动过期，关闭 query 并退出，始终没有模型问题", async () => {
    const x = harness(); await x.init();
    await x.call("answer.prepare", params());
    expect(x.timers.pending.size).toBe(1);
    x.timers.fireAll();
    expect(x.sim.q.closed).toBe(true);
    expect(x.exits).toEqual([1]);
    expect(x.sim.q.pushed).toHaveLength(1);
    expect(x.sim.q.pushed[0]!.shouldQuery).toBe(false);
  });

  it("授权侧断开标准输入会关闭已准备 query 并清理过期计时器", async () => {
    const x = harness(); await x.init();
    await x.call("answer.prepare", params());
    await x.runner.stdinClosed();
    expect(x.sim.q.closed).toBe(true);
    expect(x.timers.pending.size).toBe(0);
    expect(x.exits).toEqual([0]);
    expect(x.sim.q.pushed).toHaveLength(1);
  });

  it.each([
    { tools: ["Bash"] }, { tools: null }, { permissionMode: "auto" },
    { mcp_servers: [{ name: "hidden", status: "disconnected" }] }, { mcp_servers: undefined }, { skills: ["hidden"] },
  ])("工具、权限或 MCP 核对不符就关闭，不接受问题：%j", async (init) => {
    const x = harness({ init }); await x.init();
    expect((await x.call("answer.prepare", params())).error?.code).toBe(RUNNER_ERRORS.dotToolsNotLocked);
    expect(x.sim.q.pushed).toHaveLength(1);
    expect(x.sim.q.closed).toBe(true);
    expect(x.exits).toEqual([1]);
  });

  it("prepare 参数不得夹带问题，已开 Dot 会话不得准备回答", async () => {
    const x = harness(); await x.init();
    expect((await x.call("answer.prepare", { ...params(), prompt: "hidden question" })).error?.code).toBe(RUNNER_ERRORS.invalidParams);
    expect(x.sdk.queries).toHaveLength(0);
    // 已准备后的另一次 prepare 和 session.open 都会被拒。
    await x.call("answer.prepare", params());
    expect((await x.call("answer.prepare", params())).error?.code).toBe(RUNNER_ERRORS.invalidRequest);
    expect((await x.call("session.open", {})).error?.code).toBe(RUNNER_ERRORS.invalidRequest);
    await x.runner.stdinClosed();
  });

  it("发送阶段再次核对失败时关闭，不能返回伪成功正文", async () => {
    const x = harness({ lateInit: { tools: ["Read"] } }); await x.init();
    await x.call("answer.prepare", params());
    expect((await x.call("answer.run", { prompt: "p" })).error?.code).toBe(RUNNER_ERRORS.dotToolsNotLocked);
    expect(x.sim.q.closed).toBe(true);
    expect(x.exits).toEqual([1]);
  });

  it("失败结果仍发可靠用量；缺失和非法用量保持未知", async () => {
    const x = harness({ result: { is_error: true, terminal_reason: "api_error", api_error_status: 402, result: "API Error: 402 opendots_budget_cap: cap",
      usage: { input_tokens: 7, output_tokens: -1, cache_read_input_tokens: Number.NaN }, total_cost_usd: 0.01 } });
    await x.init(); await x.call("answer.prepare", params());
    const r = await x.call("answer.run", { prompt: "p" });
    expect(r.error).toMatchObject({ code: RUNNER_ERRORS.oneshotFailed, data: { kind: "budget" } });
    expect(x.frames.filter((f) => f.method === "answer.usage").map((f) => f.params)).toEqual([{ inputTokens: 7, costUsd: 0.01 }]);
  });

  it("终态前的可靠 assistant 用量按 message.id 合并为累计快照，取消不丢已知用量", async () => {
    const x = harness({ noReply: true }); await x.init();
    await x.call("answer.prepare", params());
    x.send("answer.run", { prompt: "p" });
    await tick();
    const emit = (id: string, input: number, output: number) => x.sim.q.emit({ type: "assistant", message: { id, content: [{ type: "text", text: "x" }], usage: { input_tokens: input, output_tokens: output } } });
    emit("m1", 7, 1); emit("m1", 7, 1); emit("m1", 7, 3); emit("m2", 2, 1);
    await tick();
    expect(x.frames.filter((f) => f.method === "answer.usage").map((f) => f.params)).toEqual([
      { inputTokens: 7, outputTokens: 1 }, { inputTokens: 7, outputTokens: 3 }, { inputTokens: 9, outputTokens: 4 },
    ]);
    await x.runner.stdinClosed();
    expect(x.sim.q.closed).toBe(true);
    expect(x.timers.pending.size).toBe(0);
  });
});
