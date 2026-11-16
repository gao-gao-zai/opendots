// SPDX-License-Identifier: GPL-3.0-or-later
// 纯逻辑：决策函数、状态机、编号规则（m1-spec 9.1）。不依赖 Node API，不做读写。
export * from "./state.ts";
export * from "./draft.ts";
export * from "./memory.ts";
export * from "./decide.ts";
export * from "./envelope.ts";
export * from "./board.ts";
// 信息搜集结果的文字版（info_result 投递、info_read、运行器另存的 result.md 共用一份）和一个 Dot 某天的信息搜集花费（3.7）。
export { formatInfoResult, infoCostOf } from "./handlers/info.ts";
// 一个 Dot 某天的花费和本地日期（3.7）：schedule 启动排着的信息搜集前核对日花费上限，口径和 DotRuntime.costToday 一样。
export { dotCostOnDay, localDate } from "./cost.ts";
// 模型巡检到没到点的纯计算（m2-spec 5.2）：看门狗（server/src/watchdog/rules.ts）和决策函数用同一份。
export { patrolDueAt, patrolIntervalMs, runStartOf } from "./patrol.ts";
