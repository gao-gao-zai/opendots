// SPDX-License-Identifier: GPL-3.0-or-later
// Windows 编排覆盖显式使用无隔离假命令 runner；真实沙箱隔离由专用场景验证。
// 场景 12（9.4，D-152）之二：没有冲突的分支，在临时 worktree 里检查通过后才合并；检查失败的不合并；
// 合并结果的文件树和检查通过的提交相同时不重复检查。冲突预检在 s12-conflict-precheck.test.ts。
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { Workspace } from "@opendots/contracts";
import { Scenario, type TurnScript, allText, fauxAssistantMessage, fauxToolCall, git, lastToolResult } from "../src/index.ts";
import { sandboxTestTimeout } from "./helpers/sandbox-timeout.ts";

const mergeTestTimeout = Math.max(180_000, sandboxTestTimeout);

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

async function approveCheck(sc: Scenario, commandLine: string): Promise<void> {
  await sc.run("user", { type: "command_config.propose", payload: { projectId: sc.projectId, kind: "check", name: "test", commandLine } });
  const req = sc.find("requests", { kind: "command_config_approval", status: "pending" })[0]!;
  await sc.run("user", { type: "request.respond", payload: { requestId: req.id, by: "user", optionId: "approve", text: null } });
}

/** 某次合并依次经过的状态（从 merge.updated 事件里取，去掉连续重复的）。 */
function mergeStatuses(sc: Scenario, mergeId: string): string[] {
  const out: string[] = [];
  for (const e of sc.events("merge.updated")) {
    const m = e.payload as { id: string; status: string };
    if (m.id === mergeId && out.at(-1) !== m.status) out.push(m.status);
  }
  return out;
}

function mergeDeliveries(sc: Scenario, mergeId: string) {
  return sc.deliveries().filter((d) => d.attrs.merge === mergeId);
}

const ACTIVE: readonly string[] = ["queued", "preparing", "checking", "applying"];

const head = (sc: Scenario, ref = "main") => git(sc.repo, "rev-parse", `refs/heads/${ref}`);

function isAncestor(sc: Scenario, a: string, b: string): boolean {
  try {
    git(sc.repo, "merge-base", "--is-ancestor", a, b);
    return true;
  } catch {
    return false;
  }
}

// ---------- 合并前在临时 worktree 里检查 ----------

const CHECK = process.platform === "win32"
  ? '(Get-Location).Path; if ((Test-Path a.flag) -and (Test-Path b.flag)) { echo "a.flag 和 b.flag 不能同时存在"; exit 1 }'
  : 'pwd; if [ -f a.flag ] && [ -f b.flag ]; then echo "a.flag 和 b.flag 不能同时存在"; exit 1; fi';

