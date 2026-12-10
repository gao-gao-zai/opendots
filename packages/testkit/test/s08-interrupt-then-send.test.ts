// SPDX-License-Identifier: GPL-3.0-or-later
// Windows 编排覆盖显式使用无隔离假命令 runner；真实沙箱隔离由专用场景验证。
// 场景 8（9.4，D-154 第 3 点）："打断后发送"：标为"应要求中断"，不投"Agent 异常"；
// 等这一轮的命令真正结束（4.8 第 1 步），再开新一轮把消息发出去。
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { Scenario, fauxAssistantMessage, fauxToolCall, git, lastToolResult, type FakeAgentSession } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const MIN = 60_000;
const NEW_DIRECTION = "先别跑全量测试了，改成只跑 unit 目录。";

/** Dot 开一个 worktree，在里面派一个可写的 Agent，等它跑起来。 */
async function spawnInWorktree(sc: Scenario): Promise<{ agentId: string; sess: FakeAgentSession }> {
  sc.model.script(
    fauxAssistantMessage(fauxToolCall("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName: "tests" })),
    (ctx) =>
      fauxAssistantMessage(
        fauxToolCall("agent_spawn", {
          title: "修测试",
          brief: "修好失败的测试，用 submit_report 汇报。",
          workspaceId: lastToolResult<{ workspaceId: string }>(ctx, "workspace_request").workspaceId,
          preset: "workspace_write",
        }),
      ),
    fauxAssistantMessage("已经派 Agent 去修测试了。"),
  );
  await sc.tell("帮我把测试修好");
  await sc.until("Agent 在跑", () => sc.find("agents")[0]?.status === "running");
  const agentId = sc.one("agents").id;
  return { agentId, sess: sc.codex.session(agentId)! };
}

/** 你让 Dot 用"打断后发送"给 Agent 发一条消息。 */
async function dotInterruptThenSend(sc: Scenario, agentId: string): Promise<void> {
  sc.model.script(
    fauxAssistantMessage(fauxToolCall("agent_send", { agentId, text: NEW_DIRECTION, mode: "interrupt_then_send" })),
    fauxAssistantMessage("已经打断它，换个方向。"),
  );
  await sc.tell("让 Agent 别跑全量测试了，立刻改成只跑 unit 目录");
  await sc.settle();
}

/** 批准一条项目检查命令（同 s01）：用来确认被中断的一轮不跑检查。 */
async function approveCheck(sc: Scenario, commandLine: string): Promise<void> {
  await sc.run("user", { type: "command_config.propose", payload: { projectId: sc.projectId, kind: "check", name: "test", commandLine } });
  const req = sc.find("requests", { kind: "command_config_approval", status: "pending" })[0]!;
  await sc.run("user", { type: "request.respond", payload: { requestId: req.id, by: "user", optionId: "approve", text: null } });
}

function errorDeliveries(sc: Scenario, agentId: string) {
  return sc.deliveries({ agentId }).filter((x) => x.kind === "agent_error" || x.kind === "agent_no_report");
}

test("场景 8：打断后发送，不投 Agent 异常，等还在跑的命令结束后才开新一轮", async () => {
  s = await Scenario.create({ mockWindowsCommands: true });
  const sc = s;
  await approveCheck(sc, process.platform === "win32" ? "exit 0" : "true");
  const { agentId, sess } = await spawnInWorktree(sc);
  const firstTurnId = sc.get("agents", agentId).currentTurnId!;

  // Agent 改了文件，正在跑一条长命令。
  writeFileSync(join(sess.input.cwd, "fix.txt"), "修了一半\n");
  const cmdId = sess.command("pnpm test", "in_progress");
  await sc.settle();

  await dotInterruptThenSend(sc, agentId);

  // 平台马上中断这一轮（不像插话那样等）；Agent 被标为"应要求中断"。
  expect(sess.interrupts).toEqual([sess.turns[0]!.turnId]);
  expect(sc.events("agent.updated").some((e) => (e.payload as { id: string; interruptRequested: boolean }).id === agentId && (e.payload as { interruptRequested: boolean }).interruptRequested)).toBe(true);
  const t1 = sc.get("agentTurns", firstTurnId);
  expect(t1.status).toBe("interrupted");
  expect(t1.endKind).toBe("interrupt");

  // 命令还没结束：在收尾第 1 步等着，不开新一轮，消息存着。
  const a1 = sc.get("agents", agentId);
  expect(a1.status).toBe("finishing");
  expect(a1.finishing?.step).toBe(1);
  expect(a1.outbox.map((m) => [m.text, m.mode])).toEqual([[NEW_DIRECTION, "interrupt_then_send"]]);
  expect(sess.turns).toHaveLength(1);
  expect(sc.find("agentTurns", { agentId })).toHaveLength(1);
  // 过一分钟（还没到 2 分钟的等命令上限）：还是在等。
  await sc.advance(MIN);
  expect(sess.turns).toHaveLength(1);
  expect(sc.get("agents", agentId).status).toBe("finishing");

  // 命令结束：收尾接着走（检查点提交），然后开新一轮发出存着的消息。
  sess.command("pnpm test", "completed", "1 failed", cmdId);
  await sc.until("新一轮开始", () => sess.turns.length === 2);
  expect(sess.turns[1]!.text).toContain(NEW_DIRECTION);

  const turns = sc.find("agentTurns", { agentId }).sort((a, b) => a.ordinal - b.ordinal);
  expect(turns.map((t) => [t.kind, t.status])).toEqual([
    ["brief", "interrupted"],
    ["message", "running"],
  ]);
  // 新一轮在命令结束之后才开始。
  const item = sc.find("items", { agentId, type: "command" })[0]!;
  expect(item.status).toBe("completed");
  expect(turns[1]!.startedAt > item.updatedAt).toBe(true);
  // 中断这一轮照样做检查点提交（4.8：interrupt 做第 1、2 步），不追问、不跑检查。
  expect(turns[0]!.checkpointCommit).toMatch(/^[0-9a-f]{40}$/);
  const ws = sc.get("workspaces", sc.get("agents", agentId).workspaceId!);
  expect(git(ws.path, "show", "--name-only", "--format=", turns[0]!.checkpointCommit!)).toContain("fix.txt");
  expect(sc.find("checkRuns", { agentId })).toHaveLength(0);
  expect(turns.some((t) => t.kind === "followup")).toBe(false);

  // 不投"Agent 异常"，也不投"未汇报"。
  expect(errorDeliveries(sc, agentId)).toEqual([]);
  const a2 = sc.get("agents", agentId);
  expect(a2.status).toBe("running");
  expect(a2.outbox).toEqual([]);
  expect(a2.interruptRequested).toBe(false);
});

test("场景 8：打断后命令一直不结束，等满 2 分钟后结束进程树，恢复会话再开新一轮，仍不投异常", async () => {
  s = await Scenario.create({ mockWindowsCommands: true });
  const sc = s;
  const { agentId, sess } = await spawnInWorktree(sc);
  sess.command("pnpm test --watch", "in_progress");
  await sc.settle();

  await dotInterruptThenSend(sc, agentId);
  expect(sess.interrupts).toHaveLength(1);
  expect(sc.get("agents", agentId).status).toBe("finishing");

  // 不到 2 分钟：不开新一轮，进程也还在。
  await sc.advance(MIN);
  expect(sess.turns).toHaveLength(1);
  expect(sc.codex.sessions).toHaveLength(1);

  // 等命令结束超时（5.6）：结束进程树（原因"命令超时"），继续收尾，进程不在了就先恢复会话再发。
  for (let i = 0; i < 4; i++) await sc.advance(30_000);
  await sc.until("恢复会话后开了新一轮", () => sc.codex.sessions.length === 2 && sc.codex.session(agentId)!.turns.length === 1);
  const resumed = sc.codex.session(agentId)!;
  expect(resumed.input.resume).toEqual({ nativeThreadId: sess.nativeThreadId });
  expect(resumed.turns[0]!.text).toContain(NEW_DIRECTION);
  const killed = sc.find("processes", { agentId }).filter((p) => p.status === "exited");
  expect(killed.map((p) => p.terminateReason)).toEqual(["command_timeout"]);
  expect(sc.events("watchdog.fired").some((e) => (e.payload as { rule: string }).rule === "drain_commands")).toBe(true);

  expect(errorDeliveries(sc, agentId)).toEqual([]);
  const turns = sc.find("agentTurns", { agentId }).sort((a, b) => a.ordinal - b.ordinal);
  expect(turns.map((t) => [t.kind, t.status, t.endKind])).toEqual([
    ["brief", "interrupted", "interrupt"],
    ["message", "running", null],
  ]);
  expect(sc.get("agents", agentId).status).toBe("running");
});

test("场景 8：等审批时打断后发送，马上中断（不用等审批），审批过期，这一轮结束后开新一轮", async () => {
  s = await Scenario.create({ mockWindowsCommands: true });
  const sc = s;
  const { agentId, sess } = await spawnInWorktree(sc);
  const { id: reqId } = sess.request({ kind: "agent_approval", title: "运行 pnpm test", body: "pnpm test" });
  await sc.until("Agent 在等审批", () => sc.get("agents", agentId).status === "waiting");

  await dotInterruptThenSend(sc, agentId);

  // 打断后发送不必等审批：立即中断（D-154 第 1 点），在等的审批过期（4.9）。
  expect(sess.interrupts).toHaveLength(1);
  const r = sc.get("requests", reqId);
  expect(r.status).toBe("expired");
  expect(r.responseCapability).toBe("not_resumable");
  expect(sess.responses).toHaveLength(0);
  // 没有命令在跑：收尾完直接开新一轮。
  await sc.until("新一轮开始", () => sess.turns.length === 2);
  expect(sess.turns[1]!.text).toContain(NEW_DIRECTION);
  expect(errorDeliveries(sc, agentId)).toEqual([]);
  // 过期的审批不再提醒你。
  for (let i = 0; i < 34; i++) await sc.advance(30_000);
  expect(sc.find("notifications", { kind: "approval_waiting" })).toHaveLength(0);
});

test("场景 8：这一轮交过汇报后被打断后发送：照样投汇报并注明被中断、没跑检查，再开新一轮", async () => {
  s = await Scenario.create({ mockWindowsCommands: true });
  const sc = s;
  await approveCheck(sc, process.platform === "win32" ? "exit 0" : "true");
  const { agentId, sess } = await spawnInWorktree(sc);
  await sess.submitReport({ summary: "修好了两个测试", status: "partial" });
  await sc.settle();

  await dotInterruptThenSend(sc, agentId);
  await sc.until("新一轮开始", () => sess.turns.length === 2);
  expect(sess.turns[1]!.text).toContain(NEW_DIRECTION);

  // 汇报照样投给 Dot，注明这一轮被中断、没有跑检查（4.8），不投异常。
  const reports = sc.deliveries({ kind: "agent_report", agentId });
  expect(reports).toHaveLength(1);
  expect(reports[0]!.text).toContain("修好了两个测试");
  expect(reports[0]!.text).toContain("中断");
  expect(reports[0]!.text).toContain("没有跑检查");
  expect(errorDeliveries(sc, agentId)).toEqual([]);
  expect(sc.find("checkRuns", { agentId })).toHaveLength(0);
});
