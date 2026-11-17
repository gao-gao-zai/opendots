// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 105（m4-spec 12.5）：Claude 插话没赶上当前工具，CLI 另开一轮：核心只看到一轮，两轮都跑完才收尾；
// 中断时还在排队的插话被丢掉并出 notice。
//
// 轮次边界在 runner 里算（5.8、claude-runner/src/turns.ts）：推进去的消息都处理完、CLI 空闲了才发 turn.terminal；
// 第一段 CLI 轮次的 result 只映射成 usage.updated。假 runner 照这个顺序发事件，测的是核心和后台怎么接：
// 第一段结束后核心不收尾（检查点提交、汇报处理、追问都不做，第 15 节第 9 条），第二段结束、turn.terminal 到了才收尾一次。
// 中断时 interrupt() 回执里还排着的插话：runner 再中断，在 turn.terminal 之前发一条 notice（5.8）。
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { git, type FakeClaudeSession, type Scenario } from "../src/index.ts";
import { DROPPED_STEERS_NOTICE, beforeInterruptEnds, claudeItemId, claudeScenario, droppedSteersNotice, enableClaude, settleAll, spawnClaude, untilAll } from "./m4-claude-helpers.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const TEST_TOOL = "toolu_npm_test";
const BUILD_TOOL = "toolu_build";

/** 动作表里某种动作有几条（排过的都算）。 */
function effectCount(sc: Scenario, type: string): number {
  return (sc.app.db.raw.prepare("SELECT COUNT(*) AS n FROM effects WHERE effect_type = ?").get(type) as { n: number }).n;
}

/** 第一轮开始跑一条命令，停在命令进行中，由测试推进。 */
function startsCommand(command: string, nativeId: string) {
  return (sess: FakeClaudeSession, turn: { index: number }) => {
    if (turn.index !== 0) return;
    sess.message("先跑一下");
    sess.command(command, "in_progress", null, nativeId);
  };
}

