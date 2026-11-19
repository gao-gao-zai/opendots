// SPDX-License-Identifier: GPL-3.0-or-later
// 外部程序的令牌（m5-spec 第 5 节）：新建、改名、吊销、领取；actor=client 的入口核对（档位、字段级的限制）；到期提醒。
// D 块的文件；骨架只留入口。decide.ts 对 actor=client 的命令先调 checkClientCommand，watchdog.ts 的 api_token_expiring 分支转调这里。
import type { Command, CommandOf } from "@opendots/contracts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import { notImplemented, reject } from "./helpers.ts";

type H = Pick<HandlerMap, "api_token.create" | "api_token.update" | "api_token.revoke" | "api_token.claim">;

type WatchdogPayload = CommandOf<"watchdog.fire">["payload"];

/**
 * actor=client 的命令先过这一关（m5-spec 5.4、5.6）：令牌（命令编号里的 tokenId）有效、档位够（CLIENT_COMMAND_SCOPE）、
 * 字段级的限制（CLIENT_FORBIDDEN_SETTING_PATHS 等）。不过就 reject。
 * 骨架：外部程序还不能发任何命令，一律 forbidden。
 */
export function checkClientCommand(_d: Draft, _cmd: Command): void {
  reject("forbidden", "外部程序的命令还没实现（D 块，core/src/handlers/api-token.ts）");
}

/** 看门狗的 api_token_expiring（m5-spec 5.2）：快到期的令牌提醒你一次。watchdog.ts 转调。 */
export function apiTokenExpiringFired(_d: Draft, _p: WatchdogPayload): void {
  notImplemented("api_token_expiring（D 块，core/src/handlers/api-token.ts）");
}

const todo = (what: string) => () => notImplemented(`${what}（D 块，core/src/handlers/api-token.ts）`);

export const apiTokenHandlers: H = {
  "api_token.create": todo("api_token.create"),
  "api_token.update": todo("api_token.update"),
  "api_token.revoke": todo("api_token.revoke"),
  "api_token.claim": todo("api_token.claim"),
};
