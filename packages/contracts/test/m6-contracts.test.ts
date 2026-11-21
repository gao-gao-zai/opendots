// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 6 S 块的契约（m6-spec 4.5、4.7、4.8、5.3、6.2、10.1）：控制通道协议、全局暂停的命令和事件、新加的枚举取值、路由的权限。
import { describe, expect, it } from "vitest";
import {
  AgentStatus,
  AutostartAction,
  AutostartStatus,
  CLIENT_COMMAND_SCOPE,
  COMMAND_ROUTES,
  CONTROL_MAX_LINE_BYTES,
  CONTROL_PROTOCOL_VERSION,
  CommandBody,
  ControlFatalCode,
  ControlPhase,
  DotPauseReason,
  EventBody,
  ServiceMessage,
  TrayMessage,
  decodeServiceLine,
  decodeTrayLine,
  encodeControlLine,
  eventStream,
  utf8ByteLength,
} from "../src/index.ts";
import { Agent, InfoTask } from "../src/entities.ts";

const trayHello = { t: "hello", v: 1, trayVersion: "0.1.0", exePath: "C:\\Users\\张三\\AppData\\Local\\Programs\\OpenDots\\OpenDots.exe", launchedBy: "user" };

describe("控制通道：取值（m6-spec 4.5、4.8、6.2）", () => {
  it("协议版本是 1，每行上限 64 KB", () => {
    expect(CONTROL_PROTOCOL_VERSION).toBe(1);
    expect(CONTROL_MAX_LINE_BYTES).toBe(65536);
  });

  it("phase 的六个取值（第 4.8 节）", () => {
    expect(ControlPhase.options).toEqual(["starting", "confirm_move", "locked", "open", "moving", "stopping"]);
  });

  it("fatal 的 code 是第 4.5 节表里的十种", () => {
    expect(ControlFatalCode.options).toEqual([
      "data_dir",
      "key_placement",
      "instance_locked",
      "self_check",
      "master_key",
      "vault_state",
      "vault_key_mismatch",
      "port_in_use",
      "install_incomplete",
      "bad_env",
    ]);
  });

  it("自启的六种状态、四种动作（第 6.2 节）", () => {
    expect(AutostartStatus.options).toEqual(["on", "off", "disabled_by_you", "other_copy", "moved", "unsupported"]);
    expect(AutostartAction.options).toEqual(["enable", "disable", "reenable", "repoint"]);
  });

  it("两个方向都有第 5.3 节表里的类型", () => {
    const tray = TrayMessage.options.map((o) => o.shape.t.value);
    for (const t of ["hello", "open", "pairing", "pair.answer", "pause", "resume", "shutdown", "autostart.facts", "autostart.done", "autostart.set"]) expect(tray).toContain(t);
    const svc = ServiceMessage.options.map((o) => o.shape.t.value);
    for (const t of ["hello", "state", "open.url", "pairing", "pair.confirm", "notify", "autostart.query", "autostart.apply", "autostart.status", "ack", "fatal", "bye"]) expect(svc).toContain(t);
  });
});

