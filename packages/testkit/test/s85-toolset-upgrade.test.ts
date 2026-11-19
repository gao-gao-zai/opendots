// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 85（m3-spec 10.2；5.1、7.4）：M2 的会话（toolsetVersion=2）升级工具集。
// - 第 2 版的会话没有记忆工具：第一次压缩跳过存记忆（memoryFlush skipped，不发存记忆的请求），新会话是第 3 版
//   （工具集里有记忆工具、系统提示词里有记忆索引）；之后的压缩照常存记忆。
// - C9 回归：DOT_WORK_MIN_TOOLSET = 2，第 2 版的会话照常能收总 Dot 的单、Dot 之间的消息、你的交接；
//   第 1 版的会话这三样都拒绝（对照，说明闸门确实在 2）。
import { TOOLSET_VERSION } from "@opendots/contracts";
import { afterEach, expect, test } from "vitest";
import { compactionsOf, replyAt, requestTools, setTrigger } from "../src/compaction-f2b.ts";
import { Scenario, fauxSummary, lastBatchItems, promptSection, systemPromptText, type TurnScript } from "../src/index.ts";
import { dotSubmit } from "../src/scenario-memory.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

/** 你建的 Agent：查完交汇报，这一轮结束（之后能交接）。 */
const SCRIPT: TurnScript = async (sess) => {
  sess.message("查完了。");
  await sess.submitReport({ status: "done", summary: "查到了登录的问题" });
  sess.endTurn("completed");
};

/** 去掉系统提示词里的一节（`# 标题` 到下一个 `# ` 一级标题为止）。没有这一节时测试失败。 */
function stripSection(prompt: string, title: string): string {
  const at = prompt.indexOf(`\n# ${title}\n`);
  expect(at).toBeGreaterThanOrEqual(0);
  const next = prompt.indexOf("\n# ", at + 1);
  return prompt.slice(0, at) + (next < 0 ? "\n" : prompt.slice(next));
}

/**
 * 把 Dot 换成旧版会话（照它现在的会话内容，工具集版本改成 version）。旧版会话是 M3 之前留下的：
 * 那时还没有记忆工具，工具集里去掉 memory_*；系统提示词里也还没有"用户档案""你的记忆索引"两节。
 * 这样压缩换出来的新会话要是沿用了旧的系统提示词，就能看出来。
 */
async function makeOldSession(sc: Scenario, dotId: string, version: 1 | 2): Promise<string> {
  const cur = sc.get("dotSessions", sc.get("dots", dotId).currentSessionId!);
  const tools = cur.tools.filter((t) => !t.name.startsWith("memory_"));
  expect(tools.length).toBeLessThan(cur.tools.length);
  const systemPrompt = stripSection(stripSection(cur.systemPrompt, "用户档案"), "你的记忆索引");
  await sc.run("runtime", {
    type: "dot.session.rotated",
    payload: { dotId, oldSessionId: cur.id, newSession: { nonce: cur.nonce, systemPrompt, tools, board: cur.board, toolsetVersion: version } },
  });
  await sc.settle();
  const next = sc.get("dotSessions", sc.get("dots", dotId).currentSessionId!);
  expect(next.toolsetVersion).toBe(version);
  expect(promptSection(next.systemPrompt, "用户档案")).toBeNull();
  expect(promptSection(next.systemPrompt, "你的记忆索引")).toBeNull();
  return next.id;
}

