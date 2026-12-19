// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 18 之二（6.4、6.6 第 2 步）：每条检查命令有自己的运行时机。
// 只读 Agent 交回汇报后只跑打开了"只读 Agent 也跑"的命令（在只读沙箱里，写不了工作区）；
// 合并检查只跑打开了"合并前跑"的命令，交回汇报后跑过的只是一部分时，不拿它来跳过合并检查。
// 检查在真的 codex sandbox 里跑（不调模型）。
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { CheckRunOn } from "@opendots/contracts";
import { Scenario, git } from "../src/index.ts";
import { sandboxTestTimeout } from "./helpers/sandbox-timeout.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

/** 你提议并批准一条检查命令，带上运行时机。 */
async function approveCheck(sc: Scenario, name: string, commandLine: string, runOn: Partial<CheckRunOn>): Promise<string> {
  const r = (await sc.run("user", { type: "command_config.propose", payload: { projectId: sc.projectId, kind: "check", name, commandLine, runOn } })) as {
    commandConfigId: string;
    requestId: string;
  };
  await sc.run("user", { type: "request.respond", payload: { requestId: r.requestId, by: "user", optionId: "approve", text: null } });
  return r.commandConfigId;
}

const WRITE_PROBE = "if (echo x > probe.txt) 2>/dev/null; then echo write:ok; else echo write:denied; fi; exit 0";

// The shell write-denial probe requires the real Linux sandbox; never substitute
// an unrestricted command runner for its isolation assertions.
test.runIf(process.platform === "linux")("场景 18：只读 Agent 交回汇报后只跑「只读 Agent 也跑」的检查，在只读沙箱里写不了工作区", async () => {
  s = await Scenario.create({
    script: async (sess) => {
      sess.message("读完了");
      await sess.submitReport({ status: "done", summary: "读完了", changes: "" });
      sess.endTurn("completed");
    },
  });
  const sc = s;
  const audit = await approveCheck(sc, "audit", WRITE_PROBE, { readOnlyAgents: true });
  await approveCheck(sc, "test", "echo 不该跑", {});
  const root = sc.find("workspaces", { kind: "project_root" })[0]!;

  const spawned = await sc.dotTool<{ agentId: string }>("agent_spawn", {
    title: "读仓库",
    brief: "读一下仓库，用 submit_report 汇报。",
    workspaceId: root.id,
    preset: "read_only",
  });
  await sc.until("只读 Agent 收尾完", () => sc.get("agents", spawned.agentId).status === "completed");

  const run = sc.one("checkRuns", { kind: "check", agentId: spawned.agentId });
  expect(run.status).toBe("passed");
  expect(run.results.map((r) => r.commandConfigId)).toEqual([audit]);
  expect(run.results[0]!.outputTail).toContain("write:denied");
  expect(existsSync(join(sc.repo, "probe.txt"))).toBe(false);
  expect(sc.deliveries({ kind: "check_result" }).length).toBeGreaterThan(0);
}, sandboxTestTimeout);

test("场景 18：合并检查只跑「合并前跑」的命令；交回汇报后没跑全的，不拿来跳过合并检查", async () => {
  s = await Scenario.create({
    mockWindowsCommands: true,
    script: async (sess) => {
      writeFileSync(join(sess.input.cwd, "feature.txt"), "新功能\n");
      await sess.submitReport({ status: "done", summary: "加了 feature.txt", changes: "feature.txt" });
      sess.endTurn("completed");
    },
  });
  const sc = s;
  const both = await approveCheck(sc, "both", "echo both", {});
  const reportOnly = await approveCheck(sc, "report-only", "echo report-only", { beforeMerge: false });
  const mergeOnly = await approveCheck(sc, "merge-only", "echo merge-only", { afterReport: false });

  const ws = await sc.dotTool<{ workspaceId: string }>("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName: "feat" });
  await sc.until("worktree 建好", () => sc.get("workspaces", ws.workspaceId).status === "ready");
  const spawned = await sc.dotTool<{ agentId: string }>("agent_spawn", {
    title: "加功能",
    brief: "加 feature.txt，用 submit_report 汇报。",
    workspaceId: ws.workspaceId,
    preset: "workspace_write",
  });
  await sc.until("Agent 收尾完", () => sc.get("agents", spawned.agentId).status === "completed");

  // 交回汇报后：跑"交回汇报后跑"的两条，不跑只在合并前跑的那条。
  const check = sc.one("checkRuns", { kind: "check", agentId: spawned.agentId });
  expect(check.status).toBe("passed");
  expect(check.results.map((r) => r.commandConfigId)).toEqual([both, reportOnly]);

  // 目标分支没动过：合并树就是检查通过的树，但"merge-only"没跑过，所以照样跑合并检查。
  const branch = sc.get("workspaces", ws.workspaceId).branch!;
  const m = await sc.dotTool<{ mergeId: string }>("branch_merge", { projectId: sc.projectId, sourceBranch: branch });
  await sc.until("合并结束", () => !["queued", "preparing", "checking", "applying"].includes(sc.get("merges", m.mergeId).status));
  const merge = sc.get("merges", m.mergeId);
  expect(merge.status).toBe("merged");
  expect(git(sc.repo, "rev-parse", `${merge.mergeCommit!}^{tree}`)).toBe(git(sc.repo, "rev-parse", `${branch}^{tree}`));
  const mc = sc.get("checkRuns", merge.checkRunId!);
  expect(mc.kind).toBe("merge_check");
  expect(mc.status).toBe("passed");
  // 关掉"合并前跑"的那条不在合并检查里。
  expect(mc.results.map((r) => r.commandConfigId)).toEqual([both, mergeOnly]);
}, sandboxTestTimeout);
