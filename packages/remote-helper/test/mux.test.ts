// SPDX-License-Identifier: GPL-3.0-or-later
import { once } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type Channel,
  type CloseReason,
  ConnectionClosedError,
  encodeFrame,
  FrameDecoder,
  FrameType,
  HEARTBEAT,
  LIMITS,
  Mux,
  RemoteOpError,
  RpcClient,
  RpcServer,
} from "../src/protocol/index.ts";
import { handshake, helperHello, localHello, pair, tick } from "./fixtures.ts";

const json = (v: unknown): Buffer => Buffer.from(JSON.stringify(v));
const closeOf = (m: Mux): Promise<CloseReason> => once(m, "close").then(([r]) => r as CloseReason);

afterEach(() => {
  vi.useRealTimers();
});

describe("握手", () => {
  it("本机先发，助手回；两边 ready", async () => {
    const p = pair();
    const helperGot = once(p.helper, "hello");
    await handshake(p);
    expect((await helperGot)[0]).toEqual(localHello());
    expect(p.local.ready && p.helper.ready).toBe(true);
  });

  it("助手不能在收到本机 HELLO 之前发 HELLO", () => {
    const p = pair();
    expect(() => p.helper.sendHello(helperHello())).toThrow();
  });

  it("助手在 HELLO 之前收到别的帧：协议错误", async () => {
    const p = pair();
    const c = closeOf(p.helper);
    p.l2h.write(encodeFrame(FrameType.PING, 0, Buffer.alloc(8)));
    expect((await c).kind).toBe("protocol");
  });

  it("助手在回 HELLO 之前收到 REQ：协议错误；PING 可以", async () => {
    const p = pair();
    const h = once(p.helper, "hello");
    p.local.sendHello(localHello());
    await h;
    const pong = once(p.local, "pong");
    p.l2h.write(encodeFrame(FrameType.PING, 0, Buffer.alloc(8)));
    await pong;
    const c = closeOf(p.helper);
    p.l2h.write(encodeFrame(FrameType.REQ, 0, json({ id: 1, op: "facts.refresh", params: {} })));
    expect((await c).kind).toBe("protocol");
  });

  it("助手的 HELLO 校验不过：本机按协议错误断开", async () => {
    const p = pair();
    p.local.sendHello(localHello());
    const c = closeOf(p.local);
    p.h2l.write(encodeFrame(FrameType.HELLO, 0, json({ ...helperHello(), forwardPort: 22 })));
    const r = await c;
    expect(r).toMatchObject({ kind: "protocol" });
    expect(p.logs.join("\n")).toMatch(/服务器违反协议.*forwardPort/);
  });

  it("第二个 HELLO：协议错误", async () => {
    const p = pair();
    await handshake(p);
    const c = closeOf(p.local);
    p.h2l.write(encodeFrame(FrameType.HELLO, 0, json(helperHello())));
    expect((await c).kind).toBe("protocol");
  });
});

describe("方向和编号", () => {
  it.each([
    ["助手发 REQ", FrameType.REQ, { id: 1, op: "facts.refresh", params: {} }],
    ["助手发 PING", FrameType.PING, null],
  ])("%s：本机断开", async (_n, type, body) => {
    const p = pair();
    await handshake(p);
    const c = closeOf(p.local);
    p.h2l.write(encodeFrame(type, 0, body === null ? Buffer.alloc(8) : json(body)));
    expect((await c).kind).toBe("protocol");
  });

  it("RES 编号对不上没回的请求：本机断开，没回的请求都收到 ConnectionClosedError", async () => {
    const p = pair();
    await handshake(p);
    const rpc = new RpcClient(p.local);
    const pending = rpc.request("facts.refresh", {});
    const c = closeOf(p.local);
    p.h2l.write(encodeFrame(FrameType.RES, 0, json({ id: 99, ok: true, result: null })));
    expect((await c).kind).toBe("protocol");
    await expect(pending).rejects.toBeInstanceOf(ConnectionClosedError);
  });

  it("同一个编号回两次：第二次对不上", async () => {
    const p = pair();
    await handshake(p);
    const rpc = new RpcClient(p.local);
    const first = rpc.request("facts.refresh", {});
    p.h2l.write(encodeFrame(FrameType.RES, 0, json({ id: 1, ok: true, result: [] })));
    await expect(first).resolves.toEqual([]);
    const c = closeOf(p.local);
    p.h2l.write(encodeFrame(FrameType.RES, 0, json({ id: 1, ok: true, result: [] })));
    expect((await c).kind).toBe("protocol");
  });

  it("RES 不是 JSON、EVT 校验不过：断开", async () => {
    for (const frame of [encodeFrame(FrameType.RES, 0, Buffer.from("{nope")), encodeFrame(FrameType.EVT, 0, json({ event: 1 }))]) {
      const p = pair();
      await handshake(p);
      const c = closeOf(p.local);
      p.h2l.write(frame);
      expect((await c).kind).toBe("protocol");
    }
  });

  it("助手收到的 REQ 编号不递增：断开", async () => {
    const p = pair();
    await handshake(p);
    new RpcServer(p.helper, { "facts.refresh": async () => [] });
    p.l2h.write(encodeFrame(FrameType.REQ, 0, json({ id: 5, op: "facts.refresh", params: {} })));
    await tick();
    const c = closeOf(p.helper);
    p.l2h.write(encodeFrame(FrameType.REQ, 0, json({ id: 5, op: "facts.refresh", params: {} })));
    expect((await c).kind).toBe("protocol");
  });
});

