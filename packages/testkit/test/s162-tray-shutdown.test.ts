// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 162（m6-spec 11.4、5.2、5.7、4.5）：控制模式下的关闭。用假托盘（testkit 的 fake-tray.ts）照托盘的做法起真的 main.ts。
// - 托盘发 shutdown：发 bye {reason: "tray"}、退出码 0、服务起的子进程都结束；关闭途中再来一次 shutdown 不强退。
//   "子进程"是真的、经进程管理器起的、一直活着的：PATH 里放一个假的 dsh（DeepSeek Harness），`dsh --version` 不退出，
//   网页上点"重新检测"内置的 DeepSeek Harness 条目（不用启用，不调模型），检测进程就挂在服务下面；
// - 关掉 stdin（托盘被杀、崩了）：同样正常关闭，bye {reason: "eof"}；
// - 一起子进程就发 hello、紧接着发 shutdown（E 块：通道在定数据目录之前就开始读，关闭的流程装好之前来的 shutdown 先记下）：
//   照常关闭，bye {reason: "tray"}，不丢；
// - 启动途中来的关闭请求（上一条的 shutdown，和一起来就关掉 stdin）打断启动（第 4.5 节）：不等第 6 步做完，
//   从不报 state {phase: "open"}，关闭请求之后日志里没有"OpenDots 已启动"，也不再起检测子进程
//   （PATH 里放一个被调就留记号的假 codex：Codex 的检测在第 6 步，它没被调过）；
// - 关终端窗口的 SIGHUP：正常关闭，bye {reason: "signal"}；第二次 SIGHUP 不强退；
// - 正常启动、关闭的全过程里 state.phase 从不出现 moving；stdout 上只有协议；
// - Agent 拿不到管道（第 5.3 节"安全"、不变量 2）：服务起的子进程（这里是平台的 git，PATH 里换成一个先记下自己的 /proc/$$/fd
//   再 exec 真 git 的小脚本）手里没有服务从托盘继承来的那三个管道。
// 重启以后：同一台机器再起一次照常打开（上一次关干净了，实例锁放了）。
// 不调任何模型；PATH 里只有 git 和 node（打断启动的两个用例另放一个不连网、马上退出的假 codex）。
import { mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, watch } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { DEEPSEEK_HARNESS_RUNTIME_ID } from "@opendots/contracts";
import { FakeTray, findOnPath, pidAlive, seedWebSession, trayWebClient, type TrayRun } from "../src/index.ts";

let tray: FakeTray | null = null;
const scratch: string[] = [];
/** 假 dsh 的 pid：服务没结束它的话（断言已经失败了）这里结束它，不留到 30 秒以后。 */
const fakeDsh: number[] = [];
afterEach(async () => {
  await tray?.close();
  tray = null;
  for (const pid of fakeDsh.splice(0)) if (pidAlive(pid)) process.kill(pid, "SIGKILL");
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
});

const linux = process.platform === "linux";

/** 连续相同的去掉，看阶段的先后。 */
function phases(run: TrayRun): string[] {
  const out: string[] = [];
  for (const s of run.states()) if (out.at(-1) !== s.phase) out.push(s.phase);
  return out;
}

/** 服务正常关掉以后的共同断言：最后一条是 bye，只有一条；退出码 0；stdout 只有协议；从没出现 moving。 */
async function expectCleanExit(run: TrayRun, reason: "tray" | "eof" | "signal"): Promise<void> {
  const exit = await run.waitExit();
  expect(exit, run.stderrTail()).toEqual({ code: 0, signal: null });
  expect(run.of("bye")).toEqual([{ t: "bye", reason }]);
  expect(run.messages.at(-1)).toEqual({ t: "bye", reason });
  expect(run.messages[0]).toMatchObject({ t: "hello", pid: run.pid });
  expect(run.of("hello")).toHaveLength(1);
  expect(run.nonProtocol).toEqual([]);
  expect(run.states().some((s) => s.phase === "moving")).toBe(false);
}

