// SPDX-License-Identifier: GPL-3.0-or-later
export { nextOccurrence, localParts, localToUtc, canonicalTimeZone } from "./schedule-time.ts";
// 纯逻辑：决策函数、状态机、编号规则（m1-spec 9.1）。不依赖 Node API，不做读写。
export * from "./state.ts";
export { answerLine } from "./handlers/questions.ts";
export * from "./visibility.ts";
export * from "./draft.ts";
export * from "./memory.ts";
export * from "./decide.ts";
export * from "./envelope.ts";
export * from "./board.ts";
// 信息搜集结果的文字版（info_result 投递、info_read、运行器另存的 result.md 共用一份）。
export { formatInfoResult } from "./handlers/info.ts";
export { reportedSpend } from "./handlers/spend.ts";
// 一个 Dot 某一天的花费（3.7）：DotRuntime.costToday 和 schedule 启动排着的信息搜集前共用这一份；本地日期和它的 UTC 时间范围。
export { capStatus, dotCostOnDay, infoCostOf, localDate, localDayRange, reachedUsd, type CapHit, type CapStatusOptions, type DayRange } from "./cost.ts";
// 模型巡检到没到点的纯计算（m2-spec 5.2）：看门狗（server/src/watchdog/rules.ts）和决策函数用同一份。
export { patrolDueAt, patrolIntervalMs, runStartOf } from "./patrol.ts";
// 任务单截止时间的解析和核对（m2-spec 2.4）：测试用的假宿主（server/src/dot/testing/fake-host.ts）照同一份拒绝。
export { parseDeadline } from "./handlers/workorder-rules.ts";
// 压缩的决策函数（m3-spec 8.2，D 块）：测试用的假宿主照同一份处理。
export { compactionHandlers } from "./handlers/compaction.ts";
// 外部大脑的实际上限和触发点（m5-spec 2.11）：读接口的 Dot 列表、ExternalDotRuntime 照同一份算（审查 DOT-1）；
// 手动覆盖的窗口看 Dot 现在的大脑（windowOverrideOf），驱动开会话、恢复时也用它。
export { externalUsageLimits, windowOverrideOf } from "./handlers/compaction.ts";
// Dot 写的标题不能有换行和控制字符（agent.spawn、work_order.open、work_order.create）：假宿主照同一份拒绝。
export { checkTitle } from "./handlers/helpers.ts";
// 换了安装位置的通知文字（m6-spec 4.9 第 2 点）：server 的 install-record.ts 记日志、测试核对文字用同一份。
export { INSTALL_MOVED_TEXT, INSTALL_MOVED_TITLE, INSTALL_UNKNOWN_TEXT, INSTALL_UNKNOWN_TITLE, installMovedText } from "./handlers/install.ts";
// 自启改了指向的通知文字（m6-spec 6.5）：server 的 control/autostart-flow.ts 发托盘气泡、测试核对文字用同一份。
export { autostartRepointedText } from "./handlers/autostart.ts";
// 记忆索引和用户档案的文字（m3-spec 4.4、4.5，A 块）：系统提示词、dot_memory_index、网页共用。
export * from "./agent-memory/index-text.ts";
export * from "./agent-memory/profile-text.ts";
// 记忆和档案的核对规则（单行、长度、来源编号、同名，m3-spec 5.2）：测试用的假宿主照同一份拒绝。
export * from "./agent-memory/rules.ts";
// 外部智能体条目（m4-spec 2.3、6.1、8.2，A 块）：内置条目的样子、所有条目的列表、状态目录名。Dot 的 capabilities 和假宿主用。
export { allRuntimes, builtinRuntime, fallbackCapabilities, stateDirName, unusableReason } from "./handlers/runtime-records.ts";
export { sha256Hex } from "./sha256.ts";
// 数据目录搬家后的路径改写（m5-spec 13.4，E 块）：server 的投影（store/path-rewrite.ts）和内存读模型用同一份。
export * from "./path-rewrite.ts";

export * from "./host-write.ts";

export * from "./skill-catalog.ts";
export { approvalReviewContext, approvalReviewRequestHash, approvalReviewPolicyHash, approvalReviewProblem } from "./approval-review.ts";
export * from "./model-catalog.ts";

export { skillSnapshotForDot } from "./handlers/skills-models.ts";
export { managedSources, mergeProblem, orderRefScope } from "./managed-merge.ts";
export { goalBudgetProblem, goalCost, unresolvedCost } from "./goal-cost.ts";
export { legacyWork } from "./legacy-work.ts";
export { repairScopeCurrent } from "./managed-repair.ts";
export { managedAgentProblem, managedCheckpointProblem, managedResponseProblem } from "./handlers/goals.ts";
export { workflowAgentProblem, workflowEffectBlockers, workflowPlanHash, workflowArtifactProblem } from "./handlers/workflow-state.ts";
// 没有沙箱的服务器上完全访问的 Codex，你认没认过这条风险（m7-spec 8.3）：监工开会话前兜底用同一份。
export { noSandboxRiskCleared } from "./handlers/agent.ts";
export * from "./managed-context.ts";
export { workspacePathKey } from "./workspace-path.ts";

export { coordinationProjection } from "./task-duties.ts";