test("场景 85：toolsetVersion=2 的会话第一次压缩跳过存记忆，新会话是第 3 版（有记忆工具和记忆索引）；之后的压缩照常存记忆", async () => {
  s = await Scenario.create();
  const sc = s;
  const dot = sc.dotId;
  const v2 = await makeOldSession(sc, dot, 2);
  await setTrigger(sc, 40_000);
  const faux = sc.model.for(dot);

  // 第 2 版会话上的请求不带记忆工具
  faux.script(replyAt("在的", 3000));
  await sc.tell("在吗");
  await sc.settle();
  expect(requestTools(faux.payloadsOf("batch").at(-1)!.context).some((t) => t.name.startsWith("memory_"))).toBe(false);
  expect(promptSection(systemPromptText(faux.payloadsOf("batch").at(-1)!.context), "你的记忆索引")).toBeNull();
  // 第 2 版会话期间多了一条记忆（不经过模型直接提交）：新会话的记忆索引里要有它
  const made = await dotSubmit(sc, dot, {
    type: "memory.create",
    payload: { dotId: dot, type: "fact", title: "升级前记下的部署窗口", description: "周四晚上发版", body: "周四 20:00 之后发版", origin: "self", originRef: null, reason: "记下来", by: "dot" },
  });
  expect(made.status).toBe("accepted");
  await sc.settle();

  // 到触发点：压缩，跳过存记忆
  faux.onSummary(fauxSummary({ extra: "- 升级记号：V2-TO-V3" }));
  faux.script(replyAt("记下了", 40_000));
  await sc.tell("第二条");
  await sc.settle();
  const [c1] = compactionsOf(sc, dot);
  expect(c1).toMatchObject({ sessionId: v2, trigger: "threshold", status: "completed", memoryFlush: "skipped", flushFromOrdinal: null });
  expect(faux.payloadsOf("memory_flush")).toHaveLength(0);
  expect(sc.find("dotTurns", { sessionId: v2, purpose: "memory_flush" })).toHaveLength(0);
  // 摘要请求沿用第 2 版会话的前缀：同样不带记忆工具
  const [summaryReq] = faux.payloadsOf("summary_in_prefix");
  expect(requestTools(summaryReq!.context).some((t) => t.name.startsWith("memory_"))).toBe(false);

  // 新会话是当前版本（里程碑 5 起是第 5 版）：工具集里有记忆工具，系统提示词里有记忆索引
  const v3 = sc.get("dotSessions", c1!.newSessionId!);
  expect(v3.toolsetVersion).toBe(TOOLSET_VERSION);
  expect(v3.tools.map((t) => t.name)).toEqual(expect.arrayContaining(["memory_search", "memory_view", "memory_create", "memory_update", "memory_delete"]));
  expect(v3.systemPrompt).not.toBe(sc.get("dotSessions", v2).systemPrompt);
  expect(promptSection(v3.systemPrompt, "用户档案")).not.toBeNull();
  expect(promptSection(v3.systemPrompt, "你的记忆索引")).toContain("升级前记下的部署窗口");

  // 新会话上的请求带记忆工具；再到触发点：这次照常存记忆
  faux.script(replyAt("新会话里答了", 3000));
  await sc.tell("第三条");
  await sc.settle();
  const req = faux.payloadsOf("batch").at(-1)!;
  expect(req.options.sessionId).toBe(v3.id);
  expect(requestTools(req.context).map((t) => t.name)).toContain("memory_create");
  expect(systemPromptText(req.context)).toBe(v3.systemPrompt);

  faux.script(replyAt("又记下了", 40_000));
  await sc.tell("第四条");
  await sc.settle();
  const all = compactionsOf(sc, dot);
  expect(all).toHaveLength(2);
  expect(all[1]).toMatchObject({ sessionId: v3.id, status: "completed", memoryFlush: "done" });
  const flushes = faux.payloadsOf("memory_flush");
  expect(flushes).toHaveLength(1);
  expect(lastBatchItems(flushes[0]!.context).map((x) => x.kind)).toEqual(["compaction_flush"]);
  expect(sc.get("dotSessions", all[1]!.newSessionId!).toolsetVersion).toBe(TOOLSET_VERSION);
});

