// SPDX-License-Identifier: GPL-3.0-or-later
// 登录时自启改了指向（m6-spec 6.5）：autostart.repointed 发一条收件箱通知 autostart_repointed（网页的 NotificationCard 链到设置的常规页）。
// 平台内部的命令，不进 HTTP 的命令路由：服务启动时（不是 --autostart 启动、hello 不带 firstRun）查到自启指向一个已经不在的 exe，
// 请托盘 repoint 到这一份、做成了以后提交（server 的 control/autostart-flow.ts）。托盘那边由服务另发一条气泡，这里只管收件箱。
// 通知编号由 commandId 定：同一条命令重复提交由回执去重，万一回执没挡住也不发第二条。
import type { HandlerMap } from "../decide.ts";
import { notify, reject } from "./helpers.ts";

type H = Pick<HandlerMap, "autostart.repointed">;

/** 平台内部的命令：只认平台自己提交的。 */
const PLATFORM_ACTORS = new Set(["runtime", "startup"]);

/** 通知的标题和正文（标题是 spec 6.5 的原话"自启已改成指向 <新路径>"）。 */
export function autostartRepointedText(from: string, to: string): { title: string; body: string } {
  return {
    title: `自启已改成指向 ${to}`,
    body: `原来指向的 ${from} 已经不在了，多半是你把 OpenDots 的文件夹挪了位置，登录时启动的改成了这一份。挪了以后、打开这一份之前的那次登录不会自启，这没法补救。`,
  };
}

export const autostartHandlers: H = {
  "autostart.repointed"(d, cmd) {
    if (!PLATFORM_ACTORS.has(cmd.actor)) reject("forbidden", "自启改了指向的提醒只能由平台自己提交");
    const { from, to } = cmd.body.payload;
    const id = `ntf:autostart_repointed:${cmd.commandId}`;
    // 每条命令都要产生事件：已经发过的按 conflict 拒绝，平台当作已经做完
    if (d.get("notifications", id)) reject("conflict", "这次自启改指向已经提醒过了");
    const { title, body } = autostartRepointedText(from, to);
    notify(d, "autostart_repointed", title, body, { id });
    d.result = { notificationId: id };
  },
};