describe("请求和回复", () => {
  it("成功、失败、不支持的 op、参数不合格", async () => {
    const p = pair();
    await handshake(p);
    new RpcServer(p.helper, {
      "facts.refresh": async () => [{ processId: "prc_1" }],
      "hostEnv.view": async () => {
        throw new Error("没有这个文件");
      },
    });
    const rpc = new RpcClient(p.local);
    await expect(rpc.request("facts.refresh", {})).resolves.toEqual([{ processId: "prc_1" }]);
    const env = { agentId: "agt_1", environmentGeneration: 1 };
    await expect(rpc.request("hostEnv.view", env)).rejects.toMatchObject({ code: "failed", message: "没有这个文件" });
    await expect(rpc.request("hostEnv.clean", env)).rejects.toMatchObject({ code: "unsupported_op" });
    await expect(rpc.request("cancel", { id: "x" })).rejects.toMatchObject({ code: "bad_params" });
    expect(p.local.closed).toBe(false);
  });

  it("取消：处理函数拿到 abort，本机立刻 reject，晚到的 RES 收下丢掉", async () => {
    const p = pair();
    await handshake(p);
    let aborted = false;
    new RpcServer(p.helper, {
      "claude.installSdk": (_params, ctx) =>
        new Promise((_res, rej) => {
          ctx.signal.addEventListener("abort", () => {
            aborted = true;
            rej(new Error("停了"));
          });
        }),
    });
    const rpc = new RpcClient(p.local);
    const ac = new AbortController();
    const r = rpc.request("claude.installSdk", {}, { signal: ac.signal });
    await tick();
    ac.abort(new Error("你点了取消"));
    await expect(r).rejects.toThrow("你点了取消");
    await tick(20);
    expect(aborted).toBe(true);
    expect(rpc.inflight).toBe(0);
    expect(p.local.closed).toBe(false);
  });

  it("结果超过控制 JSON 上限：回 result_too_large，不发超限的帧", async () => {
    const p = pair();
    await handshake(p);
    new RpcServer(p.helper, { "claude.installSdk": async () => "x".repeat(LIMITS.maxControlJson) });
    const rpc = new RpcClient(p.local);
    await expect(rpc.request("claude.installSdk", {})).rejects.toBeInstanceOf(RemoteOpError);
    await expect(rpc.request("claude.installSdk", {})).rejects.toMatchObject({ code: "result_too_large" });
  });

  it("cancel 的结果不合 schema：本机断开（助手不可信）", async () => {
    const p = pair();
    await handshake(p);
    const rpc = new RpcClient(p.local);
    const r = rpc.request("cancel", { id: 1 });
    const c = closeOf(p.local);
    p.h2l.write(encodeFrame(FrameType.RES, 0, json({ id: 1, ok: true, result: { cancelled: "yes" } })));
    await expect(r).rejects.toThrow(/校验不过/);
    expect((await c).kind).toBe("protocol");
  });

  it("事件：助手发、本机收到", async () => {
    const p = pair();
    await handshake(p);
    const srv = new RpcServer(p.helper, {});
    const got = once(p.local, "evt");
    srv.emitEvent({ event: "proc.exited", processId: "prc_1", code: 0 });
    expect((await got)[0]).toEqual({ event: "proc.exited", processId: "prc_1", code: 0 });
  });
});

