// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 36（5.8 第 1 步、6.7）：崩溃后重启，平台自己留下的 index.lock。
// - OpenDots 的 worktree 里：进程都清理完以后删掉，重放的检查点提交照常保住改动；
//   进程隔离方式确认不了平台的 git 都已结束（进程组：macOS、Linux 的回退）时不删；
// - 你的项目目录里：崩溃时平台正在那里快进，留下了锁文件和改到一半的工作目录：不删、不合并，
//   给你一条"项目目录里有平台留下的锁文件"的通知，附上差异，由你决定；Dot 也收到说明。
import { existsSync, mkdirSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { Command, CommandOutcome } from "@opendots/contracts";
import { createProcessManager, type PlatformProcessManager, type ProcessManagerDeps } from "@opendots/server";
import { Scenario, git, type TurnScript } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

// ---------- 小工具（同 s15） ----------

/** 一个卡住的调用：进去时通知 reached，一直不返回，直到 release（以"模拟崩溃"出错）。 */
function hang() {
  let onReached!: () => void;
  const reached = new Promise<void>((r) => (onReached = r));
  const waiting: ((e: Error) => void)[] = [];
  return {
    reached,
    enter: <T,>() => {
      onReached();
      return new Promise<T>((_, rej) => waiting.push(rej));
    },
    release: () => {
      for (const r of waiting.splice(0)) r(new Error("模拟崩溃"));
    },
  };
}

/** 模拟崩溃：旧服务的提交一律写不进数据库，中止正在跑的动作（卡住的调用放开），对同一个数据目录重新启动。 */
async function crashRestart(sc: Scenario, releases: (() => void)[] = []): Promise<Scenario> {
  sc.app.bus.submit = async (cmd: Command): Promise<CommandOutcome> => ({ status: "rejected", commandId: cmd.commandId, code: "internal", message: "模拟崩溃", duplicate: false });
  const ex = sc.app.executor;
  const stopEx = ex.stop.bind(ex);
  ex.stop = (opts?: { abort?: boolean }) => {
    const p = stopEx(opts);
    for (const r of releases) r();
    return p;
  };
  return sc.restart({ crash: true });
}

type Handler = (e: unknown, ctx: unknown) => Promise<unknown>;
function handlers(sc: Scenario): Record<string, Handler> {
  return (sc.app.executor as unknown as { deps: { handlers: Record<string, Handler> } }).deps.handlers;
}

/** 崩溃时留下的锁：修改时间放到过去。 */
function leftoverLock(lock: string): void {
  writeFileSync(lock, "");
  const t = new Date(Date.now() - 60_000);
  utimesSync(lock, t, t);
}

/** linked worktree 的 git 目录（.git 文件里 gitdir: 指的位置）。 */
function gitDirOf(wt: string): string {
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(join(wt, ".git"), "utf8"));
  return m![1]!;
}

// ---------- 测试 ----------

