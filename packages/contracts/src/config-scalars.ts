// SPDX-License-Identifier: GPL-3.0-or-later
import {
  COMPACTION_SETTING_RANGES, compactionSettingsProblems, Settings, settingRangeProblem,
} from "./settings.ts";

type ScalarValue = number | boolean | string | null;
type FieldDescription = { label: string; unit: string; impact: string; example: ScalarValue; hint: string };

/**
 * 固定标量目录，不包含原有 14 项、身份引用、自由文本、路径、沙箱或复杂对象。
 * 这里只描述可提议的值，不授予写权限。审批开关等敏感项仍须本人逐次批准；
 * 不修改 CLIENT_FORBIDDEN_SETTING_PATHS，也不能由自动审核批准修改自身政策。
 */
export const EXTRA_CONFIG_FIELDS = {
  "runaway.toolCallsPerBatch": { label: "每批工具调用上限", unit: "次", impact: "影响 Dot 每批投递的失控保护。调高会延后自动暂停并可能增加费用，不增加可用工具或权限。", example: 30, hint: "正整数；每批投递重新计数。" },
  "runaway.modelRequestsPerBatch": { label: "每批模型请求上限", unit: "次", impact: "影响 Dot 每批投递的失控保护。调高会延后自动暂停并可能增加费用。", example: 40, hint: "正整数；每批投递重新计数。" },
  "runaway.dailyCostUsd": { label: "每个 Dot 默认日预算", unit: "美元", impact: "影响沿用默认日预算的 Dot。调高或设为 null 会放宽费用保护；已有单独预算仍保留。金额上限不保证零超额。", example: 5, hint: "有限正数或 null；null 表示不设日上限，不是继承。" },
  "usage.warnAbsoluteTokens": { label: "压缩触发绝对 token 数", unit: "token", impact: "影响后续上下文压缩判断。调低可能更频繁压缩并增加摘要费用；不立即压缩现有会话。", example: 150000, hint: "1000–10000000 的整数。触发点还受窗口比例限制。" },
  "usage.warnFraction": { label: "压缩触发窗口比例", unit: "比例", impact: "影响后续压缩触发点。过低可能频繁压缩；必须小于硬上限比例。", example: 0.8, hint: "0.05–1 的有限数，且小于 usage.hardFraction；0.8 表示 80%。" },
  "usage.hardFraction": { label: "上下文硬上限比例", unit: "比例", impact: "影响后续紧急压缩判断。必须大于普通压缩触发比例；调高可能更接近模型窗口上限。", example: 0.95, hint: "0.05–1 的有限数，且大于 usage.warnFraction；0.95 表示 95%。" },
  "watchdog.intervalSec": { label: "看门狗检查间隔", unit: "秒", impact: "影响后续异常检查频率。缩短可能增加检查负载；不能据保存回执判断已经检查。", example: 30, hint: "正整数秒。" },
  "watchdog.runningSilentMin": { label: "运行中无动静阈值", unit: "分钟", impact: "影响后续运行无动静的判定。调低可能更早报告异常。", example: 10, hint: "有限正数分钟，允许小数。" },
  "watchdog.stoppingTimeoutMin": { label: "停止超时阈值", unit: "分钟", impact: "影响后续停止超时判定。过短可能把正常停止过程判为超时。", example: 2, hint: "有限正数分钟，允许小数。" },
  "watchdog.approvalRemindMin": { label: "审批等待提醒时间", unit: "分钟", impact: "影响后续审批等待提醒。不会批准、拒绝或撤销任何请求。", example: 15, hint: "有限正数分钟，允许小数。" },
  "watchdog.approvalRepeatMin": { label: "审批重复提醒间隔", unit: "分钟", impact: "影响后续审批重复提醒频率。缩短可能增加提醒；审批权限不变。", example: 30, hint: "有限正数分钟，允许小数。" },
  "watchdog.blockingQuestionMin": { label: "阻塞提问提醒时间", unit: "分钟", impact: "影响后续等待阻塞提问回复的提醒；不会代替用户回答。", example: 10, hint: "有限正数分钟，允许小数。" },
  "watchdog.asyncQuestionMin": { label: "异步提问提醒时间", unit: "分钟", impact: "影响后续异步提问提醒；不会替用户选择答案。", example: 30, hint: "有限正数分钟，允许小数。" },
  "watchdog.drainCommandsMin": { label: "中断后等待命令时间", unit: "分钟", impact: "影响中断后等待命令收尾的阈值。过短可能提前判为收尾超时。", example: 2, hint: "有限正数分钟，允许小数。" },
  "watchdog.finishingStuckMin": { label: "收尾停滞阈值", unit: "分钟", impact: "影响后续收尾停滞判定。过短可能把正常收尾判为异常。", example: 30, hint: "有限正数分钟，允许小数。" },
  "watchdog.idleCloseMin": { label: "空闲进程关闭阈值", unit: "分钟", impact: "影响后续空闲进程处理。缩短可能增加进程关闭和再次启动的次数。", example: 10, hint: "有限正数分钟，允许小数。" },
  "executor.maxAttempts": { label: "执行动作重试上限", unit: "次", impact: "影响后续执行动作重试。调高可能重复更多尝试、占用资源并增加费用，不批准执行命令。", example: 5, hint: "正整数。" },
  "executor.steerMergeWindowMs": { label: "插话合并窗口", unit: "毫秒", impact: "影响后续插话合并时机。调高可能延迟投递；设为 0 不等待合并。", example: 300, hint: "非负整数毫秒，允许 0。" },
  "workspace.maxNewFileMB": { label: "检查点新文件大小上限", unit: "MB", impact: "影响后续检查点接纳的新文件大小。调高可能增加磁盘和提交负担，不扩大工作区访问权限。", example: 50, hint: "有限正数 MB，允许小数。" },
  "approvalReview.enabled": { label: "启用自动审核", unit: "开关", impact: "改变审批处理政策，须本人单独批准。启用后可检查已有待处理请求；原生审核在新开或恢复 Agent 会话时采用，独立审核可能外发脱敏上下文并收费。不会扩大平台权限，不能由自动审核批准此修改。", example: false, hint: "仅 true 或 false；本人逐次确认，不授予通用设置权限。" },
  "approvalReview.reviewSpawns": { label: "自动审核派活请求", unit: "开关", impact: "改变派活审批处理政策，须本人单独批准。总开关启用后可由独立模型审核派活并产生 API 费用；仍受任务范围、机器授权和权限上限限制，不能由自动审核批准此修改。", example: false, hint: "仅 true 或 false；受 approvalReview.enabled 控制，缺少独立模型时拒绝相关请求。" },
  "approvalReview.timeoutSec": { label: "独立审核单次超时", unit: "秒", impact: "影响独立模型审核等待时间。超时拒绝本次请求；不改变原生审核能力或平台权限。", example: 30, hint: "5–120 的整数秒。" },
  "approvalReview.maxRequestsPerDay": { label: "独立审核每日次数上限", unit: "次", impact: "调高会放宽独立模型审核次数保护，可能增加费用；不代表原生审核次数或费用上限。", example: 100, hint: "1–10000 的整数。" },
  "approvalReview.dailyCostUsd": { label: "独立审核每日预算", unit: "美元", impact: "调高或设为 null 会放宽独立审核费用保护。此为软上限，不限制原生审核费用；有金额上限但计费信息不全时拒绝相关审核。", example: 1, hint: "有限正数或 null；null 表示不设独立审核日金额上限。" },
  "patrol.stallPatrols": { label: "连续无进展巡检次数", unit: "次", impact: "影响后续停滞判定。调低可能更早报告停滞，不改变巡检间隔。", example: 3, hint: "正整数。" },
  "rules.repeatedErrorCount": { label: "重复错误提醒阈值", unit: "次", impact: "影响后续重复错误规则检查。调高会延后提醒。", example: 3, hint: "正整数。" },
  "rules.commandLoopCount": { label: "命令循环提醒阈值", unit: "次", impact: "影响后续命令循环规则检查。调高会延后提醒，不批准循环执行。", example: 5, hint: "正整数。" },
  "rules.failedTurnsCount": { label: "失败轮次提醒阈值", unit: "轮", impact: "影响后续连续失败规则检查。调高会延后提醒。", example: 3, hint: "正整数。" },
  "rules.stepAgentsWarn": { label: "单步骤 Agent 数量提醒阈值", unit: "个", impact: "影响后续单步骤派活过多提醒，不改变实际并发或派活审批。", example: 4, hint: "正整数。" },
  "rules.unacceptedHours": { label: "未验收提醒时间", unit: "小时", impact: "影响后续任务单长时间未验收提醒，不会自动验收任务。", example: 2, hint: "有限正数小时，允许小数。" },
  "dots.mailPerPairPerHour": { label: "每对 Dot 每小时消息上限", unit: "条", impact: "影响后续 Dot 间消息限频。调高可能增加唤醒和模型费用，不改变通信范围。", example: 20, hint: "正整数条每小时。" },
  "dots.dotWakesPerHour": { label: "Dot 每小时唤醒上限", unit: "次", impact: "影响后续 Dot 唤醒限频。调高可能增加运行和费用。", example: 30, hint: "正整数次每小时。" },
  "dots.workOrdersPerHour": { label: "每小时任务单申请上限", unit: "张", impact: "影响后续任务单申请限频。调高可能增加工作量，不代替建单审批。", example: 20, hint: "正整数张每小时。" },
  "dots.boardMaxChars": { label: "Dot 公告板字数上限", unit: "字", impact: "影响后续公告板内容处理。调低可能缩短可提交内容，调高可能增加上下文负担。", example: 12000, hint: "正整数字。" },
  "dots.forwardedReportMaxChars": { label: "转发报告单条字数上限", unit: "字", impact: "影响后续转发报告长度。调低可能截短报告，调高可能增加上下文和费用。", example: 8000, hint: "正整数字。" },
  "dots.forwardedReportsMax": { label: "转发报告数量上限", unit: "条", impact: "影响后续转发报告数量。调高可能增加上下文和费用，不改变报告受众。", example: 5, hint: "正整数。" },
  "dots.mailMaxDepth": { label: "Dot 消息回复链上限", unit: "层", impact: "影响后续回复链检查。调高可能增加往复通信和费用，不重发已拒绝消息。", example: 8, hint: "1–50 的整数层；非回复消息层数为 0。" },
  "dots.pendingProposalsMax": { label: "待处理 Dot 提议上限", unit: "条", impact: "影响后续 dot_propose 申请上限。调高不会批准现有提议或创建 Dot。", example: 3, hint: "1–20 的整数。" },
  "info.maxCostUsd": { label: "每次信息搜集金额上限", unit: "美元", impact: "只影响之后新建的信息搜集任务。调高或设为 null 会放宽费用保护；实际费用可能超过软上限。", example: 1, hint: "有限正数或 null；null 表示不设单次金额上限。" },
  "info.timeoutMin": { label: "每次信息搜集超时", unit: "分钟", impact: "只影响之后新建的信息搜集任务。调高可能增加耗时和费用，不延长已登记任务。", example: 10, hint: "有限正数分钟，允许小数。" },
  "info.fetchMaxBytes": { label: "单页抓取大小上限", unit: "字节", impact: "只影响之后新建的信息搜集任务的内置抓取。超过大小的响应可能被截断，不改变联网审批或 MCP 工具权限。", example: 5242880, hint: "正整数字节。" },
  "info.webQuestionMaxChars": { label: "联网搜集问题字数上限", unit: "字", impact: "影响之后联网搜集申请的问题长度校验，不放宽可读取目录或联网审批。", example: 2000, hint: "正整数字。" },
  "info.webRequiresApproval": { label: "联网搜集须审批", unit: "开关", impact: "改变之后新建联网搜集任务的审批要求，须本人单独批准。false 会取消此项联网审批保护；不批准现有待处理任务，不扩大本地目录或 MCP 权限。", example: true, hint: "仅 true 或 false；false 表示新联网搜集申请不再要求此项审批。" },
  "compaction.keepRecentTokens": { label: "压缩保留原文 token 数", unit: "token", impact: "下次压缩采用。调低减少保留原文，调高可能增加上下文负担。", example: 20000, hint: "0–2000000 的整数。" },
  "compaction.reserveTokens": { label: "摘要回复预留 token 数", unit: "token", impact: "下次压缩采用。调高为摘要预留更多空间，也减少可用输入空间。", example: 16384, hint: "1–65536 的整数。" },
  "compaction.flushMaxModelRequests": { label: "压缩存记忆模型请求上限", unit: "次", impact: "下次压缩存记忆阶段采用。调高可能增加费用，调低可能提前结束记忆整理。", example: 8, hint: "1–100 的整数。" },
  "compaction.flushMaxToolCalls": { label: "压缩存记忆工具调用上限", unit: "次", impact: "下次压缩存记忆阶段采用。调高可能增加工具调用，不改变工具权限。", example: 20, hint: "1–500 的整数。" },
  "compaction.userMessagesMaxChars": { label: "压缩携带用户原话字数", unit: "字", impact: "下次压缩采用。调低减少带入新会话的原话，调高增加上下文；不会改写保存的用户消息。", example: 6000, hint: "0–50000 的整数。" },
  "compaction.summaryMaxChars": { label: "压缩摘要字数上限", unit: "字", impact: "下次压缩采用。调低可能丢失细节或导致摘要超限，调高增加上下文负担。", example: 30000, hint: "1000–200000 的整数。" },
  "compaction.autoFailuresMax": { label: "自动压缩连续失败上限", unit: "次", impact: "影响后续自动压缩保护。调高允许更多失败重试并可能增加费用，不清除已有失败记录。", example: 3, hint: "1–100 的整数。" },
  "compaction.maxPerHour": { label: "每小时压缩次数上限", unit: "次", impact: "影响后续自动和紧急压缩限频。调高可能增加模型费用，不立即触发压缩。", example: 6, hint: "1–120 的整数。" },
  "memory.indexMaxLines": { label: "记忆索引行数上限", unit: "行", impact: "下次压缩或新开会话构建索引时采用。调低减少索引内容，调高增加系统提示负担，不删除现有记忆。", example: 200, hint: "1–5000 的整数。" },
  "memory.indexMaxBytes": { label: "记忆索引字节上限", unit: "字节", impact: "下次压缩或新开会话构建索引时采用。按 UTF-8 字节计算，调高可能增加上下文，不删除现有记忆。", example: 25600, hint: "1–262144 的整数，按 UTF-8 字节。" },
  "memory.entryMaxChars": { label: "单条记忆正文字数上限", unit: "字", impact: "对后续记忆写入采用。调低可能拒绝较长的新内容，不截断已保存记忆。", example: 8000, hint: "1–20000 的整数。" },
  "memory.maxEntriesPerDot": { label: "每个 Dot 记忆条数上限", unit: "条", impact: "对后续记忆写入采用。调低可能阻止继续新增，不删除超出上限的现有记忆。", example: 500, hint: "1–10000 的整数。" },
  "memory.profileMaxChars": { label: "用户档案字数上限", unit: "字", impact: "对后续档案写入采用。调高可能增加每次模型请求的上下文，不直接改写档案。", example: 4000, hint: "1–20000 的整数。" },
  "dotBrain.idleStopMin": { label: "外部大脑空闲停止时间", unit: "分钟", impact: "影响外部大脑进程的空闲停止处理。0 表示不因空闲停止，可能持续占用进程资源。", example: 30, hint: "有限非负数分钟，允许小数；0 表示不停。" },
  "dotBrain.codexAutoCompactFraction": { label: "Codex 大脑自动压缩比例", unit: "比例", impact: "影响之后下发给 Codex 大脑的自动压缩阈值。已有进程不保证立即采用，不改变模型窗口或权限。", example: 0.9, hint: "0.05–1 的有限数；0.9 表示 90%。" },
  "dotBrain.toolTimeoutSec": { label: "外部大脑工具调用超时", unit: "秒", impact: "影响外部大脑等待 MCP 工具调用的超时。调高可能延长等待，不增加工具权限。", example: 120, hint: "正整数秒。" },
  "dotBrain.compactTimeoutSec": { label: "外部大脑压缩超时", unit: "秒", impact: "影响后续外部大脑压缩等待。过短可能造成压缩超时，不立即触发压缩。", example: 600, hint: "正整数秒。" },
  "dotBrain.summaryTimeoutSec": { label: "外部大脑摘要超时", unit: "秒", impact: "影响后续外部大脑摘要等待。过短可能造成摘要超时，不立即生成摘要。", example: 300, hint: "正整数秒。" },
  "dotBrain.claudeCacheTtl": { label: "Claude 大脑缓存时长", unit: "枚举", impact: "影响之后发给 Claude 大脑的缓存时长选项，可能改变缓存费用；已有缓存及进程不保证立即改变。", example: "1h", hint: "仅字符串 1h 或 5m；分别表示 1 小时、5 分钟。" },
  "dotBrain.reseedMaxChars": { label: "Claude 钩子直接补回字数", unit: "字", impact: "影响后续 Claude 钩子补回内容的大小。调高可能增加提示负担，不改写已经发送的内容。", example: 10000, hint: "正整数字；Settings 契约未规定最大值。" },
  "budget.dotMonthlyUsd": { label: "每个 Dot 默认月预算", unit: "美元", impact: "影响沿用默认月预算的 Dot。调高或设为 null 会放宽费用保护，保留单独覆盖值；金额上限不保证零超额。", example: 30, hint: "有限数且至少 0.01，或 null；null 表示不设默认月上限。" },
  "budget.totalDailyUsd": { label: "平台每日预算", unit: "美元", impact: "影响平台总日预算保护。调高或设为 null 可能允许更多费用；调低到已用金额以下可能影响后续执行，金额上限不保证零超额。", example: 10, hint: "有限数且至少 0.01，或 null；null 表示不设平台日上限。" },
  "budget.totalMonthlyUsd": { label: "平台每月预算", unit: "美元", impact: "影响平台总月预算保护。调高或设为 null 可能允许更多费用；调低到已用金额以下可能影响后续执行，金额上限不保证零超额。", example: 100, hint: "有限数且至少 0.01，或 null；null 表示不设平台月上限。" },
  "budget.warnPercent": { label: "预算提醒百分比", unit: "%", impact: "影响后续预算提醒阈值，不调整预算金额或恢复暂停任务。", example: 80, hint: "1–100 的整数；80 表示 80%。" },
  "budget.autoResume": { label: "预算周期自动恢复", unit: "开关", impact: "true 允许在下一预算周期自动恢复因预算暂停的 Dot，可能重新产生费用；须本人明确批准，不代替其他暂停或权限审批。", example: true, hint: "仅 true 或 false；false 禁用此项预算周期自动恢复。" },
  "budget.interruptMetered": { label: "预算耗尽中断计量 Agent", unit: "开关", impact: "false 会取消达到上限时打断运行中有计量 Agent 的保护，可能继续产生费用；true 可能中断在途工作，须本人明确批准。", example: true, hint: "仅 true 或 false；不保证费用绝不超额。" },
  "schedules.minIntervalMin": { label: "定时任务最小间隔", unit: "分钟", impact: "影响后续定时任务间隔校验。调低允许更频繁的定时任务并可能增加费用，不创建、批准或立即触发任务。", example: 60, hint: "15–1440 的整数分钟。" },
  "schedules.maxPerDot": { label: "每个 Dot 定时任务上限", unit: "个", impact: "影响后续定时任务申请上限。调高不批准现有申请，调低不代表已有定时任务已取消。", example: 10, hint: "正整数。" },
  "notify.pendingRequests": { label: "待处理请求系统通知", unit: "开关", impact: "影响所有浏览器后续待处理请求系统通知。关闭可能错过提醒，不改变请求状态或审批。", example: true, hint: "仅 true 或 false；仍受浏览器通知授权影响。" },
  "notify.dotQuestion": { label: "Dot 提问系统通知", unit: "开关", impact: "影响所有浏览器后续 Dot 提问系统通知。关闭可能错过提醒，不代答问题。", example: true, hint: "仅 true 或 false；仍受浏览器通知授权影响。" },
  "notify.workOrderFinished": { label: "任务单结束系统通知", unit: "开关", impact: "影响所有浏览器后续任务单完成或失败系统通知，不改变任务结果。", example: true, hint: "仅 true 或 false；仍受浏览器通知授权影响。" },
  "notify.dotTrouble": { label: "Dot 异常系统通知", unit: "开关", impact: "影响所有浏览器后续 Dot 暂停或异常系统通知。关闭可能错过故障提醒，不关闭失控保护。", example: true, hint: "仅 true 或 false；仍受浏览器通知授权影响。" },
  "notify.budget": { label: "预算系统通知", unit: "开关", impact: "影响所有浏览器后续预算系统通知。关闭可能错过费用提醒，不取消预算上限。", example: true, hint: "仅 true 或 false；仍受浏览器通知授权影响。" },
  "notify.vault": { label: "密钥库系统通知", unit: "开关", impact: "影响所有浏览器后续密钥库系统通知。关闭可能错过提醒，不解锁密钥库或变更密钥。", example: true, hint: "仅 true 或 false；仍受浏览器通知授权影响。" },
  "notify.scheduleFired": { label: "定时任务触发系统通知", unit: "开关", impact: "影响所有浏览器后续定时任务触发系统通知，不创建或执行定时任务。", example: false, hint: "仅 true 或 false；仍受浏览器通知授权影响。" },
  "notify.agentTurnEnded": { label: "Agent 轮次结束系统通知", unit: "开关", impact: "影响所有浏览器后续 Agent 轮次结束系统通知，不代表任务已完成或验收。", example: false, hint: "仅 true 或 false；仍受浏览器通知授权影响。" },
  "notify.machineLink": { label: "机器连接系统通知", unit: "开关", impact: "影响所有浏览器后续机器断连和重连处理系统通知。关闭可能错过连接异常提醒，不改变机器授权。", example: true, hint: "仅 true 或 false；仍受浏览器通知授权影响。" },
  "notify.suppressWhenFocused": { label: "前台页面抑制系统通知", unit: "开关", impact: "true 时页面在前台且有焦点只显示页内提示；影响所有浏览器后续通知展示，不改变待处理事项。", example: true, hint: "仅 true 或 false。" },
  "notify.kindOnly": { label: "系统通知仅显示种类", unit: "开关", impact: "false 允许系统通知展示正文，可能在桌面暴露任务内容；true 仅显示种类，影响所有浏览器后续通知。", example: true, hint: "仅 true 或 false；关闭时须考虑桌面通知的内容隐私。" },
} as const satisfies Record<string, FieldDescription>;

