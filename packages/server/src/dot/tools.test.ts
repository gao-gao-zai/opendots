// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { ChiefDotTools, CommandBody, SpecialistDotTools, SpecialistDotToolsV1, SpecialistDotToolsV5, dotToolJsonSchemasV1 } from "@opendots/contracts";
import { z } from "zod";
import { isDocPath, sourceFilesRead } from "./glob.ts";
import { MEMO_TOOLS, MUTATING_TOOLS, buildAgentTools, formatCommandResult, isDotTool, isMutatingTool, parseToolParams, toolCommand } from "./tools.ts";
import { DEFAULT_DOC_RULES } from "@opendots/contracts";

describe("工具对应的命令（3.6）", () => {
  test("V5全部冻结工具Schema与无项目支持前逐字节相同，V6派发保留显式host目标", () => {
    const snapshot = Object.entries(SpecialistDotToolsV5).map(([name, value]) => ({ name, description: value.description, parameters: z.toJSONSchema(value.parameters, { target: "draft-7" }) }));
    expect(createHash("sha256").update(JSON.stringify(snapshot)).digest("hex")).toBe("7edd0498d77c775992a9cb9ec6e3d67a033efd5bee62036ba20fd751cc18ed5e");
    expect(toolCommand("agent_spawn", "dot_1", { title: "查盘", brief: "查询磁盘容量", preset: "read_only", target: { kind: "host" } })).toMatchObject({ type: "agent.spawn", payload: { target: { kind: "host" } } });
  });
  test("每个改状态的工具都生成一条合法的命令", () => {
    const samples: Record<(typeof MUTATING_TOOLS)[number], unknown> = {
      agent_spawn: { title: "t", brief: "b", workspaceId: "ws_1", preset: "read_only" },
      agent_send: { agentId: "ag_1", text: "继续" },
      agent_stop: { agentId: "ag_1" },
      agent_answer: { requestId: "req_1", answer: "用方案 A" },
      workspace_request: { projectId: "prj_1", kind: "worktree", reason: "并行开发" },
      work_order_open: { title: "做个功能", plan: [{ title: "第一步" }] },
      work_order_update: { workOrderId: "wo_1", progress: "一半了" },
      plan_update: { workOrderId: "wo_1", steps: [{ id: "s1", title: "第一步", status: "done" }] },
      branch_merge: { projectId: "prj_1", sourceBranch: "feat/x" },
      ask_user: { question: "要合并吗？", options: ["要", "不要"] },
      dot_send: { toDotId: "dot_2", kind: "help", title: "求助", body: "帮我看看" },
      info_search: { mode: "web", question: "查一下" },
      work_order_create: { toDotId: "dot_2", title: "t", description: "d", acceptanceCriteria: "a" },
      work_order_cancel: { workOrderId: "wo_1", reason: "不做了" },
      dot_propose: { name: "新 Dot", charter: "负责 X", reason: "没人管 X" },
      memory_create: { type: "fact", title: "t", description: "d", body: "b", reason: "r" },
      memory_update: { memoryId: "mem_1", body: "新正文", reason: "r" },
      memory_delete: { memoryId: "mem_1", reason: "r" },
      user_profile_update: { body: "档案", reason: "r" },
      schedule_request: { action: "create", title: "每天看一眼", instruction: "看看 CI", schedule: { kind: "daily", times: ["09:00"] }, reason: "r" },
      workflow_propose: { workOrderId: "wo_1", workspaceId: "ws_1", plan: { title: "设计与实现", rationale: "跨模块改动", design: { runtimeId: "rt:claude", model: "opus", preset: "read_only" }, implementation: { runtimeId: "rt:codex", model: "sol", preset: "workspace_write" }, limits: {} } },
      workflow_advance: { workflowId: "wf_1", action: "start_design", operationKey: "design:1" },
      workflow_cancel: { workflowId: "wf_1", reason: "用户取消" },
    };
    for (const name of MUTATING_TOOLS) {
      const body = toolCommand(name, "dot_1", samples[name]);
      const parsed = CommandBody.safeParse(body);
      expect(parsed.success, `${name}: ${parsed.success ? "" : JSON.stringify(parsed.error.issues)}`).toBe(true);
    }
  });

  test("可选参数按命令的默认值补齐", () => {
    expect(toolCommand("agent_spawn", "dot_1", { title: "t", brief: "b", workspaceId: "ws_1", preset: "workspace_write" })).toEqual({
      type: "agent.spawn",
      payload: {
        dotId: "dot_1",
        workOrderId: null,
        workspaceId: "ws_1",
        title: "t",
        brief: "b",
        preset: "workspace_write",
        network: false,
        model: null,
        reasoningEffort: null,
        changeScope: null,
        allowSharedWrite: false,
        dedupeKey: null,
      },
    });
    expect(toolCommand("agent_send", "dot_1", { agentId: "ag_1", text: "x" })).toEqual({
      type: "agent.message.send",
      payload: { agentId: "ag_1", text: "x", mode: "queue", from: "dot" },
    });
  });

  test("agent_spawn 的 agent 参数（工具集第 4 版）：按名字选外部智能体，写成 runtimeName；空串当没写；能选每步审批", () => {
    const base = { title: "t", brief: "b", workspaceId: "ws_1" };
    expect(toolCommand("agent_spawn", "dot_1", { ...base, preset: "ask", agent: "claude" }).payload).toMatchObject({ preset: "ask", runtimeName: "claude" });
    expect(toolCommand("agent_spawn", "dot_1", { ...base, preset: "read_only", agent: " " }).payload).not.toHaveProperty("runtimeName");
    // 第 1～3 版冻结的参数不变：没有 agent，也不能选 ask。
    const v1 = SpecialistDotToolsV1.agent_spawn.parameters;
    expect(v1.safeParse({ ...base, preset: "ask" }).success).toBe(false);
    expect(Object.keys(v1.shape)).not.toContain("agent");
  });

  test("agent_answer：cancel 撤销请求；没有回答内容时报错", () => {
    expect(toolCommand("agent_answer", "dot_1", { requestId: "req_1", cancel: true })).toEqual({
      type: "request.cancel",
      payload: { requestId: "req_1", dotId: "dot_1" },
    });
    expect(() => toolCommand("agent_answer", "dot_1", { requestId: "req_1" })).toThrow(/answer/);
    // 工具集第 4 版写明几个问题按 q0、q1… 编号分别回答（m4-spec 5.7）；第 1～3 版的说明不变。
    expect(SpecialistDotTools.agent_answer.description).toContain("q0: 中文\\nq1: README.md, CHANGELOG.md");
    expect(SpecialistDotToolsV1.agent_answer.description).toBe("回答 Agent 的提问；cancel 为 true 时撤销一条过时的提问。不能批审批。");
    expect(toolCommand("agent_answer", "dot_1", { requestId: "req_1", answer: "q0: 中文\nq1: 都要" }).payload).toEqual({
      requestId: "req_1",
      by: "dot",
      optionId: null,
      text: "q0: 中文\nq1: 都要",
    });
  });

  test("参数不对时抛出中文说明", () => {
    expect(() => toolCommand("agent_stop", "dot_1", {})).toThrow(/参数不对：agentId/);
  });

  test("工具分类和结果写法", () => {
    expect(isMutatingTool("agent_spawn")).toBe(true);
    expect(isMutatingTool("agent_list")).toBe(false);
    expect(isDotTool("specialist", "agent_list")).toBe(true);
    expect(isDotTool("specialist", "toString")).toBe(false);
    expect(isDotTool("chief", "toString")).toBe(false);
    expect(isDotTool("chief", "agent_spawn")).toBe(false);
    // 里程碑 2：查询工具和改状态的工具分属两种身份，每个都至少在一张表里（m2-spec 3.2）。
    for (const n of MEMO_TOOLS) expect(isDotTool("specialist", n) || isDotTool("chief", n)).toBe(true);
    for (const n of MUTATING_TOOLS) expect(Object.hasOwn(SpecialistDotTools, n) || Object.hasOwn(ChiefDotTools, n)).toBe(true);
    expect(formatCommandResult({ agentId: "ag_1" })).toBe('{"agentId":"ag_1"}');
    expect(formatCommandResult(null)).toBe('{"ok":true}');
  });

  test("按会话里存下的工具集生成 pi 工具", async () => {
    const defs = dotToolJsonSchemasV1();
    const calls: unknown[] = [];
    const tools = buildAgentTools(defs, async (name, id, params) => {
      calls.push([name, id, params]);
      return "结果";
    });
    expect(tools.map((t) => t.name)).toEqual(defs.map((d) => d.name));
    const r = await tools[0]!.execute("call_1", { a: 1 });
    expect(r.content).toEqual([{ type: "text", text: "结果" }]);
    expect(calls).toEqual([[defs[0]!.name, "call_1", { a: 1 }]]);
  });
});

