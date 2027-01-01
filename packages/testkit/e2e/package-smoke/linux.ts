// SPDX-License-Identifier: GPL-3.0-or-later
// 包冒烟的 Linux 部分（m6-spec 11.2 第 1～9 步）：把 linux-x64 的 tar.gz 解到临时目录，用假托盘（fake-tray.ts）照托盘的做法起
// 包里的 `node/bin/node app/server.mjs --control-stdio`，一步步断言。入口和用法见 ../package-smoke.ts。
//
// 三台"机器"（FakeTray：各自的临时 HOME、TMPDIR、数据目录、只有 git 和包里的 node 的 PATH，端口 0）：
// - A：第 1～8 步的主线（起服务、配对、静态文件、信息搜集、Claude 探测、opendots-mcp、派 Agent、暂停继续关闭、关 stdin）；
// - B：第 8 步的 kill -9：PATH 里多一个不退出的假 dsh，探测 DeepSeek Harness 让服务挂着一个子进程，kill -9 服务，再起，看对账；
// - C：第 5 步的回归（4.2）：不带 --control-stdio 的终端模式，启动的几行在 stdout、stdin 上的 JSON-RPC 没人理、关掉 stdin 照常跑。
// 第 9 步的断言在全程收集的东西上做（stderr、文件、事件库、命令行、打开的文件），最后一起查。
//
// 不调任何真模型、不联网：Dot 和信息搜集的模型是 testkit 的 FakeResponses（127.0.0.1，端口 0），服务的环境变量给
// OPENAI_API_KEY=sk-fake-…；信息搜集抓的是 http://[3ffe::1]/doc（6bone，早已不路由），服务的 HTTP_PROXY 指到本机的假 CONNECT
// 代理，代理一律转到本机的假网页；codex、claude、dsh 都是假的脚本。只结束自己起的进程（TrayRun 的子进程、记下的假 dsh 的 pid）。
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { CLAUDE_TESTED_CLI_VERSION, CLAUDE_TESTED_SDK_VERSION } from "@opendots/adapter-claude";
import { DEEPSEEK_HARNESS_RUNTIME_ID } from "@opendots/contracts";
import {
  FakeResponses,
  FakeTray,
  FakeWebServer,
  htmlPage,
  pairViaTray,
  pidAlive,
  realHomes,
  responsesInput,
  responsesText,
  trayWebClient,
  type FakeResponsesReply,
  type FakeResponsesRequest,
  type TrayRun,
  type TrayWebCall,
} from "../../src/index.ts";
import { ConnectProxy, fakeClaudeSdk, hangingDsh, ipv6Routed, recordingCodex, waitDshPid, type CodexStub } from "./fakes.ts";
import { smokeBuiltinToolHost } from "./builtin.ts";
import { cmdline, descendants, diffSnapshots, environ, filesUnder, inside, openFiles, snapshotTree, writesOutside } from "./proc.ts";

export interface LinuxSmokeOptions {
  repo: string;
  tarball: string;
  version: string;
  /** 放临时东西的目录（isolateProcessHome 之后的 TMPDIR 下面，进程退出时删）。 */
  work: string;
  /** 第 7 步：dispatch 是第 18 题的退路 (a)；full 是 (b)，还没写。 */
  codex: "dispatch" | "full";
}

export class SmokeError extends Error {}

/** 断言，过了打印一行。 */
function pass(cond: unknown, what: string, detail?: () => string): asserts cond {
  if (!cond) throw new SmokeError(`没通过：${what}${detail ? `\n${detail()}` : ""}`);
  console.log(`    ok  ${what}`);
}

/** 一直问到 fn 给出值（不是 null、undefined、false）；服务先退出了、到了时间就报错。间隔 100 毫秒，和配对页的轮询一样。 */
async function until<T>(label: string, fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, o: { timeoutMs?: number; run?: TrayRun } = {}): Promise<T> {
  const deadline = Date.now() + (o.timeoutMs ?? 30_000);
  for (;;) {
    const v = await fn();
    if (v !== null && v !== undefined && v !== false) return v;
    if (o.run?.exit) throw new SmokeError(`等${label}时服务退出了（${JSON.stringify(o.run.exit)}）\n${o.run.stderrTail()}`);
    if (Date.now() >= deadline) throw new SmokeError(`等${label}超时（${o.timeoutMs ?? 30_000} 毫秒）`);
    await delay(100);
  }
}

async function body<T>(res: Response | Promise<Response>, what: string): Promise<T> {
  const r = await res;
  const text = await r.text();
  if (!r.ok) throw new SmokeError(`${what} → HTTP ${r.status}：${text.slice(0, 600)}`);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new SmokeError(`${what} 返回的不是 JSON：${text.slice(0, 300)}`);
  }
}

interface ListOf<T> {
  items: T[];
}

/** 命令路由的返回。 */
interface CommandReply {
  commandId: string;
  result: Record<string, unknown> | null;
}

/** 6 位数字单独出现（前后不是数字）。 */
function hasCode(text: string, code: string): boolean {
  return new RegExp(`(?<![0-9])${code}(?![0-9])`).test(text);
}

/** function_call_output 的个数和原文。 */
function outputsOf(b: unknown): string[] {
  return responsesInput(b)
    .filter((i) => i.type === "function_call_output")
    .map((i) => (typeof i.output === "string" ? i.output : JSON.stringify(i.output)));
}

