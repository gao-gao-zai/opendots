// SPDX-License-Identifier: GPL-3.0-or-later
// 一条 ssh 的 stdin/stdout 上的多路复用（m7-spec 3.6）。本机（S/remote/mux.ts 包一层）和助手共用这一份。
//
// - 通道：本机分配奇数（进程的 stdin/stdout/stderr，在 proc.spawn 的参数里给），助手分配偶数（转发进来的连接，先发 OPEN）。
// - 流量控制：每个通道初始额度 256 KiB，发的字节不能超过对方给的额度；读的一方读走多少再用 WIN 补多少。
//   写进通道的数据在额度用完时不回调，写的一方（比如子进程的 stdout 管道）就被背压拖住，不会撑爆内存。
// - 写出分两条道：控制帧（PING、PONG、REQ、RES、EVT、WIN，外加 HELLO、OPEN、RST）一条，各通道的 DATA、END 一条。
//   只在底层流不需要 drain 时才往里塞，控制帧总是先走，链路慢、数据排满时心跳也不会排在一大堆数据后面。
// - 上限：DATA ≤ 64 KiB、控制 JSON ≤ 1 MiB、进程通道 ≤ 256、转发通道 ≤ 32，超了按协议错误断开。
//   总缓冲 32 MiB：收的一头，每个通道收到没读走的不会超过给出的额度（超了就是协议错误），补额度时让所有通道
//   "给出没用完的 + 收到没读走的"合计不超过 32 MiB（超了先不补，等别的通道读走再补）；初始额度是隐含的，
//   同时有一百二十多个通道都不读时合计可能到 256 × 256 KiB，这时不断开（对方没违反协议）。
//   发的一头，写出队列里的控制帧超过 32 MiB（对方不读）就断开；DATA 不进队列，留在各通道里等额度。
// - 校验：每条 JSON 都用 zod 校验（schema.ts），不合格按协议错误断开。
// - 心跳：本机每 15 秒发 PING，45 秒没收到任何东西就断开；助手 90 秒没收到任何东西就断开。
import { EventEmitter } from "node:events";
import { Duplex, type Readable, type Writable } from "node:stream";
import type { z } from "zod";
import { FrameType, type FrameTypeCode, HEARTBEAT, LIMITS, type Limits, MAX_SEND_CREDIT, PING_PAYLOAD_BYTES, WIN_PAYLOAD_BYTES } from "./constants.ts";
import { ChannelResetError, ConnectionClosedError, ProtocolError } from "./errors.ts";
import { encodeFrame, type Frame, FrameDecoder } from "./frame.ts";
import {
  type Evt,
  evtSchema,
  type HelperHello,
  helperHelloSchema,
  type LocalHello,
  localHelloSchema,
  openSchema,
  type Req,
  reqSchema,
  type Res,
  resSchema,
  rstSchema,
} from "./schema.ts";

export type Role = "local" | "helper";
export type ChannelKind = "proc" | "ingress";

export type CloseReason =
  /** 输入读到了 EOF（ssh 断了、本机进程没了）。 */
  | { kind: "eof" }
  /** 太久没收到任何东西。 */
  | { kind: "idle_timeout"; idleMs: number }
  /** 对方违反协议。`limit` 为真是超限。 */
  | { kind: "protocol"; message: string; limit: boolean }
  /** 输入、输出流出错。 */
  | { kind: "io_error"; message: string }
  /** 自己这边的写出队列超了总缓冲（对方不读）。 */
  | { kind: "send_overflow"; message: string }
  /** 拥有者调了 close()。 */
  | { kind: "closed"; message: string };

export interface HeartbeatOptions {
  /** 多久发一次 PING；null 不发（助手）。 */
  pingIntervalMs: number | null;
  /** 多久没收到任何东西就断开。 */
  idleTimeoutMs: number;
}

export interface MuxOptions {
  role: Role;
  /** 对方发来的字节（本机：ssh 的 stdout，已经去掉了握手行；助手：stdin）。 */
  input: Readable;
  /** 发给对方的字节（本机：ssh 的 stdin；助手：stdout）。 */
  output: Writable;
  limits?: Limits;
  /** 不给就按角色用 3.6 的数字；null 不要心跳（只给测试用）。 */
  heartbeat?: HeartbeatOptions | null;
  log?: (line: string) => void;
}

