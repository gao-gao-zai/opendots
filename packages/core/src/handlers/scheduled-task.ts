// SPDX-License-Identifier: GPL-3.0-or-later
// 定时任务（m5-spec 第 7 节）：申请、批准和拒绝、你直接建和改、到点触发、Dot 删除时撤掉。C 块的文件；骨架只留入口。
// request.ts（D 块）的 schedule_request 分支、watchdog.ts 的 schedule_due 分支转调这里（m5-spec 第 14 节"文件冲突"）。
import type { CommandOf, Request } from "@opendots/contracts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import { notImplemented } from "./helpers.ts";

type H = Pick<
  HandlerMap,
  "schedule.request" | "schedule.cancel" | "schedule.create" | "schedule.update" | "schedule.pause" | "schedule.resume" | "schedule.delete"
>;

type WatchdogPayload = CommandOf<"watchdog.fire">["payload"];

/**
 * 你回复 schedule_request（m5-spec 7.3）：拒绝走这里（request.respond）；批准走带 fromRequestId 的 schedule.create。
 * request.ts 的 respondPlatform 转调。
 */
export function respondScheduleRequest(_d: Draft, _r: Request, _optionId: string | null, _text: string | null): void {
  notImplemented("schedule_request 的回复（C 块，core/src/handlers/scheduled-task.ts）");
}

/** 看门狗的 schedule_due（m5-spec 7.4）：到点投递，算下一次，错过的按 catchUp 补跑或记下。watchdog.ts 转调。 */
export function scheduleDueFired(_d: Draft, _p: WatchdogPayload): void {
  notImplemented("schedule_due（C 块，core/src/handlers/scheduled-task.ts）");
}

/**
 * Dot 没了（m5-spec 7.1）：它的定时任务都转 deleted，待批的申请撤销。现在没有删除 Dot 的命令（dot.delete），
 * 没有调用点；以后加删除 Dot 时在那里调它。
 */
export function onDotDeleted(_d: Draft, _dotId: string): void {
  notImplemented("Dot 删除时撤掉定时任务（C 块，core/src/handlers/scheduled-task.ts）");
}

const todo = (what: string) => () => notImplemented(`${what}（C 块，core/src/handlers/scheduled-task.ts）`);

export const scheduledTaskHandlers: H = {
  "schedule.request": todo("schedule.request"),
  "schedule.cancel": todo("schedule.cancel"),
  "schedule.create": todo("schedule.create"),
  "schedule.update": todo("schedule.update"),
  "schedule.pause": todo("schedule.pause"),
  "schedule.resume": todo("schedule.resume"),
  "schedule.delete": todo("schedule.delete"),
};