describe("通道", () => {
  async function procChannel() {
    const p = pair();
    await handshake(p);
    const lc = p.local.openChannel();
    const hc = p.helper.acceptChannel(lc.id);
    lc.establish();
    return { p, lc, hc };
  }

  it("本机分配奇数，助手分配偶数", async () => {
    const p = pair();
    await handshake(p);
    expect([p.local.openChannel().id, p.local.openChannel().id]).toEqual([1, 3]);
    const opened = once(p.local, "open");
    const ing = p.helper.openIngress();
    expect(ing.id).toBe(2);
    expect(((await opened)[0] as { id: number }).id).toBe(2);
    expect(() => p.helper.acceptChannel(2)).toThrow(/奇数/);
  });

  it("两个方向传数据、END 半关闭、两头都 END 后通道收掉", async () => {
    const { p, lc, hc } = await procChannel();
    const fromHelper: Buffer[] = [];
    lc.on("data", (b: Buffer) => fromHelper.push(b));
    const fromLocal: Buffer[] = [];
    hc.on("data", (b: Buffer) => fromLocal.push(b));
    lc.end(Buffer.from("stdin 数据"));
    await once(hc, "end");
    expect(Buffer.concat(fromLocal).toString()).toBe("stdin 数据");
    hc.end(Buffer.from("stdout 数据"));
    await once(lc, "end");
    expect(Buffer.concat(fromHelper).toString()).toBe("stdout 数据");
    await tick();
    expect(p.local.channelCount.proc).toBe(0);
    expect(p.helper.channelCount.proc).toBe(0);
  });

  it("establish 之前本机不往通道发数据", async () => {
    const p = pair();
    await handshake(p);
    const lc = p.local.openChannel();
    lc.write(Buffer.from("早了"));
    await tick();
    // 助手还没接这个通道：要是发了，助手会按"没开过的通道"断开
    expect(p.helper.closed).toBe(false);
    const hc = p.helper.acceptChannel(lc.id);
    const got = once(hc, "data");
    lc.establish();
    expect(((await got)[0] as Buffer).toString()).toBe("早了");
  });

  it("RST：对方的通道以 ChannelResetError 销毁；之后到的帧丢掉", async () => {
    const { p, lc, hc } = await procChannel();
    const err = new Promise((r) => hc.once("error", r));
    lc.reset("本机不要了");
    expect(await err).toMatchObject({ name: "ChannelResetError", reason: "本机不要了" });
    hc.write(Buffer.from("晚到的")); // hc 已经销毁了，写不出去；直接往线上塞一帧
    p.h2l.write(encodeFrame(FrameType.DATA, lc.id, Buffer.from("晚到的")));
    await tick();
    expect(p.local.closed).toBe(false);
  });

  it("没开过的通道来数据：协议错误", async () => {
    const p = pair();
    await handshake(p);
    const c = closeOf(p.local);
    p.h2l.write(encodeFrame(FrameType.DATA, 7, Buffer.from("x")));
    expect((await c).kind).toBe("protocol");
  });

  it("END 之后又来 DATA：协议错误", async () => {
    const { p, lc } = await procChannel();
    lc.resume();
    const c = closeOf(p.local);
    p.h2l.write(encodeFrame(FrameType.END, lc.id));
    p.h2l.write(encodeFrame(FrameType.DATA, lc.id, Buffer.from("x")));
    expect((await c).kind).toBe("protocol");
  });

  it("进程通道 256 个、转发通道 32 个封顶；助手多开转发通道本机按超限断开", async () => {
    const p = pair();
    await handshake(p);
    for (let i = 0; i < LIMITS.maxProcChannels; i++) p.local.openChannel();
    expect(() => p.local.openChannel()).toThrow(/上限/);
    for (let i = 0; i < LIMITS.maxIngressChannels; i++) p.helper.openIngress();
    expect(() => p.helper.openIngress()).toThrow(/上限/);
    await tick();
    expect(p.local.channelCount.ingress).toBe(32);
    const c = closeOf(p.local);
    p.h2l.write(encodeFrame(FrameType.OPEN, 1000, json({ kind: "ingress" })));
    const r = await c;
    expect(r).toMatchObject({ kind: "protocol", limit: true });
    expect(p.logs.join("\n")).toMatch(/服务器发来的数据超限/);
  });

  it("转发通道满 32 个时，两头都 END 过的不算：对方的 END 和下一个 OPEN 并成一块到达不判超限", async () => {
    const p = pair();
    await handshake(p);
    const locals: Channel[] = [];
    p.local.on("open", (ch: Channel) => locals.push(ch));
    const helpers: Channel[] = [];
    for (let i = 0; i < LIMITS.maxIngressChannels; i++) helpers.push(p.helper.openIngress());
    await tick();
    expect(locals).toHaveLength(32);
    const [lc] = locals as [Channel];
    lc.resume();
    (helpers[0] as Channel).resume();
    // 本机先 END（比如回了 Connection: close 的响应）；助手收到后自己也 END，马上收掉，接着开下一个
    lc.end();
    await once(helpers[0] as Channel, "end");
    const opened = once(p.local, "open");
    p.h2l.write(Buffer.concat([encodeFrame(FrameType.END, lc.id), encodeFrame(FrameType.OPEN, 66, json({ kind: "ingress" }))]));
    const first = await Promise.race([opened.then(([ch]) => ch as Channel), closeOf(p.local)]);
    expect(first).toMatchObject({ id: 66 });
    expect(p.local.closed).toBe(false);
    await tick();
    expect(p.local.channelCount.ingress).toBe(32);
    // 真的多开一个（没有 END 过的可以让）照样按超限断开
    const c = closeOf(p.local);
    p.h2l.write(encodeFrame(FrameType.OPEN, 68, json({ kind: "ingress" })));
    expect(await c).toMatchObject({ kind: "protocol", limit: true });
  });

  it("助手用真的 Mux：放掉一个转发通道马上开新的，本机不断开", async () => {
    const p = pair();
    await handshake(p);
    const locals: Channel[] = [];
    p.local.on("open", (ch: Channel) => {
      ch.resume();
      locals.push(ch);
    });
    const helpers: Channel[] = [];
    for (let i = 0; i < LIMITS.maxIngressChannels; i++) helpers.push(p.helper.openIngress());
    await tick();
    for (let round = 0; round < 8; round++) {
      const lc = locals.shift() as Channel;
      const hc = helpers.shift() as Channel;
      hc.resume();
      lc.end();
      await once(hc, "end");
      hc.end();
      // 助手这头两头都 END 了：不等 retire 就能开下一个
      helpers.push(p.helper.openIngress());
      await tick(1);
    }
    await tick();
    expect(p.local.closed || p.helper.closed).toBe(false);
    expect(p.local.channelCount.ingress).toBe(32);
  });

  it("进程通道满 256 个时，助手那头两头都 END 过的不算：END 和下一个 proc.spawn 并成一块到达也接得下", async () => {
    const p = pair();
    await handshake(p);
    const pairs: { lc: Channel; hc: Channel }[] = [];
    for (let i = 0; i < LIMITS.maxProcChannels; i++) {
      const lc = p.local.openChannel();
      const hc = p.helper.acceptChannel(lc.id);
      lc.establish();
      pairs.push({ lc, hc });
    }
    const { lc, hc } = pairs[0] as { lc: Channel; hc: Channel };
    lc.resume();
    hc.resume();
    hc.end();
    await once(lc, "end");
    // 本机两头都 END 了：马上能开下一个；助手在收到本机 END 的同一刻（还没 retire）接下它
    lc.end();
    const next = p.local.openChannel();
    await new Promise<void>((resolve, reject) => {
      hc.once("end", () => {
        try {
          p.helper.acceptChannel(next.id);
          resolve();
        } catch (e) {
          reject(e);
        }
      });
    });
    expect(p.helper.closed).toBe(false);
  });

  it("连接断了：通道都以 ConnectionClosedError 销毁", async () => {
    const { p, lc, hc } = await procChannel();
    const e1 = new Promise((r) => lc.once("error", r));
    const e2 = new Promise((r) => hc.once("error", r));
    p.h2l.end();
    expect(await e1).toBeInstanceOf(ConnectionClosedError);
    expect((p.local.reason as CloseReason).kind).toBe("eof");
    p.l2h.end();
    expect(await e2).toBeInstanceOf(ConnectionClosedError);
  });
});

