// SPDX-License-Identifier: GPL-3.0-or-later
// 这个进程的"托盘这条线"（m6-spec 5.6、5.8、6.3）：HTTP 层要用的、跟着控制通道走的那几样。
// 控制通道一个进程只有一条（它就是服务的 stdin、stdout），不跟着同进程重启（搬家）重建；HTTP 层每一轮都重建（S/app.ts 的 createHttpApp），
// 所以由 main.ts 在带 --control-stdio 时装上一次，http/app.ts 每个请求现取：
// - pairing：核对式配对的窗口和申请（control/pairing.ts），配对页的 POST /pair/requests、GET /pair/requests/:id 用；
// - autostart：自启的转发（control/autostart-link.ts），GET/POST /api/v1/autostart 用；
// - streams：在线的事件流按认证方式数（http/sse.ts 的 StreamCounter），通知转发看"有没有网页连着"用。
// 不带 --control-stdio（终端里跑、测试里进程内起的服务）时没有它：配对照旧是打印带码的链接，/autostart 回 unsupported（不变量 12）。
import type { StreamCounter } from "../http/sse.ts";
import type { AutostartLink } from "./autostart-link.ts";
import type { TrayPairing } from "./pairing.ts";

export interface TrayLink {
  readonly pairing: TrayPairing;
  readonly autostart: AutostartLink;
  readonly streams: StreamCounter;
  /** 托盘连着：控制通道没断（stdin 没读到结束、stdout 没 EPIPE），协议版本一致。 */
  connected(): boolean;
}

let installed: TrayLink | null = null;

/** main.ts 带 --control-stdio 时装上（测试装上以后要再装回 null）。 */
export function installTrayLink(link: TrayLink | null): void {
  installed = link;
}

/** 这个进程的托盘这条线；没有托盘（终端里跑）为 null。 */
export function currentTrayLink(): TrayLink | null {
  return installed;
}
