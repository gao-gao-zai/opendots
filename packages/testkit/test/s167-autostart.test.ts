// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 167（m6-spec 11.4、6.2～6.5，不变量 8）：登录时自启。用假托盘照托盘的做法起真的 main.ts，假托盘照一份假的注册表
// （HKCU 的 Run、StartupApproved\Run 里的 OpenDots）回 autostart.facts，照托盘的四个动作改它（第 6.2 节）。不在 Windows 上做任何事。
// - 托盘报不同的事实：GET /autostart 的状态对，每次都推 autostart.status 给托盘；
// - POST 发对的 autostart.apply；disabled_by_you 时 enable 回 409、不碰 StartupApproved，只有 reenable 才写回；
// - --autostart 启动的从不自动 repoint（你在托盘菜单上点的照做，v0.6）；
// - hello.firstRun 的两条：true 遇到 disabled_by_you 不改回去；false 遇到 moved 删掉坏值、不改指向；
// - 不是 --autostart 启动、moved：repoint，托盘一条气泡、收件箱一条通知，只一次；
// - 托盘不回：unsupported；
// - 自检没过、数据目录有问题的那一代也先照 firstRun 设好、推完 status，再发 fatal 退出。
// 每一种都有"重启以后"：状态以注册表为准，托盘收到 status 以后 hello 不再带 firstRun，同一件事不再做一次。不调任何模型。
import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AutostartAction, AutostartInfo, Notification } from "@opendots/contracts";
import { afterEach, expect, test } from "vitest";
import { FakeTray, findOnPath, seedWebSession, trayWebClient, type AutostartFactsReply, type TrayRun } from "../src/index.ts";

const linux = process.platform === "linux";

const trays: FakeTray[] = [];
afterEach(async () => {
  for (const t of trays.splice(0)) await t.close();
});

function newTray(...args: ConstructorParameters<typeof FakeTray>): FakeTray {
  const t = new FakeTray(...args);
  trays.push(t);
  return t;
}

const SELF_EXE = "C:\\Users\\张三\\AppData\\Local\\Programs\\OpenDots\\OpenDots.exe";
const SELF = `"${SELF_EXE}" --autostart`;
const OLD_EXE = "D:\\旧的解压目录\\OpenDots\\OpenDots.exe";
const OLD = `"${OLD_EXE}" --autostart`;
const ON12 = `02${"00".repeat(11)}`;
const OFF12 = `03${"00".repeat(11)}`;

/** 假的注册表：照托盘的四个动作改（第 6.2 节）。几次启动共用一份（重启以后看的就是它）。 */
class FakeRegistry {
  run: string | null = null;
  approved: string | null = null;
  /** 已经不在的 exe（托盘报 targetExists: false 的）。 */
  readonly gone = new Set<string>();
  /** 托盘收到的动作（所有的启动加起来）。 */
  readonly applied: AutostartAction[] = [];

  facts(): AutostartFactsReply {
    const exe = this.run === null ? null : this.run.startsWith('"') ? this.run.slice(1, this.run.indexOf('"', 1)) : this.run.split(" ")[0]!;
    return { runValue: this.run, approved: this.approved, selfCommand: SELF, targetExists: exe === null || !this.gone.has(exe) };
  }

  apply(action: AutostartAction): { ok: boolean; error: string | null } {
    this.applied.push(action);
    switch (action) {
      case "enable":
        this.run = SELF;
        this.approved = null;
        break;
      case "disable":
        this.run = null;
        this.approved = null;
        break;
      case "reenable":
        if (this.approved === null) return { ok: false, error: "StartupApproved 里没有 OpenDots" };
        this.approved = ON12;
        break;
      case "repoint":
        this.run = SELF;
        break;
    }
    return { ok: true, error: null };
  }
}

interface StartOptions {
  launchedBy?: "autostart" | "user" | "install";
  firstRun?: { autostart: boolean };
  env?: Record<string, string>;
  /** 托盘不回自启的问题（读注册表出错时就是这样）。 */
  silent?: boolean;
}

/** 照托盘的做法起服务：一起子进程就发 hello（不等服务的），之后照注册表回自启的问题。 */
function start(t: FakeTray, reg: FakeRegistry, o: StartOptions = {}): TrayRun {
  const run = t.launch(o.env ? { env: o.env } : {});
  if (!o.silent) run.serveAutostart(() => reg.facts(), (a) => reg.apply(a));
  run.hello({ launchedBy: o.launchedBy ?? "user", exePath: SELF_EXE, ...(o.firstRun ? { firstRun: o.firstRun } : {}) });
  return run;
}

