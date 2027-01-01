# 全局配置

[返回 Agent 手册](./README.md)

本章供 Agent 解读全局配置、分析影响并起草变更。Agent 不得借用主控浏览器会话、Cookie 或令牌，应把拟改字段、影响、检查办法和恢复值交给主人。

## 配置代改的字段和验证

**先确认对象**　用户问「为什么这么慢」时只检查本单可见的排队记录和配置来源。用户说「把开发助手的巡检改为半小时」时，不能按名字猜对象，也不要列举其他项目里的同名助手。请用户先确认要改哪位助手。如果指当前负责人，可让用户明确说「把本单巡检间隔改为 30 分钟」。如果指另一位助手，请在对应任务里重新确认并单独授权。澄清期间不生成提议，不写入设置。

在 Dot 页遇到这类请求，先引导本人打开对应的受管任务。在本版隔离会话中，本人明确指向本单或本单同名负责人时，输入「半小时」「每隔一个半小时」等时长，可先核对姓名、编号和换算结果，选择替换为 30 或 90 分钟的草稿。替换不发送消息，不授权，不生成提议。仍要本人另行发送明确分钟数，并按字段授权、模型间隔和差异审批流程核对。其他助手、全局设置和否定句不提供本单替换。不得把调整设置的请求当成修改任务内容或暂停任务的授权。

用户明确指定了字段和值且该字段已获准时，本次请求会随附同版本手册中该字段的说明。说明不含现场值，也不增加模型请求。本人可在原隔离会话输入「查看刚才的配置回执」。仅在这一会话只有一个有效字段授权且该授权已经生成过提议时，平台直接核对最新一笔操作，包括恢复提议。撤权、重新授权、重启或授权多个字段后，请本人在主控「设置 → 常规 → AI 方案与回执」按编号查验。若使用模型工具核对回执，必须由本人在同一条消息中提供唯一的原操作编号。

本人可在同一主控受管会话输入「分项提议：本单巡检改为 30 分钟；全局并发改为 4」。使用中文分号或换行隔开 2 至 4 项。每个字段均须事先分别授权。主控本地解析，不由模型填写。重复字段、缺少授权或校验失败时不留下部分提议。相同值不生成差异。每份差异须独立批准，全局项逐次验证口令。上一项生效导致其他提议版本冲突时，本人在原主控会话可对仍有授权的未处理字段点击「重新预览此项」。只沿用原目标值，按现值生成新的单项差异。旧卡失效，仍需独立批准。已拒绝、已保存、已过期或已撤权的提议不能这样恢复。已保存项按原回执另行预览恢复并再次批准。

只有本机受管任务的隔离 API 专业 Dot 可按授权查询或提议。只读查询不会开放提议工具。请本人单独发出完整要求，例如「把巡检间隔改为 30 分钟」「把 maxConcurrentAgents 设为 4」「把 patrolIntervalMin 设为继承」。只能提议本轮明确要求的字段和值。每次只能指定表中一个完整标识，不能提交对象、额外字段或任意路径。下表 14 项的数字提议使用正整数，只有 `info.maxPages` 也接受 0。只有 `patrolIntervalMin` 可用 `null` 恢复继承。若本单负责人已继承所要求的分钟数，保留继承，不生成覆盖提议。明确清除已有覆盖仍须单独批准。全局设置批准和恢复都需要本人在主控重新验证密钥库口令。下文另列 82 项及各自的取值规则。

| 工具字段 | 作用范围与核验 |
| --- | --- |
| `patrolIntervalMin` | 只改负责本单的专业 Dot。至少 5 分钟，受模型缓存约束。核对覆盖值或继承来源，再看该 Dot 后续巡检。 |
| `patrol.intervalMin` | 默认巡检至少 5 分钟，检查沿用默认值的专业 Dot 的模型缓存，Claude 外部大脑也按 55 分钟上限核对。单独覆盖的 Dot 保留原值。预览后如有 Dot 新建、修改配置或归档，需重新预览。 |
| `maxConcurrentAgents` | 所有项目共用的 Agent 名额。核对下一次调度，调低不会主动中断已在运行的任务。 |
| `maxConcurrentHostAgents` | 只改本机电脑任务名额。核对本机的排队原因，全局并发和写锁仍可阻止启动。远端限额由本人到对应机器查看。 |
| `info.maxConcurrent` | 信息搜集独立计数。调高可能立即启动排队任务，调低不取消在途任务。查看之后的运行数与队列。 |
| `info.maxQueuedPerDot` | 每个 Dot 各自统计待审批、排队和运行中的信息搜集任务。核对下一次申请是否达到上限，不改变联网审批要求。 |
| `info.maxModelRequests` | 每次搜集最多请求模型多少次，重试和模型自带搜索也计入。剩余一次请求时开始收尾，设为 1 或 2 可能导致无法使用搜集工具。 |
| `info.maxToolCalls` | 每次搜集的工具调用上限，提交结果不计入。调高不扩展可用工具。 |
| `info.maxPages` | 仅限制内置 `fetch_url` 抓取的新网址数，缓存翻页不重复计。0 会阻止内置抓取，仍可使用已配置的搜索和获准的 MCP 工具。它们内部的抓取不计入此限额。 |
| `info.maxCharsRead` | 每次搜集的累计读取字数，最后一次读取可能超出上限。不会扩展可读目录。 |
| `info.maxInputTokens` | 每次搜集累计的输入 token，含缓存读写。模型请求结算后检查并触发收尾，实际用量可能超过上限。 |
| `workspace.initTimeoutMin` | 全局默认初始化超时。原值和新值都须为 1–1440 整数分钟。 |
| `workspace.checkTimeoutMin` | 全局默认检查超时。原值和新值都须为 1–1440 整数分钟。 |
| `info.resultMaxChars` | 每次搜集投递给 Dot 的结果正文长度。截短时可按提示查看已保存内容。 |

模型请求、工具调用、抓取页数、读取字数、输入 token 和结果投递字数这六项在新建信息搜集任务时固定。待批、排队、运行中或去重后复用的旧任务保留原限额。恢复同样只影响之后的新任务。网页抓取上限需等到新建联网搜集任务才能核验。新任务采用新限额时可能仍在等待审批，不能据此认定已执行、联网或产生费用。

全局默认超时仅对未指定超时的新项目命令提议生效。比如「把全局默认检查超时改为 20 分钟」。回执核对新提议采用的默认值，不能据此认定命令获批或已执行。恢复不会改写已经登记的命令，勿为了验证而新提命令。

