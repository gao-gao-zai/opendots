// SPDX-License-Identifier: GPL-3.0-or-later
// 轮次、事件映射、权限请求（m4-spec 4.1、4.4、4.5、4.6、12.2），全部对着假智能体跑。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as acp from "@agentclientprotocol/sdk";
import type { AgentSession } from "@opendots/contracts";
import { InvalidResponseError, RequestNotLiveError } from "./errors.ts";
import type { AcpSession } from "./session.ts";
import type { FakeAcpAgentOptions, FakeTurn } from "./testing/fake-agent.ts";
import { Recorder, dshRuntime, genericRuntime, harness, sessionInput, tempDir, type Harness } from "./testing/harness.ts";

let dir: string;
let cleanup: () => Promise<void>;
beforeEach(async () => {
  ({ dir, cleanup } = await tempDir());
});
afterEach(async () => {
  await cleanup();
});

async function open(opts: FakeAcpAgentOptions, runtime = dshRuntime()): Promise<{ h: Harness; s: AgentSession; rec: Recorder; acpSession: AcpSession }> {
  const h = harness(runtime, opts);
  const s = await h.driver.openSession(sessionInput(dir, runtime.id === dshRuntime().id ? {} : { preset: "full_access" }));
  const rec = new Recorder().attach(s);
  return { h, s, rec, acpSession: s as AcpSession };
}

/** 跑一轮，等它结束。 */
async function turn(s: AgentSession, rec: Recorder, turnId = "trn_1", text = "做点事") {
  await s.startTurn({ turnId, text });
  return rec.waitFor("turn.terminal", (e) => e.turnId === turnId);
}

describe("更新串行处理（m4-spec 4.1）", () => {
  it("一口气发来的分片、工具调用和 prompt 结果按到达顺序处理，结果排在最后", async () => {
    const n = 40;
    const { s, rec } = await open({
      prompt: async (t) => {
        // 不等前一条处理完就发下一条（SDK 自己会并发调处理函数），发完立刻回 end_turn。
        void t.burst(Array.from({ length: n }, (_, i) => ({ sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: `${i},` } }) as acp.SessionUpdate));
        void t.toolCall("t1", "bash", { rawInput: { command: "ls" } });
        void t.toolUpdate("t1", { status: "completed", content: [{ type: "content", content: { type: "text", text: "a\nb" } }] });
        return "end_turn";
      },
    });
    const end = await turn(s, rec);
    expect(end).toMatchObject({ status: "completed", failure: null });
    expect(rec.outputs.map((o) => o.chunk).join("")).toBe(Array.from({ length: n }, (_, i) => `${i},`).join(""));
    const kinds = rec.events.map((e) => (e.type === "item.updated" ? `${e.item.type}:${e.item.status}` : e.type));
    expect(kinds).toEqual([
      "session.updated",
      "turn.updated",
      "user_message:completed",
      "assistant_message:in_progress",
      "assistant_message:completed",
      "command:in_progress",
      "command:completed",
      "turn.terminal",
    ]);
    // 序号连续递增（拼命令编号用）。
    expect(rec.seqs).toEqual(rec.seqs.map((_, i) => i + 1));
    const msg = rec.items().find((i) => i.type === "assistant_message" && i.status === "completed")!;
    expect(msg.text).toBe(Array.from({ length: n }, (_, i) => `${i},`).join(""));
  });

  it("一行被拆成几块送来也能拼回去", async () => {
    const { h, s, rec } = await open({
      prompt: async (t) => {
        await t.chunk("你好", "m1");
        await t.chunk("，世界", "m1");
        return "end_turn";
      },
    });
    h.pm.lastChild().splitChunks = true;
    await turn(s, rec);
    expect(rec.items().find((i) => i.status === "completed" && i.type === "assistant_message")!.text).toBe("你好，世界");
  });
});

