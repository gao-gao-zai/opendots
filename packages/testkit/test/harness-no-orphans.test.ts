// SPDX-License-Identifier: GPL-3.0-or-later
// 场景外壳不留孤儿进程（m5 G 块）：模拟崩溃（`stop({crash: true})`、`restart({crash: true})`）故意不结束子进程，
// 以前场景 close 以后它们一直活着（父进程变成 1，机器上攒过两百多个）。现在 close 把这次场景记下的、还活着的进程都结束掉。
// 按场景记下的 pid 和启动时间查（scenarioProcessAlive），不按命令行搜。
// 另外：假智能体的子进程看父进程，测试进程没了（工具超时杀掉 vitest 之类）就自己退出。
import { spawn } from "node:child_process";
import { afterEach, expect, test } from "vitest";
import {
  FAKE_CHILD_SRC,
  Scenario,
  fauxAssistantMessage,
  fauxToolCall,
  lastToolResult,
  processStartTicks,
  scenarioProcessAlive,
  type ScenarioProcess,
  type TurnScript,
} from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

/** Dot 申请一个 worktree，派一个工作区可写的 Agent（假 Codex 的这一轮一直不结束）。 */
async function spawnLongAgent(sc: Scenario, title: string): Promise<string> {
  sc.model.script(
    fauxAssistantMessage(fauxToolCall("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName: title })),
    (ctx) =>
      fauxAssistantMessage(
        fauxToolCall("agent_spawn", {
          title,
          brief: "在仓库里跑一个很长的命令。完成后用 submit_report 汇报。",
          workspaceId: lastToolResult<{ workspaceId: string }>(ctx, "workspace_request").workspaceId,
          preset: "workspace_write",
        }),
      ),
    fauxAssistantMessage("派出去了。"),
  );
  await sc.tell(`派一个 Agent：${title}`);
  await sc.until(`${title} 在跑`, () => sc.find("agents", { title })[0]?.status === "running");
  return sc.find("agents", { title })[0]!.id;
}

const alive = (ps: ScenarioProcess[]) => ps.filter((p) => scenarioProcessAlive(p));

test("模拟崩溃后直接 close：这次场景起的子进程都结束了", async () => {
  s = await Scenario.create({
    script: (sess) => {
      sess.command("sleep 300", "in_progress");
    },
  });
  const sc = s;
  const agentId = await spawnLongAgent(sc, "long");
  const ps = sc.spawnedProcesses();
  // 场景记下的就是平台登记的那个进程
  const rec = sc.one("processes", { agentId, status: "running" });
  expect(ps.map((p) => p.pid)).toEqual([rec.pid]);
  expect(ps[0]).toMatchObject({ processId: rec.id, startedAtOs: rec.startedAtOs, container: rec.container });

  // 模拟崩溃：平台不结束子进程（留给下一次启动的残留清理），它还活着
  await sc.app.stop({ crash: true });
  expect(alive(ps)).toHaveLength(1);

  await sc.close();
  s = null;
  expect(alive(ps)).toEqual([]);
});

test("restart({crash: true}) 以后再 close：崩溃前的、重启后起的都不留", async () => {
  const script: TurnScript = (sess) => {
    sess.command("sleep 300", "in_progress");
  };
  s = await Scenario.create({ script });
  await spawnLongAgent(s, "first");
  const before = s.spawnedProcesses();
  expect(alive(before)).toHaveLength(1);

  s = await s.restart({ crash: true, script });
  const sc = s;
  // 重启的残留清理（真代码）结束了崩溃前的那个
  expect(alive(before)).toEqual([]);
  await spawnLongAgent(sc, "second");
  // 新场景起的：second 的，加上恢复起来的 first 的（崩溃时它在跑）
  const after = sc.spawnedProcesses();
  expect(after.map((p) => p.pid)).toEqual(expect.arrayContaining(sc.find("processes", { status: "running" }).map((p) => p.pid)));
  const running = alive(after).length;
  expect(running).toBeGreaterThan(0);
  // 新场景接手后又崩溃一次：没有下一次启动来清理
  await sc.app.stop({ crash: true });
  expect(alive(after)).toHaveLength(running);

  await sc.close();
  s = null;
  expect(alive([...before, ...after])).toEqual([]);
});

test("假智能体的子进程：起它的进程没了就自己退出", async () => {
  // 中间进程起假子进程（标准输入是管道，像进程管理器那样），打印它的 pid，然后自己被杀掉
  const mid = spawn(
    process.execPath,
    ["-e", `const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(FAKE_CHILD_SRC)}], { stdio: ["pipe", "ignore", "ignore"] }); console.log(c.pid); setInterval(() => {}, 1e9);`],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  const pid = await new Promise<number>((resolve, reject) => {
    let buf = "";
    mid.stdout!.on("data", (d: Buffer) => {
      buf += String(d);
      const m = /^(\d+)\n/.exec(buf);
      if (m) resolve(Number(m[1]));
    });
    mid.once("exit", () => reject(new Error("中间进程提前退出了")));
  });
  const child: ScenarioProcess = { processId: "x", pid, startedAtOs: "", container: "" };
  const ticks = processStartTicks(pid);
  expect(scenarioProcessAlive({ ...child, ticks })).toBe(true);
  mid.kill("SIGKILL");
  await new Promise<void>((r) => mid.once("exit", () => r()));
  // 假子进程每半秒看一次父进程：等它退出（只能看 /proc，最多等 5 秒）
  const deadline = Date.now() + 5000;
  while (scenarioProcessAlive({ ...child, ticks }) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  expect(scenarioProcessAlive({ ...child, ticks })).toBe(false);
});
