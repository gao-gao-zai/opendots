// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 102（m4-spec 12.5；4.2、6.2、9.2、13.1，第 15 节第 1、16 条，D-170）：归档 Agent。
// 归档时：这一代的代理令牌、汇报令牌作废；Agent 自己的状态目录（dsh 的 home、启动目录、补丁配置、AGENTS.md）删掉；
// 智能体的进程树整棵结束，没有残留（子进程、孙进程、另开进程组的后代都算）。
// 重新打开后，会话文件已经删了：下一轮开新会话，开头附接续说明，状态目录重新建，令牌是新的。
// 智能体进程换成一个会自己起子孙进程的 node（FakeAcp 的 childCommand），它把各进程号写进测试的临时目录。
// 模型接口的上游是本机的一个假服务（127.0.0.1），用来证明归档前令牌能用、归档后被拒。
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { checkReportServer } from "@opendots/adapter-acp";
import { FakeAcp, type Scenario } from "../src/index.ts";
import { DEEPSEEK_SECRET, DSH, acpScenario, alive, bearerOf, enableDsh, processesOf, reach, spawnApproved, stateDirOf, waitFile, worktree } from "./m4-acp-helpers.ts";

let s: Scenario | null = null;
let upstream: Server | null = null;
let pidDir: string | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
  await new Promise<void>((r) => (upstream ? upstream.close(() => r()) : r()));
  upstream = null;
  if (pidDir) rmSync(pidDir, { recursive: true, force: true });
  pidDir = null;
});

/**
 * 真子进程：起一个 sh（它再起一个 sleep）和一个另开进程组的 node（detached），把进程号写成 <目录>/<自己的进程号>.json。
 * 自己不因标准输入关闭而退出：结束它全靠平台的进程管理器。
 */
const TREE_SRC = `
const { spawn } = require("node:child_process");
const { writeFileSync, renameSync } = require("node:fs");
const { join } = require("node:path");
const dir = process.argv[1];
const sh = spawn("sh", ["-c", "sleep 300 & echo $!; wait"], { stdio: ["ignore", "pipe", "ignore"] });
const daemon = spawn(process.execPath, ["-e", "setInterval(() => {}, 3600000)"], { detached: true, stdio: "ignore" });
sh.stdout.once("data", (d) => {
  const f = join(dir, process.pid + ".json");
  writeFileSync(f + ".tmp", JSON.stringify({ root: process.pid, child: sh.pid, grandchild: Number(String(d).trim()), daemon: daemon.pid }));
  renameSync(f + ".tmp", f);
});
setInterval(() => {}, 3600000);
`;

/** Windows 的真 Node 子孙树；detached 后代照样继承平台的 Job，不依赖 sh/sleep。 */
const WINDOWS_CHILD_SRC = `
const { spawn } = require("node:child_process");
const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 3600000)"], { stdio: "ignore", windowsHide: true });
process.stdout.write(String(grandchild.pid));
setInterval(() => {}, 3600000);
`;
const WINDOWS_TREE_SRC = `
const { spawn } = require("node:child_process");
const { writeFileSync, renameSync } = require("node:fs");
const { join } = require("node:path");
const dir = process.argv[1];
const child = spawn(process.execPath, ["-e", ${JSON.stringify(WINDOWS_CHILD_SRC)}], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
const daemon = spawn(process.execPath, ["-e", "setInterval(() => {}, 3600000)"], { detached: true, stdio: "ignore", windowsHide: true });
child.stdout.once("data", (data) => {
  const file = join(dir, process.pid + ".json");
  writeFileSync(file + ".tmp", JSON.stringify({ root: process.pid, child: child.pid, grandchild: Number(String(data)), daemon: daemon.pid }));
  renameSync(file + ".tmp", file);
});
setInterval(() => {}, 3600000);
`;

interface TreePids {
  root: number;
  child: number;
  grandchild: number;
  daemon: number;
}

