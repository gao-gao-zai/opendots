// SPDX-License-Identifier: GPL-3.0-or-later
// 登录时自启的服务这一边（m6-spec 6.3～6.5，E 块）：hello.firstRun、启动时查一次（moved 改指向、提示一次）、托盘菜单的 autostart.set、
// 要退出时等 firstRun（最多 3 秒）。托盘这边是假的：记下发出去的消息，测试按 id 回答。
import type { AutostartStatus, ServiceMessage } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { AUTOSTART_TEXT } from "../runtime/autostart.ts";
import { AutostartLink } from "./autostart-link.ts";
import {
  AUTOSTART_NOTICE_TEXT,
  AUTOSTART_SETTINGS_HREF,
  AutostartFlow,
  FIRST_RUN_EXIT_WAIT_MS,
  HELLO_GRACE_MS,
  type AutostartRepointedCommand,
} from "./autostart-flow.ts";
import type { TrayHello } from "./channel.ts";
import { ManualTimers } from "./test-timers.ts";

const EXE = "E:\\新地方\\OpenDots\\OpenDots.exe";
const SELF = `"${EXE}" --autostart`;
const OLD = "D:\\旧地方\\OpenDots\\OpenDots.exe";
const OFF12 = "030000000000000000000000";

type Facts = { runValue: string | null; approved: string | null; selfCommand: string; targetExists: boolean };
const F = {
  off: { runValue: null, approved: null, selfCommand: SELF, targetExists: true },
  on: { runValue: SELF, approved: null, selfCommand: SELF, targetExists: true },
  disabledByYou: { runValue: SELF, approved: OFF12, selfCommand: SELF, targetExists: true },
  otherCopy: { runValue: `"${OLD}" --autostart`, approved: null, selfCommand: SELF, targetExists: true },
  moved: { runValue: `"${OLD}" --autostart`, approved: null, selfCommand: SELF, targetExists: false },
} satisfies Record<string, Facts>;

function hello(o: Partial<TrayHello> = {}): TrayHello {
  return { t: "hello", v: 1, trayVersion: "0.6.0", exePath: EXE, launchedBy: "user", ...o } as TrayHello;
}

/** 让出几轮事件循环（不是睡固定时间）。 */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

function wire(o: { connected?: boolean; app?: boolean; submitThrows?: boolean; linkTimeoutMs?: number } = {}) {
  const sent: ServiceMessage[] = [];
  const notices: { title: string; body: string; href: string }[] = [];
  const submitted: AutostartRepointedCommand[] = [];
  const logs: { level: string; msg: string; extra?: Record<string, unknown> | undefined }[] = [];
  const log = {
    info: (msg: string, extra?: Record<string, unknown>) => void logs.push({ level: "info", msg, extra }),
    warn: (msg: string, extra?: Record<string, unknown>) => void logs.push({ level: "warn", msg, extra }),
  };
  const st = { connected: o.connected ?? true };
  /** 托盘 2 秒没回用的定时器。 */
  const linkTimers = new ManualTimers();
  /** beforeExit 的 3 秒、等 hello 的 0.5 秒用的定时器。 */
  const flowTimers = new ManualTimers();
  const link = new AutostartLink({ send: (m) => sent.push(m), connected: () => st.connected, log, timers: linkTimers, ...(o.linkTimeoutMs ? { timeoutMs: o.linkTimeoutMs } : {}) });
  let n = 0;
  const flow = new AutostartFlow({
    link,
    connected: () => st.connected,
    notice: (title, body, href) => void notices.push({ title, body, href }),
    app: () =>
      o.app === false
        ? null
        : {
            clock: { now: () => "2026-11-21T00:00:00.000Z" },
            submit: async (cmd) => {
              if (o.submitThrows) throw new Error("服务正在关");
              submitted.push(cmd);
              return { status: "accepted", commandId: cmd.commandId, sequence: 1, result: null, duplicate: false };
            },
          },
    log,
    timers: flowTimers,
    newId: () => `id${++n}`,
  });
  const of = <T extends ServiceMessage["t"]>(t: T) => sent.filter((m): m is Extract<ServiceMessage, { t: T }> => m.t === t);
  const answered = new Set<string>();
  /** 回答还没回答过的那一个 autostart.query（等它发出来）。 */
  const facts = async (f: Facts) => {
    await settle();
    const q = of("autostart.query").find((m) => !answered.has(m.id));
    if (!q) throw new Error("没有在等回答的 autostart.query");
    answered.add(q.id);
    link.onFacts({ t: "autostart.facts", id: q.id, ...f });
    await settle();
  };
  const done = async (ok: boolean, error: string | null = null) => {
    await settle();
    const a = of("autostart.apply").find((m) => !answered.has(m.id));
    if (!a) throw new Error("没有在等回答的 autostart.apply");
    answered.add(a.id);
    link.onDone({ t: "autostart.done", id: a.id, ok, error });
    await settle();
  };
  const statuses = (): AutostartStatus[] => of("autostart.status").map((m) => m.status);
  const actions = () => of("autostart.apply").map((m) => m.action);
  return { sent, notices, submitted, logs, st, linkTimers, flowTimers, link, flow, of, facts, done, statuses, actions };
}