describe("控制通道：解一行（m6-spec 5.3）", () => {
  it("认识的消息原样解出来（中文路径照常）", () => {
    expect(decodeTrayLine(JSON.stringify(trayHello))).toEqual({ kind: "message", message: trayHello });
    expect(decodeTrayLine('{"t":"pair.answer","requestId":"pr_1","ok":true}')).toEqual({ kind: "message", message: { t: "pair.answer", requestId: "pr_1", ok: true } });
    expect(decodeTrayLine('{"t":"shutdown","reason":"session_end"}')).toMatchObject({ kind: "message" });
  });

  it("行首的 U+FEFF、行尾的 \\r 容忍并去掉", () => {
    expect(decodeTrayLine(`\uFEFF${JSON.stringify(trayHello)}\r`)).toEqual({ kind: "message", message: trayHello });
  });

  it("不认识的类型归为 unknown（照规矩忽略），不算坏行", () => {
    expect(decodeTrayLine('{"t":"future.thing","x":1}')).toEqual({ kind: "unknown", t: "future.thing" });
    // 服务发给托盘的类型，托盘发过来就是不认识的
    expect(decodeTrayLine('{"t":"state"}')).toEqual({ kind: "unknown", t: "state" });
  });

  it("坏行：不是 JSON、没有 t、字段不对", () => {
    expect(decodeTrayLine("not json")).toMatchObject({ kind: "invalid", reason: "not_json" });
    expect(decodeTrayLine("[1,2]")).toMatchObject({ kind: "invalid", reason: "no_type" });
    expect(decodeTrayLine('{"t":1}')).toMatchObject({ kind: "invalid", reason: "no_type" });
    expect(decodeTrayLine('{"t":"shutdown","reason":"bored"}')).toMatchObject({ kind: "invalid", reason: "bad_fields" });
    expect(decodeTrayLine('{"t":"hello","v":1}')).toMatchObject({ kind: "invalid", reason: "bad_fields" });
  });

  it("超过 64 KB 的行按 UTF-8 字节数算：中文一个字 3 字节", () => {
    const chinese = "中".repeat(22_000); // 66000 字节，但只有 22000 个 UTF-16 单元
    expect(decodeTrayLine(JSON.stringify({ t: "autostart.done", id: "a", ok: false, error: chinese }))).toMatchObject({ kind: "invalid", reason: "too_long" });
    const ascii = "a".repeat(CONTROL_MAX_LINE_BYTES - 100);
    expect(decodeTrayLine(JSON.stringify({ t: "autostart.done", id: "a", ok: false, error: ascii }))).toMatchObject({ kind: "message" });
  });

  it("utf8ByteLength", () => {
    expect(utf8ByteLength("a")).toBe(1);
    expect(utf8ByteLength("é")).toBe(2);
    expect(utf8ByteLength("中")).toBe(3);
    expect(utf8ByteLength("😀")).toBe(4);
    expect(utf8ByteLength("\ud800")).toBe(3);
    expect(utf8ByteLength("a中😀")).toBe(8);
  });

  it("服务的消息：state、fatal、配对核对的 6 位数字", () => {
    const state = { t: "state", phase: "open", paused: { since: "2026-11-20T00:00:00.000Z", by: "tray" }, url: "http://127.0.0.1:7787/", pending: 2, runningAgents: 1, dataDir: "/d", version: "0.1.0" };
    expect(decodeServiceLine(JSON.stringify(state))).toEqual({ kind: "message", message: state });
    expect(decodeServiceLine(JSON.stringify({ ...state, phase: "maintenance" }))).toMatchObject({ kind: "invalid", reason: "bad_fields" });
    for (const code of ControlFatalCode.options) expect(decodeServiceLine(JSON.stringify({ t: "fatal", code, message: "x" })), code).toMatchObject({ kind: "message" });
    expect(decodeServiceLine('{"t":"pair.confirm","requestId":"pr_1","code":"482913"}')).toMatchObject({ kind: "message" });
    expect(decodeServiceLine('{"t":"pair.confirm","requestId":"pr_1","code":"48291"}')).toMatchObject({ kind: "invalid", reason: "bad_fields" });
  });

  it("D2 按集成者的决定补的三处：hello 的 firstRun、autostart.set、autostart.status", () => {
    // hello 的 firstRun 是可选的：不带照旧，带了要是 {autostart: boolean}
    const withFirstRun = { ...trayHello, firstRun: { autostart: true } };
    expect(decodeTrayLine(JSON.stringify(withFirstRun))).toEqual({ kind: "message", message: withFirstRun });
    expect(decodeTrayLine(JSON.stringify({ ...trayHello, firstRun: { autostart: false } }))).toMatchObject({ kind: "message", message: { firstRun: { autostart: false } } });
    expect(decodeTrayLine(JSON.stringify(trayHello))).toEqual({ kind: "message", message: trayHello });
    for (const bad of [{ autostart: "yes" }, {}, null, true]) {
      expect(decodeTrayLine(JSON.stringify({ ...trayHello, firstRun: bad })), JSON.stringify(bad)).toMatchObject({ kind: "invalid", reason: "bad_fields" });
    }
    // autostart.set：on 是想要的结果
    for (const on of [true, false]) expect(decodeTrayLine(JSON.stringify({ t: "autostart.set", on }))).toEqual({ kind: "message", message: { t: "autostart.set", on } });
    expect(decodeTrayLine('{"t":"autostart.set"}')).toMatchObject({ kind: "invalid", reason: "bad_fields" });
    expect(decodeTrayLine('{"t":"autostart.set","on":"toggle"}')).toMatchObject({ kind: "invalid", reason: "bad_fields" });
    // autostart.status：六种状态都认，别的是坏行；两个方向不混
    for (const status of AutostartStatus.options) {
      expect(decodeServiceLine(JSON.stringify({ t: "autostart.status", status })), status).toEqual({ kind: "message", message: { t: "autostart.status", status } });
    }
    expect(decodeServiceLine('{"t":"autostart.status","status":"maybe"}')).toMatchObject({ kind: "invalid", reason: "bad_fields" });
    expect(decodeServiceLine('{"t":"autostart.status"}')).toMatchObject({ kind: "invalid", reason: "bad_fields" });
    expect(decodeTrayLine('{"t":"autostart.status","status":"on"}')).toEqual({ kind: "unknown", t: "autostart.status" });
    expect(decodeServiceLine('{"t":"autostart.set","on":true}')).toEqual({ kind: "unknown", t: "autostart.set" });
  });

  it("编出来是一行：字符串里的换行转义掉，解回来一样", () => {
    const msg = { t: "notify", id: "n1", title: "提问 · 小助手", body: "第一行\n第二行" } as const;
    const line = encodeControlLine(msg);
    expect(line).not.toContain("\n");
    expect(decodeServiceLine(line)).toEqual({ kind: "message", message: msg });
  });
});