/** 本机的假模型接口上游：记下收到的请求（路径、认证头），回一个模型列表。 */
async function fakeUpstream(): Promise<{ url: string; seen: { path: string; auth: string | undefined }[] }> {
  const seen: { path: string; auth: string | undefined }[] = [];
  const srv = createServer((req, res) => {
    seen.push({ path: req.url ?? "", auth: req.headers.authorization });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "deepseek-v4-pro", type: "model" }] }));
  });
  upstream = srv;
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const addr = srv.address();
  if (!addr || typeof addr === "string") throw new Error("假上游没起来");
  return { url: `http://127.0.0.1:${addr.port}/anthropic`, seen };
}

test("场景 102：归档 Agent：代理令牌和汇报令牌作废，状态目录删掉，进程树不留残余；重新打开后开新会话，附接续说明", async () => {
  pidDir = mkdtempSync(join(tmpdir(), "opendots-s102-"));
  const up = await fakeUpstream();
  let n = 0;
  const fake: FakeAcp = new FakeAcp({
    childCommand: { command: process.execPath, args: ["-e", process.platform === "win32" ? WINDOWS_TREE_SRC : TREE_SRC, pidDir] },
    agent: (ctx) => ({
      prompt: async (t) => {
        n += 1;
        await t.chunk(`第 ${n} 轮的回复`, `m${n}`);
        await fake.submitReport(ctx.spec.agentId!, { status: "done", summary: `第 ${n} 轮做完了` });
        return "end_turn";
      },
    }),
  });
  s = await acpScenario(fake);
  const sc = s;
  await enableDsh(sc, { upstreamUrl: up.url });
  const wsId = await worktree(sc, "archive");
  const brief = "整理一下 docs。完成后用 submit_report 汇报。";
  const { agentId } = await spawnApproved(sc, { title: "整理文档", brief, workspaceId: wsId, preset: "workspace_write", agent: "deepseek-harness" });
  await reach(sc, "第一轮跑完", () => sc.get("agents", agentId).status === "completed");
  expect(fake.errors).toEqual([]);

  const first = processesOf(fake, agentId)[0]!;
  const pidFile = join(pidDir, `${first.real.pid}.json`);
  await waitFile(pidFile);
  const tree = JSON.parse(readFileSync(pidFile, "utf8")) as TreePids;
  expect(tree.root).toBe(first.real.pid);
  for (const pid of [tree.root, tree.child, tree.grandchild, tree.daemon]) expect(alive(pid), `进程 ${pid} 应该还在`).toBe(true);

  const dir = stateDirOf(sc, agentId);
  expect(existsSync(join(dir, "home", "AGENTS.md"))).toBe(true);
  expect(existsSync(join(dir, "home", "opendots-patch.yml"))).toBe(true);
  expect(existsSync(join(dir, "launch"))).toBe(true);

  // 归档前：这一代的代理令牌能用，代理把它换成真密钥发给上游；汇报令牌也认。
  const proxyToken = first.spec.env.DEEPSEEK_API_KEY!;
  const base = sc.app.modelProxy.baseUrl(DSH);
  const ok = await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${proxyToken}` } });
  expect(ok.status).toBe(200);
  expect(up.seen).toEqual([{ path: "/anthropic/v1/models", auth: `Bearer ${DEEPSEEK_SECRET}` }]);
  const mcp = fake.reportServer(agentId)!;
  const mcpToken = bearerOf(mcp);
  expect(await checkReportServer({ name: "opendots", url: mcp.url, bearerToken: mcpToken })).toEqual({ ok: true });

  const oldSession = sc.get("agents", agentId).nativeThreadId;
  expect(oldSession).toBeTruthy();

  // 你归档它：做完了的 Agent 当场归档，接着结束进程树、删状态目录。
  const archived = (await sc.run("user", { type: "agent.archive", payload: { agentId } })) as { status: string };
  expect(archived.status).toBe("archived");
  await reach(sc, "进程退出", () => sc.find("processes", { agentId }).every((p) => p.status !== "running"));
  expect(sc.get("agents", agentId).status).toBe("archived");
  const rec = sc.find("processes", { agentId }).find((p) => p.pid === first.real.pid)!;
  expect(rec).toMatchObject({ status: "exited", terminateReason: "archive" });
  expect(first.child.isExited).toBe(true);

  // 进程树：根、子、孙、detached node 都没了（Linux 的子孙仍为 sh/sleep）。
  for (const pid of [tree.root, tree.child, tree.grandchild, tree.daemon]) expect(alive(pid), `进程 ${pid} 还在`).toBe(false);
  // 状态目录整个删掉（home 里的会话文件、补丁配置、AGENTS.md，启动目录）。
  expect(existsSync(dir)).toBe(false);
  // 代理令牌作废：查不到，用它请求代理被 401 拒绝，上游没再收到请求。
  expect(sc.app.proxyTokens.lookup(proxyToken)).toBeNull();
  const denied = await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${proxyToken}` } });
  expect(denied.status).toBe(401);
  expect(up.seen).toHaveLength(1);
  // 汇报令牌也作废了。
  expect(await checkReportServer({ name: "opendots", url: mcp.url, bearerToken: mcpToken })).toMatchObject({ ok: false, reason: "unauthorized" });

  // 重新打开：会话文件已经删了，不再记原来的会话编号。
  await sc.run("user", { type: "agent.reopen", payload: { agentId } });
  expect(sc.get("agents", agentId)).toMatchObject({ status: "idle", nativeThreadId: null, sessionLoaded: false });

  // 给它发消息：新进程、新会话（不试 resume），开头附接续说明。
  await sc.run("user", { type: "agent.message.send", payload: { agentId, text: "接着把 docs/README 也理一下", mode: "queue", from: "user" } });
  await reach(sc, "重新打开后第二轮跑完", () => sc.find("agentTurns", { agentId }).length === 2 && sc.get("agents", agentId).status === "completed");
  expect(fake.errors).toEqual([]);
  const procs = processesOf(fake, agentId);
  expect(procs).toHaveLength(2);
  const a2 = procs[1]!.agent;
  expect(a2.resumes).toEqual([]);
  expect(a2.loads).toEqual([]);
  expect(a2.newSessions.map((x) => x.cwd)).toEqual([sc.get("workspaces", wsId).path]);
  const newSession = sc.get("agents", agentId).nativeThreadId;
  expect(newSession).toBeTruthy();
  expect(newSession).not.toBe(oldSession);
  const text = a2.prompts[0]!.text;
  expect(text).toContain("【平台的接续说明】原来的会话没法恢复，这是一个新会话。");
  expect(text).toContain(`【原来的任务简报】\n${brief}`);
  expect(text).toContain("【你最近一次的汇报】\n状态：done\n做了什么：第 1 轮做完了");
  expect(text.indexOf("【平台的接续说明】")).toBeLessThan(text.indexOf("【用户】接着把 docs/README 也理一下"));

  // 状态目录重新建好；新一代的令牌是新的，能用。
  expect(stateDirOf(sc, agentId)).toBe(dir);
  expect(existsSync(join(dir, "home", "AGENTS.md"))).toBe(true);
  const newProxy = procs[1]!.spec.env.DEEPSEEK_API_KEY!;
  expect(newProxy).not.toBe(proxyToken);
  expect(sc.app.proxyTokens.lookup(newProxy)).toMatchObject({ agentId, generation: sc.get("agents", agentId).generation });
  expect(bearerOf(fake.reportServer(agentId))).not.toBe(mcpToken);
  expect(sc.find("agentTurns", { agentId }).map((t) => t.report?.summary).sort()).toEqual(["第 1 轮做完了", "第 2 轮做完了"]);
});
