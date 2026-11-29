// SPDX-License-Identifier: GPL-3.0-or-later
// 假 ssh 里夹在本机和服务器之间的一层（m7-spec 15.1"故障注入"）：一个方向一条 Lane。
// 能丢字节、卡住不动、半关、插字节、改字节、按帧扣下来交给测试改（改帧、发超限的帧都靠它和 inject）。
//
// 拆帧：主连接（run.sh）两个方向都是"先有一段文字，再全是帧"：
//   - up（本机 → 服务器）：第一行是 run.sh 读的 `OPENDOTS-START/1 ...`，之后是帧；
//   - down（服务器 → 本机）：握手行 `OPENDOTS-HELPER/1 <随机数>` 之前是 shell 启动文件之类的输出，之后是帧。
// 文字阶段按到手就转发，不压字节；帧阶段收齐一帧再转发（扣帧、在帧之间插字节要用）。帧头报的长度离谱（超过 8 MiB）
// 时不再拆，后面全按原始字节转发（这多半就是测试自己插的超限帧，收的一头看到帧头就该断开了）。
//
// 顺序：拆好的单元 → 扣帧 → 丢字节、改字节 → 卡住的闸 → 写出去。写不动（对方不读）或扣着的太多就停止读来源，
// 把背压传回去，和真的 TCP 卡住一样。
import type { Readable, Writable } from "node:stream";
// 只引常量（不带 zod）：假 ssh 每次连接都要加载这里，越轻越好
import { frameTypeName, HEADER_BYTES, HELPER_BANNER_PREFIX } from "@opendots/remote-helper/protocol/constants";
import type { Dir, FaultSpec } from "./control.ts";

/** 帧头报的长度超过这个就不再拆帧。 */
export const FRAME_PARSE_MAX = 8 * 1024 * 1024;
/** 扣着没写出去的超过这个就停止读来源。 */
const HIGH_WATER = 1024 * 1024;

export interface LaneFrame {
  type: number;
  channel: number;
  /** 整帧（帧头加内容）。 */
  bytes: Buffer;
}

interface Unit {
  bytes: Buffer;
  frame: { type: number; channel: number } | null;
  /** 测试换进来的（不再扣）。 */
  replaced?: boolean;
}

export interface LaneOptions {
  dir: Dir;
  source: Readable;
  sink: Writable;
  /** 按"文字 + 帧"拆（主连接）；false 只按字节。 */
  framed: boolean;
  /** 扣下了一帧，交给测试；测试调 release(id, ...)。 */
  onIntercept?: (id: string, frame: LaneFrame) => void;
  /** 每拆出一帧调一次（查 win32 路径用）。 */
  inspect?: (frame: LaneFrame) => void;
  /** 写出端已经关了（半关、来源结束后）。 */
  onSinkEnd?: () => void;
}

type Phase = "text" | "frames" | "raw";

export class Lane {
  readonly dir: Dir;
  private readonly opts: LaneOptions;
  private phase: Phase;
  /** 文字阶段：当前这一行已经看到的开头（只留够判断前缀的长度）。 */
  private lineHead = "";
  private frameBuf: Buffer = Buffer.alloc(0);
  private readonly queue: Unit[] = [];
  private queuedBytes = 0;
  private readonly held: Buffer[] = [];
  private heldBytes = 0;
  private stalled = false;
  private dropLeft = 0;
  /** [绝对位置, 异或值]。 */
  private readonly corrupts: [number, number][] = [];
  private emitted = 0;
  private readonly intercepts: { id: string; frameType: string | null }[] = [];
  private waiting: string | null = null;
  private waitingUnit: Unit | null = null;
  private needDrain = false;
  private sourceEnded = false;
  private closed = false;
  private sourcePaused = false;

  constructor(opts: LaneOptions) {
    this.opts = opts;
    this.dir = opts.dir;
    this.phase = opts.framed ? "text" : "raw";
    opts.source.on("data", (b: Buffer) => this.ingest(b));
    opts.source.on("end", () => {
      this.sourceEnded = true;
      this.pump();
    });
    opts.source.on("error", () => {
      this.sourceEnded = true;
      this.pump();
    });
    opts.sink.on("drain", () => {
      this.needDrain = false;
      this.pump();
    });
    opts.sink.on("error", () => {
      // 对方关了（EPIPE 之类）：后面的都扔掉
      this.close();
    });
  }

