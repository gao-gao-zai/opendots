// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 6（9.4）：Agent 提问，Dot 回答；另一次提问没人回答、这一轮结束了，提问转为"用新消息回答"，
// 你 40 分钟后回答，答案作为新消息送到（D-155、4.9）。
import { afterEach, expect, test } from "vitest";
import { Scenario, fauxAssistantMessage, fauxToolCall, type FakeAgentSession } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const MIN = 60_000;

/** Dot 在项目根目录派一个可写的 Agent，等它跑起来。 */
async function spawnAgent(sc: Scenario): Promise<{ agentId: string; sess: FakeAgentSession }> {
  const root = sc.find("workspaces", { kind: "project_root" })[0]!;
  sc.model.script(
    fauxAssistantMessage(
      fauxToolCall("agent_spawn", { title: "整理文档", brief: "整理 README，用 submit_report 汇报。", workspaceId: root.id, preset: "workspace_write" }),
    ),
    fauxAssistantMessage("已经派 Agent 去整理文档了。"),
  );
  await sc.tell("帮我整理一下文档");
  await sc.until("Agent 在跑", () => sc.find("agents")[0]?.status === "running");
  const agentId = sc.one("agents").id;
  return { agentId, sess: sc.codex.session(agentId)! };
}

/** 按看门狗的检查间隔（30 秒）一步一步往前推。 */
async function wait(sc: Scenario, ms: number): Promise<void> {
  const step = 30_000;
  for (let left = ms; left > 0; left -= step) await sc.advance(Math.min(step, left));
}

/** 按问题文本找出 Agent 提问的 requestId。 */
function questionIdIn(sc: Scenario, body: string): string {
  const r = sc.find("requests", { kind: "agent_question" }).find((x) => x.body === body);
  if (!r) throw new Error(`没有提问：${body}`);
  return r.id;
}

test("场景 6：Agent 提问，Dot 用 agent_answer 回答，答案直接送回在等的 Agent", async () => {
  s = await Scenario.create();
  const sc = s;
  const { agentId, sess } = await spawnAgent(sc);

  const QUESTION = "README 用中文还是英文？";
  // 提问送到 Dot：Dot 看到投递，用 agent_answer 回答。
  sc.model.script(
    () => fauxAssistantMessage(fauxToolCall("agent_answer", { requestId: questionIdIn(sc, QUESTION), answer: "用中文。" })),
    fauxAssistantMessage("回答了。"),
  );
  const { id: reqId, answered } = sess.request({ kind: "agent_question", title: "语言", body: QUESTION, isBlocking: true });
  let got: unknown = null;
  void answered.then((r) => {
    got = r;
  });
  await sc.until("Dot 的回答送回 Agent", () => sc.get("requests", reqId).status === "resolved");

  // 提问作为投递送到 Dot，来源是 agent，带 requestId。
  const q = sc.deliveries({ kind: "agent_question", agentId });
  expect(q).toHaveLength(1);
  expect(q[0]!.source).toBe("agent");
  expect(q[0]!.text).toContain(QUESTION);
  expect(q[0]!.text).toContain(reqId);
  expect(q[0]!.status).toBe("delivered");

  const r = sc.get("requests", reqId);
  expect(r.answeredBy).toBe("dot");
  expect(r.responseCapability).toBe("live");
  expect(sess.responses).toEqual([{ requestId: reqId, response: { kind: "answer", text: "用中文。" } }]);
  expect(got).toEqual({ kind: "answer", text: "用中文。" });
  // 阻塞式提问回答完，Agent 回到 running。
  expect(sc.get("agents", agentId).status).toBe("running");
  // 回答走的是 live 回调，不开新一轮。
  expect(sess.turns).toHaveLength(1);
});

