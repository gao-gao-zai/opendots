// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 166（m6-spec 11.4、4.5 的表、5.2）：已知的启动失败。托盘起的服务：stdout 第一行是 hello，接着是 fatal（code 照第 4.5 节的表），
// 再以退出码 1 退出（bad_env 是 2）；message 是给人看的话；stdout 上没有别的东西（没有 state）。
// 覆盖：实例锁被占、自检没过（PATH 里没有 git）、端口被占、指针指的目录不在、数据目录里有 MOVED-TO.json、OPENDOTS_PORT 不对。
// 端口被占时不带 --control-stdio 的终端里也只打印原因、不打调用栈（不变量 12 唯一的例外）。
// 重启以后：挡着的东西没了（第一个实例关了、端口放了），再起照常 open。不调任何模型。
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import type { ControlFatalCode } from "@opendots/contracts";
import { afterEach, expect, test } from "vitest";
import { FakeTray, type TrayRun } from "../src/index.ts";

const trays: FakeTray[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const t of trays.splice(0)) await t.close();
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()));
});

function newTray(...args: ConstructorParameters<typeof FakeTray>): FakeTray {
  const t = new FakeTray(...args);
  trays.push(t);
  return t;
}

/** 已知的启动失败：stdout 恰好是 hello、fatal 两行，退出码照表。 */
async function expectFatal(run: TrayRun, code: ControlFatalCode, exitCode = 1): Promise<string> {
  const exit = await run.waitExit();
  expect(exit, run.stderrTail()).toEqual({ code: exitCode, signal: null });
  expect(run.nonProtocol).toEqual([]);
  expect(run.stdoutLines).toHaveLength(2);
  expect(run.messages[0]).toMatchObject({ t: "hello", pid: run.pid });
  const fatal = run.messages[1]!;
  expect(fatal).toMatchObject({ t: "fatal", code });
  const message = (fatal as { message: string }).message;
  // 给人看的话：不带调用栈
  expect(message.length).toBeGreaterThan(5);
  expect(message).not.toMatch(/\n\s+at /);
  // 终端那份（stderr）同样只有原因
  expect(run.stderr()).toContain("OpenDots 没有启动：");
  expect(run.stderr()).not.toMatch(/\n\s+at /);
  return message;
}

/** 起来、等到 open。 */
async function openRun(t: FakeTray): Promise<TrayRun> {
  const run = t.launch();
  await run.waitForState((s) => s.phase === "open", { label: "state.phase 是 open" });
  return run;
}

async function shutdown(run: TrayRun): Promise<void> {
  run.send({ t: "shutdown", reason: "user" });
  expect((await run.waitExit()).code).toBe(0);
}

const linux = process.platform === "linux";

test.runIf(linux)("场景 166：实例锁被占 → hello、fatal instance_locked、退出码 1；第一个关了以后再起照常", async () => {
  const t = newTray();
  const first = await openRun(t);
  const second = t.launch();
  const msg = await expectFatal(second, "instance_locked");
  expect(msg).toContain(`进程 ${first.pid}`);
  await shutdown(first);
  // 重启以后
  const third = await openRun(t);
  await shutdown(third);
}, 120_000);

test.runIf(linux)("场景 166：自检没过（PATH 里没有 git）→ fatal self_check", async () => {
  const t = newTray({ bin: { git: null } });
  const msg = await expectFatal(t.launch(), "self_check");
  expect(msg).toContain("git");
}, 120_000);

test.runIf(linux)("场景 166：端口被占 → fatal port_in_use；终端里（不带 --control-stdio）也只打原因、不打调用栈；端口放了再起照常", async () => {
  const t = newTray();
  // 放掉端口到服务 listen 之间有个空档，并行的测试 listen(0) 可能正好挑中它（ab77a7c 删 freePort 就是因为撞上过）：
  // 重启那一步又碰上 port_in_use 时整个重来（新占一个端口 → 看到 fatal → 放掉 → 再起），最多 3 次。
  const ATTEMPTS = 3;
  for (let attempt = 1; ; attempt++) {
    const blocker = createServer();
    servers.push(blocker);
    await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", () => r()));
    const port = (blocker.address() as { port: number }).port;
    const env = { OPENDOTS_PORT: String(port) };
    const msg = await expectFatal(t.launch({ env }), "port_in_use");
    expect(msg).toContain(`端口 ${port}`);

    // 终端里：退出码 1，stderr 一行原因，没有调用栈；stdout 上不出现协议
    const term = t.launch({ args: [], env });
    const exit = await term.waitExit();
    expect(exit.code).toBe(1);
    expect(term.stderr()).toContain(`OpenDots 没有启动：端口 ${port} 已经被别的程序占用了`);
    expect(term.stderr()).not.toMatch(/\n\s+at /);
    expect(term.messages).toEqual([]);

    // 重启以后：端口放了，同一个端口起得来
    servers.splice(servers.indexOf(blocker), 1);
    await new Promise<void>((r) => blocker.close(() => r()));
    const ok = t.launch({ env });
    const opened = await ok.waitForState((s) => s.phase === "open", { label: "state.phase 是 open" }).then(
      () => true,
      () => false,
    );
    if (!opened) {
      const fatal = ok.of("fatal")[0];
      // 空档里端口被别人拿走了：重来
      if (fatal?.code === "port_in_use" && attempt < ATTEMPTS) continue;
      throw new Error(`第 ${attempt} 次：端口 ${port} 放了以后没起来：${JSON.stringify(ok.messages)}\n${ok.stderrTail()}`);
    }
    expect(ok.lastState()!.url).toBe(`http://127.0.0.1:${port}/`);
    await shutdown(ok);
    return;
  }
}, 180_000);

test.runIf(linux)("场景 166：指针指的目录不在 → fatal data_dir", async () => {
  const t = newTray({ dataDir: null });
  const gone = join(t.root, "gone");
  mkdirSync(t.configDir, { recursive: true });
  writeFileSync(join(t.configDir, "data-dir.json"), JSON.stringify({ version: 1, dataDir: gone, moveId: null, updatedAt: "2026-11-21T00:00:00.000Z" }));
  const msg = await expectFatal(t.launch(), "data_dir");
  expect(msg).toContain(gone);
}, 120_000);

test.runIf(linux)("场景 166：数据目录里有 MOVED-TO.json → fatal data_dir", async () => {
  const t = newTray();
  mkdirSync(t.dataDir!, { recursive: true });
  const to = join(t.root, "elsewhere");
  writeFileSync(join(t.dataDir!, "MOVED-TO.json"), JSON.stringify({ version: 1, moveId: "mov_s166", to, movedAt: "2026-11-21T00:00:00.000Z", gitFilesRenamed: [] }));
  const msg = await expectFatal(t.launch(), "data_dir");
  expect(msg).toContain(to);
}, 120_000);

test.runIf(linux)("场景 166：OPENDOTS_PORT 不对 → fatal bad_env、退出码 2；终端里还是原来那一行", async () => {
  const t = newTray({ port: "not-a-port" });
  const run = t.launch();
  const exit = await run.waitExit();
  expect(exit).toEqual({ code: 2, signal: null });
  expect(run.stdoutLines).toHaveLength(2);
  expect(run.messages[1]).toEqual({ t: "fatal", code: "bad_env", message: "OPENDOTS_PORT 不是有效的端口：not-a-port" });
  const term = t.launch({ args: [] });
  expect((await term.waitExit()).code).toBe(2);
  expect(term.stderr().trim()).toBe("OPENDOTS_PORT 不是有效的端口：not-a-port");
}, 120_000);
