// SPDX-License-Identifier: GPL-3.0-or-later
// 控制通道（m6-spec 4.5、5.3）：托盘 → 服务这一半（读 stdin 的 JSON 行、分发），加上 early.ts 建好的写出。
// main.ts 在带 --control-stdio 时用 early.ts 的 earlyControl 建它，不带时没有它（终端里一切照旧，不变量 12）。
//
// - 一行一条，decodeTrayLine 解；坏行（太长、不是 JSON、没有 t、字段不对）、不认识的类型记日志后忽略，不崩。
// - 托盘的 hello：记下来（trayHello()，E 块看 launchedBy）；v 不等于 CONTROL_PROTOCOL_VERSION 时记错误日志，之后只认 shutdown
//   （第 5.3 节"版本不一致时托盘提示…，不继续"：托盘自己提示，服务这边不再照不一样的协议处理别的消息；stdin 读到结束照常关闭）。
//   托盘没发 hello 就发别的，照常处理（hello 不是前提，只用来核对版本）。
// - stdin 读到结束、stdin 出错、stdout 没了（EPIPE）：调 onEnd 的回调一次（main.ts 照"托盘没了"正常关闭，bye 的 reason 是 eof）。
// - 分发可以扩展：on(t, handler) 挂上（同一种类型后挂的替换先挂的）。这里挂 shutdown（main.ts）；control/handlers.ts 挂
//   open、pause、resume；C3 块挂 open（替换）、pairing、pair.answer；E 块挂 autostart.facts、autostart.done。没人挂的类型记日志后忽略。
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { CONTROL_PROTOCOL_VERSION, decodeTrayLine, type ServiceMessage, type TrayMessageOf, type TrayMessageType } from "@opendots/contracts";
import type { EarlyControl } from "./early.ts";

/** 通道自己的日志（main.ts 给：写日志文件，同时打到 stderr）。 */
export interface ControlLog {
  info(msg: string, extra?: Record<string, unknown>): void;
  warn(msg: string, extra?: Record<string, unknown>): void;
  error(msg: string, extra?: Record<string, unknown>): void;
}

/** 可以挂处理函数的类型（hello 由通道自己处理）。 */
export type HandledTrayType = Exclude<TrayMessageType, "hello">;
export type TrayHandler<T extends HandledTrayType> = (msg: TrayMessageOf<T>) => void | Promise<void>;
export type TrayHello = TrayMessageOf<"hello">;

/** 为什么不再读了：stdin 读到结束、stdin 出错、stdout 没了（写的时候 EPIPE）。都照"托盘没了"处理。 */
export type ControlEndCause = "stdin_eof" | "stdin_error" | "stdout_closed";

/** 坏行的 detail 写进日志时最多留多长。 */
const DETAIL_MAX = 300;

function clip(s: string): string {
  return s.length > DETAIL_MAX ? `${s.slice(0, DETAIL_MAX)}…` : s;
}

export class ControlChannel {
  private readonly out: EarlyControl;
  private readonly log: () => ControlLog;
  private readonly handlers = new Map<HandledTrayType, TrayHandler<HandledTrayType>>();
  private readonly endFns: ((cause: ControlEndCause) => void)[] = [];
  private ended: ControlEndCause | null = null;
  private hello: TrayHello | null = null;
  private versionMismatch = false;
  private started = false;
  private closed = false;

  constructor(out: EarlyControl, opts: { log: () => ControlLog }) {
    this.out = out;
    this.log = opts.log;
    out.onOutputClosed(() => this.end("stdout_closed"));
  }

  /** 挂一种类型的处理函数（同一种类型后挂的替换先挂的）。 */
  on<T extends HandledTrayType>(t: T, handler: TrayHandler<T>): void {
    this.handlers.set(t, handler as unknown as TrayHandler<HandledTrayType>);
  }

  /** 托盘没了（stdin 读到结束、出错，stdout 没了）时调用一次；已经没了就马上调用。 */
  onEnd(fn: (cause: ControlEndCause) => void): void {
    if (this.ended) fn(this.ended);
    else this.endFns.push(fn);
  }

