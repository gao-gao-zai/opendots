// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 5（9.4）：Agent 请求审批，你在收件箱批准；审批等了 15 分钟，收到通知（5.6：之后每 30 分钟再提醒一次）。
// 只有你能批审批，Dot 不能代批（D-45）。
import { afterEach, expect, test } from "vitest";
import { Scenario, allText, fauxAssistantMessage, fauxToolCall, lastToolResult, type FakeAgentSession } from "../src/index.ts";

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
      fauxToolCall("agent_spawn", { title: "装依赖", brief: "装好依赖，跑一遍测试，用 submit_report 汇报。", workspaceId: root.id, preset: "workspace_write" }),
    ),
    fauxAssistantMessage("已经派 Agent 去装依赖了。"),
  );
  await sc.tell("帮我把依赖装好");
  await sc.until("Agent 在跑", () => sc.find("agents")[0]?.status === "running");
  const agentId = sc.one("agents").id;
  return { agentId, sess: sc.codex.session(agentId)! };
}

/** 按看门狗的检查间隔（30 秒）一步一步往前推，免得一次跳过去时看门狗只检查了一次。 */
async function wait(sc: Scenario, ms: number): Promise<void> {
  const step = 30_000;
  for (let left = ms; left > 0; left -= step) await sc.advance(Math.min(step, left));
}

function approvalNotifications(sc: Scenario) {
  return sc.find("notifications", { kind: "approval_waiting" });
}

test("场景 5：Agent 请求审批，Dot 不能代批，你在收件箱批准后决定送回 Agent", async () => {
  s = await Scenario.create();
  const sc = s;
  const { agentId, sess } = await spawnAgent(sc);

  const { id: reqId, answered } = sess.request({ kind: "agent_approval", title: "运行 npm install", body: "npm install --no-audit" });
  let decision: unknown = null;
  void answered.then((r) => {
    decision = r;
  });
  await sc.until("审批进了收件箱", () => sc.find("requests", { kind: "agent_approval" }).length === 1);

  const req = sc.get("requests", reqId);
  expect(req.status).toBe("pending");
  expect(req.responseCapability).toBe("live");
  expect(req.isBlocking).toBe(true);
  expect(req.agentId).toBe(agentId);
  expect(req.options.map((o) => o.id)).toEqual(["accept", "decline"]);
  // 阻塞式的审批在等：Agent 进入 waiting（2.3）。
  expect(sc.get("agents", agentId).status).toBe("waiting");

  // Dot 想用 agent_answer 代批：被拒绝（D-45），请求仍然在等你。
  sc.model.script(
    fauxAssistantMessage(fauxToolCall("agent_answer", { requestId: reqId, answer: "accept" })),
    (ctx) => fauxAssistantMessage(`代批的结果：${JSON.stringify(lastToolResult(ctx, "agent_answer"))}`),
  );
  await sc.tell("你直接帮 Agent 批了吧");
  await sc.settle();
  const toolText = sc.model.requests.map(allText).join("\n");
  expect(toolText).toMatch(/只有你本人能回复审批/);
  expect(sc.get("requests", reqId).status).toBe("pending");
  expect(sess.responses).toHaveLength(0);

  // 你在收件箱里批准。
  await sc.run("user", { type: "request.respond", payload: { requestId: reqId, by: "user", optionId: "accept", text: null } });
  await sc.until("审批送回 Agent", () => sc.get("requests", reqId).status === "resolved");

  expect(sess.responses).toEqual([{ requestId: reqId, response: { kind: "decision", optionId: "accept" } }]);
  expect(decision).toEqual({ kind: "decision", optionId: "accept" });
  const done = sc.get("requests", reqId);
  expect(done.answeredBy).toBe("user");
  expect(done.resolvedAt).not.toBeNull();
  // 审批处理完，Agent 回到 running。
  expect(sc.get("agents", agentId).status).toBe("running");
  // 你的操作作为"你操作了 Agent"送给 Dot（D-146）。
  const acted = sc.deliveries({ kind: "user_agent_action", agentId });
  expect(acted.some((x) => x.text.includes("运行 npm install") && x.text.includes("accept"))).toBe(true);

  // 已经批过的审批，再批一次：拒绝（D-44）。
  const again = await sc.try("user", { type: "request.respond", payload: { requestId: reqId, by: "user", optionId: "decline", text: null } });
  expect(again.status).toBe("rejected");

  // Agent 接着干完这一轮。
  await sess.submitReport({ summary: "依赖装好了", changes: "package-lock.json" });
  sess.endTurn("completed");
  await sc.until("Agent 交回汇报", () => sc.get("agents", agentId).status === "completed");

  // 处理过的审批不再提醒。
  await wait(sc, 20 * MIN);
  expect(approvalNotifications(sc)).toHaveLength(0);
});