export interface MuxEvents {
  /** 对方的 HELLO（已校验）。本机收到的是 HelperHello，助手收到的是 LocalHello。 */
  hello: [LocalHello | HelperHello];
  /** 助手收到的请求（已校验信封）。 */
  req: [Req];
  /** 本机收到的回复（已校验信封；编号对不对由 RpcClient 核对）。 */
  res: [Res];
  /** 本机收到的事件。 */
  evt: [Evt];
  /** 本机收到的、助手新开的转发通道。 */
  open: [Channel];
  /** 收到 PONG（本机）。 */
  pong: [];
  close: [CloseReason];
}

export function defaultHeartbeat(role: Role): HeartbeatOptions {
  return role === "local"
    ? { pingIntervalMs: HEARTBEAT.pingIntervalMs, idleTimeoutMs: HEARTBEAT.localIdleMs }
    : { pingIntervalMs: null, idleTimeoutMs: HEARTBEAT.helperIdleMs };
}

function issueText(err: z.ZodError): string {
  const i = err.issues[0];
  if (i === undefined) return "校验不过";
  return `${i.path.length > 0 ? `${i.path.join(".")}：` : ""}${i.message}`;
}

export class Mux extends EventEmitter<MuxEvents> {
  readonly role: Role;
  readonly limits: Limits;
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly log: (line: string) => void;
  private readonly decoder: FrameDecoder;

  private readonly channels = new Map<number, Channel>();
  /** 用过、已经关了的通道：之后到的帧（对方还不知道关了）直接丢掉。 */
  private readonly retired = new Set<number>();
  private nextChannelId: number;
  private procCount = 0;
  private ingressCount = 0;

  /** 控制帧的写出队列。 */
  private ctrl: Buffer[] = [];
  private ctrlBytes = 0;
  /** 有东西能发（有数据且有额度、或者要发 END）的通道，按插入顺序轮流。 */
  private readonly dataReady = new Set<Channel>();
  /** 因为总缓冲紧张没补额度的通道。 */
  private readonly starved = new Set<Channel>();
  private pumping = false;

  private sentHello = false;
  private gotHello = false;
  private closeReason: CloseReason | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private pingSeq = 0n;
  private readonly heartbeat: HeartbeatOptions | null;

  private readonly onInputData = (chunk: Buffer): void => this.receive(chunk);
  private readonly onInputEnd = (): void => this.close({ kind: "eof" });
  private readonly onInputError = (err: Error): void => this.close({ kind: "io_error", message: `读出错：${err.message}` });
  private readonly onOutputError = (err: Error): void => this.close({ kind: "io_error", message: `写出错：${err.message}` });
  private readonly onOutputDrain = (): void => this.pump();

  constructor(opts: MuxOptions) {
    super();
    this.role = opts.role;
    this.limits = opts.limits ?? LIMITS;
    this.input = opts.input;
    this.output = opts.output;
    this.log = opts.log ?? (() => {});
    this.decoder = new FrameDecoder(this.limits);
    this.nextChannelId = this.role === "local" ? 1 : 2;
    this.heartbeat = opts.heartbeat === undefined ? defaultHeartbeat(this.role) : opts.heartbeat;

    this.input.on("data", this.onInputData);
    this.input.on("end", this.onInputEnd);
    this.input.on("error", this.onInputError);
    this.output.on("error", this.onOutputError);
    this.output.on("drain", this.onOutputDrain);
    if (this.heartbeat !== null) {
      const idleMs = this.heartbeat.idleTimeoutMs;
      this.idleTimer = setTimeout(() => this.close({ kind: "idle_timeout", idleMs }), idleMs);
      this.idleTimer.unref?.();
    }
  }

  get closed(): boolean {
    return this.closeReason !== null;
  }
  get reason(): CloseReason | null {
    return this.closeReason;
  }
  /** 两边的 HELLO 都过了。 */
  get ready(): boolean {
    return this.sentHello && this.gotHello;
  }
  /** 开着的通道数。 */
  get channelCount(): { proc: number; ingress: number } {
    return { proc: this.procCount, ingress: this.ingressCount };
  }
  /** 写出队列里控制帧的字节数（测试看）。 */
  get queuedControlBytes(): number {
    return this.ctrlBytes;
  }

  // ---- 发 ----

