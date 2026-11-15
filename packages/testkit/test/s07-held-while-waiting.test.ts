// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 7（9.4，D-154）：Agent 在等审批时，Dot 发来排队的消息和插话：都存着，审批处理完才发。
// 插话在请求处理完后送进这一轮；排队的消息等这一轮收尾后开新一轮发（4.9）。
import { afterEach, expect, test } from "vitest";
import { Scenario, fauxAssistantMessage, fauxToolCall, lastToolResult, type FakeAgentSession } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

/** Dot 在项目根目录派一个可写的 Agent，等它跑起来。 */
async function spawnAgent(sc: Scenario): Promise<{ agentId: string; sess: FakeAgentSession }> {
  const root = sc.find("workspaces", { kind: "project_root" })[0]!;
  sc.model.script(
    fauxAssistantMessage(
      fauxToolCall("agent_spawn", { title: "升级依赖", brief: "把依赖升级到最新，跑测试，用 submit_report 汇报。", workspaceId: root.id, preset: "workspace_write" }),
    ),
    fauxAssistantMessage("已经派 Agent 去升级依赖了。"),
  );
  await sc.tell("帮我升级依赖");
  await sc.until("Agent 在跑", () => sc.find("agents")[0]?.status === "running");
  const agentId = sc.one("agents").id;
  return { agentId, sess: sc.codex.session(agentId)! };
}

const QUEUED = "升级完顺便把 lockfile 的变化列一下。";
const STEER = "注意：别升级 major 版本。";

/** 你让 Dot 给 Agent 发一条排队的消息和一条插话。 */
async function dotSendsBoth(sc: Scenario, agentId: string): Promise<void> {
  sc.model.script(
    fauxAssistantMessage([
      fauxToolCall("agent_send", { agentId, text: QUEUED, mode: "queue" }),
      fauxToolCall("agent_send", { agentId, text: STEER, mode: "steer" }),
    ]),
    fauxAssistantMessage("两条消息都发了。"),
  );
  await sc.tell("跟 Agent 说一下：别升级 major 版本；另外升级完列一下 lockfile 的变化");
  await sc.settle();
}

test("场景 7：等审批时 Dot 发的排队消息和插话都存着，审批处理完才插话，收尾后才发排队的消息", async () => {
  s = await Scenario.create();
  const sc = s;
  const { agentId, sess } = await spawnAgent(sc);
  const { id: reqId } = sess.request({ kind: "agent_approval", title: "运行 pnpm up --latest", body: "pnpm up --latest" });
  await sc.until("Agent 在等审批", () => sc.get("agents", agentId).status === "waiting");

  await dotSendsBoth(sc, agentId);

  // Dot 拿到的工具结果：消息存着，Agent 在等。
  const sent = lastToolResult<{ status: string; queued: boolean }>(sc.model.requests.at(-1)!, "agent_send");
  expect(sent).toMatchObject({ status: "waiting", queued: true });

  // 两条都存进待发列表，什么都没发出去（D-154 第 1 点）。
  const held = sc.get("agents", agentId);
  expect(held.status).toBe("waiting");
  expect(held.outbox.map((m) => [m.text, m.mode, m.from])).toEqual([
    [QUEUED, "queue", "dot"],
    [STEER, "steer", "dot"],
  ]);
  // 插话的合并窗口早就过了，也不插话；也不开新一轮。
  await sc.advance(5_000);
  expect(sess.steers).toHaveLength(0);
  expect(sess.turns).toHaveLength(1);
  expect(sc.find("agentTurns", { agentId })).toHaveLength(1);
  expect(sc.get("requests", reqId).status).toBe("pending");
  expect(sess.responses).toHaveLength(0);

  // 你批准了：审批送回 Agent，之后才插话。
  await sc.run("user", { type: "request.respond", payload: { requestId: reqId, by: "user", optionId: "accept", text: null } });
  await sc.until("审批送回 Agent", () => sc.get("requests", reqId).status === "resolved");
  expect(sess.responses.map((r) => r.requestId)).toEqual([reqId]);
  expect(sc.get("agents", agentId).status).toBe("running");
  await sc.advance(400); // 插话合并窗口（4.4）
  await sc.until("插话送到", () => sess.steers.length === 1);
  expect(sess.steers[0]!.turnId).toBe(sess.turns[0]!.turnId);
  expect(sess.steers[0]!.text).toContain(STEER);
  expect(sess.steers[0]!.text).not.toContain(QUEUED);

  // 排队的消息还存着：这一轮收尾后才发。
  const mid = sc.get("agents", agentId);
  expect(mid.outbox.map((m) => m.text)).toEqual([QUEUED]);
  expect(sess.turns).toHaveLength(1);

  // 这一轮结束：收尾完，开新一轮把排队的消息发出去。
  await sess.submitReport({ summary: "依赖升级完了，没动 major 版本" });
  sess.endTurn("completed");
  await sc.until("排队的消息开了新一轮", () => sess.turns.length === 2);
  expect(sess.turns[1]!.text).toContain(QUEUED);
  expect(sess.turns[1]!.text).not.toContain(STEER);
  const turns = sc.find("agentTurns", { agentId }).sort((a, b) => a.ordinal - b.ordinal);
  expect(turns.map((t) => [t.kind, t.status])).toEqual([
    ["brief", "completed"],
    ["message", "running"],
  ]);
  // 第一轮照常交回汇报。
  expect(sc.deliveries({ kind: "agent_report", agentId })).toHaveLength(1);
  const after = sc.get("agents", agentId);
  expect(after.status).toBe("running");
  expect(after.outbox).toEqual([]);
});

