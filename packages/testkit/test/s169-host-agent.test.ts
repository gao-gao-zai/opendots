// SPDX-License-Identifier: GPL-3.0-or-later
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { Scenario } from "../src/index.ts";

let scenario: Scenario | null = null;
afterEach(async () => { await scenario?.close(); scenario = null; });

test("零项目电脑查询通过真实总线/目录/执行器汇报，既不创建工作区也不运行项目收尾", async () => {
  scenario = await Scenario.create({ bare: true, script: async (session) => {
    expect(session.input.executionKind).toBe("host");
    expect(existsSync(join(session.input.cwd, ".git"))).toBe(false);
    session.message("查询完成：这是离线假驱动的容量结果。");
    await session.submitReport({ status: "done", summary: "已查询磁盘容量（离线场景数据）", changes: "未修改文件" });
    session.endTurn("completed");
  } });
  const sc = scenario;
  const { agentId } = await sc.run("user", { type: "agent.create", payload: { target: { kind: "host" }, title: "查询容量", brief: "查询容量并汇报", preset: "read_only" } }) as { agentId: string };
  await sc.until("电脑查询收尾完成", () => sc.get("agents", agentId).status === "completed");
  const agent = sc.get("agents", agentId);
  expect(agent).toMatchObject({ executionKind: "host", workspaceId: null, hostEnvironment: { generation: 1, state: "ready" }, nativeThreadEnvironmentGeneration: 1, startCommit: null });
  expect(sc.find("projects")).toEqual([]);
  expect(sc.find("workspaces")).toEqual([]);
  expect(sc.find("checkRuns")).toEqual([]);
  expect(sc.one("agentTurns").checkpointCommit).toBeNull();
  expect(sc.one("agentTurns").report?.summary).toContain("已查询磁盘容量");
  expect(sc.codex.sessions[0]?.input.developerInstructions).not.toContain("平台会在每一轮结束后替你做检查点提交");
});

test("电脑任务归档保留产物，显式清理后重开新代环境不恢复已失效的原生线程", async () => {
  scenario = await Scenario.create({ bare: true, script: async (session) => {
    const output = session.input.writeRoots?.find((p) => p.endsWith("output"));
    if (!output) throw new Error("缺少电脑任务输出根");
    writeFileSync(join(output, "result.csv"), "name,value\nexample,1\n");
    await session.submitReport({ status: "done", summary: "已生成 CSV", changes: "output/result.csv" });
    session.endTurn("completed");
  } });
  const sc = scenario;
  const { agentId } = await sc.run("user", { type: "agent.create", payload: { target: { kind: "host" }, title: "生成 CSV", brief: "在输出目录生成 CSV", preset: "workspace_write" } }) as { agentId: string };
  await sc.until("生成文件", () => sc.get("agents", agentId).status === "completed");
  const first = sc.codex.sessions[0]!;
  const output = first.input.writeRoots!.find((p) => p.endsWith("output"))!;
  const resultFile = join(output, "result.csv");
  expect(readFileSync(resultFile, "utf8")).toContain("example,1");
  await sc.run("user", { type: "agent.archive", payload: { agentId } });
  await sc.until("归档完成", () => sc.get("agents", agentId).status === "archived" && !sc.get("agents", agentId).archivePending);
  expect(existsSync(resultFile)).toBe(true);
  await sc.run("user", { type: "agent.environment.clean", payload: { agentId } });
  await sc.until("显式清理完成", () => sc.get("agents", agentId).hostEnvironment?.state === "cleaned");
  expect(existsSync(resultFile)).toBe(false);
  await sc.run("user", { type: "agent.reopen", payload: { agentId } });
  await sc.until("新环境准备完成", () => sc.get("agents", agentId).hostEnvironment?.state === "ready");
  expect(sc.get("agents", agentId)).toMatchObject({ hostEnvironment: { generation: 2, state: "ready" }, nativeThreadId: null, nativeThreadEnvironmentGeneration: null });
  expect(sc.codex.sessions).toHaveLength(1);
});

test("无绑定项目的专业Dot通过当前工具派电脑任务并收到原有汇报投递", async () => {
  scenario = await Scenario.create({ bare: true, script: async (session) => {
    await session.submitReport({ status: "done", summary: "只读电脑查询完成", changes: "未修改文件" });
    session.endTurn("completed");
  } });
  const sc = scenario;
  const { dotId } = await sc.run("user", { type: "dot.create", payload: { name: "电脑助手", charter: "负责电脑查询", projectIds: [], allowHostAgents: true, permissionCeiling: "read_only", model: { provider: "faux", modelId: "faux-1" } } }) as { dotId: string };
  await sc.until("专业Dot会话准备完成", () => !sc.get("dots", dotId).rotating);
  const sessionId = sc.get("dots", dotId).currentSessionId!;
  expect(sc.get("dotSessions", sessionId).toolsetVersion).toBe(7);
  const spawned = await sc.dotTool<{ agentId: string }>("agent_spawn", { target: { kind: "host" }, title: "电脑查询", brief: "查询并汇报", preset: "read_only" }, { dotId });
  await sc.until("专业Dot收到电脑任务汇报", () => sc.find("deliveries", { dotId, kind: "agent_report" }).some((d) => d.status === "delivered"));
  expect(sc.get("agents", spawned.agentId)).toMatchObject({ dotId, executionKind: "host", workspaceId: null, status: "completed" });
  expect(sc.find("projects")).toEqual([]);
  expect(sc.find("workspaces")).toEqual([]);
});