/** 起来、托盘发 hello、等到 open。 */
async function openRun(t: FakeTray): Promise<TrayRun> {
  const run = t.launch();
  await run.waitFor("hello");
  run.hello();
  await run.waitForState((s) => s.phase === "open", { label: "state.phase 是 open" });
  return run;
}

/**
 * 假的 dsh：起来先在 pidDir 里留一个 dsh-<pid> 的空文件，然后一直不退（`dsh --version` 也不回）。shebang 是跑测试的 node 的绝对路径。
 * 父进程没了以后再等 30 秒才自己退：断言"关闭以后都不在了"时它要是还活着，一定是服务没结束它（不是它自己看到父进程没了退的）；
 * 30 秒以后自己退是给测试进程被杀的情况兜底，不留孤儿。测试里漏下的由 afterEach 结束（只结束这里起的）。
 */
function hangingDsh(pidDir: string): string {
  const watchParent = `const parent = process.ppid; let gone = 0; setInterval(() => { if (process.ppid !== parent || process.ppid === 1) { if (++gone >= 60) process.exit(0); } }, 500);`;
  return `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(pidDir)} + "/dsh-" + process.pid, "");\n${watchParent}\n`;
}

/** 等目录里出现第一个 dsh-<pid> 文件（inotify，不轮询），返回 pid。 */
function waitDshPid(dir: string, timeoutMs = 30_000): Promise<number> {
  const found = () => {
    const f = readdirSync(dir).find((n) => n.startsWith("dsh-"));
    return f ? Number(f.slice(4)) : null;
  };
  return new Promise((resolve, reject) => {
    const done = (pid: number) => {
      clearTimeout(timer);
      w.close();
      resolve(pid);
    };
    const w = watch(dir, () => {
      const pid = found();
      if (pid !== null) done(pid);
    });
    const timer = setTimeout(() => {
      w.close();
      reject(new Error(`等假 dsh 起来超时（${timeoutMs} 毫秒）`));
    }, timeoutMs);
    const pid = found();
    if (pid !== null) done(pid);
  });
}

function logText(t: FakeTray): string {
  const dir = join(t.dataDir!, "logs");
  return readdirSync(dir)
    .map((f) => readFileSync(join(dir, f), "utf8"))
    .join("\n");
}

/** 日志文件里的记录，按先后（文件名是日期，一个文件里一行一条）。 */
function logEntries(t: FakeTray): { msg: string; meta?: Record<string, unknown> }[] {
  const dir = join(t.dataDir!, "logs");
  return readdirSync(dir)
    .filter((f) => f.endsWith(".log"))
    .sort()
    .flatMap((f) => readFileSync(join(dir, f), "utf8").split("\n"))
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as { msg: string; meta?: Record<string, unknown> });
}

/** 假的 codex：被调一次就在 dir 里留一个 codex-<pid> 的空文件，马上以 1 退出（检测当没装好，不连网、不调模型）。 */
function markingCodex(dir: string): string {
  return `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(dir)} + "/codex-" + process.pid, "");\nprocess.exit(1);\n`;
}

function codexCalls(dir: string): string[] {
  return readdirSync(dir)
    .filter((n) => n.startsWith("codex-"))
    .sort();
}

/**
 * 启动被关闭请求打断以后（第 4.5 节）：从没报过 open；日志里关闭请求（closeMsg，最后一条）之后没有"OpenDots 已启动"；
 * 假 codex 没有比 before 多被调（Codex 的检测在第 6 步，打断以后不再起检测子进程）。
 */
function expectInterrupted(run: TrayRun, t: FakeTray, closeMsg: string, codexDir: string, before: string[]): void {
  expect(phases(run)).not.toContain("open");
  const entries = logEntries(t);
  const at = entries.findLastIndex((e) => e.msg === closeMsg);
  expect(at, `日志里没有"${closeMsg}"`).toBeGreaterThanOrEqual(0);
  expect(entries.slice(at + 1).filter((e) => e.msg === "OpenDots 已启动" || e.msg === "OpenDots 已重启")).toEqual([]);
  expect(codexCalls(codexDir)).toEqual(before);
}

function codexDirFor(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "od-s162-codex-")));
  scratch.push(d);
  return d;
}

