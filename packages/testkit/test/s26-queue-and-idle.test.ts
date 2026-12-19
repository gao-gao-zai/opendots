// SPDX-License-Identifier: GPL-3.0-or-later
// Windows 编排覆盖显式使用无隔离假命令 runner；真实沙箱隔离由专用场景验证。
// 场景 26（9.4，D-150）：并发名额已满、写锁被占时排队，释放后按先来先到启动；
// idle 的 Agent 不占名额；空闲 10 分钟后进程关闭，再发消息时先恢复会话（thread/resume）再开新一轮。
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type { Workspace } from "@opendots/contracts";
import { agentTmpDir } from "../../server/src/runtime/tmp.ts";
import { Scenario, type TurnScript } from "../src/index.ts";
import { sandboxTestTimeout } from "./helpers/sandbox-timeout.ts";

// 这些场景要运行 Git 和多个假 Codex 进程。保留普通环境的两分钟上限。
vi.setConfig({ testTimeout: Math.max(120_000, sandboxTestTimeout) });

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const HOLD = "[hold]";

/** brief 里带 [hold] 的那一轮不结束（Agent 一直 running），由测试用 finish() 结束；其余的轮次直接交汇报结束。 */
const script: TurnScript = async (sess, turn) => {
  sess.message(`收到：${turn.text.slice(0, 20)}`);
  if (turn.text.includes(HOLD)) return;
  await sess.submitReport({ status: "done", summary: `做完了：${turn.text.slice(0, 20)}` });
  sess.endTurn("completed");
};

async function setup(): Promise<{ sc: Scenario; ws: Workspace }> {
  s = await Scenario.create({ mockWindowsCommands: true, script });
  const sc = s;
  const r = await sc.dotTool<{ workspaceId: string }>("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName: "pool" });
  await sc.until("worktree 建好", () => sc.get("workspaces", r.workspaceId).status === "ready");
  return { sc, ws: sc.get("workspaces", r.workspaceId) };
}

async function spawn(sc: Scenario, ws: Workspace, title: string, preset: "read_only" | "workspace_write", hold = true): Promise<string> {
  const r = await sc.dotTool<{ agentId: string }>("agent_spawn", {
    title,
    brief: `${title}${hold ? ` ${HOLD}` : ""}。完成后用 submit_report 汇报。`,
    workspaceId: ws.id,
    preset,
  });
  return r.agentId;
}

/** 结束一个被 hold 住的轮次：交汇报、结束这一轮，等收尾完。 */
async function finish(sc: Scenario, agentId: string): Promise<void> {
  const sess = sc.codex.session(agentId);
  if (!sess) throw new Error(`${agentId} 没有会话`);
  await sess.submitReport({ status: "done", summary: "做完了" });
  sess.endTurn("completed");
  await sc.until(`${agentId} 这一轮收尾完`, () => sc.get("agents", agentId).status === "completed");
}

const status = (sc: Scenario, id: string) => sc.get("agents", id).status;
const reason = (sc: Scenario, id: string) => sc.get("agents", id).queuedReason;

test("场景 26：名额满了排队，释放后按先来先到启动；跑完一轮的 Agent 不占名额", async () => {
  const { sc, ws } = await setup();
  await sc.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 2 } } });

  // 只读的 Agent 不抢写锁，只受名额限制。
  const a = await spawn(sc, ws, "甲", "read_only");
  const b = await spawn(sc, ws, "乙", "read_only");
  await sc.until("甲乙都在跑", () => status(sc, a) === "running" && status(sc, b) === "running");
  const c = await spawn(sc, ws, "丙", "read_only");
  const d = await spawn(sc, ws, "丁", "read_only");
  expect([status(sc, c), reason(sc, c)]).toEqual(["queued", "concurrency"]);
  expect([status(sc, d), reason(sc, d)]).toEqual(["queued", "concurrency"]);
  expect(sc.codex.sessions.map((x) => x.input.agentId)).toEqual([a, b]);

  // 甲跑完这一轮：进程还在（sessionLoaded），但不占名额，先来的丙启动，丁接着等。
  await finish(sc, a);
  expect(sc.get("agents", a).sessionLoaded).toBe(true);
  await sc.until("丙启动", () => status(sc, c) === "running");
  expect([status(sc, d), reason(sc, d)]).toEqual(["queued", "concurrency"]);

  // 乙跑完：丁启动。
  await finish(sc, b);
  await sc.until("丁启动", () => status(sc, d) === "running");
  expect(sc.codex.sessions.map((x) => x.input.agentId)).toEqual([a, b, c, d]);
  await finish(sc, c);
  await finish(sc, d);
  // 任何时候在跑的都不超过 2 个。
  expect(maxRunning(sc)).toBe(2);
});