test("场景 36：OpenDots 的 worktree 里崩溃留下的 index.lock：重启时删掉，检查点提交保住改动", async () => {
  const script: TurnScript = async (sess) => {
    writeFileSync(join(sess.input.cwd, "wip.txt"), "改到一半\n");
    sess.command("npm test", "in_progress");
    sess.message("改到一半了");
  };
  s = await Scenario.create({ script });
  const r = (await s.run("dot", { type: "workspace.request", payload: { dotId: s.dotId, projectId: s.projectId, kind: "worktree", shortName: "wip" } })) as { workspaceId: string };
  await s.until("worktree 建好", () => s!.get("workspaces", r.workspaceId).status === "ready");
  const wsPath = s.get("workspaces", r.workspaceId).path;
  const a = (await s.run("dot", {
    type: "agent.spawn",
    payload: { dotId: s.dotId, workspaceId: r.workspaceId, title: "改一半", brief: "照做", preset: "workspace_write", network: false, changeScope: null },
  })) as { agentId: string };
  await s.until("Agent 在跑、命令没跑完", () => s!.get("agents", a.agentId).status === "running" && s!.find("items", { agentId: a.agentId, type: "command", status: "in_progress" }).length === 1);
  const turnId = s.get("agents", a.agentId).currentTurnId!;

  // 崩溃那一刻，worktree 里有一个 git 被结束、留下了 index.lock。
  const lock = join(gitDirOf(wsPath), "index.lock");
  leftoverLock(lock);
  const s2 = await crashRestart(s);
  s = s2;
  await s2.settle();

  // 进程组方式（macOS、Linux 的回退）确认不了平台的 git 都已结束，按设计不删（见下一个用例）。
  if ((await s2.app.processes.strategy()).includes("pgroup")) {
    expect(existsSync(lock)).toBe(true);
    return;
  }
  // 锁删掉了；重放的检查点提交（OpenDots-Stop）保住了改动，没有"检查点提交失败"。
  expect(existsSync(lock)).toBe(false);
  expect(s2.get("agents", a.agentId).status).toBe("interrupted");
  const log = git(wsPath, "log", "-1", "--format=%B%n--files--", "--name-only");
  expect(log).toContain(`OpenDots-Stop: ${turnId}`);
  expect(log).toContain("wip.txt");
  expect(s2.get("agentTurns", turnId).checkpointError ?? null).toBeNull();
  expect(s2.find("notifications", { kind: "checkpoint_failed" })).toHaveLength(0);
  expect(git(wsPath, "status", "--porcelain")).toBe("");
}, 60_000);

/** 进程组方式的进程管理器：清理平台容器时确认不了平台的 git 都已结束。 */
function unprovablePlatform(deps: ProcessManagerDeps): PlatformProcessManager {
  const pm = createProcessManager(deps);
  return { ...pm, cleanupPlatformContainer: async () => false };
}

test("场景 36：确认不了平台的 git 都已结束（进程组方式）时，worktree 里崩溃留下的 index.lock 不删", async () => {
  const script: TurnScript = async (sess) => {
    writeFileSync(join(sess.input.cwd, "wip.txt"), "改到一半\n");
    sess.command("npm test", "in_progress");
    sess.message("改到一半了");
  };
  s = await Scenario.create({ script });
  const r = (await s.run("dot", { type: "workspace.request", payload: { dotId: s.dotId, projectId: s.projectId, kind: "worktree", shortName: "wip" } })) as { workspaceId: string };
  await s.until("worktree 建好", () => s!.get("workspaces", r.workspaceId).status === "ready");
  const wsPath = s.get("workspaces", r.workspaceId).path;
  const a = (await s.run("dot", {
    type: "agent.spawn",
    payload: { dotId: s.dotId, workspaceId: r.workspaceId, title: "改一半", brief: "照做", preset: "workspace_write", network: false, changeScope: null },
  })) as { agentId: string };
  await s.until("Agent 在跑、命令没跑完", () => s!.get("agents", a.agentId).status === "running" && s!.find("items", { agentId: a.agentId, type: "command", status: "in_progress" }).length === 1);

  const lock = join(gitDirOf(wsPath), "index.lock");
  leftoverLock(lock);
  s.app.bus.submit = async (cmd: Command): Promise<CommandOutcome> => ({ status: "rejected", commandId: cmd.commandId, code: "internal", message: "模拟崩溃", duplicate: false });
  const s2 = await s.restart({ crash: true, app: { processManager: unprovablePlatform } });
  s = s2;
  await s2.settle();

  // 崩溃前平台的 git 可能还拿着这个锁：不删，重放的检查点提交不去抢。
  expect(existsSync(lock)).toBe(true);
  expect(s2.get("agents", a.agentId).status).toBe("interrupted");
}, 60_000);

