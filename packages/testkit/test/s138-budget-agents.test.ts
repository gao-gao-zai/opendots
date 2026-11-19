// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 138 的 Agent 那一半（m5-spec 6.2～6.5、12.4；不变量 16、17）：从真的服务端走一遍。
// Dot 的日上限算它自己的对话、它的信息搜集、它派出的有计量的 Agent 三样的合计。Claude Agent 经平台的代理调本机的假上游
// （条目填了单价，钱好算），代理按轮次记花费（agent.spend.record）；三样加起来跨过上限的那一次记账：
// - 正在跑的有计量的 Agent 被打断，这一轮照常收尾，平台 worktree 里提交检查点；
// - Dot 空闲，服务端补上暂停（daily_cost）和 budget_reached 通知（写明打断了哪个 Agent）；
// - 之后批准的有计量的新派出排队，原因 cost_cap；给被打断的那个发消息（新一轮）也排队；
// - 订阅的 Agent（Codex，不计量）不受影响：正在跑的不打断，新派出的照常起；
// - "今天放行"后排着的接着跑。
// Dot 那一半（80% 提醒、暂停、放行、第二天恢复）在 s139-budget-daily-resume.test.ts。
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { dotCostParts, localDayRange } from "@opendots/core";
import { afterEach, expect, test, vi } from "vitest";
import { FauxDotModel, FauxInfoModel, fauxAssistantMessage, git, withUsage, type ClaudeTurnScript, type FakeClaudeRunner, type Scenario } from "../src/index.ts";
import { claudeScenario, untilAll, type SpawnResult } from "./m4-claude-helpers.ts";
import { CALL_USD, FakeUpstream, callModel, enableClaudeViaProxy, gate, poll, spawnHeld, type Gate } from "./m5-g-spend-helpers.ts";

vi.setConfig({ testTimeout: 60_000 });

let s: Scenario | null = null;
let up: FakeUpstream | null = null;
const gates: Gate[] = [];
afterEach(async () => {
  // 卡在闸门上的脚本先放开，免得关闭时一直等
  for (const g of gates.splice(0)) g.open();
  await s?.close();
  s = null;
  await up?.close();
  up = null;
});

function held(): Gate {
  const g = gate();
  gates.push(g);
  return g;
}

const parts = (sc: Scenario, dotId: string) => dotCostParts(sc.app.store, dotId, localDayRange(sc.clock!.peekMs()));
const total = (p: { self: number; info: number; agents: number }) => p.self + p.info + p.agents;
/** 假 runner 里这个 Agent 所有会话开过的轮数。 */
const turnsOf = (fake: FakeClaudeRunner, agentId: string) => fake.sessions.filter((x) => x.agentId === agentId).reduce((n, x) => n + x.turns.length, 0);