  /** 托盘的 hello（没收到为 null）：trayVersion、exePath、launchedBy。 */
  trayHello(): TrayHello | null {
    return this.hello;
  }

  /** 托盘的协议版本和服务的不一样（之后只认 shutdown）。 */
  get mismatched(): boolean {
    return this.versionMismatch;
  }

  /** 发一条给托盘。close() 以后（bye、fatal 发完）不再发。 */
  send(msg: ServiceMessage): void {
    if (this.closed) return;
    this.out.send(msg);
  }

  /** 发最后一条（bye 或 fatal），之后不再发、不再分发；等它送达。 */
  async finish(msg: ServiceMessage & { t: "bye" | "fatal" }): Promise<void> {
    if (!this.closed) {
      this.out.send(msg);
      this.closed = true;
    }
    await this.out.flush();
  }

  /** 开始读 stdin（处理函数都挂好以后再调，免得来的消息没人接）。只能调一次。 */
  start(input: Readable): void {
    if (this.started) throw new Error("控制通道已经在读了");
    this.started = true;
    const rl = createInterface({ input, crlfDelay: Infinity });
    rl.on("line", (line) => this.handleLine(line));
    rl.on("close", () => this.end("stdin_eof"));
    // input 的 error 由 readline 自己先挂的监听转发成 rl 的 error：rl 上没人接就直接抛（进程走崩溃处理、不发 bye）。
    // 所以接在 rl 上，不接在 input 上（input 上后挂的那条永远轮不到）。
    rl.on("error", (e: Error) => {
      this.log().warn("控制通道：读 stdin 出错，照托盘没了处理", { error: e.message });
      this.end("stdin_error");
    });
  }

  /** 处理一行（不含换行）。测试直接调。 */
  handleLine(line: string): void {
    if (this.closed) return;
    // 空行不算坏行（托盘多写了一个换行之类），直接跳过
    if (line.replace(/^\uFEFF/, "").trim() === "") return;
    const d = decodeTrayLine(line);
    if (d.kind === "invalid") {
      this.log().warn("控制通道：收到坏的一行，忽略", { reason: d.reason, detail: clip(d.detail) });
      return;
    }
    if (d.kind === "unknown") {
      this.log().warn("控制通道：不认识的消息类型，忽略", { t: clip(d.t) });
      return;
    }
    const m = d.message;
    if (m.t === "hello") {
      this.hello = m;
      if (m.v !== CONTROL_PROTOCOL_VERSION) {
        this.versionMismatch = true;
        this.log().error("控制通道：托盘和服务的协议版本不一致，之后只认关闭请求", { tray: m.v, service: CONTROL_PROTOCOL_VERSION, trayVersion: m.trayVersion });
      } else {
        this.log().info("托盘连上了", { trayVersion: m.trayVersion, launchedBy: m.launchedBy });
      }
      return;
    }
    if (this.versionMismatch && m.t !== "shutdown") {
      this.log().warn("控制通道：协议版本不一致，忽略这条", { t: m.t });
      return;
    }
    const h = this.handlers.get(m.t);
    if (!h) {
      this.log().warn("控制通道：这种消息还没有人处理，忽略", { t: m.t });
      return;
    }
    try {
      const r = h(m as TrayMessageOf<HandledTrayType>);
      if (r && typeof (r as Promise<void>).then === "function") {
        (r as Promise<void>).catch((e: unknown) => this.log().error("控制通道：处理消息出错", { t: m.t, error: e instanceof Error ? e.message : String(e) }));
      }
    } catch (e) {
      this.log().error("控制通道：处理消息出错", { t: m.t, error: e instanceof Error ? e.message : String(e) });
    }
  }

  private end(cause: ControlEndCause): void {
    if (this.ended) return;
    this.ended = cause;
    for (const fn of this.endFns.splice(0)) {
      try {
        fn(cause);
      } catch (e) {
        this.log().error("控制通道：收尾出错", { error: e instanceof Error ? e.message : String(e) });
      }
    }
  }
}