describe("工具集和参数解析带身份（m2-spec 3.1、3.6、第 10 节第 0 步）", () => {
  test("V1 工具集和 M1 逐字节相同（M1 留下的会话、第 0 步新开的会话都用它）", () => {
    // M1 的 dotToolJsonSchemas() 输出的 JSON 的 SHA-256（第 0 步开工前从 M1 的代码算出）。
    const json = JSON.stringify(dotToolJsonSchemasV1());
    expect(createHash("sha256").update(json).digest("hex")).toBe("b7d11b467e23b4e3729d6ff6c257d3552c7191c531e27536501d248d99c27a2a");
  });

  test("parseToolParams 按身份查工具表", () => {
    expect(parseToolParams("specialist", "agent_stop", { agentId: "ag_1" })).toEqual({ agentId: "ag_1" });
    expect(parseToolParams("chief", "ask_user", { question: "q" })).toEqual({ question: "q" });
    // 总 Dot 没有 agent_spawn：类型上不让写，运行时也报"没有工具"。
    expect(() => parseToolParams("chief", "agent_spawn" as never, { title: "t" })).toThrow(/没有工具 agent_spawn/);
    expect(() => parseToolParams("specialist", "toString" as never, {})).toThrow(/没有工具/);
    // 旧的调法（不带新参数）照样能过。
    expect(parseToolParams("specialist", "work_order_update", { workOrderId: "wo_1", status: "completed", result: "好了" })).toEqual({
      workOrderId: "wo_1",
      status: "completed",
      result: "好了",
    });
  });
});