test("场景 85（C9 回归）：第 2 版的会话照常能收总 Dot 的单、Dot 之间的消息、你的交接；第 1 版的会话都拒绝", async () => {
  s = await Scenario.create({
    chief: true,
    script: SCRIPT,
    dots: [
      { key: "v2", name: "二版点", charter: "M2 留下的会话" },
      { key: "v1", name: "一版点", charter: "M1 留下的会话" },
      { key: "peer", name: "小线", charter: "另一个专业 Dot" },
    ],
  });
  const sc = s;
  const v2 = sc.dots.v2!;
  const v1 = sc.dots.v1!;
  const peer = sc.dots.peer!;
  const v2Session = await makeOldSession(sc, v2, 2);
  await makeOldSession(sc, v1, 1);

  // 总 Dot 的名册里第 2 版是"新版"会话，第 1 版标着旧版
  const caps = await sc.chiefTool<{ text: string }>("capabilities", {});
  const lineOf = (name: string) => caps.text.split("\n").filter((l) => l.includes(name));
  expect(lineOf("二版点").join("\n")).not.toContain("会话是旧版");
  expect(caps.text).toContain("会话是旧版");

  // ---- 总 Dot 的单 ----
  const wo = await sc.issueWorkOrder({ title: "查一下登录", toDotId: v2 });
  expect((wo as { workOrderId?: string }).workOrderId).toMatch(/^wo_/);
  await sc.settle();
  const woDelivery = sc.deliveries({ dotId: v2 }).filter((d) => Object.values(d.attrs).includes((wo as { workOrderId: string }).workOrderId));
  expect(woDelivery.length).toBeGreaterThan(0);
  expect(woDelivery.every((d) => d.status === "delivered" && d.sessionId === v2Session)).toBe(true);
  // 第 2 版会话上的那次请求收到了任务单
  const v2Faux = sc.model.for(v2);
  expect(v2Faux.payloadsOf("batch").some((p) => lastBatchItems(p.context).some((x) => x.kind === "work_order" || x.text.includes("查一下登录")))).toBe(true);
  const woV1 = await sc.issueWorkOrder({ title: "给一版点的单", toDotId: v1 });
  expect((woV1 as { workOrderId?: string }).workOrderId).toBeUndefined();
  expect((woV1 as { text: string }).text).toContain("还在旧会话");

  // ---- Dot 之间的消息 ----
  const mail = await sc.dotTool<{ mailId?: string }>("dot_send", { toDotId: v2, kind: "notice", title: "通知一下", body: "登录接口换了地址" }, { dotId: peer });
  expect(mail.mailId).toMatch(/^dml_/);
  await sc.settle();
  const mailDeliveries = sc.deliveries({ dotId: v2, source: "dot" }).filter((d) => d.text.includes("登录接口换了地址"));
  expect(mailDeliveries.length).toBeGreaterThan(0);
  expect(mailDeliveries.every((d) => d.status === "delivered" && d.sessionId === v2Session)).toBe(true);
  expect(v2Faux.payloadsOf("batch").some((p) => lastBatchItems(p.context).some((x) => x.text.includes("登录接口换了地址")))).toBe(true);
  const mailV1 = await sc.dotTool<{ text: string }>("dot_send", { toDotId: v1, kind: "notice", title: "通知一下", body: "也告诉你" }, { dotId: peer });
  expect(mailV1.text).toContain("还在旧会话");

  // ---- 你的交接 ----
  const root = sc.find("workspaces", { kind: "project_root" })[0]!.id;
  const created = (await sc.run("user", {
    type: "agent.create",
    payload: { workspaceId: root, title: "修登录", brief: "看看登录为什么失败，完成后用 submit_report 汇报。", preset: "workspace_write" },
  })) as { agentId: string };
  await sc.settle();
  const toV1 = await sc.try("user", { type: "agent.handover", payload: { agentId: created.agentId, dotId: v1 } });
  expect(toV1).toMatchObject({ status: "rejected", code: "invalid_state" });
  expect((toV1 as { message: string }).message).toContain("还在旧会话里");
  const toV2 = await sc.try("user", { type: "agent.handover", payload: { agentId: created.agentId, dotId: v2, note: "交给你跟进" } });
  expect(toV2.status).toBe("accepted");
  await sc.settle();
  expect(sc.get("agents", created.agentId).dotId).toBe(v2);
  const handed = sc.find("deliveries", { agentId: created.agentId, kind: "agent_handover" });
  expect(handed).toHaveLength(1);
  expect(handed[0]).toMatchObject({ dotId: v2, status: "delivered", sessionId: v2Session });
  // 还是第 2 版的会话（没有因为收单、收消息、交接被换掉）
  expect(sc.get("dots", v2).currentSessionId).toBe(v2Session);
  expect(sc.get("dots", v2).status).toBe("idle");
});