export type ExtraConfigField = keyof typeof EXTRA_CONFIG_FIELDS;

function known(field: string): field is ExtraConfigField {
  return Object.hasOwn(EXTRA_CONFIG_FIELDS, field);
}

/** 路径只来自上面的固定目录，不接受调用者指定组名、对象或数组下标。 */
function parts(field: ExtraConfigField): [keyof Settings, string] {
  if (!known(field)) throw new Error("不支持此配置字段");
  const [group, leaf] = field.split(".");
  return [group as keyof Settings, leaf!];
}

function patchFor(field: ExtraConfigField, value: unknown): Record<string, unknown> {
  const [group, leaf] = parts(field);
  return { [group]: { [leaf]: value } };
}

/** 只校验此字段的值；不以默认值替代当前设置来判断跨字段关系。 */
export function extraValueValid(field: ExtraConfigField, value: unknown): boolean {
  if (!known(field) || value === undefined ||
      (typeof value !== "number" && typeof value !== "boolean" && typeof value !== "string" && value !== null) ||
      (typeof value === "number" && !Number.isFinite(value))) return false;
  if (!Settings.safeParse(patchFor(field, value)).success) return false;
  const range = COMPACTION_SETTING_RANGES.find(r => r.path === field);
  return !range || settingRangeProblem(range, value) === null;
}