describe("hello.firstRun（安装程序的勾选框，第 6.4 节）", () => {
  it("autostart: true、现在是 off：query → enable → 再问一次 → 推 status（只在做完以后推一次）；不等 HTTP、开库", async () => {
    const w = wire();
    w.flow.onHello(hello({ firstRun: { autostart: true } }));
    await w.facts(F.off);
    // 问的那一次不推：托盘收到这一代的第一条 status 就不再带 firstRun 了
    expect(w.statuses()).toEqual([]);
    expect(w.actions()).toEqual(["enable"]);
    await w.done(true);
    expect(w.statuses()).toEqual([]);
    await w.facts(F.on);
    expect(w.statuses()).toEqual(["on"]);
    expect(w.notices).toEqual([]);
    expect(w.submitted).toEqual([]);
  });

  it.each<[string, boolean, Facts, string | null]>([
    ["true、disabled_by_you：不改回去（你关掉的，程序自己永远不改回去）", true, F.disabledByYou, null],
    ["true、on：不动", true, F.on, null],
    ["true、other_copy：repoint（保留任务管理器里的开关）", true, F.otherCopy, "repoint"],
    ["true、moved：repoint", true, F.moved, "repoint"],
    ["false、off：不动", false, F.off, null],
    ["false、other_copy：不动", false, F.otherCopy, null],
    ["false、moved：disable（删掉坏值，不按 6.5 改指向）", false, F.moved, "disable"],
    ["false、on：disable", false, F.on, "disable"],
    ["false、disabled_by_you：不动", false, F.disabledByYou, null],
  ])("%s", async (_name, autostart, before, action) => {
    const w = wire();
    w.flow.onHello(hello({ firstRun: { autostart } }));
    await w.facts(before);
    if (action === null) {
      expect(w.actions()).toEqual([]);
      expect(w.statuses()).toHaveLength(1);
      return;
    }
    expect(w.actions()).toEqual([action]);
    await w.done(true);
    await w.facts(action === "disable" ? F.off : F.on);
    expect(w.statuses()).toEqual([action === "disable" ? "off" : "on"]);
  });

  it("这一代不走 6.5：进入 open 以后也不再查、不改指向，不发'自启改了指向'", async () => {
    const w = wire();
    w.flow.onHello(hello({ firstRun: { autostart: false } }));
    w.flow.notePhase("open");
    await w.facts(F.moved);
    expect(w.actions()).toEqual(["disable"]);
    await w.done(true);
    await w.facts(F.off);
    w.flow.notePhase("open");
    await settle();
    expect(w.of("autostart.query")).toHaveLength(2);
    expect(w.notices).toEqual([]);
    expect(w.submitted).toEqual([]);
  });

  it("托盘 2 秒没回事实：当 unsupported，照样推 status（托盘就不再带 firstRun）；不 apply", async () => {
    const w = wire();
    w.flow.onHello(hello({ firstRun: { autostart: true } }));
    await settle();
    w.linkTimers.advance(2_000);
    await settle();
    expect(w.statuses()).toEqual(["unsupported"]);
    expect(w.actions()).toEqual([]);
  });

  it("托盘没改成（写注册表出错）：弹一条气泡说原因，再问一次、推 status", async () => {
    const w = wire();
    w.flow.onHello(hello({ firstRun: { autostart: true } }));
    await w.facts(F.off);
    await w.done(false, "拒绝访问");
    expect(w.notices).toEqual([{ title: AUTOSTART_NOTICE_TEXT.failedTitle, body: "拒绝访问", href: AUTOSTART_SETTINGS_HREF }]);
    await w.facts(F.off);
    expect(w.statuses()).toEqual(["off"]);
  });

  it("命令超过 260 个字符：不请托盘写，气泡说原因，推现在的 status", async () => {
    const w = wire();
    const long = `"C:\\${"x".repeat(300)}\\OpenDots.exe" --autostart`;
    w.flow.onHello(hello({ firstRun: { autostart: true } }));
    await w.facts({ ...F.off, selfCommand: long });
    expect(w.actions()).toEqual([]);
    expect(w.notices).toEqual([{ title: AUTOSTART_NOTICE_TEXT.failedTitle, body: AUTOSTART_TEXT.tooLong(long.length), href: AUTOSTART_SETTINGS_HREF }]);
    expect(w.statuses()).toEqual(["off"]);
  });

  it("--autostart 启动的托盘带了 firstRun（不该发生）：不照它改，只当普通的自启启动（不变量 8）", async () => {
    const w = wire();
    w.flow.onHello(hello({ launchedBy: "autostart", firstRun: { autostart: false } }));
    await settle();
    expect(w.of("autostart.query")).toEqual([]);
    expect(w.logs.some((l) => l.level === "warn" && l.msg.includes("不照它改"))).toBe(true);
    w.flow.notePhase("open");
    await w.facts(F.on);
    expect(w.actions()).toEqual([]);
    expect(w.statuses()).toEqual(["on"]);
  });

  it("只认第一条 hello", async () => {
    const w = wire();
    w.flow.onHello(hello({ firstRun: { autostart: true } }));
    w.flow.onHello(hello({ firstRun: { autostart: true } }));
    await settle();
    expect(w.of("autostart.query")).toHaveLength(1);
  });
});

