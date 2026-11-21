// SPDX-License-Identifier: GPL-3.0-or-later
// 托盘和服务之间的控制通道（m6-spec 4.5、5.3）：托盘起服务时带 --control-stdio，两边在匿名管道（服务的 stdin、stdout）上传 JSON 行。
// 每行一条消息，不带 BOM 的 UTF-8，每行不超过 64 KB，每条带 t（类型），字段和 t 平铺在同一层。
// 第一条是双方的 hello，带协议版本 v；版本不一致时托盘提示"托盘和服务的版本不一致，请重新安装"，不继续。不认识的类型忽略。
// 服务这边由 C 块实现（server/src/control/），托盘由 D 块实现（native/windows/tray/）。
// server/src/control/early.ts 比 zod 先跑（第 4.5 节），它只能 `import type` 这里的类型，不能在运行时引用这个文件。
import { z } from "zod";
import { PlatformPause } from "./entities.ts";

/** 协议版本（hello 的 v）。改了消息的含义、删了字段就加一；只加新的类型、新的可选字段不用加（不认识的类型照规矩忽略）。 */
export const CONTROL_PROTOCOL_VERSION = 1;
/** 每行的上限（UTF-8 字节数，不含换行）。 */
export const CONTROL_MAX_LINE_BYTES = 64 * 1024;

const S = z.string();
const Count = z.number().int().nonnegative();

// ---------- 取值 ----------

/** 托盘是怎么被启动的：登录时自启（--autostart）、你双击或从开始菜单点的、安装程序装完拉起来的。 */
export const TrayLaunchedBy = z.enum(["autostart", "user", "install"]);
export type TrayLaunchedBy = z.infer<typeof TrayLaunchedBy>;

/** 托盘为什么要求关闭：你点了退出、升级前、注销或关机（WM_QUERYENDSESSION，第 5.2 节）。 */
export const TrayShutdownReason = z.enum(["user", "upgrade", "session_end"]);
export type TrayShutdownReason = z.infer<typeof TrayShutdownReason>;

/**
 * 服务的阶段（m6-spec 4.8）：由 GateController.phase()、挡着的原因、搬家标记和关闭标记推出来，不直接用关口
 * （关口在启动阶段、quiesce() 以后、stop() 以后都是 maintenance）。对照表见第 4.8 节；正常启动、关闭的过程中不出现 moving。
 */
export const ControlPhase = z.enum(["starting", "confirm_move", "locked", "open", "moving", "stopping"]);
export type ControlPhase = z.infer<typeof ControlPhase>;

/**
 * 已知的启动失败（m6-spec 4.5 的表）：服务先发 fatal {code, message} 再退出。托盘收到 fatal 不重启（第 5.2 节）。
 * - data_dir：指针指的目录不在、有 MOVED-TO.json 或 RELOCATING.json、搬家没做完（DataDirStartupError）
 * - key_placement：搬家时新位置已经有一把不一样的主密钥（KeyPlacementConflict）
 * - instance_locked：已经有一个 OpenDots 在用这个数据目录
 * - self_check：自检没过（git 没装、低于 2.38 等）
 * - master_key：主密钥冲突或不见了
 * - vault_state、vault_key_mismatch：密钥库的状态不对、主密钥编号对不上
 * - port_in_use：端口被占（EADDRINUSE）
 * - install_incomplete：打包版缺文件（第 4.1 节）
 * - bad_env：OPENDOTS_PORT 不是有效的端口（退出码 2）
 */