/** 起来、等到 open，再等到启动时的那一次推了 status（第 6.5 节；firstRun 的那一代是它推的）。 */
async function openRun(t: FakeTray, reg: FakeRegistry, o: StartOptions = {}): Promise<{ run: TrayRun; status: string; port: number }> {
  const run = start(t, reg, o);
  await run.waitForState((s) => s.phase === "open", { label: "state.phase 是 open" });
  const status = (await run.waitFor("autostart.status", () => true, { label: "收到 autostart.status" })).status;
  return { run, status, port: Number(new URL(run.lastState()!.url!).port) };
}

async function shutdown(run: TrayRun): Promise<void> {
  run.send({ t: "shutdown", reason: "user" });
  expect((await run.waitExit()).code).toBe(0);
}

async function getAutostart(port: number, cookie: string): Promise<AutostartInfo> {
  const r = await trayWebClient(port, cookie)("GET", "/autostart");
  expect(r.status).toBe(200);
  return (await r.json()) as AutostartInfo;
}

async function postAutostart(port: number, cookie: string, action: string): Promise<{ status: number; body: unknown }> {
  const r = await trayWebClient(port, cookie)("POST", "/autostart", { action });
  return { status: r.status, body: await r.json() };
}

async function inbox(port: number, cookie: string): Promise<Notification[]> {
  const r = await trayWebClient(port, cookie)("GET", "/notifications?kind=autostart_repointed");
  expect(r.status).toBe(200);
  return ((await r.json()) as { items: Notification[] }).items;
}

/** 托盘收到的最后一条 autostart.status。 */
const lastStatus = (run: TrayRun) => run.of("autostart.status").at(-1)?.status ?? null;

test.runIf(linux)("场景 167：托盘报不同的事实 → GET /autostart 的状态对，每次都推 status；重启以后照注册表", async () => {
  const t = newTray();
  const { cookie } = await seedWebSession(t);
  const reg = new FakeRegistry();
  // --autostart 启动：程序不自动改什么，下面 moved 也只是显示
  const { run, status, port } = await openRun(t, reg, { launchedBy: "autostart" });
  expect(status).toBe("off");

  const cases: [string, Pick<FakeRegistry, "run" | "approved">, boolean, Partial<AutostartInfo>][] = [
    ["Run 里没有", { run: null, approved: null }, true, { status: "off", command: SELF, otherPath: null, limitNote: null }],
    ["指向这一份", { run: SELF, approved: null }, true, { status: "on", otherPath: null }],
    ["路径大小写不同、不带引号", { run: `${SELF_EXE.toUpperCase()} --autostart`, approved: null }, true, { status: "on" }],
    ["StartupApproved 02", { run: SELF, approved: ON12 }, true, { status: "on" }],
    ["StartupApproved 全 0", { run: SELF, approved: "00".repeat(12) }, true, { status: "on" }],
    ["StartupApproved 03（你在任务管理器里关了）", { run: SELF, approved: OFF12 }, true, { status: "disabled_by_you", limitNote: null }],
    ["指向另一份、还在", { run: OLD, approved: null }, true, { status: "other_copy", otherPath: OLD_EXE }],
    ["指向的已经不在", { run: OLD, approved: null }, false, { status: "moved", otherPath: OLD_EXE }],
  ];
  for (const [name, values, exists, want] of cases) {
    reg.run = values.run;
    reg.approved = values.approved;
    if (exists) reg.gone.delete(OLD_EXE);
    else reg.gone.add(OLD_EXE);
    const from = run.messages.length;
    expect(await getAutostart(port, cookie), name).toMatchObject(want);
    expect((await run.waitFor("autostart.status", () => true, { from })).status, name).toBe(want.status);
  }
  expect(reg.applied).toEqual([]);
  await shutdown(run);

  // 重启以后：状态不在库里另存，以注册表为准；不是 --autostart 启动、other_copy 也不动
  reg.gone.delete(OLD_EXE);
  const again = await openRun(t, reg);
  expect(again.status).toBe("other_copy");
  expect(await getAutostart(again.port, cookie)).toMatchObject({ status: "other_copy", otherPath: OLD_EXE });
  expect(reg.applied).toEqual([]);
  await shutdown(again.run);
}, 120_000);

