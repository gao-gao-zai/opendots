// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@opendots/contracts";
import { silentAdapterLogger, type AcpIo } from "@opendots/adapter-acp";
import { AntigravitySession, detectAgentExecutorError, type AntigravitySessionOptions } from "../src/index.ts";

function createFakeAcpChild() {
  let stdoutCb: (chunk: string) => void = () => {};
  let stderrCb: (chunk: string) => void = () => {};
  let resolveExit!: (info: { code: number | null; signal: string | null }) => void;
  const exited = new Promise<{ code: number | null; signal: string | null }>((r) => (resolveExit = r));
  const sent: Record<string, unknown>[] = [];
  let buf = "";

  const io: AcpIo = {
    write(data: string) {
      buf += data;
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const l of lines) {
        if (l.trim()) sent.push(JSON.parse(l) as Record<string, unknown>);
      }
    },
    closeStdin() {
      resolveExit({ code: 0, signal: null });
    },
    onStdout(cb) {
      stdoutCb = cb;
    },
    onStderr(cb) {
      stderrCb = cb;
    },
    exited,
  };

  return {
    io,
    sent,
    sendFromAgent(msg: unknown) {
      stdoutCb(`${JSON.stringify(msg)}\n`);
    },
    emitStderr(text: string) {
      stderrCb(text);
    },
    exit(code = 0) {
      resolveExit({ code, signal: null });
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((r) => setTimeout(r, 15));
}

async function openFakeSession(options: Partial<AntigravitySessionOptions> = {}) {
  const fake = createFakeAcpChild();
  const session = new AntigravitySession({
    agentId: "ag-shutdown", generation: 1, child: fake.io, logger: silentAdapterLogger, sandboxActive: false, auth: "oauth", ...options,
  });
  const opened = session.open({
    input: {
      agentId: "ag-shutdown", generation: 1, cwd: "/tmp/ws", preset: "read_only", network: false,
      model: null, reasoningEffort: null, env: {}, denyRead: [], developerInstructions: "",
      mcpServers: [{ name: "opendots_agent", url: "http://127.0.0.1:9999/mcp", bearerToken: "fake" }], resume: null,
    },
    checkReport: async () => ({ ok: true, message: "ok" }),
  });
  await flushMicrotasks();
  const init = fake.sent.shift()!;
  fake.sendFromAgent({
    jsonrpc: "2.0", id: init.id,
    result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { close: {} } } },
  });
  await flushMicrotasks();
  const created = fake.sent.shift()!;
  fake.sendFromAgent({
    jsonrpc: "2.0", id: created.id,
    result: { sessionId: "shutdown-session", modes: { currentModeId: "default", availableModes: [{ id: "default" }] } },
  });
  await opened;
  return { fake, session };
}

describe("detectAgentExecutorError", () => {
  it("flags 401 UNAUTHENTICATED and 429 RESOURCE_EXHAUSTED executor chunks", () => {
    const auth = detectAgentExecutorError("⚠ agent executor error: HTTP 401 UNAUTHENTICATED");
    expect(auth).toMatchObject({ isAuthError: true, isRateLimit: false });

    const rate = detectAgentExecutorError("⚠ failed to construct executor: 429 RESOURCE_EXHAUSTED quota exceeded");
    expect(rate).toMatchObject({ isRateLimit: true, kind: "usage_limit" });

    expect(detectAgentExecutorError("Normal text reply")).toBeNull();
  });
});

