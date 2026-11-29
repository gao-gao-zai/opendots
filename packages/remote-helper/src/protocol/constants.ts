// SPDX-License-Identifier: GPL-3.0-or-later
// 本机和服务器上临时助手之间的协议常量（m7-spec 3.6）。两边共用：本机的 S/remote/mux.ts 和助手都从这里取。

/** 协议版本，HELLO 里两边都带，对不上就断开。 */
export const PROTOCOL_VERSION = 1;

/** 帧类型（帧头里的 u8）。 */
export const FrameType = {
  HELLO: 1,
  REQ: 2,
  RES: 3,
  EVT: 4,
  OPEN: 5,
  DATA: 6,
  WIN: 7,
  END: 8,
  RST: 9,
  PING: 10,
  PONG: 11,
} as const;
export type FrameTypeName = keyof typeof FrameType;
export type FrameTypeCode = (typeof FrameType)[FrameTypeName];

const NAMES = new Map<number, FrameTypeName>(Object.entries(FrameType).map(([k, v]) => [v, k as FrameTypeName]));
/** 类型码对应的名字；不认识的返回 null。 */
export function frameTypeName(code: number): FrameTypeName | null {
  return NAMES.get(code) ?? null;
}

/** 走通道 0、内容是 JSON 的类型。 */
export const JSON_CONTROL_TYPES: ReadonlySet<number> = new Set([FrameType.HELLO, FrameType.REQ, FrameType.RES, FrameType.EVT]);
/** 走通道 0 的类型（其余的都在通道 ≥1 上）。 */
export const CHANNEL_ZERO_TYPES: ReadonlySet<number> = new Set([
  FrameType.HELLO,
  FrameType.REQ,
  FrameType.RES,
  FrameType.EVT,
  FrameType.PING,
  FrameType.PONG,
]);

/** 帧头：[u32 内容长度][u8 类型][u32 通道]，大端。长度只算内容，不算帧头。 */
export const HEADER_BYTES = 9;
/** WIN 的内容：u32 追加的额度。 */
export const WIN_PAYLOAD_BYTES = 4;
/** PING / PONG 的内容：8 字节，PONG 原样带回。 */
export const PING_PAYLOAD_BYTES = 8;

/** 上限（3.6）。超了按协议错误断开。 */
export interface Limits {
  /** 一帧 DATA 的内容最多多少字节。 */
  maxDataFrame: number;
  /** 一条控制 JSON（HELLO、REQ、RES、EVT、OPEN、RST）最多多少字节。 */
  maxControlJson: number;
  /** 同时开着的进程通道（本机分配的奇数通道）。 */
  maxProcChannels: number;
  /** 同时开着的转发通道（助手分配的偶数通道）。 */
  maxIngressChannels: number;
  /** 一条连接的总缓冲（收到还没被读走的数据、没拼完的帧、写出队列里的控制帧）。 */
  maxTotalBuffer: number;
  /** 每个通道的初始额度。 */
  initialWindow: number;
}

export const LIMITS: Readonly<Limits> = Object.freeze({
  maxDataFrame: 64 * 1024,
  maxControlJson: 1024 * 1024,
  maxProcChannels: 256,
  maxIngressChannels: 32,
  maxTotalBuffer: 32 * 1024 * 1024,
  initialWindow: 256 * 1024,
});

/** 对方给的额度累计不能超过这个数（防 u32 累加溢出、防对方乱给）。 */
export const MAX_SEND_CREDIT = 64 * 1024 * 1024;

/** 心跳（3.6、4.3）：本机每 15 秒发 PING，45 秒没收到任何帧算断线；助手 90 秒没收到任何帧算断线。 */
export const HEARTBEAT = Object.freeze({
  pingIntervalMs: 15_000,
  localIdleMs: 45_000,
  helperIdleMs: 90_000,
});

/** 助手启动后先输出的一行：`OPENDOTS-HELPER/1 <随机数>\n`，之后 stdout 全是帧（3.5）。 */
export const HELPER_BANNER_PREFIX = "OPENDOTS-HELPER/1 ";
/** 本机只在 stdout 的前这么多字节里找握手行。 */
export const BANNER_SCAN_LIMIT = 64 * 1024;
/** 握手行里的随机数、run.sh 传给助手的实例编号：只含小写十六进制。 */
export const NONCE_RE = /^[0-9a-f]{16,64}$/;
export const INSTANCE_ID_RE = /^[0-9a-f]{16,64}$/;

/** 助手的命令行：`node helper.mjs <实例编号> <随机数>`（run.sh 核对过第一行后 exec，C1 照这个写）。 */
export function helperArgv(instanceId: string, nonce: string): string[] {
  return [instanceId, nonce];
}

