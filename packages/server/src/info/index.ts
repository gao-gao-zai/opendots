// SPDX-License-Identifier: GPL-3.0-or-later
// 信息搜集的运行器（m2-spec 第 4 节）。D 块的目录：第 0 步只放动作处理函数的占位。
import { emptyInfoUsage, type EffectResultOf } from "@opendots/contracts";
import type { EffectHandler } from "../types.ts";

/**
 * 运行器要用的东西（读模型、数据目录、搜索来源、远程 MCP、模型、时钟等），D 块按需加字段。
 * 由 server/src/effects/registry.ts 的 EffectRegistryDeps.info 带进来；第 0 步没有调用方传它。
 */
export type InfoEffectDeps = Record<string, never>;

/**
 * info.run 动作（m2-spec 4.1）：跑一次信息搜集，返回 completed / failed / stopped 和累计用量。
 * 第 0 步的空实现：一律以 failed 返回"未实现"（D 块填）。第 0 步不会产生 info.run 动作，走不到这里。
 */
export function createInfoRunHandler(_deps: InfoEffectDeps | undefined): EffectHandler<"info.run"> {
  return async (): Promise<EffectResultOf<"info.run">> => ({
    status: "failed",
    failure: { kind: "other", message: "未实现" },
    partial: null,
    usage: emptyInfoUsage(),
  });
}