describe("AntigravitySession protocol lifecycle", () => {
  it("does not reuse a session whose process tree is being terminated after a cancel timeout", async () => {
    const terminate = vi.fn(async () => {});
    const { fake, session } = await openFakeSession({ closeTimeoutMs: 25, terminateAfterCancel: terminate });
    const events: AgentEvent[] = [];
    session.onEvent((event) => events.push(event));
    await session.startTurn({ turnId: "timed-out-cancel", text: "test" });
    await flushMicrotasks();
    const prompt = fake.sent.find((message) => message.method === "session/prompt")!;
    await session.interrupt({ turnId: "timed-out-cancel" });
    await session.interrupt({ turnId: "timed-out-cancel" });
    await vi.waitFor(() => expect(terminate).toHaveBeenCalledTimes(1));
    expect(fake.sent.filter((message) => message.method === "session/cancel")).toHaveLength(1);

    // The agent replies after termination has begun but before the process exits.
    fake.sendFromAgent({ jsonrpc: "2.0", id: prompt.id, result: { stopReason: "end_turn" } });
    await flushMicrotasks();
    expect(events).toContainEqual(expect.objectContaining({
      type: "turn.terminal", turnId: "timed-out-cancel", status: "interrupted",
    }));
    await expect(session.startTurn({ turnId: "next", text: "test" })).rejects.toThrow("正在关闭");
    expect(fake.sent.filter((message) => message.method === "session/prompt")).toHaveLength(1);
    fake.exit();
  });

  it("rejects a late report permission while closing an active session", async () => {
    const { fake, session } = await openFakeSession();
    await session.startTurn({ turnId: "closing", text: "test" });
    const closed = session.close();
    expect(session.close()).toBe(closed);
    await flushMicrotasks();
    const close = fake.sent.find((message) => message.method === "session/close")!;
    fake.sendFromAgent({
      jsonrpc: "2.0", id: "late-report", method: "session/request_permission",
      params: {
        sessionId: "shutdown-session",
        toolCall: { toolCallId: "report", name: "mcp_opendots_agent_submit_report", kind: "other" },
        options: [{ optionId: "allow", kind: "allow_once" }],
      },
    });
    await flushMicrotasks();
    expect(fake.sent.find((message) => message.id === "late-report")?.result).toEqual({ outcome: { outcome: "cancelled" } });
    expect(fake.sent.filter((message) => message.method === "session/close")).toHaveLength(1);
    fake.sendFromAgent({ jsonrpc: "2.0", id: close.id, result: {} });
    await closed;
  });

  it("rebinds the report server and requires the restricted mode after a native resume", async () => {
    const fake = createFakeAcpChild();
    const session = new AntigravitySession({
      agentId: "ag-1", generation: 2, child: fake.io, logger: silentAdapterLogger, sandboxActive: false, auth: "oauth",
    });
    const opened = session.open({
      input: {
        agentId: "ag-1", generation: 2, cwd: "/tmp/ws", preset: "workspace_write", network: false,
        model: null, reasoningEffort: null, env: {}, denyRead: [], developerInstructions: "",
        mcpServers: [{ name: "opendots_agent", url: "http://127.0.0.1:9999/mcp", bearerToken: "generation-2" }],
        resume: { nativeThreadId: "old-session" },
      },
      checkReport: async () => ({ ok: true, message: "ok" }),
    });

    await flushMicrotasks();
    const init = fake.sent.shift()!;
    fake.sendFromAgent({
      jsonrpc: "2.0", id: init.id,
      result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} }, mcpCapabilities: { http: true } } },
    });
    await flushMicrotasks();
    const resume = fake.sent.shift()!;
    expect(resume).toMatchObject({
      method: "session/resume",
      params: { sessionId: "old-session", mcpServers: [{ headers: [{ name: "Authorization", value: "Bearer generation-2" }] }] },
    });
    fake.sendFromAgent({ jsonrpc: "2.0", id: resume.id, result: {} });
    await flushMicrotasks();
    const mode = fake.sent.shift()!;
    expect(mode).toMatchObject({ method: "session/set_mode", params: { sessionId: "old-session", modeId: "default" } });
    const rejection = expect(opened).rejects.toThrow("test mode rejected");
    fake.sendFromAgent({ jsonrpc: "2.0", id: mode.id, error: { code: -32603, message: "test mode rejected" } });
    await rejection;
    fake.exit();
  });

  it("handles initialize, session/new, set_mode, permission prompt, usage, and executor error turns", async () => {
    const fake = createFakeAcpChild();
    const session = new AntigravitySession({
      agentId: "ag-1",
      generation: 1,
      child: fake.io,
      logger: silentAdapterLogger,
      sandboxActive: false,
      auth: "oauth",
    });

    const events: AgentEvent[] = [];
    session.onEvent((e) => events.push(e));

    const openPromise = session.open({
      input: {
        agentId: "ag-1",
        generation: 1,
        cwd: "/tmp/ws",
        preset: "ask",
        network: true,
        model: "gemini-4-neon",
        reasoningEffort: null,
        env: {},
        denyRead: [],
        developerInstructions: "Be careful",
        mcpServers: [{ name: "opendots_agent", url: "http://127.0.0.1:9999/mcp", bearerToken: "tok" }],
        resume: null,
      },
      checkReport: async () => ({ ok: true, message: "ok" }),
    });

    await flushMicrotasks();
    const initReq = fake.sent.shift()!;
    expect(initReq.method).toBe("initialize");
    fake.sendFromAgent({
      jsonrpc: "2.0",
      id: initReq.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: true },
          sessionCapabilities: { resume: {}, close: {}, _meta: {} },
          _meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
        },
      },
    });

    await flushMicrotasks();
    const newReq = fake.sent.shift()!;
    expect(newReq.method).toBe("session/new");
    expect((newReq.params as { systemPrompt?: { mode: string } }).systemPrompt?.mode).toBe("append");
    fake.sendFromAgent({
      jsonrpc: "2.0",
      id: newReq.id,
      result: {
        sessionId: "sess-ag-1",
        modes: { currentModeId: "accept-edits", availableModes: [{ id: "default" }, { id: "accept-edits" }] },
        models: { currentModelId: "default-m", availableModels: [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }] },
      },
    });

    await flushMicrotasks();
    const modeReq = fake.sent.shift()!;
    expect(modeReq.method).toBe("session/set_mode");
    expect(modeReq.params).toEqual({ sessionId: "sess-ag-1", modeId: "default" });
    fake.sendFromAgent({ jsonrpc: "2.0", id: modeReq.id, result: {} });

    await flushMicrotasks();
    const modelReq = fake.sent.shift()!;
    expect(modelReq.method).toBe("session/set_model");
    expect(modelReq.params).toEqual({ sessionId: "sess-ag-1", modelId: "gemini-4-neon" });
    fake.sendFromAgent({ jsonrpc: "2.0", id: modelReq.id, result: {} });

    await openPromise;
    expect(events.some((e) => e.type === "session.updated" && e.status === "ready" && e.costSource === "unmetered")).toBe(true);
    expect(events.find((e) => e.type === "session.updated" && e.status === "ready")).toMatchObject({
      sandboxMatches: null, sandbox: { osSandbox: false },
    });
    expect(newReq.params).toMatchObject({
      mcpServers: [{ name: "opendots_agent", headers: [{ name: "Authorization", value: "Bearer tok" }] }],
    });

    // Start turn 1 with workspace write permission prompt + PromptResponse.usage
    await session.startTurn({ turnId: "t-1", text: "Run pwd" });
    await flushMicrotasks();
    const promptReq1 = fake.sent.shift()!;
    expect(promptReq1.method).toBe("session/prompt");

    fake.sendFromAgent({
      jsonrpc: "2.0",
      id: "perm-1",
      method: "session/request_permission",
      params: {
        sessionId: "sess-ag-1",
        toolCall: { toolCallId: "tc-1", name: "write_to_file", title: "write_to_file", kind: "edit", rawInput: { TargetFile: "note.txt" } },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "allow_always", name: "Allow always", kind: "allow_always" },
          { optionId: "reject_once", name: "Reject once", kind: "reject_once" },
        ],
      },
    });
    await flushMicrotasks();

    const reqEv = events.find((e) => e.type === "request.updated" && e.request.status === "pending");
    expect(reqEv?.type).toBe("request.updated");
    if (reqEv?.type === "request.updated") {
      expect(reqEv.request.nativeMethod).toBe("antigravity/tool_approval");
      expect(reqEv.request.options.map((o) => o.id)).toEqual(["allow_once", "reject_once"]);
      await session.respond({ requestId: reqEv.request.id, response: { kind: "decision", optionId: "allow_once" } });
    }
    await flushMicrotasks();
    const permReply = fake.sent.find((m) => m.id === "perm-1");
    expect(permReply?.result).toEqual({ outcome: { outcome: "selected", optionId: "allow_once" } });

    fake.sendFromAgent({
      jsonrpc: "2.0", id: "report-1", method: "session/request_permission",
      params: {
        sessionId: "sess-ag-1",
        toolCall: { toolCallId: "report", name: "mcp_opendots_agent_submit_report", kind: "other" },
        options: [{ optionId: "allow", kind: "allow_once" }],
      },
    });
    await flushMicrotasks();
    expect(fake.sent.find((m) => m.id === "report-1")?.result).toEqual({
      outcome: { outcome: "selected", optionId: "allow" },
    });

    fake.sendFromAgent({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "sess-ag-1", update: { sessionUpdate: "usage_update", used: 420, size: 1048576 } },
    });
    fake.sendFromAgent({
      jsonrpc: "2.0",
      id: promptReq1.id,
      result: {
        stopReason: "end_turn",
        usage: { inputTokens: 300, outputTokens: 120, cachedReadTokens: 50, cachedWriteTokens: 0, totalTokens: 420 },
      },
    });
    await flushMicrotasks();

    expect(events.some((e) => e.type === "usage.updated" && e.sample?.inputTokens === 300 && e.sample?.outputTokens === 120)).toBe(true);
    expect(events.some((e) => e.type === "turn.terminal" && e.turnId === "t-1" && e.status === "completed")).toBe(true);

    // Start turn 2 with agent executor error chunk ending in end_turn -> must fail turn
    await session.startTurn({ turnId: "t-2", text: "Fail turn" });
    await flushMicrotasks();
    const promptReq2 = fake.sent.find((m) => m.method === "session/prompt" && m.id !== promptReq1.id)!;
    fake.sendFromAgent({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-ag-1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⚠ agent executor error: HTTP 401 UNAUTHENTICATED" } },
      },
    });
    fake.sendFromAgent({ jsonrpc: "2.0", id: promptReq2.id, result: { stopReason: "end_turn" } });
    await flushMicrotasks();

    const failTerm = events.find((e) => e.type === "turn.terminal" && e.turnId === "t-2");
    expect(failTerm).toMatchObject({ type: "turn.terminal", status: "failed" });

    await session.startTurn({ turnId: "t-3", text: "Interrupt turn" });
    await flushMicrotasks();
    const promptReq3 = fake.sent.filter((m) => m.method === "session/prompt").at(-1)!;
    const approval = {
      sessionId: "sess-ag-1",
      toolCall: { toolCallId: "tc-cancel", name: "write_to_file", kind: "edit", rawInput: { TargetFile: "note.txt" } },
      options: [{ optionId: "allow", kind: "allow_once" }],
    };
    fake.sendFromAgent({ jsonrpc: "2.0", id: "perm-cancel", method: "session/request_permission", params: approval });
    await flushMicrotasks();
    await session.interrupt({ turnId: "t-3" });
    fake.sendFromAgent({ jsonrpc: "2.0", id: "perm-cancel-late", method: "session/request_permission", params: approval });
    await flushMicrotasks();
    expect(fake.sent).toContainEqual(expect.objectContaining({ method: "session/cancel", params: { sessionId: "sess-ag-1" } }));
    for (const id of ["perm-cancel", "perm-cancel-late"]) {
      expect(fake.sent.find((m) => m.id === id)?.result).toEqual({ outcome: { outcome: "cancelled" } });
    }
    expect(events).toContainEqual(expect.objectContaining({
      type: "request.updated", turnId: "t-3", request: expect.objectContaining({ status: "expired" }),
    }));
    fake.sendFromAgent({ jsonrpc: "2.0", id: promptReq3.id, result: { stopReason: "cancelled" } });
    await flushMicrotasks();
    expect(events).toContainEqual(expect.objectContaining({ type: "turn.terminal", turnId: "t-3", status: "interrupted" }));
    await session.startTurn({ turnId: "t-4", text: "Continue" });

    fake.exit(0);
    await flushMicrotasks();
  });
});