test("场景 5：审批等了 15 分钟收到通知，同一次只提醒一回，处理后不再提醒", async () => {
  s = await Scenario.create();
  const sc = s;
  const { agentId, sess } = await spawnAgent(sc);
  const { id: reqId } = sess.request({ kind: "agent_approval", title: "运行 rm -rf dist", body: "rm -rf dist" });
  await sc.until("审批进了收件箱", () => sc.find("requests", { kind: "agent_approval" }).length === 1);

  // 14 分钟：还没到时候。
  await wait(sc, 14 * MIN);
  expect(approvalNotifications(sc)).toHaveLength(0);

  // 过了 15 分钟：给你一条"审批等待提醒"。
  await wait(sc, 2 * MIN);
  const first = approvalNotifications(sc);
  expect(first).toHaveLength(1);
  expect(first[0]!.status).toBe("unread");
  expect(first[0]!.agentId).toBe(agentId);
  expect(first[0]!.dotId).toBe(sc.dotId);
  expect(first[0]!.title).toContain("运行 rm -rf dist");
  // 审批还在等你，Agent 还在 waiting。
  expect(sc.get("requests", reqId).status).toBe("pending");
  expect(sc.get("agents", agentId).status).toBe("waiting");

  // 同一次提醒不重复：再过 10 分钟（共 26 分钟）还是一条。
  await wait(sc, 10 * MIN);
  expect(approvalNotifications(sc)).toHaveLength(1);

  // 你批准了：之后不再提醒。
  await sc.run("user", { type: "request.respond", payload: { requestId: reqId, by: "user", optionId: "accept", text: null } });
  await sc.until("审批送回 Agent", () => sc.get("requests", reqId).status === "resolved");
  expect(sess.responses.map((r) => r.requestId)).toEqual([reqId]);
  await wait(sc, 60 * MIN);
  expect(approvalNotifications(sc)).toHaveLength(1);
});

test("场景 5：审批一直没人处理，第一次提醒之后每 30 分钟再提醒一次（5.6）", async () => {
  s = await Scenario.create();
  const sc = s;
  const { agentId, sess } = await spawnAgent(sc);
  const { id: reqId } = sess.request({ kind: "agent_approval", title: "运行 docker build", body: "docker build ." });
  await sc.until("审批进了收件箱", () => sc.find("requests", { kind: "agent_approval" }).length === 1);

  await wait(sc, 16 * MIN);
  expect(approvalNotifications(sc)).toHaveLength(1);
  // 15 + 30 = 45 分钟：第二次提醒。
  await wait(sc, 30 * MIN);
  expect(approvalNotifications(sc)).toHaveLength(2);
  // 75 分钟：第三次。
  await wait(sc, 30 * MIN);
  expect(approvalNotifications(sc)).toHaveLength(3);
  expect(approvalNotifications(sc).every((n) => n.agentId === agentId)).toBe(true);
  expect(sc.get("requests", reqId).status).toBe("pending");
  expect(sess.responses).toHaveLength(0);
});

/** 网页收件箱（7.2、7.4）：用一次性配对码换会话 Cookie，再走真实的 HTTP 接口。 */
async function openInbox(sc: Scenario) {
  const base = `http://127.0.0.1:${sc.app.http!.port}`;
  const pairUrl = sc.app.pairing!.issue(); // http://127.0.0.1:<port>/pair?code=…
  const pair = await fetch(pairUrl, { redirect: "manual" });
  expect(pair.status).toBe(302);
  const cookie = pair.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const get = async <T>(path: string): Promise<T> => {
    const r = await fetch(`${base}/api/v1${path}`, { headers: { cookie } });
    expect(r.status).toBe(200);
    return (await r.json()) as T;
  };
  const post = async (path: string, body: unknown): Promise<Response> =>
    fetch(`${base}/api/v1${path}`, { method: "POST", headers: { cookie, origin: base, "content-type": "application/json" }, body: JSON.stringify(body) });
  return { get, post };
}

test("场景 5：在网页收件箱里看到审批并批准，15 分钟的等待提醒也出现在收件箱的通知里", async () => {
  s = await Scenario.create({ http: true });
  const sc = s;
  const { agentId, sess } = await spawnAgent(sc);
  const inbox = await openInbox(sc);
  const { id: reqId } = sess.request({ kind: "agent_approval", title: "运行 make install", body: "make install" });
  await sc.until("审批进了收件箱", () => sc.find("requests", { kind: "agent_approval" }).length === 1);

  const pending = await inbox.get<{ items: { id: string; kind: string; agentId: string | null }[] }>("/requests?status=pending");
  expect(pending.items.filter((r) => r.kind === "agent_approval").map((r) => [r.id, r.agentId])).toEqual([[reqId, agentId]]);

  await wait(sc, 16 * MIN);
  const notes = await inbox.get<{ items: { kind: string; agentId: string | null; status: string }[] }>("/notifications?status=unread");
  expect(notes.items.filter((n) => n.kind === "approval_waiting").map((n) => n.agentId)).toEqual([agentId]);

  const res = await inbox.post(`/requests/${encodeURIComponent(reqId)}/respond`, { commandId: "web:approve-1", optionId: "accept" });
  expect(res.status).toBe(200);
  await sc.until("审批送回 Agent", () => sc.get("requests", reqId).status === "resolved");
  expect(sess.responses).toEqual([{ requestId: reqId, response: { kind: "decision", optionId: "accept" } }]);
  expect(sc.get("requests", reqId).answeredBy).toBe("user");
  expect(sc.get("agents", agentId).status).toBe("running");
  const left = await inbox.get<{ items: { id: string }[] }>("/requests?status=pending");
  expect(left.items.map((r) => r.id)).not.toContain(reqId);
});
