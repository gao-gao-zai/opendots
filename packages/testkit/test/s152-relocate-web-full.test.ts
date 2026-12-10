// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 152（m5-spec 10.3～10.7、12.4）：网页搬家，照 spec 那一行逐条核对。
// 搬之前：假 Codex 的 Agent 在 worktree 里有改动（提交过的检查点和没提交的文件）、跑过一条输出很长的命令（条目带输出文件）、
// 交过一份很长的汇报（存了全文）；假 runner 的 Claude Agent 在另一个 worktree 里开过会话；一个合并停在等应用，
// 目标分支签出在平台的 worktree 里（checkedOutAt 指向它）。
// 搬完：
// - 读模型里的路径（工作区、条目的输出文件、汇报全文、合并的 checkedOutAt）都是新的，文件在新位置；`git worktree list` 是新的；
// - Codex Agent 恢复时 cwd 是新的，恢复的还是原来的线程，第一条消息带搬家说明；
// - Claude Agent 开了新会话（不恢复原来的），带接续说明和搬家说明；
// - 旧目录有 MOVED-TO.json，在拒绝读取清单里（新起的会话的 denyRead 里也有）；旧 worktree 副本的 .git 改了名；
// - 顶层的 npm-cache/（npm 的缓存，审查 R5）不复制：新位置没有它，旧目录里的原样留着；
// - 停着的合并照常应用（快进新位置的 worktree）；
// - 删旧目录：旧目录没了，旧目录对应的主密钥也删了，不再拒绝读取。
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, normalize, relative } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { readMovedTo, readPointer } from "../../server/src/runtime/data-dir/location.ts";
import { readRecord } from "../../server/src/runtime/data-dir/records.ts";
import { FakeClaudeRunner, Scenario, git, type ClaudeTurnScript, type TurnScript } from "../src/index.ts";
import { enableClaude, settleAll, spawnClaude, untilAll, type SpawnResult } from "./m4-claude-helpers.ts";
import { moveEnv, startAt, worktree, type MoveEnv } from "./m5-e2-move-helpers.ts";

vi.setConfig({ testTimeout: 90_000 });

const scenarios: Scenario[] = [];
let env: MoveEnv | null = null;
let releaseMergeGate: (() => void) | null = null;
afterEach(async () => {
  releaseMergeGate?.();
  releaseMergeGate = null;
  for (const x of scenarios.splice(0).reverse()) await x.close();
  env?.cleanup();
  env = null;
});

/** 很长的命令输出（超过 8 KiB 存成文件）和很长的汇报（超过 8000 字存全文）。 */
const BUILD_LOG = "构建日志：编译 src/feature.ts 通过\n".repeat(400);
const LONG_CHANGES = "改了 src/feature.ts：加了新功能的入口、参数校验和错误提示。\n".repeat(300);

const codexScript: TurnScript = async (sess, turn) => {
  if (turn.text.includes("写功能")) {
    writeFileSync(join(sess.input.cwd, "feature.txt"), "新功能\n");
    sess.command("make build", "completed", BUILD_LOG);
    await sess.submitReport({ status: "done", summary: "功能写好了", changes: LONG_CHANGES });
  } else {
    await sess.submitReport({ status: "done", summary: "接着做完了" });
  }
  sess.endTurn("completed");
};

const claudeScript: ClaudeTurnScript = async (sess, turn) => {
  if (turn.text.includes("写文档")) writeFileSync(join(sess.params.cwd, "doc.md"), "# 文档\n");
  await sess.submitReport({ summary: turn.text.includes("写文档") ? "文档写好了" : "接着写完了" });
  sess.endTurn("completed");
};

type Handler = (e: unknown, ctx: { signal: AbortSignal }) => Promise<unknown>;
function handlers(sc: Scenario): Record<string, Handler> {
  return (sc.app.executor as unknown as { deps: { handlers: Record<string, Handler> } }).deps.handlers;
}

function worktreePaths(repo: string): string[] {
  return git(repo, "worktree", "list", "--porcelain")
    .split("\n")
    .filter((l) => l.startsWith("worktree "))
    .map((l) => normalize(l.slice("worktree ".length)));
}