  /** 发自己的 HELLO。本机先发；助手在收到本机的 HELLO、准备好之后发。 */
  sendHello(hello: LocalHello | HelperHello): void {
    this.assertOpen();
    if (this.sentHello) throw new Error("HELLO 已经发过了");
    if (this.role === "helper" && !this.gotHello) throw new Error("助手要先收到本机的 HELLO");
    this.sentHello = true;
    this.sendJson(FrameType.HELLO, 0, hello);
    if (this.role === "local" && this.heartbeat?.pingIntervalMs != null) {
      this.pingTimer = setInterval(() => this.sendPing(), this.heartbeat.pingIntervalMs);
      this.pingTimer.unref?.();
    }
  }

  /** 本机发请求。编号由 RpcClient 分配。 */
  sendReq(req: Req): void {
    this.assertRole("local", "REQ");
    if (!this.ready) throw new Error("握手还没完成");
    this.sendJson(FrameType.REQ, 0, req);
  }

  /** 助手回请求。内容超过控制 JSON 上限时抛 RangeError（RpcServer 改回一条错误）。 */
  sendRes(res: Res): void {
    this.assertRole("helper", "RES");
    if (!this.sentHello) throw new Error("握手还没完成");
    this.sendJson(FrameType.RES, 0, res);
  }

  /** 助手发事件。 */
  sendEvt(evt: Evt): void {
    this.assertRole("helper", "EVT");
    if (!this.sentHello) throw new Error("握手还没完成");
    this.sendJson(FrameType.EVT, 0, evt);
  }

  /** 本机发 PING（心跳定时器调；测试也可以直接调）。 */
  sendPing(): void {
    if (this.closed || this.role !== "local" || !this.sentHello) return;
    const p = Buffer.alloc(PING_PAYLOAD_BYTES);
    p.writeBigUInt64BE(++this.pingSeq & 0xffff_ffff_ffff_ffffn);
    this.sendControl(encodeFrame(FrameType.PING, 0, p));
  }

  private sendJson(type: FrameTypeCode, channel: number, value: unknown): void {
    this.assertOpen();
    const body = Buffer.from(JSON.stringify(value), "utf8");
    if (body.length > this.limits.maxControlJson) throw new RangeError(`控制 JSON 有 ${body.length} 字节，超过 ${this.limits.maxControlJson}`);
    this.sendControl(encodeFrame(type, channel, body));
  }

  /** @internal 控制道。 */
  sendControl(frame: Buffer): void {
    if (this.closed) return;
    this.ctrl.push(frame);
    this.ctrlBytes += frame.length;
    if (this.ctrlBytes > this.limits.maxTotalBuffer) {
      this.close({ kind: "send_overflow", message: `写出队列超过 ${this.limits.maxTotalBuffer} 字节，对方不读` });
      return;
    }
    this.pump();
  }

  /** @internal 通道有东西能发了。 */
  schedule(ch: Channel): void {
    if (this.closed || !ch.canSend()) return;
    this.dataReady.add(ch);
    this.pump();
  }

  private pump(): void {
    if (this.pumping || this.closed) return;
    this.pumping = true;
    try {
      while (!this.closed && !this.output.writableNeedDrain) {
        const c = this.ctrl.shift();
        if (c !== undefined) {
          this.ctrlBytes -= c.length;
          this.output.write(c);
          continue;
        }
        const f = this.nextDataFrame();
        if (f === null) break;
        this.output.write(f);
      }
    } finally {
      this.pumping = false;
    }
  }

  private nextDataFrame(): Buffer | null {
    for (const ch of this.dataReady) {
      this.dataReady.delete(ch);
      const f = ch.takeFrame(this.limits.maxDataFrame);
      if (ch.canSend()) this.dataReady.add(ch); // 排到最后，轮流发
      if (f !== null) return f;
    }
    return null;
  }

  // ---- 通道 ----

  /** 本机开一个进程通道（奇数）。在 proc.spawn 成功之前不发数据，成功后调 `establish()`。 */
  openChannel(): Channel {
    this.assertRole("local", "开进程通道");
    this.assertOpen();
    if (this.atLimit("proc")) throw new RangeError(`进程通道已经有 ${this.procCount} 个，到上限了`);
    const id = this.nextChannelId;
    this.nextChannelId += 2;
    return this.register(id, "proc", false);
  }

