// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 12（9.4，D-152）之一：两个并行分支冲突，冲突预检（检查点提交之后）发现并提醒 Dot；有冲突的分支请求合并时不合并。
// 另一半（检查通过才合并、检查失败不合并）在 s12-merge-check.test.ts。
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { Workspace } from "@opendots/contracts";
import { Scenario, type TurnScript, allText, fauxAssistantMessage, fauxToolCall, git, lastToolResult } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

// ---------- 本文件用的小工具 ----------

/** Agent 每一轮要做的事：写哪些文件（null 表示删掉）。按工作目录排队，一轮取一条。 */
interface Job {
  files: Record<string, string | null>;
  summary?: string;
}

function world(): { jobs: Map<string, Job[]>; script: TurnScript } {
  const jobs = new Map<string, Job[]>();
  const script: TurnScript = async (sess) => {
    const job = jobs.get(sess.input.cwd)?.shift();
    for (const [p, text] of Object.entries(job?.files ?? {})) {
      const abs = join(sess.input.cwd, p);
      if (text === null) rmSync(abs, { force: true });
      else {
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, text);
      }
    }
    sess.message("改好了");
    await sess.submitReport({ status: "done", summary: job?.summary ?? "改好了", changes: Object.keys(job?.files ?? {}).join(", ") });
    sess.endTurn("completed");
  };
  return { jobs, script };
}

/** 让 Dot 调一次工具（系统停下来时调用），返回工具结果。 */
async function dotTool<T = Record<string, unknown>>(sc: Scenario, tool: string, args: Parameters<typeof fauxToolCall>[1]): Promise<T> {
  let got: T | null = null;
  sc.model.script(fauxAssistantMessage(fauxToolCall(tool, args)), (ctx) => {
    got = lastToolResult<T>(ctx, tool);
    return fauxAssistantMessage("好的。");
  });
  await sc.tell(`请调用 ${tool}`);
  await sc.settle();
  if (got === null) throw new Error(`${tool} 没有返回结果`);
  return got;
}

async function openWorktree(sc: Scenario, shortName: string): Promise<Workspace> {
  const r = await dotTool<{ workspaceId: string }>(sc, "workspace_request", { projectId: sc.projectId, kind: "worktree", shortName });
  expect(r.workspaceId).toBeTruthy();
  await sc.until(`worktree ${shortName} 建好`, () => sc.get("workspaces", r.workspaceId).status === "ready");
  const ws = sc.get("workspaces", r.workspaceId);
  expect(ws.branch).toBeTruthy();
  return ws;
}

/** 在工作区里派一个 Agent 干一轮（job 先排进队列），等这一轮收尾完。 */
async function work(sc: Scenario, jobs: Map<string, Job[]>, ws: Workspace, title: string, job: Job): Promise<string> {
  jobs.set(ws.path, [...(jobs.get(ws.path) ?? []), job]);
  const r = await dotTool<{ agentId: string }>(sc, "agent_spawn", {
    title,
    brief: `${title}。完成后用 submit_report 汇报。`,
    workspaceId: ws.id,
    preset: "workspace_write",
  });
  expect(r.agentId).toBeTruthy();
  await sc.until(`${title} 这一轮收尾完`, () => sc.get("agents", r.agentId).status === "completed");
  return r.agentId;
}

/** 给已经干完一轮的 Agent 再发一条消息，让它再干一轮。 */
async function workAgain(sc: Scenario, jobs: Map<string, Job[]>, agentId: string, job: Job): Promise<void> {
  const a = sc.get("agents", agentId);
  const ws = sc.get("workspaces", a.workspaceId!);
  jobs.set(ws.path, [...(jobs.get(ws.path) ?? []), job]);
  const before = sc.find("agentTurns", { agentId }).length;
  await dotTool(sc, "agent_send", { agentId, text: "再改一处" });
  await sc.until("下一轮收尾完", () => sc.find("agentTurns", { agentId }).length === before + 1 && sc.get("agents", agentId).status === "completed");
}

function mergeDeliveries(sc: Scenario, mergeId: string) {
  return sc.deliveries().filter((d) => d.attrs.merge === mergeId);
}

const ACTIVE: readonly string[] = ["queued", "preparing", "checking", "applying"];

const head = (sc: Scenario, ref = "main") => git(sc.repo, "rev-parse", `refs/heads/${ref}`);

// ---------- 冲突预检 ----------

