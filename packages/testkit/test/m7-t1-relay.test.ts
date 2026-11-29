// SPDX-License-Identifier: GPL-3.0-or-later
// 故障注入那一层（fake-remote/relay.ts）的单测：用内存流，不起进程。
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { buildFrame, frameHeader } from "../src/fake-remote.ts";
import { Lane, type LaneFrame, win32Mangled } from "../src/fake-remote/relay.ts";

const tick = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms));

function lane(o: { dir?: "up" | "down"; framed?: boolean; onIntercept?: (id: string, f: LaneFrame) => void; inspect?: (f: LaneFrame) => void } = {}) {
  const source = new PassThrough();
  const sink = new PassThrough();
  const got: Buffer[] = [];
  let ended = false;
  sink.on("data", (b: Buffer) => got.push(b));
  sink.on("end", () => (ended = true));
  const l = new Lane({ dir: o.dir ?? "down", source, sink, framed: o.framed ?? false, ...(o.onIntercept ? { onIntercept: o.onIntercept } : {}), ...(o.inspect ? { inspect: o.inspect } : {}) });
  return { l, source, out: () => Buffer.concat(got), ended: () => ended };
}

const BANNER = "OPENDOTS-HELPER/1 fedcba9876543210\n";

describe("按字节", () => {
  it("原样转发；来源结束后写出端也结束", async () => {
    const t = lane();
    t.source.write("hello ");
    t.source.end("world");
    await tick();
    expect(t.out().toString()).toBe("hello world");
    expect(t.ended()).toBe(true);
  });

  it("丢掉接下来的 n 个字节", async () => {
    const t = lane();
    t.l.apply({ kind: "drop", bytes: 3 });
    t.source.write("abcdef");
    await tick();
    expect(t.out().toString()).toBe("def");
  });

  it("从现在起第 offset 个字节异或", async () => {
    const t = lane();
    t.source.write("ab");
    await tick();
    t.l.apply({ kind: "corrupt", offset: 1, xor: 0x20 });
    t.source.write("cdef");
    await tick();
    expect(t.out().toString()).toBe("abcDef");
  });

  it("卡住时扣着，放开后按顺序写出；discard 时扔掉", async () => {
    const t = lane();
    t.l.apply({ kind: "stall" });
    t.source.write("123");
    await tick();
    expect(t.out().length).toBe(0);
    t.l.apply({ kind: "resume" });
    t.source.write("4");
    await tick();
    expect(t.out().toString()).toBe("1234");
    t.l.apply({ kind: "stall" });
    t.source.write("lost");
    await tick();
    t.l.apply({ kind: "resume", discard: true });
    t.source.write("5");
    await tick();
    expect(t.out().toString()).toBe("12345");
  });

  it("卡住时来源结束：放开以后才结束写出端", async () => {
    const t = lane();
    t.l.apply({ kind: "stall" });
    t.source.end("x");
    await tick();
    expect(t.ended()).toBe(false);
    t.l.apply({ kind: "resume" });
    await tick();
    expect(t.out().toString()).toBe("x");
    expect(t.ended()).toBe(true);
  });

  it("卡住扣多了就不再读来源（背压传回去）", async () => {
    const t = lane();
    t.l.apply({ kind: "stall" });
    t.source.write(Buffer.alloc(2 * 1024 * 1024));
    await tick();
    expect(t.source.isPaused()).toBe(true);
    t.l.apply({ kind: "resume" });
    await tick(20);
    expect(t.source.isPaused()).toBe(false);
  });

  it("半关：写出端结束，后面的都扔掉", async () => {
    const t = lane();
    t.source.write("a");
    await tick();
    t.l.apply({ kind: "halfClose" });
    t.source.write("b");
    await tick();
    expect(t.out().toString()).toBe("a");
    expect(t.ended()).toBe(true);
  });
});

