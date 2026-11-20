// SPDX-License-Identifier: GPL-3.0-or-later
// 控制通道上服务自己处理的几种消息（m6-spec 4.7、5.3、5.6）：open、pause、resume。shutdown 由 main.ts 挂（它管关闭的流程）。
// C3 块会用 channel.on("open", …) 替换这里的 open（没有网页会话时回配对页、开配对窗口），再挂 pairing、pair.answer；
// E 块挂 autostart.facts、autostart.done。
import { randomUUID } from "node:crypto";
import type { CommandOutcome, Gate } from "@opendots/contracts";
import type { ControlChannel, ControlLog } from "./channel.ts";

/** 处理函数要用的那部分服务（OpenDots 满足它）；还没建好、两轮之间为 null。 */
export interface HandlerService {
  gate(): Gate;
  readonly http: { port: number } | null;
  submit(cmd: { commandId: string; actor: "user"; issuedAt: string; body: { type: "platform.pause" | "platform.resume"; payload: { via: "tray" } } }): Promise<CommandOutcome>;
  readonly clock: { now(): string };
}

export interface HandlerHost {
  /** 这一轮的服务。 */
  app(): HandlerService | null;
  log: Pick<ControlLog, "info" | "warn">;
  /** 命令编号（测试注入）。 */
  newId?: () => string;
}

/** 关口没开时为什么不能暂停、继续：和 HTTP 回 423、503 时的说法一样（http/gate.ts 的 gateErrorResponse）。 */
export function gateRefusal(gate: Gate | null): string | null {
  switch (gate) {
    case "open":
      return null;
    case "locked":
      return "已锁定：先输入口令解锁";
    case "confirm_move":
      return "等你确认：这个数据目录是不是从别处搬过来的，先在网页上确认";
    case "maintenance":
    case null:
      return "OpenDots 正在启动或维护，请稍后再试";
  }
}

/** 服务的普通地址（不带配对码，不带路径）。 */
export function serviceUrl(port: number): string {
  return `http://127.0.0.1:${port}/`;
}

/** 托盘点了"暂停所有工作"/"继续"：以 actor user、via tray 提交 platform.pause、platform.resume，回 ack。 */
async function pauseOrResume(of: "pause" | "resume", host: HandlerHost, channel: ControlChannel): Promise<void> {
  const app = host.app();
  const refusal = gateRefusal(app ? app.gate() : null);
  if (refusal || !app) {
    channel.send({ t: "ack", of, ok: false, message: refusal });
    return;
  }
  const type = of === "pause" ? "platform.pause" : "platform.resume";
  let out: CommandOutcome;
  try {
    out = await app.submit({ commandId: `cmd:tray:${host.newId?.() ?? randomUUID()}`, actor: "user", issuedAt: app.clock.now(), body: { type, payload: { via: "tray" } } });
  } catch (e) {
    // 提交到一半服务开始静默了之类：照实回
    channel.send({ t: "ack", of, ok: false, message: e instanceof Error ? e.message : String(e) });
    return;
  }
  if (out.status === "accepted") {
    host.log.info(of === "pause" ? "托盘：全局暂停" : "托盘：全局继续", { commandId: out.commandId });
    channel.send({ t: "ack", of, ok: true, message: null });
  } else {
    host.log.warn(of === "pause" ? "托盘要暂停，被拒绝" : "托盘要继续，被拒绝", { code: out.code, message: out.message });
    channel.send({ t: "ack", of, ok: false, message: out.message });
  }
}

/** 挂上 open、pause、resume。 */
export function registerServiceHandlers(channel: ControlChannel, host: HandlerHost): void {
  // TODO(C3)：没有任何有效网页会话时（webSessions.activeCount）开 2 分钟的配对窗口、回不带码的 /pair 地址；notifyId 对应页面的路径（第 5.6、5.8 节）。
  channel.on("open", () => {
    const http = host.app()?.http;
    if (!http) {
      host.log.warn("托盘要打开网页，但 HTTP 还没起来，不回");
      return;
    }
    channel.send({ t: "open.url", url: serviceUrl(http.port) });
  });
  channel.on("pause", () => pauseOrResume("pause", host, channel));
  channel.on("resume", () => pauseOrResume("resume", host, channel));
}