export const ControlFatalCode = z.enum([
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
export type ControlFatalCode = z.infer<typeof ControlFatalCode>;

/**
 * 正常退出前 bye 的原因：托盘发了 shutdown、stdin 读到结束（托盘没了）、收到信号（SIGINT、SIGTERM、SIGHUP）、
 * 服务自己要退出（你在网页上选了退出、确认搬家时选"不是"、搬家出了收拾不了的意外）。
 */
export const ControlByeReason = z.enum(["tray", "eof", "signal", "exit"]);
export type ControlByeReason = z.infer<typeof ControlByeReason>;

/**
 * 登录时自启的状态（m6-spec 6.2），由服务的纯函数 autostartStatus(facts) 按托盘报的事实判断（E 块，server/src/runtime/autostart.ts）。
 * - on：Run 的值等于 selfCommand（路径不分大小写比），没被关
 * - off：Run 里没有
 * - disabled_by_you：是自己，但 StartupApproved 不是启用（你在任务管理器里关掉了）
 * - other_copy：指向别的 exe，那个 exe 还在
 * - moved：指向别的 exe，那个 exe 已经不在（托盘按 6.5 自动改写）
 * - unsupported：开发版、Linux，或没有托盘连着
 */
export const AutostartStatus = z.enum(["on", "off", "disabled_by_you", "other_copy", "moved", "unsupported"]);
export type AutostartStatus = z.infer<typeof AutostartStatus>;

/**
 * 托盘对注册表只做这四种动作（m6-spec 6.1、6.2）：enable 写 Run、删 StartupApproved 的同名值；disable 两个一起删；
 * reenable 只在 disabled_by_you 时，StartupApproved 写回 02 加 11 个 0 字节；repoint 把 Run 改成 selfCommand，不碰 StartupApproved。
 */
export const AutostartAction = z.enum(["enable", "disable", "reenable", "repoint"]);
export type AutostartAction = z.infer<typeof AutostartAction>;

// ---------- 托盘 → 服务 ----------

function tray<T extends string, P extends z.ZodRawShape>(t: T, shape: P) {
  return z.object({ t: z.literal(t), ...shape });
}

export const TrayMessage = z.discriminatedUnion("t", [
  /**
   * 第一条。v 不等于 CONTROL_PROTOCOL_VERSION 时服务照样回自己的 hello（托盘据此提示版本不一致），不往下处理。
   * firstRun：托盘读到安装程序写的 {app}\first-run.json（第 6.4、7.3 节）时带上，内容照抄文件里的 autostart。
   * 托盘读完就删掉文件，之后每一代服务的 hello 都带着，直到收到这一代服务的第一条 autostart.status（说明服务处理过了）。
   * （firstRun 是 D2 块按集成者的决定补的，第 5.3 节的表里没写；只加了可选字段，协议版本不变。）
   */
  tray("hello", {
    v: z.number().int(),
    trayVersion: S,
    exePath: S,
    launchedBy: TrayLaunchedBy,
    firstRun: z.object({ autostart: z.boolean() }).optional(),
  }),
  /**
   * 你点了"打开 OpenDots"（或者手动启动后托盘自动"打开"一次）：服务回 open.url。
   * notifyId 是点的那条气泡（notify 的 id），服务据此在地址里带上对应页面的路径（第 5.8 节）；直接点菜单时不带。
   * （notifyId 是 S 块按第 5.8 节补的，第 5.3 节的表里没写。）
   */
  tray("open", { notifyId: S.optional() }),
  /** 你点了"配对新的浏览器"：服务开 2 分钟的配对窗口，回 pairing。 */
  tray("pairing", {}),
  /** 你在核对窗口里点了"是我"（ok: true）或"不是"（第 5.6 节）。 */
  tray("pair.answer", { requestId: S, ok: z.boolean() }),
  /** 全局暂停、继续（第 4.7 节）：服务提交 platform.pause、platform.resume（actor user、via tray），回 ack。 */
  tray("pause", {}),
  tray("resume", {}),
  tray("shutdown", { reason: TrayShutdownReason }),
  /**
   * 回 autostart.query：原样报注册表里的东西（第 6.2 节）。runValue 是 Run 里 OpenDots 的原文，没有为 null；
   * approved 是 StartupApproved\Run 里同名值的十六进制，没有为 null；selfCommand 是按托盘自己的位置拼出的命令；
   * targetExists 是 Run 里那个 exe 在不在（Run 里没有时为 false）。id 照抄 autostart.query 的。
   */
  tray("autostart.facts", { id: S, runValue: S.nullable(), approved: S.nullable(), selfCommand: S, targetExists: z.boolean() }),
  /** 回 autostart.apply：做成了没有，没做成时 error 是原因。id 照抄 autostart.apply 的。 */
  tray("autostart.done", { id: S, ok: z.boolean(), error: S.nullable() }),
  /**
   * 你在托盘菜单里勾上或取消了"登录时启动"（第 5.5、6.3 节）。on 是你想要的结果，不是"切换"：服务按当前状态选动作
   * （off 时 enable、disabled_by_you 时 reenable、other_copy 时 repoint，on 为 false 时 disable），所以重复发也安全。
   * （autostart.set 是 D2 块按集成者的决定补的，第 5.3 节的表里没写；服务这边的处理归 E 块。）
   */
  tray("autostart.set", { on: z.boolean() }),
]);
export type TrayMessage = z.infer<typeof TrayMessage>;
export type TrayMessageType = TrayMessage["t"];
export type TrayMessageOf<T extends TrayMessageType> = Extract<TrayMessage, { t: T }>;

// ---------- 服务 → 托盘 ----------

function svc<T extends string, P extends z.ZodRawShape>(t: T, shape: P) {
  return z.object({ t: z.literal(t), ...shape });
}

/** state 的内容（m6-spec 4.8）。字段变了的时候发，合并 500 毫秒内的变化；同进程重启时重发。 */
export const ControlState = z.object({
  phase: ControlPhase,
  /** 全局暂停的标记（第 4.7 节），没暂停为 null。 */
  paused: PlatformPause.nullable(),
  /** http://127.0.0.1:<端口>/（端口 0 时是实际端口）；HTTP 还没起来时为 null。 */
  url: S.nullable(),
  /** 待你处理的请求数，口径同网页侧栏。 */
  pending: Count,
  /** 正在跑的 Agent 数（第 5.7 节退出前的提醒用）。 */
  runningAgents: Count,
  /** 同 GET /system；还没定下来时为 null。 */
  dataDir: S.nullable(),
  version: S,
});
export type ControlState = z.infer<typeof ControlState>;

export const ServiceMessage = z.discriminatedUnion("t", [
  /** 服务一启动就发（S/control/early.ts，在定数据目录之前）。node 是 process.version。 */
  svc("hello", { v: z.number().int(), version: S, pid: z.number().int(), node: S }),
  svc("state", ControlState.shape),
  /** 回 open：没有任何有效网页会话时是不带码的配对页地址（同时开了配对窗口），有就是普通地址（可能带页面路径）。 */
  svc("open.url", { url: S }),
  /** 回 pairing：不带码的 /pair 地址。控制模式下地址里一律不带配对码（不变量 1）。 */
  svc("pairing", { url: S }),
  /** 请你核对浏览器上显示的 6 位数字（第 5.6 节）。只经控制通道到托盘，不进日志、stderr。 */
  svc("pair.confirm", { requestId: S, code: S.regex(/^\d{6}$/) }),
  /**
   * 这次核对作废了，托盘关掉对应的核对窗口：duplicate 是同一个窗口里来了第二个申请，两个都作废
   * （托盘提示"同时有两个配对申请，都已作废……"）；expired 是 2 分钟没回答。
   * （pair.cancel 是 S 块按第 5.6 节第 4 点补的，第 5.3 节的表里没写；托盘不认识也只是忽略。）
   */
  svc("pair.cancel", { requestId: S, reason: z.enum(["duplicate", "expired"]) }),
  /** 托盘气泡（第 5.8 节）：标题"种类 · Dot 名"，正文一行 ≤120 字；开了"只显示种类"就是 null。点气泡时托盘发 open {notifyId: id}。 */
  svc("notify", { id: S, title: S, body: S.nullable() }),
  /** 问托盘注册表里的事实（第 6.2 节），托盘回 autostart.facts。id 由服务定，用来对上回答（S 块加的，第 5.3 节的表里没写）。 */
  svc("autostart.query", { id: S }),
  /** 请托盘做一种注册表动作（第 6.2 节），托盘回 autostart.done。id 同上。 */
  svc("autostart.apply", { id: S, action: AutostartAction }),
  /**
   * 服务每次算出自启的状态（autostartStatus(facts)，第 6.2 节）后推给托盘，托盘只用它显示菜单上"登录时启动"的勾。
   * 托盘收到这一代服务的第一条后，hello 不再带 firstRun。
   * （autostart.status 是 D2 块按集成者的决定补的，第 5.3 节的表里没写。）
   */
  svc("autostart.status", { status: AutostartStatus }),
  /** 回 pause、resume：命令接受了没有，拒绝时（锁定时回 423 那种）message 是原因。 */
  svc("ack", { of: z.enum(["pause", "resume"]), ok: z.boolean(), message: S.nullable() }),
  /** 已知的启动失败，发完就退出（退出码 1，bad_env 是 2）。message 是给你看的原因，不带配对码、密钥。 */
  svc("fatal", { code: ControlFatalCode, message: S }),
  /** 正常退出前最后一条。 */
  svc("bye", { reason: ControlByeReason }),
]);
export type ServiceMessage = z.infer<typeof ServiceMessage>;
export type ServiceMessageType = ServiceMessage["t"];
export type ServiceMessageOf<T extends ServiceMessageType> = Extract<ServiceMessage, { t: T }>;

// ---------- 编解码 ----------

/** 解一行的结果：认识的消息；不认识的类型（照规矩忽略）；坏行（太长、不是 JSON、没有 t、字段不对）。 */
export type ControlDecoded<M> =
  | { kind: "message"; message: M }
  | { kind: "unknown"; t: string }
  | { kind: "invalid"; reason: "too_long" | "not_json" | "no_type" | "bad_fields"; detail: string };

const TRAY_TYPES: ReadonlySet<string> = new Set(TrayMessage.options.map((o) => o.shape.t.value));
const SERVICE_TYPES: ReadonlySet<string> = new Set(ServiceMessage.options.map((o) => o.shape.t.value));

/** UTF-8 的字节数（contracts 不依赖 Node 和浏览器的全局对象，自己数）。落单的代理项按 U+FFFD 的 3 字节算。 */
export function utf8ByteLength(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

function decodeLine<M>(line: string, schema: z.ZodType<M>, known: ReadonlySet<string>): ControlDecoded<M> {
  // 行首的 U+FEFF 容忍并去掉（托盘用了带 BOM 的编码对象时，第一行前面会多出它，第 5.3 节），行尾的 \r 也去掉。
  let text = line.startsWith("\uFEFF") ? line.slice(1) : line;
  if (text.endsWith("\r")) text = text.slice(0, -1);
  if (text.length > CONTROL_MAX_LINE_BYTES || utf8ByteLength(text) > CONTROL_MAX_LINE_BYTES) {
    return { kind: "invalid", reason: "too_long", detail: `一行超过了 ${CONTROL_MAX_LINE_BYTES} 字节` };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { kind: "invalid", reason: "not_json", detail: e instanceof Error ? e.message : String(e) };
  }
  const t = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as { t?: unknown }).t : undefined;
  if (typeof t !== "string") return { kind: "invalid", reason: "no_type", detail: "没有字符串的 t" };
  if (!known.has(t)) return { kind: "unknown", t };
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return { kind: "invalid", reason: "bad_fields", detail: parsed.error.message };
  return { kind: "message", message: parsed.data };
}

/** 服务读托盘发来的一行（不含换行）。 */
export function decodeTrayLine(line: string): ControlDecoded<TrayMessage> {
  return decodeLine(line, TrayMessage, TRAY_TYPES);
}

/** 托盘（或测试用的假托盘）读服务发来的一行（不含换行）。 */
export function decodeServiceLine(line: string): ControlDecoded<ServiceMessage> {
  return decodeLine(line, ServiceMessage, SERVICE_TYPES);
}

/** 编成一行（不带换行，调用方加 "\n"）。JSON.stringify 不会产生换行，字符串里的换行都转义成 \n。 */
export function encodeControlLine(msg: TrayMessage | ServiceMessage): string {
  return JSON.stringify(msg);
}