  /** 装一个故障。 */
  apply(f: FaultSpec): void {
    switch (f.kind) {
      case "drop":
        this.dropLeft += Math.max(0, Math.floor(f.bytes));
        break;
      case "stall":
        this.stalled = true;
        break;
      case "resume":
        this.stalled = false;
        if (f.discard === true) {
          this.held.length = 0;
          this.heldBytes = 0;
        } else {
          this.flushHeld();
        }
        break;
      case "halfClose":
        this.close();
        break;
      case "inject":
        // 插在队首：在已经拆好的帧之前、当前帧的边界上
        this.queue.unshift({ bytes: Buffer.from(f.data, "base64"), frame: null, replaced: true });
        this.queuedBytes += this.queue[0]!.bytes.length;
        break;
      case "corrupt":
        this.corrupts.push([this.emitted + Math.max(0, Math.floor(f.offset)), f.xor & 0xff]);
        break;
      case "intercept":
        this.intercepts.push({ id: f.id, frameType: f.frameType });
        break;
    }
    this.pump();
  }

  /** 测试处理完扣下的帧：换成 data（base64），null 是扔掉。 */
  release(id: string, data: string | null): void {
    if (this.waiting !== id) return;
    this.waiting = null;
    const u = this.waitingUnit;
    this.waitingUnit = null;
    const at = u === null ? -1 : this.queue.indexOf(u);
    if (u !== null && at >= 0) {
      this.queuedBytes -= u.bytes.length;
      if (data === null) {
        this.queue.splice(at, 1);
      } else {
        const b = Buffer.from(data, "base64");
        this.queue[at] = { bytes: b, frame: null, replaced: true };
        this.queuedBytes += b.length;
      }
    }
    this.pump();
  }

  /** 关掉写出端，之后收到的都扔掉。 */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.queue.length = 0;
    this.queuedBytes = 0;
    this.held.length = 0;
    this.heldBytes = 0;
    this.waiting = null;
    this.waitingUnit = null;
    try {
      this.opts.sink.end();
    } catch {
      // 已经坏了
    }
    this.opts.onSinkEnd?.();
    this.resumeSource();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private ingest(b: Buffer): void {
    if (this.closed) return;
    for (const u of this.split(b)) {
      this.queue.push(u);
      this.queuedBytes += u.bytes.length;
      if (u.frame !== null) this.opts.inspect?.({ type: u.frame.type, channel: u.frame.channel, bytes: u.bytes });
    }
    this.pump();
  }

  private split(b: Buffer): Unit[] {
    const out: Unit[] = [];
    let rest = b;
    if (this.phase === "text") {
      let cut = -1;
      for (let i = 0; i < rest.length; i++) {
        const c = rest[i]!;
        if (c === 0x0a) {
          const isBoundary = this.dir === "up" ? true : this.lineHead.startsWith(HELPER_BANNER_PREFIX);
          this.lineHead = "";
          if (isBoundary) {
            cut = i + 1;
            break;
          }
        } else if (this.lineHead.length < HELPER_BANNER_PREFIX.length) {
          this.lineHead += String.fromCharCode(c);
        }
      }
      if (cut < 0) return [{ bytes: rest, frame: null }];
      out.push({ bytes: rest.subarray(0, cut), frame: null });
      rest = rest.subarray(cut);
      this.phase = "frames";
      if (rest.length === 0) return out;
    }
    if (this.phase === "raw") {
      out.push({ bytes: rest, frame: null });
      return out;
    }
    this.frameBuf = this.frameBuf.length === 0 ? rest : Buffer.concat([this.frameBuf, rest]);
    let off = 0;
    while (this.frameBuf.length - off >= HEADER_BYTES) {
      const len = this.frameBuf.readUInt32BE(off);
      if (len > FRAME_PARSE_MAX) {
        this.phase = "raw";
        break;
      }
      if (this.frameBuf.length - off - HEADER_BYTES < len) break;
      const bytes = Buffer.from(this.frameBuf.subarray(off, off + HEADER_BYTES + len));
      out.push({ bytes, frame: { type: bytes.readUInt8(4), channel: bytes.readUInt32BE(5) } });
      off += HEADER_BYTES + len;
    }
    const left = this.frameBuf.subarray(off);
    if (this.phase === "raw") {
      if (left.length > 0) out.push({ bytes: Buffer.from(left), frame: null });
      this.frameBuf = Buffer.alloc(0);
    } else {
      this.frameBuf = left.length === 0 ? Buffer.alloc(0) : Buffer.from(left);
    }
    return out;
  }

