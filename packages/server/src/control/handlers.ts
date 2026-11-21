// SPDX-License-Identifier: GPL-3.0-or-later
// 控制通道上服务自己处理的几种消息（m6-spec 4.7、5.3、5.6、5.8、6.3）：open、pairing、pair.answer、pause、resume、
// autostart.facts、autostart.done。shutdown 由 main.ts 挂（它管关闭的流程）。
// - open：没有任何有效网页会话时开 2 分钟的配对窗口、回不带码的 /pair 地址；有会话时回普通地址，点的是气泡（notifyId）就带上那一条的页面路径。
// - pairing（"配对新的浏览器"）：开配对窗口，回 pairing {url}（不带码的 /pair）。
// - pair.answer：托盘核对的结果交给 control/pairing.ts。
// - autostart.facts、autostart.done：对上 control/autostart-link.ts 在等的问题。
// - autostart.set（托盘菜单的"登录时启动"）、托盘的 hello（firstRun、launchedBy）、每次的 state：交给 control/autostart-flow.ts（E 块，第 6.3～6.5 节）。
// 配对、通知、自启转发要跟着控制通道活一辈子（不跟着同进程重启重建），所以在这里建好，交给 main.ts（TrayServices）。
import { randomUUID } from "node:crypto";
import type { CommandOutcome, Gate } from "@opendots/contracts";
import type { StateView } from "@opendots/core";
import { StreamCounter } from "../http/sse.ts";
import { AutostartFlow, type AutostartFlowOptions, type AutostartRepointedCommand } from "./autostart-flow.ts";
import { AutostartLink, type AutostartLinkOptions } from "./autostart-link.ts";
import type { ControlChannel, ControlLog } from "./channel.ts";
import type { TrayLink } from "./link.ts";
import { TrayNotifier, type NotifyRound, type TrayNotifierOptions } from "./notify.ts";
import { TrayPairing, type TrayPairingOptions } from "./pairing.ts";

/** 处理函数要用的那部分服务（OpenDots 满足它）；还没建好、两轮之间为 null。 */
export interface HandlerService {
  gate(): Gate;
  readonly http: { port: number } | null;
  /** 托盘的暂停、继续（actor user、via tray），和自启改了指向的通知（actor runtime，E 块）。 */
  submit(
    cmd: { commandId: string; actor: "user"; issuedAt: string; body: { type: "platform.pause" | "platform.resume"; payload: { via: "tray" } } } | AutostartRepointedCommand,
  ): Promise<CommandOutcome>;
  readonly clock: { now(): string };
  /** 有效的网页会话（没有时"打开"回配对页）。 */
  readonly webSessions: { activeCount(now: string): number };
  /** 设置（"已锁定"的气泡看"密钥库"分类开没开）。 */
  readonly store: Pick<StateView, "settings">;
}

export interface HandlerHost {
  /** 这一轮的服务。 */
  app(): HandlerService | null;
  log: Pick<ControlLog, "info" | "warn">;
  /** 命令编号（测试注入）。 */
  newId?: () => string;
}

/** 测试注入的时钟、编号、时长。 */
export interface TrayServiceOptions {
  pairing?: Pick<TrayPairingOptions, "timers" | "newCode" | "randomBytes" | "windowMs" | "ttlMs">;
  notify?: Pick<TrayNotifierOptions, "timers" | "intervalMs" | "lockedGraceMs" | "newId">;
  autostart?: Pick<AutostartLinkOptions, "timers" | "timeoutMs" | "newId">;
  autostartFlow?: Pick<AutostartFlowOptions, "timers" | "newId">;
}