describe("文档规则和源码过滤（D-99、D-147）", () => {
  test("isDocPath", () => {
    const rules = DEFAULT_DOC_RULES;
    expect(isDocPath(rules, "README.md")).toBe(true);
    expect(isDocPath(rules, "src/notes.md")).toBe(true);
    expect(isDocPath(rules, "docs/api/a.ts")).toBe(true);
    expect(isDocPath(rules, "./docs/x.json")).toBe(true);
    expect(isDocPath(rules, "src/docs/a.ts")).toBe(false);
    expect(isDocPath(rules, "src/index.ts")).toBe(false);
    expect(isDocPath(["src/**/*.md"], "src/a/b/c.md")).toBe(true);
    expect(isDocPath(["src/*.md"], "src/a/c.md")).toBe(false);
  });

  test("sourceFilesRead", () => {
    const rules = DEFAULT_DOC_RULES;
    expect(sourceFilesRead("/bin/bash -lc 'sed -n 1,80p src/a.ts'", rules)).toEqual(["src/a.ts"]);
    expect(sourceFilesRead("cat README.md docs/x.ts", rules)).toEqual([]);
    expect(sourceFilesRead("rg -n foo src/b.ts | head -20", rules)).toEqual(["src/b.ts"]);
    expect(sourceFilesRead("git diff", rules)).toEqual(["(git diff)"]);
    expect(sourceFilesRead("git diff --stat", rules)).toEqual([]);
    expect(sourceFilesRead("git show HEAD -- src/c.ts", rules)).toEqual(["src/c.ts"]);
    expect(sourceFilesRead("pnpm test", rules)).toEqual([]);
    expect(sourceFilesRead("ls -la src", rules)).toEqual([]);
  });
});
