// SPDX-License-Identifier: GPL-3.0-or-later
// 控制通道的读和分发（m6-spec 4.5、5.3）：坏行、不认识的类型记日志后忽略；行首的 U+FEFF、行尾的 \r 容忍；
// 托盘的 hello 版本不一致时之后只认 shutdown；stdin 读到结束、stdout 没了都调 onEnd 一次；处理函数可以替换、出错不崩；
// open、pause、resume 的处理（handlers.ts）：锁定、维护时 ack ok:false 带原因，决策函数拒绝时照实回，接受时 ok:true。
import { PassThrough } from "node:stream";
import { DEFAULT_SETTINGS, type CommandOutcome, type Gate, type ServiceMessage } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { ControlChannel, type ControlLog } from "./channel.ts";
import type { EarlyControl } from "./early.ts";
import { registerServiceHandlers, type HandlerService } from "./handlers.ts";

function fakeOut(): EarlyControl & { sent: ServiceMessage[]; close(): void; flushed: number } {
  const closedFns: (() => void)[] = [];
  let closed = false;
  const o = {
    sent: [] as ServiceMessage[],
    flushed: 0,
    send(m: ServiceMessage) {
      if (!closed) o.sent.push(m);
    },
    async flush() {
      o.flushed++;
    },
    get outputClosed() {
      return closed;
    },
    onOutputClosed(fn: () => void) {
      if (closed) fn();
      else closedFns.push(fn);
    },
    close() {
      closed = true;
      for (const fn of closedFns.splice(0)) fn();
    },
  };
  return o;
}

function fakeLog(): ControlLog & { lines: { level: string; msg: string; extra?: Record<string, unknown> }[] } {
  const lines: { level: string; msg: string; extra?: Record<string, unknown> }[] = [];
  const at = (level: string) => (msg: string, extra?: Record<string, unknown>) => {
    lines.push({ level, msg, ...(extra ? { extra } : {}) });
  };
  return { lines, info: at("info"), warn: at("warn"), error: at("error") };
}

function setup() {
  const out = fakeOut();
  const log = fakeLog();
  const ch = new ControlChannel(out, { log: () => log });
  return { out, log, ch };
}

const HELLO = (v = 1) => JSON.stringify({ t: "hello", v, trayVersion: "0.1.0", exePath: "C:\\Users\\张三\\OpenDots.exe", launchedBy: "autostart" });

