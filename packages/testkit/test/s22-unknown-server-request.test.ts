// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 22（9.4）：Codex 发来不认识的服务端请求：返回错误，这一轮不挂死（D-142）。
// 真的 Codex 适配器（CodexSession）跑在适配器自己的回放进程上，回放里 Codex 在一轮中途发来不认识的请求；
// 适配器发出的统一事件再原样转给场景里真的 OpenDots（经 FakeCodex 的会话），断言平台这一侧照常收尾。
import { readFileSync } from "node:fs";
import type { AgentEvent, OpenSessionInput } from "@opendots/contracts";
import { createCodexDriver, createReplay, parseTranscript, type TranscriptEntry } from "@opendots/adapter-codex";
import { afterEach, expect, test } from "vitest";
import { Scenario, fauxAssistantMessage, fauxToolCall, lastToolResult } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const THREAD = "00dc6acf-ac02-7000-8000-000000000002";
const NATIVE_TURN = "00dc6acf-ac0f-7000-8000-00000000000f";
const REPLAY_AGENT = "ag_replay";

/** 回放转录要求的打开参数（和适配器的回放转录一致）。 */
const REPLAY_INPUT: OpenSessionInput = {
  agentId: REPLAY_AGENT,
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

/**
 * 转录：打开会话、开一轮（沿用适配器回放转录的前半段），然后 Codex 在这一轮中途发来两个服务端请求：
 * 一个完全不认识的方法、一个动态工具调用。适配器应立即回 JSON-RPC 错误；之后 Codex 照常发消息、结束这一轮。
 */
function transcript(): TranscriptEntry[] {
  const base = parseTranscript(readFileSync(new URL("../../adapter-codex/test/fixtures/unknown-requests.ndjson", import.meta.url), "utf8"));
  const cut = base.findIndex((e) => e.type === "emit_inbound" && (e.frame as { method?: string }).method === "turn/started");
  if (cut < 0) throw new Error("回放转录里没有 turn/started");
  const tp = { threadId: THREAD, turnId: NATIVE_TURN };
  const msgItem = (text: string, done: boolean) => ({
    type: "agentMessage",
    moderation: null,
    id: "msg_after_unknown",
    text,
    phase: "final_answer",
    memoryCitation: null,
    delivery: null,
    questions: null,
    startedAtMs: 1794678290000,
    completedAtMs: done ? 1794678291000 : null,
  });
  const turn = (status: string) => ({
    id: NATIVE_TURN,
    rootTurnId: NATIVE_TURN,
    items: [],
    itemsView: "notLoaded",
    status,
    error: null,
    startedAt: 1262304285,
    completedAt: status === "completed" ? 1794678300 : null,
    durationMs: status === "completed" ? 15000 : null,
  });
  return [
    ...base.slice(0, cut + 1),
    { type: "emit_inbound", frame: { id: 31, method: "thread/futureFeature/request", params: { ...tp, payload: { anything: true } } } },
    { type: "expect_outbound", frame: { id: 31, error: { code: -32601, message: "method not found: thread/futureFeature/request" } } },
    { type: "emit_inbound", frame: { id: 32, method: "item/tool/call", params: { ...tp, callId: "dyn_9", namespace: null, tool: "lookup", arguments: {} } } },
    { type: "expect_outbound", frame: { id: 32, error: { code: -32601, message: "OpenDots 没有注册动态工具" } } },
    { type: "emit_inbound", frame: { method: "item/started", params: { item: msgItem("", false), ...tp, startedAtMs: 1794678290000 } } },
    { type: "emit_inbound", frame: { method: "item/completed", params: { item: msgItem("没有卡住，接着干完了", true), ...tp, completedAtMs: 1794678291000 } } },
    { type: "emit_inbound", frame: { method: "turn/completed", params: { threadId: THREAD, turn: turn("completed") } } },
  ];
}

interface AdapterRun {
  events: AgentEvent[];
  outbound: unknown[];
  warnings: string[];
}

/** 用真的适配器跑一轮回放：开一轮，等到 turn.terminal（会话退出了就报错）。 */
async function runAdapterTurn(turnId: string): Promise<AdapterRun> {
  const { player, processManager } = createReplay(transcript(), { chunking: "frame" });
  const warnings: string[] = [];
  const driver = createCodexDriver({
    machine: { kind: "local" },
    processManager,
    codexBinary: "/opt/codex/bin/codex",
    codexHome: "/home/u/.local/share/opendots/codex-home",
    platform: "linux",
    windowsSandbox: null,
    baseEnv: { PATH: "/usr/bin:/bin", HOME: "/home/u" },
    logger: { warn: (m: string) => void warnings.push(m) },
    permissionProfileName: () => "opendots",
    timers: { setTimeout: (() => 0) as unknown as typeof setTimeout, clearTimeout: (() => {}) as unknown as typeof clearTimeout },
  });
  const session = await driver.openSession(REPLAY_INPUT);
  const events: AgentEvent[] = [];
  const terminal = new Promise<void>((resolve, reject) =>
    session.onEvent((e) => {
      events.push(e);
      if (e.type === "turn.terminal") resolve();
      if (e.type === "session.updated" && e.status === "exited") reject(new Error(`回放会话退出了：${player.failures.join("\n")}`));
    }),
  );
  await player.idle();
  await session.startTurn({ turnId, text: "随便做点什么" });
  await terminal;
  await player.done;
  player.assertComplete();
  return { events, outbound: player.outbound, warnings };
}

test("场景 22：Codex 一轮中途发来不认识的服务端请求：适配器回错误，这一轮照常结束，平台照常收尾", async () => {
  let run: AdapterRun | null = null;
  s = await Scenario.create({
    script: async (sess, turn) => {
      run = await runAdapterTurn(turn.turnId);
      const agentId = sess.input.agentId;
      // 适配器的条目编号带着回放里的 Agent 编号，换成场景里的。
      for (const e of run.events) {
        if (e.type !== "item.updated") continue;
        sess.emit({ ...e, item: { ...e.item, id: e.item.id.replace(`itm:codex:${REPLAY_AGENT}:`, `itm:codex:${agentId}:`) } });
      }
      await sess.submitReport({ status: "done", summary: "照常干完了" });
      const t = run.events.find((e): e is Extract<AgentEvent, { type: "turn.terminal" }> => e.type === "turn.terminal")!;
      sess.endTurn(t.status, t.failure);
    },
  });
  const sc = s;
  sc.model.script(
    fauxAssistantMessage(fauxToolCall("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName: "unk" })),
    (ctx) =>
      fauxAssistantMessage(
        fauxToolCall("agent_spawn", {
          title: "随便做点什么",
          brief: "随便做点什么，完成后用 submit_report 汇报。",
          workspaceId: lastToolResult<{ workspaceId: string }>(ctx, "workspace_request").workspaceId,
          preset: "workspace_write",
        }),
      ),
    fauxAssistantMessage("派好了。"),
  );
  await sc.tell("派个 Agent");
  await sc.until("Agent 这一轮结束并交回汇报", () => sc.find("agentTurns")[0]?.status === "completed" && sc.deliveries({ kind: "agent_report" }).length === 1);

  // 适配器一侧：两个请求都立即回了 JSON-RPC 错误（method not found），不认识的那个记了日志。
  const r = run as AdapterRun | null;
  expect(r).not.toBeNull();
  const errors = r!.outbound.filter((f) => (f as { error?: unknown }).error) as { id: number; error: { code: number; message: string } }[];
  expect(errors.map((f) => [f.id, f.error.code, f.error.message])).toEqual([
    [31, -32601, "method not found: thread/futureFeature/request"],
    [32, -32601, "OpenDots 没有注册动态工具"],
  ]);
  expect(r!.warnings).toEqual(["Codex 发来不认识的服务端请求 thread/futureFeature/request"]);
  // 不认识的请求不会变成等人回复的请求。
  expect(r!.events.filter((e) => e.type === "request.updated")).toEqual([]);
  expect(r!.events.find((e) => e.type === "turn.terminal")).toMatchObject({ status: "completed", failure: null });

  // 平台一侧：时间线上有说明，收件箱里没有请求，这一轮正常结束、汇报送到 Dot，Agent 进入 completed。
  const agent = sc.one("agents");
  const items = sc.find("items", { agentId: agent.id });
  const notices = items.filter((i) => i.type === "notice").map((i) => i.text);
  expect(notices).toEqual(["Codex 发来不认识的请求 thread/futureFeature/request，已返回错误", "Codex 请求调用动态工具，OpenDots 没有注册，已返回错误"]);
  expect(items.some((i) => i.type === "assistant_message" && i.text === "没有卡住，接着干完了")).toBe(true);
  expect(sc.find("requests", { agentId: agent.id })).toEqual([]);
  expect(sc.one("agentTurns", { agentId: agent.id }).status).toBe("completed");
  // 交回过汇报：completed（2.3），不是卡在 running / finishing。
  expect(sc.get("agents", agent.id).status).toBe("completed");
  const report = sc.deliveries({ kind: "agent_report" })[0]!;
  expect(report.text).toContain("照常干完了");
  expect(report.status).toBe("delivered");
  expect(sc.deliveries({ kind: "agent_no_report" })).toHaveLength(0);
});
