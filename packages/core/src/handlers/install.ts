// SPDX-License-Identifier: GPL-3.0-or-later
// 换了安装位置（m6-spec 4.9 第 2 点）：install.moved 发一条收件箱通知 install_moved，链到令牌页（网页的 NotificationCard）。
// 平台内部的命令，不进 HTTP 的命令路由：服务启动时核对 <配置目录>/install.json（server 的 runtime/install-record.ts），
// 变了、而且有生效的外部程序令牌时提交。同一次变化的 commandId 一样（按上次的记录拼），重复提交由命令回执去重；
// 通知编号也由 commandId 定，万一回执没挡住（比如回执丢了）也不发第二条。
import type { InstallLocation } from "@opendots/contracts";
import type { HandlerMap } from "../decide.ts";
import { notify, reject } from "./helpers.ts";

type H = Pick<HandlerMap, "install.moved">;

/** 平台内部的命令：只认平台自己提交的。 */
const PLATFORM_ACTORS = new Set(["runtime", "startup"]);

/** spec 4.9 第 2 点的原话：标题加正文第一句连起来读。 */
export const INSTALL_MOVED_TITLE = "OpenDots 的安装位置变了";
export const INSTALL_MOVED_TEXT = "加进 Claude、Codex 的 opendots-mcp 命令要重新复制";
/** 位置不明（没有 install.json，但已经有生效的令牌）：不知道你加的命令是不是这次的位置。 */
export const INSTALL_UNKNOWN_TITLE = "OpenDots 的安装位置可能变了";
export const INSTALL_UNKNOWN_TEXT = "没有找到上次的安装位置记录，加进 Claude、Codex 的 opendots-mcp 命令可能要重新复制";

const line = (l: InstallLocation): string => `${l.nodeExe} ${l.mcpShim ?? "（找不到 opendots-mcp）"}`;

/** 通知的标题和正文。previous 为 null 是位置不明。 */
export function installMovedText(previous: InstallLocation | null, current: InstallLocation): { title: string; body: string } {
  if (previous === null) {
    return { title: INSTALL_UNKNOWN_TITLE, body: `${INSTALL_UNKNOWN_TEXT}：在设置的令牌页复制这次的命令，和你加的对一下。\n现在：${line(current)}` };
  }
  return { title: INSTALL_MOVED_TITLE, body: `${INSTALL_MOVED_TEXT}：在设置的令牌页复制新的命令。\n原来：${line(previous)}\n现在：${line(current)}` };
}

export const installHandlers: H = {
  "install.moved"(d, cmd) {
    if (!PLATFORM_ACTORS.has(cmd.actor)) reject("forbidden", "安装位置的提醒只能由平台自己提交");
    const { previous, current } = cmd.body.payload;
    const id = `ntf:install_moved:${cmd.commandId}`;
    // 每条命令都要产生事件：已经发过的按 conflict 拒绝，平台当作已经做完
    if (d.get("notifications", id)) reject("conflict", "这次安装位置的变化已经提醒过了");
    const { title, body } = installMovedText(previous, current);
    notify(d, "install_moved", title, body, { id });
    d.result = { notificationId: id };
  },
};
