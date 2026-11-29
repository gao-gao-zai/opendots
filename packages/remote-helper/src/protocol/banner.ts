// SPDX-License-Identifier: GPL-3.0-or-later
// 找握手行（m7-spec 3.5）：助手先输出 `OPENDOTS-HELPER/1 <随机数>\n`，之后 stdout 全是帧。
// 本机只在前 64 KiB 里找这一行；行前面的输出（shell 启动文件打印的东西）交给调用方记日志后丢掉。
import { BANNER_SCAN_LIMIT, HELPER_BANNER_PREFIX } from "./constants.ts";

export type BannerResult =
  | { state: "pending" }
  /** 找到了。`discarded` 是行前面的输出，`rest` 是行后面的字节（已经是帧了）。 */
  | { state: "found"; discarded: Buffer; rest: Buffer }
  /** 前 64 KiB 里没有。 */
  | { state: "overflow"; discarded: Buffer };

export function helperBannerLine(nonce: string): string {
  return `${HELPER_BANNER_PREFIX}${nonce}\n`;
}

export class BannerScanner {
  private buf: Buffer = Buffer.alloc(0);
  private readonly line: Buffer;
  private done = false;

  private readonly limit: number;

  constructor(nonce: string, limit = BANNER_SCAN_LIMIT) {
    this.limit = limit;
    this.line = Buffer.from(helperBannerLine(nonce), "utf8");
  }

  push(chunk: Buffer): BannerResult {
    if (this.done) throw new Error("握手行已经找过了");
    this.buf = Buffer.concat([this.buf, chunk]);
    // 行必须在开头或紧跟在换行后面，并且从前 limit 个字节里开始
    let from = 0;
    for (;;) {
      const at = this.buf.indexOf(this.line, from);
      if (at < 0 || at >= this.limit) break;
      if (at === 0 || this.buf[at - 1] === 0x0a) {
        this.done = true;
        return { state: "found", discarded: this.buf.subarray(0, at), rest: this.buf.subarray(at + this.line.length) };
      }
      from = at + 1;
    }
    if (this.buf.length >= this.limit + this.line.length) {
      this.done = true;
      return { state: "overflow", discarded: this.buf.subarray(0, this.limit) };
    }
    return { state: "pending" };
  }
}