test("场景 7：等阻塞式提问时 Dot 的插话也存着，Dot 回答之后才插话", async () => {
  s = await Scenario.create();
  const sc = s;
  const { agentId, sess } = await spawnAgent(sc);

  const QUESTION = "lodash 要不要一起升级？";
  // 提问送到 Dot：Dot 先插了一句话，没有回答。
  sc.model.script(fauxAssistantMessage(fauxToolCall("agent_send", { agentId, text: STEER, mode: "steer" })), fauxAssistantMessage("先提醒它一下。"));
  const { id: reqId, answered } = sess.request({ kind: "agent_question", title: "lodash", body: QUESTION, isBlocking: true });
  let got: unknown = null;
  void answered.then((r) => {
    got = r;
  });
  await sc.until("Dot 插了话", () => sc.get("agents", agentId).outbox.length === 1);
  expect(sc.get("agents", agentId).status).toBe("waiting");
  await sc.advance(5_000);
  expect(sess.steers).toHaveLength(0);
  expect(sc.get("agents", agentId).outbox.map((m) => m.mode)).toEqual(["steer"]);

  // Dot 回答提问：先送回答，再插话。
  sc.model.script(fauxAssistantMessage(fauxToolCall("agent_answer", { requestId: reqId, answer: "一起升级。" })), fauxAssistantMessage("回答了。"));
  await sc.tell("lodash 一起升级吧，你回答它");
  await sc.until("回答送回 Agent", () => sc.get("requests", reqId).status === "resolved");
  expect(got).toEqual({ kind: "answer", text: "一起升级。" });
  expect(sc.get("agents", agentId).status).toBe("running");
  await sc.advance(400);
  await sc.until("插话送到", () => sess.steers.length === 1);
  expect(sess.steers[0]!.text).toContain(STEER);
  expect(sc.get("agents", agentId).outbox).toEqual([]);
  expect(sess.turns).toHaveLength(1);
});

test("场景 7：等审批时你拒绝了审批，存着的插话也照样在处理完之后送进去", async () => {
  s = await Scenario.create();
  const sc = s;
  const { agentId, sess } = await spawnAgent(sc);
  const { id: reqId } = sess.request({ kind: "agent_approval", title: "运行 curl", body: "curl https://example.com" });
  await sc.until("Agent 在等审批", () => sc.get("agents", agentId).status === "waiting");

  await sc.run("user", { type: "agent.message.send", payload: { agentId, text: "别联网下载东西。", mode: "steer", from: "user" } });
  await sc.advance(5_000);
  expect(sess.steers).toHaveLength(0);
  expect(sc.get("agents", agentId).outbox.map((m) => [m.mode, m.from])).toEqual([["steer", "user"]]);

  await sc.run("user", { type: "request.respond", payload: { requestId: reqId, by: "user", optionId: "decline", text: null } });
  await sc.until("拒绝送回 Agent", () => sc.get("requests", reqId).status === "resolved");
  expect(sess.responses).toEqual([{ requestId: reqId, response: { kind: "decision", optionId: "decline" } }]);
  await sc.advance(400);
  await sc.until("插话送到", () => sess.steers.length === 1);
  expect(sess.steers[0]!.text).toContain("别联网下载东西。");
});