describe("ControlChannel：读和分发", () => {
  it("坏行（不是 JSON、没有 t、字段不对、太长）、不认识的类型：记日志后忽略，不崩，不回东西", () => {
    const { ch, out, log } = setup();
    const seen: string[] = [];
    ch.on("shutdown", () => {
      seen.push("shutdown");
    });
    for (const line of ["not json", "[1,2]", '{"x":1}', '{"t":"shutdown","reason":"nope"}', `{"t":"open","notifyId":"${"x".repeat(70_000)}"}`, '{"t":"zzz"}']) {
      expect(() => ch.handleLine(line)).not.toThrow();
    }
    expect(seen).toEqual([]);
    expect(out.sent).toEqual([]);
    expect(log.lines.map((l) => l.extra?.reason ?? l.extra?.t)).toEqual(["not_json", "no_type", "no_type", "bad_fields", "too_long", "zzz"]);
    // 空行直接跳过，不算坏行
    ch.handleLine("");
    ch.handleLine("   ");
    ch.handleLine("\uFEFF");
    expect(log.lines).toHaveLength(6);
  });

  it("行首的 U+FEFF、行尾的 \\r 容忍（托盘用了带 BOM 的编码对象，第 5.3 节）", () => {
    const { ch } = setup();
    const got: string[] = [];
    ch.on("shutdown", (m) => {
      got.push(m.reason);
    });
    ch.handleLine('\uFEFF{"t":"shutdown","reason":"user"}\r');
    expect(got).toEqual(["user"]);
  });

  it("托盘的 hello：记下来；版本一致照常处理别的", () => {
    const { ch } = setup();
    const got: string[] = [];
    ch.on("pause", () => {
      got.push("pause");
    });
    ch.handleLine(HELLO());
    expect(ch.trayHello()).toMatchObject({ trayVersion: "0.1.0", launchedBy: "autostart", exePath: "C:\\Users\\张三\\OpenDots.exe" });
    expect(ch.mismatched).toBe(false);
    ch.handleLine('{"t":"pause"}');
    expect(got).toEqual(["pause"]);
  });

  it("没发 hello 就发别的：照常处理（hello 只用来核对版本）", () => {
    const { ch } = setup();
    const got: string[] = [];
    ch.on("resume", () => {
      got.push("resume");
    });
    ch.handleLine('{"t":"resume"}');
    expect(got).toEqual(["resume"]);
  });

  it("托盘的协议版本不一致：记错误，之后只认 shutdown（托盘自己提示\"请重新安装\"）", () => {
    const { ch, log } = setup();
    const got: string[] = [];
    ch.on("pause", () => {
      got.push("pause");
    });
    ch.on("shutdown", () => {
      got.push("shutdown");
    });
    ch.handleLine(HELLO(2));
    expect(ch.mismatched).toBe(true);
    expect(log.lines.some((l) => l.level === "error")).toBe(true);
    ch.handleLine('{"t":"pause"}');
    ch.handleLine('{"t":"shutdown","reason":"user"}');
    expect(got).toEqual(["shutdown"]);
  });

  it("关闭的流程装好之前来的 shutdown（E 块：定数据目录之前就开始读）：先记下第一条，on('shutdown') 挂上时马上交给它，只交一次", async () => {
    const { ch, log } = setup();
    const input = new PassThrough();
    ch.start(input);
    input.write('{"t":"shutdown","reason":"upgrade"}\n{"t":"shutdown","reason":"user"}\n{"t":"pause"}\n');
    await new Promise((r) => setTimeout(r, 10));
    // shutdown 不算"没人处理、忽略"；别的类型照旧忽略
    expect(log.lines.filter((l) => l.level === "warn").map((l) => l.extra)).toEqual([{ t: "pause" }]);
    expect(log.lines.some((l) => l.msg === "控制通道：收到关闭请求，先记下，等关闭的流程装好再处理")).toBe(true);
    const got: unknown[] = [];
    ch.on("shutdown", (m) => {
      got.push(m);
    });
    // 记着的是第一条
    expect(got).toEqual([{ t: "shutdown", reason: "upgrade" }]);
    // 交过了就不再交：替换处理函数也不会再收到那一条
    ch.on("shutdown", (m) => {
      got.push(m);
    });
    expect(got).toHaveLength(1);
    // 挂上以后来的照常交
    input.write('{"t":"shutdown","reason":"session_end"}\n');
    await new Promise((r) => setTimeout(r, 10));
    expect(got).toEqual([
      { t: "shutdown", reason: "upgrade" },
      { t: "shutdown", reason: "session_end" },
    ]);
  });

  it("只来一条 shutdown、后挂处理函数：调一次；处理函数抛错也只记日志", () => {
    const { ch, log } = setup();
    ch.handleLine('{"t":"shutdown","reason":"user"}');
    let calls = 0;
    ch.on("shutdown", () => {
      calls++;
      throw new Error("关闭出错");
    });
    expect(calls).toBe(1);
    expect(log.lines.filter((l) => l.level === "error").map((l) => l.extra?.error)).toEqual(["关闭出错"]);
  });

  it("后挂的处理函数替换先挂的（C3 换 open）；没人挂的类型记日志后忽略", () => {
    const { ch, log } = setup();
    const got: string[] = [];
    ch.on("open", () => {
      got.push("a");
    });
    ch.on("open", () => {
      got.push("b");
    });
    ch.handleLine('{"t":"open"}');
    ch.handleLine('{"t":"pairing"}');
    expect(got).toEqual(["b"]);
    expect(log.lines.at(-1)?.extra).toEqual({ t: "pairing" });
  });

  it("处理函数抛错、返回的 Promise 被拒绝：记日志，不崩", async () => {
    const { ch, log } = setup();
    ch.on("pause", () => {
      throw new Error("同步出错");
    });
    ch.on("resume", async () => {
      throw new Error("异步出错");
    });
    expect(() => ch.handleLine('{"t":"pause"}')).not.toThrow();
    ch.handleLine('{"t":"resume"}');
    await new Promise((r) => setTimeout(r, 0));
    expect(log.lines.filter((l) => l.level === "error").map((l) => l.extra?.error)).toEqual(["同步出错", "异步出错"]);
  });

  it("stdin 读到结束：onEnd 调一次（之后注册的马上调）；读完的行照常处理", async () => {
    const { ch } = setup();
    const ends: string[] = [];
    const got: string[] = [];
    ch.on("pause", () => {
      got.push("pause");
    });
    ch.onEnd((c) => ends.push(c));
    const input = new PassThrough();
    ch.start(input);
    input.write('{"t":"pause"}\n{"t":"pau');
    input.end('se"}');
    await new Promise((r) => setTimeout(r, 10));
    expect(got).toEqual(["pause", "pause"]);
    expect(ends).toEqual(["stdin_eof"]);
    ch.onEnd((c) => ends.push(`late:${c}`));
    expect(ends).toEqual(["stdin_eof", "late:stdin_eof"]);
    expect(() => ch.start(new PassThrough())).toThrow();
  });

  it('按 "\\n" 切行：JSON 字符串里不转义的 U+2028、U+2029 整行照常解码（readline 会把它们当行尾切开）', async () => {
    const { ch, log } = setup();
    const got: unknown[] = [];
    ch.on("pause", (m) => {
      got.push(m);
    });
    const input = new PassThrough();
    ch.start(input);
    const exePath = "C:\\Users\\张三\\新\u2028文件夹\u2029乙\\OpenDots.exe";
    const hello = JSON.stringify({ t: "hello", v: 1, trayVersion: "0.1.0", exePath, launchedBy: "user" });
    // JSON.stringify 不转义这两个字符：线上就是原样的
    expect(hello).toContain("\u2028");
    expect(hello).toContain("\u2029");
    input.write(`${hello}\n{"t":"pause"}\n`);
    await new Promise((r) => setTimeout(r, 10));
    expect(log.lines).toEqual([expect.objectContaining({ level: "info", msg: "托盘连上了" })]);
    expect(ch.trayHello()?.exePath).toBe(exePath);
    expect(got).toEqual([{ t: "pause" }]);
  });

  it("多字节字符被分到两块里：按字节切、整行再解码，不切坏字符", async () => {
    const { ch, log } = setup();
    const input = new PassThrough();
    ch.start(input);
    const exePath = "D:\\程序\\OpenDots.exe";
    const bytes = Buffer.from(`${JSON.stringify({ t: "hello", v: 1, trayVersion: "0.1.0", exePath, launchedBy: "autostart" })}\r\n`, "utf8");
    const cut = bytes.indexOf(Buffer.from("程", "utf8")) + 1;
    input.write(bytes.subarray(0, cut));
    input.write(bytes.subarray(cut));
    await new Promise((r) => setTimeout(r, 10));
    expect(log.lines.filter((l) => l.level !== "info")).toEqual([]);
    expect(ch.trayHello()).toMatchObject({ exePath, launchedBy: "autostart" });
  });

  it('1 MB 不带换行，再来 "\\n"：只记一条 too_long，不无限攒；之后的消息照常处理', async () => {
    const { ch, log } = setup();
    const got: string[] = [];
    ch.on("pause", () => {
      got.push("pause");
    });
    const input = new PassThrough();
    ch.start(input);
    const piece = Buffer.alloc(16 * 1024, 0x61);
    for (let i = 0; i < 64; i++) input.write(piece);
    input.write("\n");
    input.write('{"t":"pause"}\n');
    await new Promise((r) => setTimeout(r, 20));
    expect(log.lines).toHaveLength(1);
    expect(log.lines[0]).toMatchObject({ level: "warn", extra: { reason: "too_long" } });
    expect(got).toEqual(["pause"]);
    // 攒的字节在上限那里就丢了，没有留下 1 MB
    expect((ch as unknown as { pendingBytes: number }).pendingBytes).toBe(0);
  });

  it("stdin 出错（PassThrough.destroy(err)）：onEnd 拿到 stdin_error，只调一次，没有没接住的异常", async () => {
    const { ch, log } = setup();
    const ends: string[] = [];
    ch.onEnd((c) => ends.push(c));
    const input = new PassThrough();
    ch.start(input);
    const uncaught: unknown[] = [];
    const onUncaught = (e: unknown) => uncaught.push(e);
    // vitest 自己也挂了 uncaughtException；这里另挂一个只为看见有没有漏掉的
    process.on("uncaughtException", onUncaught);
    try {
      input.destroy(new Error("读 stdin 出错"));
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      process.off("uncaughtException", onUncaught);
    }
    expect(uncaught).toEqual([]);
    expect(ends).toEqual(["stdin_error"]);
    expect(log.lines.filter((l) => l.msg.includes("读 stdin 出错"))).toHaveLength(1);
  });

  it("stdout 没了（EPIPE）：和 EOF 一样调 onEnd，只调一次", () => {
    const { ch, out } = setup();
    const ends: string[] = [];
    ch.onEnd((c) => ends.push(c));
    out.close();
    out.close();
    expect(ends).toEqual(["stdout_closed"]);
  });

  it("finish(bye)：发完最后一条就不再发、不再分发，等送达", async () => {
    const { ch, out } = setup();
    const got: string[] = [];
    ch.on("pause", () => {
      got.push("pause");
    });
    await ch.finish({ t: "bye", reason: "tray" });
    ch.send({ t: "open.url", url: "http://127.0.0.1:1/" });
    ch.handleLine('{"t":"pause"}');
    expect(out.sent).toEqual([{ t: "bye", reason: "tray" }]);
    expect(out.flushed).toBe(1);
    expect(got).toEqual([]);
  });
});