test("场景 12：没有冲突的分支，在临时 worktree 里检查通过后才合并；合并后检查失败的分支不合并", async () => {
  const w = world();
  s = await Scenario.create({ mockWindowsCommands: true, script: w.script });
  const sc = s;
  await approveCheck(sc, CHECK);

  // 两个分支各自都能通过检查，合在一起就过不了（语义冲突，git 看不出来）。
  const wsA = await openWorktree(sc, "flag-a");
  const wsB = await openWorktree(sc, "flag-b");
  const agentA = await work(sc, w.jobs, wsA, "加 a.flag", { files: { "a.flag": "a\n" } });
  const agentB = await work(sc, w.jobs, wsB, "加 b.flag", { files: { "b.flag": "b\n" } });
  expect(sc.one("checkRuns", { kind: "check", agentId: agentA }).status).toBe("passed");
  expect(sc.one("checkRuns", { kind: "check", agentId: agentB }).status).toBe("passed");
  expect(sc.deliveries({ kind: "conflict_warning" })).toHaveLength(0);

  // 这期间你在项目目录里往 main 提交了一次：合并结果和任何检查过的提交都不一样，必须重新检查。
  writeFileSync(join(sc.repo, "CHANGELOG.md"), "# 更新记录\n");
  git(sc.repo, "add", "CHANGELOG.md");
  git(sc.repo, "commit", "-q", "-m", "用户自己的提交");
  const oldMain = head(sc);

  // ---- A：检查通过才合并 ----
  const m1 = await dotTool<{ mergeId: string; status: string }>(sc, "branch_merge", { projectId: sc.projectId, sourceBranch: wsA.branch! });
  await sc.until("A 合并完", () => sc.get("merges", m1.mergeId).status === "merged");
  const merge1 = sc.get("merges", m1.mergeId);
  expect(mergeStatuses(sc, merge1.id)).toEqual(["preparing", "checking", "applying", "merged"]);
  expect(merge1.oldTarget).toBe(oldMain);
  expect(head(sc)).toBe(merge1.mergeCommit);
  expect(git(sc.repo, "rev-parse", `${merge1.mergeCommit!}^1`)).toBe(oldMain);
  expect(git(sc.repo, "rev-parse", `${merge1.mergeCommit!}^2`)).toBe(head(sc, wsA.branch!));
  // 检查是在临时 worktree 里、对合并提交跑的，跑完就删了。
  const cr1 = sc.get("checkRuns", merge1.checkRunId!);
  expect(cr1.kind).toBe("merge_check");
  expect(cr1.status).toBe("passed");
  const tempPath1 = join(sc.app.paths.worktreesDir, sc.projectId, merge1.id);
  expect(cr1.results.find((r) => r.name === "test")?.outputTail).toContain(tempPath1);
  expect(existsSync(tempPath1)).toBe(false);
  expect(git(sc.repo, "worktree", "list", "--porcelain")).not.toContain(merge1.id);
  // 合并提交带着 A 的改动和你的提交；项目目录跟着快进，工作目录干净。
  expect(git(sc.repo, "ls-tree", "--name-only", "HEAD")).toContain("a.flag");
  expect(existsSync(join(sc.repo, "a.flag"))).toBe(true);
  expect(existsSync(join(sc.repo, "CHANGELOG.md"))).toBe(true);
  expect(git(sc.repo, "status", "--porcelain")).toBe("");
  const r1 = mergeDeliveries(sc, merge1.id);
  expect(r1.map((d) => d.kind)).toEqual(["merge_result"]);
  expect(r1[0]!.text).toContain(merge1.mergeCommit!);
  expect(r1[0]!.text).toContain("passed");

  // ---- B：合并结果里 a.flag 和 b.flag 同时存在，检查失败，不合并 ----
  const m2 = await dotTool<{ mergeId: string }>(sc, "branch_merge", { projectId: sc.projectId, sourceBranch: wsB.branch! });
  await sc.until("B 的合并结束", () => !ACTIVE.includes(sc.get("merges", m2.mergeId).status));
  const merge2 = sc.get("merges", m2.mergeId);
  expect(merge2.status).toBe("check_failed");
  expect(mergeStatuses(sc, merge2.id)).toEqual(["preparing", "checking", "check_failed"]);
  const cr2 = sc.get("checkRuns", merge2.checkRunId!);
  expect(cr2.kind).toBe("merge_check");
  expect(cr2.status).toBe("failed");
  expect(cr2.results.find((r) => r.name === "test")?.exitCode).toBe(1);
  // 目标分支没动，项目目录里没有 b.flag；B 分支本身还在。
  expect(head(sc)).toBe(merge1.mergeCommit);
  expect(existsSync(join(sc.repo, "b.flag"))).toBe(false);
  expect(git(sc.repo, "status", "--porcelain")).toBe("");
  expect(isAncestor(sc, head(sc, wsB.branch!), "main")).toBe(false);
  const tempPath2 = join(sc.app.paths.worktreesDir, sc.projectId, merge2.id);
  expect(existsSync(tempPath2)).toBe(false);
  expect(git(sc.repo, "worktree", "list", "--porcelain")).not.toContain(merge2.id);
  // 检查结果交给 Dot。
  const r2 = mergeDeliveries(sc, merge2.id);
  expect(r2.map((d) => d.kind)).toEqual(["merge_check_failed"]);
  expect(r2[0]!.text).toContain("a.flag 和 b.flag 不能同时存在");
  expect(sc.model.requests.map(allText).join("\n")).toContain("合并检查失败");
}, mergeTestTimeout);

test("场景 12：合并结果的文件树和检查通过的提交相同（目标分支没动过）时，不重复检查", async () => {
  const w = world();
  s = await Scenario.create({ mockWindowsCommands: true, script: w.script });
  const sc = s;
  await approveCheck(sc, CHECK);
  const wsA = await openWorktree(sc, "flag-a");
  const agentA = await work(sc, w.jobs, wsA, "加 a.flag", { files: { "a.flag": "a\n" } });
  const check = sc.one("checkRuns", { kind: "check", agentId: agentA });
  expect(check.status).toBe("passed");
  const oldMain = head(sc);

  const m = await dotTool<{ mergeId: string }>(sc, "branch_merge", { projectId: sc.projectId, sourceBranch: wsA.branch! });
  await sc.until("合并结束", () => !ACTIVE.includes(sc.get("merges", m.mergeId).status));
  const merge = sc.get("merges", m.mergeId);
  expect(merge.status).toBe("merged");
  expect(merge.oldTarget).toBe(oldMain);
  // 合并树就是 A 分支检查通过时的树：跳过合并检查，不建临时 worktree。
  expect(git(sc.repo, "rev-parse", `${merge.mergeCommit!}^{tree}`)).toBe(git(sc.repo, "rev-parse", `${wsA.branch!}^{tree}`));
  expect(merge.checkRunId).toBeNull();
  expect(sc.find("checkRuns", { kind: "merge_check" })).toHaveLength(0);
  expect(mergeStatuses(sc, merge.id)).toEqual(["preparing", "applying", "merged"]);
  expect(head(sc)).toBe(merge.mergeCommit);
}, mergeTestTimeout);