describe("按 messageId 聚合（m4-spec 4.5）", () => {
  it("同一 messageId 的分片聚成一条；思考和回复分开；没有 messageId 的连续分片聚成一条；每条只完成一次", async () => {
    const { s, rec } = await open({
      prompt: async (t) => {
        await t.chunk("想一想", "m1", "thought");
        await t.chunk("再想", "m1", "thought");
        await t.chunk("答", "m1");
        await t.chunk("案", "m1");
        await t.chunk("第二条", "m2");
        await t.chunk("无编号一", null);
        await t.chunk("无编号二", null);
        return "end_turn";
      },
    });
    await turn(s, rec);
    const done = rec.items().filter((i) => i.status === "completed" && (i.type === "assistant_message" || i.type === "reasoning"));
    expect(done.map((i) => [i.type, i.text])).toEqual([
      ["reasoning", "想一想再想"],
      ["assistant_message", "答案"],
      ["assistant_message", "第二条"],
      ["assistant_message", "无编号一无编号二"],
    ]);
    const sid8 = s.nativeThreadId.slice(0, 8);
    expect(done[0]!.id).toBe(`itm:acp:agt_test:${sid8}:r:m1`);
    expect(done[1]!.id).toBe(`itm:acp:agt_test:${sid8}:m:m1`);
    expect(done[2]!.nativeId).toBe(`${sid8}:m:m2`);
    expect(new Set(done.map((d) => d.id)).size).toBe(4);
    expect(rec.outputs.filter((o) => o.kind === "reasoning").map((o) => o.chunk)).toEqual(["想一想", "再想"]);
    expect(rec.outputs.find((o) => o.chunk === "答")!.itemId).toBe(`itm:acp:agt_test:${sid8}:m:m1`);
  });

  it("同一 messageId 在别的条目之后又来了分片：另起一条续写，不再改已经完成的那条", async () => {
    const { s, rec } = await open({
      prompt: async (t) => {
        await t.chunk("前半", "m1");
        await t.toolCall("t1", "bash", { rawInput: { command: "ls" } });
        await t.chunk("后半", "m1");
        return "end_turn";
      },
    });
    await turn(s, rec);
    const msgs = rec.items().filter((i) => i.type === "assistant_message" && i.status === "completed");
    expect(msgs.map((m) => m.text)).toEqual(["前半", "后半"]);
    expect(msgs[1]!.nativeId).toBe(`${msgs[0]!.nativeId}:2`);
  });
});

describe("工具调用（m4-spec 4.5）", () => {
  it("dsh 按工具名映射：bash → command，write/edit/apply_patch → file_change，MCP → tool_call，其他 → tool_call", async () => {
    const { s, rec } = await open({
      prompt: async (t) => {
        await t.toolCall("c1", "bash", { rawInput: { command: "npm test" } });
        await t.toolUpdate("c1", { status: "completed", content: [{ type: "content", content: { type: "text", text: "ok" } }] });
        await t.toolCall("w1", "write", { rawInput: { path: "src/a.ts", content: "x" } });
        await t.toolUpdate("w1", { status: "completed" });
        await t.toolCall("p1", "apply_patch", { rawInput: { patch: "*** Begin Patch\n*** Add File: b.ts\n+x\n*** Update File: c.ts\n*** Delete File: d.ts\n*** End Patch" } });
        await t.toolUpdate("p1", { status: "failed", content: [{ type: "content", content: { type: "text", text: "冲突" } }] });
        await t.toolCall("r1", "mcp__opendots__submit_report", { rawInput: { summary: "好了" } });
        await t.toolUpdate("r1", { status: "completed" });
        await t.toolCall("g1", "glob", { rawInput: { pattern: "*.ts" } });
        await t.toolUpdate("g1", { status: "completed" });
        await t.toolCall("x1", "bash", { rawInput: { cmd_typo: "ls" } });
        await t.toolUpdate("x1", { status: "completed" });
        return "end_turn";
      },
    });
    await turn(s, rec);
    const last = [...rec.lastItems().values()].filter((i) => i.nativeId.includes(":t:"));
    const by = (id: string) => last.find((i) => i.nativeId.endsWith(`:t:${id}`))!;
    expect(by("c1")).toMatchObject({ type: "command", status: "completed", command: "npm test", output: "ok" });
    expect(by("w1")).toMatchObject({ type: "file_change", files: [{ path: "src/a.ts", kind: "update", added: null, removed: null }] });
    expect(by("p1")).toMatchObject({ type: "file_change", status: "failed", output: "冲突" });
    expect(by("p1").files!.map((f) => [f.path, f.kind])).toEqual([
      ["b.ts", "add"],
      ["c.ts", "update"],
      ["d.ts", "delete"],
    ]);
    expect(by("r1")).toMatchObject({ type: "tool_call", tool: { server: "opendots", name: "submit_report" } });
    expect(by("g1")).toMatchObject({ type: "tool_call", tool: { server: null, name: "glob" } });
    // rawInput 对不上时退回 tool_call，内容照样完整显示。
    expect(by("x1")).toMatchObject({ type: "tool_call", tool: { server: null, name: "bash" } });
    expect(by("x1").text).toContain("cmd_typo");
  });

  it("其他 ACP 按 kind：execute → command，edit → file_change（diff 的路径）", async () => {
    const { s, rec } = await open(
      {
        capabilities: { mcpCapabilities: { http: true } },
        prompt: async (t) => {
          await t.toolCall("e1", "Run tests", { kind: "execute", rawInput: { command: ["npm", "test"] } });
          await t.toolCall("d1", "Edit file", { kind: "edit", content: [{ type: "diff", path: "/w/a.ts", oldText: "a", newText: "b" }] });
          await t.toolCall("n1", "bash", { kind: "other", rawInput: { command: "ls" } });
          return "end_turn";
        },
      },
      genericRuntime(),
    );
    await turn(s, rec);
    const last = [...rec.lastItems().values()];
    expect(last.find((i) => i.nativeId.endsWith(":t:e1"))).toMatchObject({ type: "command", command: "npm test" });
    expect(last.find((i) => i.nativeId.endsWith(":t:d1"))).toMatchObject({ type: "file_change", files: [{ path: "/w/a.ts", kind: "update" }] });
    // 没有 dsh 的映射表：bash 只是一个普通工具。
    expect(last.find((i) => i.nativeId.endsWith(":t:n1"))).toMatchObject({ type: "tool_call" });
    // 没报完成的工具在这一轮正常结束时收尾。
    expect(last.find((i) => i.nativeId.endsWith(":t:e1"))!.status).toBe("completed");
  });

  it("tool_call_update 比 tool_call 先到：照样建条目，后来的 tool_call 补全", async () => {
    const { s, rec } = await open({
      prompt: async (t) => {
        await t.toolUpdate("t9", { status: "in_progress" });
        await t.toolCall("t9", "bash", { rawInput: { command: "make" } });
        await t.toolUpdate("t9", { status: "completed" });
        return "end_turn";
      },
    });
    await turn(s, rec);
    const t9 = [...rec.lastItems().values()].find((i) => i.nativeId.endsWith(":t:t9"))!;
    expect(t9).toMatchObject({ type: "command", command: "make", status: "completed" });
  });
});

