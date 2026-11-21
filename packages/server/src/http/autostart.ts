// SPDX-License-Identifier: GPL-3.0-or-later
// 登录时自启的两条路由（m6-spec 6.2、6.3、10.1）：GET、POST /api/v1/autostart。只给网页会话（auth.ts 的路由表里没有它，
// 令牌一律 403"这件事只能在网页上做"），Origin 校验照旧；不用密钥，locked、confirm_move 时也能用（http/gate.ts 放行），maintenance 回 503。
// 不是命令，不进事件库（它是系统状态，不是 OpenDots 的数据）；POST 在平台日志里记一行。状态不在库里另存，每次都问托盘。
//
// 这里只管转发和超时（control/autostart-link.ts）：服务经控制通道发 autostart.query、autostart.apply，2 秒没回、没有托盘连着
// 就回 unsupported 加原因。托盘报的事实怎么变成状态（autostartStatus）、这个动作现在能不能做在 server/src/runtime/autostart.ts（E 块）。
// E 块加的：每次算出状态都推 autostart.status 给托盘（菜单的勾跟着变，第 6.3 节）；GET、POST 和托盘菜单、first-run.json、
// 启动时的检查排同一个队（AutostartLink.exclusive），一次只做一件。
import { AutostartAction, type AutostartInfo } from "@opendots/contracts";
import type { Gate } from "@opendots/contracts";
import type { Hono } from "hono";
import type { AutostartFacts, AutostartUnavailable } from "../control/autostart-link.ts";
import type { TrayLink } from "../control/link.ts";
import { autostartInfo, webActionRefusal } from "../runtime/autostart.ts";
import { API_PREFIX } from "./commands.ts";
import type { HttpLogger } from "./deps.ts";
import { apiErrorResponse, badRequest } from "./errors.ts";
import { gateErrorResponse } from "./gate.ts";

export const AUTOSTART_PATH = `${API_PREFIX}/autostart`;

/**
 * 托盘报的事实 → 网页看到的状态，和"这个动作现在能不能做"（E 块实现，第 6.2 节的表）。
 * 两个都是纯函数：不碰注册表、不发消息。
 */
export interface AutostartJudge {
  /** autostartStatus(facts) 和网页要的那几项（command 一般就是 facts.selfCommand）。 */
  info(facts: AutostartFacts): AutostartInfo;
  /** 能做返回 null；不能做返回原因（比如 reenable 只在 disabled_by_you 时、命令超过 260 个字符写不进去），回 409。 */
  refuse(action: AutostartAction, info: AutostartInfo, facts: AutostartFacts): string | null;
}

/** 第 6.2 节的表（runtime/autostart.ts）：状态照 autostartInfo，动作对不上状态时照 webActionRefusal 回 409。 */
export const defaultAutostartJudge: AutostartJudge = {
  info: (facts) => autostartInfo(facts),
  refuse: (action, _info, facts) => webActionRefusal(action, facts),
};

/** 问不到托盘时的那一份（第 6.2 节表里 unsupported 那一行，原因写进 limitNote）。 */
export function unsupportedAutostart(why: AutostartUnavailable): AutostartInfo {
  return {
    status: "unsupported",
    command: null,
    otherPath: null,
    limitNote: why === "no_tray" ? "这种运行方式不支持在这里设置：没有托盘连着（在终端里运行时，托盘和自启不可用）" : "托盘 2 秒内没有回答，过一会儿再试",
  };
}

export interface AutostartRouteDeps {
  gate?: (() => Gate) | undefined;
  logger?: HttpLogger | undefined;
}

function logLine(logger: HttpLogger | undefined, msg: string, fields: Record<string, unknown>): void {
  if (!logger) return;
  if (logger.info) logger.info(msg, fields);
  else logger.warn(msg, fields);
}

/** 挂 GET、POST /api/v1/autostart（在 app.all("/api/*") 之前）。 */
export function registerAutostartRoutes(app: Hono, deps: AutostartRouteDeps, trayOf: () => TrayLink | null, judge: AutostartJudge = defaultAutostartJudge): void {
  const maintenance = (): Response | null => ((deps.gate?.() ?? "open") === "maintenance" ? gateErrorResponse("maintenance") : null);

  // 问一次托盘、算出状态（不推给托盘：一次请求只在最后推一次，见 report）
  const current = async (tray: TrayLink | null): Promise<{ info: AutostartInfo; facts: AutostartFacts | null }> => {
    if (!tray) return { info: unsupportedAutostart("no_tray"), facts: null };
    const q = await tray.autostart.query();
    if (!q.ok) return { info: unsupportedAutostart(q.why), facts: null };
    return { info: judge.info(q.value), facts: q.value };
  };
  // 算出的状态推给托盘（菜单上的勾，第 6.3 节）；没有托盘连着时 pushStatus 自己不发
  const report = (tray: TrayLink | null, info: AutostartInfo): AutostartInfo => {
    tray?.autostart.pushStatus(info.status);
    return info;
  };
  // 和托盘菜单、first-run.json、启动时的检查排同一个队
  const exclusive = <T>(tray: TrayLink | null, fn: () => Promise<T>): Promise<T> => (tray ? tray.autostart.exclusive(fn) : fn());

  app.get(AUTOSTART_PATH, async (c) => {
    const busy = maintenance();
    if (busy) return busy;
    const tray = trayOf();
    return c.json(await exclusive(tray, async () => report(tray, (await current(tray)).info)));
  });

  app.post(AUTOSTART_PATH, async (c) => {
    const busy = maintenance();
    if (busy) return busy;
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      throw badRequest("请求体要是 JSON：{action}");
    }
    const parsed = AutostartAction.safeParse((raw as { action?: unknown } | null)?.action);
    if (!parsed.success) throw badRequest("action 只能是 enable、disable、reenable、repoint");
    const action = parsed.data;
    const tray = trayOf();
    return exclusive(tray, async () => {
      const before = await current(tray);
      if (!tray || !before.facts) return c.json(report(tray, before.info));
      const refusal = judge.refuse(action, before.info, before.facts);
      if (refusal) {
        report(tray, before.info);
        return apiErrorResponse("invalid_state", refusal);
      }
      const done = await tray.autostart.apply(action);
      if (done.ok && !done.value.ok) {
        logLine(deps.logger, "网页改登录时自启：托盘没改成", { action, error: done.value.error });
        // 没改成也再问一次、推给托盘（第 6.3 节"做完以后再查一次"）
        report(tray, (await current(tray)).info);
        return apiErrorResponse("rejected", `托盘没能改登录时自启：${done.value.error ?? "没有说原因"}`);
      }
      logLine(deps.logger, done.ok ? "网页改了登录时自启" : "网页改登录时自启：托盘没有回答，重新问一次现在的状态", { action, ...(done.ok ? {} : { why: done.why }) });
      return c.json(report(tray, (await current(tray)).info));
    });
  });
}