describe("要退出时（beforeExit）：等 firstRun 推完 status，最多 3 秒（第 6.4 节，v0.6）", () => {
  it("firstRun 做完就返回（先推 status，再让 main.ts 发 fatal）", async () => {
    const w = wire();
    w.flow.onHello(hello({ firstRun: { autostart: true } }));
    let back = false;
    const p = w.flow.beforeExit().then(() => (back = true));
    await w.facts(F.off);
    await w.done(true);
    expect(back).toBe(false);
    await w.facts(F.on);
    await p;
    expect(w.statuses()).toEqual(["on"]);
    expect(w.flowTimers.pending).toBe(0);
  });

  it("超过 3 秒没做完：照样返回（记一行），不卡住退出", async () => {
    const w = wire({ linkTimeoutMs: 60_000 });
    w.flow.onHello(hello({ firstRun: { autostart: true } }));
    let back = false;
    const p = w.flow.beforeExit().then(() => (back = true));
    await settle();
    w.flowTimers.advance(FIRST_RUN_EXIT_WAIT_MS - 1);
    await settle();
    expect(back).toBe(false);
    w.flowTimers.advance(1);
    await p;
    expect(w.logs.some((l) => l.level === "warn" && l.msg.includes("3 秒内没处理完"))).toBe(true);
    expect(w.statuses()).toEqual([]);
  });

  it("还没读到 hello：最多等 0.5 秒；这期间来了带 firstRun 的，接着等它（算在 3 秒里）", async () => {
    const w = wire();
    let back = false;
    const p = w.flow.beforeExit().then(() => (back = true));
    await settle();
    w.flowTimers.advance(100);
    w.flow.onHello(hello({ firstRun: { autostart: false } }));
    await w.facts(F.moved);
    expect(back).toBe(false);
    await w.done(true);
    await w.facts(F.off);
    await p;
    expect(w.actions()).toEqual(["disable"]);
    expect(w.statuses()).toEqual(["off"]);
  });

  it("0.5 秒还没有 hello：返回（场景 166 那种没有托盘说话的）", async () => {
    const w = wire();
    let back = false;
    const p = w.flow.beforeExit().then(() => (back = true));
    await settle();
    w.flowTimers.advance(HELLO_GRACE_MS - 1);
    await settle();
    expect(back).toBe(false);
    w.flowTimers.advance(1);
    await p;
    expect(w.sent).toEqual([]);
  });

  it("hello 不带 firstRun、托盘没连着、控制通道断了：马上返回", async () => {
    const a = wire();
    a.flow.onHello(hello());
    await a.flow.beforeExit();
    const b = wire({ connected: false });
    await b.flow.beforeExit();
    const c = wire();
    c.flow.onHello(hello({ firstRun: { autostart: true } }));
    c.flow.onEnd();
    await c.flow.beforeExit();
    // 等 hello 时托盘没了：不再等
    const d = wire();
    const p = d.flow.beforeExit();
    d.flow.onEnd();
    await p;
    expect(d.flowTimers.pending).toBe(0);
  });
});

