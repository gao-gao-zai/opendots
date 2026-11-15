// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 13（9.4，D-152）：合并时目标分支签出在项目目录里：干净时快进、项目目录跟着更新；
// 有未提交改动时不合并、通知你（同时投递给 Dot，你处理完后由 Dot 重新请求）。
// 另外覆盖 6.6 第 3 步的两种相关情形：未跟踪的文件会被覆盖时不合并；项目目录里有可写的 Agent 在干活时投"目标分支正在被 Agent 使用"。
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

/** Agent 每一轮要做的事：写哪些文件（null 表示删掉）；hold 为 true 时这一轮不结束（Agent 一直在 running）。 */
interface Job {
  files: Record<string, string | null>;
  hold?: boolean;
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
    if (job?.hold) return;
    sess.message("改好了");
    await sess.submitReport({ status: "done", summary: "改好了", changes: Object.keys(job?.files ?? {}).join(", ") });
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
  await sc.until(`worktree ${shortName} 建好`, () => sc.get("workspaces", r.workspaceId).status === "ready");
  return sc.get("workspaces", r.workspaceId);
}

/** 在工作区里派一个 Agent 干一轮（job 先排进队列）；不是 hold 的等这一轮收尾完。 */
async function work(sc: Scenario, jobs: Map<string, Job[]>, ws: Workspace, title: string, job: Job): Promise<string> {
  jobs.set(ws.path, [...(jobs.get(ws.path) ?? []), job]);
  const r = await dotTool<{ agentId: string }>(sc, "agent_spawn", {
    title,
    brief: `${title}。完成后用 submit_report 汇报。`,
    workspaceId: ws.id,
    preset: "workspace_write",
  });
  const want = job.hold ? "running" : "completed";
  await sc.until(`${title} 到 ${want}`, () => sc.get("agents", r.agentId).status === want);
  return r.agentId;
}

const ACTIVE: readonly string[] = ["queued", "preparing", "checking", "applying"];

/** Dot 请求合并，等这次合并结束。 */
async function merge(sc: Scenario, sourceBranch: string) {
  const r = await dotTool<{ mergeId: string }>(sc, "branch_merge", { projectId: sc.projectId, sourceBranch });
  expect(r.mergeId).toBeTruthy();
  await sc.until("合并结束", () => !ACTIVE.includes(sc.get("merges", r.mergeId).status));
  return sc.get("merges", r.mergeId);
}

function mergeDeliveries(sc: Scenario, mergeId: string) {
  return sc.deliveries().filter((d) => d.attrs.merge === mergeId);
}

const head = (sc: Scenario, ref = "main") => git(sc.repo, "rev-parse", `refs/heads/${ref}`);

/** 在 worktree 分支上做好一个"加 feature.txt"的改动。 */
async function featureBranch(sc: Scenario, jobs: Map<string, Job[]>): Promise<Workspace> {
  const ws = await openWorktree(sc, "feature");
  await work(sc, jobs, ws, "加 feature.txt", { files: { "feature.txt": "新功能\n" } });
  return sc.get("workspaces", ws.id);
}

/** 不经过 Agent，直接用 git 从 main 开一个分支并提交（只关心合并本身的测试用，省时间）。 */
function plainBranch(sc: Scenario, name: string, files: Record<string, string>): string {
  const wt = join(sc.root, `plain-${name}`);
  git(sc.repo, "worktree", "add", "-q", "-b", name, wt, "main");
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(wt, p)), { recursive: true });
    writeFileSync(join(wt, p), text);
  }
  git(wt, "add", "-A");
  git(wt, "commit", "-q", "-m", `${name} 的改动`);
  git(sc.repo, "worktree", "remove", wt);
  return name;
}

// ---------- 测试 ----------