授权最长 15 分钟，单份差异最长 3 分钟且不超过授权期限。缩短巡检间隔、增加名额或调高限额可能增加费用。回执分别报告保存结果和实际采用情况。巡检间隔在实际发生间隔比较后核对，并发和排队上限在相应的派发或排队规则使用后核对。没有适用任务时将继续等待，请稍后刷新，勿为消除提示启动付费任务。读值不一致时请核对或申请恢复。在主控按原操作编号预览恢复，再批准反向差异。全局设置版本若已变化，即使数值改回也要重新核对，旧提议和旧回执不能覆盖后续修改。

## 其他可授权的全局设置

例如「把 notify.budget 设为开启」「把 budget.totalDailyUsd 设为 2.5」「把 dotBrain.claudeCacheTtl 设为 5m」。开关只接受开启、关闭、true 或 false。允许空值的金额项用 null 清空，表示移除该上限。比例用小数。调低安全门槛、改变审批条件或取消预算都须本人核对具体后果，不得由自动审核工具批准。以下项只核对保存值，实际采用时间取决于对应功能。

| 工具字段 | 配置与单位 | 规则及影响 |
| --- | --- | --- |
| `runaway.toolCallsPerBatch` | 每批工具调用上限（次） | 正整数。每批投递重新计数。 例如 `30`。影响 Dot 每批投递的失控保护。调高会延后自动暂停并可能增加费用，不增加可用工具或权限。 |
| `runaway.modelRequestsPerBatch` | 每批模型请求上限（次） | 正整数。每批投递重新计数。 例如 `40`。影响 Dot 每批投递的失控保护。调高会延后自动暂停并可能增加费用。 |
| `runaway.dailyCostUsd` | 每个 Dot 默认日预算（美元） | 有限正数或 null。null 表示不设日上限，不是继承。 例如 `5`。影响沿用默认日预算的 Dot。调高或设为 null 会放宽费用保护。已有单独预算仍保留。金额上限不保证零超额。 |
| `usage.warnAbsoluteTokens` | 压缩触发绝对 token 数（token） | 1000–10000000 的整数。触发点还受窗口比例限制。 例如 `150000`。影响后续上下文压缩判断。调低可能更频繁压缩并增加摘要费用。不立即压缩现有会话。 |
| `usage.warnFraction` | 压缩触发窗口比例（比例） | 0.05–1 的有限数，且小于 usage.hardFraction。0.8 表示 80%。 例如 `0.8`。影响后续压缩触发点。过低可能频繁压缩。必须小于硬上限比例。 |
| `usage.hardFraction` | 上下文硬上限比例（比例） | 0.05–1 的有限数，且大于 usage.warnFraction。0.95 表示 95%。 例如 `0.95`。影响后续紧急压缩判断。必须大于普通压缩触发比例。调高可能更接近模型窗口上限。 |
| `watchdog.intervalSec` | 看门狗检查间隔（秒） | 正整数秒。 例如 `30`。影响后续异常检查频率。缩短可能增加检查负载。不能据保存回执判断已经检查。 |
| `watchdog.runningSilentMin` | 运行中无动静阈值（分钟） | 有限正数分钟，允许小数。 例如 `10`。影响后续运行无动静的判定。调低可能更早报告异常。 |
| `watchdog.stoppingTimeoutMin` | 停止超时阈值（分钟） | 有限正数分钟，允许小数。 例如 `2`。影响后续停止超时判定。过短可能把正常停止过程判为超时。 |
| `watchdog.approvalRemindMin` | 审批等待提醒时间（分钟） | 有限正数分钟，允许小数。 例如 `15`。影响后续审批等待提醒。不会批准、拒绝或撤销任何请求。 |
| `watchdog.approvalRepeatMin` | 审批重复提醒间隔（分钟） | 有限正数分钟，允许小数。 例如 `30`。影响后续审批重复提醒频率。缩短可能增加提醒。审批权限不变。 |
| `watchdog.blockingQuestionMin` | 阻塞提问提醒时间（分钟） | 有限正数分钟，允许小数。 例如 `10`。影响后续等待阻塞提问回复的提醒。不会代替用户回答。 |
| `watchdog.asyncQuestionMin` | 异步提问提醒时间（分钟） | 有限正数分钟，允许小数。 例如 `30`。影响后续异步提问提醒。不会替用户选择答案。 |
| `watchdog.drainCommandsMin` | 中断后等待命令时间（分钟） | 有限正数分钟，允许小数。 例如 `2`。影响中断后等待命令收尾的阈值。过短可能提前判为收尾超时。 |
| `watchdog.finishingStuckMin` | 收尾停滞阈值（分钟） | 有限正数分钟，允许小数。 例如 `30`。影响后续收尾停滞判定。过短可能把正常收尾判为异常。 |
| `watchdog.idleCloseMin` | 空闲进程关闭阈值（分钟） | 有限正数分钟，允许小数。 例如 `10`。影响后续空闲进程处理。缩短可能增加进程关闭和再次启动的次数。 |
| `executor.maxAttempts` | 执行动作重试上限（次） | 正整数。 例如 `5`。影响后续执行动作重试。调高可能重复更多尝试、占用资源并增加费用，不批准执行命令。 |
| `executor.steerMergeWindowMs` | 插话合并窗口（毫秒） | 非负整数毫秒，允许 0。 例如 `300`。影响后续插话合并时机。调高可能延迟投递。设为 0 不等待合并。 |
| `workspace.maxNewFileMB` | 检查点新文件大小上限（MB） | 有限正数 MB，允许小数。 例如 `50`。影响后续检查点接纳的新文件大小。调高可能增加磁盘和提交负担，不扩大工作区访问权限。 |
| `approvalReview.enabled` | 启用自动审核（开关） | 仅 true 或 false。本人逐次确认，不授予通用设置权限。 例如 `false`。改变审批处理政策，须本人单独批准。启用后可检查已有待处理请求。原生审核在新开或恢复 Agent 会话时采用，独立审核可能外发脱敏上下文并收费。不会扩大平台权限，不能由自动审核批准此修改。 |
| `approvalReview.reviewSpawns` | 自动审核派活请求（开关） | 仅 true 或 false。受 approvalReview.enabled 控制，缺少独立模型时拒绝相关请求。 例如 `false`。改变派活审批处理政策，须本人单独批准。总开关启用后可由独立模型审核派活并产生 API 费用。仍受任务范围、机器授权和权限上限限制，不能由自动审核批准此修改。 |
| `approvalReview.timeoutSec` | 独立审核单次超时（秒） | 5–120 的整数秒。 例如 `30`。影响独立模型审核等待时间。超时拒绝本次请求。不改变原生审核能力或平台权限。 |
| `approvalReview.maxRequestsPerDay` | 独立审核每日次数上限（次） | 1–10000 的整数。 例如 `100`。调高会放宽独立模型审核次数保护，可能增加费用。不代表原生审核次数或费用上限。 |
| `approvalReview.dailyCostUsd` | 独立审核每日预算（美元） | 有限正数或 null。null 表示不设独立审核日金额上限。 例如 `1`。调高或设为 null 会放宽独立审核费用保护。此为软上限，不限制原生审核费用。有金额上限但计费信息不全时拒绝相关审核。 |
| `patrol.stallPatrols` | 连续无进展巡检次数（次） | 正整数。 例如 `3`。影响后续停滞判定。调低可能更早报告停滞，不改变巡检间隔。 |
| `rules.repeatedErrorCount` | 重复错误提醒阈值（次） | 正整数。 例如 `3`。影响后续重复错误规则检查。调高会延后提醒。 |
| `rules.commandLoopCount` | 命令循环提醒阈值（次） | 正整数。 例如 `5`。影响后续命令循环规则检查。调高会延后提醒，不批准循环执行。 |
| `rules.failedTurnsCount` | 失败轮次提醒阈值（轮） | 正整数。 例如 `3`。影响后续连续失败规则检查。调高会延后提醒。 |
| `rules.stepAgentsWarn` | 单步骤 Agent 数量提醒阈值（个） | 正整数。 例如 `4`。影响后续单步骤派活过多提醒，不改变实际并发或派活审批。 |
| `rules.unacceptedHours` | 未验收提醒时间（小时） | 有限正数小时，允许小数。 例如 `2`。影响后续任务单长时间未验收提醒，不会自动验收任务。 |
| `dots.mailPerPairPerHour` | 每对 Dot 每小时消息上限（条） | 正整数条每小时。 例如 `20`。影响后续 Dot 间消息限频。调高可能增加唤醒和模型费用，不改变通信范围。 |
| `dots.dotWakesPerHour` | Dot 每小时唤醒上限（次） | 正整数次每小时。 例如 `30`。影响后续 Dot 唤醒限频。调高可能增加运行和费用。 |
| `dots.workOrdersPerHour` | 每小时任务单申请上限（张） | 正整数张每小时。 例如 `20`。影响后续任务单申请限频。调高可能增加工作量，不代替建单审批。 |
| `dots.boardMaxChars` | Dot 公告板字数上限（字） | 正整数字。 例如 `12000`。影响后续公告板内容处理。调低可能缩短可提交内容，调高可能增加上下文负担。 |
| `dots.forwardedReportMaxChars` | 转发报告单条字数上限（字） | 正整数字。 例如 `8000`。影响后续转发报告长度。调低可能截短报告，调高可能增加上下文和费用。 |
| `dots.forwardedReportsMax` | 转发报告数量上限（条） | 正整数。 例如 `5`。影响后续转发报告数量。调高可能增加上下文和费用，不改变报告受众。 |
| `dots.mailMaxDepth` | Dot 消息回复链上限（层） | 1–50 的整数层。非回复消息层数为 0。 例如 `8`。影响后续回复链检查。调高可能增加往复通信和费用，不重发已拒绝消息。 |
| `dots.pendingProposalsMax` | 待处理 Dot 提议上限（条） | 1–20 的整数。 例如 `3`。影响后续 dot_propose 申请上限。调高不会批准现有提议或创建 Dot。 |
| `info.maxCostUsd` | 每次信息搜集金额上限（美元） | 有限正数或 null。null 表示不设单次金额上限。 例如 `1`。只影响之后新建的信息搜集任务。调高或设为 null 会放宽费用保护。实际费用可能超过软上限。 |
| `info.timeoutMin` | 每次信息搜集超时（分钟） | 有限正数分钟，允许小数。 例如 `10`。只影响之后新建的信息搜集任务。调高可能增加耗时和费用，不延长已登记任务。 |
| `info.fetchMaxBytes` | 单页抓取大小上限（字节） | 正整数字节。 例如 `5242880`。只影响之后新建的信息搜集任务的内置抓取。超过大小的响应可能被截断，不改变联网审批或 MCP 工具权限。 |
| `info.webQuestionMaxChars` | 联网搜集问题字数上限（字） | 正整数字。 例如 `2000`。影响之后联网搜集申请的问题长度校验，不放宽可读取目录或联网审批。 |
| `info.webRequiresApproval` | 联网搜集须审批（开关） | 仅 true 或 false。false 表示新联网搜集申请不再要求此项审批。 例如 `true`。改变之后新建联网搜集任务的审批要求，须本人单独批准。false 会取消此项联网审批保护。不批准现有待处理任务，不扩大本地目录或 MCP 权限。 |
| `compaction.keepRecentTokens` | 压缩保留原文 token 数（token） | 0–2000000 的整数。 例如 `20000`。下次压缩采用。调低减少保留原文，调高可能增加上下文负担。 |
| `compaction.reserveTokens` | 摘要回复预留 token 数（token） | 1–65536 的整数。 例如 `16384`。下次压缩采用。调高为摘要预留更多空间，也减少可用输入空间。 |
| `compaction.flushMaxModelRequests` | 压缩存记忆模型请求上限（次） | 1–100 的整数。 例如 `8`。下次压缩存记忆阶段采用。调高可能增加费用，调低可能提前结束记忆整理。 |
| `compaction.flushMaxToolCalls` | 压缩存记忆工具调用上限（次） | 1–500 的整数。 例如 `20`。下次压缩存记忆阶段采用。调高可能增加工具调用，不改变工具权限。 |
| `compaction.userMessagesMaxChars` | 压缩携带用户原话字数（字） | 0–50000 的整数。 例如 `6000`。下次压缩采用。调低减少带入新会话的原话，调高增加上下文。不会改写保存的用户消息。 |
| `compaction.summaryMaxChars` | 压缩摘要字数上限（字） | 1000–200000 的整数。 例如 `30000`。下次压缩采用。调低可能丢失细节或导致摘要超限，调高增加上下文负担。 |
| `compaction.autoFailuresMax` | 自动压缩连续失败上限（次） | 1–100 的整数。 例如 `3`。影响后续自动压缩保护。调高允许更多失败重试并可能增加费用，不清除已有失败记录。 |
| `compaction.maxPerHour` | 每小时压缩次数上限（次） | 1–120 的整数。 例如 `6`。影响后续自动和紧急压缩限频。调高可能增加模型费用，不立即触发压缩。 |
| `memory.indexMaxLines` | 记忆索引行数上限（行） | 1–5000 的整数。 例如 `200`。下次压缩或新开会话构建索引时采用。调低减少索引内容，调高增加系统提示负担，不删除现有记忆。 |
| `memory.indexMaxBytes` | 记忆索引字节上限（字节） | 1–262144 的整数，按 UTF-8 字节。 例如 `25600`。下次压缩或新开会话构建索引时采用。按 UTF-8 字节计算，调高可能增加上下文，不删除现有记忆。 |
| `memory.entryMaxChars` | 单条记忆正文字数上限（字） | 1–20000 的整数。 例如 `8000`。对后续记忆写入采用。调低可能拒绝较长的新内容，不截断已保存记忆。 |
| `memory.maxEntriesPerDot` | 每个 Dot 记忆条数上限（条） | 1–10000 的整数。 例如 `500`。对后续记忆写入采用。调低可能阻止继续新增，不删除超出上限的现有记忆。 |
| `memory.profileMaxChars` | 用户档案字数上限（字） | 1–20000 的整数。 例如 `4000`。对后续档案写入采用。调高可能增加每次模型请求的上下文，不直接改写档案。 |
| `dotBrain.idleStopMin` | 外部大脑空闲停止时间（分钟） | 有限非负数分钟，允许小数。0 表示不停。 例如 `30`。影响外部大脑进程的空闲停止处理。0 表示不因空闲停止，可能持续占用进程资源。 |
| `dotBrain.codexAutoCompactFraction` | Codex 大脑自动压缩比例（比例） | 0.05–1 的有限数。0.9 表示 90%。 例如 `0.9`。影响之后下发给 Codex 大脑的自动压缩阈值。已有进程不保证立即采用，不改变模型窗口或权限。 |
| `dotBrain.toolTimeoutSec` | 外部大脑工具调用超时（秒） | 正整数秒。 例如 `120`。影响外部大脑等待 MCP 工具调用的超时。调高可能延长等待，不增加工具权限。 |
| `dotBrain.compactTimeoutSec` | 外部大脑压缩超时（秒） | 正整数秒。 例如 `600`。影响后续外部大脑压缩等待。过短可能造成压缩超时，不立即触发压缩。 |
| `dotBrain.summaryTimeoutSec` | 外部大脑摘要超时（秒） | 正整数秒。 例如 `300`。影响后续外部大脑摘要等待。过短可能造成摘要超时，不立即生成摘要。 |
| `dotBrain.claudeCacheTtl` | Claude 大脑缓存时长（枚举） | 仅字符串 1h 或 5m。分别表示 1 小时、5 分钟。 例如 `"1h"`。影响之后发给 Claude 大脑的缓存时长选项，可能改变缓存费用。已有缓存及进程不保证立即改变。 |
| `dotBrain.reseedMaxChars` | Claude 钩子直接补回字数（字） | 正整数字。Settings 契约未规定最大值。 例如 `10000`。影响后续 Claude 钩子补回内容的大小。调高可能增加提示负担，不改写已经发送的内容。 |
| `budget.dotMonthlyUsd` | 每个 Dot 默认月预算（美元） | 有限数且至少 0.01，或 null。null 表示不设默认月上限。 例如 `30`。影响沿用默认月预算的 Dot。调高或设为 null 会放宽费用保护，保留单独覆盖值。金额上限不保证零超额。 |
| `budget.totalDailyUsd` | 平台每日预算（美元） | 有限数且至少 0.01，或 null。null 表示不设平台日上限。 例如 `10`。影响平台总日预算保护。调高或设为 null 可能允许更多费用。调低到已用金额以下可能影响后续执行，金额上限不保证零超额。 |
| `budget.totalMonthlyUsd` | 平台每月预算（美元） | 有限数且至少 0.01，或 null。null 表示不设平台月上限。 例如 `100`。影响平台总月预算保护。调高或设为 null 可能允许更多费用。调低到已用金额以下可能影响后续执行，金额上限不保证零超额。 |
| `budget.warnPercent` | 预算提醒百分比（%） | 1–100 的整数。80 表示 80%。 例如 `80`。影响后续预算提醒阈值，不调整预算金额或恢复暂停任务。 |
| `budget.autoResume` | 预算周期自动恢复（开关） | 仅 true 或 false。false 禁用此项预算周期自动恢复。 例如 `true`。true 允许在下一预算周期自动恢复因预算暂停的 Dot，可能重新产生费用。须本人明确批准，不代替其他暂停或权限审批。 |
| `budget.interruptMetered` | 预算耗尽中断计量 Agent（开关） | 仅 true 或 false。不保证费用绝不超额。 例如 `true`。false 会取消达到上限时打断运行中有计量 Agent 的保护，可能继续产生费用。true 可能中断在途工作，须本人明确批准。 |
| `schedules.minIntervalMin` | 定时任务最小间隔（分钟） | 15–1440 的整数分钟。 例如 `60`。影响后续定时任务间隔校验。调低允许更频繁的定时任务并可能增加费用，不创建、批准或立即触发任务。 |
| `schedules.maxPerDot` | 每个 Dot 定时任务上限（个） | 正整数。 例如 `10`。影响后续定时任务申请上限。调高不批准现有申请，调低不代表已有定时任务已取消。 |
| `notify.pendingRequests` | 待处理请求系统通知（开关） | 仅 true 或 false。仍受浏览器通知授权影响。 例如 `true`。影响所有浏览器后续待处理请求系统通知。关闭可能错过提醒，不改变请求状态或审批。 |
| `notify.dotQuestion` | Dot 提问系统通知（开关） | 仅 true 或 false。仍受浏览器通知授权影响。 例如 `true`。影响所有浏览器后续 Dot 提问系统通知。关闭可能错过提醒，不代答问题。 |
| `notify.workOrderFinished` | 任务单结束系统通知（开关） | 仅 true 或 false。仍受浏览器通知授权影响。 例如 `true`。影响所有浏览器后续任务单完成或失败系统通知，不改变任务结果。 |
| `notify.dotTrouble` | Dot 异常系统通知（开关） | 仅 true 或 false。仍受浏览器通知授权影响。 例如 `true`。影响所有浏览器后续 Dot 暂停或异常系统通知。关闭可能错过故障提醒，不关闭失控保护。 |
| `notify.budget` | 预算系统通知（开关） | 仅 true 或 false。仍受浏览器通知授权影响。 例如 `true`。影响所有浏览器后续预算系统通知。关闭可能错过费用提醒，不取消预算上限。 |
| `notify.vault` | 密钥库系统通知（开关） | 仅 true 或 false。仍受浏览器通知授权影响。 例如 `true`。影响所有浏览器后续密钥库系统通知。关闭可能错过提醒，不解锁密钥库或变更密钥。 |
| `notify.scheduleFired` | 定时任务触发系统通知（开关） | 仅 true 或 false。仍受浏览器通知授权影响。 例如 `false`。影响所有浏览器后续定时任务触发系统通知，不创建或执行定时任务。 |
| `notify.agentTurnEnded` | Agent 轮次结束系统通知（开关） | 仅 true 或 false。仍受浏览器通知授权影响。 例如 `false`。影响所有浏览器后续 Agent 轮次结束系统通知，不代表任务已完成或验收。 |
| `notify.machineLink` | 机器连接系统通知（开关） | 仅 true 或 false。仍受浏览器通知授权影响。 例如 `true`。影响所有浏览器后续机器断连和重连处理系统通知。关闭可能错过连接异常提醒，不改变机器授权。 |
| `notify.suppressWhenFocused` | 前台页面抑制系统通知（开关） | 仅 true 或 false。 例如 `true`。true 时页面在前台且有焦点只显示页内提示。影响所有浏览器后续通知展示，不改变待处理事项。 |
| `notify.kindOnly` | 系统通知仅显示种类（开关） | 仅 true 或 false。关闭时须考虑桌面通知的内容隐私。 例如 `true`。false 允许系统通知展示正文，可能在桌面暴露任务内容。true 仅显示种类，影响所有浏览器后续通知。 |