describe("启动时查一次（第 6.5 节，hello 不带 firstRun）", () => {
  it("moved、不是 --autostart 启动：进入 open 以后 repoint，托盘一条气泡、收件箱一条通知，都只一次", async () => {
    const w = wire();
    w.flow.onHello(hello({ launchedBy: "user" }));
    w.flow.notePhase("starting");
    await settle();
    expect(w.of("autostart.query")).toEqual([]);
    w.flow.notePhase("open");
    await w.facts(F.moved);
    expect(w.actions()).toEqual(["repoint"]);
    await w.done(true);
    // 再问的那一次回来以后：先提示（气泡、收件箱），最后才推 status（推 status 就是做完了）
    let pushedAfter = { notices: -1, submitted: -1 };
    const original = w.link.pushStatus.bind(w.link);
    w.link.pushStatus = (s) => {
      pushedAfter = { notices: w.notices.length, submitted: w.submitted.length };
      original(s);
    };
    await w.facts(F.on);
    expect(pushedAfter).toEqual({ notices: 1, submitted: 1 });
    expect(w.statuses()).toEqual(["on"]);
    expect(w.notices).toEqual([{ title: "自启改了指向", body: `自启已改成指向 ${EXE}`, href: "#/settings/general" }]);
    expect(w.submitted).toEqual([
      { commandId: "cmd:autostart-repointed:id1", actor: "runtime", issuedAt: "2026-11-21T00:00:00.000Z", body: { type: "autostart.repointed", payload: { from: OLD, to: EXE } } },
    ]);
    // 再进入 open（同进程重启以后）：一个进程只查一次
    w.flow.notePhase("moving");
    w.flow.notePhase("starting");
    w.flow.notePhase("open");
    await settle();
    expect(w.of("autostart.query")).toHaveLength(2);
    expect(w.notices).toHaveLength(1);
    expect(w.submitted).toHaveLength(1);
  });

  it("口令模式：locked 时只问一次、推 status（菜单能点）；解锁进入 open 以后才查 moved", async () => {
    const w = wire();
    w.flow.onHello(hello({ launchedBy: "install" }));
    w.flow.notePhase("locked");
    await w.facts(F.moved);
    expect(w.statuses()).toEqual(["moved"]);
    expect(w.actions()).toEqual([]);
    w.flow.notePhase("locked");
    await settle();
    expect(w.of("autostart.query")).toHaveLength(1);
    w.flow.notePhase("open");
    await w.facts(F.moved);
    expect(w.actions()).toEqual(["repoint"]);
    await w.done(true);
    await w.facts(F.on);
    expect(w.notices).toHaveLength(1);
    expect(w.submitted).toHaveLength(1);
  });

  it.each<[string, Facts, AutostartStatus]>([
    ["on", F.on, "on"],
    ["off", F.off, "off"],
    ["disabled_by_you", F.disabledByYou, "disabled_by_you"],
    ["other_copy（两份并存，不动）", F.otherCopy, "other_copy"],
  ])("%s：不动，只推 status", async (_name, f, status) => {
    const w = wire();
    w.flow.onHello(hello());
    w.flow.notePhase("open");
    await w.facts(f);
    expect(w.actions()).toEqual([]);
    expect(w.statuses()).toEqual([status]);
    expect(w.notices).toEqual([]);
  });

  it("--autostart 启动：moved 也不改（不变量 8），只推 status；你在托盘菜单上点的照做", async () => {
    const w = wire();
    w.flow.onHello(hello({ launchedBy: "autostart" }));
    w.flow.notePhase("open");
    await w.facts(F.moved);
    expect(w.actions()).toEqual([]);
    expect(w.statuses()).toEqual(["moved"]);
    void w.flow.set(true);
    await w.facts(F.moved);
    expect(w.actions()).toEqual(["repoint"]);
    await w.done(true);
    await w.facts(F.on);
    expect(w.statuses()).toEqual(["moved", "on"]);
    // 你点的不算"自动改了指向"：不发那条提示
    expect(w.notices).toEqual([]);
    expect(w.submitted).toEqual([]);
  });

  it("改指向没改成：气泡说原因，不发'自启改了指向'", async () => {
    const w = wire();
    w.flow.onHello(hello());
    w.flow.notePhase("open");
    await w.facts(F.moved);
    await w.done(false, "拒绝访问");
    await w.facts(F.moved);
    expect(w.notices).toEqual([{ title: AUTOSTART_NOTICE_TEXT.failedTitle, body: "拒绝访问", href: AUTOSTART_SETTINGS_HREF }]);
    expect(w.submitted).toEqual([]);
    expect(w.statuses()).toEqual(["moved"]);
  });

  it("托盘没说原因：气泡写'详情见托盘日志'", async () => {
    const w = wire();
    w.flow.onHello(hello());
    w.flow.notePhase("open");
    await w.facts(F.moved);
    await w.done(false, null);
    await w.facts(F.moved);
    expect(w.notices).toEqual([{ title: AUTOSTART_NOTICE_TEXT.failedTitle, body: AUTOSTART_NOTICE_TEXT.noReason, href: AUTOSTART_SETTINGS_HREF }]);
  });

  it("服务两轮之间（app 为 null）：气泡照发，收件箱的通知没发（记一行）", async () => {
    const w = wire({ app: false });
    w.flow.onHello(hello());
    w.flow.notePhase("open");
    await w.facts(F.moved);
    await w.done(true);
    await w.facts(F.on);
    expect(w.notices).toHaveLength(1);
    expect(w.logs.some((l) => l.msg.includes("收件箱的通知没发"))).toBe(true);
  });

  it("提交通知出错（服务正在关）：记一行，照样推 status", async () => {
    const w = wire({ submitThrows: true });
    w.flow.onHello(hello());
    w.flow.notePhase("open");
    await w.facts(F.moved);
    await w.done(true);
    await w.facts(F.on);
    expect(w.statuses()).toEqual(["on"]);
    expect(w.logs.some((l) => l.level === "warn" && l.msg === "自启改了指向，收件箱的通知没发成")).toBe(true);
  });

  it("没收到 hello（不知道怎么启动的）：不查、不改", async () => {
    const w = wire();
    w.flow.notePhase("open");
    await settle();
    expect(w.sent).toEqual([]);
  });

  it("托盘 2 秒没回：推 unsupported", async () => {
    const w = wire();
    w.flow.onHello(hello());
    w.flow.notePhase("open");
    await settle();
    w.linkTimers.advance(2_000);
    await settle();
    expect(w.statuses()).toEqual(["unsupported"]);
  });
});

