// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 88（m3-spec 10.2；7.12）：手动新开会话。
// "新开会话"的含义变成"不要摘要、从头开始"：不存记忆、不带摘要和你的原话，也没有 DotCompaction；新系统提示词里照样有
// 用户档案、记忆索引、完整状态板（都按现在的内容，含会话中途才改的、才存的），信封标记换新；usage_warning 不再产生
// （读数到了原来的提醒线，走的是自动压缩，不发提醒、不写 usageWarned）。
import { TOOLSET_VERSION } from "@opendots/contracts";
import { afterEach, expect, test } from "vitest";
import { compactionsOf, replyAt, rowItems, sessionRows } from "../src/compaction-f2b.ts";
import { Scenario, fauxAssistantMessage, fauxSummary, lastBatchItems, messageText, promptSection, promptSectionItems, systemPromptText, webClient, type TurnScript } from "../src/index.ts";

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

test("场景 88：手动新开会话：不存记忆、不带摘要和原话，新系统提示词有现在的档案、记忆索引、状态板，信封标记换新；usage_warning 不再产生", async () => {
  s = await Scenario.create({ http: true, script: SCRIPT });
  const sc = s;
  const dot = sc.dotId;
  const web = await webClient(sc);
  const faux = sc.model.for(dot);

  faux.script(replyAt("在的，OLD-CONVO-88", 3000));
  await sc.tell("在吗？我叫老王 OLD-USER-88");
  await sc.settle();
  const oldId = sc.get("dots", dot).currentSessionId!;
  const old = sc.get("dotSessions", oldId);

  // 会话中途：你改档案、Dot 存一条记忆、你把一个 Agent 交给它（这三样都不进当前会话的系统提示词）
  await sc.run("user", { type: "user_profile.update", payload: { body: "我叫老王，提交信息用中文。PROFILE-88", by: "user", reason: "", baseRev: sc.find("userProfile", {})[0]?.rev ?? 0 } });
  await sc.settle();
  const created = await sc.dotTool<{ text: string }>("memory_create", {
    type: "procedure",
    title: "部署流程 MEMORY-88",
    description: "怎么部署到测试环境",
    body: "先跑 pnpm build，再执行 ./deploy.sh staging。",
    origin: "user",
    reason: "用户讲了部署办法",
  });
  expect(created.text).toMatch(/^已存为 mem_/);
  const root = sc.find("workspaces", { kind: "project_root" })[0]!.id;
  const agent = (await sc.run("user", {
    type: "agent.create",
    payload: { workspaceId: root, title: "修登录 AGENT-88", brief: "看看登录为什么失败，完成后用 submit_report 汇报。", preset: "workspace_write" },
  })) as { agentId: string };
  await sc.settle();
  await sc.run("user", { type: "agent.handover", payload: { agentId: agent.agentId, dotId: dot } });
  await sc.settle();
  expect(sc.get("dots", dot).currentSessionId).toBe(oldId);
  for (const t of ["PROFILE-88", "MEMORY-88", "AGENT-88"]) expect(old.systemPrompt).not.toContain(t);

  const before = faux.payloads.length;
  const r = await web.post(`/dots/${dot}/sessions`, {});
  expect(r.status).toBeLessThan(300);
  await sc.settle();

  // 不存记忆、不带摘要：没有发任何请求，没有压缩记录
  expect(faux.payloads.slice(before)).toHaveLength(0);
  expect(compactionsOf(sc, dot)).toHaveLength(0);
  expect(sc.find("dotTurns", { sessionId: oldId }).map((t) => t.purpose)).not.toContain("memory_flush");
  const freshId = sc.get("dots", dot).currentSessionId!;
  expect(freshId).not.toBe(oldId);
  expect(sc.get("dotSessions", oldId).status).toBe("ended");
  const fresh = sc.get("dotSessions", freshId);
  expect(fresh).toMatchObject({ compactionId: null, toolsetVersion: TOOLSET_VERSION, status: "active" });
  // 信封标记换新
  expect(fresh.nonce).not.toBe(old.nonce);
  expect(fresh.systemPrompt).toContain(`<<od:${fresh.nonce}:item`);
  expect(fresh.systemPrompt).not.toContain(`<<od:${old.nonce}:`);
  // 新会话里没有现在这段对话：没有摘要、没有你的原话、没有复制的原文
  const rows = sessionRows(sc, freshId);
  const all = JSON.stringify(rows.map((x) => x.message));
  expect(all).not.toContain("OLD-CONVO-88");
  expect(all).not.toContain("OLD-USER-88");
  expect(rows.flatMap((x) => rowItems(x)).filter((i) => i.kind === "compaction_summary" || i.kind === "earlier_user_message")).toHaveLength(0);
  expect(fresh.systemPrompt).not.toContain("OLD-USER-88");

  // 系统提示词最后三节：用户档案、你的记忆索引、状态板，都是现在的内容
  const profile = promptSectionItems(fresh.systemPrompt, "用户档案");
  expect(profile.map((i) => i.kind)).toEqual(["user_profile"]);
  expect(profile[0]!.text).toContain("PROFILE-88");
  const index = promptSectionItems(fresh.systemPrompt, "你的记忆索引");
  expect(index.map((i) => i.kind)).toEqual(["memory_index"]);
  expect(index[0]!.text).toContain("MEMORY-88");
  const iProfile = fresh.systemPrompt.indexOf("# 用户档案");
  const iIndex = fresh.systemPrompt.indexOf("# 你的记忆索引");
  const iBoard = fresh.systemPrompt.indexOf("# 状态板（平台在 ");
  expect(iProfile).toBeGreaterThan(0);
  expect(iIndex).toBeGreaterThan(iProfile);
  expect(iBoard).toBeGreaterThan(iIndex);
  expect(fresh.systemPrompt.slice(iBoard)).toContain("AGENT-88");
  expect(promptSection(fresh.systemPrompt, "你的记忆索引")).not.toBeNull();

  // 新会话上的第一次请求：用新的系统提示词和新的信封标记，只有这一批
  faux.script(fauxAssistantMessage("新会话里答了"));
  await sc.tell("从头来");
  await sc.settle();
  const req = faux.payloadsOf("batch").at(-1)!;
  expect(req.options.sessionId).toBe(freshId);
  expect(systemPromptText(req.context)).toBe(fresh.systemPrompt);
  expect(messageText(req.context.messages.at(-1))).toMatch(new RegExp(`^<<od:${fresh.nonce}:batch `));
  expect(lastBatchItems(req.context).some((i) => i.text === "从头来")).toBe(true);
  expect(JSON.stringify(req.context.messages)).not.toContain("OLD-CONVO-88");

  // usage_warning 不再产生：读数超过原来的提醒线（窗口 128000 × 0.8 = 102400）走的是自动压缩，不发提醒
  faux.onSummary(fauxSummary());
  faux.script(replyAt("很长的一轮", 110_000));
  await sc.tell("读一大段");
  await sc.settle();
  expect(compactionsOf(sc, dot).map((c) => [c.trigger, c.status])).toEqual([["threshold", "completed"]]);
  expect(sc.find("notifications", { kind: "usage_warning" })).toHaveLength(0);
  expect(sc.get("dots", dot).usageWarned).toBe(false);
});