  /** 助手接下本机在 proc.spawn 里给的通道编号。不合格抛错（RpcServer 回 bad_params）。 */
  acceptChannel(id: number): Channel {
    this.assertRole("helper", "接进程通道");
    this.assertOpen();
    if (!Number.isInteger(id) || id < 1 || id > 0xffff_ffff || id % 2 !== 1) throw new RangeError(`进程通道编号应是奇数：${id}`);
    if (this.channels.has(id) || this.retired.has(id)) throw new RangeError(`通道 ${id} 已经用过了`);
    if (this.atLimit("proc")) throw new RangeError(`进程通道已经有 ${this.procCount} 个，到上限了`);
    return this.register(id, "proc", true);
  }

  /** 助手开一个转发通道（偶数），先发 OPEN。 */
  openIngress(): Channel {
    this.assertRole("helper", "开转发通道");
    this.assertOpen();
    if (!this.sentHello) throw new Error("握手还没完成");
    if (this.atLimit("ingress")) throw new RangeError(`转发通道已经有 ${this.ingressCount} 个，到上限了`);
    const id = this.nextChannelId;
    this.nextChannelId += 2;
    const ch = this.register(id, "ingress", true);
    this.sendControl(encodeFrame(FrameType.OPEN, id, Buffer.from(JSON.stringify({ kind: "ingress" }), "utf8")));
    return ch;
  }

  channel(id: number): Channel | undefined {
    return this.channels.get(id);
  }

  private register(id: number, kind: ChannelKind, established: boolean): Channel {
    const ch = new Channel(this, id, kind, established, this.limits.initialWindow);
    this.channels.set(id, ch);
    if (kind === "proc") this.procCount++;
    else this.ingressCount++;
    return ch;
  }

  /**
   * 这一类通道是不是到上限了。两头都 END 过的通道不算：对方那头可能已经把它收掉、接着开了新的，
   * 而这头要等 'end' 和 autoDestroy 跑完（隔一两个 tick）才 retire。两边都按"两头都 END 过"算才一致，
   * 不然对方的 END 和 OPEN（或 proc.spawn）并成一块到达时，这头会把合规的新通道判成超限。
   * RST 不用管：发 RST 的一头在 _destroy 里同步 retire，收 RST 的一头在 onRst 里同步 destroy。
   */
  private atLimit(kind: ChannelKind): boolean {
    const n = kind === "proc" ? this.procCount : this.ingressCount;
    const max = kind === "proc" ? this.limits.maxProcChannels : this.limits.maxIngressChannels;
    if (n < max) return false;
    let live = 0;
    for (const ch of this.channels.values()) if (ch.kind === kind && !ch.finished) live++;
    return live >= max;
  }

  /** @internal 通道关了。 */
  retire(ch: Channel): void {
    if (this.channels.get(ch.id) !== ch) return;
    this.channels.delete(ch.id);
    this.retired.add(ch.id);
    this.dataReady.delete(ch);
    this.starved.delete(ch);
    if (ch.kind === "proc") this.procCount--;
    else this.ingressCount--;
    this.retryStarved();
  }

  /** @internal 所有通道还能收的字节（给出去没用完的额度 + 收到没读走的）。 */
  outstandingIn(): number {
    let n = 0;
    for (const ch of this.channels.values()) n += ch.outstanding();
    return n;
  }

  /** @internal 补额度会不会让总缓冲超限。 */
  mayGrant(ch: Channel, amount: number): boolean {
    if (this.outstandingIn() + amount <= this.limits.maxTotalBuffer) return true;
    this.starved.add(ch);
    return false;
  }

  /** @internal 有通道读走了数据：之前因为总缓冲紧张没补额度的再试一次。 */
  retryStarved(): void {
    if (this.starved.size === 0) return;
    const list = [...this.starved];
    this.starved.clear();
    for (const ch of list) ch.maybeGrant();
  }

  // ---- 收 ----

  private receive(chunk: Buffer): void {
    if (this.closed) return;
    // 收到任何字节都算活着（一帧很大、链路很慢时，不因为帧还没收完就误判断线）
    this.idleTimer?.refresh();
    let frames: Frame[];
    try {
      frames = this.decoder.push(chunk);
      for (const f of frames) {
        if (this.closed) return;
        this.handle(f);
      }
    } catch (err) {
      if (err instanceof ProtocolError) this.protocolError(err);
      else throw err;
    }
  }

