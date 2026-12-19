// SPDX-License-Identifier: GPL-3.0-or-later
// Windows 编排覆盖显式使用无隔离假命令 runner；真实沙箱隔离由专用场景验证。
// 场景 19（9.4，D-158）：项目检查留下的构建产物不进检查点提交，不算越界，并提醒 Dot 加进 .gitignore。
// 也覆盖 6.4 里产物清单的维护：文件被删掉或被加进 .gitignore 后，从清单里移除。
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { Workspace } from "@opendots/contracts";
import { Scenario, type TurnScript, allText, fauxAssistantMessage, fauxToolCall, git, lastToolResult } from "../src/index.ts";
import { sandboxTestTimeout } from "./helpers/sandbox-timeout.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

// ---------- 本文件用的小工具 ----------

/** Agent 每一轮要做的事：写哪些文件（null 表示删掉）；hold 为 true 时这一轮不结束。 */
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

async function approveCheck(sc: Scenario, commandLine: string): Promise<void> {
  await sc.run("user", { type: "command_config.propose", payload: { projectId: sc.projectId, kind: "check", name: "build", commandLine } });
  const req = sc.find("requests", { kind: "command_config_approval", status: "pending" })[0]!;
  await sc.run("user", { type: "request.respond", payload: { requestId: req.id, by: "user", optionId: "approve", text: null } });
}

async function openWorktree(sc: Scenario, shortName: string): Promise<Workspace> {
  const r = await dotTool<{ workspaceId: string }>(sc, "workspace_request", { projectId: sc.projectId, kind: "worktree", shortName });
  await sc.until(`worktree ${shortName} 建好`, () => sc.get("workspaces", r.workspaceId).status === "ready");
  return sc.get("workspaces", r.workspaceId);
}

/** 派一个声明了改动范围的 Agent 干第一轮，等收尾完。 */
async function spawn(sc: Scenario, jobs: Map<string, Job[]>, ws: Workspace, job: Job, changeScope: string[]): Promise<string> {
  jobs.set(ws.path, [...(jobs.get(ws.path) ?? []), job]);
  const r = await dotTool<{ agentId: string }>(sc, "agent_spawn", {
    title: "写代码",
    brief: "在 src 下写代码。完成后用 submit_report 汇报。",
    workspaceId: ws.id,
    preset: "workspace_write",
    changeScope,
  });
  await sc.until("第一轮收尾完", () => sc.get("agents", r.agentId).status === "completed");
  return r.agentId;
}

/** 再发一条消息让它干一轮；hold 的等它开始跑，否则等收尾完。返回这一轮。 */
async function again(sc: Scenario, jobs: Map<string, Job[]>, agentId: string, job: Job) {
  const ws = sc.get("workspaces", sc.get("agents", agentId).workspaceId!);
  jobs.set(ws.path, [...(jobs.get(ws.path) ?? []), job]);
  const before = sc.find("agentTurns", { agentId }).length;
  await dotTool(sc, "agent_send", { agentId, text: "继续" });
  const want = job.hold ? "running" : "completed";
  await sc.until(`下一轮到 ${want}`, () => sc.find("agentTurns", { agentId }).length === before + 1 && sc.get("agents", agentId).status === want);
  return latestTurn(sc, agentId);
}

function latestTurn(sc: Scenario, agentId: string) {
  return sc.find("agentTurns", { agentId }).sort((a, b) => a.ordinal - b.ordinal).at(-1)!;
}

/** 某个提交改了哪些文件。 */
function commitFiles(ws: Workspace, commit: string): string[] {
  return git(ws.path, "show", "--name-only", "--format=", commit).split("\n").filter(Boolean).sort();
}

const BUILD = process.platform === "win32"
  ? "New-Item dist -ItemType Directory -Force | Out-Null; Set-Content dist/app.js built; Set-Content coverage.out cov"
  : "mkdir -p dist && echo built > dist/app.js && echo cov > coverage.out";

// ---------- 测试 ----------

