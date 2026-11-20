// SPDX-License-Identifier: GPL-3.0-or-later
// 控制通道（m6-spec 4.5、5.3）：托盘 → 服务这一半（读 stdin 的 JSON 行、分发），加上 early.ts 建好的写出。
// main.ts 在带 --control-stdio 时用 early.ts 的 earlyControl 建它，不带时没有它（终端里一切照旧，不变量 12）。
//
// - 一行一条，按字节 "\n" 自己切（第 5.3 节按 "\n" 分行），decodeTrayLine 解（行尾的 \r 去掉、行首的 BOM 容忍）。
//   不用 readline：Node 的 readline 除了 \n、\r 还把 U+2028、U+2029 当行尾，这两个字符在 JSON 字符串里可以不转义
//   （JSON.stringify 也不转义），Windows 的文件夹名里也能有，托盘的 hello（exePath）会被切成几段坏行丢掉。
//   UTF-8 的多字节字符里不会出现 0x0A，按字节切不会切坏字符。
// - 一行最多 64 KB（CONTROL_MAX_LINE_BYTES）：没等到换行就攒过了上限，丢掉、记一条 too_long，丢到下一个 "\n" 为止，不无限攒。
// - 坏行（太长、不是 JSON、没有 t、字段不对）、不认识的类型记日志后忽略，不崩。
// - 托盘的 hello：记下来（trayHello()，E 块看 launchedBy）；v 不等于 CONTROL_PROTOCOL_VERSION 时记错误日志，之后只认 shutdown
//   （第 5.3 节"版本不一致时托盘提示…，不继续"：托盘自己提示，服务这边不再照不一样的协议处理别的消息；stdin 读到结束照常关闭）。
//   托盘没发 hello 就发别的，照常处理（hello 不是前提，只用来核对版本）。
// - stdin 读到结束、stdin 出错、stdout 没了（EPIPE）：调 onEnd 的回调一次（main.ts 照"托盘没了"正常关闭，bye 的 reason 是 eof）。
// - 分发可以扩展：on(t, handler) 挂上（同一种类型后挂的替换先挂的）。这里挂 shutdown（main.ts）；control/handlers.ts 挂
//   open、pause、resume；C3 块挂 open（替换）、pairing、pair.answer、autostart.facts、autostart.done；E 块挂 autostart.set，
//   再用 onHello 接托盘的 hello（firstRun、launchedBy）。没人挂的类型记日志后忽略。
// - 例外是 shutdown（E 块）：main.ts 在定数据目录之前就开始读（6.4 的 firstRun 要早处理），关闭的流程装好以后才挂 shutdown。
//   这中间（补完、回滚没做完的搬家可能要一会儿）来的 shutdown 不能丢：丢了服务照常起来，托盘等 30 秒强制结束（不变量 5）。
//   所以没人挂时先记下第一条（之后来的不再记，只记日志），on("shutdown") 挂上时马上交给它。
import type { Readable } from "node:stream";
import { CONTROL_MAX_LINE_BYTES, CONTROL_PROTOCOL_VERSION, decodeTrayLine, type ServiceMessage, type TrayMessageOf, type TrayMessageType } from "@opendots/contracts";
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

