// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 9（9.4）：停止一个正在跑长命令的 Agent，确认整棵进程树结束（D-138）；
// 停止一个正在跑项目检查的 Agent，检查立即结束，不用等它跑完（D-153）。
import { existsSync, readdirSync, readFileSync, readlinkSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { Scenario, fauxAssistantMessage, fauxToolCall, git, lastToolResult, scenarioProcessesAlive } from "../src/index.ts";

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
          title: "跑长命令",
          brief: "在仓库里跑一个很长的命令。完成后用 submit_report 汇报。",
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

/** 进程还在不在：僵尸进程（已经结束、还没被回收）算不在。 */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
  if (process.platform !== "linux") return true;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
    return state !== "Z";
  } catch {
    return false;
  }
}

/** 当前工作目录在 dir 下面的所有进程（测试进程自己除外），带命令行。 */
function processesUnder(dir: string): { pid: number; cmd: string }[] {
  const out: { pid: number; cmd: string }[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === process.pid) continue;
    try {
      const cwd = readlinkSync(`/proc/${pid}/cwd`);
      if (cwd !== dir && !cwd.startsWith(`${dir}/`)) continue;
      const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean).join(" ");
      if (alive(pid)) out.push({ pid, cmd });
    } catch {
      // 进程刚好结束了，或者看不了：跳过
    }
  }
  return out;
}

/**
 * 假的 app-server 子进程：起一个 `sh -c "sleep 300 & wait"`（孙进程 sleep），再起一个另开会话（setsid）的
 * node 进程（像 Codex 沙箱里的命令那样脱离进程组，D-138），然后把这些进程号打印出来。
 */
const TREE_CHILD_SRC = [
  'const { spawn } = require("node:child_process");',
  'const sh = spawn("sh", ["-c", "sleep 300 & echo $!; wait"], { stdio: ["ignore", "pipe", "ignore"] });',
  'const daemon = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e9)"], { detached: true, stdio: "ignore" });',
  "daemon.unref();",
  'let buf = "";',
  'sh.stdout.on("data", (d) => {',
  "  buf += d;",
  '  const m = /^(\\d+)\\n/.exec(buf);',
  '  if (m) process.stdout.write("PIDS " + JSON.stringify({ self: process.pid, sh: sh.pid, sleep: Number(m[1]), daemon: daemon.pid }) + "\\n");',
  "});",
  "setInterval(() => {}, 3600_000);",
].join("\n");

interface TreePids {
  self: number;
  sh: number;
  sleep: number;
  daemon: number;
}

// ---------- 停止跑长命令的 Agent ----------

