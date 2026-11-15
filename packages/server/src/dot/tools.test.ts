// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, test } from "vitest";
import { CommandBody, DotTools, dotToolJsonSchemas } from "@opendots/contracts";
import { isDocPath, sourceFilesRead } from "./glob.ts";
import { MEMO_TOOLS, MUTATING_TOOLS, buildAgentTools, formatCommandResult, isDotTool, isMutatingTool, toolCommand } from "./tools.ts";
import { DEFAULT_DOC_RULES } from "@opendots/contracts";

describe("工具对应的命令（3.6）", () => {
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

  test("agent_answer：cancel 撤销请求；没有回答内容时报错", () => {
    expect(toolCommand("agent_answer", "dot_1", { requestId: "req_1", cancel: true })).toEqual({
      type: "request.cancel",
      payload: { requestId: "req_1", dotId: "dot_1" },
    });
    expect(() => toolCommand("agent_answer", "dot_1", { requestId: "req_1" })).toThrow(/answer/);
  });

  test("参数不对时抛出中文说明", () => {
    expect(() => toolCommand("agent_stop", "dot_1", {})).toThrow(/参数不对：agentId/);
  });

  test("工具分类和结果写法", () => {
    expect(isMutatingTool("agent_spawn")).toBe(true);
    expect(isMutatingTool("agent_list")).toBe(false);
    expect(isDotTool("agent_list")).toBe(true);
    expect(isDotTool("toString")).toBe(false);
    for (const n of MEMO_TOOLS) expect(isDotTool(n)).toBe(true);
    // 所有工具不是改状态的就是查询类的，都在 DotTools 里。
    for (const n of MUTATING_TOOLS) expect(Object.hasOwn(DotTools, n)).toBe(true);
    expect(formatCommandResult({ agentId: "ag_1" })).toBe('{"agentId":"ag_1"}');
    expect(formatCommandResult(null)).toBe('{"ok":true}');
  });

  test("按会话里存下的工具集生成 pi 工具", async () => {
    const defs = dotToolJsonSchemas();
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