describe("按帧（主连接）", () => {
  it("down：握手行之前的文字原样转发，握手行之后按帧拆；inspect 每帧一次", async () => {
    const frames: number[] = [];
    const t = lane({ framed: true, inspect: (f) => frames.push(f.type) });
    const ping = buildFrame("PING", 0, Buffer.alloc(8));
    const hello = buildFrame("HELLO", 0, { a: 1 });
    t.source.write(`motd 里的 OPENDOTS-HELPER/1 不在行首\n${BANNER.slice(0, 5)}`);
    t.source.write(BANNER.slice(5));
    t.source.write(Buffer.concat([hello, ping.subarray(0, 4)]));
    await tick();
    expect(frames).toHaveLength(1);
    t.source.write(ping.subarray(4));
    await tick();
    expect(frames).toHaveLength(2);
    expect(t.out().toString("utf8").startsWith("motd 里的 OPENDOTS-HELPER/1 不在行首\nOPENDOTS-HELPER/1 ")).toBe(true);
    expect(t.out().subarray(-ping.length).equals(ping)).toBe(true);
  });

  it("up：第一行（OPENDOTS-START）之后按帧拆", async () => {
    const frames: LaneFrame[] = [];
    const t = lane({ dir: "up", framed: true, inspect: (f) => frames.push(f) });
    t.source.write(Buffer.concat([Buffer.from("OPENDOTS-START/1 a b c d\n"), buildFrame("HELLO", 0, { x: 1 })]));
    await tick();
    expect(frames.map((f) => f.type)).toEqual([1]);
  });

  it("扣下一帧交给测试：换成别的字节；后面的帧在它之后", async () => {
    let held: { id: string; f: LaneFrame } | null = null;
    const t = lane({ dir: "up", framed: true, onIntercept: (id, f) => (held = { id, f }) });
    t.source.write("START\n");
    t.l.apply({ kind: "intercept", id: "i1", frameType: "REQ" });
    const ping = buildFrame("PING", 0, Buffer.alloc(8));
    const req = buildFrame("REQ", 0, { id: 1, op: "proc.list", params: {} });
    t.source.write(Buffer.concat([ping, req, ping]));
    await tick();
    expect(held).not.toBeNull();
    expect(t.out().toString("latin1")).toBe(`START\n${ping.toString("latin1")}`);
    // 等着的时候插的字节排在扣下的帧前面
    t.l.apply({ kind: "inject", data: Buffer.from("INJ").toString("base64") });
    await tick();
    t.l.release("i1", Buffer.from("NEW").toString("base64"));
    await tick();
    expect(t.out().toString("latin1")).toBe(`START\n${ping.toString("latin1")}INJNEW${ping.toString("latin1")}`);
  });

  it("扣下的帧扔掉（release null）", async () => {
    const t = lane({ framed: true, onIntercept: (id) => queueMicrotask(() => t.l.release(id, null)) });
    t.source.write(BANNER);
    t.l.apply({ kind: "intercept", id: "x", frameType: null });
    const a = buildFrame("PING", 0, Buffer.alloc(8, 1));
    const b = buildFrame("PING", 0, Buffer.alloc(8, 2));
    t.source.write(Buffer.concat([a, b]));
    await tick();
    expect(t.out().toString("latin1")).toBe(BANNER + b.toString("latin1"));
  });

  it("插字节在帧和帧之间：半帧到了不插在中间", async () => {
    const t = lane({ framed: true });
    t.source.write(BANNER);
    const f = buildFrame("PING", 0, Buffer.alloc(8, 7));
    t.source.write(f.subarray(0, 5));
    await tick();
    t.l.apply({ kind: "inject", data: frameHeader("DATA", 1, 10_000_000).toString("base64") });
    t.source.write(f.subarray(5));
    await tick();
    const out = t.out();
    expect(out.subarray(BANNER.length, BANNER.length + 9).equals(frameHeader("DATA", 1, 10_000_000))).toBe(true);
    expect(out.subarray(BANNER.length + 9).equals(f)).toBe(true);
  });

  it("帧头报的长度离谱：不再拆，后面按字节转发", async () => {
    const frames: number[] = [];
    const t = lane({ framed: true, inspect: (f) => frames.push(f.type) });
    t.source.write(BANNER);
    t.source.write(Buffer.concat([frameHeader("DATA", 1, 0xffff_fff0), Buffer.from("tail")]));
    await tick();
    expect(frames).toEqual([]);
    expect(t.out().subarray(BANNER.length + 9).toString()).toBe("tail");
  });
});

describe("win32Mangled（Windows 模拟）", () => {
  const home = "/tmp/opendots-test-tmp-AbC/odr-remote-xyz";
  it("正常的 posix 路径不报", () => {
    expect(win32Mangled({ cwd: `${home}/.opendots-remote/clients/a/worktrees/p/w`, args: ["-C", home] }, home)).toEqual([]);
  });
  it("反斜杠、盘符的写法都报，带上字段路径", () => {
    const r = win32Mangled({ params: { cwd: home.replaceAll("/", "\\"), list: ["ok", `C:${home}/x`, `${home}\\x`] } }, home);
    expect(r).toHaveLength(3);
    expect(r[0]).toContain("params.cwd");
    expect(r[1]).toContain("params.list[1]");
  });
});