  private handle(f: Frame): void {
    switch (f.type) {
      case FrameType.HELLO:
        return this.onHello(f.payload);
      case FrameType.PING:
        if (this.role !== "helper") throw new ProtocolError("助手不该发 PING");
        if (!this.gotHello) throw new ProtocolError("HELLO 之前收到 PING");
        this.sendControl(encodeFrame(FrameType.PONG, 0, f.payload));
        return;
      case FrameType.PONG:
        if (this.role !== "local") throw new ProtocolError("本机不该发 PONG");
        this.emit("pong");
        return;
      case FrameType.REQ: {
        if (this.role !== "helper") throw new ProtocolError("助手从不发 REQ");
        if (!this.ready) throw new ProtocolError("握手完成前收到 REQ");
        this.emit("req", this.parse(f, reqSchema));
        return;
      }
      case FrameType.RES: {
        if (this.role !== "local") throw new ProtocolError("本机不该发 RES");
        if (!this.ready) throw new ProtocolError("握手完成前收到 RES");
        this.emit("res", this.parse(f, resSchema));
        return;
      }
      case FrameType.EVT: {
        if (this.role !== "local") throw new ProtocolError("本机不该发 EVT");
        if (!this.ready) throw new ProtocolError("握手完成前收到 EVT");
        this.emit("evt", this.parse(f, evtSchema));
        return;
      }
      case FrameType.OPEN:
        return this.onOpen(f);
      default:
        return this.onChannelFrame(f);
    }
  }

  private parse<T extends z.ZodType>(f: Frame, schema: T): z.infer<T> {
    let value: unknown;
    try {
      value = JSON.parse(f.payload.toString("utf8"));
    } catch {
      throw new ProtocolError(`帧类型 ${f.type} 的内容不是 JSON`);
    }
    const r = schema.safeParse(value);
    if (!r.success) throw new ProtocolError(`帧类型 ${f.type} 校验不过：${issueText(r.error)}`);
    return r.data;
  }

  private onHello(payload: Buffer): void {
    if (this.gotHello) throw new ProtocolError("收到第二个 HELLO");
    if (this.role === "local" && !this.sentHello) throw new ProtocolError("本机还没发 HELLO 就收到了对方的");
    const frame: Frame = { type: FrameType.HELLO, channel: 0, payload };
    const hello = this.role === "local" ? this.parse(frame, helperHelloSchema) : this.parse(frame, localHelloSchema);
    this.gotHello = true;
    this.emit("hello", hello);
  }

  private onOpen(f: Frame): void {
    if (this.role !== "local") throw new ProtocolError("本机不该发 OPEN");
    if (!this.ready) throw new ProtocolError("握手完成前收到 OPEN");
    this.parse(f, openSchema);
    if (f.channel % 2 !== 0) throw new ProtocolError(`助手开的通道应是偶数：${f.channel}`);
    if (this.channels.has(f.channel) || this.retired.has(f.channel)) throw new ProtocolError(`通道 ${f.channel} 已经用过了`);
    if (this.atLimit("ingress")) throw new ProtocolError(`转发通道超过 ${this.limits.maxIngressChannels} 个`, { limit: true });
    const ch = this.register(f.channel, "ingress", true);
    this.emit("open", ch);
  }

  private onChannelFrame(f: Frame): void {
    if (!this.ready) throw new ProtocolError(`握手完成前收到通道 ${f.channel} 的帧`);
    const ch = this.channels.get(f.channel);
    if (ch === undefined) {
      if (this.retired.has(f.channel)) return; // 对方还不知道已经关了
      throw new ProtocolError(`没开过的通道 ${f.channel}`);
    }
    switch (f.type) {
      case FrameType.DATA:
        ch.onData(f.payload);
        return;
      case FrameType.WIN:
        ch.onWin(f.payload.readUInt32BE(0));
        return;
      case FrameType.END:
        ch.onEnd();
        return;
      case FrameType.RST:
        ch.onRst(this.parse(f, rstSchema).reason);
        return;
    }
  }

  // ---- 关 ----

  /** 按协议错误断开。 */
  protocolError(err: ProtocolError): void {
    if (this.closed) return;
    const who = this.role === "local" ? "服务器" : "本机";
    this.log(err.limit ? `${who}发来的数据超限：${err.message}` : `${who}违反协议：${err.message}`);
    this.close({ kind: "protocol", message: err.message, limit: err.limit });
  }

