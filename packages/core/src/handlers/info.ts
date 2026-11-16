// SPDX-License-Identifier: GPL-3.0-or-later
// 信息搜集任务（m2-spec 第 4 节）。D 块的文件：第 0 步只放占位。
import type { Request } from "@opendots/contracts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import { reject } from "./helpers.ts";
import type { ResultCtx } from "./results.ts";

type H = Pick<HandlerMap, "info.start" | "info.usage" | "info.stop">;

export const infoHandlers: H = {
  "info.start"() {
    reject("bad_request", "未实现");
  },

  "info.usage"() {
    reject("bad_request", "未实现");
  },

  "info.stop"() {
    reject("bad_request", "未实现");
  },
};

/**
 * 你回复 info_approval 请求（m2-spec 4.2）：approve 转 queued；reject 转 stopped，理由以 source=user 投给 Dot。
 * 由 handlers/request.ts 的 respondPlatform 转调；请求照平台请求的约定直接转 resolved。
 * 第 0 步的空实现：拒绝（D 块填）。
 */
export function respondInfoApproval(_d: Draft, _r: Request, _optionId: string | null, _text: string | null): void {
  reject("bad_request", "未实现");
}

/**
 * info.run 的结果（m2-spec 4.1 第 6 条、4.5）：把 InfoTask 改成结束状态，给 Dot 投递。
 * 由 handlers/results.ts 的 HANDLE 转调。第 0 步的空实现：什么都不做（D 块填）。
 */
export function onInfoRunResult(_d: Draft, _x: ResultCtx<"info.run">): void {}

/**
 * 任务单结束时停下挂在上面的信息搜集任务（m2-spec 2.4）：awaiting_approval、queued 的当场转 stopped，
 * running 的记 stopRequestedBy=work_order 并让执行器停下 info.run。返回每个任务的去向，A 块写进取消通知或工具结果。
 * 第 0 步的空实现：返回空列表（D 块填，A 块转调）。
 */
export function stopInfoTasksOf(_d: Draft, _workOrderId: string): InfoTaskStopOutcome[] {
  return [];
}

/** stopInfoTasksOf 返回的一项。 */
export interface InfoTaskStopOutcome {
  infoTaskId: string;
  /** 停之前的状态。 */
  before: "awaiting_approval" | "queued" | "running";
  /** stopped：当场停下；stopping：在跑，等 info.run 的结果回来再转 stopped。 */
  outcome: "stopped" | "stopping";
}

/**
 * 重启对账时还在跑的信息搜集任务（m2-spec 4.8、7.8 第 1 条）：有人要求停的转 stopped，其余转 interrupted，告诉 Dot。
 * 返回写进重启摘要的行；没有就返回空数组，摘要和 M1 一样。占位：D 块填。
 */
export function reconcileInfoTasks(_d: Draft): string[] {
  return [];
}