## 外部 Agent 如何提交一份方案

先确认请求指向 OpenDots 平台。只咨询时解释影响即可。要求修改时，按下表选择一种方案，输出一个可直接复制的 JSON 对象。说明目标、影响、如何核对和恢复。没有读取权限时把当前值标为未知，交由主控展示差异。不要让用户发送凭据、完整配置或登录信息。

| 目标 | 可复制的示例 | 去哪里核对 |
| --- | --- | --- |
| 全局设置 | `{"field":"budget.totalDailyUsd","value":2.5}` | 查上方两张表和下方十个补充字段 |
| 已登记对象 | `{"field":"dot.patrolIntervalMin","target":"dot_1","value":30}` | [对象字段与编号](objects.md#通过外部-agent-方案设置已登记对象) |
| QQ 或 Telegram | `{"platform":"qq","botId":"1234567"}` | [私用机器人方案](objects.md#私用机器人方案) |

**交付。** 通常直接把 JSON 给用户。用户在「设置 → 常规 → AI 方案与回执 → 外部 Agent 方案」点「接收或粘贴方案」，粘贴后点「核对方案差异」。机器人方案在「设置 → 私用机器人」选对应平台再导入。只替换用户明确要求的字段，示例编号须换成已核对的实际编号。普通方案每次一项，不带 `patch`、命令、口令或审批。不能用仅指向本单的 `patrolIntervalMin` 修改其他 Dot。

**已有授权客户端时可选直送。** 主人在相应页面选择「从已授权客户端接收」，选择已领取操作或管理档令牌的客户端，点「允许接收一份方案」。客户端用原有认证在三分钟内向该主控 `POST /api/v1/config-drafts` 一次，正文就是上述对象。仅限选定客户端和类别。收到 `{"received":true}` 后由主人点「取回方案并替换输入」。没有写入配置或建立连接。未获准、拒绝或过期时不要重试，改为提供可粘贴的草稿即可。不要为此索取令牌或操作桌面。

**适用字段。** 外部普通方案支持 95 个通用全局字段、下列 10 个额外全局字段和 48 个对象字段。模型名以英文字母或数字开头，其余仅可含英文字母、数字和 `_ . / : + -`，不允许 `..` 或 `://`。全局模型名最多 160 字符，对象模型名最多 200 字符。

- `defaultOrchestrationGuide` 和 `defaultChiefOrchestrationGuide` 接受 1 至 8000 字的指引或 null。核对原文和新全文，清空后使用内置指引。
- `agents.defaultRuntime` 使用现有且启用的本机运行时编号。`codex.defaultModel` 使用型号或 null。
- `info.model.modelId`、`info.model.reasoning`、`info.model.contextWindow` 与 `approvalReview.model.modelId`、`approvalReview.model.reasoning`、`approvalReview.model.contextWindow` 只调整已配置模型。型号最多 160 字符。推理档位允许 off、minimal、low、medium、high、xhigh 或 null。窗口为 1 至 10000000 的整数或 null。沿用原供应商、地址与密钥，保存不保证供应商支持。

**批准与核对。** 普通方案需先在主控启用密钥库口令。主人预览后确认来源、当前值、目标值和影响，再用本机密钥库口令批准一项。导入预览最长三分钟，同一主控会话只保留最新一份，版本变化须重新预览。命令回执与运行采用分开核对。需要撤回时用事先核对的原值制作反向方案并重新批准。不要向 Agent 发送秘密、未脱敏的历史值或配置全文。

## 从哪里读写

下文的设置接口和补丁示例用于解释主控内部行为。外部 Agent 的导入入口只接受上节的单项方案。

- 网页「设置」按功能分组，可搜索设置名、字段路径和常用别名，多词之间用空格隔开。「任务与自动化 → 运行与并发」包含并发、失控保护、看门狗、工作区、执行器和默认编排指引。「外部智能体」的内置 Codex 卡片包含 `codex`，「机器」包含 `remote.sshProgram`，「预算」同时包含 `runaway.dailyCostUsd` 和 `budget`。其余按自动审核、供应商和密钥、巡检、Dot、信息搜集、记忆和压缩、Dot 的大脑、定时任务、通知等页面寻找。主题和快捷键存于各浏览器，启动与托盘、全局暂停、令牌、密钥库、数据目录、项目、工作区和运行时条目各有自己的入口。 [设置页面](../../packages/web/src/pages/settings/SettingsPage.tsx) [常规设置](../../packages/web/src/pages/settings/GeneralSettings.tsx)
- `GET /api/v1/settings` 返回当前完整的 `Settings` 对象，路由允许网页会话及有效的只读档或更高档 API 令牌读取。可能包含本机目录、地址、编排指引和密钥名称，交接只摘录必要字段。接口能力和 Agent 的操作授权各自独立。 [读取实现](../../packages/server/src/http/reads.ts) [路由鉴权](../../packages/server/src/http/auth.ts)
- 网页保存对应 `PATCH /api/v1/settings`，JSON 请求体为 `{"commandId":"<本次操作的唯一标识>","patch":{...}}`，也可用 `Idempotency-Key` 请求头传标识。Core 收到的命令为 `settings.update`，其 `payload` 只有 `patch`。成功回执包含 `commandId`、`sequence` 和 `result`，其中 `result` 是解析后的完整配置。成功会写入 `settings.updated` 事件，网页据此刷新缓存。 [HTTP 路由](../../packages/contracts/src/routes.ts) [请求转换](../../packages/server/src/http/commands.ts) [写入实现](../../packages/core/src/handlers/project.ts) [网页缓存](../../packages/web/src/api/cacheUpdates.ts)
- HTTP 写路由对外部程序需要管理档令牌。即使持有管理档，`approvalReview.*`、`codex.*`、`providers`、`quotaAutoRefresh`、`remote.*`、`info.model`、`info.searchSources`、`info.mcpServers`、`info.webRequiresApproval`、`info.allowedDirs` 仍由主人在网页修改。外部程序的补丁碰到受限字段、实际替换其父级，或带上该字段的原值，都会因权限被拒。禁止试探或绕过这些限制。 [字段权限检查](../../packages/core/src/handlers/api-token.ts)
- 对象按键递归合并，数组、标量及 `null` 整体替换。用嵌套 JSON，例如 `{"notify":{"kindOnly":true}}`。拼错的字段或点路径键可能被 schema 丢弃而保存成功，要回读实际字段。空对象不会重置一组已有值。只有声明可空的字段才能设为 `null`，可空字段各自定义其含义。数组要先拿到最新列表，再提交目标完整列表，`[]` 会清空。设置补丁没有 `baseRev`，对同一字段或数组的后续写入可能覆盖先前写入。 [合并与校验](../../packages/core/src/handlers/project.ts) [设置契约](../../packages/contracts/src/settings.ts)

## 字段与默认值

表中的默认值来自 `DEFAULT_SETTINGS`。未另列范围的计数为正整数，时间单位由字段后缀标出。写入校验和网页输入控件有时采用不同下限，例如预算页金额输入最小 0.01 美元，`runaway.dailyCostUsd` 的契约接受任意正数或 `null`。 [设置契约](../../packages/contracts/src/settings.ts) [表单规则](../../packages/web/src/pages/settings/settingsForm.ts)

### 并发、失控、巡检与工作区

| 字段 | 默认值与影响 |
| --- | --- |
| `maxConcurrentAgents` | `6`，同时运行的 Agent 总上限，电脑任务也占名额。 |
| `maxConcurrentAgentsPerProject` | 可选正整数。同一项目所有工作区共享此上限，仍受全局上限约束。留空或设为 `null` 恢复继承。调低不打断在途任务。请本人在设置中搜索「单项目并发」修改，当前不可通过配置提议代改。 |
| `maxConcurrentHostAgents` | `1`，本机电脑任务的额外并发上限，远端机器各用自己的设置。 |
| `runaway` | `toolCallsPerBatch=30`（每批工具调用）和 `modelRequestsPerBatch=40`（每批模型请求）。从一批投递进入 Dot 开始计数，下一批清零，触发后 Dot 暂停。`dailyCostUsd=null` 是每个 Dot 的默认日预算，见下文。 |
| `watchdog` | `intervalSec=30`（巡查周期，正整数秒）。以下各项均以分钟计，须为正数。`runningSilentMin=10`（运行无动静）、`stoppingTimeoutMin=2`（停止超时）、`approvalRemindMin=15`、`approvalRepeatMin=30`（首次及重复审批提醒）、`blockingQuestionMin=10`、`asyncQuestionMin=30`（两类提问提醒）、`drainCommandsMin=2`（中断后等命令退出）、`finishingStuckMin=30`（收尾卡住）、`idleCloseMin=10`（空闲关闭进程）。 |
| `executor` | `maxAttempts=5`（动作最多尝试次数），`steerMergeWindowMs=300`（插话合并窗口，非负整数毫秒）。 |
| `workspace` | `initTimeoutMin=15`、`checkTimeoutMin=10` 是新建项目命令未指定超时时使用的分钟数。既有命令保留其已记录的超时。`maxNewFileMB=50` 用于检查点提交的新文件上限。三项均为正数。 |
| `patrol` | `intervalMin=15`（至少 5 分钟），`stallPatrols=3`（判定停滞的巡检次数）。改全局间隔时检查继承该值、未归档且有 API 模型的专业 Dot。按当前缓存规则，Anthropic 最多 55 分钟，OpenAI 最多 25 分钟，未知供应商跳过此项比较。 |
| `rules` | 事件规则的阈值包括 `repeatedErrorCount=3`（重复错误）、`commandLoopCount=5`（命令循环）、`failedTurnsCount=3`（失败轮次）、`stepAgentsWarn=4`（步骤内 Agent 数提醒）、`unacceptedHours=2`（未接任务单的小时数，正数）。 |
| `dots` | `mailPerPairPerHour=20`、`dotWakesPerHour=30`、`workOrdersPerHour=20` 分别限制每对 Dot 的邮件、Dot 唤醒和任务单。`boardMaxChars=12000`、`forwardedReportMaxChars=8000`、`forwardedReportsMax=5` 限制公告板和转发报告。`mailMaxDepth=8` 可取 1–50，原始邮件深度为 0，回复比上一条加 1。`pendingProposalsMax=3` 可取 1–20，限制待处理的 `dot_propose`。 |
| `defaultOrchestrationGuide` | `null`，专业 Dot 没有自定义编排指引时使用。`null` 回到内置指引。 |
| `defaultChiefOrchestrationGuide` | `null`，总 Dot 的对应默认指引，指导拆分、下单和跟进。`null` 回到内置指引。 |

[并发调度](../../packages/core/src/schedule.ts) [巡检缓存校验](../../packages/contracts/src/cache.ts)

### 外部程序、模型、审核与预算

| 字段 | 默认值与影响 |
| --- | --- |
| `codex` | `binary=null` 自动查找程序，`codexHome=null` 使用默认 Codex 家目录，`defaultModel=null` 交给运行时选默认模型。前两个非空时填绝对路径。`windowsSandbox="auto"`，也接受 `"mxc"` 或 `"elevated"`。保存后在内置 Codex 卡片查看检测结果。 |
| `agents` | `defaultRuntime="rt:codex"`。用于未指定运行时的 `agent.create` 和支持默认运行时的新版 `agent_spawn`。第 3 版工具的 `agent_spawn` 固定用 `rt:codex`。填已有可用条目的 ID，具体任务仍要满足目标、可用能力和权限要求。 |
| `dotBrain` | 外部大脑设置。`idleStopMin=30`（非负分钟，0 表示常驻），`codexAutoCompactFraction=0.9`（Codex 自动压缩占窗口比例，0.05–1）。`toolTimeoutSec=120`、`compactTimeoutSec=600`、`summaryTimeoutSec=300` 分别为 MCP 调用、压缩、摘要的秒数。`claudeCacheTtl="1h"`，也可设 `"5m"`。`reseedMaxChars=10000` 限制 Claude 钩子能直接补回的字符数。 |
| `remote` | `sshProgram=null`。Linux 等使用 PATH 查找，Windows 使用 `%SystemRoot%\System32\OpenSSH\ssh.exe`。自定义值填本机存在且可执行的绝对路径，下次拨号生效。 |
| `quotaAutoRefresh` | 默认 `false`。主人在「设置 → 额度」开启后，服务每 10 分钟读取支持的官方额度接口，关闭网页后仍会继续。可在该页单次刷新。外部客户端用只读 MCP 工具 `opendots_quotas` 查看快照，可用 `platform` 筛选，按 `nextOffset` 继续。未知值不表示额度为零，不能据此推断可用性。 |
| `providers` | 默认 `[]`。每条含 `provider`（pi-ai 供应商键）、`label`，可带 `baseUrl`、`apiKeySecret`（都默认 `null`）和 `price`。价格以美元／百万 token 计，填 `inputPerM`、`outputPerM`、`cacheReadPerM`、`cacheWritePerM`，可另填 `cacheWrite1hPerM`，允许 0。密钥字段只填密钥库名称。更改提供方可能撤销受影响 Dot 的 API 上下文及停止相关执行。 |
| `approvalReview` | `enabled=false`，优先用原生审核。独立模型仅审核支持的内置 Agent 工具请求以及可选的派活请求，由 `reviewSpawns=false` 控制派活。独立 `model=null`，配置它时供应商与模型名必填且非空。`timeoutSec=30`（5–120 秒）、`maxRequestsPerDay=100`（1–10000）、`dailyCostUsd=1`（正数或 `null`）约束独立模型审核。超时、达到审核限额或设了金额上限却无法核价时拒绝本次请求。原生审核在新开或恢复 Agent 会话时生效。独立审核缺少模型会拒绝相关请求，费用软上限可能被最后一次请求略微超过。审核结论仍受平台权限约束。 |
| `budget` | `dotMonthlyUsd=null`、`totalDailyUsd=null`、`totalMonthlyUsd=null`，分别为每 Dot 默认月预算、全平台日预算及月预算，非空值至少 0.01 美元。每 Dot 默认日预算在 `runaway.dailyCostUsd`，单个 Dot 可继承、覆盖或明确不设。预算针对可计量花费，涵盖 Dot 本身、信息搜集和有计量的 Agent。全平台还计入主人直接派出的有计量 Agent。`warnPercent=80`（1–100），`autoResume=true`（周期切换后自动恢复符合条件的预算暂停），`interruptMetered=true`（到上限打断在跑的有计量 Agent）。 |

`ModelRef` 用于 `approvalReview.model` 和 `info.model`。基本值为 `{"provider":"openai","modelId":"<已配置的模型 ID>"}`，还可填 `reasoning`、`baseUrl`、`apiKeySecret`、`contextWindow`，这四项默认 `null`，窗口非空时为正整数。密钥用名称引用。要切换整个模型配置时，先核对之前的可空字段，直接发送新 `provider`、`modelId` 会保留旧对象中的自定义地址、密钥引用及窗口等值，须显式填入所需值或 `null`。 [模型结构和价格](../../packages/contracts/src/entities.ts) [自动审核条件](../../packages/core/src/approval-review.ts) [审核设置页](../../packages/web/src/pages/settings/ApprovalReviewSettings.tsx) [预算计算](../../packages/core/src/cost.ts)

### 信息搜集

`info.model` 默认为 `null`，未配置时 `info_search` 会报错。以下控制信息搜集任务，派发任务前还要检查 Dot 的模式权限。 [信息搜集处理](../../packages/core/src/handlers/info.ts) [信息搜集页面](../../packages/web/src/pages/settings/InfoSettings.tsx)

| `info` 子项 | 默认值与影响 |
| --- | --- |
| `maxConcurrent` / `maxQueuedPerDot` | `3` / `5`，平台同时运行数和每 Dot 的在途上限，后者含待审批、排队和运行中的任务。 |
| `maxModelRequests` / `maxToolCalls` | `25` / `50`，每项任务的模型请求、工具调用上限。 |
| `maxPages` / `maxCharsRead` / `maxInputTokens` | `20` / `500000` / `1500000`，页数、读取字符、输入 token 上限。`maxPages` 可为 0。 |
| `maxCostUsd` / `timeoutMin` | `null` / `10`。前者是任务费用上限（正数美元或不设），后者为正数分钟。 |
| `resultMaxChars` / `fetchMaxBytes` / `webQuestionMaxChars` | `8000` / `5242880` / `2000`，分别限制结果字符、单次抓取字节和网页模式问题字符。 |
| `webRequiresApproval` | `false`。为 `true` 时网页模式任务须先由主人批准。 |
| `allowedDirs` | `[]`，仅供总 Dot 的本地模式读取，填平台主机的绝对目录。HTTP 拒绝根目录、等于或包含用户主目录、数据目录、主密钥所在目录的路径，以及落入后两者内部的路径。Windows 还拒绝 UNC、设备路径、盘符相对路径。检查同时考虑可解析的真实路径，符号链接也可能被拦截。 |
| `searchSources` | `[]`。条目含 `id`、`kind`、`label`、`enabled`，可带 `baseUrl`、`apiKeySecret`。种类为 `brave`、`tavily`、`searxng`、`model_native`（实验）、`deepseek`。DeepSeek 未填地址时用默认搜索服务地址，须提供密钥名称。 |
| `mcpServers` | `[]`。条目含 `id`、`label`、`url`、`enabled`、`allowedTools`，可带 `tokenSecret`。先在网页列出并勾选工具，名单记录 `name`、`description`、`inputSchema`、`hash`。远端工具说明或结构改变导致哈希不一致时，需重新核对并选择。 |

「试搜」和「列出工具」会访问远端，试搜可能消耗额度，留给主人执行。 [目录校验](../../packages/server/src/info/settings-check.ts) [探测接口](../../packages/contracts/src/routes.ts)

### 上下文、记忆、定时任务与通知

| 字段 | 默认值、写入范围与影响 |
| --- | --- |
| `usage` | `warnAbsoluteTokens=150000`（1000–10000000），`warnFraction=0.8`、`hardFraction=0.95`（两者均 0.05–1，硬上限比例必须严格大于触发比例）。普通压缩触发点取绝对 token 数与窗口乘以触发比例的较小值。硬线用于拦截超量请求并触发紧急处理。 |
| `compaction` | `keepRecentTokens=20000`（0–2000000，保留原文）、`reserveTokens=16384`（1–65536，摘要回复预留）、`flushMaxModelRequests=8`（1–100）、`flushMaxToolCalls=20`（1–500，后两项约束存记忆轮次）、`userMessagesMaxChars=6000`（0–50000，带进新会话的用户原话）、`summaryMaxChars=30000`（1000–200000）、`autoFailuresMax=3`（1–100，自动压缩连续失败上限）、`maxPerHour=6`（1–120，自动和紧急压缩每小时次数上限）。改动下次压缩时生效。 |
| `memory` | `indexMaxLines=200`（1–5000），`indexMaxBytes=25600`（1–262144，UTF-8 字节），索引限制下次压缩或开新会话时生效。`entryMaxChars=8000`（1–20000）、`maxEntriesPerDot=500`（1–10000）、`profileMaxChars=4000`（1–20000）限制之后的写入，用户档案会随每个 Dot 的请求发送。 |
| `schedules` | `minIntervalMin=60`（15–1440，最低间隔的分钟数），`maxPerDot=10`（单个 Dot 的定时任务上限）。另有固定的每 Dot 3 条待批定时任务申请上限。 |
| `notify` | 浏览器系统通知的全局分类开关。`pendingRequests`（待处理请求）、`dotQuestion`、`workOrderFinished`、`dotTrouble`、`budget`、`vault`、`machineLink` 默认 `true`，`scheduleFired`、`agentTurnEnded` 默认 `false`。`suppressWhenFocused=true` 时前台有焦点只显示页内提示，`kindOnly=false` 可改为 `true` 以隐藏系统通知正文。各浏览器还要允许系统通知。 |

压缩与记忆表格列出额外的写入校验范围。旧配置若已有超出这些范围的值，原有问题会保留，Core 拒绝补丁新引入的范围或比例问题。默认值仅用于补齐缺失字段，也可作为主人决定恢复目标时的参照。 [范围与比例校验](../../packages/contracts/src/settings.ts) [记忆和压缩页面](../../packages/web/src/pages/settings/MemorySettings.tsx) [通知页面](../../packages/web/src/pages/settings/NotifySettings.tsx)

## 主人确认用的最小载荷

以下各段是独立的 `PATCH /api/v1/settings` 请求体示例，供 Agent 对照字段和起草变更，主人按对应网页字段实际保存。新的独立操作使用新的命令标识，重试同一操作且内容相同时沿用原标识。

把 Agent 总并发改为 4。

```json
{"commandId":"settings-example-001","patch":{"maxConcurrentAgents":4}}
```

把新建联网搜集任务的内置 `fetch_url` 抓取上限设为 0，保留搜索能力、已授权的 MCP 工具和当前联网审批要求。

```json
{"commandId":"settings-example-006","patch":{"info":{"maxPages":0}}}
```

把压缩触发比例改为 75%，硬线改为 90%，保留当前绝对触发点。

```json
{"commandId":"settings-example-002","patch":{"usage":{"warnFraction":0.75,"hardFraction":0.9}}}
```

设置每 Dot 的默认日预算为 2 美元，保持其他失控保护阈值。

```json
{"commandId":"settings-example-003","patch":{"runaway":{"dailyCostUsd":2}}}
```

主人在「机器」中清空本机 SSH 程序的自定义值。此字段仅可通过主人网页会话改动。

```json
{"commandId":"settings-example-004","patch":{"remote":{"sshProgram":null}}}
```

启用通知隐私选项，只显示种类。

```json
{"commandId":"settings-example-005","patch":{"notify":{"kindOnly":true}}}
```

## 验证与恢复

1. 保存前核对当前值、改动路径和继承关系。记下要改字段的原值。数组或多字段模型要保存可供恢复的原配置，交接时仅提供必要字段和密钥名称。
2. 保存后回读当前值并对照预期差异。遇到 `bad_request` 时依据消息检查数据类型、范围、巡检缓存、目录或关联字段。遇到 `forbidden` 时由主人核对字段是否仅网页可改。若请求超时，先刷新并核对实际字段。确需重试且内容相同时沿用原标识。
3. 用对应运行结果验证生效。并发检查后续调度是否按新名额进队，压缩检查下一次压缩记录，通知在允许系统通知的浏览器验证前后台行为，Codex 看重新检测的结果，SSH 程序等下一次经主人发起的连接验证。保存成功证明配置已写入，外部地址、模型、目录可读性和用量计价还取决于实际运行环境。
4. 如需恢复，主人以原值提交反向补丁，再回读和观察。期间有其他改动时先比较最新状态，只撤回本次改动。恢复配置可以影响之后的处理，已发生的费用、已发出的通知、被停止的执行等须各自处理。预算暂停的 Dot 视原因确认是否需要在网页恢复。 [预算处理](../../packages/core/src/handlers/budget.ts)

### 多个字段同时获准时核对回执

请本人明确指定字段，例如「核对 patrolIntervalMin 的最近回执」或「查看全局默认检查超时的最近回执」。只核对本单本轮有效授权下该字段的最近提议，不将回执发给模型。若只有模糊的「最近配置」且存在多个授权，请先确认字段。重启或重新授权后改用原操作编号。恢复提议仍要核对写后版本，由本人再次批准。手册与运行版本、配置、命令、对象或远程权限契约失配时停止代改。


## 主控普通对话的设置帮助（v0.3.0）

询问“如何配置轻量级 Agent”“内置 Agent”或“轻量助手”时，直接定位「设置 → Dot 与智能体 → 外部智能体 → 轻量助手 → 更多设置」（对象编号 rt:builtin）。无需创建任务，也不读取无关任务或当前设置值。供应商、模型、凭据和启用条件仍在原专用表单整体校验，密钥只由本人填入密钥库。

主控普通对话可起草公开字段目录支持的单项 ConfigEdit JSON，也可识别已有完整单字段修改语句。草案不等于授权。“先不改”、解释、举例和否定不生成写入。实际预览才读取该字段，按原导入入口展示目标、旧值、新值和影响；本人用密钥库口令单独批准。旧差异、错误对象、过期版本或无效会话不能保存。机器人、受管提议和其他专用表单继续使用各自原入口。

保存后平台回读该字段，读回一致与后续运行采用分别说明。新主控草案卡可在三分钟内要求重新核对恢复差异；平台先核验原操作、本会话、当前值与版本，再生成新的预览，仍需本人重新批准。恢复原值与口令不发送给模型。原有外部导入手册流程仍可由本人核对原值后提交反向单项方案。

Windows 上留空时先在 PATH 查找原生 codex.exe，再检查独立版、常见的 npm 全局安装目录和托盘从当前用户注册的桌面版取得的程序。重新检测会重新检查这些位置。刚安装或更新桌面版后，若仍找不到程序，请退出托盘再启动 OpenDots。手填的绝对路径始终优先，失效时不会擅自切换版本。不要把临时缓存目录或带版本号的应用包路径写入永久设置。

Codex 检测区分程序缺失、已配置路径失效、版本不可读、明确未登录、权限不足与未知原因，并给出对应操作。非零退出码本身不足以证明未登录。不会自动改路径、安装软件或接管桌面。