  /** 断开。通道都以 ConnectionClosedError 销毁，不再读写底层流（流由拥有者关）。 */
  close(reason: CloseReason = { kind: "closed", message: "本机关闭" }): void {
    if (this.closeReason !== null) return;
    this.closeReason = reason;
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    if (this.pingTimer !== null) clearInterval(this.pingTimer);
    this.input.off("data", this.onInputData);
    this.input.off("end", this.onInputEnd);
    this.input.off("error", this.onInputError);
    this.output.off("drain", this.onOutputDrain);
    // 输出流之后还可能报错（EPIPE），留一个空的监听，免得没人接的 error 把进程打崩
    this.output.off("error", this.onOutputError);
    this.output.on("error", () => {});
    this.ctrl = [];
    this.ctrlBytes = 0;
    this.dataReady.clear();
    this.starved.clear();
    const err = new ConnectionClosedError(`连接断了（${reason.kind}）`);
    for (const ch of this.channels.values()) ch.destroy(err); // destroy 会从 Map 里删掉自己，Map 边删边遍历没问题
    this.emit("close", reason);
  }

  private assertOpen(): void {
    if (this.closed) throw new ConnectionClosedError();
  }
  private assertRole(role: Role, what: string): void {
    if (this.role !== role) throw new Error(`${this.role === "local" ? "本机" : "助手"}不能${what}`);
  }
}

/**
 * 一个通道：双工字节流。写进去的按额度切成 DATA 发出去；对方的 DATA 从读的一头出来。
 * `end()` 发 END（半关闭）；`destroy()` / `reset()` 发 RST。连接断了时以 ConnectionClosedError 销毁。
 * 带一个空的 error 监听：没人接的 error 不会把进程打崩；要知道出错就自己监听 error / close。
 */
export class Channel extends Duplex {
  readonly id: number;
  readonly kind: ChannelKind;
  private readonly mux: Mux;
  private readonly window: number;
  private isEstablished: boolean;

  /** 对方给的、还没用的额度。 */
  private sendCredit: number;
  private pending: { buf: Buffer; off: number; cb: (err?: Error | null) => void } | null = null;
  private finalCb: ((err?: Error | null) => void) | null = null;
  private endSent = false;

  /** 给了对方、对方还没用的额度。 */
  private peerCredit: number;
  private remoteEnded = false;
  private rstReceived = false;
  private resetReason: string | null = null;

  constructor(mux: Mux, id: number, kind: ChannelKind, established: boolean, window: number) {
    super({ allowHalfOpen: true, readableHighWaterMark: window });
    this.mux = mux;
    this.id = id;
    this.kind = kind;
    this.window = window;
    this.isEstablished = established;
    this.sendCredit = window;
    this.peerCredit = window;
    this.on("error", () => {});
  }

  get established(): boolean {
    return this.isEstablished;
  }

  /** @internal 两头都 END 过了：不会再有帧，只等本地的流收尾、retire。 */
  get finished(): boolean {
    return this.endSent && this.remoteEnded;
  }

  /** 本机：proc.spawn 成功了，可以往这个通道发数据了。通道已经关了的话补发 RST，让助手那头也关。 */
  establish(): void {
    if (this.isEstablished) return;
    this.isEstablished = true;
    if (this.destroyed) {
      this.sendRst(this.resetReason ?? "本机已经关了这个通道");
      return;
    }
    this.mux.schedule(this);
  }

  /** 重置通道：发 RST，销毁（不带错误）。 */
  reset(reason: string): void {
    if (this.destroyed) return;
    this.resetReason = reason;
    this.destroy();
  }

  // ---- 发 ----

  override _write(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
    if (chunk.length === 0) {
      cb();
      return;
    }
    this.pending = { buf: chunk, off: 0, cb };
    this.mux.schedule(this);
  }

  override _final(cb: (err?: Error | null) => void): void {
    this.finalCb = cb;
    this.mux.schedule(this);
  }

  /** @internal */
  canSend(): boolean {
    if (!this.isEstablished || this.destroyed || this.endSent) return false;
    if (this.pending !== null) return this.sendCredit > 0;
    return this.finalCb !== null;
  }