test("场景 138（Agent 那一半）：自己 + 信息搜集 + 有计量的 Agent 合计到上限 → 打断有计量的、检查点提交；新派的排队 cost_cap；订阅的不受影响；放行后接着跑", async () => {
  up = await FakeUpstream.start();
  const g1 = held();
  const g2 = held();
  // Claude 的脚本：「写代码」第一轮改一个文件、调一次模型，停在闸门 1；放开后再调一次模型，停在闸门 2（等着被打断）。
  // 别的轮次（排队的那个、被打断的那个的下一轮）交报告就结束。
  const claude: ClaudeTurnScript = async (sess, turn) => {
    if (turn.text.includes("写代码") && turn.index === 0) {
      writeFileSync(join(sess.params.cwd, "half.txt"), "写了一半\n");
      expect(await callModel(sess)).toBe(200);
      await g1.wait();
      expect(await callModel(sess)).toBe(200);
      await g2.wait();
      return;
    }
    await sess.submitReport({ summary: "做完了" });
    sess.endTurn("completed");
  };
  // Dot 只有脚本里写明用量的那几步花钱（每百万输入 token 2 美元）
  const dotModel = new FauxDotModel({ cost: { input: 2, output: 0 } });
  dotModel.usage = { input: 0, output: 0 };
  const infoModel = new FauxInfoModel({ cost: { input: 3, output: 15 } });
  const made = await claudeScenario({
    script: claude,
    // Codex Agent（订阅，不计量）：这一轮一直在跑
    scenario: { model: dotModel, info: { model: infoModel }, script: (sess) => void sess.command("sleep 300", "in_progress") },
  });
  s = made.sc;
  const sc = made.sc;
  const fake = made.fake;
  const dotId = sc.dotId;
  await enableClaudeViaProxy(sc, fake, up.url);

  // 1. Dot 自己的对话花 0.2 美元
  sc.model.for(dotId).script(withUsage(fauxAssistantMessage("好的。"), { input: 100_000, output: 0 }));
  await sc.tell("先聊一句");
  await sc.settle();
  // 2. 它的信息搜集
  await sc.info.enable({ sources: [] });
  infoModel.when("问题零").submit({ summary: "零号的结论" });
  const k0 = (await sc.info.start("问题零：查一下 alpha 包的版本", { dotId })).infoTaskId;
  await sc.settle();
  expect(sc.info.task(k0).status).toBe("completed");
  // 3. 订阅的 Codex Agent 在跑
  const rootWs = sc.find("workspaces", { kind: "project_root" })[0]!.id;
  const codex = await sc.dotTool<SpawnResult>("agent_spawn", { title: "看代码", brief: "看一下代码，完成后用 submit_report 汇报。", workspaceId: rootWs, preset: "read_only" });
  await sc.until("Codex Agent 在跑", () => sc.get("agents", codex.agentId).status === "running");
  // 4. 有计量的 Claude Agent 在平台的 worktree 里干活，第一次模型请求马上记账
  const ws = await sc.dotTool<{ workspaceId: string }>("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName: "code" });
  await sc.until("worktree 建好", () => sc.get("workspaces", ws.workspaceId).status === "ready");
  const a = await spawnHeld(sc, fake, { title: "写代码", workspaceId: ws.workspaceId, preset: "workspace_write" });
  await g1.reached;
  const turnA = a.turnId;
  await sc.waitFor("第一次记账", () => sc.get("agentTurns", turnA).spend?.seq === 1);
  // 5. 到上限之前 Dot 又派了两个，等你批：一个 Claude（有计量），一个联网的 Codex（订阅）
  const b = await sc.dotTool<SpawnResult>("agent_spawn", { title: "写文档", brief: "写文档，完成后用 submit_report 汇报。", workspaceId: rootWs, preset: "read_only", agent: "claude" });
  const c = await sc.dotTool<SpawnResult>("agent_spawn", { title: "查资料", brief: "查资料，完成后用 submit_report 汇报。", workspaceId: rootWs, preset: "read_only", network: true });
  expect(b.approvalRequestId).toBeTruthy();
  expect(c.approvalRequestId).toBeTruthy();

  // 上限：现在三样的合计再加半次 Agent 请求。下一次 Agent 请求让合计过线；单看哪一样都不到。
  const before = parts(sc, dotId);
  expect(before.self).toBeCloseTo(0.2, 10);
  expect(before.info).toBeGreaterThan(0);
  expect(before.agents).toBeCloseTo(CALL_USD, 10);
  const cap = Math.round((total(before) + CALL_USD / 2) * 10_000) / 10_000;
  expect(before.agents + CALL_USD).toBeLessThan(cap);
  expect(before.self + before.info).toBeLessThan(cap);
  await sc.run("user", { type: "dot.update", payload: { dotId, budget: { daily: { kind: "usd", usd: cap } } } });
  await sc.settle();
  expect(sc.get("dots", dotId).status).toBe("idle");
  expect(sc.find("notifications", { kind: "budget_reached" })).toHaveLength(0);

  // 第二次模型请求（5 秒内的先攒着），推过 5 秒提交：合计过线
  g1.open();
  await poll("第二次请求转发完", () => up!.requests === 2);
  await sc.advance(5000);
  await sc.until("「写代码」被打断、这一轮收尾", () => sc.get("agentTurns", turnA).status === "interrupted" && sc.get("agentTurns", turnA).spend?.complete === true);
  const after = parts(sc, dotId);
  expect(after.agents).toBeCloseTo(2 * CALL_USD, 10);
  expect(total(after)).toBeGreaterThanOrEqual(cap);
  expect(after.agents).toBeLessThan(cap);

  // 打断了有计量的那个，只打断一次；这一轮在平台 worktree 里提交了检查点（改的文件在里面）
  expect(a.sess.interrupts).toEqual([turnA]);
  const wsPath = sc.get("workspaces", ws.workspaceId).path;
  expect(git(wsPath, "log", "-1", "--format=%B")).toContain(`OpenDots-Turn: ${turnA}`);
  expect(git(wsPath, "show", "--name-only", "--format=", "HEAD")).toContain("half.txt");
  expect(sc.get("agentTurns", turnA).checkpointCommit).toBe(git(wsPath, "rev-parse", "HEAD"));
  // 空闲的 Dot 由服务端暂停，通知一次，写明打断了哪个 Agent
  expect(sc.get("dots", dotId)).toMatchObject({ status: "paused", pauseReason: "daily_cost" });
  const reached = sc.find("notifications", { kind: "budget_reached" });
  expect(reached).toHaveLength(1);
  expect(reached[0]!.dotId).toBe(dotId);
  expect(reached[0]!.body).toContain(a.agentId);
  expect(reached[0]!.body).not.toContain(codex.agentId);
  // 订阅的 Codex Agent 不受影响：没被打断，还在跑
  expect(sc.codex.session(codex.agentId)!.interrupts).toEqual([]);
  expect(sc.get("agents", codex.agentId).status).toBe("running");

  // 你批了那两个：有计量的排队（cost_cap，不丢、不转 failed），订阅的照常起
  await sc.run("user", { type: "request.respond", payload: { requestId: b.approvalRequestId!, by: "user", optionId: "approve", text: null } });
  await sc.run("user", { type: "request.respond", payload: { requestId: c.approvalRequestId!, by: "user", optionId: "approve", text: null } });
  await sc.until("有计量的排队、订阅的起来", () => sc.get("agents", b.agentId).status === "queued" && sc.get("agents", c.agentId).status === "running");
  expect(sc.get("agents", b.agentId)).toMatchObject({ status: "queued", queuedReason: "cost_cap" });
  expect(fake.sessions.some((x) => x.agentId === b.agentId)).toBe(false);
  // 给被打断的那个发消息（新一轮）：也排队
  await sc.run("user", { type: "agent.message.send", payload: { agentId: a.agentId, text: "接着写完", from: "user" } });
  await sc.until("「写代码」的新一轮排队", () => sc.get("agents", a.agentId).status === "queued");
  expect(sc.get("agents", a.agentId)).toMatchObject({ status: "queued", queuedReason: "cost_cap" });
  expect(turnsOf(fake, a.agentId)).toBe(1);
  // 没多调上游
  expect(up.requests).toBe(2);

  // 你"今天放行"：Dot 恢复，排着的有计量的接着跑
  g2.open();
  await sc.run("user", { type: "dot.resume", payload: { dotId, overCap: "daily" } });
  await untilAll(sc, fake, "排着的两个都起来了", () => turnsOf(fake, a.agentId) === 2 && turnsOf(fake, b.agentId) >= 1);
  expect(sc.get("agents", b.agentId).queuedReason).toBeNull();
  expect(sc.get("agents", a.agentId).queuedReason).toBeNull();
  expect(sc.get("dots", dotId).status).not.toBe("paused");
});
