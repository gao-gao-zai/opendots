// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { BannerScanner, encodeFrame, FrameDecoder, FrameType, HEADER_BYTES, LIMITS, ProtocolError } from "../src/protocol/index.ts";
import { NONCE } from "./fixtures.ts";

const json = (v: unknown): Buffer => Buffer.from(JSON.stringify(v));

describe("帧编解码", () => {
  it("编出来的帧头是 [u32 长度][u8 类型][u32 通道]，大端", () => {
    const f = encodeFrame(FrameType.DATA, 0x01020304, Buffer.from("ab"));
    expect([...f.subarray(0, HEADER_BYTES)]).toEqual([0, 0, 0, 2, FrameType.DATA, 1, 2, 3, 4]);
    expect(f.subarray(HEADER_BYTES).toString()).toBe("ab");
  });

  it("一个字节一个字节喂也拼得出来，多帧粘在一起也拆得开", () => {
    const frames = [
      encodeFrame(FrameType.HELLO, 0, json({ a: 1 })),
      encodeFrame(FrameType.DATA, 3, Buffer.alloc(1000, 7)),
      encodeFrame(FrameType.END, 3),
      encodeFrame(FrameType.WIN, 3, Buffer.from([0, 1, 0, 0])),
    ];
    const all = Buffer.concat(frames);
    const d = new FrameDecoder(LIMITS);
    const out = [];
    for (const b of all) out.push(...d.push(Buffer.from([b])));
    expect(out.map((f) => [f.type, f.channel, f.payload.length])).toEqual([
      [FrameType.HELLO, 0, 7],
      [FrameType.DATA, 3, 1000],
      [FrameType.END, 3, 0],
      [FrameType.WIN, 3, 4],
    ]);
    expect(d.buffered).toBe(0);
    const d2 = new FrameDecoder(LIMITS);
    expect(d2.push(all)).toHaveLength(4);
  });

  it("DATA 超过 64 KiB：帧头一到就报超限，不等内容", () => {
    const head = encodeFrame(FrameType.DATA, 1, Buffer.alloc(0));
    head.writeUInt32BE(LIMITS.maxDataFrame + 1, 0);
    const d = new FrameDecoder(LIMITS);
    let err: unknown;
    try {
      d.push(head);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ProtocolError);
    expect((err as ProtocolError).limit).toBe(true);
    // 出过错就不能再用
    expect(() => d.push(Buffer.alloc(1))).toThrow(ProtocolError);
  });

  it("控制 JSON 超过 1 MiB 报超限；64 KiB 整的 DATA 和 1 MiB 整的 JSON 可以", () => {
    const d = new FrameDecoder(LIMITS);
    expect(d.push(encodeFrame(FrameType.DATA, 1, Buffer.alloc(LIMITS.maxDataFrame)))).toHaveLength(1);
    expect(d.push(encodeFrame(FrameType.REQ, 0, Buffer.alloc(LIMITS.maxControlJson, 0x20)))).toHaveLength(1);
    const head = encodeFrame(FrameType.RES, 0, Buffer.alloc(0));
    head.writeUInt32BE(LIMITS.maxControlJson + 1, 0);
    expect(() => new FrameDecoder(LIMITS).push(head)).toThrow(/超过/);
  });

  it.each([
    ["不认识的类型", encodeFrame(99 as never, 0, Buffer.alloc(1))],
    ["REQ 不在通道 0", encodeFrame(FrameType.REQ, 1, json({}))],
    ["DATA 在通道 0", encodeFrame(FrameType.DATA, 0, Buffer.alloc(1))],
    ["空的 DATA", encodeFrame(FrameType.DATA, 1)],
    ["WIN 不是 4 字节", encodeFrame(FrameType.WIN, 1, Buffer.alloc(3))],
    ["END 带内容", encodeFrame(FrameType.END, 1, Buffer.alloc(1))],
    ["PING 不是 8 字节", encodeFrame(FrameType.PING, 0, Buffer.alloc(7))],
    ["PONG 不在通道 0", encodeFrame(FrameType.PONG, 2, Buffer.alloc(8))],
    ["空的 HELLO", encodeFrame(FrameType.HELLO, 0)],
  ])("%s：协议错误", (_name, frame) => {
    expect(() => new FrameDecoder(LIMITS).push(frame)).toThrow(ProtocolError);
  });
});

describe("握手行", () => {
  const line = Buffer.from(`OPENDOTS-HELPER/1 ${NONCE}\n`);

  it("在开头", () => {
    const r = new BannerScanner(NONCE).push(Buffer.concat([line, Buffer.from("rest")]));
    expect(r.state).toBe("found");
    if (r.state === "found") {
      expect(r.discarded.length).toBe(0);
      expect(r.rest.toString()).toBe("rest");
    }
  });

  it("前面有启动文件打印的垃圾、分几块到、别的随机数和行中间的不算", () => {
    const s = new BannerScanner(NONCE);
    const junk = `motd\nOPENDOTS-HELPER/1 ${"0".repeat(32)}\nxx OPENDOTS-HELPER/1 ${NONCE}\n`;
    const all = Buffer.concat([Buffer.from(junk), line, Buffer.from([1, 2, 3])]);
    let r = s.push(all.subarray(0, 10));
    expect(r.state).toBe("pending");
    r = s.push(all.subarray(10, junk.length + 5));
    expect(r.state).toBe("pending");
    r = s.push(all.subarray(junk.length + 5));
    expect(r.state).toBe("found");
    if (r.state === "found") {
      expect(r.discarded.toString()).toBe(junk);
      expect([...r.rest]).toEqual([1, 2, 3]);
    }
  });

  it("前 64 KiB 里没有：overflow", () => {
    const s = new BannerScanner(NONCE);
    const r = s.push(Buffer.concat([Buffer.alloc(64 * 1024, 0x61), Buffer.from("\n"), line]));
    expect(r.state).toBe("overflow");
  });

  it("从 64 KiB 以内开始的行，跨过 64 KiB 也认", () => {
    const s = new BannerScanner(NONCE);
    const pad = Buffer.alloc(64 * 1024 - 10, 0x61);
    pad[pad.length - 1] = 0x0a;
    const r = s.push(Buffer.concat([pad, line]));
    expect(r.state).toBe("found");
  });
});