export function extraRead(field: ExtraConfigField, settings: Settings): ScalarValue {
  const [group, leaf] = parts(field);
  const value: unknown = (settings[group] as unknown as Record<string, unknown>)[leaf];
  if (value === null || typeof value === "number" || typeof value === "boolean" || typeof value === "string") return value;
  throw new Error("此配置字段不是标量");
}

export function extraPatch(field: ExtraConfigField, value: ScalarValue): Record<string, unknown> {
  if (!extraValueValid(field, value)) throw new Error("配置字段或取值不合法");
  return patchFor(field, value);
}

/**
 * 与 settings.update 一样，只拒绝这次产生的新压缩/记忆问题，不因未改动的旧问题阻止别项。
 * 调用者仍须在本人批准后的事务守卫内复核版本，并交给真正的领域命令校验与写入。
 */
export function extraProblem(field: ExtraConfigField, value: ScalarValue, settings: Settings): string | undefined {
  if (!known(field)) return "不支持此配置字段";
  if (!extraValueValid(field, value)) return `${EXTRA_CONFIG_FIELDS[field].label}：${EXTRA_CONFIG_FIELDS[field].hint}`;
  const [group, leaf] = parts(field);
  const parsed = Settings.safeParse({ ...settings, [group]: { ...(settings[group] as object), [leaf]: value } });
  if (!parsed.success) return "与当前设置合并后不符合 Settings 契约，请在主控核对";
  if (parsed.data.approvalReview.model &&
      (!parsed.data.approvalReview.model.provider.trim() || !parsed.data.approvalReview.model.modelId.trim()))
    return "独立审核模型的服务商和模型名不能为空";
  const previous = new Set(compactionSettingsProblems(settings).map(problem => problem.message));
  return compactionSettingsProblems(parsed.data).find(problem => !previous.has(problem.message))?.message;
}