  /** @internal 切出下一帧（DATA 或 END）。 */
  takeFrame(maxData: number): Buffer | null {
    if (!this.canSend()) return null;
    const p = this.pending;
    if (p !== null) {
      const n = Math.min(p.buf.length - p.off, this.sendCredit, maxData);
      const frame = encodeFrame(FrameType.DATA, this.id, p.buf.subarray(p.off, p.off + n));
      p.off += n;
      this.sendCredit -= n;
      if (p.off >= p.buf.length) {
        this.pending = null;
        p.cb();
      }
      return frame;
    }
    const cb = this.finalCb as (err?: Error | null) => void;
    this.finalCb = null;
    this.endSent = true;
    cb();
    return encodeFrame(FrameType.END, this.id);
  }

  /** @internal */
  onWin(n: number): void {
    if (n === 0) throw new ProtocolError(`通道 ${this.id} 的 WIN 是 0`);
    if (this.sendCredit + n > MAX_SEND_CREDIT) throw new ProtocolError(`通道 ${this.id} 的额度超过 ${MAX_SEND_CREDIT}`, { limit: true });
    this.sendCredit += n;
    this.mux.schedule(this);
  }

  // ---- 收 ----

  /** @internal */
  onData(data: Buffer): void {
    if (this.remoteEnded) throw new ProtocolError(`通道 ${this.id} 在 END 之后又收到 DATA`);
    if (data.length > this.peerCredit) {
      throw new ProtocolError(`通道 ${this.id} 收到 ${data.length} 字节，超过给出的额度 ${this.peerCredit}`, { limit: true });
    }
    this.peerCredit -= data.length;
    this.push(data);
    this.maybeGrant();
  }

  /** @internal */
  onEnd(): void {
    if (this.remoteEnded) throw new ProtocolError(`通道 ${this.id} 收到第二个 END`);
    this.remoteEnded = true;
    this.push(null);
  }

  /** @internal */
  onRst(reason: string): void {
    this.rstReceived = true;
    this.destroy(new ChannelResetError(reason));
  }

  /** @internal 给出去没用完的额度 + 收到没读走的。 */
  outstanding(): number {
    return this.remoteEnded ? this.readableLength : this.peerCredit + this.readableLength;
  }

  override _read(): void {
    this.maybeGrant();
    this.mux.retryStarved();
  }

  /**
   * 读走数据之后补额度。不能只靠 `_read`：`_read` 调过一次以后，要等下一次 push 才会再调，
   * 我们又只在补了额度以后才有下一次 push，只靠它会卡死。流动模式（'data'、pipe）里 Node 也是经 read() 取数据。
   */
  override read(size?: number): Buffer | null {
    const v = super.read(size) as Buffer | null;
    if (v !== null) {
      this.maybeGrant();
      this.mux.retryStarved();
    }
    return v;
  }

  /**
   * @internal 读走了多少就补多少额度，攒到四分之一窗口再发 WIN。
   * 不到四分之一时对方手里还有四分之三以上的额度，不会卡住。
   */
  maybeGrant(): void {
    if (this.remoteEnded || this.destroyed || this.mux.closed) return;
    const g = this.window - this.peerCredit - this.readableLength;
    if (g < this.window / 4 || g <= 0) return;
    if (!this.mux.mayGrant(this, g)) return;
    this.peerCredit += g;
    const p = Buffer.alloc(WIN_PAYLOAD_BYTES);
    p.writeUInt32BE(g, 0);
    this.mux.sendControl(encodeFrame(FrameType.WIN, this.id, p));
  }

  // ---- 关 ----

  private sendRst(reason: string): void {
    if (this.mux.closed) return;
    this.mux.sendControl(encodeFrame(FrameType.RST, this.id, Buffer.from(JSON.stringify({ reason: reason.slice(0, 1024) }), "utf8")));
  }

  override _destroy(err: Error | null, cb: (err?: Error | null) => void): void {
    const clean = this.endSent && this.remoteEnded;
    if (!clean && !this.rstReceived && this.isEstablished && !this.mux.closed) {
      this.sendRst(this.resetReason ?? err?.message ?? "关闭");
    }
    const p = this.pending;
    this.pending = null;
    const f = this.finalCb;
    this.finalCb = null;
    const e = err ?? new Error("通道已关闭");
    p?.cb(e);
    f?.(e);
    this.mux.retire(this);
    cb(err);
  }
}