test("场景 36：崩溃时平台正在你的项目目录里快进，留下锁文件和改到一半的文件：不删、不合并，通知你并附上差异", async () => {
  s = await Scenario.create({ files: { "README.md": "# demo\n", "app.txt": "v1\n" } });
  const sc = s;
  // 不经过 Agent，直接用 git 开一个分支并提交。
  const wt = join(sc.root, "plain-feat");
  git(sc.repo, "worktree", "add", "-q", "-b", "feat", wt, "main");
  writeFileSync(join(wt, "app.txt"), "v2\n");
  mkdirSync(dirname(join(wt, "new/feature.txt")), { recursive: true });
  writeFileSync(join(wt, "new/feature.txt"), "新功能\n");
  git(wt, "add", "-A");
  git(wt, "commit", "-q", "-m", "feat 的改动");
  git(sc.repo, "worktree", "remove", wt);
  const oldMain = git(sc.repo, "rev-parse", "HEAD");

  // merge.apply 卡住：卡住时模拟"快进到一半"——项目目录里留下 index.lock，app.txt 已经改成新内容。
  const h = hang();
  const lock = join(sc.repo, ".git", "index.lock");
  handlers(sc)["merge.apply"] = async () => {
    // 锁在这次执行开始之后出现（修改时间就是现在），才能认作平台的快进留下的。
    writeFileSync(lock, "");
    writeFileSync(join(sc.repo, "app.txt"), "v2\n");
    return h.enter();
  };
  const m = (await sc.run("dot", { type: "branch.merge", payload: { dotId: sc.dotId, projectId: sc.projectId, sourceBranch: "feat" } })) as { mergeId: string };
  await h.reached;
  expect(sc.get("merges", m.mergeId).status).toBe("applying");

  const s2 = await crashRestart(sc, [h.release]);
  s = s2;
  await s2.until("合并结束", () => !["queued", "preparing", "checking", "applying"].includes(s2.get("merges", m.mergeId).status));

  // 不合并；你的目录不动：锁文件还在，HEAD 没变，改到一半的文件原样留着。
  expect(s2.get("merges", m.mergeId).status).toBe("blocked");
  expect(existsSync(lock)).toBe(true);
  expect(git(s2.repo, "rev-parse", "HEAD")).toBe(oldMain);
  expect(readFileSync(join(s2.repo, "app.txt"), "utf8")).toBe("v2\n");
  // 进程组方式确认不了平台的 git 都已结束：锁不能认作平台留下的，按普通的锁文件报告。
  if ((await s2.app.processes.strategy()).includes("pgroup")) {
    expect(s2.find("notifications", { kind: "platform_lock_file" })).toHaveLength(0);
    expect(s2.find("notifications", { kind: "merge_needs_clean_worktree" })).toHaveLength(1);
    return;
  }
  // 给你一条通知，附上差异；不是"合并前请先处理工作目录"。
  const n = s2.find("notifications", { kind: "platform_lock_file" });
  expect(n).toHaveLength(1);
  expect(n[0]!.body).toContain(lock);
  expect(n[0]!.body).toContain("M app.txt");
  expect(n[0]!.body).toContain("git diff --stat HEAD");
  expect(s2.find("notifications", { kind: "merge_needs_clean_worktree" })).toHaveLength(0);
  // Dot 收到说明，由它在你处理完后重新请求。
  const dl = s2.deliveries().filter((d) => d.attrs.merge === m.mergeId);
  expect(dl.map((d) => d.kind)).toEqual(["merge_result"]);
  expect(dl[0]!.text).toContain("没有合并");

  // 你删掉锁、还原文件之后，Dot 重新请求：照常快进。
  unlinkSync(lock);
  git(s2.repo, "checkout", "--", "app.txt");
  const m2 = (await s2.run("dot", { type: "branch.merge", payload: { dotId: s2.dotId, projectId: s2.projectId, sourceBranch: "feat" } })) as { mergeId: string };
  await s2.until("第二次合并结束", () => !["queued", "preparing", "checking", "applying"].includes(s2.get("merges", m2.mergeId).status));
  expect(s2.get("merges", m2.mergeId).status).toBe("merged");
  expect(readFileSync(join(s2.repo, "new/feature.txt"), "utf8")).toBe("新功能\n");
}, 60_000);
