// SPDX-License-Identifier: GPL-3.0-or-later
// 旧场景记录的 PID 被其他进程复用时，只清理原 Job，不能按裸 PID 结束无关进程。
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { CODEX_RUNTIME_ID } from "@opendots/contracts";
import { afterEach, expect, test } from "vitest";
import { Scenario, scenarioProcessesAlive } from "../src/index.ts";

let sc: Scenario | null = null;
let unrelated: ChildProcess | null = null;
afterEach(async () => {
  try {
    await sc?.close();
  } finally {
    sc = null;
    if (unrelated && unrelated.exitCode === null && unrelated.signalCode === null) {
      const closed = once(unrelated, "close");
      unrelated.kill("SIGKILL");
      await closed;
    }
    unrelated = null;
  }
});

async function recordReusedPid(): Promise<string> {
  sc = await Scenario.create();
  // 故意不把无关进程放在场景的临时目录里：关闭场景不应该影响它。
  unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 3600000)"], { stdio: "ignore", windowsHide: true });
  await once(unrelated, "spawn");
  const processId = `prc_${randomUUID()}`;
  await sc.run("process", {
    type: "process.started",
    payload: {
      processId, ownerKind: "runtime", ownerId: CODEX_RUNTIME_ID, agentId: null, generation: 0,
      pid: unrelated.pid!, startedAtOs: "2001-01-01T00:00:00.0000000Z", commandLine: "an old managed process",
      container: `job:Local\\opendots-reused-${randomUUID()}`, machineId: null,
    },
  });
  expect(sc.spawnedProcesses().map((p) => p.processId)).toContain(processId);
  return processId;
}

test.runIf(process.platform === "win32")("正常退出通知立即移除旧 PID 记录，随后关闭不会杀复用它的无关进程", async () => {
  const processId = await recordReusedPid();
  await sc!.run("process", { type: "process.exited", payload: { processId, exitCode: 0, signal: null, terminateReason: null } });
  expect(sc!.spawnedProcesses()).toEqual([]);
  await sc!.close();
  expect(() => process.kill(unrelated!.pid!, 0)).not.toThrow();
});

test.runIf(process.platform === "win32")("崩溃后的旧 Job 已不存在，即使 PID 被复用也不能结束无关进程", async () => {
  await recordReusedPid();
  await sc!.app.stop({ crash: true });
  await sc!.close();
  expect(sc!.spawnedProcesses()).toEqual([]);
  expect(() => process.kill(unrelated!.pid!, 0)).not.toThrow();
});

test.runIf(process.platform === "win32")("真实进程身份查询区分同一个活 PID 的当前创建时间和旧记录", async () => {
  sc = await Scenario.create();
  const { agentId } = await sc.dotTool<{ agentId: string }>("agent_spawn", {
    title: "保持运行", brief: "保持运行", preset: "read_only",
    workspaceId: sc.find("workspaces", { kind: "project_root" })[0]!.id,
  });
  await sc.until("假智能体进程在跑", () => sc!.get("agents", agentId).status === "running");
  const record = sc.spawnedProcesses().find((p) => p.processId === sc!.one("processes", { agentId, status: "running" }).id)!;
  expect(record).toBeDefined();
  expect(await scenarioProcessesAlive([record, { ...record, startedAtOs: "2001-01-01T00:00:00.0000000Z" }])).toEqual([true, false]);
  await sc.app.processes.terminate(record.processId, "stop");
  expect(await scenarioProcessesAlive([record])).toEqual([false]);
});
