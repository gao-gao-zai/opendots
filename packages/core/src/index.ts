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
// 模型巡检到没到点的纯计算（m2-spec 5.2）：看门狗（server/src/watchdog/rules.ts）和决策函数用同一份。
export { patrolDueAt, patrolIntervalMs, runStartOf } from "./patrol.ts";
// 任务单截止时间的解析和核对（m2-spec 2.4）：测试用的假宿主（server/src/dot/testing/fake-host.ts）照同一份拒绝。
export { parseDeadline } from "./handlers/workorder-rules.ts";