function findIn(outputs: string[], key: string): string | null {
  for (const o of [...outputs].reverse()) {
    const m = new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`).exec(o);
    if (m) return m[1]!;
  }
  return null;
}

function call(name: string, args: Record<string, unknown>): FakeResponsesReply {
  return { kind: "ok", items: [{ type: "function_call", name, arguments: JSON.stringify(args) }] };
}

function allModelRequestsArePostResponses(srv: FakeResponses): boolean {
  return srv.requests.length > 0 && srv.requests.every((r: FakeResponsesRequest) => r.method === "POST" && r.path === "/v1/responses");
}

/** 全程收集、第 9 步用的东西。 */
interface Evidence {
  /** 托盘核对用的 6 位数字：哪里都不能有（stdout 只许出现在 pair.confirm 里）。 */
  codes: string[];
  /** 等待凭证、会话 Cookie：哪里都不能有。 */
  tokens: string[];
  /** 外部程序令牌的配对码和令牌：领取的命令行按设计带配对码，令牌文件在 HOME 里，所以只查 stderr、日志、事件、服务的命令行。 */
  apiSecrets: string[];
  /** 服务和它的子孙进程的命令行（采样）。 */
  cmdlines: { where: string; text: string }[];
  /** 假的程序自己记下的命令行。 */
  fakeArgv: { where: string; text: string }[];
  /** 子进程手里有没有服务的 0、1、2（控制通道）。 */
  childFds: { where: string; fds: Record<string, string>; serverPipes: string[] }[];
  /** 以写方式打开、在临时根目录以外的文件。 */
  writes: string[];
  /** 服务的 HOME、TMPDIR 等（/proc/<pid>/environ）。 */
  envs: { where: string; env: Record<string, string>; root: string }[];
  runs: { name: string; run: TrayRun; tray: FakeTray }[];
  /** 子进程记下的 HOME、TMPDIR。 */
  childHomes: { where: string; home: string | null; tmpdir: string | null; root: string }[];
}

/** 服务的 0、1、2 指向什么（pipe:[…]）。 */
function serverPipes(pid: number): string[] {
  return ["0", "1", "2"].map((fd) => {
    try {
      return readlinkSync(`/proc/${pid}/fd/${fd}`);
    } catch {
      return "";
    }
  });
}

/** 采一次样：服务和子孙进程的命令行、打开的文件、子进程手里的 fd。 */
function sample(ev: Evidence, where: string, run: TrayRun, allowed: string[]): void {
  if (run.exit) return;
  const pipes = serverPipes(run.pid);
  const pids = [run.pid, ...descendants(run.pid)];
  for (const pid of pids) {
    const cmd = cmdline(pid);
    if (cmd) ev.cmdlines.push({ where: `${where}：${pid}`, text: cmd });
    const files = openFiles(pid);
    for (const f of writesOutside(files, allowed)) ev.writes.push(`${where}：${pid}（${cmd.slice(0, 80)}）fd ${f.fd} → ${f.target}`);
    if (pid !== run.pid) ev.childFds.push({ where: `${where}：${pid}（${cmd.slice(0, 80)}）`, fds: Object.fromEntries(files.map((f) => [f.fd, f.target])), serverPipes: pipes });
  }
}

/** 起来、等 hello、托盘回 hello、等到 open。 */
async function openRun(tray: FakeTray, version: string, nodeVersion: string): Promise<{ run: TrayRun; port: number; url: string }> {
  const run = tray.launch();
  const hello = await run.waitFor("hello");
  if (hello.version !== version || hello.node !== nodeVersion || hello.pid !== run.pid) throw new SmokeError(`hello 不对：${JSON.stringify(hello)}（要 version ${version}、node ${nodeVersion}、pid ${run.pid}）`);
  run.hello();
  const s = await run.waitForState((x) => x.phase === "open", { label: "state.phase 是 open", timeoutMs: 60_000 });
  return { run, port: Number(new URL(s.url!).port), url: s.url! };
}

async function expectCleanExit(run: TrayRun, reason: "tray" | "eof"): Promise<void> {
  const exit = await run.waitExit(60_000);
  pass(exit.code === 0 && exit.signal === null, `退出码 0（${JSON.stringify(exit)}）`, () => run.stderrTail());
  pass(JSON.stringify(run.of("bye")) === JSON.stringify([{ t: "bye", reason }]) && run.messages.at(-1)?.t === "bye", `最后一条是 bye {reason: "${reason}"}，只有一条`);
  pass(run.nonProtocol.length === 0, "stdout 上每一行都是协议", () => run.nonProtocol.join("\n"));
}

function gitEnv(home: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    LANG: "C.UTF-8",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
    GIT_AUTHOR_NAME: "smoke",
    GIT_AUTHOR_EMAIL: "smoke@example.test",
    GIT_COMMITTER_NAME: "smoke",
    GIT_COMMITTER_EMAIL: "smoke@example.test",
  };
}

function git(args: string[], env: Record<string, string>): string {
  const r = spawnSync("git", args, { env, encoding: "utf8" });
  if (r.status !== 0) throw new SmokeError(`git ${args.join(" ")} 失败：${r.stderr}`);
  return r.stdout.trim();
}

/** opendots-mcp 的桥接：initialize、tools/list、调一个只读工具；关 stdin 等它退出。返回工具名和调用结果。 */
async function mcpRoundtrip(node: string, shim: string, tokenFile: string, base: string, env: Record<string, string>): Promise<{ tools: string[]; call: { isError: boolean; text: string }; exit: number | null; stderr: string }> {
  const child = spawn(node, [shim, "--token-file", tokenFile, "--url", base], { env, stdio: ["pipe", "pipe", "pipe"] });
  const replies = new Map<number, Record<string, unknown>>();
  let buf = "";
  let stderr = "";
  let wake: (() => void) | null = null;
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (d: string) => {
    buf += d;
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      const m = JSON.parse(line) as Record<string, unknown>;
      if (typeof m.id === "number") replies.set(m.id, m);
    }
    wake?.();
  });
  child.stderr.on("data", (d: string) => (stderr += d));
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  const ask = async (id: number, method: string, params: unknown): Promise<Record<string, unknown>> => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    const deadline = Date.now() + 20_000;
    while (!replies.has(id)) {
      if (Date.now() > deadline) throw new SmokeError(`opendots-mcp 没回 ${method}：${stderr.slice(-500)}`);
      await Promise.race([new Promise<void>((r) => (wake = r)), delay(500)]);
    }
    return replies.get(id)!;
  };
  try {
    await ask(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "package-smoke", version: "0" } });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    const list = await ask(2, "tools/list", {});
    const tools = ((list.result as { tools?: { name: string }[] } | undefined)?.tools ?? []).map((t) => t.name);
    const r3 = await ask(3, "tools/call", { name: "opendots_overview", arguments: {} });
    const res = r3.result as { isError?: boolean; content?: unknown } | undefined;
    child.stdin.end();
    const exit = await Promise.race([exited, delay(15_000).then(() => "late" as const)]);
    if (exit === "late") {
      child.kill("SIGKILL");
      throw new SmokeError("关掉 stdin 以后 opendots-mcp 15 秒没退出");
    }
    return { tools, call: { isError: res?.isError === true || r3.error !== undefined, text: JSON.stringify(res ?? r3.error).slice(0, 300) }, exit, stderr };
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

/** 不带参数跑 opendots-mcp：用法只打印一遍，退出码 2。 */
function usageOnce(node: string, shim: string, env: Record<string, string>): { status: number | null; count: number; stdout: string } {
  const r = spawnSync(node, [shim], { env, encoding: "utf8", timeout: 20_000 });
  return { status: r.status, count: r.stderr.split("用法：").length - 1, stdout: r.stdout };
}

/**
 * 跑启动脚本的 --version（照构建第 7 步的自检，lib/self-check.ts）：临时 HOME、配置目录、数据目录，端口 0；
 * PATH 只有系统目录（脚本是 /bin/sh，要 dirname）。--version 不该建数据目录。
 */
function launcherVersion(path: string, scratchParent: string): { status: number | null; stdout: string; stderr: string; madeDataDir: boolean } {
  mkdirSync(scratchParent, { recursive: true });
  const scratch = mkdtempSync(join(scratchParent, "v-"));
  const dataDir = join(scratch, "data");
  const env = { PATH: "/usr/bin:/bin", HOME: scratch, XDG_CONFIG_HOME: join(scratch, ".config"), TMPDIR: scratch, OPENDOTS_DATA_DIR: dataDir, OPENDOTS_PORT: "0", LANG: "C.UTF-8" };
  const r = spawnSync(path, ["--version"], { env, cwd: scratch, encoding: "utf8", timeout: 30_000 });
  return { status: r.status, stdout: r.stdout ?? "", stderr: `${r.stderr ?? ""}${r.error ? `\n${r.error.message}` : ""}`, madeDataDir: existsSync(dataDir) };
}

export async function runLinuxSmoke(o: LinuxSmokeOptions): Promise<void> {
  const t0 = Date.now();
  const timings: string[] = [];
  // 不挡后面步骤的断言（check）没过的：记下，全部跑完再算没通过
  const later: string[] = [];
  const check = (cond: unknown, what: string, detail?: () => string): void => {
    if (cond) {
      console.log(`    ok  ${what}`);
      return;
    }
    const d = detail?.() ?? "";
    console.log(`    不对 ${what}${d ? `\n         ${d.split("\n").join("\n         ")}` : ""}`);
    later.push(`${what}${d ? `（${d.split("\n")[0]}）` : ""}`);
  };
  const step = async (title: string, fn: () => Promise<void>) => {
    const s = Date.now();
    console.log(`\n== ${title}`);
    await fn();
    const ms = Date.now() - s;
    timings.push(`${title}：${(ms / 1000).toFixed(1)} 秒`);
    console.log(`   （${(ms / 1000).toFixed(1)} 秒）`);
  };

  // ---------- 准备：解包、假东西 ----------
  const installParent = join(o.work, "install");
  mkdirSync(installParent, { recursive: true });
  const tar = spawnSync("tar", ["-xzf", o.tarball, "-C", installParent], { encoding: "utf8" });
  if (tar.status !== 0) throw new SmokeError(`解不开 ${o.tarball}：${tar.stderr}`);
  const root = realpathSync(join(installParent, `opendots-${o.version}-linux-x64`));
  const pkgNode = join(root, "node", "bin", "node");
  await smokeBuiltinToolHost(root, join(o.work, "builtin"));
  const serverEntry = join(root, "app", "server.mjs");
  const buildJson = JSON.parse(readFileSync(join(root, "app", "build.json"), "utf8")) as { version: string; commit: string; builtAt: string; node: string; platform: string; arch: string; channel: string };
  const installBefore = snapshotTree(root);
  const homes = realHomes();
  const realDataDirs = homes.map((h) => join(h, ".opendots"));
  const realDataBefore = new Map(realDataDirs.map((d) => [d, existsSync(d)]));
  console.log(`解到 ${root}（build.json：${JSON.stringify(buildJson)}）`);

  const ev: Evidence = { codes: [], tokens: [], apiSecrets: [], cmdlines: [], fakeArgv: [], childFds: [], writes: [], envs: [], runs: [], childHomes: [] };
  const extraPids: number[] = [];
  const closers: (() => Promise<void>)[] = [];
  const trays: FakeTray[] = [];
  const server = { node: pkgNode, entry: serverEntry };

  const page = { title: "包冒烟的假网页", text: "这一段是包冒烟用的正文：橙色的猫住在第三层楼。" };
  const site = await FakeWebServer.start({ routes: { "/doc": htmlPage(page.title, `${page.text}\n\n第二段，没有别的意思。`) } });
  closers.push(() => site.close());
  const proxy = await ConnectProxy.start(site.port);
  closers.push(() => proxy.close());
  const targetUrl = "http://[3ffe::1]/doc";

  let web_: TrayWebCall | null = null;
  // Dot（信息搜集）：先调 info_search，之后一律回一句话
  const dotInfo = new FakeResponses({ script: (req) => (outputsOf(req.body).length === 0 ? call("info_search", { mode: "web", question: "假网页上写了什么？" }) : responsesText("知道了。")) });
  // 信息搜集的模型：fetch_url → submit_result → 一句话
  const infoModel = new FakeResponses({
    script: (req) => {
      const n = outputsOf(req.body).length;
      if (n === 0) return call("fetch_url", { url: targetUrl });
      if (n === 1)
        return call("submit_result", { summary: "网页上说橙色的猫住在第三层楼。", findings: [{ claim: "橙色的猫住在第三层楼", sourceRefs: [1] }], sources: [{ n: 1, kind: "url", ref: targetUrl, title: page.title }] });
      return responsesText("交了。");
    },
  });
  // Dot（派活，场景 1 的干跑）：work_order_open → workspace_request → agent_spawn → 一句话（照 0 核对 F7）
  let projectId: string | null = null;
  let workOrderId: string | null = null;
  const dotWork = new FakeResponses({
    script: async (req) => {
      const outs = outputsOf(req.body);
      if (outs.length === 0) return call("work_order_open", { title: "加说明", description: "在仓库里加一份说明" });
      if (outs.length === 1) {
        workOrderId = findIn(outs, "workOrderId") ?? (await body<ListOf<{ id: string }>>(web_!("GET", "/work-orders"), "GET /work-orders")).items[0]?.id ?? null;
        return call("workspace_request", { projectId, kind: "worktree", shortName: "notes" });
      }
      if (outs.length === 2) {
        // 项目根目录本身也是一个工作区（project_root），要的是刚申请的 worktree
        const workspaceId = findIn(outs, "workspaceId") ?? (await body<ListOf<{ id: string; kind: string }>>(web_!("GET", "/workspaces"), "GET /workspaces")).items.find((w) => w.kind === "worktree")?.id ?? null;
        return call("agent_spawn", { title: "写说明", brief: "在仓库根目录加 NOTES.md。完成后用 submit_report 汇报。", workspaceId, workOrderId, preset: "workspace_write", changeScope: ["NOTES.md"] });
      }
      return responsesText("已经派 Agent 去写说明了。");
    },
  });
  for (const m of [dotInfo, infoModel, dotWork]) {
    await m.start();
    closers.push(() => m.stop());
  }
  const modelRef = (m: FakeResponses) => ({ provider: "openai", modelId: "gpt-5", baseUrl: m.baseUrl });
  const serverEnv = { OPENAI_API_KEY: "sk-fake-package-smoke", HTTP_PROXY: proxy.url, NO_PROXY: "127.0.0.1,localhost,::1" };

  const trayA = new FakeTray({ root: join(o.work, "a"), server, bin: { node: { link: pkgNode } }, env: serverEnv });
  trays.push(trayA);
  const allowedA = [trayA.root];
  const nodeVersion = `v${buildJson.node}`;

  let runA!: TrayRun;
  let portA = 0;
  let urlA = "";
  let web!: TrayWebCall;
  let cookieA = "";
  try {
    // ---------- 第 1 步 ----------
    await step("第 1 步：node/bin/node app/server.mjs --control-stdio，端口 0：hello、state open", async () => {
      ({ run: runA, port: portA, url: urlA } = await openRun(trayA, o.version, nodeVersion));
      ev.runs.push({ name: "A", run: runA, tray: trayA });
      const hello = runA.of("hello")[0]!;
      pass(hello.version === o.version && hello.node === nodeVersion && hello.pid === runA.pid, `hello：version ${hello.version}、node ${hello.node}（包里的 Node）、pid 是起的那个进程`);
      pass(cmdline(runA.pid) === `${pkgNode} ${serverEntry} --control-stdio`, `进程的命令行是 ${pkgNode} ${serverEntry} --control-stdio`, () => cmdline(runA.pid));
      const open = runA.lastState()!;
      pass(/^http:\/\/127\.0\.0\.1:\d+\/$/.test(open.url ?? "") && portA !== 7787 && portA > 0, `state {phase: open, url: ${open.url}}，端口是系统给的（不是 7787）`);
      pass(open.dataDir === trayA.dataDir && open.version === o.version && open.paused === null, `state 的 dataDir 是临时数据目录、version ${open.version}、没暂停`);
      pass(!runA.stderr().includes("配对链接") && !runA.stderr().includes("/pair?code="), "控制模式下 stderr 里没有配对链接");
      const env = environ(runA.pid);
      ev.envs.push({ where: "A 的服务", env, root: trayA.root });
      sample(ev, "A 刚起来", runA, allowedA);
    });

    // ---------- 第 2 步 ----------
    await step("第 2 步：托盘点'配对新的浏览器'，配对页申请、核对、拿会话 Cookie；GET /system", async () => {
      let from = runA.messages.length;
      runA.send({ t: "open" });
      const first = await runA.waitFor("open.url", () => true, { from });
      pass(first.url === `${urlA}pair`, `还没有网页会话时"打开"回不带码的配对页 ${first.url}`);
      const pair = await pairViaTray(runA, portA);
      ev.codes.push(pair.code);
      ev.tokens.push(pair.waitCookie.split("=")[1]!, pair.cookie.split("=")[1]!);
      pass(/^\d{6}$/.test(pair.code), "托盘收到 pair.confirm（6 位数字和配对页的一样），回'是我'后配对页拿到会话 Cookie");
      cookieA = pair.cookie;
      // 同步检查启动脚本时，服务可能已关闭空闲连接，而本进程还没处理关闭事件。
      // 每次请求都新建连接，避免复用失效的 socket 或重试写请求。
      web = trayWebClient(portA, pair.cookie, { keepAlive: false });
      web_ = web;
      const sys = await body<{
        version: string;
        dataDir: string;
        checks: { node: { ok: boolean; version: string }; sqlite: { fts5: boolean; trigram: boolean; version: string | null }; git: { ok: boolean; version: string | null } };
        install?: { channel: string; installDir: string | null; appDir: string | null; nodePath: string; nodeVersion: string; arch: string; commit: string | null; builtAt: string | null };
        tray?: { connected: boolean; trayVersion: string | null };
      }>(web("GET", "/system"), "GET /system");
      const inst = sys.install;
      pass(inst?.channel === "tar", `install.channel 是 tar（${inst?.channel}）`);
      pass(inst.installDir === root && inst.appDir === join(root, "app") && inst.nodePath === pkgNode, `install 的 installDir、appDir、nodePath 是解出来的目录和包里的 Node`, () => JSON.stringify(inst));
      pass(inst.nodeVersion === buildJson.node && inst.commit === buildJson.commit && inst.builtAt === buildJson.builtAt && inst.arch === "x64", `install 的 nodeVersion、commit、builtAt 和 build.json 一样（${inst.commit?.slice(0, 12)}）`, () => JSON.stringify(inst));
      const c = sys.checks;
      pass(c.node.ok && c.sqlite.fts5 && c.sqlite.trigram && c.git.ok, `自检全过：node ${c.node.version}、sqlite ${c.sqlite.version}（fts5、trigram）、git ${c.git.version}`, () => JSON.stringify(c));
      pass(sys.tray?.connected === true && sys.tray.trayVersion === "0.0.0-fake", "GET /system 的 tray 是连着的（假托盘的版本）");
      const files = readdirSync(join(root, "app", "migrations")).filter((f) => f.endsWith(".sql")).sort();
      const db = new DatabaseSync(join(trayA.dataDir!, "opendots.db"), { readOnly: true });
      let ran: { version: number; name: string }[];
      try {
        ran = db.prepare("SELECT version, name FROM schema_migrations ORDER BY version").all() as unknown as { version: number; name: string }[];
      } finally {
        db.close();
      }
      // 个数跟仓库里的迁移目录走，不写死（加迁移时这里不用跟着改）
      const want = readdirSync(new URL("../../../server/src/db/migrations/", import.meta.url)).filter((f) => f.endsWith(".sql")).sort();
      pass(
        want.length > 0 && JSON.stringify(files) === JSON.stringify(want) && JSON.stringify(ran.map((r) => r.name)) === JSON.stringify(files),
        `迁移 ${want.length} 个都跑了（${ran.map((r) => r.version).join("、")}），和 app/migrations 里的文件、仓库里的迁移目录一一对上`,
        () => JSON.stringify({ want, files, ran }),
      );
      from = runA.messages.length;
      runA.send({ t: "open" });
      const second = await runA.waitFor("open.url", () => true, { from });
      pass(second.url.startsWith(urlA) && !second.url.includes("/pair"), `有了网页会话以后"打开"回普通地址 ${second.url}`);
      sample(ev, "A 配对以后", runA, allowedA);
    });

    // ---------- 第 3 步 ----------
    await step("第 3 步：网页首页和资源文件（静态目录对）", async () => {
      const res = await fetch(urlA, { headers: { cookie: cookieA } });
      const html = await res.text();
      pass(res.status === 200 && (res.headers.get("content-type") ?? "").includes("text/html"), `GET / → 200 ${res.headers.get("content-type")}`);
      pass(html === readFileSync(join(root, "app", "web", "index.html"), "utf8"), "首页和 app/web/index.html 一字不差");
      const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+\.(?:js|css))"/g)].map((m) => m[1]!);
      pass(assets.length >= 2, `首页引用的资源：${assets.join("、")}`);
      for (const a of assets) {
        const r = await fetch(new URL(a, urlA));
        const buf = Buffer.from(await r.arrayBuffer());
        const want = readFileSync(join(root, "app", "web", a));
        pass(r.status === 200 && buf.equals(want), `GET ${a} → 200 ${r.headers.get("content-type")}，${buf.length} 字节，和包里的文件一样`);
      }
      const vite = await fetch(new URL("/.vite/license.md", urlA));
      pass(vite.status !== 200 || !(vite.headers.get("content-type") ?? "").includes("markdown"), `/.vite/license.md 不在静态目录里（${vite.status}）`);
    });

    // ---------- 第 4 步 ----------
    await step("第 4 步：信息搜集对假网页跑一次 fetch_url，走 info-worker.mjs", async () => {
      const routes = ipv6Routed("3ffe0000000000000000000000000001");
      pass(routes.length === 0, "这台机器没有到 3ffe::1 的路由（代理万一没生效，包也出不去）", () => routes.join("\n"));
      // 打包后 HTML 转 Markdown 只能在 info-worker.mjs 里：主包里没有 linkedom、readability、turndown（看 .map 的来源）
      const srcOf = (f: string) => (JSON.parse(readFileSync(join(root, "app", f), "utf8")) as { sources: string[] }).sources;
      const converters = /node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?(linkedom|@mozilla\/readability|turndown)\//;
      pass(!srcOf("server.mjs.map").some((s) => converters.test(s)) && srcOf("info-worker.mjs.map").some((s) => converters.test(s)), "linkedom、readability、turndown 只在 info-worker.mjs 里，server.mjs 里没有");
      await body(web("PATCH", "/settings", { patch: { info: { model: modelRef(infoModel) } } }), "PATCH /settings（info.model）");
      const dot = await body<CommandReply>(web("POST", "/dots", { name: "信息", model: modelRef(dotInfo) }), "POST /dots");
      const dotId = String(dot.result?.dotId ?? dot.result?.id);
      await body(web("POST", `/dots/${dotId}/messages`, { text: "帮我看看那个网页上写了什么" }), "POST /dots/:id/messages");
      const task = await until(
        "信息搜集任务结束",
        async () => {
          const l = await body<ListOf<{ id: string; status: string; failure: unknown; result: { submitted: boolean; summary: string } | null }>>(web("GET", "/info-tasks"), "GET /info-tasks");
          return l.items.find((t) => !["awaiting_approval", "queued", "running"].includes(t.status)) ?? null;
        },
        { run: runA, timeoutMs: 60_000 },
      );
      pass(task.status === "completed" && task.result?.submitted === true, `信息搜集任务 ${task.id} completed，交回了结果（${task.result?.summary}）`, () => JSON.stringify(task));
      const hits = site.requestsTo("/doc");
      pass(hits.length === 1 && hits[0]!.host === "[3ffe::1]", `假网页收到一次 GET /doc（Host: ${hits[0]?.host}）`);
      pass(JSON.stringify(proxy.connects) === JSON.stringify(["[3ffe::1]:80"]) && proxy.plain.length === 0, `服务经代理 CONNECT [3ffe::1]:80（检查过的 IP 字面量），代理没收到别的请求`, () => JSON.stringify(proxy));
      const pages = await body<ListOf<{ n: number; url: string; title: string }>>(web("GET", `/info-tasks/${task.id}/pages`), "GET /info-tasks/:id/pages");
      pass(pages.items.length === 1 && pages.items[0]!.title === page.title, `存下的网页：${JSON.stringify(pages.items)}`);
      const md = await body<{ markdown: string }>(web("GET", `/info-tasks/${task.id}/pages/1`), "GET /info-tasks/:id/pages/1");
      pass(md.markdown.includes(page.text) && !md.markdown.includes("<p>"), "转出来的 Markdown 有正文、没有 HTML 标签");
      const fed = infoModel.modelRequests.find((r) => outputsOf(r.body).some((x) => x.includes(page.text)));
      pass(fed !== undefined, "信息搜集的模型在 fetch_url 的结果里收到了正文");
      await until("Dot 收到信息搜集的结果", () => dotInfo.modelRequests.some((r) => JSON.stringify(r.body).includes("橙色的猫")), { run: runA, timeoutMs: 30_000 });
      pass(true, "Dot 收到了信息搜集交回的结果");
      sample(ev, "A 信息搜集以后", runA, allowedA);
    });

    // ---------- 第 5 步 ----------
    await step("第 5 步：Claude：假 SDK 起一次 runner 探测；服务进程没有接管 console（4.2 的回归）", async () => {
      const sdk = fakeClaudeSdk({ dataDir: trayA.dataDir!, recordDir: join(o.work, "claude-records"), sdkVersion: CLAUDE_TESTED_SDK_VERSION, cliVersion: CLAUDE_TESTED_CLI_VERSION });
      const rtPath = `/runtimes/${encodeURIComponent("rt:claude")}`;
      type Rt = { status: { state: string; version: string | null; models: string[]; message: string | null; probedAt: string | null } };
      const before = (await body<Rt>(web("GET", rtPath), `GET ${rtPath}`)).status.probedAt;
      await body(web("POST", `${rtPath}/probe`, {}), `POST ${rtPath}/probe`);
      const rt = await until(
        "Claude 的检测结果",
        async () => {
          const r = await body<Rt>(web("GET", rtPath), `GET ${rtPath}`);
          return r.status.probedAt !== before && r.status.probedAt !== null ? r : null;
        },
        { run: runA, timeoutMs: 90_000 },
      );
      pass(rt.status.state === "ready" && rt.status.models.includes("claude-fake-1"), `rt:claude 检测结果 ready，模型 ${rt.status.models.join("、")}，版本 ${rt.status.version}`, () => JSON.stringify(rt.status));
      const recs = sdk.records();
      pass(recs.length === 1, `假 SDK 的 query() 被调了一次（runner 进程 ${recs[0]?.pid}）`, () => JSON.stringify(recs));
      const rec = recs[0]!;
      const i = rec.argv.indexOf("--sdk");
      pass(rec.argv[0] === pkgNode && rec.argv[1] === join(root, "app", "claude-runner.mjs") && i > 0 && rec.argv[i + 1] === sdk.entry, `runner 是 ${rec.argv.slice(0, 2).join(" ")} --sdk <数据目录里的假 SDK>`, () => JSON.stringify(rec.argv));
      pass(rec.pathToClaudeCodeExecutable === sdk.claude, "runner 找到的 claude 是 SDK 自带的那个（假的）");
      ev.fakeArgv.push({ where: "claude-runner", text: rec.argv.join(" ") });
      ev.childFds.push({ where: `claude-runner ${rec.pid}`, fds: rec.fds, serverPipes: serverPipes(runA.pid) });
      ev.childHomes.push({ where: "claude-runner", home: rec.home, tmpdir: rec.tmpdir, root: trayA.root });
      // 控制模式下：往控制通道写一行 JSON-RPC，服务当坏行丢掉，stdout 上不会冒出 runner 的回复
      const from = runA.messages.length;
      runA.sendRaw('{"jsonrpc":"2.0","id":1,"method":"ping"}');
      runA.send({ t: "open" });
      await runA.waitFor("open.url", () => true, { from });
      pass(!runA.stdoutLines.some((l) => l.includes("jsonrpc") || l.includes("没有这个方法")) && runA.nonProtocol.length === 0, "控制通道上的 JSON-RPC 没人回（服务进程里没跑 runner 的 main），stdout 只有协议");

      // 终端模式（不带 --control-stdio，第 4.2 节的回归，不变量 12）：机器 C
      const trayC = new FakeTray({ root: join(o.work, "c"), server, bin: { node: { link: pkgNode } }, env: serverEnv });
      trays.push(trayC);
      const runC = trayC.launch({ args: [] });
      const started = await runC.waitForText("stdout", new RegExp(`OpenDots ${o.version.replaceAll(".", "\\.")} 已启动：(http://127\\.0\\.0\\.1:(\\d+))`), { label: "终端模式的启动行", timeoutMs: 60_000 });
      await runC.waitForText("stdout", /配对链接[^\n]*\n\s*http:\/\/127\.0\.0\.1:\d+\/pair\?code=/, { label: "终端模式的配对链接" });
      pass(true, `终端模式：stdout 有"OpenDots ${o.version} 已启动：${started[1]}"和带码的配对链接`);
      pass(!runC.stderr().includes("已启动") && !runC.stderr().includes("配对链接"), "启动的几行不在 stderr 里");
      runC.sendRaw('{"jsonrpc":"2.0","id":1,"method":"ping"}');
      runC.closeStdin();
      // 关掉 stdin 以后服务照常跑：首页还能取到，进程还在
      const after = await until("关掉 stdin 以后首页还能取", async () => {
        if (runC.exit) throw new SmokeError(`终端模式下关掉 stdin 服务退出了：${JSON.stringify(runC.exit)}\n${runC.stderrTail()}`);
        const r = await fetch(started[1]!).catch(() => null);
        return r && r.status === 200 ? r : null;
      });
      pass(after.status === 200 && runC.exit === null, "写一行 JSON-RPC、关掉 stdin 以后服务照常跑（首页 200）");
      pass(!runC.stdoutLines.some((l) => l.includes("jsonrpc") || l.includes("没有这个方法")), "stdin 上的 JSON-RPC 没人回");
      runC.child.kill("SIGTERM");
      const exit = await runC.waitExit(60_000);
      pass(exit.code === 0 && `${runC.stdoutLines.join("\n")}\n${runC.stderr()}`.includes("收到 SIGTERM"), `SIGTERM 以后"收到 SIGTERM"、退出码 0（${JSON.stringify(exit)}）`, () => runC.stderrTail());
      sample(ev, "A Claude 探测以后", runA, allowedA);
    });

    // ---------- 第 6 步 ----------
    await step("第 6 步：opendots-mcp.mjs 领令牌、调一次只读工具；经符号链接再跑；不带参数用法只打印一遍", async () => {
      const created = await body<{ pairingCode: string | null; result: { tokenId?: string } | null }>(web("POST", "/api-tokens", { name: "包冒烟", scope: "read" }), "POST /api-tokens");
      pass(typeof created.pairingCode === "string" && created.pairingCode.length > 0, "建了一个只读令牌，拿到配对码");
      ev.apiSecrets.push(created.pairingCode);
      const meta = await body<{ mcpShim: { nodePath: string; scriptPath: string | null; clientsDir: string } | null }>(web("GET", "/api-tokens"), "GET /api-tokens");
      const shim = join(root, "app", "opendots-mcp.mjs");
      pass(meta.mcpShim?.nodePath === pkgNode && meta.mcpShim.scriptPath === shim, `令牌页给的命令是 ${meta.mcpShim?.nodePath} ${meta.mcpShim?.scriptPath}`, () => JSON.stringify(meta.mcpShim));
      const shimTmp = join(o.work, "shim-tmp");
      mkdirSync(shimTmp, { recursive: true });
      const shimEnv = { PATH: trayA.binDir, HOME: trayA.home, XDG_CONFIG_HOME: join(trayA.home, ".config"), TMPDIR: shimTmp, LANG: "C.UTF-8" };
      const base = urlA.replace(/\/$/, "");
      const paired = spawnSync(pkgNode, [shim, "pair", created.pairingCode, "--url", base], { env: shimEnv, encoding: "utf8", timeout: 30_000 });
      pass(paired.status === 0, `opendots-mcp pair 成功（退出码 ${paired.status}）`, () => `${paired.stdout}\n${paired.stderr}`);
      const clients = meta.mcpShim!.clientsDir;
      const tokenFiles = readdirSync(clients).filter((f) => f.endsWith(".json"));
      pass(tokenFiles.length === 1, `令牌文件写在 ${clients}（临时 HOME 里）`);
      const tokenFile = join(clients, tokenFiles[0]!);
      const tok = JSON.parse(readFileSync(tokenFile, "utf8")) as { token?: string };
      if (typeof tok.token === "string") ev.apiSecrets.push(tok.token);
      const direct = await mcpRoundtrip(pkgNode, shim, tokenFile, base, shimEnv);
      pass(direct.tools.includes("opendots_overview") && !direct.call.isError && direct.exit === 0, `直接跑：initialize、tools/list（${direct.tools.length} 个工具）、opendots_overview 成功，关 stdin 退出码 0`, () => JSON.stringify(direct));
      const link = join(o.work, "link-to-install");
      symlinkSync(root, link);
      const viaLink = join(link, "app", "opendots-mcp.mjs");
      const linked = await mcpRoundtrip(join(link, "node", "bin", "node"), viaLink, tokenFile, base, shimEnv);
      pass(linked.tools.includes("opendots_overview") && !linked.call.isError && linked.exit === 0, "经指向安装目录的符号链接跑：照样能用", () => JSON.stringify(linked));
      for (const [what, node, script] of [
        ["直接跑", pkgNode, shim],
        ["经链接跑", join(link, "node", "bin", "node"), viaLink],
      ] as const) {
        const u = usageOnce(node, script, shimEnv);
        pass(u.status === 2 && u.count === 1 && u.stdout === "", `不带参数${what}：用法只打印一遍（stderr 里"用法："${u.count} 次），退出码 ${u.status}`);
      }
      // 启动脚本 opendots（2.3）的 --version：直接跑，和经指向它的符号链接跑（比如 ~/bin/opendots → <安装目录>/opendots）。
      // 审查 lic-packaging-3：脚本按 $(dirname "$0") 找 node，经链接跑时找错目录、退出码 127。A 块修；修好之前这两条不对，
      // 用 check（记下、接着跑完别的步骤，最后整个冒烟算没通过）。
      const launcher = join(root, "opendots");
      const links = join(o.work, "launcher-links");
      mkdirSync(join(links, "rel"), { recursive: true });
      symlinkSync(launcher, join(links, "opendots"));
      symlinkSync(relative(join(links, "rel"), launcher), join(links, "rel", "opendots"));
      for (const [what, path] of [
        ["直接跑启动脚本", launcher],
        ["经绝对路径的符号链接跑启动脚本", join(links, "opendots")],
        ["经相对路径的符号链接跑启动脚本", join(links, "rel", "opendots")],
      ] as const) {
        const v = launcherVersion(path, join(o.work, "launcher-run"));
        check(v.status === 0 && v.stdout === `${o.version}\n` && !v.madeDataDir, `${what} --version：输出 ${JSON.stringify(v.stdout)}、退出码 ${v.status}${v.madeDataDir ? "、建了数据目录" : ""}`, () => v.stderr.trim());
      }
      sample(ev, "A opendots-mcp 以后", runA, allowedA);
    });

    // ---------- 第 7 步 ----------
    await step(`第 7 步：场景 1 的干跑（${o.codex === "dispatch" ? "第 18 题的退路 (a)：只跑到派 Agent" : "(b)"}）`, async () => {
      if (o.codex === "full") throw new SmokeError("第 7 步的 (b)（完整的假 codex app-server）还没写：等第 14 节第 18 题定下来，在 fakes.ts 里加 kind 为 full 的 CodexStub");
      const codex: CodexStub = recordingCodex(join(o.work, "codex"));
      const gitHome = join(o.work, "git-home");
      mkdirSync(gitHome, { recursive: true });
      const gEnv = gitEnv(gitHome);
      const proj = join(o.work, "proj");
      git(["init", "-q", "-b", "main", proj], gEnv);
      writeFileSync(join(proj, "README.md"), "# proj\n");
      git(["-C", proj, "add", "."], gEnv);
      git(["-C", proj, "commit", "-q", "-m", "init"], gEnv);
      // 换了 codex 以后服务重新检测；启动时 PATH 里没有 codex，检测结果是 not_installed，要等新的结果出来才能派活（core 的 unusableReason）
      const codexRt = `/runtimes/${encodeURIComponent("rt:codex")}`;
      type CodexRt = { status: { state: string; version: string | null; models: string[]; message: string | null; probedAt: string | null } };
      const beforeCodexProbe = (await body<CodexRt>(web("GET", codexRt), `GET ${codexRt}`)).status.probedAt;
      await body(web("PATCH", "/settings", { patch: { codex: { binary: codex.binary } } }), "PATCH /settings（codex.binary）");
      let lastCodexStatus: CodexRt["status"] | null = null;
      const rtCodex = await until(
        "Codex 条目按假 codex 重新检测完",
        async () => {
          const r = await body<CodexRt>(web("GET", codexRt), `GET ${codexRt}`);
          lastCodexStatus = r.status;
          return r.status.state === "ready" && r.status.probedAt !== null && r.status.probedAt !== beforeCodexProbe ? r : null;
        },
        { run: runA, timeoutMs: 60_000 },
      ).catch((e: unknown) => {
        throw new SmokeError(`${(e as Error).message}\nCodex 最后一次检测结果：${JSON.stringify(lastCodexStatus)}\n假 codex 的调用：${JSON.stringify(codex.calls().map((c) => ({ argv: c.argv, cwd: c.cwd, rpcMethods: c.rpcMethods })))}\nstderr 的最后几行：\n${runA.stderrTail(15)}`);
      });
      pass(rtCodex.status.version === "0.169.0" && rtCodex.status.models.includes("gpt-fake"), `Codex 条目按假 codex 检测为 ready（${rtCodex.status.version}；模型 ${rtCodex.status.models.join("、")}；${rtCodex.status.message ?? "没有提示"}）`);
      const p = await body<CommandReply>(web("POST", "/projects", { name: "proj", rootPath: proj }), "POST /projects");
      projectId = String(p.result?.projectId ?? p.result?.id);
      const d = await body<CommandReply>(web("POST", "/dots", { name: "派活", model: modelRef(dotWork), projectIds: [projectId] }), "POST /dots");
      const dotId = String(d.result?.dotId ?? d.result?.id);
      const diagnose = async (): Promise<string> => {
        const lines = [`派活的 Dot 收到 ${dotWork.modelRequests.length} 次模型请求：`];
        for (const r of dotWork.modelRequests) lines.push(`  #${r.n} 工具结果 ${outputsOf(r.body).length} 个：${outputsOf(r.body).map((x) => x.slice(0, 300)).join(" | ")}`);
        for (const path of ["/work-orders", "/workspaces", "/agents"]) lines.push(`${path}：${JSON.stringify((await body<ListOf<unknown>>(web("GET", path), path)).items).slice(0, 800)}`);
        lines.push(`假 codex 的调用：${JSON.stringify(codex.calls().map((c) => ({ argv: c.argv, cwd: c.cwd, ppid: c.ppid, codexHome: c.codexHome, rpcMethods: c.rpcMethods, at: c.at - sentAt })))}`);
        const logs = filesUnder(join(trayA.dataDir!, "logs")).flatMap((f) => readFileSync(f, "utf8").split("\n").filter((l) => /"level":"(warn|error)"/.test(l)));
        lines.push(`日志里的 warn、error（最后 15 条）：\n${logs.slice(-15).map((l) => `  ${l.slice(0, 400)}`).join("\n")}`);
        lines.push(`stderr 的最后几行：\n${runA.stderrTail(15)}`);
        return lines.join("\n");
      };
      const sentAt = Date.now();
      await body(web("POST", `/dots/${dotId}/messages`, { text: "帮我在仓库里加一份说明" }), "POST /dots/:id/messages");
      type Agent = { id: string; status: string; workspaceId: string; workOrderId: string | null; title: string };
      const agent = await until(
        "派 Agent",
        async () => (await body<ListOf<Agent>>(web("GET", "/agents"), "GET /agents")).items[0] ?? null,
        { run: runA, timeoutMs: 60_000 },
      ).catch(async (e: unknown) => {
        throw new SmokeError(`${(e as Error).message}\n${await diagnose()}`);
      });
      const wos = (await body<ListOf<{ id: string; title: string; status: string }>>(web("GET", "/work-orders"), "GET /work-orders")).items;
      pass(wos.length === 1 && wos[0]!.title === "加说明", `任务单：${wos.map((w) => `${w.id}（${w.title}，${w.status}）`).join("、")}`);
      type Ws = { id: string; kind: string; status: string; path: string; projectId: string; workOrderId: string | null; branch: string | null };
      // 项目根目录本身是一个 project_root 工作区；Dot 要的 worktree 先是 creating，建好了是 ready
      const tree = await until(
        "worktree 工作区建好",
        async () => (await body<ListOf<Ws>>(web("GET", "/workspaces"), "GET /workspaces")).items.find((w) => w.kind === "worktree" && w.status !== "creating" && w.status !== "initializing") ?? null,
        { run: runA, timeoutMs: 60_000 },
      );
      const ws = (await body<ListOf<Ws>>(web("GET", "/workspaces"), "GET /workspaces")).items;
      pass(ws.length === 2 && ws.some((w) => w.kind === "project_root" && w.path === proj) && tree.status === "ready" && tree.projectId === projectId, `工作区：${ws.map((w) => `${w.id}（${w.kind}，${w.status}，分支 ${w.branch}）`).join("、")}`, () => JSON.stringify(ws));
      const top = git(["-C", tree.path, "rev-parse", "--show-toplevel"], gEnv);
      const branch = git(["-C", tree.path, "rev-parse", "--abbrev-ref", "HEAD"], gEnv);
      pass(realpathSync(top) === realpathSync(tree.path) && inside(trayA.root, tree.path) && branch === tree.branch, `worktree 是真的 git worktree（分支 ${branch}），在临时数据目录里（${tree.path}）`);
      pass(agent.workspaceId === tree.id && agent.workOrderId === wos[0]!.id, `Agent ${agent.id}（${agent.title}）挂在这个 worktree 和任务单上`);
      const appServer = await codex.waitCall((c) => c.argv.includes("app-server") && c.at >= sentAt && inside(tree.path, c.cwd) && c.rpcMethods.includes("thread/start"), 60_000).catch(async (e: unknown) => {
        throw new SmokeError(`${(e as Error).message}\n${await diagnose()}`);
      });
      pass(true, `假 codex 被以 app-server 起过并收到 thread/start（${appServer.argv.join(" ")}，cwd 是 worktree，pid ${appServer.pid}，父进程 ${appServer.ppid}）`);
      ev.fakeArgv.push(...codex.calls().map((c) => ({ where: `假 codex ${c.pid}`, text: c.argv.join(" ") })));
      ev.childFds.push(...codex.calls().map((c) => ({ where: `假 codex ${c.pid}（${c.argv.join(" ")}）`, fds: c.fds, serverPipes: serverPipes(runA.pid) })));
      ev.childHomes.push(...codex.calls().map((c) => ({ where: `假 codex ${c.pid}`, home: c.home, tmpdir: c.tmpdir, root: trayA.root })));
      const ended = await until(
        "Agent 因为假 codex 退出而停下",
        async () => {
          const a = (await body<ListOf<Agent>>(web("GET", "/agents"), "GET /agents")).items.find((x) => x.id === agent.id);
          return a && ["failed", "interrupted", "stopped", "completed", "limited"].includes(a.status) ? a : null;
        },
        { run: runA, timeoutMs: 60_000 },
      );
      pass(ended.status === "failed", `Agent 派出后因为假 codex 退出而 ${ended.status}（退路 (a) 预期如此）`);
      pass(allModelRequestsArePostResponses(dotWork) && allModelRequestsArePostResponses(dotInfo) && allModelRequestsArePostResponses(infoModel), `假模型只收到 POST /v1/responses（派活的 Dot ${dotWork.requests.length} 次、信息搜集的 Dot ${dotInfo.requests.length} 次、信息搜集 ${infoModel.requests.length} 次）`);
      sample(ev, "A 派 Agent 以后", runA, allowedA);
    });

    // ---------- 第 8 步 ----------
    await step("第 8 步：pause、resume、shutdown；再起关 stdin；kill -9 后再起能对账", async () => {
      let from = runA.messages.length;
      runA.send({ t: "pause" });
      const ackP = await runA.waitFor("ack", (m) => m.of === "pause", { from });
      const paused = await runA.waitForState((s) => s.paused !== null, { label: "state.paused 不为 null" });
      pass(ackP.ok && paused.paused?.by === "tray", `pause → ack {ok: true}，state.paused.by 是 tray`);
      from = runA.messages.length;
      runA.send({ t: "resume" });
      const ackR = await runA.waitFor("ack", (m) => m.of === "resume", { from });
      await runA.waitForState((s) => s.paused === null, { label: "state.paused 回到 null" });
      pass(ackR.ok, "resume → ack {ok: true}，state.paused 回到 null");
      runA.send({ t: "shutdown", reason: "user" });
      await expectCleanExit(runA, "tray");
      const { run: again } = await openRun(trayA, o.version, nodeVersion);
      ev.runs.push({ name: "A 再起", run: again, tray: trayA });
      pass(again.lastState()?.dataDir === trayA.dataDir, "同一个数据目录再起一次照常打开（实例锁放了）");
      sample(ev, "A 再起以后", again, allowedA);
      again.closeStdin();
      await expectCleanExit(again, "eof");

      // kill -9：机器 B，PATH 里放一个不退出的假 dsh
      const pidDir = join(o.work, "dsh-pids");
      mkdirSync(pidDir, { recursive: true });
      const trayB = new FakeTray({ root: join(o.work, "b"), server, bin: { node: { link: pkgNode }, dsh: hangingDsh(pidDir) }, env: serverEnv });
      trays.push(trayB);
      const { run: runB, port: portB } = await openRun(trayB, o.version, nodeVersion);
      ev.runs.push({ name: "B", run: runB, tray: trayB });
      ev.envs.push({ where: "B 的服务", env: environ(runB.pid), root: trayB.root });
      const pairB = await pairViaTray(runB, portB);
      ev.codes.push(pairB.code);
      ev.tokens.push(pairB.waitCookie.split("=")[1]!, pairB.cookie.split("=")[1]!);
      const webB = trayWebClient(portB, pairB.cookie, { keepAlive: false });
      await body(webB("POST", `/runtimes/${encodeURIComponent(DEEPSEEK_HARNESS_RUNTIME_ID)}/probe`, {}), "POST /runtimes/<DeepSeek Harness>/probe");
      const dshPid = await waitDshPid(pidDir);
      extraPids.push(dshPid);
      pass(descendants(runB.pid).includes(dshPid), `服务挂着一个检测用的子进程（假 dsh，pid ${dshPid}）`);
      sample(ev, "B 挂着 dsh", runB, [trayB.root]);
      runB.child.kill("SIGKILL");
      const killed = await runB.exited;
      pass(killed.signal === "SIGKILL", `kill -9 服务（pid ${runB.pid}）`);
      pass(pidAlive(dshPid), "服务被 kill -9 以后假 dsh 还活着（成了要对账清理的残留进程）");
      const { run: runB2 } = await openRun(trayB, o.version, nodeVersion);
      ev.runs.push({ name: "B 再起", run: runB2, tray: trayB });
      await until("对账结束残留的假 dsh", () => !pidAlive(dshPid), { run: runB2, timeoutMs: 30_000 });
      pass(true, "再起以后对账结束了残留的假 dsh");
      sample(ev, "B 再起以后", runB2, [trayB.root]);
      runB2.send({ t: "shutdown", reason: "user" });
      await expectCleanExit(runB2, "tray");
      const db = new DatabaseSync(join(trayB.dataDir!, "opendots.db"), { readOnly: true });
      let rec: { payload_json: string }[];
      try {
        rec = db.prepare("SELECT payload_json FROM events WHERE event_type = 'runtime.reconciled' ORDER BY sequence").all() as unknown as { payload_json: string }[];
      } finally {
        db.close();
      }
      const last = JSON.parse(rec.at(-1)?.payload_json ?? "{}") as { cleanedProcesses?: number };
      pass(rec.length === 2 && (last.cleanedProcesses ?? 0) >= 1, `事件库里两次 runtime.reconciled，kill -9 后那次清理了 ${last.cleanedProcesses} 个残留进程`, () => JSON.stringify(rec));
    });

    // ---------- 第 9 步 ----------
    await step("第 9 步：全程的断言（配对码、凭证、命令行、控制通道的管道、stdout、临时 HOME 以外）", async () => {
      pass(ev.codes.length === 2 && ev.tokens.length === 4, `收集到 ${ev.codes.length} 个核对数字、${ev.tokens.length} 个凭证、${ev.apiSecrets.length} 个令牌相关的值、${ev.cmdlines.length} 条命令行采样`);
      const machines = new Map<FakeTray, TrayRun[]>();
      for (const r of ev.runs) machines.set(r.tray, [...(machines.get(r.tray) ?? []), r.run]);
      const places: { where: string; text: string; api: boolean }[] = [];
      for (const [tray, runs] of machines) {
        for (const r of runs) places.push({ where: `stderr（${r.pid}）`, text: r.stderr(), api: true });
        for (const f of filesUnder(tray.root)) {
          const isLog = inside(join(tray.dataDir!, "logs"), f);
          places.push({ where: f, text: readFileSync(f).toString("latin1"), api: isLog });
        }
        const db = new DatabaseSync(join(tray.dataDir!, "opendots.db"), { readOnly: true });
        try {
          places.push({ where: `${tray.root} 的事件表`, text: JSON.stringify(db.prepare("SELECT * FROM events").all()), api: true });
        } finally {
          db.close();
        }
        pass(filesUnder(join(tray.dataDir!, "logs")).length > 0, `${tray.root} 的 logs/ 里有日志（不是因为没写日志才搜不到）`);
      }
      places.push({ where: "服务和子孙进程的命令行", text: ev.cmdlines.map((c) => c.text).join("\n"), api: true });
      places.push({ where: "假程序记下的命令行", text: ev.fakeArgv.map((c) => c.text).join("\n"), api: false });
      const bad: string[] = [];
      for (const p of places) {
        for (const c of ev.codes) if (hasCode(p.text, c)) bad.push(`${p.where} 里有核对数字`);
        for (const k of ev.tokens) if (p.text.includes(k)) bad.push(`${p.where} 里有凭证`);
        if (p.api) for (const k of ev.apiSecrets) if (p.text.includes(k)) bad.push(`${p.where} 里有令牌的配对码或令牌`);
      }
      pass(bad.length === 0, `核对数字、等待凭证、会话 Cookie 不在 stderr、${places.length - 2} 个文件（日志、数据目录、配置目录）、事件表、${ev.cmdlines.length} 条命令行里；令牌的配对码和令牌不在日志、stderr、事件表、服务的命令行里`, () => bad.join("\n"));
      const urls = ev.runs.flatMap((r) => [...r.run.of("open.url"), ...r.run.of("pairing")].map((m) => m.url));
      pass(urls.length > 0 && urls.every((u) => !u.includes("code=") && !ev.codes.some((c) => hasCode(u, c))), `open.url、pairing 的 ${urls.length} 个地址都不带码`);
      for (const r of ev.runs) {
        for (const line of r.run.stdoutLines) {
          for (const k of ev.tokens) if (line.includes(k)) bad.push(`stdout（${r.name}）里有凭证`);
          if (!line.includes('"pair.confirm"')) for (const c of ev.codes) if (hasCode(line, c)) bad.push(`stdout（${r.name}）的 ${line}`);
        }
      }
      pass(bad.length === 0 && ev.runs.every((r) => r.run.nonProtocol.length === 0), `stdout 上每一行都是协议（${ev.runs.map((r) => `${r.name} ${r.run.stdoutLines.length} 行`).join("、")}），数字只在 pair.confirm 里`, () => bad.join("\n"));
      const leaked = ev.childFds.filter((c) => c.serverPipes.some((p) => p && Object.values(c.fds).includes(p)));
      pass(ev.childFds.length > 0 && leaked.length === 0, `子进程（${ev.childFds.length} 个采样：假 codex、claude-runner、假 dsh、git 等）手里没有服务的 stdin、stdout、stderr（控制通道）`, () => leaked.map((l) => `${l.where}：${JSON.stringify(l.fds)}，服务的是 ${l.serverPipes.join(" ")}`).join("\n"));
      pass(ev.writes.length === 0, "采样时服务和子孙进程没有以写方式打开临时根目录以外的文件", () => ev.writes.join("\n"));
      const envBad = ev.envs.flatMap((e) => ["HOME", "TMPDIR", "XDG_CONFIG_HOME", "OPENDOTS_DATA_DIR"].filter((k) => !e.env[k] || !inside(e.root, e.env[k]!)).map((k) => `${e.where} 的 ${k}=${e.env[k]}`));
      pass(envBad.length === 0, "服务的 HOME、TMPDIR、XDG_CONFIG_HOME、OPENDOTS_DATA_DIR 都在临时根目录里（/proc/<pid>/environ）", () => envBad.join("\n"));
      const homeBad = ev.childHomes.filter((c) => (c.home !== null && !inside(c.root, c.home) && !inside(o.work, c.home)) || (c.tmpdir !== null && !inside(c.root, c.tmpdir) && !inside(o.work, c.tmpdir)));
      pass(homeBad.length === 0, `子进程（${ev.childHomes.length} 个：claude-runner、假 codex）的 HOME、TMPDIR 都在临时目录里`, () => JSON.stringify(homeBad));
      const installAfter = snapshotTree(root);
      const changed = diffSnapshots(installBefore, installAfter);
      pass(changed.length === 0, `解出来的安装目录没有被写过（${installAfter.size} 项，大小、修改时间都没变）`, () => changed.join("\n"));
      const created = realDataDirs.filter((d) => !realDataBefore.get(d) && existsSync(d));
      pass(created.length === 0, `真的主目录下没有新出现 .opendots（${realDataDirs.join("、")}）`, () => created.join("\n"));
      pass(JSON.stringify(proxy.connects) === JSON.stringify(["[3ffe::1]:80"]) && proxy.plain.length === 0, "整个过程服务只经代理连了第 4 步那一次（[3ffe::1]:80），没有别的外发请求走代理", () => JSON.stringify(proxy));
      pass(allModelRequestsArePostResponses(dotWork) && allModelRequestsArePostResponses(dotInfo) && allModelRequestsArePostResponses(infoModel), "整个过程假模型只收到 POST /v1/responses");
      const moduleErrors = ev.runs.filter((r) => /ERR_MODULE_NOT_FOUND|Cannot find module/.test(r.run.stderr()));
      pass(moduleErrors.length === 0, "stderr 里没有找不到模块的错误（pi-ai 按变量加载的两处没被走到，第 4.3 节）");
    });
  } finally {
    for (const t of trays) await t.close();
    for (const pid of extraPids) if (pidAlive(pid)) process.kill(pid, "SIGKILL");
    for (const c of closers.reverse()) await c().catch(() => {});
  }
  console.log(`\n各步用时：\n${timings.map((t) => `  ${t}`).join("\n")}\nLinux 部分一共 ${((Date.now() - t0) / 1000).toFixed(1)} 秒`);
  if (later.length > 0) throw new SmokeError(`别的步骤都跑完了，有 ${later.length} 条没过：\n${later.map((l) => `  - ${l}`).join("\n")}`);
}
