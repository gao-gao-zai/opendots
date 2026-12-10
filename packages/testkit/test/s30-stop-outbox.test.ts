// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 30（9.4）：停止一个待发列表里有消息的 Agent：消息不再发出，列进"Agent 已停止"的投递；
// 被结束的检查不重试（4.5）。
import { existsSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { Scenario, allText, fauxAssistantMessage, fauxToolCall, git, lastToolResult, scenarioProcessesAlive } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

// ---------- 小工具 ----------

async function approveCheck(sc: Scenario, commandLine: string): Promise<void> {
  await sc.run("user", { type: "command_config.propose", payload: { projectId: sc.projectId, kind: "check", name: "test", commandLine } });
  const req = sc.find("requests", { kind: "command_config_approval", status: "pending" })[0]!;
  await sc.run("user", { type: "request.respond", payload: { requestId: req.id, by: "user", optionId: "approve", text: null } });
}

/** Dot 申请一个 worktree，派一个工作区可写的 Agent。 */
function scriptSpawn(sc: Scenario, shortName: string): void {
  sc.model.script(
    fauxAssistantMessage(fauxToolCall("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName })),
    (ctx) =>
      fauxAssistantMessage(
        fauxToolCall("agent_spawn", {
          title: "清理构建",
          brief: "清理构建目录。完成后用 submit_report 汇报。",
          workspaceId: lastToolResult<{ workspaceId: string }>(ctx, "workspace_request").workspaceId,
          preset: "workspace_write",
        }),
      ),
    fauxAssistantMessage("派出去了。"),
  );
}

/** 等某个状态出现：每提交一个事件检查一次（订阅总线，不轮询、不 sleep）。 */
function waitFor(sc: Scenario, cond: () => boolean): Promise<void> {
  if (cond()) return Promise.resolve();
  return new Promise((resolve) => {
    const off = sc.app.bus.subscribe(() => {
      if (cond()) {
        off();
        resolve();
      }
    });
  });
}

/** 等目录里出现某个文件（inotify，不轮询）。 */
function waitFile(dir: string, name: string): Promise<void> {
  return new Promise((resolve) => {
    const w = watch(dir, () => {
      if (existsSync(join(dir, name))) {
        w.close();
        resolve();
      }
    });
    if (existsSync(join(dir, name))) {
      w.close();
      resolve();
    }
  });
}

function effectRows(sc: Scenario, type: string): { status: string; attempt_count: number; stop_requested: number }[] {
  return sc.app.db.raw
    .prepare("SELECT status, attempt_count, stop_requested FROM effects WHERE effect_type = ? ORDER BY created_at")
    .all(type) as { status: string; attempt_count: number; stop_requested: number }[];
}

/** 所有发给 Agent 的文字：每一轮的输入和每一次插话。 */
function sentToAgent(sc: Scenario): string {
  return sc.codex.sessions.flatMap((x) => [...x.turns.map((t) => t.text), ...x.steers.map((t) => t.text)]).join("\n");
}

// ---------- 待发列表里有消息 ----------

test("场景 30：Agent 在等审批时存着排队消息和插话，停止后都不再发出，列进\"Agent 已停止\"", async () => {
  s = await Scenario.create({
    script: (sess) => {
      sess.message("准备删掉 build 目录");
      // 阻塞式审批：Agent 进入 waiting。这里不等回复（回复不会来）。
      sess.request({ kind: "agent_approval", title: "运行命令", body: "rm -rf build" });
    },
  });
  const sc = s;
  scriptSpawn(sc, "outbox");
  await sc.tell("把构建目录清理一下");
  await sc.until("Agent 在等审批", () => sc.find("agents")[0]?.status === "waiting");
  const agent = sc.one("agents");
  const sess = sc.codex.session(agent.id)!;

  // Dot 排队发一条，你插一句话：Agent 在等审批，都先存着（D-154 第 1 点）。
  sc.model.script(fauxAssistantMessage(fauxToolCall("agent_send", { agentId: agent.id, text: "删完以后顺便更新 README 里的构建说明", mode: "queue" })));
  await sc.tell("让它删完以后顺便更新 README");
  await sc.settle();
  await sc.run("user", { type: "agent.message.send", payload: { agentId: agent.id, text: "先别删 build/cache，那里有我要的东西", mode: "steer", from: "user" } });
  await sc.advance(1_000); // 过了插话的合并窗口，也不该插话
  const queued = sc.get("agents", agent.id);
  expect(queued.status).toBe("waiting");
  expect(queued.outbox.map((m) => m.text)).toEqual(["删完以后顺便更新 README 里的构建说明", "先别删 build/cache，那里有我要的东西"]);
  expect(sess.steers).toEqual([]);

  // Dot 停止这个 Agent。
  sc.model.script(fauxAssistantMessage(fauxToolCall("agent_stop", { agentId: agent.id, reason: "不用清理了" })), fauxAssistantMessage("已经停了。"));
  await sc.tell("算了，不用清理了，停掉它");
  await sc.until("Agent 已停止", () => sc.get("agents", agent.id).status === "stopped");

  const a = sc.get("agents", agent.id);
  expect(a.outbox).toEqual([]);
  // 消息没有发出去：没有插话，没有开新一轮。
  expect(sess.steers).toEqual([]);
  expect(sess.turns).toHaveLength(1);
  expect(sc.codex.sessions).toHaveLength(1);
  expect(sentToAgent(sc)).not.toContain("README");
  expect(sentToAgent(sc)).not.toContain("build/cache");
  expect(sc.find("agentTurns", { agentId: agent.id })).toHaveLength(1);
  // 审批没人回复，也不再等。
  expect(sc.find("requests", { agentId: agent.id, kind: "agent_approval", status: "pending" })).toEqual([]);
  expect(sess.responses).toEqual([]);

  // "Agent 已停止"的投递列出这两条没发出去的消息，Dot 看到了。
  const stopped = sc.one("deliveries", { kind: "agent_stopped", agentId: agent.id });
  expect(stopped.source).toBe("platform");
  expect(stopped.text).toContain("删完以后顺便更新 README 里的构建说明");
  expect(stopped.text).toContain("先别删 build/cache，那里有我要的东西");
  expect(stopped.status).toBe("delivered");
  const seen = sc.model.requests.map(allText).join("\n");
  expect(seen).toContain("kind=agent_stopped");
  expect(seen).toContain("先别删 build/cache");

  // 之后不管过多久，这两条都不会再发（不会被当作"停止的 Agent 有存着的消息"重新开一轮）。
  await sc.advance(30 * 60_000);
  expect(sess.turns).toHaveLength(1);
  expect(sc.codex.sessions).toHaveLength(1);
  expect(sc.get("agents", agent.id).status).toBe("stopped");
});

// ---------- 停止中途崩溃重启 ----------

test("场景 30：停止命令受理后、结束进程前崩溃重启：残留进程被清理，没发出的消息照样列进\"Agent 已停止\"（4.5 第 1 步、5.8）", async () => {
  s = await Scenario.create({
    script: (sess) => {
      sess.command("make clean", "in_progress");
    },
  });
  const sc = s;
  scriptSpawn(sc, "restart");
  await sc.tell("把构建目录清理一下");
  await sc.until("Agent 在跑", () => sc.find("agents")[0]?.status === "running");
  const agent = sc.one("agents");
  const proc = sc.one("processes", { agentId: agent.id, status: "running", pid: sc.codex.session(agent.id)!.child.pid });
  const processRecord = { ...proc, processId: proc.id };
  await sc.run("user", { type: "agent.message.send", payload: { agentId: agent.id, text: "清理完再更新 CHANGELOG", mode: "queue", from: "user" } });
  await sc.settle();

  // 执行器先停下：停止命令受理了（stopping，消息记进 stopDroppedMessages），结束进程的动作还没执行，服务就崩溃了。
  await sc.app.executor.stop();
  await sc.run("user", { type: "agent.stop", payload: { agentId: agent.id, by: "user" } });
  const stopping = sc.get("agents", agent.id);
  expect(stopping.status).toBe("stopping");
  expect(stopping.outbox).toEqual([]);
  expect(stopping.stopping?.droppedMessages.map((m) => m.text)).toEqual(["清理完再更新 CHANGELOG"]);
  expect(await scenarioProcessesAlive([processRecord])).toEqual([true]);

  const s2 = await sc.restart({ crash: true });
  s = s2;
  await s2.until("Agent 已停止", () => s2.get("agents", agent.id).status === "stopped");

  // 残留的 app-server 进程被重启清理结束（D-138 第 4 点、D-151 第 4 点）；消息没有发出去，列进投递。
  expect(await scenarioProcessesAlive([processRecord])).toEqual([false]);
  expect(s2.codex.sessions).toEqual([]);
  const stopped = s2.one("deliveries", { kind: "agent_stopped", agentId: agent.id });
  expect(stopped.text).toContain("清理完再更新 CHANGELOG");
  expect(s2.get("agents", agent.id).outbox).toEqual([]);
  await s2.advance(30 * 60_000);
  expect(s2.codex.sessions).toEqual([]);
  expect(s2.find("agentTurns", { agentId: agent.id })).toHaveLength(1);
});

// ---------- 被结束的检查不重试 ----------

test("场景 30：停止正在跑项目检查的 Agent：检查记为 cancelled、不重试；收尾时存着的消息也列进投递", async () => {
  s = await Scenario.create({
    mockWindowsCommands: true,
    script: async (sess) => {
      writeFileSync(join(sess.input.cwd, "CLEAN.md"), "清理说明\n");
      await sess.submitReport({ status: "done", summary: "写了清理说明", changes: "CLEAN.md" });
      // 这一轮由测试来结束：检查一开始就不能再 settle（settle 会等检查跑完）。
    },
  });
  const sc = s;
  scriptSpawn(sc, "check");
  await sc.tell("写一份清理说明");
  await sc.until("Agent 交了汇报", () => sc.find("agentTurns").length === 1 && sc.find("agentTurns")[0]!.report !== null);
  await approveCheck(sc, process.platform === "win32"
    ? "New-Item -ItemType File -Path '.od-check-started' -Force | Out-Null; Start-Sleep -Seconds 128"
    : "touch .od-check-started; sleep 128");
  await sc.settle();

  const agent = sc.one("agents");
  const ws = sc.get("workspaces", agent.workspaceId!);
  const sess = sc.codex.session(agent.id)!;
  const turnId = agent.currentTurnId!;
  sess.endTurn("completed");
  await waitFor(sc, () => sc.find("checkRuns", { kind: "check", agentId: agent.id, status: "running" }).length === 1);
  await waitFile(ws.path, ".od-check-started");
  expect(sc.get("agents", agent.id).status).toBe("finishing");
  const checkRun = sc.one("checkRuns", { kind: "check", agentId: agent.id });
  const checkProcs = () => sc.find("processes", { ownerKind: "check_run", ownerId: checkRun.id });
  expect(checkProcs()).toHaveLength(1);
  const checkRecords = checkProcs().map((p) => ({ ...p, processId: p.id }));
  expect(await scenarioProcessesAlive(checkRecords)).toEqual([true]);
  // 检查之前那一次检查点提交已经做了（4.8 第 2 步）。
  expect(git(ws.path, "log", "-1", "--format=%B")).toContain(`OpenDots-Turn: ${turnId}`);

  // 收尾时你发的消息：先存着，收尾完再发（D-154 第 2 点）。
  await sc.run("user", { type: "agent.message.send", payload: { agentId: agent.id, text: "检查过了再把 CHANGELOG 补上", mode: "queue", from: "user" } });
  expect(sc.get("agents", agent.id).outbox.map((m) => m.text)).toEqual(["检查过了再把 CHANGELOG 补上"]);

  await sc.run("user", { type: "agent.stop", payload: { agentId: agent.id, by: "user" } });
  await sc.until("Agent 已停止", () => sc.get("agents", agent.id).status === "stopped");

  // 检查记为 cancelled，只跑过一次，没有重试（4.5 第 1 步）。
  const cr = sc.one("checkRuns", { kind: "check", agentId: agent.id });
  expect(cr.status).toBe("cancelled");
  const runs = effectRows(sc, "check_run.execute");
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({ status: "cancelled", attempt_count: 1, stop_requested: 1 });
  expect(checkProcs()).toHaveLength(1);
  expect(checkProcs()[0]!.terminateReason).toBe("stop");
  expect(await scenarioProcessesAlive(checkRecords)).toEqual([false]);

  // 时间过去很久（超过任何退避、超时和看门狗），也不会再跑一次检查，也不会把存着的消息发出去。
  await sc.advance(30 * 60_000);
  expect(effectRows(sc, "check_run.execute")).toHaveLength(1);
  expect(checkProcs()).toHaveLength(1);
  expect(sc.find("checkRuns", { kind: "check" })).toHaveLength(1);
  expect(sess.turns).toHaveLength(1);
  expect(sentToAgent(sc)).not.toContain("CHANGELOG");

  // 一条"Agent 已停止"：附上没发出去的消息、交过的汇报和"检查没做完"；被结束的检查不另投检查结果。
  const stopped = sc.one("deliveries", { kind: "agent_stopped", agentId: agent.id });
  expect(stopped.text).toContain("检查过了再把 CHANGELOG 补上");
  expect(stopped.text).toContain("写了清理说明");
  expect(stopped.text).toContain("检查没做完");
  expect(sc.deliveries({ kind: "check_result" })).toEqual([]);
  expect(sc.deliveries({ kind: "agent_report" })).toEqual([]);
});

test("场景 30：被结束的检查留下的新文件按检查产物排除，不进停止时的检查点提交（4.5 第 4 步）", async () => {
  s = await Scenario.create({
    mockWindowsCommands: true,
    script: async (sess) => {
      writeFileSync(join(sess.input.cwd, "CLEAN.md"), "清理说明\n");
      await sess.submitReport({ status: "done", summary: "写了清理说明", changes: "CLEAN.md" });
    },
  });
  const sc = s;
  scriptSpawn(sc, "artifact");
  await sc.tell("写一份清理说明");
  await sc.until("Agent 交了汇报", () => sc.find("agentTurns").length === 1 && sc.find("agentTurns")[0]!.report !== null);
  await approveCheck(sc, process.platform === "win32"
    ? "New-Item -ItemType File -Path '.od-check-started' -Force | Out-Null; Start-Sleep -Seconds 129"
    : "touch .od-check-started; sleep 129");
  await sc.settle();

  const agent = sc.one("agents");
  const ws = sc.get("workspaces", agent.workspaceId!);
  sc.codex.session(agent.id)!.endTurn("completed");
  await waitFor(sc, () => sc.find("checkRuns", { kind: "check", agentId: agent.id, status: "running" }).length === 1);
  await waitFile(ws.path, ".od-check-started");

  await sc.run("user", { type: "agent.stop", payload: { agentId: agent.id, by: "user" } });
  await sc.until("Agent 已停止", () => sc.get("agents", agent.id).status === "stopped");

  // 检查跑起来以后才出现的文件是检查产物：不进 OpenDots-Stop 的提交，记进工作区的产物清单（6.4、D-158）。
  expect(git(ws.path, "ls-files", ".od-check-started")).toBe("");
  expect(git(ws.path, "log", "--format=%B")).not.toContain("OpenDots-Stop");
  expect(sc.get("workspaces", ws.id).artifacts).toContain(".od-check-started");
});
