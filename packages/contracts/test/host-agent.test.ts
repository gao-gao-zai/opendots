// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { AgentCapabilities, AgentTarget, CommandBody, HostEnvironment, Settings, SpecialistDotTools, SpecialistDotToolsV5, effectQueueKey } from "../src/index.ts";

const task = { title: "查询磁盘容量", brief: "查询 C 盘总容量和可用空间", preset: "read_only" };

describe("电脑任务契约", () => {
  it("显式目标与旧工作区格式都可用，缺少目标/冲突输入不能变成电脑任务", () => {
    for (const type of ["agent.create", "agent.spawn"] as const) {
      const base = type === "agent.spawn" ? { ...task, dotId: "dot_1" } : task;
      for (const target of [{ kind: "host" }, { kind: "workspace", workspaceId: "ws_1" }]) {
        expect(CommandBody.safeParse({ type, payload: { ...base, target } }).success).toBe(true);
      }
      expect(CommandBody.safeParse({ type, payload: { ...base, workspaceId: "ws_1" } }).success).toBe(true);
      for (const fields of [{}, { workspaceId: "" }, { target: { kind: "host" }, workspaceId: "ws_1" }, { target: { kind: "host", workspaceId: "ws_1" } }]) {
        expect(CommandBody.safeParse({ type, payload: { ...base, ...fields } }).success).toBe(false);
      }
    }
  });

  it("V6能派电脑任务，V5仍要求已有工作区", () => {
    expect(SpecialistDotTools.agent_spawn.parameters.safeParse({ ...task, target: { kind: "host" } }).success).toBe(true);
    expect(SpecialistDotToolsV5.agent_spawn.parameters.safeParse({ ...task, target: { kind: "host" } }).success).toBe(false);
  });

  it("目标和环境必须合法，目录效果沿用Agent串行队列，默认电脑并发为1", () => {
    expect(AgentTarget.safeParse({ kind: "host", cwd: "C:\\" }).success).toBe(false);
    expect(HostEnvironment.safeParse({ generation: 0, state: "ready" }).success).toBe(false);
    expect(HostEnvironment.parse({ generation: 1, state: "preparing" })).toEqual({ generation: 1, state: "preparing", error: null });
    expect(effectQueueKey({ type: "agent.environment.prepare", payload: { agentId: "ag_1", environmentGeneration: 1 } }, "eff_1")).toBe("agent:ag_1");
    expect(effectQueueKey({ type: "agent.environment.clean", payload: { agentId: "ag_1", environmentGeneration: 1 } }, "eff_2")).toBe("agent:ag_1");
    expect(Settings.parse({}).maxConcurrentHostAgents).toBe(1);
    expect(AgentCapabilities.shape.execution.parse(undefined)).toEqual({ hostReadOnly: false, hostWorkspaceWrite: false, hostFullAccess: false });
  });
});
