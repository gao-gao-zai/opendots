// SPDX-License-Identifier: GPL-3.0-or-later
// 帧编解码（m7-spec 3.6）：[u32 内容长度][u8 类型][u32 通道][内容]，大端。
// 解码器边收边拆，帧头一到就按类型核对长度和通道，超限的不等内容收完就报错。
import {
  CHANNEL_ZERO_TYPES,
  FrameType,
  type FrameTypeCode,
  frameTypeName,
  HEADER_BYTES,
  JSON_CONTROL_TYPES,
  type Limits,
  PING_PAYLOAD_BYTES,
  WIN_PAYLOAD_BYTES,
} from "./constants.ts";
import { ProtocolError } from "./errors.ts";

export interface Frame {
  type: FrameTypeCode;
  channel: number;
  payload: Buffer;
}

const U32_MAX = 0xffff_ffff;

/** 编一帧。 */
export function encodeFrame(type: FrameTypeCode, channel: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  if (!Number.isInteger(channel) || channel < 0 || channel > U32_MAX) throw new RangeError(`通道编号不对：${channel}`);
  if (payload.length > U32_MAX) throw new RangeError("帧太长");
  const out = Buffer.allocUnsafe(HEADER_BYTES + payload.length);
  out.writeUInt32BE(payload.length, 0);
  out.writeUInt8(type, 4);
  out.writeUInt32BE(channel, 5);
  payload.copy(out, HEADER_BYTES);
  return out;
}

/** 按类型核对帧头：长度、通道。不对就抛 ProtocolError。 */
export function checkHeader(type: number, channel: number, length: number, limits: Limits): asserts type is FrameTypeCode {
  const name = frameTypeName(type);
  if (name === null) throw new ProtocolError(`不认识的帧类型 ${type}`);
  const zero = CHANNEL_ZERO_TYPES.has(type);
  if (zero && channel !== 0) throw new ProtocolError(`${name} 必须在通道 0 上，收到通道 ${channel}`);
  if (!zero && channel === 0) throw new ProtocolError(`${name} 不能在通道 0 上`);
  if (JSON_CONTROL_TYPES.has(type) || type === FrameType.OPEN || type === FrameType.RST) {
    if (length > limits.maxControlJson) throw new ProtocolError(`${name} 的 JSON 有 ${length} 字节，超过 ${limits.maxControlJson}`, { limit: true });
    if (length === 0) throw new ProtocolError(`${name} 的内容是空的`);
    return;
  }
  switch (type) {
    case FrameType.DATA:
      if (length > limits.maxDataFrame) throw new ProtocolError(`DATA 有 ${length} 字节，超过 ${limits.maxDataFrame}`, { limit: true });
      if (length === 0) throw new ProtocolError("DATA 的内容是空的");
      return;
    case FrameType.WIN:
      if (length !== WIN_PAYLOAD_BYTES) throw new ProtocolError(`WIN 的内容应是 ${WIN_PAYLOAD_BYTES} 字节，收到 ${length}`, { limit: length > WIN_PAYLOAD_BYTES });
      return;
    case FrameType.END:
      if (length !== 0) throw new ProtocolError(`END 的内容应是空的，收到 ${length} 字节`, { limit: true });
      return;
    case FrameType.PING:
    case FrameType.PONG:
      if (length !== PING_PAYLOAD_BYTES) throw new ProtocolError(`${name} 的内容应是 ${PING_PAYLOAD_BYTES} 字节，收到 ${length}`, { limit: length > PING_PAYLOAD_BYTES });
      return;
  }
}

/** 边收边拆。push 一块，返回这块里拼出的完整帧；格式不对抛 ProtocolError，之后不能再用。 */
export class FrameDecoder {
  private buf: Buffer = Buffer.alloc(0);
  private failed = false;
  private readonly limits: Limits;
  constructor(limits: Limits) {
    this.limits = limits;
  }

  /** 还没拼成帧的字节数（算进连接的总缓冲）。 */
  get buffered(): number {
    return this.buf.length;
  }

  push(chunk: Buffer): Frame[] {
    if (this.failed) throw new ProtocolError("解码器已经出过错");
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    const frames: Frame[] = [];
    let off = 0;
    try {
      while (this.buf.length - off >= HEADER_BYTES) {
        const length = this.buf.readUInt32BE(off);
        const type = this.buf.readUInt8(off + 4);
        const channel = this.buf.readUInt32BE(off + 5);
        checkHeader(type, channel, length, this.limits);
        if (this.buf.length - off - HEADER_BYTES < length) break;
        const start = off + HEADER_BYTES;
        // 复制出来：不让一帧的内容拖住整块输入的内存
        frames.push({ type, channel, payload: Buffer.from(this.buf.subarray(start, start + length)) });
        off = start + length;
      }
    } catch (err) {
      this.failed = true;
      throw err;
    }
    this.buf = off === this.buf.length ? Buffer.alloc(0) : off === 0 ? this.buf : Buffer.from(this.buf.subarray(off));
    return frames;
  }
}