describe("流量控制", () => {
  it("慢读不丢数据，收方缓冲不超过窗口，发方被背压拖住", async () => {
    const p = pair();
    await handshake(p);
    const lc = p.local.openChannel();
    const hc = p.helper.acceptChannel(lc.id);
    lc.establish();
    const total = 3 * 1024 * 1024;
    const src = Buffer.alloc(total);
    for (let i = 0; i < total; i++) src[i] = (i * 31 + 7) & 0xff;
    let written = false;
    hc.end(src, () => (written = true));
    // 本机不读：发出去的不超过一个窗口，写的回调不回
    await tick(30);
    expect(lc.readableLength).toBeLessThanOrEqual(LIMITS.initialWindow);
    expect(written).toBe(false);
    // 慢慢读：每次读一小块，隔一会儿再读
    const got: Buffer[] = [];
    let maxBuffered = 0;
    let i = 0;
    for await (const b of lc) {
      maxBuffered = Math.max(maxBuffered, lc.readableLength);
      got.push(b as Buffer);
      if (++i % 8 === 0) await tick(1);
    }
    expect(Buffer.concat(got).equals(src)).toBe(true);
    expect(maxBuffered).toBeLessThanOrEqual(LIMITS.initialWindow);
    expect(p.local.closed || p.helper.closed).toBe(false);
  });

  it("超过额度的 DATA：协议错误（超限）", async () => {
    const p = pair();
    await handshake(p);
    const lc = p.local.openChannel();
    const c = closeOf(p.local);
    const chunk = Buffer.alloc(LIMITS.maxDataFrame);
    for (let i = 0; i <= LIMITS.initialWindow / LIMITS.maxDataFrame; i++) p.h2l.write(encodeFrame(FrameType.DATA, lc.id, chunk));
    expect(await c).toMatchObject({ kind: "protocol", limit: true });
  });

  it("WIN 是 0、额度加爆：协议错误", async () => {
    for (const n of [0, 0xffff_ffff]) {
      const p = pair();
      await handshake(p);
      const lc = p.local.openChannel();
      const c = closeOf(p.local);
      const b = Buffer.alloc(4);
      b.writeUInt32BE(n);
      p.h2l.write(encodeFrame(FrameType.WIN, lc.id, b));
      expect((await c).kind).toBe("protocol");
    }
  });
});