test.runIf(linux)("场景 167：POST 发对的 autostart.apply；disabled_by_you 时 enable 回 409、不碰 StartupApproved，只有 reenable 写回；重启以后照旧", async () => {
  const t = newTray();
  const { cookie } = await seedWebSession(t);
  const reg = new FakeRegistry();
  const { run, status, port } = await openRun(t, reg);
  expect(status).toBe("off");

  // off → enable
  let r = await postAutostart(port, cookie, "enable");
  expect(r).toMatchObject({ status: 200, body: { status: "on", command: SELF } });
  expect(reg.applied).toEqual(["enable"]);
  expect([reg.run, reg.approved]).toEqual([SELF, null]);
  expect(lastStatus(run)).toBe("on");

  // 你在任务管理器里关掉了
  reg.approved = OFF12;
  expect((await getAutostart(port, cookie)).status).toBe("disabled_by_you");
  // enable 会删掉 StartupApproved（等于替你打开）：回 409，不发 apply
  r = await postAutostart(port, cookie, "enable");
  expect(r.status).toBe(409);
  expect((r.body as { error: { code: string; message: string } }).error).toEqual({ code: "invalid_state", message: '你在任务管理器里关掉了 OpenDots 的自启：要打开，请点"重新打开"' });
  r = await postAutostart(port, cookie, "repoint");
  expect(r.status).toBe(409);
  expect(reg.applied).toEqual(["enable"]);
  expect(reg.approved).toBe(OFF12);
  expect(lastStatus(run)).toBe("disabled_by_you");
  // 只有你点了"重新打开"才写回
  r = await postAutostart(port, cookie, "reenable");
  expect(r).toMatchObject({ status: 200, body: { status: "on" } });
  expect(reg.applied).toEqual(["enable", "reenable"]);
  expect(reg.approved).toBe(ON12);
  expect(lastStatus(run)).toBe("on");
  // 开着时 reenable：409
  expect((await postAutostart(port, cookie, "reenable")).status).toBe(409);
  // 托盘菜单取消勾选（autostart.set {on: false}）：disable，推 off
  const from = run.messages.length;
  run.send({ t: "autostart.set", on: false });
  expect((await run.waitFor("autostart.status", () => true, { from })).status).toBe("off");
  expect(reg.applied).toEqual(["enable", "reenable", "disable"]);
  expect([reg.run, reg.approved]).toEqual([null, null]);
  await shutdown(run);

  // 重启以后：还是关着，不做任何动作
  const again = await openRun(t, reg);
  expect(again.status).toBe("off");
  expect((await getAutostart(again.port, cookie)).status).toBe("off");
  expect(reg.applied).toEqual(["enable", "reenable", "disable"]);
  await shutdown(again.run);
}, 120_000);

test.runIf(linux)("场景 167：--autostart 启动的从不自动 repoint（moved 也只显示）；重启以后还是 --autostart 也不改；你在托盘菜单上点的照做", async () => {
  const t = newTray();
  const { cookie } = await seedWebSession(t);
  const reg = new FakeRegistry();
  reg.run = OLD;
  reg.gone.add(OLD_EXE);
  const { run, status, port } = await openRun(t, reg, { launchedBy: "autostart" });
  expect(status).toBe("moved");
  expect((await getAutostart(port, cookie)).status).toBe("moved");
  expect(run.of("autostart.apply")).toEqual([]);
  expect(reg.run).toBe(OLD);
  await shutdown(run);

  // 重启以后（又是登录时自启）：照样不改
  const again = await openRun(t, reg, { launchedBy: "autostart" });
  expect(again.status).toBe("moved");
  expect(again.run.of("autostart.apply")).toEqual([]);
  expect(reg.applied).toEqual([]);
  // 你在这次运行里自己点了"登录时启动"（第 6.1 节，v0.6）：照做，但这不算程序自己改的，不发"自启改了指向"
  const from = again.run.messages.length;
  again.run.send({ t: "autostart.set", on: true });
  expect((await again.run.waitFor("autostart.status", () => true, { from })).status).toBe("on");
  expect(reg.applied).toEqual(["repoint"]);
  expect(again.run.of("notify").filter((n) => n.title.includes("自启"))).toEqual([]);
  expect(await inbox(again.port, cookie)).toEqual([]);
  await shutdown(again.run);
}, 120_000);