describe("权限请求（m4-spec 4.6）", () => {
  function permissionAgent(onTurn?: (t: FakeTurn, r: acp.RequestPermissionResponse) => void): FakeAcpAgentOptions {
    return {
      prompt: async (t) => {
        await t.toolCall("t1", "bash", { rawInput: { command: "rm -rf build" } });
        const r = await t.permission({ toolCallId: "t1" });
        onTurn?.(t, r);
        if (r.outcome.outcome === "cancelled") {
          await t.cancelled;
          return "cancelled";
        }
        await t.toolUpdate("t1", { status: r.outcome.optionId === "allow-once" ? "completed" : "failed" });
        return "end_turn";
      },
    };
  }

  it("只带 toolCallId 的请求：从工具调用补全标题和命令；回复 selected；从不自动批准", async () => {
    const { h, s, rec } = await open(permissionAgent());
    await s.startTurn({ turnId: "trn_1", text: "清理" });
    const ev = await rec.waitFor("request.updated");
    const req = ev.request;
    const sid8 = s.nativeThreadId.slice(0, 8);
    expect(req).toMatchObject({
      kind: "agent_approval",
      status: "pending",
      nativeMethod: "session/request_permission",
      isBlocking: true,
      hasFullText: true,
      grantsNetwork: false,
      options: [
        { id: "allow-once", label: "Allow once" },
        { id: "reject-once", label: "Reject" },
      ],
      itemNativeId: `${sid8}:t:t1`,
    });
    expect(req.id).toMatch(/^req:acp:agt_test:1:/);
    expect(req.title).toContain("rm -rf build");
    expect(req.body).toContain("rm -rf build");
    expect(ev.turnId).toBe("trn_1");
    // 没有人回复之前，适配器什么都没答。
    const agent = h.pm.lastAgent();
    expect(agent.permissionOutcomes).toEqual([]);
    await expect(s.respond({ requestId: req.id, response: { kind: "answer", text: "好" } })).rejects.toBeInstanceOf(InvalidResponseError);
    await expect(s.respond({ requestId: req.id, response: { kind: "decision", optionId: "allow-always" } })).rejects.toBeInstanceOf(InvalidResponseError);
    await s.respond({ requestId: req.id, response: { kind: "decision", optionId: "allow-once" } });
    const end = await rec.waitFor("turn.terminal");
    expect(end.status).toBe("completed");
    expect(agent.permissionOutcomes).toEqual([{ toolCallId: "t1", outcome: { outcome: "selected", optionId: "allow-once" } }]);
    expect(rec.of("request.updated").map((e) => e.request.status)).toEqual(["pending", "resolved"]);
    await expect(s.respond({ requestId: req.id, response: { kind: "decision", optionId: "allow-once" } })).rejects.toBeInstanceOf(RequestNotLiveError);
  });

  it("补不到标题：写\"智能体请求更高的权限\"，附原始参数", async () => {
    const { s, rec } = await open({
      prompt: async (t) => {
        await t.permission({ toolCallId: "ghost" });
        return "end_turn";
      },
    });
    await s.startTurn({ turnId: "trn_1", text: "x" });
    const req = (await rec.waitFor("request.updated")).request;
    expect(req.title).toBe("智能体请求更高的权限");
    expect(req.body).toContain('"toolCallId": "ghost"');
  });

  it("中断：先用 cancelled 回答挂着的请求（转为过期），再发 session/cancel，这一轮以 interrupted 结束", async () => {
    const { h, s, rec } = await open(permissionAgent());
    await s.startTurn({ turnId: "trn_1", text: "清理" });
    const req = (await rec.waitFor("request.updated")).request;
    await s.interrupt({ turnId: "trn_1" });
    const end = await rec.waitFor("turn.terminal");
    expect(end).toMatchObject({ status: "interrupted", failure: null });
    const agent = h.pm.lastAgent();
    expect(agent.permissionOutcomes).toEqual([{ toolCallId: "t1", outcome: { outcome: "cancelled" } }]);
    expect(agent.cancels).toEqual([s.nativeThreadId]);
    expect(rec.of("request.updated").map((e) => [e.request.id, e.request.status])).toEqual([
      [req.id, "pending"],
      [req.id, "expired"],
    ]);
    // 没完成的工具调用随这一轮收尾为失败。
    const t1 = [...rec.lastItems().values()].find((i) => i.nativeId.endsWith(":t:t1"))!;
    expect(t1.status).toBe("failed");
    await expect(s.respond({ requestId: req.id, response: { kind: "decision", optionId: "allow-once" } })).rejects.toBeInstanceOf(RequestNotLiveError);
  });

  it("进程退出：挂着的请求转为过期，发 session.updated exited，调用退出监听", async () => {
    const { h, s, rec } = await open(permissionAgent());
    await s.startTurn({ turnId: "trn_1", text: "清理" });
    const req = (await rec.waitFor("request.updated")).request;
    h.pm.lastChild().exit(1, null);
    await rec.waitExit();
    expect(rec.of("request.updated").map((e) => e.request.status)).toEqual(["pending", "expired"]);
    expect(rec.of("session.updated").at(-1)).toMatchObject({ status: "exited" });
    expect(rec.exits).toEqual([{ code: 1, signal: null }]);
    // 进程没了不发 turn.terminal：由核心按进程退出处理。
    expect(rec.of("turn.terminal")).toEqual([]);
    await expect(s.respond({ requestId: req.id, response: { kind: "decision", optionId: "allow-once" } })).rejects.toBeInstanceOf(RequestNotLiveError);
    await expect(s.startTurn({ turnId: "trn_2", text: "y" })).rejects.toThrow("退出");
  });

  it("关闭会话：挂着的请求转为过期，发 session/close，关标准输入", async () => {
    const { h, s, rec } = await open(permissionAgent());
    await s.startTurn({ turnId: "trn_1", text: "清理" });
    await rec.waitFor("request.updated");
    await s.close();
    expect(rec.of("request.updated").map((e) => e.request.status)).toEqual(["pending", "expired"]);
    expect(h.pm.lastAgent().closes).toEqual([s.nativeThreadId]);
    expect(h.pm.lastChild().stdinClosed).toBe(true);
  });
});