/** 没等到换行时最多攒多少字节：一行的上限，加上行首的 BOM（3 字节）和行尾的 \r（decodeTrayLine 去掉它们以后才比上限）。 */
const PENDING_MAX_BYTES = CONTROL_MAX_LINE_BYTES + 4;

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
  private readonly helloFns: ((hello: TrayHello) => void)[] = [];
  private ended: ControlEndCause | null = null;
  private hello: TrayHello | null = null;
  private versionMismatch = false;
  private started = false;
  private closed = false;
  /** 还没等到换行的字节。 */
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  /** 正在丢一行太长的（丢到下一个 "\n" 为止）。 */
  private discarding = false;
  /** 关闭的流程装好之前来的 shutdown（只记第一条）：on("shutdown") 挂上时交给它。 */
  private heldShutdown: TrayMessageOf<"shutdown"> | null = null;

  constructor(out: EarlyControl, opts: { log: () => ControlLog }) {
    this.out = out;
    this.log = opts.log;
    out.onOutputClosed(() => this.end("stdout_closed"));
  }

  /** 挂一种类型的处理函数（同一种类型后挂的替换先挂的）。挂 shutdown 时记着一条先来的，马上交给它。 */
  on<T extends HandledTrayType>(t: T, handler: TrayHandler<T>): void {
    const h = handler as unknown as TrayHandler<HandledTrayType>;
    this.handlers.set(t, h);
    if (t === "shutdown" && this.heldShutdown) {
      const m = this.heldShutdown;
      this.heldShutdown = null;
      this.log().info("控制通道：关闭的流程装好了，处理先记下的关闭请求", { reason: m.reason });
      this.dispatch(m, h);
    }
  }

  /** 托盘没了（stdin 读到结束、出错，stdout 没了）时调用一次；已经没了就马上调用。 */
  onEnd(fn: (cause: ControlEndCause) => void): void {
    if (this.ended) fn(this.ended);
    else this.endFns.push(fn);
  }

  /**
   * 收到托盘的 hello（协议版本对得上）时调用（E 块：firstRun、launchedBy，第 6.4、6.5 节）。已经收到过就马上调用。
   * 版本不一致的 hello 不调（之后只认 shutdown）。
   */
  onHello(fn: (hello: TrayHello) => void): void {
    if (this.hello && !this.versionMismatch) fn(this.hello);
    else this.helloFns.push(fn);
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

  /** 开始读 stdin（处理函数都挂好以后再调，免得来的消息没人接；shutdown 例外，没人接时先记下）。只能调一次。 */
  start(input: Readable): void {
    if (this.started) throw new Error("控制通道已经在读了");
    this.started = true;
    input.on("data", (chunk: Buffer | string) => this.onData(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk));
    // 读到结束：最后一行没有换行也照常处理（托盘关 stdin 之前写了一半的除外，那是坏行，照样记日志忽略）
    input.on("end", () => {
      this.flushPending();
      this.end("stdin_eof");
    });
    // 出错：照托盘没了处理（自己接住，不然没人接的 error 会直接抛，走崩溃处理、不发 bye）
    input.on("error", (e: Error) => {
      this.log().warn("控制通道：读 stdin 出错，照托盘没了处理", { error: e.message });
      this.end("stdin_error");
    });
    // 没有 end 就关了（被 destroy 了）：也照读到结束处理；出错、读到结束时上面已经结束过了，这里什么都不做
    input.on("close", () => {
      if (this.ended) return;
      this.flushPending();
      this.end("stdin_eof");
    });
  }

  /** 按字节 "\n" 切行（不认 U+2028、U+2029）；没等到换行的攒着，攒过上限就丢到下一个 "\n"。 */
  private onData(chunk: Buffer): void {
    let buf = chunk;
    for (let i = buf.indexOf(0x0a); i >= 0; i = buf.indexOf(0x0a)) {
      const head = buf.subarray(0, i);
      buf = buf.subarray(i + 1);
      if (this.discarding) {
        // 太长的那一行到这里结束
        this.discarding = false;
        continue;
      }
      const line = this.pendingBytes === 0 ? head : Buffer.concat([...this.pending, head]);
      this.pending = [];
      this.pendingBytes = 0;
      this.handleLine(line.toString("utf8"));
    }
    if (buf.length === 0 || this.discarding) return;
    this.pending.push(buf);
    this.pendingBytes += buf.length;
    if (this.pendingBytes > PENDING_MAX_BYTES) {
      this.pending = [];
      this.pendingBytes = 0;
      this.discarding = true;
      if (!this.closed) this.log().warn("控制通道：收到坏的一行，忽略", { reason: "too_long", detail: `一行超过了 ${CONTROL_MAX_LINE_BYTES} 字节（没等到换行就丢掉，丢到下一个换行为止）` });
    }
  }

  /** 读到结束时，最后一行没有换行：照常处理（正在丢的那行不算）。 */
  private flushPending(): void {
    if (this.pendingBytes > 0 && !this.discarding) {
      const line = Buffer.concat(this.pending).toString("utf8");
      this.pending = [];
      this.pendingBytes = 0;
      this.handleLine(line);
    }
    this.pending = [];
    this.pendingBytes = 0;
    this.discarding = false;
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
        this.log().info("托盘连上了", { trayVersion: m.trayVersion, launchedBy: m.launchedBy, ...(m.firstRun ? { firstRun: m.firstRun } : {}) });
        for (const fn of this.helloFns.splice(0)) {
          try {
            fn(m);
          } catch (e) {
            this.log().error("控制通道：处理托盘的 hello 出错", { error: e instanceof Error ? e.message : String(e) });
          }
        }
      }
      return;
    }
    if (this.versionMismatch && m.t !== "shutdown") {
      this.log().warn("控制通道：协议版本不一致，忽略这条", { t: m.t });
      return;
    }
    const h = this.handlers.get(m.t);
    if (!h) {
      if (m.t === "shutdown") {
        if (this.heldShutdown) this.log().info("控制通道：又收到关闭请求，已经记着一条了，等关闭的流程装好再处理", { reason: m.reason });
        else {
          this.heldShutdown = m;
          this.log().info("控制通道：收到关闭请求，先记下，等关闭的流程装好再处理", { reason: m.reason });
        }
        return;
      }
      this.log().warn("控制通道：这种消息还没有人处理，忽略", { t: m.t });
      return;
    }
    this.dispatch(m, h);
  }

  /** 交给处理函数：出错（同步抛、异步 reject）只记日志，不崩。 */
  private dispatch(m: TrayMessageOf<HandledTrayType>, h: TrayHandler<HandledTrayType>): void {
    try {
      const r = h(m);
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