test("场景 19：检查留下的构建产物不进之后的检查点提交（包括停止时那一次），不算越界，并提醒 Dot 加进 .gitignore", async () => {
  const w = world();
  s = await Scenario.create({ mockWindowsCommands: true, script: w.script });
  const sc = s;
  await approveCheck(sc, BUILD);
  const ws = await openWorktree(sc, "build");

  // 第 1 轮：写 src/a.ts。检查点提交在检查之前，这时还没有产物；检查跑完留下 dist/app.js 和 coverage.out。
  const agentId = await spawn(sc, w.jobs, ws, { files: { "src/a.ts": "export const a = 1;\n" } }, ["src/**"]);
  const t1 = latestTurn(sc, agentId);
  expect(commitFiles(ws, t1.checkpointCommit!)).toEqual(["src/a.ts"]);
  const check1 = sc.get("checkRuns", t1.checkRunId!);
  expect(check1.status).toBe("passed");
  expect([...check1.artifacts].sort()).toEqual(["coverage.out", "dist/app.js"]);
  expect([...sc.get("workspaces", ws.id).artifacts].sort()).toEqual(["coverage.out", "dist/app.js"]);
  expect(t1.scope?.outOfScope).toEqual([]);
  // 提醒 Dot 把产物加进 .gitignore（来源是平台），Dot 看到了。
  const notice = sc.deliveries({ kind: "check_artifacts" });
  expect(notice).toHaveLength(1);
  expect(notice[0]!.source).toBe("platform");
  expect(notice[0]!.text).toContain(".gitignore");
  expect(notice[0]!.text).toContain("dist/app.js");
  expect(notice[0]!.text).toContain("coverage.out");
  expect(sc.model.requests.map(allText).join("\n")).toContain("建议加进 .gitignore");

  // 第 2 轮：写 src/b.ts。这次的检查点提交排除上一次的产物，只提交 src/b.ts；产物也不算越界。
  const t2 = await again(sc, w.jobs, agentId, { files: { "src/b.ts": "export const b = 2;\n" } });
  expect(t2.checkpointCommit).toMatch(/^[0-9a-f]{40}$/);
  expect(commitFiles(ws, t2.checkpointCommit!)).toEqual(["src/b.ts"]);
  const tracked = git(ws.path, "ls-tree", "-r", "--name-only", "HEAD").split("\n");
  expect(tracked).not.toContain("dist/app.js");
  expect(tracked).not.toContain("coverage.out");
  // 产物本身留在工作目录里，没被删；只是没提交。
  expect(readFileSync(join(ws.path, "dist/app.js"), "utf8").replaceAll("\r\n", "\n")).toBe("built\n");
  expect(existsSync(join(ws.path, "coverage.out"))).toBe(true);
  expect(t2.scope?.outOfScope).toEqual([]);
  expect(t2.scope?.changed).toEqual(["src/a.ts", "src/b.ts"]);
  expect(sc.deliveries({ kind: "scope_violation" })).toHaveLength(0);

  // 第 3 轮：写了 src/c.ts 还没结束就被你停止：停止时的检查点提交同样不带产物。
  const t3 = await again(sc, w.jobs, agentId, { files: { "src/c.ts": "export const c = 3;\n" }, hold: true });
  await sc.run("user", { type: "agent.stop", payload: { agentId, by: "user", reason: "先停一下" } });
  await sc.until("Agent 停下", () => sc.get("agents", agentId).status === "stopped");
  const stopCommit = git(ws.path, "rev-parse", "HEAD");
  expect(stopCommit).not.toBe(t2.checkpointCommit);
  expect(git(ws.path, "log", "-1", "--format=%B")).toContain(`OpenDots-Stop: ${t3.id}`);
  expect(commitFiles(ws, stopCommit)).toEqual(["src/c.ts"]);
  // 工作目录里只剩产物没提交。
  expect(git(ws.path, "status", "--porcelain", "-uall").split("\n").sort()).toEqual(["?? coverage.out", "?? dist/app.js"]);
}, sandboxTestTimeout);

test("场景 19：产物被删掉或加进 .gitignore 后从清单里移除，之后同名的正常文件照常提交", async () => {
  const w = world();
  s = await Scenario.create({ mockWindowsCommands: true, script: w.script });
  const sc = s;
  // 只有还没有 src/.no-build 时才留下产物。
  await approveCheck(sc, process.platform === "win32" ? `if (-not (Test-Path src/.no-build)) { ${BUILD} }` : `if [ ! -f src/.no-build ]; then ${BUILD}; fi`);
  const ws = await openWorktree(sc, "build");
  const agentId = await spawn(sc, w.jobs, ws, { files: { "src/a.ts": "export const a = 1;\n" } }, ["src/**", ".gitignore", "coverage.out"]);
  expect([...sc.get("workspaces", ws.id).artifacts].sort()).toEqual(["coverage.out", "dist/app.js"]);

  // 第 2 轮：Agent 把 dist/ 加进 .gitignore，删掉 coverage.out，之后的检查不再留下产物。
  const t2 = await again(sc, w.jobs, agentId, { files: { ".gitignore": "dist/\n", "coverage.out": null, "src/.no-build": "" } });
  expect(commitFiles(ws, t2.checkpointCommit!)).toEqual([".gitignore", "src/.no-build"]);
  expect(sc.get("checkRuns", t2.checkRunId!).artifacts).toEqual([]);
  // 6.4：dist/app.js 已被忽略、coverage.out 已被删掉，都从清单里移除。
  expect.soft(sc.get("workspaces", ws.id).artifacts).toEqual([]);

  // 第 3 轮：Agent 有意写了一个 coverage.out（比如测试数据）：它不再是产物，照常提交。
  const t3 = await again(sc, w.jobs, agentId, { files: { "coverage.out": "测试数据\n" } });
  expect(t3.checkpointCommit).toMatch(/^[0-9a-f]{40}$/);
  expect(commitFiles(ws, t3.checkpointCommit!)).toEqual(["coverage.out"]);
}, sandboxTestTimeout);
