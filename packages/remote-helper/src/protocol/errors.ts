// SPDX-License-Identifier: GPL-3.0-or-later
// 协议里的错误。

/** 对方违反协议（帧格式、上限、顺序、校验不过、编号对不上）：整条连接断开。 */
export class ProtocolError extends Error {
  /** 是超限（帧太长、额度超了、通道太多、缓冲超了）：日志记"服务器发来的数据超限"。 */
  readonly limit: boolean;
  constructor(message: string, opts: { limit?: boolean } = {}) {
    super(message);
    this.name = "ProtocolError";
    this.limit = opts.limit ?? false;
  }
}

/** 连接已经断了（通道、还没回的请求都收到这个）。 */
export class ConnectionClosedError extends Error {
  constructor(message = "连接断了") {
    super(message);
    this.name = "ConnectionClosedError";
  }
}

/** 对方重置了通道（RST）。 */
export class ChannelResetError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`通道被对方重置：${reason}`);
    this.name = "ChannelResetError";
    this.reason = reason;
  }
}

/** 助手回的错误（RES 的 ok:false）。 */
export class RemoteOpError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "RemoteOpError";
    this.code = code;
  }
}