test("场景 105：插话没赶上当前工具，CLI 另开一段轮次：核心只看到一轮，第一段结束时不收尾，两段都跑完才收尾一次", async () => {
  const made = await claudeScenario({ script: startsCommand("npm test", TEST_TOOL) });
  s = made.sc;
  const { sc, fake } = made;
  await enableClaude(sc, fake);
  // 在平台开的 worktree 里干活：一轮收尾时做检查点提交（D-154 第 2 点）。
  const ws = await sc.dotTool<{ workspaceId: string }>("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName: "notes" });
  await settleAll(sc, fake);
  const { agentId, sess } = await spawnClaude(sc, fake, { title: "写说明", workspaceId: ws.workspaceId });
  const workspace = sc.get("workspaces", ws.workspaceId);
  expect(workspace.kind).toBe("worktree");
  expect(sess.params.cwd).toBe(workspace.path);
  const turnId = sc.get("agents", agentId).currentTurnId!;
  const baseHead = git(workspace.path, "rev-parse", "HEAD");

  // 第一段 CLI 轮次：命令跑完、写了文件，模型已经在写最后的回复，不再调工具。
  writeFileSync(join(workspace.path, "NOTES.md"), "# 说明\n测试都过了。\n");
  sess.command("npm test", "completed", "全部通过\n", TEST_TOOL);
  sess.message("测试都过了，我来写个总结");
  // 这时 Dot 插话：runner 有进行中的轮次，推进去（priority next），回 steered。
  const sent = await sc.dotTool<{ note?: string }>("agent_send", { agentId, text: "把结论也写进 NOTES.md", mode: "steer" });
  expect(sent.note).toBe("会在当前工具结束后送达");
  await sc.advance(400);
  await settleAll(sc, fake);
  expect(sess.steers).toHaveLength(1);
  expect(sess.steers[0]!.turnId).toBe(turnId);

  // 插话没赶上：第一段照常结束。模型以为做完了，交了一次汇报；result 只映射成用量（花费是会话累计的估算）。
  await sess.submitReport({ status: "done", summary: "测试都过了" });
  sess.usage({ costUsd: 0.02 });
  await settleAll(sc, fake);

  // runner 还有没处理完的插话，不发 turn.terminal：核心看来这一轮还在跑，不收尾。
  let a = sc.get("agents", agentId);
  expect(a.status).toBe("running");
  expect(a.finishing).toBeNull();
  expect(a.currentTurnId).toBe(turnId);
  expect(a.costUsd).toBe(0.02);
  const mid = sc.get("agentTurns", turnId);
  expect(mid.status).toBe("running");
  expect(mid.checkpointCommit).toBeNull();
  // 汇报只记下，不交给 Dot；没有检查点提交、没有追问、没有新一轮。
  expect(mid.report?.summary).toBe("测试都过了");
  expect(sc.deliveries({ kind: "agent_report", agentId })).toHaveLength(0);
  expect(sc.deliveries({ kind: "agent_no_report", agentId })).toHaveLength(0);
  expect(effectCount(sc, "checkpoint.commit")).toBe(0);
  expect(effectCount(sc, "agent.followup_report")).toBe(0);
  expect(git(workspace.path, "rev-parse", "HEAD")).toBe(baseHead);
  expect(sc.find("agentTurns", { agentId })).toHaveLength(1);
  expect(sess.turns).toHaveLength(1);

  // 第二段 CLI 轮次：CLI 拿插话另开一段，模型照做，再交一次汇报；推进去的都处理完了，runner 才发 turn.terminal。
  sess.message("收到插话，把结论写进去");
  appendFileSync(join(workspace.path, "NOTES.md"), "结论：可以发布。\n");
  sess.command("cat NOTES.md", "completed", "# 说明\n", "toolu_cat");
  await sess.submitReport({ status: "done", summary: "测试都过了，结论写进了 NOTES.md", changes: "NOTES.md" });
  sess.usage({ costUsd: 0.05 });
  sess.endTurn("completed");
  await untilAll(sc, fake, "这一轮收尾完", () => sc.get("agents", agentId).status === "completed");

  // 核心只看到一轮，两段的条目都记在这一轮上；收尾只做了一次。
  const turns = sc.find("agentTurns", { agentId });
  expect(turns).toHaveLength(1);
  const done = turns[0]!;
  expect(done).toMatchObject({ id: turnId, status: "completed", endKind: "normal" });
  expect(new Set(sc.find("items", { agentId }).map((i) => i.turnId))).toEqual(new Set([turnId]));
  // 检查点提交在两段都跑完之后：两段写的内容都在同一个提交里。
  expect(done.checkpointCommit).toMatch(/^[0-9a-f]{40}$/);
  expect(git(workspace.path, "rev-parse", "HEAD")).toBe(done.checkpointCommit);
  expect(git(workspace.path, "rev-list", "--count", `${baseHead}..HEAD`)).toBe("1");
  const committed = git(workspace.path, "show", `${done.checkpointCommit!}:NOTES.md`);
  expect(committed).toContain("测试都过了。");
  expect(committed).toContain("结论：可以发布。");
  expect(readFileSync(join(workspace.path, "NOTES.md"), "utf8")).toBe(`${committed}\n`);
  // 汇报以最后一次为准，只交给 Dot 一次。
  expect(done.report?.summary).toBe("测试都过了，结论写进了 NOTES.md");
  const reports = sc.deliveries({ kind: "agent_report", agentId });
  expect(reports).toHaveLength(1);
  expect(reports[0]!.text).toContain("结论写进了 NOTES.md");
  expect(sc.deliveries({ kind: "agent_no_report", agentId })).toHaveLength(0);
  expect(sc.get("agents", agentId).costUsd).toBe(0.05);
  expect(effectCount(sc, "checkpoint.commit")).toBe(1);
  expect(sess.turns).toHaveLength(1);
  expect(sess.interrupts).toEqual([]);
  expect(fake.errors).toEqual([]);
});

test("场景 105：中断时还在排队的插话随中断一起停下：runner 发 notice 列出原文，核心记进这一轮，不自动重发", async () => {
  const made = await claudeScenario({ script: startsCommand("npm run build", BUILD_TOOL) });
  s = made.sc;
  const { sc, fake } = made;
  await enableClaude(sc, fake);
  const { agentId, sess } = await spawnClaude(sc, fake, { title: "构建" });
  const turnId = sc.get("agents", agentId).currentTurnId!;

  // 构建还在跑，Dot 插了两句话：都推进了 runner（priority next，等当前工具结束），CLI 还没处理。
  await sc.dotTool("agent_send", { agentId, text: "顺便看看 lint", mode: "steer" });
  await sc.advance(400);
  await settleAll(sc, fake);
  await sc.dotTool("agent_send", { agentId, text: "再看看类型检查", mode: "steer" });
  await sc.advance(400);
  await settleAll(sc, fake);
  expect(sess.steers.map((x) => x.turnId)).toEqual([turnId, turnId]);
  const queued = sess.steers.map((x) => x.text);
  expect(queued[0]).toContain("顺便看看 lint");
  expect(queued[1]).toContain("再看看类型检查");

  // runner 收到中断：CLI 停下正在跑的命令；interrupt() 回执里还排着这两条插话，CLI 拿它们开的那段被再中断，
  // runner 在 turn.terminal 之前发 notice（照真的 runner 补上，见 m4-claude-helpers.ts）。
  let noticeId = "";
  beforeInterruptEnds(sess, (t) => {
    sess.command("npm run build", "failed", "构建被中断\n", BUILD_TOOL);
    noticeId = droppedSteersNotice(sess, t, queued);
  });
  await sc.run("user", { type: "agent.interrupt", payload: { agentId } });
  await untilAll(sc, fake, "这一轮因中断结束", () => sc.get("agentTurns", turnId).status === "interrupted" && sc.get("agents", agentId).status !== "finishing");

  expect(sess.interrupts).toEqual([turnId]);
  // notice 记进被中断的这一轮，列出没被处理的插话原文。
  const notice = sc.get("items", claudeItemId(agentId, noticeId));
  expect(notice).toMatchObject({ type: "notice", status: "completed", turnId });
  expect(notice.text).toContain(DROPPED_STEERS_NOTICE);
  expect(notice.text).toContain("顺便看看 lint");
  expect(notice.text).toContain("再看看类型检查");
  expect(sc.get("items", claudeItemId(agentId, BUILD_TOOL)).status).toBe("failed");
  // 这一轮按中断收尾：没有追问汇报，丢掉的插话不自动重发（它们已经写进会话记录，模型下次运行时看得到）。
  const turn = sc.get("agentTurns", turnId);
  expect(turn.endKind).toBe("interrupt");
  expect(sc.find("agentTurns", { agentId })).toHaveLength(1);
  expect(sess.turns).toHaveLength(1);
  const after = sc.get("agents", agentId);
  expect(after.status).toBe("idle");
  expect(after.outbox).toEqual([]);
  expect(after.interruptRequested).toBe(false);
  // 中断之后 Agent 还能接着用：再发消息开新一轮，会话还是原来那个。
  await sc.run("user", { type: "agent.message.send", payload: { agentId, text: "接着做 lint", mode: "queue", from: "user" } });
  await untilAll(sc, fake, "新一轮开始", () => sess.turns.length === 2);
  expect(sess.turns[1]!.text).toContain("接着做 lint");
  expect(fake.sessions).toHaveLength(1);
  expect(fake.errors).toEqual([]);
});