test("场景 26：写锁被占时排队；只读的不受写锁限制；写锁释放后按先来先到", async () => {
  const { sc, ws } = await setup();
  const w1 = await spawn(sc, ws, "写一", "workspace_write");
  await sc.until("写一在跑", () => status(sc, w1) === "running");
  const w2 = await spawn(sc, ws, "写二", "workspace_write");
  const w3 = await spawn(sc, ws, "写三", "workspace_write");
  const r = await spawn(sc, ws, "只读", "read_only");
  expect([status(sc, w2), reason(sc, w2)]).toEqual(["queued", "write_lock"]);
  expect([status(sc, w3), reason(sc, w3)]).toEqual(["queued", "write_lock"]);
  await sc.until("只读的直接启动", () => status(sc, r) === "running");

  // 写一结束：写二（先来的）拿到写锁，写三接着等。
  await finish(sc, w1);
  await sc.until("写二启动", () => status(sc, w2) === "running");
  expect([status(sc, w3), reason(sc, w3)]).toEqual(["queued", "write_lock"]);
  await finish(sc, w2);
  await sc.until("写三启动", () => status(sc, w3) === "running");
  await finish(sc, w3);
  await finish(sc, r);
});

test("场景 26：空闲 10 分钟后进程关闭；再发消息时先恢复同一个会话，再开新一轮", async () => {
  const { sc, ws } = await setup();
  const a = await spawn(sc, ws, "空闲的", "workspace_write", false);
  await sc.until("这一轮结束", () => status(sc, a) === "completed");
  const first = sc.codex.session(a)!;
  const proc = sc.one("processes", { agentId: a, status: "running" });

  // 9 分钟：还不关。
  await step(sc, 9 * 60_000);
  expect(sc.get("agents", a).sessionLoaded).toBe(true);
  expect(sc.get("processes", proc.id).status).toBe("running");
  // 过了 10 分钟：关闭进程，Agent 仍是 completed，下次要先恢复会话。
  await step(sc, 2 * 60_000);
  await sc.until("进程关闭", () => !sc.get("agents", a).sessionLoaded && sc.get("processes", proc.id).status === "exited");
  expect(status(sc, a)).toBe("completed");
  expect(sc.get("processes", proc.id).terminateReason).toBe("idle_close");

  // 你给它发消息：先 thread/resume 同一个会话，再开新一轮。
  await sc.run("user", { type: "agent.message.send", payload: { agentId: a, text: "再看一眼 README", mode: "queue", from: "user" } });
  await sc.until("第二轮结束", () => sc.find("agentTurns", { agentId: a, status: "completed" }).length === 2);
  const sessions = sc.codex.sessions.filter((x) => x.input.agentId === a);
  expect(sessions).toHaveLength(2);
  expect(sessions[1]!.input.resume).toEqual({ nativeThreadId: first.nativeThreadId });
  expect(sessions[1]!.nativeThreadId).toBe(first.nativeThreadId);
  expect(sessions[1]!.turns.map((t) => t.text).join("\n")).toContain("再看一眼 README");
  expect(sc.get("agents", a).generation).toBe(first.input.generation + 1);
});

