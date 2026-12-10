// SPDX-License-Identifier: GPL-3.0-or-later
// Windows 编排覆盖显式使用无隔离假命令 runner；真实沙箱隔离由专用场景验证。
// 场景 1（9.4）：你交代一件事 → Dot 登记任务单 → 派 Codex Agent → 一轮结束 → 检查点提交 → 改动范围检查
// → 项目检查（在沙箱里）→ Dot 交回结果。
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { Scenario, allText, fauxAssistantMessage, fauxToolCall, git, lastToolResult } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

async function approveCheck(sc: Scenario, commandLine: string): Promise<void> {
  await sc.run("user", { type: "command_config.propose", payload: { projectId: sc.projectId, kind: "check", name: "test", commandLine } });
  const req = sc.find("requests", { kind: "command_config_approval", status: "pending" })[0]!;
  await sc.run("user", { type: "request.respond", payload: { requestId: req.id, by: "user", optionId: "approve", text: null } });
}

test("场景 1：交代一件事，Dot 派 Agent，检查通过后交回结果", async () => {
  s = await Scenario.create({ mockWindowsCommands: true,
    script: async (sess, turn) => {
      // Agent 在 worktree 里改文件、跑一条命令、交汇报、结束这一轮。
      writeFileSync(join(sess.input.cwd, "NOTES.md"), "# 说明\n加了一行说明。\n");
      sess.command("cat NOTES.md", "completed", "# 说明\n");
      sess.message(`改好了：${turn.text.slice(0, 10)}`);
      await sess.submitReport({ status: "done", summary: "加了 NOTES.md", changes: "NOTES.md" });
      sess.endTurn("completed");
    },
  });
  const sc = s;
  await approveCheck(sc, (process.platform === "win32" ? "if (-not (Test-Path NOTES.md)) { exit 1 }" : "test -f NOTES.md"));

  sc.model.script(
    fauxAssistantMessage(fauxToolCall("work_order_open", { title: "加说明", description: "在仓库里加一份说明" })),
    fauxAssistantMessage(fauxToolCall("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName: "notes" })),
    (ctx) =>
      fauxAssistantMessage(
        fauxToolCall("agent_spawn", {
          title: "写说明",
          brief: "在仓库根目录加 NOTES.md，写一句说明。完成后用 submit_report 汇报。",
          workspaceId: lastToolResult<{ workspaceId: string }>(ctx, "workspace_request").workspaceId,
          workOrderId: sc.find("workOrders")[0]!.id,
          preset: "workspace_write",
          changeScope: ["NOTES.md"],
        }),
      ),
    fauxAssistantMessage("已经派 Agent 去写说明了，好了告诉你。"),
  );
  // 汇报和检查结果到了之后：把任务单标为完成，告诉你结果。脚本用完后每次唤醒都走这里。
  let closed = false;
  sc.model.fallback = (ctx) => {
    if (closed || !allText(ctx).includes("项目检查：passed")) return fauxAssistantMessage("好的。");
    closed = true;
    return fauxAssistantMessage(fauxToolCall("work_order_update", { workOrderId: sc.find("workOrders")[0]!.id, status: "completed", result: "NOTES.md 已加上，检查通过" }));
  };
  await sc.tell("帮我在仓库里加一份说明");
  await sc.until("任务单完成", () => sc.find("workOrders")[0]?.status === "completed");

  const wo = sc.one("workOrders");
  expect(wo.title).toBe("加说明");
  const agent = sc.one("agents");
  expect(agent.workOrderId).toBe(wo.id);
  const ws = sc.get("workspaces", agent.workspaceId!);
  expect(ws.kind).toBe("worktree");
  expect(ws.status).toBe("ready");

  // 一轮结束：检查点提交、改动范围检查、项目检查（沙箱里）。
  const turn = sc.one("agentTurns", { agentId: agent.id });
  expect(turn.status).toBe("completed");
  expect(turn.report?.summary).toBe("加了 NOTES.md");
  expect(turn.checkpointCommit).toMatch(/^[0-9a-f]{40}$/);
  expect(git(ws.path, "show", "--name-only", "--format=", turn.checkpointCommit!)).toContain("NOTES.md");
  expect(readFileSync(join(ws.path, "NOTES.md"), "utf8")).toContain("说明");
  expect(turn.scope?.outOfScope).toEqual([]);
  const check = sc.one("checkRuns", { kind: "check", agentId: agent.id });
  expect(check.status).toBe("passed");

  // Dot 收到汇报（来源是 agent）和检查结果（来源是平台），交回结果。
  const report = sc.deliveries({ kind: "agent_report" });
  expect(report).toHaveLength(1);
  expect(report[0]!.source).toBe("agent");
  expect(report[0]!.status).toBe("delivered");
  const checkMsg = sc.one("deliveries", { kind: "check_result" });
  expect(checkMsg.source).toBe("platform");
  expect(checkMsg.text).toContain("passed");
  const seen = sc.model.requests.map(allText).join("\n");
  expect(seen).toContain("加了 NOTES.md");
  expect(seen).toContain("项目检查：passed");
  expect(sc.get("workOrders", wo.id).status).toBe("completed");
  expect(sc.get("workOrders", wo.id).result).toBe("NOTES.md 已加上，检查通过");

  // 项目目录本身没被动过。
  expect(git(sc.repo, "status", "--porcelain")).toBe("");
});