/** 跟着控制通道的那几样（main.ts 拿去装进 control/link.ts、每轮挂通知、每次 state 报阶段）。 */
export interface TrayServices {
  readonly link: TrayLink;
  readonly notifier: TrayNotifier;
  /** 登录时自启（E 块）：main.ts 退出前 await autostart.beforeExit()，等 firstRun 做完（最多 3 秒，第 6.4 节）。 */
  readonly autostart: AutostartFlow;
  /** 挂上一轮服务（通知订阅总线），返回摘掉的函数。 */
  attach(round: NotifyRound): () => void;
  /**
   * 每发一次 state 调一次：进入 locked 后过了宽限发一条"已锁定"的气泡（第 5.8 节、场景 163）；
   * HTTP 起来了、进入 open 时做启动时的自启检查（第 6.5 节，E 块）。
   */
  noteState(state: { phase: string }): void;
  /**
   * GET /system 的 tray（m6-spec 10.1）：connected 是控制通道还通着、协议版本对得上（托盘还没发 hello 也算连着：hello 只用来核对版本）；
   * trayVersion 是托盘 hello 里报的（没收到为 null；版本不一致时照样报，方便看是哪个托盘）。
   */
  trayInfo(): { connected: boolean; trayVersion: string | null };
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

/** 服务的配对页地址（不带码，不变量 1）。 */
export function pairPageUrl(port: number): string {
  return `${serviceUrl(port)}pair`;
}

/** 有效的网页会话个数；读不到（库出错）时当成有，回普通地址（不因为读库失败就开配对窗口）。 */
function activeSessions(app: HandlerService, log: HandlerHost["log"]): number {
  try {
    return app.webSessions.activeCount(app.clock.now());
  } catch (e) {
    log.warn("托盘要打开网页：读不到网页会话，回普通地址", { error: e instanceof Error ? e.message : String(e) });
    return 1;
  }
}

/** 挂上 open、pairing、pair.answer、pause、resume、autostart.facts、autostart.done、autostart.set，建好配对、通知、自启转发。 */
export function registerServiceHandlers(channel: ControlChannel, host: HandlerHost, opts: TrayServiceOptions = {}): TrayServices {
  const log = host.log;
  let ended = false;
  const connected = (): boolean => !ended && !channel.mismatched;
  const streams = new StreamCounter();
  const notifier = new TrayNotifier({
    ...opts.notify,
    send: (n) => {
      if (connected()) channel.send({ t: "notify", id: n.id, title: n.title, body: n.body });
    },
    webStreams: () => streams.count("web"),
    webOpened: () => streams.opened("web"),
    log,
  });
  const pairing = new TrayPairing({
    ...opts.pairing,
    send: {
      confirm: (requestId, code) => channel.send({ t: "pair.confirm", requestId, code }),
      cancel: (requestId, reason) => channel.send({ t: "pair.cancel", requestId, reason }),
    },
    log,
    onPaired: () => notifier.paired(),
    onRateLimited: () => notifier.pairingRateLimited(),
  });
  const autostart = new AutostartLink({ ...opts.autostart, send: (m) => channel.send(m), connected, log });
  const autostartFlow = new AutostartFlow({
    ...opts.autostartFlow,
    link: autostart,
    connected,
    notice: (title, body, href) => notifier.notice(title, body, href),
    app: () => host.app(),
    log,
  });
  channel.onEnd(() => {
    ended = true;
    autostart.closeAll();
    autostartFlow.onEnd();
    notifier.stop();
  });
  // 托盘的 hello：带 firstRun 的就在这里（早期控制通道上，自检、开库之前）开始照安装时的选择设置（第 6.4 节，v0.6）
  channel.onHello((h) => autostartFlow.onHello(h));

  channel.on("open", (m) => {
    const app = host.app();
    const http = app?.http;
    if (!app || !http) {
      log.warn("托盘要打开网页，但 HTTP 还没起来，不回");
      return;
    }
    if (activeSessions(app, log) === 0) {
      // 还没有配对过的浏览器：开配对窗口，打开配对页（第 5.6 节第 1 点）
      pairing.openWindow();
      channel.send({ t: "open.url", url: pairPageUrl(http.port) });
      return;
    }
    const href = m.notifyId ? notifier.hrefOf(m.notifyId) : null;
    channel.send({ t: "open.url", url: `${serviceUrl(http.port)}${href ?? ""}` });
  });
  channel.on("pairing", () => {
    const http = host.app()?.http;
    if (!http) {
      log.warn("托盘要配对新的浏览器，但 HTTP 还没起来，不回");
      return;
    }
    pairing.openWindow();
    channel.send({ t: "pairing", url: pairPageUrl(http.port) });
  });
  channel.on("pair.answer", (m) => pairing.answer(m.requestId, m.ok));
  channel.on("pause", () => pauseOrResume("pause", host, channel));
  channel.on("resume", () => pauseOrResume("resume", host, channel));
  channel.on("autostart.facts", (m) => autostart.onFacts(m));
  channel.on("autostart.done", (m) => autostart.onDone(m));
  channel.on("autostart.set", (m) => autostartFlow.set(m.on));

  const link: TrayLink = { pairing, autostart, streams, connected };
  return {
    link,
    notifier,
    autostart: autostartFlow,
    attach: (round) => notifier.attach(round),
    trayInfo: () => ({ connected: connected(), trayVersion: channel.trayHello()?.trayVersion ?? null }),
    noteState: (state) => {
      autostartFlow.notePhase(state.phase);
      notifier.notePhase(state.phase, () => {
        try {
          return host.app()?.store.settings().notify.vault ?? true;
        } catch {
          return true;
        }
      });
    },
  };
}