test("场景 26：这一轮跑了项目检查：检查进程正常退出不算 Agent 的进程退出，会话照常留着，空闲 10 分钟后才关闭", async () => {
  // 真 Codex 端到端验收发现的问题：检查进程登记在 Agent 名下，正常退出被当成 Agent 的进程意外退出，
  // 会话被标为没加载，空闲关闭就不会发生，下次发消息还要多换一次代次、恢复一次会话。
  const { sc, ws } = await setup();
  await sc.approveCommand("check", "test", process.platform === "win32" ? "exit 0" : "true");
  const a = await spawn(sc, ws, "带检查的", "workspace_write", false);
  await sc.until("检查跑完、这一轮结束", () => status(sc, a) === "completed" && sc.find("checkRuns", { agentId: a, status: "passed" }).length === 1);
  const first = sc.codex.session(a)!;

  // 检查进程挂在检查运行名下（带着 Agent 编号，停止 Agent 时一起结束），不算 Agent 自己的进程。
  const checkProc = sc.find("processes").find((p) => p.agentId === a && p.ownerKind !== "agent");
  expect(checkProc).toMatchObject({ ownerKind: "check_run", status: "exited", exitCode: 0 });
  const agentProc = sc.one("processes", { agentId: a, ownerKind: "agent" });
  expect(agentProc.status).toBe("running");
  const agent = sc.get("agents", a);
  expect(agent.sessionLoaded).toBe(true);
  expect(agent.idleSince).not.toBeNull();
  expect(agent.finishing?.followupSkippedReason ?? null).toBeNull();

  // 空闲 10 分钟后照常关闭。
  await step(sc, 11 * 60_000);
  await sc.until("进程关闭", () => !sc.get("agents", a).sessionLoaded && sc.get("processes", agentProc.id).status === "exited");
  expect(sc.get("processes", agentProc.id).terminateReason).toBe("idle_close");

  // 再发消息：恢复同一个会话，只换一次代次。
  await sc.run("user", { type: "agent.message.send", payload: { agentId: a, text: "再看一眼", mode: "queue", from: "user" } });
  await sc.until("第二轮结束", () => sc.find("agentTurns", { agentId: a, status: "completed" }).length === 2);
  expect(sc.get("agents", a).generation).toBe(first.input.generation + 1);
});

test("场景 26：任务单结束时归档：进程已经空闲关闭的、会话还在的，私有临时目录都删掉（D-170）", async () => {
  const { sc, ws } = await setup();
  const wo = await sc.dotTool<{ workOrderId: string }>("work_order_open", { title: "整理", description: "整理一下" });
  const spawnIn = async (title: string) =>
    (await sc.dotTool<{ agentId: string }>("agent_spawn", { title, brief: `${title}。完成后用 submit_report 汇报。`, workspaceId: ws.id, preset: "workspace_write", workOrderId: wo.workOrderId }))
      .agentId;
  const tmpOf = (id: string) => agentTmpDir(sc.app.paths.tmpDir, process.platform, id, "workspace_write");

  const a = await spawnIn("先做的");
  await sc.until("先做的这一轮结束", () => status(sc, a) === "completed");
  const aTmp = tmpOf(a);
  expect(sc.codex.session(a)!.input.tmpDir).toBe(aTmp);
  // D-170 在 Windows 不创建私有 TMPDIR；归档和空闲会话流程仍全平台验证。
  if (aTmp) {
    expect(existsSync(aTmp)).toBe(true);
    writeFileSync(join(aTmp, "scratch"), "x");
  } else expect(process.platform).toBe("win32");
  await step(sc, 11 * 60_000);
  await sc.until("空闲关闭", () => !sc.get("agents", a).sessionLoaded);

  const b = await spawnIn("后做的");
  await sc.until("后做的这一轮结束", () => status(sc, b) === "completed");
  expect(sc.get("agents", b).sessionLoaded).toBe(true);
  const bTmp = tmpOf(b);
  expect(sc.codex.session(b)!.input.tmpDir).toBe(bTmp);
  if (bTmp) expect(existsSync(bTmp)).toBe(true);

  await sc.dotTool("work_order_update", { workOrderId: wo.workOrderId, status: "completed", result: "好了" });
  await sc.until("都归档", () => status(sc, a) === "archived" && status(sc, b) === "archived");
  await sc.until("临时目录都删掉", () => (!aTmp || !existsSync(aTmp)) && (!bTmp || !existsSync(bTmp)));
});

/** 看门狗每 30 秒看一次：按看门狗的间隔一步一步推进时间（一次推很久只会触发一次检查）。 */
async function step(sc: Scenario, ms: number): Promise<void> {
  for (let t = 0; t < ms; t += 30_000) await sc.advance(Math.min(30_000, ms - t));
}

/** 从事件里还原：同一时刻最多有几个 Agent 占着名额。 */
function maxRunning(sc: Scenario): number {
  const cur = new Map<string, string>();
  let max = 0;
  for (const e of sc.events("agent.updated")) {
    const p = e.payload as { id: string; status: string };
    cur.set(p.id, p.status);
    const n = [...cur.values()].filter((x) => ["starting", "running", "waiting", "finishing", "stopping"].includes(x)).length;
    if (n > max) max = n;
  }
  return max;
}