  private pump(): void {
    if (this.closed) return;
    while (this.queue.length > 0 && this.waiting === null && !this.needDrain) {
      const u = this.queue[0]!;
      if (u.frame !== null && u.replaced !== true) {
        const name = frameTypeName(u.frame.type);
        const at = this.intercepts.findIndex((x) => x.frameType === null || x.frameType === name);
        if (at >= 0) {
          const [x] = this.intercepts.splice(at, 1);
          this.waiting = x!.id;
          this.waitingUnit = u;
          this.opts.onIntercept?.(x!.id, { type: u.frame.type, channel: u.frame.channel, bytes: u.bytes });
          break;
        }
      }
      this.queue.shift();
      this.queuedBytes -= u.bytes.length;
      this.emit(u.bytes);
    }
    if (this.queue.length === 0 && this.waiting === null && this.sourceEnded && !this.stalled && this.held.length === 0 && !this.needDrain) {
      this.close();
      return;
    }
    if (this.needDrain || this.waiting !== null || this.queuedBytes + this.heldBytes > HIGH_WATER) this.pauseSource();
    else this.resumeSource();
  }

  private emit(input: Buffer): void {
    let b = input;
    if (this.dropLeft > 0) {
      const n = Math.min(this.dropLeft, b.length);
      this.dropLeft -= n;
      b = b.subarray(n);
    }
    if (b.length === 0) return;
    if (this.corrupts.length > 0) {
      const start = this.emitted;
      const end = start + b.length;
      let copied = false;
      for (let i = this.corrupts.length - 1; i >= 0; i--) {
        const [pos, xor] = this.corrupts[i]!;
        if (pos >= start && pos < end) {
          if (!copied) {
            b = Buffer.from(b);
            copied = true;
          }
          b[pos - start] = b[pos - start]! ^ xor;
          this.corrupts.splice(i, 1);
        }
      }
    }
    this.emitted += b.length;
    if (this.stalled) {
      this.held.push(b);
      this.heldBytes += b.length;
      return;
    }
    this.write(b);
  }

  private flushHeld(): void {
    const all = this.held.splice(0);
    this.heldBytes = 0;
    for (const b of all) this.write(b);
  }

  private write(b: Buffer): void {
    if (this.closed) return;
    if (!this.opts.sink.write(b)) this.needDrain = true;
  }

  private pauseSource(): void {
    if (this.sourcePaused || this.sourceEnded) return;
    this.sourcePaused = true;
    this.opts.source.pause();
  }

  private resumeSource(): void {
    if (!this.sourcePaused) return;
    this.sourcePaused = false;
    this.opts.source.resume();
  }
}

/**
 * Windows 模拟（12.4 第 4 条末尾）：本机发给助手的 JSON 里，服务器路径是不是被本机的 path.win32 处理过。
 * 认两种样子：home 里的斜杠换成了反斜杠；带盘符（`C:\`、`C:/`）的路径里含 home 的最后一段。返回每处的说明。
 */
export function win32Mangled(value: unknown, home: string): string[] {
  const out: string[] = [];
  const winHome = home.replaceAll("/", "\\");
  const tail = home.split("/").filter((s) => s !== "").pop() ?? "";
  const walk = (v: unknown, path: string): void => {
    if (typeof v === "string") {
      if (v.includes(winHome)) out.push(`${path}：${v}（服务器路径被换成了反斜杠）`);
      else if (/^[A-Za-z]:[\\/]/.test(v) && tail !== "" && v.includes(tail)) out.push(`${path}：${v}（服务器路径前面加了盘符）`);
      else if (v.includes(tail) && tail !== "" && v.includes("\\")) out.push(`${path}：${v}（服务器路径里有反斜杠）`);
    } else if (Array.isArray(v)) {
      v.forEach((x, i) => walk(x, `${path}[${i}]`));
    } else if (v !== null && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) walk(x, path === "" ? k : `${path}.${k}`);
    }
  };
  walk(value, "");
  return out;
}
