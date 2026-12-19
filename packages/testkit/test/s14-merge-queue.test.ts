// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 14（9.4，D-152）：两次合并同时请求同一个目标分支：按"项目 + 目标分支"排队，一次只处理一个，
// 后一次基于前一次的结果重新计算，不会互相覆盖。另外覆盖 6.6 第 3 步：检查期间目标分支被别人移动了，
// 带旧值的 update-ref 对不上，回到第 1 步重新计算，不会把别人的提交覆盖掉。
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { Merge } from "@opendots/contracts";
import { Scenario, allText, fauxAssistantMessage, fauxToolCall, git } from "../src/index.ts";
import { mockSandboxOptions } from "./helpers/mock-sandbox.ts";
import { sandboxTestTimeout } from "./helpers/sandbox-timeout.ts";

let s: Scenario | null = null;
const extraDirs: string[] = [];
afterEach(async () => {
  await s?.close();
  s = null;
  for (const d of extraDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// ---------- 本文件用的小工具 ----------

async function approveCheck(sc: Scenario, commandLine: string): Promise<void> {
  await sc.run("user", { type: "command_config.propose", payload: { projectId: sc.projectId, kind: "check", name: "test", commandLine } });
  const req = sc.find("requests", { kind: "command_config_approval", status: "pending" })[0]!;
  await sc.run("user", { type: "request.respond", payload: { requestId: req.id, by: "user", optionId: "approve", text: null } });
}

/** 直接用 git 从某个起点开一个分支并提交（这里只关心合并本身）。 */
function plainBranch(sc: Scenario, name: string, from: string, files: Record<string, string>): string {
  const wt = join(sc.root, `plain-${name.replace(/\//g, "-")}`);
  git(sc.repo, "worktree", "add", "-q", "-b", name, wt, from);
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(wt, p)), { recursive: true });
    writeFileSync(join(wt, p), text);
  }
  git(wt, "add", "-A");
  git(wt, "commit", "-q", "-m", `${name} 的改动`);
  git(sc.repo, "worktree", "remove", wt);
  return git(sc.repo, "rev-parse", `refs/heads/${name}`);
}

const ACTIVE: readonly string[] = ["preparing", "checking", "applying"];
const head = (sc: Scenario, ref = "main") => git(sc.repo, "rev-parse", `refs/heads/${ref}`);
const files = (sc: Scenario, ref: string) => git(sc.repo, "ls-tree", "-r", "--name-only", ref).split("\n");

/** 按事件顺序回放合并的状态：任何时刻同一个目标分支上最多一个合并在处理。返回每次合并的状态序列（带事件序号）。 */
function replayMerges(sc: Scenario, target: string): Map<string, { status: string; seq: number }[]> {
  const now = new Map<string, string>();
  const seqs = new Map<string, { status: string; seq: number }[]>();
  for (const e of sc.events("merge.updated")) {
    const m = e.payload as Merge;
    if (m.targetBranch !== target) continue;
    now.set(m.id, m.status);
    const list = seqs.get(m.id) ?? [];
    if (list.at(-1)?.status !== m.status) list.push({ status: m.status, seq: e.sequence });
    seqs.set(m.id, list);
    const active = [...now.values()].filter((x) => ACTIVE.includes(x));
    expect(active.length, `事件 #${e.sequence} 时有 ${active.length} 个合并同时在处理`).toBeLessThanOrEqual(1);
  }
  return seqs;
}

function byCreated(sc: Scenario, target: string): Merge[] {
  return sc
    .find("merges", { targetBranch: target })
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1));
}

// ---------- 测试 ----------