test("场景 13：目标分支签出在项目目录里、工作目录干净：快进到合并提交，项目目录跟着更新", async () => {
  const w = world();
  s = await Scenario.create({ script: w.script });
  const sc = s;
  expect(git(sc.repo, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
  const ws = await featureBranch(sc, w.jobs);
  // 分支开出来之后你在项目目录里又提交了一次：需要真正的合并提交。
  writeFileSync(join(sc.repo, "CHANGELOG.md"), "# 更新记录\n");
  git(sc.repo, "add", "CHANGELOG.md");
  git(sc.repo, "commit", "-q", "-m", "用户自己的提交");
  const oldMain = head(sc);

  const m = await merge(sc, ws.branch!);
  expect(m.status).toBe("merged");
  expect(m.checkedOutAt).toBe(sc.repo);
  expect(m.oldTarget).toBe(oldMain);
  // 项目目录的 HEAD 和 main 一起到了合并提交；第一个父提交是旧值，所以是快进。
  expect(head(sc)).toBe(m.mergeCommit);
  expect(git(sc.repo, "rev-parse", "HEAD")).toBe(m.mergeCommit);
  expect(git(sc.repo, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
  expect(git(sc.repo, "rev-parse", `${m.mergeCommit!}^1`)).toBe(oldMain);
  expect(git(sc.repo, "rev-parse", `${m.mergeCommit!}^2`)).toBe(head(sc, ws.branch!));
  expect(git(sc.repo, "reflog", "-1", "--format=%gs", "main")).toMatch(/fast-forward/i);
  // 工作目录里的文件也更新了，而且是干净的。
  expect(readFileSync(join(sc.repo, "feature.txt"), "utf8")).toBe("新功能\n");
  expect(readFileSync(join(sc.repo, "CHANGELOG.md"), "utf8")).toBe("# 更新记录\n");
  expect(git(sc.repo, "status", "--porcelain")).toBe("");
  // Dot 收到合并结果；没有"请先处理工作目录"的通知。
  const dl = mergeDeliveries(sc, m.id);
  expect(dl.map((d) => d.kind)).toEqual(["merge_result"]);
  expect(dl[0]!.text).toContain(m.mergeCommit!);
  expect(sc.find("notifications", { kind: "merge_needs_clean_worktree" })).toHaveLength(0);
}, 60_000);

test("场景 13：项目目录有未提交的改动：不合并，通知你并投递给 Dot；你处理完后 Dot 重新请求就合并了", async () => {
  const w = world();
  s = await Scenario.create({ script: w.script });
  const sc = s;
  const branch = plainBranch(sc, "feature", { "feature.txt": "新功能\n" });
  const oldMain = head(sc);
  // 你在项目目录里改了 README.md，还没提交。
  writeFileSync(join(sc.repo, "README.md"), "# demo\n我还没提交的改动\n");

  const m1 = await merge(sc, branch);
  expect(m1.status).toBe("blocked");
  // 什么都没动：分支、HEAD、你的改动、工作目录里的文件。
  expect(head(sc)).toBe(oldMain);
  expect(git(sc.repo, "rev-parse", "HEAD")).toBe(oldMain);
  expect(readFileSync(join(sc.repo, "README.md"), "utf8")).toBe("# demo\n我还没提交的改动\n");
  expect(existsSync(join(sc.repo, "feature.txt"))).toBe(false);
  expect(git(sc.repo, "status", "--porcelain")).toBe("M README.md");
  // 给你一条通知"合并前请先处理工作目录"。
  const notes = sc.find("notifications", { kind: "merge_needs_clean_worktree" });
  expect(notes).toHaveLength(1);
  expect(notes[0]!.status).toBe("unread");
  expect(notes[0]!.title).toContain("合并前请先处理工作目录");
  // 同时投递给 Dot，Dot 看到了。
  const dl = mergeDeliveries(sc, m1.id);
  expect(dl).toHaveLength(1);
  expect(dl[0]!.source).toBe("platform");
  expect(dl[0]!.text).toContain("未提交的改动");
  expect(dl[0]!.text).toContain("没有合并");
  expect(sc.model.requests.map(allText).join("\n")).toContain("目标分支所在的工作目录有未提交的改动");

  // 你把改动提交了；Dot 重新请求合并：这是一次新的合并，基于新的 main。
  git(sc.repo, "commit", "-q", "-am", "用户提交了 README 的改动");
  const userCommit = head(sc);
  const m2 = await merge(sc, branch);
  expect(m2.id).not.toBe(m1.id);
  expect(m2.status).toBe("merged");
  expect(m2.oldTarget).toBe(userCommit);
  expect(head(sc)).toBe(m2.mergeCommit);
  expect(git(sc.repo, "rev-parse", "HEAD")).toBe(m2.mergeCommit);
  expect(readFileSync(join(sc.repo, "feature.txt"), "utf8")).toBe("新功能\n");
  expect(readFileSync(join(sc.repo, "README.md"), "utf8")).toBe("# demo\n我还没提交的改动\n");
  expect(git(sc.repo, "status", "--porcelain")).toBe("");
  expect(sc.find("notifications", { kind: "merge_needs_clean_worktree" })).toHaveLength(1);
}, 60_000);

test("场景 13：项目目录里有会被合并覆盖的未跟踪文件：不合并、不覆盖你的文件，通知你", async () => {
  const w = world();
  s = await Scenario.create({ script: w.script });
  const sc = s;
  const branch = plainBranch(sc, "feature", { "feature.txt": "新功能\n" });
  const oldMain = head(sc);
  // 你自己在项目目录里也放了一个同名的文件，还没加进 git。
  writeFileSync(join(sc.repo, "feature.txt"), "我自己的草稿\n");

  const m = await merge(sc, branch);
  expect(m.status).toBe("blocked");
  expect(head(sc)).toBe(oldMain);
  expect(readFileSync(join(sc.repo, "feature.txt"), "utf8")).toBe("我自己的草稿\n");
  expect(git(sc.repo, "status", "--porcelain")).toBe("?? feature.txt");
  expect(sc.find("notifications", { kind: "merge_needs_clean_worktree" })).toHaveLength(1);
  expect(mergeDeliveries(sc, m.id)).toHaveLength(1);
}, 60_000);

test("场景 13：项目目录里有可写的 Agent 在干活：不合并，投\"目标分支正在被 Agent 使用\"；它结束后重新请求就合并了", async () => {
  const w = world();
  s = await Scenario.create({ script: w.script });
  const sc = s;
  const branch = plainBranch(sc, "feature", { "feature.txt": "新功能\n" });
  const oldMain = head(sc);
  // 另一个 Agent 直接在项目目录里干活（还在 running，持有项目根目录的写锁），暂时没改任何文件。
  const root = await dotTool<{ workspaceId: string }>(sc, "workspace_request", { projectId: sc.projectId, kind: "project_root" });
  const rootWs = sc.get("workspaces", root.workspaceId);
  expect(rootWs.kind).toBe("project_root");
  const busy = await work(sc, w.jobs, rootWs, "在项目目录里排查问题", { files: {}, hold: true });

  const m1 = await merge(sc, branch);
  expect(m1.status).toBe("blocked");
  expect(head(sc)).toBe(oldMain);
  expect(existsSync(join(sc.repo, "feature.txt"))).toBe(false);
  const dl = mergeDeliveries(sc, m1.id);
  expect(dl.map((d) => d.kind)).toEqual(["target_branch_busy"]);
  expect(dl[0]!.text).toContain("Agent");
  // 工作目录是干净的，不是你要处理的事：不发"请先处理工作目录"的通知。
  expect(sc.find("notifications", { kind: "merge_needs_clean_worktree" })).toHaveLength(0);

  // 那个 Agent 交回汇报、结束这一轮，写锁空出来；Dot 重新请求合并。
  const sess = sc.codex.session(busy)!;
  await sess.submitReport({ status: "done", summary: "排查完了，没改文件" });
  sess.endTurn("completed");
  await sc.until("项目目录里的 Agent 收尾完", () => sc.get("agents", busy).status === "completed");
  const m2 = await merge(sc, branch);
  expect(m2.status).toBe("merged");
  expect(git(sc.repo, "rev-parse", "HEAD")).toBe(m2.mergeCommit);
  expect(existsSync(join(sc.repo, "feature.txt"))).toBe(true);
  expect(git(sc.repo, "status", "--porcelain")).toBe("");
}, 60_000);