test.runIf(linux)("场景 167：不是 --autostart 启动、moved → repoint，托盘一条气泡、收件箱一条通知；重启以后不再改、不再提示", async () => {
  const t = newTray();
  const { cookie } = await seedWebSession(t);
  const reg = new FakeRegistry();
  reg.run = OLD;
  reg.gone.add(OLD_EXE);
  const { run, status, port } = await openRun(t, reg);
  expect(status).toBe("on");
  expect(reg.applied).toEqual(["repoint"]);
  expect(reg.run).toBe(SELF);
  // 托盘的气泡（点了去设置的常规页）
  const notices = run.of("notify").filter((n) => n.title.includes("自启"));
  expect(notices).toEqual([{ t: "notify", id: notices[0]!.id, title: "自启改了指向", body: `自启已改成指向 ${SELF_EXE}` }]);
  const from = run.messages.length;
  run.send({ t: "open", notifyId: notices[0]!.id });
  expect((await run.waitFor("open.url", () => true, { from })).url).toBe(`http://127.0.0.1:${port}/#/settings/general`);
  // 收件箱
  const items = await inbox(port, cookie);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({ kind: "autostart_repointed", title: `自启已改成指向 ${SELF_EXE}`, status: "unread" });
  expect(items[0]!.body).toContain(OLD_EXE);
  expect(items[0]!.body).toContain("打开这一份之前的那次登录不会自启");
  await shutdown(run);

  // 重启以后：已经指向这一份了，不再改、不再提示
  const again = await openRun(t, reg);
  expect(again.status).toBe("on");
  expect(reg.applied).toEqual(["repoint"]);
  expect(again.run.of("notify").filter((n) => n.title.includes("自启"))).toEqual([]);
  expect(await inbox(again.port, cookie)).toHaveLength(1);
  await shutdown(again.run);
}, 120_000);

test.runIf(linux)("场景 167：hello.firstRun 为 true：off 照 enable 写；遇到 disabled_by_you 不改回去；重启以后不再带 firstRun、不再改", async () => {
  const t = newTray();
  const reg = new FakeRegistry();
  const first = await openRun(t, reg, { launchedBy: "install", firstRun: { autostart: true } });
  expect(first.status).toBe("on");
  expect(reg.applied).toEqual(["enable"]);
  // 这一代只推了一次 status（做完以后），不再走 6.5
  expect(first.run.of("autostart.status")).toHaveLength(1);
  await shutdown(first.run);

  // 别的机器：你早就在任务管理器里关掉了（比如重装），安装时勾了"登录时启动"也不替你打开
  const t2 = newTray();
  const reg2 = new FakeRegistry();
  reg2.run = SELF;
  reg2.approved = OFF12;
  const second = await openRun(t2, reg2, { launchedBy: "install", firstRun: { autostart: true } });
  expect(second.status).toBe("disabled_by_you");
  expect(reg2.applied).toEqual([]);
  expect(reg2.approved).toBe(OFF12);
  await shutdown(second.run);

  // 重启以后：托盘收到过 status，hello 不再带 firstRun；什么都不改
  const again = await openRun(t, reg);
  expect(again.status).toBe("on");
  const again2 = await openRun(t2, reg2);
  expect(again2.status).toBe("disabled_by_you");
  expect(reg.applied).toEqual(["enable"]);
  expect(reg2.applied).toEqual([]);
  await shutdown(again.run);
  await shutdown(again2.run);
}, 120_000);

test.runIf(linux)("场景 167：hello.firstRun 为 false、moved：照 disable 删掉坏值，不改指向、不提示；重启以后不再改", async () => {
  const t = newTray();
  const { cookie } = await seedWebSession(t);
  const reg = new FakeRegistry();
  reg.run = OLD;
  reg.gone.add(OLD_EXE);
  const { run, status, port } = await openRun(t, reg, { launchedBy: "install", firstRun: { autostart: false } });
  expect(status).toBe("off");
  expect(reg.applied).toEqual(["disable"]);
  expect(reg.run).toBeNull();
  expect(run.of("notify").filter((n) => n.title.includes("自启"))).toEqual([]);
  expect(await inbox(port, cookie)).toEqual([]);
  await shutdown(run);

  const again = await openRun(t, reg);
  expect(again.status).toBe("off");
  expect(reg.applied).toEqual(["disable"]);
  await shutdown(again.run);
}, 120_000);