describe("托盘菜单的'登录时启动'（autostart.set {on}，第 6.3 节）", () => {
  it.each<[string, boolean, Facts, string | null]>([
    ["on: true、off → enable", true, F.off, "enable"],
    ["on: true、disabled_by_you → reenable", true, F.disabledByYou, "reenable"],
    ["on: true、other_copy → repoint", true, F.otherCopy, "repoint"],
    ["on: true、moved → repoint", true, F.moved, "repoint"],
    ["on: true、on → 不动", true, F.on, null],
    ["on: false、on → disable", false, F.on, "disable"],
    ["on: false、off → 不动", false, F.off, null],
    ["on: false、disabled_by_you → 不动", false, F.disabledByYou, null],
    ["on: false、other_copy → 不动（别的那一份的值不删）", false, F.otherCopy, null],
    ["on: false、moved → 不动", false, F.moved, null],
  ])("%s；做完再查一次、推 status", async (_name, on, before, action) => {
    const w = wire();
    void w.flow.set(on);
    await w.facts(before);
    if (action === null) {
      expect(w.actions()).toEqual([]);
      expect(w.statuses()).toHaveLength(1);
      return;
    }
    expect(w.actions()).toEqual([action]);
    await w.done(true);
    await w.facts(on ? F.on : F.off);
    expect(w.statuses()).toEqual([on ? "on" : "off"]);
  });

  it("排队：firstRun 还在做时点的，等它做完再问（一次只做一件）", async () => {
    const w = wire();
    w.flow.onHello(hello({ firstRun: { autostart: true } }));
    void w.flow.set(false);
    await w.facts(F.off);
    expect(w.of("autostart.query")).toHaveLength(1);
    await w.done(true);
    await w.facts(F.on);
    expect(w.statuses()).toEqual(["on"]);
    // 轮到托盘菜单的 set(false)
    await w.facts(F.on);
    expect(w.actions()).toEqual(["enable", "disable"]);
    await w.done(true);
    await w.facts(F.off);
    expect(w.statuses()).toEqual(["on", "off"]);
  });

  it("问不到（没有托盘连着）：不发任何东西", async () => {
    const w = wire({ connected: false });
    await w.flow.set(true);
    expect(w.sent).toEqual([]);
  });
});