describe("轮次结果（m4-spec 4.4、4.5）", () => {
  it.each([
    ["end_turn", "completed", null, false],
    ["max_tokens", "completed", null, true],
    ["max_turn_requests", "completed", null, true],
    ["refusal", "failed", "other", false],
    ["cancelled", "interrupted", null, false],
  ] as const)("stopReason %s → %s", async (stopReason, status, kind, notice) => {
    const { s, rec } = await open({ prompt: () => stopReason });
    const end = await turn(s, rec);
    expect(end.status).toBe(status);
    expect(end.failure?.kind ?? null).toBe(kind);
    expect(rec.items().some((i) => i.type === "notice" && i.text?.includes(stopReason))).toBe(notice);
  });

  it.each([
    ["turn failed: Insufficient Balance", "usage_limit", true],
    ["turn failed: 余额不足，请充值", "usage_limit", true],
    ["turn failed: This model's maximum context length is 128000 tokens", "context", false],
    ["turn failed: 429 Too Many Requests (rate limit)", "other", false],
    ["turn failed: connection reset", "other", false],
  ] as const)("prompt 回 -32603（%s）→ failed，kind %s", async (details, kind, limit) => {
    const { s, rec } = await open({
      prompt: () => {
        throw new acp.RequestError(-32603, "Internal error", { details });
      },
    });
    const end = await turn(s, rec);
    expect(end.status).toBe("failed");
    expect(end.failure).toEqual({ kind, message: `Internal error：${details}` });
    expect(rec.of("limit.reached").length).toBe(limit ? 1 : 0);
    expect(rec.of("account.updated")).toEqual([]);
  });

  it("插话一律 not_steerable；同一会话不能同时两个 prompt", async () => {
    const { s, rec } = await open({});
    await s.startTurn({ turnId: "trn_1", text: "a" });
    expect(await s.steer({ turnId: "trn_1", text: "b" })).toBe("not_steerable");
    await expect(s.startTurn({ turnId: "trn_2", text: "c" })).rejects.toThrow("进行中的轮次");
    await s.interrupt({ turnId: "trn_1" });
    expect((await rec.waitFor("turn.terminal")).status).toBe("interrupted");
    expect(await s.steer({ turnId: "trn_1", text: "b" })).toBe("not_steerable");
  });

  it("usage_update → usage.updated，标为估算；美元花费带上", async () => {
    const { s, rec } = await open({
      prompt: async (t) => {
        await t.usage(12_345, 128_000, { amount: 0.42, currency: "USD" });
        await t.usage(13_000, 128_000, { amount: 3, currency: "CNY" });
        return "end_turn";
      },
    });
    await turn(s, rec);
    expect(rec.of("usage.updated")).toEqual([
      { type: "usage.updated", contextTokens: 12_345, isEstimate: true, totalTokens: null, window: 128_000, costUsd: 0.42 },
      { type: "usage.updated", contextTokens: 13_000, isEstimate: true, totalTokens: null, window: 128_000, costUsd: null },
    ]);
  });

  it("notice、compaction 转成条目；config_option_update 更新会话的模型显示", async () => {
    const { s, rec } = await open({
      prompt: async (t) => {
        await t.notice("上下文快满了", "建议压缩");
        await t.update({ sessionUpdate: "compaction_summary_chunk", compactionId: "c1", content: { type: "text", text: "摘要" } });
        await t.update({ sessionUpdate: "compaction_update", compactionId: "c1", status: "completed" });
        const opts = (await import("./testing/fake-agent.ts")).dshLikeConfigOptions();
        opts[0] = { ...opts[0]!, currentValue: '{"model":"deepseek-v4-pro"}' } as acp.SessionConfigOption;
        await t.update({ sessionUpdate: "config_option_update", configOptions: opts });
        await t.update({ sessionUpdate: "plan", entries: [] });
        return "end_turn";
      },
    });
    await turn(s, rec);
    const items = [...rec.lastItems().values()];
    expect(items.find((i) => i.type === "notice")!.text).toBe("上下文快满了\n建议压缩");
    expect(items.find((i) => i.type === "compaction")).toMatchObject({ status: "completed", text: "摘要" });
    expect(rec.of("session.updated").at(-1)).toMatchObject({ status: "ready", model: "DeepSeek-V4-Pro" });
  });
});

describe("认不出的更新计数（m4-spec 4.1）", () => {
  it("认不出的变体只计数、记日志，不打断后面的更新", async () => {
    const { h, s, rec, acpSession } = await open({
      prompt: async (t) => {
        await t.chunk("前", "m1");
        t.raw({ sessionUpdate: "_vendor_thing", x: 1 });
        t.raw({ sessionUpdate: "_vendor_thing", x: 2 });
        t.raw({ noVariant: true });
        await t.chunk("后", "m1");
        return "end_turn";
      },
    });
    await turn(s, rec);
    expect(acpSession.unknownUpdateCount).toBe(3);
    expect(h.warnings.filter((w) => w.msg.includes("没认出来")).map((w) => w.msg)).toEqual(["有 1 条 session/update 没认出来", "有 2 条 session/update 没认出来"]);
    expect(rec.items().find((i) => i.type === "assistant_message" && i.status === "completed")!.text).toBe("前后");
  });
});