test.runIf(linux)("场景 167：托盘 2 秒不回 → unsupported（推给托盘、GET 也是）；重启以后托盘回了就照常", async () => {
  const t = newTray();
  const { cookie } = await seedWebSession(t);
  const reg = new FakeRegistry();
  reg.run = SELF;
  const { run, status, port } = await openRun(t, reg, { silent: true });
  expect(status).toBe("unsupported");
  const info = await getAutostart(port, cookie);
  expect(info).toMatchObject({ status: "unsupported", command: null });
  expect(info.limitNote).toBe("托盘 2 秒内没有回答，过一会儿再试");
  await shutdown(run);

  const again = await openRun(t, reg);
  expect(again.status).toBe("on");
  expect(await getAutostart(again.port, cookie)).toMatchObject({ status: "on", command: SELF });
  await shutdown(again.run);
}, 120_000);

/** 一个只放 git 和 node 的 bin（"装上 Git 以后"）。 */
function binWithGit(t: FakeTray): string {
  const git = findOnPath("git");
  if (!git) throw new Error("这台机器上没有 git");
  const dir = join(t.root, "bin-with-git");
  mkdirSync(dir, { recursive: true });
  symlinkSync(git, join(dir, "git"));
  symlinkSync(process.execPath, join(dir, "node"));
  return dir;
}

/** 收到的消息类型（按顺序）。 */
const kinds = (run: TrayRun) => run.messages.map((m) => m.t);

test.runIf(linux)("场景 167：自检没过（没装 git）的那一代也先照 firstRun 设好、推完 status，再发 fatal 退出；装上 Git 重启以后不再带 firstRun", async () => {
  const t = newTray({ bin: { git: null } });
  const reg = new FakeRegistry();
  const run = start(t, reg, { launchedBy: "install", firstRun: { autostart: true } });
  const exit = await run.waitExit();
  expect(exit, run.stderrTail()).toEqual({ code: 1, signal: null });
  expect(run.nonProtocol).toEqual([]);
  expect(kinds(run)).toEqual(["hello", "autostart.query", "autostart.apply", "autostart.query", "autostart.status", "fatal"]);
  expect(run.of("fatal")[0]).toMatchObject({ code: "self_check" });
  expect(run.of("autostart.status")[0]!.status).toBe("on");
  expect(reg.applied).toEqual(["enable"]);

  // 重启以后（你装上了 Git，点了重试）
  const again = await openRun(t, reg, { env: { PATH: binWithGit(t) } });
  expect(again.status).toBe("on");
  expect(reg.applied).toEqual(["enable"]);
  await shutdown(again.run);
}, 120_000);

test.runIf(linux)("场景 167：数据目录有问题（MOVED-TO.json）的那一代：定数据目录之前就照 firstRun 设好，再发 fatal data_dir；挪走记录重启以后照常", async () => {
  const t = newTray();
  mkdirSync(t.dataDir!, { recursive: true });
  const movedTo = join(t.dataDir!, "MOVED-TO.json");
  writeFileSync(movedTo, JSON.stringify({ version: 1, moveId: "mov_s167", to: join(t.root, "elsewhere"), movedAt: "2026-11-21T00:00:00.000Z", gitFilesRenamed: [] }));
  const reg = new FakeRegistry();
  reg.run = OLD;
  reg.gone.add(OLD_EXE);
  const run = start(t, reg, { launchedBy: "install", firstRun: { autostart: false } });
  const exit = await run.waitExit();
  expect(exit, run.stderrTail()).toEqual({ code: 1, signal: null });
  expect(kinds(run)).toEqual(["hello", "autostart.query", "autostart.apply", "autostart.query", "autostart.status", "fatal"]);
  expect(run.of("fatal")[0]).toMatchObject({ code: "data_dir" });
  expect(run.of("autostart.status")[0]!.status).toBe("off");
  expect(reg.applied).toEqual(["disable"]);

  // 重启以后
  unlinkSync(movedTo);
  const again = await openRun(t, reg);
  expect(again.status).toBe("off");
  expect(reg.applied).toEqual(["disable"]);
  await shutdown(again.run);
}, 120_000);