test.runIf(process.platform === "linux")("场景 9：停止正在跑长命令的 Agent，整棵进程树（含另开会话的后代）都结束", async () => {
  let pids: TreePids | null = null;
  s = await Scenario.create({
    fakeCodex: { childCommand: { command: process.execPath, args: ["-e", TREE_CHILD_SRC] } },
    script: async (sess) => {
      // app-server 的子进程在跑一个长命令；记下整棵树的进程号。这一轮不结束。
      pids = await new Promise<TreePids>((resolve) => {
        let buf = "";
        sess.child.onStdout((c) => {
          buf += c;
          const m = /PIDS (\{.*\})\n/.exec(buf);
          if (m) resolve(JSON.parse(m[1]!) as TreePids);
        });
      });
      writeFileSync(join(sess.input.cwd, "half-done.txt"), "改了一半\n");
      sess.command("sleep 300", "in_progress");
    },
  });
  const sc = s;
  scriptSpawn(sc, "long");
  await sc.tell("跑一下那个很长的命令");
  await sc.until("Agent 在跑长命令", () => sc.find("agents")[0]?.status === "running" && pids !== null);

  const agent = sc.one("agents");
  const tree = pids!;
  expect(tree.self).toBe(sc.codex.session(agent.id)!.child.pid);
  for (const pid of [tree.self, tree.sh, tree.sleep, tree.daemon]) expect(alive(pid)).toBe(true);
  const proc = sc.one("processes", { ownerKind: "agent", agentId: agent.id });
  expect(proc.status).toBe("running");
  expect(proc.pid).toBe(tree.self);

  await sc.run("user", { type: "agent.stop", payload: { agentId: agent.id, by: "user" } });
  await sc.until("Agent 已停止", () => sc.get("agents", agent.id).status === "stopped");

  // 整棵树都结束了：app-server、它的子进程、孙进程，以及另开会话、脱离进程组的后代（D-138）。
  for (const [name, pid] of Object.entries(tree)) expect(alive(pid), `${name}（${pid}）应该已经结束`).toBe(false);
  const after = sc.get("processes", proc.id);
  expect(after.status).toBe("exited");
  expect(after.terminateReason).toBe("stop");

  // 4.5 第 4 步：进程确认结束后做一次检查点提交（OpenDots-Stop），保住已有的改动；然后才是 stopped。
  const a = sc.get("agents", agent.id);
  expect(a.stopping).toBeNull();
  const turn = sc.one("agentTurns", { agentId: agent.id });
  expect(turn.status).toBe("interrupted");
  const ws = sc.get("workspaces", a.workspaceId!);
  expect(git(ws.path, "log", "-1", "--format=%B")).toContain(`OpenDots-Stop: ${turn.id}`);
  expect(git(ws.path, "show", "--name-only", "--format=", "HEAD")).toContain("half-done.txt");
  expect(git(ws.path, "status", "--porcelain")).toBe("");

  // Dot 收到"Agent 已停止"（来源是平台）。
  const stopped = sc.one("deliveries", { kind: "agent_stopped", agentId: agent.id });
  expect(stopped.source).toBe("platform");
  expect(stopped.status).toBe("delivered");
});

test("场景 9：停止时有进行中的轮次，先调 interrupt()，不等它结束（4.5 第 2 步）", async () => {
  s = await Scenario.create({
    script: (sess) => {
      sess.command("sleep 300", "in_progress");
    },
  });
  const sc = s;
  scriptSpawn(sc, "intr");
  await sc.tell("跑一下那个很长的命令");
  await sc.until("Agent 在跑", () => sc.find("agents")[0]?.status === "running");
  const agent = sc.one("agents");
  const sess = sc.codex.session(agent.id)!;
  const turnId = agent.currentTurnId!;
  const proc = sc.one("processes", { agentId: agent.id, status: "running", pid: sess.child.pid });

  await sc.run("user", { type: "agent.stop", payload: { agentId: agent.id, by: "user" } });
  await sc.until("Agent 已停止", () => sc.get("agents", agent.id).status === "stopped");

  expect(sess.interrupts).toEqual([turnId]);
  expect(await scenarioProcessesAlive([{ ...proc, processId: proc.id }])).toEqual([false]);
});

test("场景 9：停止空闲的 Agent，没有进行中的轮次就不中断，进程照样结束", async () => {
  s = await Scenario.create({
    script: async (sess) => {
      await sess.submitReport({ summary: "做完了" });
      sess.endTurn("completed");
    },
  });
  const sc = s;
  scriptSpawn(sc, "idle");
  await sc.tell("做一件小事");
  await sc.until("Agent 交回汇报", () => sc.find("agents")[0]?.status === "completed");
  const agent = sc.one("agents");
  const sess = sc.codex.session(agent.id)!;
  const proc = sc.one("processes", { agentId: agent.id, status: "running", pid: sess.child.pid });
  expect(await scenarioProcessesAlive([{ ...proc, processId: proc.id }])).toEqual([true]);

  await sc.run("user", { type: "agent.stop", payload: { agentId: agent.id, by: "user" } });
  await sc.until("Agent 已停止", () => sc.get("agents", agent.id).status === "stopped");

  expect(sess.interrupts).toEqual([]);
  expect(await scenarioProcessesAlive([{ ...proc, processId: proc.id }])).toEqual([false]);
  expect(sc.find("processes", { agentId: agent.id }).every((p) => p.status === "exited")).toBe(true);
});