test("场景 152：网页搬家——路径、worktree、Codex 恢复、Claude 接续、MOVED-TO.json、拒绝读取、旧副本停用、停着的合并、删旧目录", async () => {
  env = moveEnv({ perDirKey: true });
  const fake = new FakeClaudeRunner({ script: claudeScript });
  const claudeApp = { createDrivers: { claude: fake.factory() }, runtimeBindings: { probeClaudeRuntime: fake.probeClaudeRuntime } };
  const s = await Scenario.create({ script: codexScript, app: { ...claudeApp, dataDirContext: env.ctx(), masterKeyFile: env.keyFor("data") } });
  scenarios.push(s);
  const oldDir = s.dataDir;
  await enableClaude(s, fake);

  // ---- 搬之前 ----
  // 1. Codex Agent 在 worktree 里干了一轮：改了文件（检查点提交了），跑了输出很长的命令，交了很长的汇报
  const code = await worktree(s, "code");
  const cx = await s.dotTool<SpawnResult>("agent_spawn", { title: "写功能", brief: "写功能。完成后用 submit_report 汇报。", workspaceId: code.id, preset: "workspace_write" });
  await s.until("Codex 这一轮做完", () => s.get("agents", cx.agentId).status === "completed");
  const oldThread = s.get("agents", cx.agentId).nativeThreadId!;
  expect(oldThread).toBeTruthy();
  // 还有一个没提交的改动
  writeFileSync(join(code.path, "scratch.txt"), "没提交的草稿\n");
  const item = s.find("items", { agentId: cx.agentId, type: "command" })[0]!;
  expect(item.outputFile).not.toBeNull();
  expect(item.outputFile!.startsWith(oldDir)).toBe(true);
  const turn0 = s.find("agentTurns", { agentId: cx.agentId })[0]!;
  expect(turn0.reportFile).not.toBeNull();
  expect(turn0.reportFile!.startsWith(oldDir)).toBe(true);
  const reportText = readFileSync(turn0.reportFile!, "utf8");
  expect(reportText).toContain(LONG_CHANGES.slice(0, 200));

  // 2. Claude Agent 在另一个 worktree 里开过会话
  const doc = await worktree(s, "doc");
  const cl = await spawnClaude(s, fake, { title: "写文档", workspaceId: doc.id, preset: "workspace_write" });
  await untilAll(s, fake, "Claude 这一轮做完", () => s.get("agents", cl.agentId).status === "completed");
  const oldClaudeThread = s.get("agents", cl.agentId).nativeThreadId!;
  expect(oldClaudeThread).toBeTruthy();
  expect(cl.sess.params.cwd).toBe(doc.path);

  // 3. 一个合并停在等应用：目标分支签出在平台的 worktree「base」里
  const base = await worktree(s, "base");
  const baseBranch = s.get("workspaces", base.id).branch!;
  const plain = join(s.root, "plain-feat");
  git(s.repo, "worktree", "add", "-q", "-b", "feat", plain, baseBranch);
  mkdirSync(join(plain, "src"), { recursive: true });
  writeFileSync(join(plain, "src", "merged.txt"), "合进来的\n");
  git(plain, "add", "-A");
  git(plain, "commit", "-q", "-m", "feat 的改动");
  git(s.repo, "worktree", "remove", plain);
  let reachedApply!: () => void;
  const applying = new Promise<void>((r) => (reachedApply = r));
  // merge.apply 卡住，直到搬家静默时被中止（中止的动作不提交结果，下次启动重做）。
  // 断言提前失败时也释放夹具，避免 close 等不到处理器退出，掩盖原来的错误。
  const originalApply = handlers(s)["merge.apply"]!;
  const cleanupAbort = new AbortController();
  releaseMergeGate = () => {
    handlers(s)["merge.apply"] = originalApply;
    cleanupAbort.abort();
  };
  handlers(s)["merge.apply"] = (_e, ctx) => {
    reachedApply();
    const signal = AbortSignal.any([ctx.signal, cleanupAbort.signal]);
    return new Promise((_, reject) => {
      const abort = () => reject(new Error("搬家静默，中止"));
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    });
  };
  const m = (await s.run("dot", { type: "branch.merge", payload: { dotId: s.dotId, projectId: s.projectId, sourceBranch: "feat", targetBranch: baseBranch } })) as { mergeId: string };
  await applying;
  expect(s.get("merges", m.mergeId)).toMatchObject({ status: "applying", checkedOutAt: base.path, targetBranch: baseBranch });
  const oldBaseHead = git(base.path, "rev-parse", "HEAD");

  // 4. npm 的缓存（装 Claude SDK 这类时 npm 用的 --cache，在数据目录顶层）：能重新下载，搬家不复制（审查 R5）
  const npmCache = join(oldDir, "npm-cache");
  mkdirSync(join(npmCache, "_cacache", "index-v5", "ab"), { recursive: true });
  writeFileSync(join(npmCache, "_cacache", "index-v5", "ab", "entry"), "缓存的索引\n");
  mkdirSync(join(npmCache, "_logs"));
  writeFileSync(join(npmCache, "_logs", "debug-0.log"), "npm 的日志\n");
  const cacheFiles = ["_cacache/index-v5/ab/entry", "_logs/debug-0.log"];
  const cacheBefore = cacheFiles.map((f) => [f, readFileSync(join(npmCache, f), "utf8"), statSync(join(npmCache, f)).mtimeMs]);

  // ---- 网页搬家 ----
  const target = join(s.root, "moved");
  // 测试把目标放在临时 HOME 的兄弟目录；Windows 必须明确接受继承上级 ACL 的警告。
  const expectedWarnings = process.platform === "win32" ? ["outside_profile"] : [];
  expect(s.app.dataDirService.check(target).warnings.map((w) => w.code)).toEqual(expectedWarnings);
  const { moveId } = s.app.dataDirService.startRelocation({ target, acceptWarnings: expectedWarnings });
  await s.app.dataDirService.relocationSettled();
  const req = await s.app.restartRequested;
  expect(req.dataDir).toBe(target);
  expect(readRecord(env.configDir, moveId)?.state).toBe("switched");
  expect(readPointer(env.configDir)).toMatchObject({ dataDir: target, moveId });
  // main.ts 的循环：关掉旧服务，复制日志，在新目录起新服务
  await s.app.stop();
  await req.afterStop?.();
  const s2 = await startAt(s, req.dataDir, { ...claudeApp, dataDirContext: env.ctx({ source: "pointer" }), masterKeyFile: env.keyFor(target), unlockedKey: req.unlockedKey }, { script: codexScript });
  scenarios.push(s2);
  expect(s2.app.gate()).toBe("open");
  await s2.until("搬家善后做完", () => readRecord(env!.configDir, moveId)?.state === "done");
  expect(s2.app.store.platformState("data_dir")).toMatchObject({ path: target, moveId, previous: [{ moveId, path: oldDir, deletedAt: null }] });
  // 主密钥照 D-171 复制到了新目录对应的位置
  expect(readFileSync(env.keyFor(target))).toEqual(readFileSync(env.keyFor(oldDir)));
  const moved = (p: string) => join(target, relative(oldDir, p));

  // ---- 读模型里的路径都是新的，文件在新位置 ----
  for (const ws of [code, doc, base]) expect(s2.get("workspaces", ws.id)).toMatchObject({ status: "ready", path: moved(ws.path) });
  const item2 = s2.get("items", item.id);
  expect(item2.outputFile).toBe(moved(item.outputFile!));
  expect(readFileSync(item2.outputFile!, "utf8")).toBe(readFileSync(item.outputFile!, "utf8"));
  const turn0b = s2.get("agentTurns", turn0.id);
  expect(turn0b.reportFile).toBe(moved(turn0.reportFile!));
  expect(readFileSync(turn0b.reportFile!, "utf8")).toBe(reportText);
  // 合并的 checkedOutAt 也换了（应用前按它找写锁所在的工作区）
  expect(s2.get("merges", m.mergeId).checkedOutAt).toBe(moved(base.path));

  // ---- git worktree list 是新的；旧副本的 .git 改了名；改动都还在 ----
  const wts = worktreePaths(s2.repo);
  for (const ws of [code, doc, base]) {
    expect(wts).toContain(moved(ws.path));
    expect(wts).not.toContain(ws.path);
    expect(existsSync(join(ws.path, ".git"))).toBe(false);
    expect(existsSync(join(ws.path, `.git.moved-${moveId}`))).toBe(true);
  }
  expect(readFileSync(join(moved(code.path), "feature.txt"), "utf8")).toBe("新功能\n");
  expect(git(moved(code.path), "status", "--porcelain")).toContain("scratch.txt");

  // ---- 旧目录：MOVED-TO.json，整个拒绝读取 ----
  const marker = readMovedTo(oldDir);
  expect(marker).toMatchObject({ moveId, to: target });
  expect([...marker!.gitFilesRenamed].sort()).toEqual([code, doc, base].map((w) => join(w.path, `.git.moved-${moveId}`)).sort());
  expect(s2.app.dataDirService.denyReadExtra()).toEqual([{ path: oldDir, kind: "dir" }]);

  // ---- npm 的缓存：新位置没有，旧目录里的原样留着（内容、修改时间都没变） ----
  expect(existsSync(join(target, "npm-cache"))).toBe(false);
  expect(cacheFiles.map((f) => [f, readFileSync(join(npmCache, f), "utf8"), statSync(join(npmCache, f)).mtimeMs])).toEqual(cacheBefore);

  // ---- 停着的合并照常应用：快进新位置的 worktree ----
  await s2.until("合并结束", () => !["queued", "preparing", "checking", "applying"].includes(s2.get("merges", m.mergeId).status));
  const merged = s2.get("merges", m.mergeId);
  expect(merged.status).toBe("merged");
  expect(git(moved(base.path), "rev-parse", "HEAD")).toBe(merged.mergeCommit);
  expect(git(moved(base.path), "rev-parse", "HEAD")).not.toBe(oldBaseHead);
  expect(readFileSync(join(moved(base.path), "src", "merged.txt"), "utf8")).toBe("合进来的\n");
  expect(git(moved(base.path), "status", "--porcelain")).toBe("");

  // ---- Codex Agent：恢复原来的线程，cwd 是新的，第一条消息带搬家说明 ----
  const note = (ws: { path: string }) => `工作区已从 ${ws.path} 搬到 ${moved(ws.path)}`;
  await s2.run("user", { type: "agent.message.send", payload: { agentId: cx.agentId, text: "接着做", from: "user" } });
  await s2.until("Codex 恢复后的一轮做完", () => s2.get("agents", cx.agentId).status === "completed" && !!s2.codex.session(cx.agentId));
  const cs = s2.codex.session(cx.agentId)!;
  expect(cs.input.cwd).toBe(moved(code.path));
  expect(cs.input.resume).toEqual({ nativeThreadId: oldThread });
  expect(cs.input.denyRead).toContain(oldDir);
  expect(cs.turns).toHaveLength(1);
  expect(cs.turns[0]!.text.startsWith(`【平台说明】${note(code)}`)).toBe(true);
  expect(cs.turns[0]!.text).toContain(`旧路径 ${code.path} 已经停用，不要在那里用 git`);
  expect(cs.turns[0]!.text).toContain("接着做");

  // ---- Claude Agent：开了新会话（不恢复原来的），带接续说明和搬家说明 ----
  await s2.run("user", { type: "agent.message.send", payload: { agentId: cl.agentId, text: "接着写", from: "user" } });
  await untilAll(s2, fake, "Claude 新会话的一轮做完", () => s2.get("agents", cl.agentId).status === "completed" && fake.sessions.filter((x) => x.agentId === cl.agentId).length === 2);
  const ns = fake.sessions.filter((x) => x.agentId === cl.agentId)[1]!;
  expect(ns.params.resume).toBeNull();
  expect(ns.params.sessionId).not.toBe(oldClaudeThread);
  expect(ns.params.cwd).toBe(moved(doc.path));
  expect(ns.params.stateDir!.startsWith(target)).toBe(true);
  expect(ns.params.denyRead).toContain(oldDir);
  expect(ns.turns).toHaveLength(1);
  const t = ns.turns[0]!.text;
  expect(t).toContain("【平台的接续说明】原来的会话没法恢复，这是一个新会话");
  expect(t).toContain("文档写好了");
  expect(t).toContain(note(doc));
  expect(t.indexOf("【平台的接续说明】")).toBeLessThan(t.indexOf(note(doc)));
  expect(t).toContain("接着写");
  await settleAll(s2, fake);

  // ---- 删旧目录：旧主密钥也删了，不再拒绝读取 ----
  const del = await s2.app.dataDirService.deletePrevious(moveId);
  expect(del).toEqual({ deleted: true, failures: [], masterKeyDeleted: env.keyFor(oldDir) });
  expect(existsSync(oldDir)).toBe(false);
  expect(existsSync(env.keyFor(oldDir))).toBe(false);
  expect(existsSync(env.keyFor(target))).toBe(true);
  await s2.settle();
  expect(s2.app.store.platformState("data_dir")!.previous[0]!.deletedAt).not.toBeNull();
  expect(s2.app.dataDirService.denyReadExtra()).toEqual([]);
  // 照常运行：密钥照常解得开，再开一个 worktree 在新目录里
  expect(s2.app.vault.reveal("anthropic-test")).toBeTruthy();
  const after = await worktree(s2, "after");
  expect(after.path.startsWith(target)).toBe(true);
});
