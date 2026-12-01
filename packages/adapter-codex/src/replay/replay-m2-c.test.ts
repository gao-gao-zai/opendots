// SPDX-License-Identifier: GPL-3.0-or-later
// 回放测试（m2-spec 2.2、第 11 节第 11 项）：MCP 工具、动态工具、联网搜索三种条目翻成 tool_call。
// 现有的转录里没有这三种条目（spike 时没有调用工具），这里在 turn-normal 的转录里、文件改动之后插入
// 按 0.169.0 生成类型（gen/0.169.0/v2/ThreadItem.ts）写的条目，走真的驱动和会话代码。不运行真实的 codex。
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { AgentEvent, OpenSessionInput } from "@opendots/contracts";
import { createCodexDriver } from "../driver.ts";
import type { CodexSession } from "../session.ts";
import { createReplay } from "./player.ts";
import { parseTranscript, type TranscriptEntry } from "./transcript.ts";

const THREAD = "00dc6acf-ac02-7000-8000-000000000002";
const TURN = "00dc6acf-ac03-7000-8000-000000000003";
const AG = "ag_replay";
const itm = (n: string) => `itm:codex:${AG}:${n}`;

const INPUT: OpenSessionInput = {
  agentId: AG,
  generation: 3,
  cwd: "/work/ws1",
  model: "gpt-6-luna",
  reasoningEffort: "low",
  preset: "workspace_write",
  network: false,
  env: { LANG: "C.UTF-8" },
  denyRead: ["/home/u/.local/share/opendots", "/home/u/.ssh", "/home/u/.codex/auth.json"],
  developerInstructions: "完成后调用 submit_report 汇报。",
  mcpServers: [{ name: "opendots", url: "http://127.0.0.1:4777/mcp", bearerToken: "tok-gen3" }],
  resume: null,
};

const mcpBase = { arguments: {}, appContext: null, mcpAppUi: null, pluginId: null, readOnlyHint: null, result: null, durationMs: null };
const TOOL_ITEMS: { started: Record<string, unknown>; completed: Record<string, unknown> }[] = [
  {
    started: { type: "mcpToolCall", id: "call_report", server: "opendots", tool: "submit_report", status: "inProgress", error: null, ...mcpBase },
    completed: { type: "mcpToolCall", id: "call_report", server: "opendots", tool: "submit_report", status: "completed", error: null, ...mcpBase, durationMs: 12 },
  },
  {
    started: { type: "mcpToolCall", id: "call_docs", server: "docs", tool: "lookup", status: "inProgress", error: null, ...mcpBase },
    completed: { type: "mcpToolCall", id: "call_docs", server: "docs", tool: "lookup", status: "failed", error: { message: "not found" }, ...mcpBase },
  },
  {
    started: { type: "dynamicToolCall", id: "call_dyn", namespace: null, tool: "open_browser", arguments: {}, status: "inProgress", contentItems: null, success: null, durationMs: null },
    completed: { type: "dynamicToolCall", id: "call_dyn", namespace: null, tool: "open_browser", arguments: {}, status: "completed", contentItems: [], success: true, durationMs: 3 },
  },
  {
    started: { type: "webSearch", id: "ws_1", query: "", action: null, results: null },
    completed: { type: "webSearch", id: "ws_1", query: "vitest fake timers", action: { type: "search", query: "vitest fake timers", queries: null }, results: null },
  },
];

/** turn-normal 的转录，在文件改动完成之后插入工具条目。 */
function transcript(): TranscriptEntry[] {
  const entries = parseTranscript(readFileSync(new URL("../../test/fixtures/turn-normal.ndjson", import.meta.url), "utf8"));
  const at = entries.findIndex((e) => {
    if (e.type !== "emit_inbound") return false;
    const f = e.frame as { method?: string; params?: { item?: { type?: string } } };
    return f.method === "item/completed" && f.params?.item?.type === "fileChange";
  });
  expect(at).toBeGreaterThan(0);
  const frames: TranscriptEntry[] = TOOL_ITEMS.flatMap(({ started, completed }) => [
    { type: "emit_inbound", frame: { method: "item/started", params: { item: started, threadId: THREAD, turnId: TURN } } },
    { type: "emit_inbound", frame: { method: "item/completed", params: { item: completed, threadId: THREAD, turnId: TURN } } },
  ]) as TranscriptEntry[];
  return [...entries.slice(0, at + 1), ...frames, ...entries.slice(at + 1)];
}

const neverTimers = {
  setTimeout: (() => 0) as unknown as typeof setTimeout,
  clearTimeout: (() => {}) as unknown as typeof clearTimeout,
};

describe("C 块：Codex 的工具条目翻成 tool_call（回放）", () => {
  it("MCP 工具、动态工具、联网搜索各是一个 tool_call 条目，报告服务的 server 是 opendots", async () => {
    const { player, processManager } = createReplay(transcript(), { chunking: "frame" });
    const driver = createCodexDriver({
      machine: { kind: "local" },
      processManager,
      codexBinary: "/opt/codex/bin/codex",
      codexHome: "/home/u/.local/share/opendots/codex-home",
      platform: "linux",
      windowsSandbox: null,
      baseEnv: { PATH: "/usr/bin:/bin", HOME: "/home/u" },
      logger: { warn: () => {} },
      permissionProfileName: () => "opendots",
      timers: neverTimers,
    });
    const session = (await driver.openSession(INPUT)) as CodexSession;
    const events: AgentEvent[] = [];
    let terminal!: () => void;
    const ended = new Promise<void>((r) => (terminal = r));
    session.onEvent((e) => {
      events.push(e);
      if (e.type === "turn.terminal") terminal();
    });
    await player.idle();
    await session.startTurn({ turnId: "trn_1", text: "Run exactly `sleep 20 && echo done` in the shell, then reply with only its output." });
    await ended;
    await session.close();
    await player.done;
    player.assertComplete();

    const items = events.flatMap((e) => (e.type === "item.updated" ? [e] : []));
    expect(items.every((e) => e.turnId === "trn_1")).toBe(true);
    const tools = items.filter((e) => e.item.type === "tool_call").map((e) => e.item);
    expect(tools.map((t) => `${t.nativeId}:${t.status}`)).toEqual([
      "call_report:in_progress",
      "call_report:completed",
      "call_docs:in_progress",
      "call_docs:failed",
      "call_dyn:in_progress",
      "call_dyn:completed",
      "ws_1:in_progress",
      "ws_1:completed",
    ]);
    expect(tools[1]).toEqual({
      id: itm("call_report"),
      nativeId: "call_report",
      type: "tool_call",
      status: "completed",
      text: "调用 MCP 工具 opendots.submit_report",
      command: null,
      cwd: null,
      exitCode: null,
      output: null,
      files: null,
      requestId: null,
      tool: { server: "opendots", name: "submit_report" },
    });
    expect(tools[3]).toMatchObject({ text: "调用 MCP 工具 docs.lookup：not found", tool: { server: "docs", name: "lookup" } });
    expect(tools[5]).toMatchObject({ text: "调用工具 open_browser", tool: { server: null, name: "open_browser" } });
    expect(tools[7]).toMatchObject({ text: "网页搜索：vitest fake timers", tool: { server: null, name: "web_search" } });
    // 别的条目不带 tool
    expect(items.filter((e) => e.item.type !== "tool_call").every((e) => e.item.tool === undefined)).toBe(true);
  });
});