// ---------- 停止正在跑项目检查的 Agent ----------

test("场景 9：停止正在跑项目检查的 Agent，检查立即结束，不用等它跑完（D-153）", async () => {
  s = await Scenario.create({
    mockWindowsCommands: true,
    script: async (sess) => {
      writeFileSync(join(sess.input.cwd, "NOTES.md"), "# 说明\n");
      await sess.submitReport({ status: "done", summary: "加了 NOTES.md", changes: "NOTES.md" });
      // 这一轮由测试来结束：检查一开始就不能再 settle（settle 会等检查跑完）。
    },
  });
  const sc = s;
  scriptSpawn(sc, "check");
  await sc.tell("加一份说明");
  await sc.until("Agent 交了汇报", () => sc.find("agentTurns")[0]?.report !== null && sc.find("agentTurns").length === 1);
  // 检查要跑两分钟：先建标记文件，再睡。
  await approveCheck(sc, process.platform === "win32"
    ? "New-Item -ItemType File -Path '.od-check-started' -Force | Out-Null; Start-Sleep -Seconds 127"
    : "touch .od-check-started; sleep 127");
  await sc.settle();

  const agent = sc.one("agents");
  const ws = sc.get("workspaces", agent.workspaceId!);
  const sess = sc.codex.session(agent.id)!;
  sess.endTurn("completed");
  await waitFor(sc, () => sc.find("checkRuns", { kind: "check", agentId: agent.id, status: "running" }).length === 1);
  await waitFile(ws.path, ".od-check-started");
  expect(sc.get("agents", agent.id).status).toBe("finishing");

  // 各平台都验证真实检查进程存活；Linux 额外检查沙箱内的完整进程树。
  const runningCheck = sc.one("checkRuns", { kind: "check", agentId: agent.id });
  const checkProc = sc.one("processes", { ownerKind: "check_run", ownerId: runningCheck.id });
  const agentProc = sc.one("processes", { agentId: agent.id, status: "running", pid: sess.child.pid });
  const managedBefore = [agentProc, checkProc].map((p) => ({ ...p, processId: p.id }));
  expect(await scenarioProcessesAlive(managedBefore)).toEqual([true, true]);
  const before = process.platform === "linux" ? processesUnder(ws.path) : [];
  if (process.platform === "linux") {
    const checkProcs = before.filter((p) => p.pid !== sess.child.pid);
    expect(checkProcs.length, JSON.stringify(before)).toBeGreaterThan(0);
    expect(checkProcs.some((p) => p.cmd.includes("sleep 127")), JSON.stringify(before)).toBe(true);
  }

  const t0 = performance.now();
  await sc.run("user", { type: "agent.stop", payload: { agentId: agent.id, by: "user" } });
  await sc.until("Agent 已停止", () => sc.get("agents", agent.id).status === "stopped");
  const elapsed = performance.now() - t0;

  // 立即结束：远远不到检查本身要跑的 127 秒。
  expect(elapsed).toBeLessThan(20_000);
  const cr = sc.one("checkRuns", { kind: "check", agentId: agent.id });
  expect(cr.status).toBe("cancelled");
  expect(await scenarioProcessesAlive(managedBefore)).toEqual([false, false]);
  for (const p of before) expect(alive(p.pid), `${p.cmd}（${p.pid}）应该已经结束`).toBe(false);
  if (process.platform === "linux") expect(processesUnder(ws.path)).toEqual([]);
  for (const p of sc.find("processes", { agentId: agent.id })) {
    expect(p.status).toBe("exited");
    expect(p.terminateReason).toBe("stop");
  }

  // 已经交了汇报：汇报连同"检查没做完"一起投给 Dot（D-153 第 3 点）。
  const stopped = sc.one("deliveries", { kind: "agent_stopped", agentId: agent.id });
  expect(stopped.text).toContain("加了 NOTES.md");
  expect(stopped.text).toContain("检查没做完");
});