test("场景 14：Dot 一次请求两个合并到 main（签出在项目目录、要跑检查）：排队依次执行，两边的改动都在", async () => {
  const bin = mkdtempSync(join(tmpdir(), "opendots-merge-runner-"));
  extraDirs.push(bin);
  // Windows 用无隔离假 runner 验证合并编排，真实隔离归沙箱专用测试。
  s = await Scenario.create(process.platform === "win32" ? { app: mockSandboxOptions(bin) } : {});
  const sc = s;
  await approveCheck(sc, process.platform === "win32" ? "if (-not (Test-Path README.md)) { exit 1 }" : "test -f README.md");
  const base = head(sc);
  const a = plainBranch(sc, "feat-a", "main", { "a.txt": "A\n" });
  const b = plainBranch(sc, "feat-b", "main", { "b.txt": "B\n" });

  // 同一条回复里调两次 branch_merge。
  sc.model.script(
    fauxAssistantMessage([
      fauxToolCall("branch_merge", { projectId: sc.projectId, sourceBranch: "feat-a" }),
      fauxToolCall("branch_merge", { projectId: sc.projectId, sourceBranch: "feat-b" }),
    ]),
    fauxAssistantMessage("两个分支都请求合并了。"),
  );
  await sc.tell("把 feat-a 和 feat-b 都合进 main");
  await sc.until("两次合并都结束", () => sc.find("merges").length === 2 && sc.find("merges").every((m) => !["queued", ...ACTIVE].includes(m.status)));

  const [m1, m2] = byCreated(sc, "main") as [Merge, Merge];
  expect(m1.status).toBe("merged");
  expect(m2.status).toBe("merged");
  // 两次都在临时 worktree 里检查过。
  expect(sc.get("checkRuns", m1.checkRunId!).status).toBe("passed");
  expect(sc.get("checkRuns", m2.checkRunId!).status).toBe("passed");

  // 排队：第二次在第一次处理期间一直是 queued，第一次结束后才开始；任何时刻只有一个在处理。
  const seq = replayMerges(sc, "main");
  const s1 = seq.get(m1.id)!;
  const s2 = seq.get(m2.id)!;
  expect(s2[0]!.status).toBe("queued");
  const m1Done = s1.find((x) => x.status === "merged")!.seq;
  expect(s2[0]!.seq).toBeLessThan(m1Done);
  expect(s2.find((x) => x.status === "preparing")!.seq).toBeGreaterThan(m1Done);

  // 不互相覆盖：第二次基于第一次的合并提交重新计算，main 上两边的改动都在。
  expect(m1.oldTarget).toBe(base);
  expect(m2.oldTarget).toBe(m1.mergeCommit);
  expect(git(sc.repo, "rev-parse", `${m2.mergeCommit!}^1`)).toBe(m1.mergeCommit);
  expect(head(sc)).toBe(m2.mergeCommit);
  expect(git(sc.repo, "rev-parse", "HEAD")).toBe(m2.mergeCommit);
  for (const c of [a, b, m1.mergeCommit!]) expect(git(sc.repo, "merge-base", "--is-ancestor", c, "main")).toBe("");
  expect(files(sc, "main")).toEqual(expect.arrayContaining(["README.md", "a.txt", "b.txt"]));
  expect(git(sc.repo, "status", "--porcelain")).toBe("");
  // 两次各一条合并结果，Dot 都看到了。
  expect(sc.deliveries({ kind: "merge_result" }).map((d) => d.attrs.merge).sort()).toEqual([m1.id, m2.id].sort());
  const seen = sc.model.requests.map(allText).join("\n");
  expect(seen).toContain(m1.mergeCommit!);
  expect(seen).toContain(m2.mergeCommit!);
}, sandboxTestTimeout);

test("场景 14：两个合并同时请求到没有签出的分支：依次用带旧值的 update-ref 移动，两边的改动都在", async () => {
  s = await Scenario.create();
  const sc = s;
  git(sc.repo, "branch", "release", "main");
  const base = head(sc, "release");
  const mainBefore = head(sc);
  const a = plainBranch(sc, "feat-a", "release", { "src/a.txt": "A\n" });
  const b = plainBranch(sc, "feat-b", "release", { "src/b.txt": "B\n" });

  // 两条命令同时提交。
  const req = (src: string) => sc.run("user", { type: "branch.merge", payload: { dotId: sc.dotId, projectId: sc.projectId, sourceBranch: src, targetBranch: "release" } });
  await Promise.all([req("feat-a"), req("feat-b")]);
  await sc.until("两次合并都结束", () => sc.find("merges").length === 2 && sc.find("merges").every((m) => !["queued", ...ACTIVE].includes(m.status)));

  const [m1, m2] = byCreated(sc, "release") as [Merge, Merge];
  expect([m1.status, m2.status]).toEqual(["merged", "merged"]);
  expect(m1.checkedOutAt).toBeNull();
  replayMerges(sc, "release");
  expect(m1.oldTarget).toBe(base);
  expect(m2.oldTarget).toBe(m1.mergeCommit);
  expect(head(sc, "release")).toBe(m2.mergeCommit);
  // 分支没签出：用 update-ref 移动（reflog 里是平台写的说明，不是 merge/checkout）。
  expect(git(sc.repo, "reflog", "-2", "--format=%gs", "release").split("\n")).toEqual([`opendots merge ${m2.mergeCommit}`, `opendots merge ${m1.mergeCommit}`]);
  for (const c of [a, b, m1.mergeCommit!]) expect(git(sc.repo, "merge-base", "--is-ancestor", c, "release")).toBe("");
  expect(files(sc, "release")).toEqual(expect.arrayContaining(["README.md", "src/a.txt", "src/b.txt"]));
  // 项目目录（main）没动。
  expect(head(sc)).toBe(mainBefore);
  expect(git(sc.repo, "rev-parse", "HEAD")).toBe(mainBefore);
  expect(git(sc.repo, "status", "--porcelain")).toBe("");
}, sandboxTestTimeout);