test("场景 12：两个并行分支改了同一行，冲突预检发现并提醒 Dot，同样的冲突不重复提醒；有冲突的分支不合并", async () => {
  const w = world();
  s = await Scenario.create({ script: w.script, files: { "README.md": "# demo\n", "shared.txt": "颜色：白\n" } });
  const sc = s;

  const wsA = await openWorktree(sc, "red");
  const wsB = await openWorktree(sc, "blue");
  expect(wsA.branch).not.toBe(wsB.branch);

  const agentA = await work(sc, w.jobs, wsA, "改成红色", { files: { "shared.txt": "颜色：红\n" } });
  // 只有一个分支有新提交，和另一个分支、和目标分支都合得上：还没有冲突提醒。
  expect(sc.deliveries({ kind: "conflict_warning" })).toHaveLength(0);

  const agentB = await work(sc, w.jobs, wsB, "改成蓝色", { files: { "shared.txt": "颜色：蓝\n" } });
  expect(sc.one("agentTurns", { agentId: agentB }).checkpointCommit).toMatch(/^[0-9a-f]{40}$/);

  // 检查点提交之后做了冲突预检：投递给 Dot，列出冲突的分支对和文件。
  const warnings = sc.deliveries({ kind: "conflict_warning" });
  expect(warnings).toHaveLength(1);
  expect(warnings[0]!.source).toBe("platform");
  expect(warnings[0]!.text).toContain(wsA.branch!);
  expect(warnings[0]!.text).toContain(wsB.branch!);
  expect(warnings[0]!.text).toContain("shared.txt");
  const recorded = sc.events("conflict_check.recorded");
  expect(recorded).toHaveLength(1);
  const conflicts = (recorded[0]!.payload as { conflicts: { branchA: string; branchB: string; files: string[] }[] }).conflicts;
  expect(conflicts).toHaveLength(1);
  expect([conflicts[0]!.branchA, conflicts[0]!.branchB].sort()).toEqual([wsA.branch!, wsB.branch!].sort());
  expect(conflicts[0]!.files).toEqual(["shared.txt"]);
  // Dot 真的看到了这条提醒。
  expect(sc.model.requests.map(allText).join("\n")).toContain("冲突预检");
  // 只读：没有碰任何工作目录，项目目录也没动。
  expect(git(sc.repo, "status", "--porcelain")).toBe("");
  expect(git(wsA.path, "status", "--porcelain")).toBe("");
  expect(git(wsB.path, "status", "--porcelain")).toBe("");

  // A 分支又提交了一次（改别的文件），预检照样跑，冲突还是同一对分支、同一个文件：不再提醒。
  const turnsBefore = sc.find("agentTurns", {}).length;
  await workAgain(sc, w.jobs, agentA, { files: { "notes.txt": "备注\n" } });
  expect(sc.find("agentTurns", {}).length).toBe(turnsBefore + 1);
  expect(sc.find("agentTurns", { agentId: agentA }).every((t) => t.checkpointCommit)).toBe(true);
  expect(sc.deliveries({ kind: "conflict_warning" })).toHaveLength(1);
  expect(sc.events("conflict_check.recorded")).toHaveLength(1);

  // 先合并 A：没有冲突、没有检查命令，直接合并。
  const m1 = await dotTool<{ mergeId: string }>(sc, "branch_merge", { projectId: sc.projectId, sourceBranch: wsA.branch! });
  await sc.until("A 合并完", () => sc.get("merges", m1.mergeId).status === "merged");
  const mainAfterA = head(sc);
  expect(git(sc.repo, "show", "HEAD:shared.txt")).toBe("颜色：红");

  // 再合并 B：和合并后的 main 冲突，以 conflicted 结束，投"合并冲突"，列出冲突文件；目标分支不动。
  const m2 = await dotTool<{ mergeId: string }>(sc, "branch_merge", { projectId: sc.projectId, sourceBranch: wsB.branch! });
  await sc.until("B 的合并结束", () => !ACTIVE.includes(sc.get("merges", m2.mergeId).status));
  const merge2 = sc.get("merges", m2.mergeId);
  expect(merge2.status).toBe("conflicted");
  expect(merge2.conflictFiles).toEqual(["shared.txt"]);
  expect(merge2.mergeCommit).toBeNull();
  expect(head(sc)).toBe(mainAfterA);
  expect(git(sc.repo, "status", "--porcelain")).toBe("");
  expect(git(sc.repo, "show", "HEAD:shared.txt")).toBe("颜色：红");
  const dl = mergeDeliveries(sc, m2.mergeId);
  expect(dl.map((d) => d.kind)).toEqual(["merge_conflict"]);
  expect(dl[0]!.text).toContain("shared.txt");
  expect(sc.model.requests.map(allText).join("\n")).toContain("合并有冲突");

  // B 又提交了一次：预检也比对活动分支和目标分支。B ↔ main 是新的冲突，提醒一次；A ↔ B 已经提醒过，不再重复。
  await workAgain(sc, w.jobs, agentB, { files: { "b-notes.txt": "备注\n" } });
  const all = sc.deliveries({ kind: "conflict_warning" });
  expect(all).toHaveLength(2);
  expect(all[1]!.text).toContain(wsB.branch!);
  expect(all[1]!.text).toContain("main");
  expect(all[1]!.text).toContain("shared.txt");
  expect(all[1]!.text).not.toContain(wsA.branch!);
}, 180_000);