/** 假的服务：关口、HTTP 可以改；submit 记下命令，按 outcome 回。 */
function fakeService(o: { gate?: Gate; port?: number | null; outcome?: CommandOutcome | Error; sessions?: number } = {}) {
  const submitted: { commandId: string; actor: string; body: unknown }[] = [];
  const st = { gate: o.gate ?? "open", port: o.port === undefined ? 4567 : o.port, outcome: o.outcome, sessions: o.sessions ?? 1 };
  const app: HandlerService = {
    gate: () => st.gate as Gate,
    get http() {
      return st.port === null ? null : { port: st.port };
    },
    clock: { now: () => "2026-11-21T00:00:00.000Z" },
    webSessions: { activeCount: () => st.sessions },
    store: { settings: () => DEFAULT_SETTINGS },
    async submit(cmd) {
      submitted.push(cmd);
      if (st.outcome instanceof Error) throw st.outcome;
      return st.outcome ?? { status: "accepted", commandId: cmd.commandId, sequence: 1, result: null, duplicate: false };
    },
  };
  return { app, st, submitted };
}

async function settle(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0));
}

describe("open、pause、resume（handlers.ts）", () => {
  function wired(svc: ReturnType<typeof fakeService> | null) {
    const s = setup();
    registerServiceHandlers(s.ch, { app: () => svc?.app ?? null, log: s.log, newId: () => "t1" });
    return s;
  }

  it("open：有网页会话时回普通地址（实际端口，不带配对码）；HTTP 还没起来不回", () => {
    const svc = fakeService({ port: 50999 });
    const { ch, out } = wired(svc);
    ch.handleLine('{"t":"open"}');
    expect(out.sent).toEqual([{ t: "open.url", url: "http://127.0.0.1:50999/" }]);
    svc.st.port = null;
    ch.handleLine('{"t":"open"}');
    expect(out.sent).toHaveLength(1);
  });

  it("pause、resume：以 actor user、via tray 提交 platform.pause、platform.resume；接受了回 ack ok:true", async () => {
    const svc = fakeService();
    const { ch, out } = wired(svc);
    ch.handleLine('{"t":"pause"}');
    await settle();
    ch.handleLine('{"t":"resume"}');
    await settle();
    expect(svc.submitted).toEqual([
      { commandId: "cmd:tray:t1", actor: "user", issuedAt: "2026-11-21T00:00:00.000Z", body: { type: "platform.pause", payload: { via: "tray" } } },
      { commandId: "cmd:tray:t1", actor: "user", issuedAt: "2026-11-21T00:00:00.000Z", body: { type: "platform.resume", payload: { via: "tray" } } },
    ]);
    expect(out.sent).toEqual([
      { t: "ack", of: "pause", ok: true, message: null },
      { t: "ack", of: "resume", ok: true, message: null },
    ]);
  });

  it("锁定时（HTTP 回 423 那种）：不提交，ack ok:false 带原因；等你确认搬家、维护中、两轮之间也一样", async () => {
    const svc = fakeService({ gate: "locked" });
    const { ch, out } = wired(svc);
    ch.handleLine('{"t":"pause"}');
    await settle();
    svc.st.gate = "confirm_move";
    ch.handleLine('{"t":"resume"}');
    await settle();
    svc.st.gate = "maintenance";
    ch.handleLine('{"t":"pause"}');
    await settle();
    expect(svc.submitted).toEqual([]);
    expect(out.sent).toEqual([
      { t: "ack", of: "pause", ok: false, message: "已锁定：先输入口令解锁" },
      { t: "ack", of: "resume", ok: false, message: "等你确认：这个数据目录是不是从别处搬过来的，先在网页上确认" },
      { t: "ack", of: "pause", ok: false, message: "OpenDots 正在启动或维护，请稍后再试" },
    ]);
    const none = wired(null);
    none.ch.handleLine('{"t":"pause"}');
    await settle();
    expect(none.out.sent).toEqual([{ t: "ack", of: "pause", ok: false, message: "OpenDots 正在启动或维护，请稍后再试" }]);
  });

  it("决策函数拒绝：照实回 ok:false 和拒绝的原因；提交本身出错也一样", async () => {
    const svc = fakeService({ outcome: { status: "rejected", commandId: "c", code: "invalid_state", message: "全局暂停 还没有实现", duplicate: false } });
    const { ch, out } = wired(svc);
    ch.handleLine('{"t":"pause"}');
    await settle();
    svc.st.outcome = new Error("OpenDots 已经静默，不再提交命令（platform.resume）");
    ch.handleLine('{"t":"resume"}');
    await settle();
    expect(out.sent).toEqual([
      { t: "ack", of: "pause", ok: false, message: "全局暂停 还没有实现" },
      { t: "ack", of: "resume", ok: false, message: "OpenDots 已经静默，不再提交命令（platform.resume）" },
    ]);
  });
});