test("场景 14：检查期间目标分支被别人移动了：旧值对不上，回到第 1 步重新计算，别人的提交保留", async () => {
  // Linux 的 codex wrapper 在检查前移动 release；Windows 用检查屏障让宿主在检查期间移动。
  const hookDir = realpathSync(mkdtempSync(join(tmpdir(), "opendots-s14-")));
  extraDirs.push(hookDir);
  const hook = join(hookDir, "hook.sh");
  const checkEntered = join(hookDir, "check.entered");
  const checkRelease = join(hookDir, "check.release");
  const wrapper = join(hookDir, "codex");
  writeFileSync(wrapper, `#!/bin/sh\nif [ -f "${hook}" ]; then mv "${hook}" "${hook}.ran"; sh "${hook}.ran"; fi\nexec codex "$@"\n`);
  chmodSync(wrapper, 0o755);
  s = await Scenario.create({ app: process.platform === "win32" ? mockSandboxOptions(hookDir) : { codexBinary: wrapper } });
  const sc = s;
  const psQuote = (value: string) => "'" + value.replaceAll("'", "''") + "'";
  await approveCheck(sc, process.platform === "win32"
    // The host moves the ref only after this check has entered, then releases it.
    // Do not run git inside PowerShell: a native command's failure can be hidden
    // by the successful README check that follows it.
    ? `[IO.File]::WriteAllText(${psQuote(checkEntered)}, 'entered'); $deadline = [DateTime]::UtcNow.AddSeconds(45); while (-not [IO.File]::Exists(${psQuote(checkRelease)})) { if ([DateTime]::UtcNow -gt $deadline) { throw 'merge race fixture release timed out' }; Start-Sleep -Milliseconds 20 }; if (-not (Test-Path README.md)) { exit 1 }`
    : "test -f README.md");
  git(sc.repo, "branch", "release", "main");
  const base = head(sc, "release");
  const feat = plainBranch(sc, "feat-a", "release", { "a.txt": "A\n" });
  const theirs = plainBranch(sc, "hotfix", "release", { "hotfix.txt": "别人的修复\n" });
  if (process.platform !== "win32") writeFileSync(hook, `git -C "${sc.repo}" update-ref refs/heads/release ${theirs} ${base}\n`);

  try {
    await sc.run("user", { type: "branch.merge", payload: { dotId: sc.dotId, projectId: sc.projectId, sourceBranch: "feat-a", targetBranch: "release" } });
    if (process.platform === "win32") {
      // Poll the explicit process marker, never a fixed delay. Checking status
      // alone does not prove that the command has actually started.
      await expect.poll(() => existsSync(checkEntered), { timeout: 30_000, interval: 20 }).toBe(true);
      const checking = sc.one("merges");
      expect(checking).toMatchObject({ status: "checking", attempt: 1, oldTarget: base });
      expect(sc.get("checkRuns", checking.checkRunId!).status).toBe("running");
      expect(head(sc, "release")).toBe(base);
      git(sc.repo, "update-ref", "refs/heads/release", theirs, base);
      expect(head(sc, "release")).toBe(theirs);
      expect(sc.get("merges", checking.id).status).toBe("checking");
    }
  } finally {
    // Release even when a diagnostic assertion fails, so afterEach can close
    // this scenario without leaving a blocked check process.
    if (process.platform === "win32") writeFileSync(checkRelease, "release\n");
  }
  await sc.until("合并结束", () => sc.find("merges").every((m) => !["queued", ...ACTIVE].includes(m.status)));

  const m = sc.one("merges");
  expect(m.status).toBe("merged");
  // 第一次的合并提交基于旧值，应用时对不上，重新算了一次（第二次又检查了一遍）。
  expect(m.attempt).toBe(2);
  const statuses = replayMerges(sc, "release").get(m.id)!.map((x) => x.status);
  expect(statuses).toEqual(["preparing", "checking", "applying", "preparing", "checking", "applying", "merged"]);
  expect(m.oldTarget).toBe(theirs);
  expect(git(sc.repo, "rev-parse", `${m.mergeCommit!}^1`)).toBe(theirs);
  expect(head(sc, "release")).toBe(m.mergeCommit);
  // 别人的提交和这个分支的改动都在 release 上。
  for (const c of [theirs, feat]) expect(git(sc.repo, "merge-base", "--is-ancestor", c, "release")).toBe("");
  expect(files(sc, "release")).toEqual(expect.arrayContaining(["a.txt", "hotfix.txt"]));
  expect(sc.get("checkRuns", m.checkRunId!).status).toBe("passed");
  if (process.platform === "win32") {
    expect(existsSync(checkEntered)).toBe(true);
    expect(existsSync(checkRelease)).toBe(true);
    expect(sc.find("checkRuns", { mergeId: m.id }).map((check) => check.status)).toEqual(["passed", "passed"]);
  }
  expect(sc.deliveries({ kind: "merge_result" }).filter((d) => d.attrs.merge === m.id)).toHaveLength(1);
}, sandboxTestTimeout);