describe("全局暂停的命令和事件（m6-spec 4.7）", () => {
  it("platform.pause、platform.resume 的载荷是空的，via 默认 web，托盘提交的是 tray", () => {
    for (const type of ["platform.pause", "platform.resume"] as const) {
      expect(CommandBody.parse({ type, payload: {} })).toEqual({ type, payload: { via: "web" } });
      expect(CommandBody.parse({ type, payload: { via: "tray" } })).toEqual({ type, payload: { via: "tray" } });
      expect(CommandBody.safeParse({ type, payload: { via: "client" } }).success).toBe(false);
    }
  });

  it("platform.paused 带 {since, by}，platform.resumed 带 {at, by}，都在 system/platform 流上", () => {
    const paused = EventBody.parse({ type: "platform.paused", payload: { since: "2026-11-20T00:00:00.000Z", by: "web" } });
    const resumed = EventBody.parse({ type: "platform.resumed", payload: { at: "2026-11-20T01:00:00.000Z", by: "tray" } });
    expect(eventStream(paused)).toEqual({ kind: "system", id: "platform" });
    expect(eventStream(resumed)).toEqual({ kind: "system", id: "platform" });
    expect(EventBody.safeParse({ type: "platform.paused", payload: { since: "x" } }).success).toBe(false);
  });

  it("只给网页会话：路由的 tokenScope 是 web，via 固定成 web；外部程序的档位表里没有", () => {
    for (const [path, command] of [
      ["/platform/pause", "platform.pause"],
      ["/platform/resume", "platform.resume"],
    ] as const) {
      const r = COMMAND_ROUTES.find((x) => x.command === command);
      expect(r).toEqual({ method: "POST", path, command, params: {}, fixed: { via: "web" }, tokenScope: "web" });
      expect(CLIENT_COMMAND_SCOPE[command]).toBeUndefined();
    }
  });

  it("新的取值：Dot 的暂停原因 platform、Agent 的排队原因 platform_paused、信息搜集的停下原因 platform", () => {
    expect(DotPauseReason.options).toContain("platform");
    expect(Agent.shape.queuedReason.unwrap().options).toContain("platform_paused");
    expect(InfoTask.shape.stopRequestedBy.unwrap().options).toContain("platform");
    // 原有的取值不动
    expect(AgentStatus.options).toContain("queued");
  });
});