/** 一个能卡住的输出：hold 时写进来的都不回调，release 后一次放完。记下写出的顺序。 */
class GateWritable extends Writable {
  held: (() => void)[] = [];
  hold = false;
  readonly frames = new FrameDecoder(LIMITS);
  readonly order: number[] = [];
  constructor() {
    super({ highWaterMark: 16 * 1024 });
  }
  override _write(chunk: Buffer, _e: BufferEncoding, cb: () => void): void {
    for (const f of this.frames.push(chunk)) this.order.push(f.type);
    if (this.hold) this.held.push(cb);
    else cb();
  }
  release(): void {
    this.hold = false;
    const h = this.held;
    this.held = [];
    for (const cb of h) cb();
  }
}

describe("控制帧优先", () => {
  it("DATA 排满时，后来的 PONG、RES 插到排队的 DATA 前面", async () => {
    const l2h = new PassThrough();
    const out = new GateWritable();
    const helper = new Mux({ role: "helper", input: l2h, output: out, heartbeat: null });
    // 手工扮本机：发 HELLO
    const h = once(helper, "hello");
    l2h.write(encodeFrame(FrameType.HELLO, 0, json(localHello())));
    await h;
    helper.sendHello(helperHello());
    const ch = helper.acceptChannel(1);
    out.hold = true;
    ch.write(Buffer.alloc(LIMITS.initialWindow)); // 4 帧 DATA，第 1 帧就把输出塞满
    await tick();
    const before = out.order.length;
    // 输出卡着时来了 PING，和一个请求的回复
    l2h.write(encodeFrame(FrameType.PING, 0, Buffer.alloc(8)));
    await tick();
    helper.sendRes({ id: 1, ok: true, result: null });
    out.release();
    await tick();
    const after = out.order.slice(before);
    expect(after.slice(0, 2)).toEqual([FrameType.PONG, FrameType.RES]);
    expect(after.slice(2).every((t) => t === FrameType.DATA)).toBe(true);
    expect(out.order.filter((t) => t === FrameType.DATA)).toHaveLength(4);
    helper.close();
  });
});

