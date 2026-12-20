// SPDX-License-Identifier: GPL-3.0-or-later
// 项目检查、初始化、合并检查：真实 git + 真实 codex sandbox（不调模型）。本机没有 codex 时跳过沙箱部分。
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import path from "node:path";
import type { CommandConfig, ManagedChild, ProcessManager, SpawnSpec } from "@opendots/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { prepareMerge } from "../git/merge.ts";
import { commitAll, initRepo, makeTestEnv, rawGit, write } from "../git/test-helpers.ts";
import type { TestEnv } from "../git/test-helpers.ts";
import { createWorktree } from "../git/worktree.ts";
import { NO_SANDBOX_INIT_MESSAGE, NO_SANDBOX_NOTE, coversChecks, overallStatus, pruneArtifacts, runChecks, runInit, runMergeCheck } from "./checks.ts";
import { remoteNoSandboxText } from "../remote/sandbox.ts";
import { copyIgnoredFiles } from "./copy.ts";
import { localProcessManager } from "./process.ts";
import type { LocalProcessManager } from "./process.ts";

function hasCodex(): boolean {
  try {
    execFileSync("codex", ["sandbox", "--help"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

let env: TestEnv;
let root: string;
let pm: LocalProcessManager;
beforeEach(() => {
  env = makeTestEnv("od-chk-");
  root = initRepo(env, "project", { "README.md": "# hi\n", ".gitignore": ".env\n*.log\nnode_modules/\nconfig/*.local\n" });
  write(root, ".env", "SECRET=1\n");
  write(root, "config/a.local", "a\n");
  write(root, "config/b.local", "b\n");
  write(root, "node_modules/x/index.js", "x\n");
  pm = localProcessManager();
});
afterEach(() => env.cleanup());

let seq = 0;
function cfg(kind: "check" | "init", name: string, commandLine: string, timeoutSec = 600): CommandConfig {
  return {
    id: `cfg_${++seq}`,
    projectId: "prj_1",
    kind,
    name,
    commandLine,
    timeoutSec,
    runOn: kind === "check" ? { afterReport: true, readOnlyAgents: false, beforeMerge: true } : null,
    status: "approved",
    requestId: null,
    supersededBy: null,
    createdAt: "2026-11-15T00:00:00.000Z",
    updatedAt: "2026-11-15T00:00:00.000Z",
  };
}

async function worktree(id = "ws_1") {
  return createWorktree({
    git: env.git,
    projectRoot: root,
    worktreesDir: path.join(env.dir, "wt"),
    projectId: "prj_1",
    workspaceId: id,
    workOrderId: "wo_1",
    shortName: id,
    baseRef: null,
    defaultBranch: "main",
  });
}

const sandbox = () => ({ processes: pm, denyRead: [], outputsDir: path.join(env.dir, "outputs"), hostEnv: process.env });

describe("copyIgnoredFiles（6.1）", () => {
  it("复制声明的被忽略文件，支持 glob；不覆盖被跟踪的，不跟随跳出项目的符号链接", async () => {
    const w = await worktree();
    symlinkSync(path.join(env.dir, "home"), path.join(root, "escape"));
    const r = await copyIgnoredFiles(env.git, root, w.path, [".env", "config/*.local", "README.md", "missing.txt", "../x", "escape"]);
    expect(r.copied.sort()).toEqual([".env", "config/a.local", "config/b.local"]);
    expect(r.missing).toEqual(["missing.txt"]);
    expect(r.skipped.sort()).toEqual(["../x", "README.md", "escape"]);
    expect(readFileSync(path.join(w.path, ".env"), "utf8")).toBe("SECRET=1\n");
    // 重放：再复制一次也没事
    expect((await copyIgnoredFiles(env.git, root, w.path, [".env"])).copied).toEqual([".env"]);
  });
});

describe("overallStatus", () => {
  it("被取消 > 失败 > 超时 > 通过", () => {
    const item = (status: "passed" | "failed" | "timed_out" | "cancelled" | "skipped") => ({
      commandConfigId: null,
      name: "x",
      commandLine: "x",
      status,
      exitCode: null,
      durationMs: 0,
      outputTail: "",
      outputFile: null,
    });
    expect(overallStatus([item("passed"), item("skipped")], false)).toBe("passed");
    expect(overallStatus([item("timed_out"), item("failed")], false)).toBe("failed");
    expect(overallStatus([item("timed_out")], false)).toBe("timed_out");
    expect(overallStatus([item("failed")], true)).toBe("cancelled");
  });
});

describe("沙箱用不了（Windows 上没有选定实现，D-164）", () => {
  it("检查和初始化不在没有沙箱的情况下跑：每条直接失败，原因写在输出里；不启动进程", async () => {
    const w = await worktree();
    const spawned: string[] = [];
    const processes = { spawn: (s: { command: string }) => (spawned.push(s.command), Promise.reject(new Error("不该启动"))), terminate: () => Promise.resolve() };
    const why = "Windows 上没有选定 Codex 沙箱实现";
    const checks = await runChecks({
      ...sandbox(),
      processes,
      unavailable: why,
      git: env.git,
      workspacePath: w.path,
      configs: [cfg("check", "test", "true"), cfg("check", "lint", "true")],
      preset: "workspace_write",
      checkRunId: "chk_u",
      agentId: null,
    });
    expect(checks.status).toBe("failed");
    expect(checks.results.map((r) => [r.status, r.outputTail, r.exitCode])).toEqual([
      ["failed", why, null],
      ["failed", why, null],
    ]);
    const init = await runInit({
      ...sandbox(),
      processes,
      unavailable: why,
      git: env.git,
      workspacePath: w.path,
      projectRoot: root,
      copyIgnored: [],
      configs: [cfg("init", "install", "true"), cfg("init", "build", "true")],
      runId: "chk_ui",
      owner: { kind: "workspace", id: "ws_1" },
    });
    expect(init.results.map((r) => r.status)).toEqual(["failed", "skipped"]);
    expect(init.message).toContain(why);
    expect(spawned).toEqual([]);
  });
});

describe("拒绝读取和检查的工作目录冲突（m7-spec 8.4）", () => {
  it("只读检查的工作目录在整个拒绝的目录里面：每条记失败、点名条目，不启动进程，不是去掉条目照跑；工作区可写时正好等于工作目录也一样", async () => {
    const w = await worktree();
    const spawned: string[] = [];
    const processes = { spawn: (s: { command: string }) => (spawned.push(s.command), Promise.reject(new Error("不该启动"))), terminate: () => Promise.resolve() };
    const parent = path.dirname(w.path);
    const ro = await runChecks({
      ...sandbox(),
      processes,
      denyRead: [parent],
      git: env.git,
      workspacePath: w.path,
      configs: [cfg("check", "test", "true"), cfg("check", "lint", "true")],
      preset: "read_only",
      checkRunId: "chk_dr",
      agentId: null,
    });
    expect(ro.status).toBe("failed");
    expect(ro.results.map((r) => r.status)).toEqual(["failed", "failed"]);
    expect(ro.results[0]!.outputTail).toContain(`拒绝读取的 ${parent} 包含了只读的工作目录 ${w.path}`);
    const ws = await runChecks({
      ...sandbox(),
      processes,
      denyRead: [w.path],
      git: env.git,
      workspacePath: w.path,
      configs: [cfg("check", "test", "true")],
      preset: "workspace_write",
      checkRunId: "chk_dw",
      agentId: null,
    });
    expect(ws.results.map((r) => [r.status, r.exitCode])).toEqual([["failed", null]]);
    expect(ws.results[0]!.outputTail).toContain("正好是可写的工作目录");
    // 初始化：第一条失败就停
    const init = await runInit({
      ...sandbox(),
      processes,
      denyRead: [w.path],
      git: env.git,
      workspacePath: w.path,
      projectRoot: root,
      copyIgnored: [],
      configs: [cfg("init", "install", "true"), cfg("init", "build", "true")],
      runId: "chk_di",
      owner: { kind: "workspace", id: "ws_1" },
    });
    expect(init.results.map((r) => r.status)).toEqual(["failed", "skipped"]);
    expect(spawned).toEqual([]);
  });
});

describe("本机没有 Codex（m4-spec 第 10 节）", () => {
  // 进程管理器找不到 codex 时抛的错（process/resolve.ts 的 CommandNotFoundError）
  const missing = () => {
    const spawned: string[] = [];
    const processes = {
      spawn: (s: { command: string }) => (spawned.push(s.command), Promise.reject(Object.assign(new Error(`找不到命令：${s.command}`), { name: "CommandNotFoundError" }))),
      terminate: () => Promise.resolve(),
    };
    return { spawned, processes };
  };

  it("检查记为跳过：没有沙箱；结果不算通过、不给通过的树，带 noSandbox", async () => {
    const w = await worktree();
    const { spawned, processes } = missing();
    const r = await runChecks({
      ...sandbox(),
      processes,
      git: env.git,
      workspacePath: w.path,
      configs: [cfg("check", "test", "true"), cfg("check", "lint", "true")],
      preset: "workspace_write",
      checkRunId: "chk_nc",
      agentId: null,
    });
    expect(r).toMatchObject({ status: "failed", tree: null, artifacts: [], noSandbox: true });
    expect(r.results.map((x) => [x.status, x.outputTail])).toEqual([
      ["skipped", NO_SANDBOX_NOTE],
      ["skipped", NO_SANDBOX_NOTE],
    ]);
    expect(coversChecks(r, [{ id: r.results[0]!.commandConfigId ?? "" }])).toBe(false);
    // 只试了一次，后面的不再试
    expect(spawned).toEqual(["codex"]);
  });

  it("初始化跳过，工作区照常算建好，消息里写明要自己装依赖", async () => {
    const w = await worktree();
    const { processes } = missing();
    const init = await runInit({
      ...sandbox(),
      processes,
      git: env.git,
      workspacePath: w.path,
      projectRoot: root,
      copyIgnored: [".env"],
      configs: [cfg("init", "install", "true"), cfg("init", "build", "true")],
      runId: "chk_nci",
      owner: { kind: "workspace", id: "ws_1" },
    });
    expect(init.status).toBe("passed");
    expect(init.noSandbox).toBe(true);
    expect(init.message).toBe(NO_SANDBOX_INIT_MESSAGE);
    expect(init.results.map((x) => x.status)).toEqual(["skipped", "skipped"]);
    // 被忽略文件照样复制
    expect(init.copy.copied).toEqual([".env"]);
  });

  it("合并前的检查跳过，带 noSandbox（核心据此只让你选不跑检查直接合并）", async () => {
    const w = await worktree();
    write(w.path, "a.txt", "a\n");
    const head = commitAll(env, w.path, "a");
    const { processes } = missing();
    const r = await runMergeCheck({
      ...sandbox(),
      processes,
      git: env.git,
      projectRoot: root,
      tempPath: path.join(env.dir, "wt", "merge_nc"),
      mergeCommit: head,
      copyIgnored: [],
      initConfigs: [cfg("init", "install", "true")],
      checkConfigs: [cfg("check", "test", "true")],
      checkRunId: "chk_ncm",
    });
    expect(r).toMatchObject({ status: "failed", phase: "check", noSandbox: true });
    expect(r.results.map((x) => [x.status, x.outputTail])).toEqual([
      ["skipped", NO_SANDBOX_NOTE],
      ["skipped", NO_SANDBOX_NOTE],
    ]);
    expect(existsSync(path.join(env.dir, "wt", "merge_nc"))).toBe(false);
  });

  it("已经知道没有沙箱（服务器上的探测没过，m7-spec 8.3）：一条都不起；检查、初始化、合并检查的文字按机器写", async () => {
    const w = await worktree();
    const spawned: string[] = [];
    const processes = { spawn: (s: { command: string }) => (spawned.push(s.command), Promise.reject(new Error("不该起进程"))), terminate: () => Promise.resolve() };
    const text = remoteNoSandboxText("gpu-1", "bwrap 建不了用户命名空间");
    const ctx = { ...sandbox(), processes, noSandbox: true, noSandboxText: text };
    const r = await runChecks({ ...ctx, git: env.git, workspacePath: w.path, configs: [cfg("check", "test", "true"), cfg("check", "lint", "true")], preset: "workspace_write", checkRunId: "chk_rn", agentId: null });
    expect(r).toMatchObject({ status: "failed", tree: null, noSandbox: true });
    expect(r.results.map((x) => [x.status, x.outputTail])).toEqual([
      ["skipped", text.note],
      ["skipped", text.note],
    ]);
    expect(text.note).toContain("服务器 gpu-1 上 Codex 的沙箱用不了（bwrap 建不了用户命名空间）");
    const init = await runInit({ ...ctx, git: env.git, workspacePath: w.path, projectRoot: root, copyIgnored: [], configs: [cfg("init", "install", "true")], runId: "chk_rni", owner: { kind: "workspace", id: "ws_1" } });
    expect(init).toMatchObject({ status: "passed", noSandbox: true, message: text.initMessage });
    write(w.path, "b.txt", "b\n");
    const head = commitAll(env, w.path, "b");
    const m = await runMergeCheck({
      ...ctx,
      git: env.git,
      projectRoot: root,
      tempPath: path.join(env.dir, "wt", "merge_rn"),
      mergeCommit: head,
      copyIgnored: [],
      initConfigs: [cfg("init", "install", "true")],
      checkConfigs: [cfg("check", "test", "true")],
      checkRunId: "chk_rnm",
    });
    expect(m).toMatchObject({ status: "failed", phase: "check", noSandbox: true });
    expect(m.results.map((x) => x.outputTail)).toEqual([text.note, text.note]);
    expect(spawned).toEqual([]);
    // 没有命令时照常算通过，不带 noSandbox
    const empty = await runChecks({ ...ctx, git: env.git, workspacePath: w.path, configs: [], preset: "workspace_write", checkRunId: "chk_re", agentId: null });
    expect(empty.noSandbox).toBeUndefined();
  });

  it("别的启动错误照旧抛出（执行器重试）", async () => {
    const w = await worktree();
    const processes = { spawn: () => Promise.reject(new Error("EMFILE")), terminate: () => Promise.resolve() };
    await expect(
      runChecks({ ...sandbox(), processes, git: env.git, workspacePath: w.path, configs: [cfg("check", "t", "true")], preset: "workspace_write", checkRunId: "chk_e", agentId: null }),
    ).rejects.toThrow("EMFILE");
  });
});

describe("coversChecks（6.6 第 2 步）", () => {
  const item = (commandConfigId: string | null, status: "passed" | "failed" | "skipped") => ({ commandConfigId, status });
  it("每条命令都跑过并通过才算覆盖；没有命令时总算覆盖", () => {
    const a = cfg("check", "a", "true");
    const b = cfg("check", "b", "true");
    expect(coversChecks({ results: [item(a.id, "passed"), item(b.id, "passed")] }, [a, b])).toBe(true);
    // 只读 Agent 只跑了一部分：不能拿来跳过合并检查。
    expect(coversChecks({ results: [item(a.id, "passed")] }, [a, b])).toBe(false);
    expect(coversChecks({ results: [item(a.id, "passed"), item(b.id, "skipped")] }, [a, b])).toBe(false);
    expect(coversChecks({ results: [item(null, "passed")] }, [a])).toBe(false);
    expect(coversChecks({ results: [] }, [])).toBe(true);
  });
});

// 只模拟进程边界，仍使用真实 Git、worktree、产物扫描和输出文件；各平台都覆盖编排。
describe("检查和初始化的编排（真实 Git，模拟沙箱进程）", () => {
  function scripted(steps: { code?: number; output?: string; run?: (spec: SpawnSpec) => void }[]) {
    const calls: SpawnSpec[] = [];
    const processes: ProcessManager = {
      async spawn(spec) {
        const step = steps[calls.length];
        if (!step) throw new Error("unexpected sandbox process");
        calls.push(spec);
        const stdout: ((data: string) => void)[] = [];
        let finish!: (result: { code: number; signal: null }) => void;
        let fail!: (error: unknown) => void;
        const exited = new Promise<{ code: number; signal: null }>((resolve, reject) => { finish = resolve; fail = reject; });
        const child: ManagedChild = {
          processId: "fake-" + calls.length, pid: 1, write() {}, closeStdin() {},
          onStdout: (listener) => { stdout.push(listener); }, onStderr() {}, exited,
        };
        setImmediate(() => {
          try {
            step.run?.(spec);
            for (const listener of stdout) listener(step.output ?? "ok\n");
            finish({ code: step.code ?? 0, signal: null });
          } catch (error) { fail(error); }
        });
        return child;
      },
      async terminate() {},
    };
    return { processes, calls };
  }

  it("检查执行所有命令、保存失败输出，只收集本次新增且未忽略的产物", async () => {
    const w = await worktree();
    write(w.path, "preexisting.txt", "before\n");
    const fake = scripted([
      { output: "built\n", run: () => { write(w.path, "out/report.txt", "report\n"); write(w.path, "build.log", "ignored\n"); } },
      { code: 3, output: "failing\n" },
    ]);
    const r = await runChecks({ ...sandbox(), processes: fake.processes, git: env.git, workspacePath: w.path,
      configs: [cfg("check", "build", "build"), cfg("check", "test", "test")], preset: "workspace_write", checkRunId: "chk_fake", agentId: "ag_1" });
    expect(r.status).toBe("failed");
    expect(r.results.map((x) => [x.name, x.status, x.exitCode])).toEqual([["build", "passed", 0], ["test", "failed", 3]]);
    expect(r.artifacts).toEqual(["out/report.txt"]);
    expect(readFileSync(r.results[1]!.outputFile!, "utf8")).toBe("failing\n");
    expect(fake.calls.map((x) => x.owner)).toEqual([{ kind: "check_run", id: "chk_fake" }, { kind: "check_run", id: "chk_fake" }]);
    expect(fake.calls.every((x) => x.args[0] === "sandbox" && x.agentId === "ag_1")).toBe(true);
    expect(await pruneArtifacts(env.git, w.path, ["out/report.txt", "gone.txt", "build.log"])).toEqual(["out/report.txt"]);
  });

  it("只读检查期间别人新建的未跟踪文件不算产物，也不给通过的树", async () => {
    const w = await worktree();
    const fake = scripted([{}]);
    const r = await runChecks({ ...sandbox(), processes: fake.processes, git: env.git, workspacePath: w.path,
      configs: [cfg("check", "test", "test")], preset: "read_only", checkRunId: "chk_ro_fake", agentId: "ag_ro",
      onSpawn: () => write(w.path, "src/new.ts", "export const x = 1;\n") });
    expect(r).toMatchObject({ status: "passed", artifacts: [], tree: null });
  });

  it("干净工作区和检查产物保留通过的树，检查期间修改跟踪文件使树失效", async () => {
    const w = await worktree();
    const tree = rawGit(env, w.path, ["rev-parse", "HEAD^{tree}"]).trim();
    const base = { ...sandbox(), git: env.git, workspacePath: w.path, configs: [cfg("check", "test", "test")], agentId: "ag_1" };
    const ro = await runChecks({ ...base, processes: scripted([{}]).processes, preset: "read_only", checkRunId: "chk_clean" });
    expect(ro).toMatchObject({ status: "passed", artifacts: [], tree, headCommit: rawGit(env, w.path, ["rev-parse", "HEAD"]).trim() });
    const rw = await runChecks({ ...base, processes: scripted([{ run: () => write(w.path, "out/report.txt", "report\n") }]).processes,
      preset: "workspace_write", checkRunId: "chk_artifact" });
    expect(rw).toMatchObject({ status: "passed", artifacts: ["out/report.txt"], tree });
    const changed = await runChecks({ ...base, processes: scripted([{}]).processes, preset: "read_only", checkRunId: "chk_changed",
      knownArtifacts: ["out/report.txt"], onSpawn: () => write(w.path, "README.md", "changed\n") });
    expect(changed).toMatchObject({ status: "passed", tree: null });
  });

  it("只读检查期间同树换提交也会使通过的树失效", async () => {
    const w = await worktree();
    const r = await runChecks({ ...sandbox(), processes: scripted([{}]).processes, git: env.git, workspacePath: w.path,
      configs: [cfg("check", "test", "test")], preset: "read_only", checkRunId: "chk_shift", agentId: "ag_ro",
      onSpawn: () => { rawGit(env, w.path, ["commit", "--allow-empty", "-m", "move HEAD"]); } });
    expect(r).toMatchObject({ status: "passed", tree: null, headCommit: rawGit(env, w.path, ["rev-parse", "HEAD"]).trim() });
  });

  it("初始化先复制被忽略的文件，失败后不再启动后续命令", async () => {
    const w = await worktree();
    const fake = scripted([{ run: () => { expect(readFileSync(path.join(w.path, ".env"), "utf8")).toBe("SECRET=1\n"); }, code: 2, output: "boom\n" }]);
    const r = await runInit({ ...sandbox(), processes: fake.processes, git: env.git, workspacePath: w.path, projectRoot: root,
      copyIgnored: [".env", "nope.env"], configs: [cfg("init", "install", "install"), cfg("init", "after", "after")],
      runId: "chk_init_fake", owner: { kind: "workspace", id: "ws_1" } });
    expect(r.status).toBe("failed");
    expect(r.results.map((x) => x.status)).toEqual(["failed", "skipped"]);
    expect(fake.calls).toHaveLength(1);
    expect(r.message).toContain('初始化命令"install"失败（退出码 2）');
    expect(r.message).toContain("nope.env");
    expect(r.message).toContain("boom");
  });

  it.each(["init", "check", "clean"])("受管合并只认可批准的干净树 · %s", async phase => {
    const tempPath = path.join(env.dir, "wt", "managed-merge");
    const expectedTree = rawGit(env, root, ["rev-parse", "HEAD^{tree}"]).trim();
    const mergeCommit = rawGit(env, root, ["rev-parse", "HEAD"]).trim();
    const fake = scripted(["init", "check"].map(stage => ({ run: (spec: SpawnSpec) => {
      expect(existsSync(path.join(spec.cwd, ".env"))).toBe(false);
      if (stage === phase) write(spec.cwd, "README.md", "modified\n");
    } })));
    const result = await runMergeCheck({ ...sandbox(), processes: fake.processes, git: env.git, projectRoot: root,
      tempPath, expectedTree, mergeCommit, copyIgnored: [".env"], initConfigs: [cfg("init", "install", "install")],
      checkConfigs: [cfg("check", "test", "test")], checkRunId: "chk_managed_tree" });
    expect(result).toMatchObject(phase === "clean" ? { status: "passed", tree: expectedTree } : { status: "failed", phase, tree: null });
    expect(fake.calls).toHaveLength(phase === "init" ? 1 : 2);
    expect(existsSync(tempPath)).toBe(false);
  });

  it("合并检查在临时 worktree 中运行，成功及初始化失败都会清理", async () => {
    write(root, "feature.txt", "feature\n");
    const head = commitAll(env, root, "feature");
    const tempPath = path.join(env.dir, "wt", "merge_fake");
    const fake = scripted([{ run: (spec) => { expect(spec.cwd).toBe(tempPath); expect(existsSync(path.join(spec.cwd, ".env"))).toBe(true); } },
      { run: (spec) => { expect(readFileSync(path.join(spec.cwd, "feature.txt"), "utf8")).toBe("feature\n"); } }]);
    const base = { ...sandbox(), git: env.git, projectRoot: root, tempPath, mergeCommit: head, copyIgnored: [".env"],
      initConfigs: [cfg("init", "install", "install")], checkConfigs: [cfg("check", "test", "test")] };
    const r = await runMergeCheck({ ...base, processes: fake.processes, checkRunId: "chk_merge_fake" });
    expect(r).toMatchObject({ status: "passed", phase: "check" });
    expect(r.results).toHaveLength(2);
    expect(existsSync(tempPath)).toBe(false);
    const bad = scripted([{ code: 1 }]);
    expect(await runMergeCheck({ ...base, processes: bad.processes, checkRunId: "chk_merge_bad" })).toMatchObject({ status: "failed", phase: "init" });
    expect(bad.calls).toHaveLength(1);
    expect(existsSync(tempPath)).toBe(false);
    expect(rawGit(env, root, ["worktree", "list"])).not.toContain("merge_fake");
  });
});

// 真实集成命令使用 sh、/tmp、/proc，只适用于 Linux；codex sandbox 不调用模型。
describe.skipIf(process.platform !== "linux" || !hasCodex())("沙箱里的检查和初始化", () => {
  it("runChecks：每条都跑，结果和产物；产物不含被忽略的和原有的未跟踪文件", async () => {
    const w = await worktree();
    write(w.path, "preexisting.txt", "p\n");
    const r = await runChecks({
      ...sandbox(),
      git: env.git,
      workspacePath: w.path,
      configs: [cfg("check", "build", "mkdir -p out && echo report > out/report.txt && echo log > build.log && echo built"), cfg("check", "test", "echo failing; exit 3")],
      preset: "workspace_write",
      checkRunId: "chk_1",
      agentId: "ag_1",
    });
    expect(r.status).toBe("failed");
    expect(r.results.map((x) => [x.name, x.status, x.exitCode])).toEqual([
      ["build", "passed", 0],
      ["test", "failed", 3],
    ]);
    expect(r.results[0]?.outputTail).toBe("built");
    expect(r.results[0]?.commandConfigId).toMatch(/^cfg_/);
    expect(readFileSync(r.results[1]?.outputFile as string, "utf8")).toBe("failing\n");
    expect(r.artifacts).toEqual(["out/report.txt"]);
    // 检查的进程挂在 Agent 名下（4.5）
    expect(pm.aliveCount()).toBe(0);

    expect(await pruneArtifacts(env.git, w.path, ["out/report.txt", "gone.txt", "build.log"])).toEqual(["out/report.txt"]);
  });

  it("runChecks：只读预设下写不了工作区，默认断网", async () => {
    const w = await worktree();
    const r = await runChecks({
      ...sandbox(),
      git: env.git,
      workspacePath: w.path,
      configs: [cfg("check", "write", "echo x > x.txt")],
      preset: "read_only",
      checkRunId: "chk_2",
      agentId: "ag_1",
    });
    expect(r.status).toBe("failed");
    expect(r.artifacts).toEqual([]);
  });

  /** 用临时的 HOME 和 CODEX_HOME 跑沙箱，不碰真的 ~/.codex。 */
  const isolated = () => {
    const codexHome = path.join(env.dir, "codex-home");
    mkdirSync(codexHome, { recursive: true });
    return { ...sandbox(), codexHome, hostEnv: { ...process.env, HOME: env.home } };
  };
  const headTree = (dir: string) => rawGit(env, dir, ["rev-parse", "HEAD^{tree}"]).trim();

  it("runChecks：只读检查期间同一工作区里别人新建的未跟踪文件不算产物，也不给通过的树", async () => {
    const w = await worktree();
    const r = await runChecks({
      ...isolated(),
      git: env.git,
      workspacePath: w.path,
      configs: [cfg("check", "test", "echo ok")],
      preset: "read_only",
      checkRunId: "chk_ro",
      agentId: "ag_ro",
      // 只读 Agent 不受写锁限制：检查进行中，同一工作区的可写 Agent 新建了一个源文件。
      onSpawn: () => write(w.path, "src/new.ts", "export const x = 1;\n"),
    });
    expect(r.status).toBe("passed");
    expect(r.artifacts).toEqual([]);
    expect(r.tree).toBeNull();
  });

  it("runChecks：跑完工作区仍然干净、HEAD 没变才给通过的树；检查自己留下的产物不算改动", async () => {
    const w = await worktree();
    const tree = headTree(w.path);
    const ro = await runChecks({
      ...isolated(),
      git: env.git,
      workspacePath: w.path,
      configs: [cfg("check", "test", "echo ok")],
      preset: "read_only",
      checkRunId: "chk_t1",
      agentId: "ag_1",
    });
    expect(ro).toMatchObject({ status: "passed", artifacts: [], tree });
    const rw = await runChecks({
      ...isolated(),
      git: env.git,
      workspacePath: w.path,
      configs: [cfg("check", "build", "mkdir -p out && echo report > out/report.txt")],
      preset: "workspace_write",
      checkRunId: "chk_t2",
      agentId: "ag_1",
    });
    expect(rw).toMatchObject({ status: "passed", artifacts: ["out/report.txt"], tree });
  });

  it("runChecks：检查期间有人改了被跟踪的文件：结果照旧，但不给通过的树", async () => {
    const w = await worktree();
    const r = await runChecks({
      ...isolated(),
      git: env.git,
      workspacePath: w.path,
      configs: [cfg("check", "test", "echo ok")],
      preset: "read_only",
      checkRunId: "chk_t3",
      agentId: "ag_1",
      onSpawn: () => write(w.path, "README.md", "# 改过了\n"),
    });
    expect(r.status).toBe("passed");
    expect(r.results.map((x) => x.status)).toEqual(["passed"]);
    expect(r.tree).toBeNull();
  });

  it("runInit：先复制被忽略的文件，再跑初始化命令；一条失败就停", async () => {
    const w = await worktree();
    const ok = await runInit({
      ...sandbox(),
      git: env.git,
      workspacePath: w.path,
      projectRoot: root,
      copyIgnored: [".env", "nope.env"],
      configs: [cfg("init", "install", "test -f .env && echo installed > installed.txt")],
      runId: "chk_init1",
      owner: { kind: "workspace", id: "ws_1" },
    });
    expect(ok.status).toBe("passed");
    expect(existsSync(path.join(w.path, "installed.txt"))).toBe(true);
    expect(ok.message).toContain("nope.env");

    const bad = await runInit({
      ...sandbox(),
      git: env.git,
      workspacePath: w.path,
      projectRoot: root,
      copyIgnored: [],
      configs: [cfg("init", "install", "echo boom; exit 2"), cfg("init", "after", "touch after.txt")],
      runId: "chk_init2",
      owner: { kind: "workspace", id: "ws_1" },
    });
    expect(bad.status).toBe("failed");
    expect(bad.results.map((x) => x.status)).toEqual(["failed", "skipped"]);
    expect(bad.message).toContain('初始化命令"install"失败（退出码 2）');
    expect(bad.message).toContain("boom");
    expect(existsSync(path.join(w.path, "after.txt"))).toBe(false);
  });

  it("runMergeCheck：在临时 worktree 里初始化、检查，用完就删", async () => {
    rawGit(env, root, ["checkout", "-q", "-b", "feat"]);
    write(root, "feature.txt", "f\n");
    commitAll(env, root, "feat");
    rawGit(env, root, ["checkout", "-q", "main"]);
    const p = await prepareMerge({ git: env.git, projectRoot: root, source: "feat", target: "main", passedTrees: [] });
    const tempPath = path.join(env.dir, "wt", "prj_1", "mrg_1");
    const r = await runMergeCheck({
      ...sandbox(),
      git: env.git,
      projectRoot: root,
      tempPath,
      mergeCommit: p.mergeCommit as string,
      copyIgnored: [".env"],
      initConfigs: [cfg("init", "install", "test -f .env")],
      checkConfigs: [cfg("check", "test", "test -f feature.txt && test -f .env")],
      checkRunId: "chk_m1",
    });
    expect(r).toMatchObject({ status: "passed", phase: "check" });
    expect(r.results).toHaveLength(2);
    expect(existsSync(tempPath)).toBe(false);
    expect(rawGit(env, root, ["worktree", "list"])).not.toContain("mrg_1");

    const failedInit = await runMergeCheck({
      ...sandbox(),
      git: env.git,
      projectRoot: root,
      tempPath,
      mergeCommit: p.mergeCommit as string,
      copyIgnored: [],
      initConfigs: [cfg("init", "install", "exit 1")],
      checkConfigs: [cfg("check", "test", "true")],
      checkRunId: "chk_m2",
    });
    expect(failedInit).toMatchObject({ status: "failed", phase: "init" });
    expect(existsSync(tempPath)).toBe(false);
  });
});