test("场景 6：提问没人回答这一轮就结束了，转为用新消息回答；你 40 分钟后回答，答案作为新一轮的消息送到", async () => {
  s = await Scenario.create();
  const sc = s;
  const { agentId, sess } = await spawnAgent(sc);
  const firstThread = sess.nativeThreadId;

  const QUESTION = "要不要顺便把 CHANGELOG 也整理了？";
  // Dot 收到提问，但没回答（默认的回复只说一句话）。
  const { id: reqId } = sess.request({ kind: "agent_question", title: "CHANGELOG", body: QUESTION, isBlocking: false });
  await sc.until("提问送到 Dot", () => sc.deliveries({ kind: "agent_question", agentId }).some((x) => x.status === "delivered"));
  expect(sc.get("requests", reqId).responseCapability).toBe("live");

  // Agent 不等了，交汇报、结束这一轮。
  await sess.submitReport({ summary: "README 整理好了", openIssues: "CHANGELOG 要不要整理，等回答" });
  sess.endTurn("completed");
  await sc.until("这一轮收尾完", () => sc.get("agents", agentId).status === "completed");

  // 有完整问题文本的提问：转为"用新消息回答"，保持待回答（D-155）。不是过期。
  const pending = sc.get("requests", reqId);
  expect(pending.status).toBe("pending");
  expect(pending.responseCapability).toBe("message");
  expect(pending.notResumableReason).toBeNull();

  // 你离开了 40 分钟。期间 Agent 的空闲进程被关掉（5.6）。
  await wait(sc, 40 * MIN);
  expect(sc.get("agents", agentId).sessionLoaded).toBe(false);
  expect(sc.get("requests", reqId).status).toBe("pending");
  // 异步式提问 30 分钟没人回答：给 Dot 一条提醒，只提醒一次（5.6）。
  const reminders = sc.deliveries({ kind: "watchdog", agentId }).filter((x) => x.attrs.request === reqId);
  expect(reminders).toHaveLength(1);
  expect(reminders[0]!.text).toContain(QUESTION);
  const sessionsBefore = sc.codex.sessions.length;

  // 你回来回答：不报错，答案记在请求上。
  const out = await sc.try("user", { type: "request.respond", payload: { requestId: reqId, by: "user", optionId: null, text: "要，顺便整理 CHANGELOG。" } });
  expect(out.status).toBe("accepted");
  await sc.until("答案作为新一轮送到 Agent", () => sc.get("requests", reqId).status === "resolved");

  // 进程不在：先恢复会话（thread/resume），再开新一轮发出去（4.9）。
  expect(sc.codex.sessions.length).toBe(sessionsBefore + 1);
  const resumed = sc.codex.session(agentId)!;
  expect(resumed).not.toBe(sess);
  expect(resumed.input.resume).toEqual({ nativeThreadId: firstThread });
  expect(resumed.turns).toHaveLength(1);
  const text = resumed.turns[0]!.text;
  expect(text).toContain(QUESTION);
  expect(text).toContain("要，顺便整理 CHANGELOG。");

  // 新一轮由决策函数分配，记着附上的是哪条提问的答案。
  const turns = sc.find("agentTurns", { agentId }).sort((a, b) => a.ordinal - b.ordinal);
  expect(turns).toHaveLength(2);
  expect(turns[1]!.answerRequestIds).toEqual([reqId]);
  expect(turns[1]!.input).toContain("要，顺便整理 CHANGELOG。");
  expect(turns[1]!.status).toBe("running");
  expect(sc.get("agents", agentId).status).toBe("running");
  expect(sc.get("agents", agentId).pendingAnswerRequestIds).toEqual([]);

  const r = sc.get("requests", reqId);
  expect(r.answeredBy).toBe("user");
  expect(r.responseCapability).toBe("message");
  // 用新消息回答的，不走 live 回调。
  expect(sess.responses).toHaveLength(0);
  expect(resumed.responses).toHaveLength(0);
  // 你的回答同时告诉 Dot（D-146）。
  expect(sc.deliveries({ kind: "user_agent_action", agentId }).some((x) => x.text.includes("要，顺便整理 CHANGELOG。"))).toBe(true);
});

test("场景 6：用新消息回答的提问，Agent 正在跑另一轮时，答案按插话送出（4.9）", async () => {
  s = await Scenario.create();
  const sc = s;
  const { agentId, sess } = await spawnAgent(sc);

  const QUESTION = "图片放 docs/img 还是 assets？";
  const { id: reqId } = sess.request({ kind: "agent_question", title: "图片", body: QUESTION, isBlocking: false });
  await sc.settle();
  await sess.submitReport({ summary: "文字部分整理好了" });
  sess.endTurn("completed");
  await sc.until("这一轮收尾完", () => sc.get("agents", agentId).status === "completed");
  expect(sc.get("requests", reqId).responseCapability).toBe("message");

  // 你让 Agent 接着干：开第二轮。
  await sc.run("user", { type: "agent.message.send", payload: { agentId, text: "接着整理图片说明。", mode: "queue", from: "user" } });
  await sc.until("第二轮在跑", () => sc.get("agents", agentId).status === "running" && sess.turns.length === 2);

  // 第二轮进行中你回答了那条提问：插话送进去，不另开一轮。
  await sc.run("user", { type: "request.respond", payload: { requestId: reqId, by: "user", optionId: null, text: "放 docs/img。" } });
  await sc.advance(400); // 插话合并窗口
  await sc.until("答案插话送到", () => sc.get("requests", reqId).status === "resolved");
  expect(sess.steers).toHaveLength(1);
  expect(sess.steers[0]!.turnId).toBe(sess.turns[1]!.turnId);
  expect(sess.steers[0]!.text).toContain(QUESTION);
  expect(sess.steers[0]!.text).toContain("放 docs/img。");
  expect(sess.turns).toHaveLength(2);
  expect(sc.get("agents", agentId).pendingAnswerRequestIds).toEqual([]);
});

test("场景 6：一轮结束时，有完整问题文本的提问转为用新消息回答，没有完整问题文本的才过期（D-155）", async () => {
  s = await Scenario.create();
  const sc = s;
  const { agentId, sess } = await spawnAgent(sc);
  const full = sess.request({ kind: "agent_question", title: "目录", body: "文档放 docs 还是 doc？", isBlocking: false });
  const partial = sess.request({ kind: "agent_question", title: "（问题被截断）", body: "", hasFullText: false, isBlocking: false });
  await sc.settle();
  await sess.submitReport({ summary: "先整理到这里" });
  sess.endTurn("completed");
  await sc.until("这一轮收尾完", () => sc.get("agents", agentId).status === "completed");

  const a = sc.get("requests", full.id);
  expect([a.status, a.responseCapability]).toEqual(["pending", "message"]);
  const b = sc.get("requests", partial.id);
  expect([b.status, b.responseCapability]).toEqual(["expired", "not_resumable"]);
  // 过期的回答不了；用新消息回答的，Dot 也能回答（D-45）。
  expect((await sc.try("user", { type: "request.respond", payload: { requestId: partial.id, by: "user", optionId: null, text: "doc" } })).status).toBe("rejected");
  sc.model.script(fauxAssistantMessage(fauxToolCall("agent_answer", { requestId: full.id, answer: "放 docs。" })), fauxAssistantMessage("回答了。"));
  await sc.tell("那条提问你替我回答：放 docs");
  await sc.until("答案作为新一轮送到", () => sc.get("requests", full.id).status === "resolved");
  const last = sc.codex.session(agentId)!.turns.at(-1)!;
  expect(last.text).toContain("文档放 docs 还是 doc？");
  expect(last.text).toContain("放 docs。");
  expect(sc.get("requests", full.id).answeredBy).toBe("dot");
});
