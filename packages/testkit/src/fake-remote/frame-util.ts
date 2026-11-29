// SPDX-License-Identifier: GPL-3.0-or-later
// 帧的小工具（测试台用）：拆 JSON 控制帧、造超限的帧头、按类型名编帧。
import { FrameType, type FrameTypeName, HEADER_BYTES, JSON_CONTROL_TYPES } from "@opendots/remote-helper/protocol/constants";
import { encodeFrame } from "@opendots/remote-helper/protocol/frame";

/** 整帧（帧头加内容）里的 JSON；不是 JSON 控制帧或解析不了返回 undefined。 */
export function decodeFrame(bytes: Buffer): unknown {
  if (bytes.length < HEADER_BYTES) return undefined;
  const type = bytes.readUInt8(4);
  if (!JSON_CONTROL_TYPES.has(type)) return undefined;
  try {
    return JSON.parse(bytes.subarray(HEADER_BYTES).toString("utf8")) as unknown;
  } catch {
    return undefined;
  }
}

/** 拆整帧。 */
export function splitFrame(bytes: Buffer): { type: number; channel: number; payload: Buffer } {
  return { type: bytes.readUInt8(4), channel: bytes.readUInt32BE(5), payload: bytes.subarray(HEADER_BYTES) };
}

/** 只有帧头：报 length 字节的内容（发超限的帧用，收的一头看到帧头就该断开，不用真给内容）。 */
export function frameHeader(type: FrameTypeName, channel: number, length: number): Buffer {
  const b = Buffer.alloc(HEADER_BYTES);
  b.writeUInt32BE(length >>> 0, 0);
  b.writeUInt8(FrameType[type], 4);
  b.writeUInt32BE(channel >>> 0, 5);
  return b;
}

/** 编一帧。payload 是对象时按 JSON 编。 */
export function buildFrame(type: FrameTypeName, channel: number, payload: Buffer | object = Buffer.alloc(0)): Buffer {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload), "utf8");
  return encodeFrame(FrameType[type], channel, body);
}