describe("心跳", () => {
  it("本机每 15 秒发 PING；助手一直回就不断", async () => {
    vi.useFakeTimers();
    const p = pair({ localHeartbeat: { pingIntervalMs: HEARTBEAT.pingIntervalMs, idleTimeoutMs: HEARTBEAT.localIdleMs }, helperHeartbeat: { pingIntervalMs: null, idleTimeoutMs: HEARTBEAT.helperIdleMs } });
    await handshake(p);
    let pongs = 0;
    p.local.on("pong", () => pongs++);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(pongs).toBe(20);
    expect(p.local.closed || p.helper.closed).toBe(false);
    p.local.close();
    p.helper.close();
  });

  it("本机 45 秒没收到任何东西：idle_timeout", async () => {
    vi.useFakeTimers();
    const p = pair({ localHeartbeat: { pingIntervalMs: HEARTBEAT.pingIntervalMs, idleTimeoutMs: HEARTBEAT.localIdleMs } });
    await handshake(p);
    p.helper.close(); // 助手不再回 PONG
    await vi.advanceTimersByTimeAsync(HEARTBEAT.localIdleMs - 1);
    expect(p.local.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(p.local.reason).toEqual({ kind: "idle_timeout", idleMs: HEARTBEAT.localIdleMs });
  });

  it("助手 90 秒没收到任何东西：idle_timeout；收到数据就续上", async () => {
    vi.useFakeTimers();
    const p = pair({ helperHeartbeat: { pingIntervalMs: null, idleTimeoutMs: HEARTBEAT.helperIdleMs } });
    await handshake(p);
    await vi.advanceTimersByTimeAsync(80_000);
    p.local.sendPing();
    await vi.advanceTimersByTimeAsync(80_000);
    expect(p.helper.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(10_001);
    expect(p.helper.reason).toEqual({ kind: "idle_timeout", idleMs: HEARTBEAT.helperIdleMs });
    p.local.close();
  });
});

describe("总缓冲", () => {
  const small = { ...LIMITS, initialWindow: 1024, maxDataFrame: 256, maxTotalBuffer: 2048 };

  function smallPair() {
    const l2h = new PassThrough();
    const h2l = new PassThrough();
    const local = new Mux({ role: "local", input: h2l, output: l2h, heartbeat: null, limits: small });
    const helper = new Mux({ role: "helper", input: l2h, output: h2l, heartbeat: null, limits: small });
    return { local, helper, l2h, h2l, logs: [] as string[] };
  }

  it("合计快超时先不补额度，别的通道读走以后补上，数据一个不丢", async () => {
    const p = smallPair();
    await handshake(p);
    const chans = [0, 1, 2].map(() => {
      const lc = p.local.openChannel();
      const hc = p.helper.acceptChannel(lc.id);
      lc.establish();
      return { lc, hc, data: Buffer.alloc(8192, lc.id) };
    });
    for (const c of chans) c.hc.end(c.data);
    await tick(20);
    // 谁都不读：每个通道收到的不超过初始额度
    for (const c of chans) expect(c.lc.readableLength).toBeLessThanOrEqual(1024);
    const results = await Promise.all(
      chans.map(async (c) => {
        const got: Buffer[] = [];
        for await (const b of c.lc) {
          got.push(b as Buffer);
          await tick(1);
        }
        return Buffer.concat(got).equals(c.data);
      }),
    );
    expect(results).toEqual([true, true, true]);
    expect(p.local.closed || p.helper.closed).toBe(false);
  });

  it("写出队列里的控制帧超过总缓冲（对方不读）：send_overflow", async () => {
    const l2h = new PassThrough();
    const out = new GateWritable();
    const helper = new Mux({ role: "helper", input: l2h, output: out, heartbeat: null, limits: small });
    const h = once(helper, "hello");
    l2h.write(encodeFrame(FrameType.HELLO, 0, json(localHello({ limits: small }))));
    await h;
    helper.sendHello(helperHello());
    out.hold = true;
    for (let i = 0; i < 1000 && !helper.closed; i++) helper.sendEvt({ event: "clone.progress", text: "x".repeat(100) });
    expect(helper.reason?.kind).toBe("send_overflow");
  });
});