test.runIf(linux)("场景 162：托盘发 shutdown → bye tray、退出码 0、子进程都结束；关闭途中再来一次不强退；重启以后照常打开", async () => {
  const pidDir = realpathSync(mkdtempSync(join(tmpdir(), "od-s162-dsh-")));
  scratch.push(pidDir);
  tray = new FakeTray({ bin: { dsh: hangingDsh(pidDir) } });
  const { cookie } = await seedWebSession(tray);
  const run = await openRun(tray);
  const open = run.lastState()!;
  expect(open).toMatchObject({ phase: "open", paused: null, pending: 0, runningAgents: 0, dataDir: tray.dataDir, version: expect.any(String) });
  expect(open.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
  expect(open.url).not.toContain(":7787/");
  // 控制模式下：配对链接不进 stderr（第 4.5 节），也不提示输入 p 回车
  expect(run.stderr()).not.toContain("配对链接");
  expect(run.stderr()).not.toContain("/pair?code=");
  expect(run.stderr()).not.toContain("输入 p 回车");

  // 让服务起一个一直活着的子进程：重新检测 DeepSeek Harness → 进程管理器起 `dsh --version`（假的，不退）
  const web = trayWebClient(Number(new URL(open.url!).port), cookie);
  const probe = await web("POST", `/runtimes/${encodeURIComponent(DEEPSEEK_HARNESS_RUNTIME_ID)}/probe`, {});
  expect(probe.status, await probe.clone().text()).toBeLessThan(300);
  const dshPid = await waitDshPid(pidDir);
  fakeDsh.push(dshPid);
  const kids = run.childPids();
  expect(kids.length).toBeGreaterThan(0);
  expect(kids).toContain(dshPid);
  expect(pidAlive(dshPid)).toBe(true);
  run.send({ t: "shutdown", reason: "user" });
  run.send({ t: "shutdown", reason: "user" });
  await expectCleanExit(run, "tray");
  // 关闭途中报了 stopping（关闭标记），没有被第二次 shutdown 强退
  expect(phases(run)).toEqual(["open", "stopping"]);
  expect(logText(tray)).toContain("托盘又要求关闭，已经在关闭了");
  for (const pid of [...kids, dshPid]) expect(pidAlive(pid), `子进程 ${pid} 还活着`).toBe(false);

  // 重启以后：同一个数据目录再起一次，照常打开（实例锁放了，没有当成崩溃）
  const again = await openRun(tray);
  expect(again.lastState()).toMatchObject({ phase: "open", dataDir: tray.dataDir });
  again.send({ t: "shutdown", reason: "upgrade" });
  await expectCleanExit(again, "tray");
}, 120_000);

test.runIf(linux)("场景 162：关掉 stdin（托盘被杀）→ 同样正常关闭，bye eof，退出码 0；启动途中关掉的打断启动", async () => {
  const codexDir = codexDirFor();
  tray = new FakeTray({ bin: { codex: markingCodex(codexDir) } });
  const run = await openRun(tray);
  run.closeStdin();
  await expectCleanExit(run, "eof");
  expect(run.stderr()).toContain("托盘没了");
  // 一起子进程就发 hello、紧接着关掉 stdin（托盘刚起服务就崩了）：打断启动，不等第 6 步做完（第 4.5 节）
  const before = codexCalls(codexDir);
  const early = tray.launch();
  early.hello();
  early.closeStdin();
  await expectCleanExit(early, "eof");
  expectInterrupted(early, tray, "托盘没了，正在关闭", codexDir, before);
  // 重启以后照常
  const again = await openRun(tray);
  again.closeStdin();
  await expectCleanExit(again, "eof");
}, 120_000);

test.runIf(linux)("场景 162：一起子进程就发 hello、紧接着发 shutdown（服务还在定数据目录、关闭的流程还没装好）→ 不丢：照常关闭，bye tray，退出码 0；打断启动；重启以后照常", async () => {
  const codexDir = codexDirFor();
  tray = new FakeTray({ bin: { codex: markingCodex(codexDir) } });
  // 不等服务的 hello：托盘点了"退出"、注销、升级时的 --quit 都可能这么早
  const run = tray.launch();
  run.hello();
  run.send({ t: "shutdown", reason: "upgrade" });
  await expectCleanExit(run, "tray");
  expect(run.stderr()).not.toContain("这种消息还没有人处理");
  // 打断启动（第 4.5 节）：不等第 6 步做完，不报 open，不再起检测子进程
  expectInterrupted(run, tray, "托盘要求关闭", codexDir, []);
  // 重启以后照常
  const again = await openRun(tray);
  again.send({ t: "shutdown", reason: "user" });
  await expectCleanExit(again, "tray");
}, 120_000);

test.runIf(linux)("场景 162：SIGHUP（关终端窗口）→ 正常关闭，bye signal；第二次 SIGHUP 不强退", async () => {
  tray = new FakeTray();
  const run = await openRun(tray);
  run.child.kill("SIGHUP");
  await run.waitForState((s) => s.phase === "stopping");
  run.child.kill("SIGHUP");
  await expectCleanExit(run, "signal");
  expect(run.stderr()).toContain("收到 SIGHUP，正在关闭");
  expect(run.stderr()).not.toMatch(/^强制退出。$/m);
}, 120_000);

test.runIf(linux)("场景 162：坏行、不认识的类型、协议版本不一致都不崩；版本不一致以后只认 shutdown", async () => {
  tray = new FakeTray();
  const run = await openRun(tray);
  run.sendRaw("not json");
  run.sendRaw('{"t":"zzz","x":1}');
  run.sendRaw('{"t":"pause","extra":[1,2]}');
  run.sendRaw(`\uFEFF{"t":"open"}\r`);
  const url = await run.waitFor("open.url");
  // 还没有网页会话："打开"回不带码的配对页（第 5.6 节，C3 块）
  expect(url.url).toBe(`${run.lastState()!.url}pair`);
  // 版本不一致：之后的 open 不回，shutdown 照常
  run.hello({ v: 99 });
  const before = run.messages.length;
  run.send({ t: "open" });
  run.send({ t: "shutdown", reason: "user" });
  await expectCleanExit(run, "tray");
  expect(run.messages.slice(before).some((m) => m.t === "open.url")).toBe(false);
  expect(run.stderr()).toContain("协议版本不一致");
}, 120_000);

test.runIf(linux)("场景 162（第 5.3 节安全、不变量 2）：服务起的子进程手里没有服务从托盘继承来的管道", async () => {
  const realGit = findOnPath("git");
  const ls = findOnPath("ls");
  expect(realGit).not.toBeNull();
  expect(ls).not.toBeNull();
  const fdDir = realpathSync(mkdtempSync(join(tmpdir(), "od-s162-fds-")));
  scratch.push(fdDir);
  // 平台的 git 换成小脚本：先记下这个进程（服务起的那个）的文件描述符，再换成真的 git
  const wrapper = `#!/bin/sh\n${ls} -l /proc/$$/fd > "${fdDir}/fds-$$.txt" 2>/dev/null\nexec ${realGit} "$@"\n`;
  tray = new FakeTray({ bin: { git: wrapper } });
  const run = await openRun(tray);
  // 服务自己的 stdin、stdout、stderr：托盘给的三个管道（Linux 上 node 的 stdio: "pipe" 是 socketpair）
  const inherited = [0, 1, 2].map((fd) => readlinkSync(`/proc/${run.pid}/fd/${fd}`));
  for (const l of inherited) expect(l).toMatch(/^(pipe|socket):\[\d+\]$/);
  run.send({ t: "shutdown", reason: "user" });
  await expectCleanExit(run, "tray");
  const files = readdirSync(fdDir);
  // 自检的 git version 至少跑过一次
  expect(files.length).toBeGreaterThan(0);
  for (const f of files) {
    const text = readFileSync(join(fdDir, f), "utf8");
    expect(text).toMatch(/(pipe|socket):\[/);
    for (const l of inherited) expect(text, `${f} 里有服务继承来的 ${l}`).not.toContain(l);
  }
}, 120_000);
