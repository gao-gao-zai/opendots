# 17　第九阶段开发与离线验收

开发包 `0.2.0-dev.1` 对应 `bb26bf2b297f0287eef0a0c8a5bc065898382718`，对照提交为 `3ae92c73`。内部验收，未打标签或发布。对照[原始矩阵](04-acceptance.md)复核 53 项，52 项有对应离线通过记录，T24 仍关闭。模型对真实意图的理解质量、实机体验和正式发布资格均未签收。

## 对用户的变化

- **暂停优先**　在主控选中任务后，可以直接暂停，限制原动作时先停止再展示修订。已阻止新执行、请求停止在途动作和确认进程已退出是三个不同状态。未知回执手动复用命令号，旧回执不能确认恢复后的版本。问句、引用、配置诊断与权限不明确的输入不应转成控制。识别使用[明确表达规则](../../packages/contracts/src/stop-intent.ts)，有歧义时请用任务卡。
- **总 Dot 协调**　[汇总](../../packages/contracts/src/task-coordination.ts)展示每项的前置条件、失败、缺少的验证、共享写入范围和下一步。失效证据不计入可复核交付。每份报告单独复用上游判断，不把判断带到另一次读取。共享范围提示需要协调的工作，具体文件是否冲突仍要检查。
- **专业 Dot 拆解**　受管 API 轮次可调用 `step_plan`。步骤建议必须覆盖原验收项，关联当前单、修订、会话及授权。仅采信平台标记的成功工具结果。可采用标记在内存中保留最近 256 份，重启后不恢复。普通回复不能伪装成草案。预览、修订、派发和验收相互独立。
- **私用远程操作**　本人私聊可按编号或引用当前卡暂停，歧义时选择任务。私聊 `/amend` 和私网「只改任务要求」保留原验收与可完整表示的步骤。私网列表在授权和筛选后每页返回至多 40 项。重启只恢复可重新核验且从未开始发送的短时状态引用，不重发原文、按钮、命令或结果未知的消息。详见[操作指南](08-private-access.md)。
- **配置与选人**　配置操作仍限单字段、额外授权和逐次审批。浏览器回放真实界面和请求客户端，服务、口令和运行时使用模拟响应。数据库、定时调度及权限由服务端测试另验。选人对照新增 24 条固定对比、15 条资格核对和撤权恢复序列，未用于真实模型评分。60 份合成样本通过结构检查，仅对 42 份开发样本导出 126 个评测包。

## 统一离线回归

中间提交 `8bd7f7fd` 在并行高负载下有 1 项远程工作树恢复测试超过 60 秒。保留原时限，错峰复跑该文件三次，每轮 20 项通过。最终提交先跑这组宿主测试，再并行运行其余分组，以下统计只取最终提交的执行记录。[跳过与未采集清单](17-stage9-skips.md)逐条列出条件和受影响的能力。

各组在隔离目录中运行，按仓库路径和用例全名、状态及重复次数核对。共收集 857 / 858 个测试文件，**8,485 项通过，0 项失败，163 项条件跳过**。原生 Linux 沙箱测试文件 `s18-check-sandbox.test.ts` 整组未运行，未计入跳过数。SSH 使用同机隔离回环。CI 子集通过 4,035 项，跳过 3 项，均与主套件重合。SSH 回环文件在主套件和独立回环环境各执行一次，仅计入下表的 SSH 回环组。

| 分组 | 文件 | 通过 | 跳过 |
| --- | ---: | ---: | ---: |
| 核心、协议、适配器与场景 | 430 | 3,929 | 69 |
| 服务端主体 | 326 | 3,441 | 39 |
| 远程工具宿主 | 1 | 20 | 0 |
| Web | 79 | 981 | 0 |
| 受限模拟命令与隔离场景 | 16 | 101 | 19 |
| Claude 专项 | 3 | 8 | 13 |
| Codex 专项 | 1 | 0 | 23 |
| SSH 回环 | 1 | 5 | 0 |

Codex 专项中 23 项全部条件跳过。其他套件中的 Codex 模拟测试与上述专项分开统计。

类型检查、Lint、源码、Web 构建和警告检查、服务端打包及内嵌手册检查通过。以下补充证据均未重复累计。

- 生产构建浏览器 21 项。T20 双窗口模拟中文输入、360 像素窄屏、修订冲突、断线和恢复。单项暂停另用浏览器连接隔离服务，先发送「先别继续」，再对另一单发送「先别写代码，进度怎么样了？」。只出现两个单项暂停命令，关闭编辑后仍保留原要求，无新增 Agent 或模型请求。
- [配置浏览器](../../packages/web/scripts/config-browser.mjs)记录 21 项检查。运行界面与模拟服务不代表实机授权或真实模型行为。
- 附加回放涵盖暂停后重启撤权与双重启账务（joint）、原号重试与并发修订（retry）、QQ 意图隔离（qq）、纯文本接续状态查询（statuscopy）。仅在隔离测试副本中组合已有夹具。
- 首轮发现配置否定句和问句误拦、汇总断言沿用旧文字、500 条记忆的索引构造超过 150 毫秒。修正分类和断言后，索引仅格式化可能显示的前缀。远程助手测试等到脱离原进程组的子进程真正开始执行后再检查。原耗时限制未放宽。两份测试重复 6 轮，每轮 30 项通过，500 条用例整体耗时 7.8–67.1 毫秒。

中间提交在并行负载下还出现过一次工具宿主输入流关闭后退出码为 1。最终提交另对同一 EOF 场景复跑四次，均返回取消并确认子进程被清理。初次错误没有充分日志可确定原因，不能据此断言重负载下再无异常。

## 万单与长依赖

表中为中位数（最小值–最大值），单位为毫秒。均在共享构建机运行，绝对时间受其他测试影响，不能当作网络、平台投递或页面绘制耗时。

[交替对照](../../packages/server/scripts/progress-load-bench.mjs)按旧、新、新、旧顺序在两个源码版本上运行同一脚本，每批独立预热后取 5 次，每版共 10 次。1 万条记录，其中 6,666 项可见，无共享输入。旧版返回完整列表，新版只取相同的前 40 项。写入和复核交替执行。

| 操作 | 第八阶段 | 第九阶段 |
| --- | ---: | ---: |
| 私网读取并解析 | 2,547.47（2,127.80–2,824.29） | 45.12（25.23–99.70） |
| 机器人按短号查询 | 2,035.07（1,704.82–2,299.60） | 99.50（81.04–182.56） |
| 无关执行轮次写入后的复核 | 1,812.76（1,778.78–2,003.90） | 0.25（0.21–0.48） |
| 单条列表成员等值写入后的复核 | 1,879.62（1,798.20–1,905.10） | 4.19（2.80–7.44） |

短号只缩小候选，碰撞不自动选中。仅当同一连接的读数与授权可核对、列表没有共享输入时，才能忽略无关证明写入或仅复核唯一更新的成员。跨连接提交、结构变化、不确定的写入和共享输入关联写入仍走完整复核。更改非当前页成员会使旧卡失效。

[活跃任务](../../packages/server/scripts/active-order-bench.mjs)和[长链](../../packages/server/scripts/chain-order-bench.mjs)各预热一次、计时三次。文件型 SQLite 使用 WAL 和 FULL，每组一万条工单。活跃组使用模拟的执行轮次和进程记录。链式与密集组均为 625 个目标，每个 16 项。

| 场景 | 私网首 40 条含解析 | 机器人首次构造 /tasks |
| --- | ---: | ---: |
| 万条活跃记录 | 109.38（109.26–113.15） | 1,780.85（1,703.15–1,797.08） |
| 链式共享，9,375 条边 | 198.09（194.02–269.56） | 5,070.55（5,006.50–5,208.46） |
| 密集共享，75,000 条边 | 230.16（217.13–285.65） | 7,213.09（7,102.40–7,253.12） |

保留的私网完整快照在万条活跃、链式共享、密集共享三组分别用时 7,318.45（6,909.46–7,407.57）、10,300.37（10,105.40–10,994.07）、11,985.17（11,891.15–12,274.06） 毫秒。首屏改进不能外推至完整快照、深页搜索或整表建卡。机器人首次载入密集依赖、共享输入变更后的整表核对仍有秒级等待。推荐优先用短号查单。

## 内部包与升级回退

Linux 包已通过模拟驱动、临时目录和回环冒烟。Windows 便携包完成严格静态检查和跨包对比，安装包仅校验文件头和摘要。复查四份文件的 SHA-256、两个运行包的构建号和源码包中全部 2,982 个文件与 Git 对象的一致性。开发版编号沿用 0.2.0-dev.1，请以提交和摘要区分构建。

| 文件 | SHA-256 |
| --- | --- |
| `OpenDots-0.2.0-dev.1-win-x64.zip` | `c47da672b325ebccadb2d233e3ad7b639c1faa33bd28216f04c6b6a8a689368a` |
| `OpenDots-0.2.0-dev.1-setup-win-x64.exe` | `a9f65bf1d3e17b7760395d71fbffe016404f5e06efce106b2a8c3e6a4dfacb1d` |
| `opendots-0.2.0-dev.1-linux-x64.tar.gz` | `da4c6bbd909dcc0a6577878c0407204ad25a2552dc5fea55ad01b365cb2f5344` |
| `opendots-0.2.0-dev.1-source.tar.gz` | `3e1ebe3cb057614ead7d618cf2b7c9059102e44648a9b3bb5eaa75c8e7deab22` |

[升级演练](../../packages/server/scripts/upgrade-rehearsal.mjs)从旧提交 `3b9187a6` 构造 018 合成库，升至 026，投影重建两次，旧程序拒绝打开新库。恢复升级前独立副本至 018，核对事件、消息、费用和待办副作用。同一提交的 [T19 迁移测试](../../packages/server/src/db/migration-020-021.test.ts)另验备份失败、快照缺事件、重建中断回滚，以及旧投递不加入恢复队列。没有运行原生安装程序，也没有接触用户数据库。

## 53 项逐条核对

原编号保留 T40–T42 的空位。链接列出代表性用例文件与附加记录标识。场景包含多个断言时结合不同层测试核对。条件跳过、真实平台或人工质量评价不作为通过依据。

| 场景与需求 | 主题 | 结论 | 本轮核对重点 | 代表性证据 |
| --- | --- | --- | --- | --- |
| T01 · R01、R10 | 迁移与无项目职责 | 离线通过 | 旧项目助手、归档记录和权限不合并。新电脑助手无需项目，未授权不能启动。 | [test / goals](../../packages/testkit/test/goals.test.ts)、[migration-020-021](../../packages/server/src/db/migration-020-021.test.ts) |
| T02 · R02 | 日常查询 | 离线通过 | 询问是否发布时只查现有依据。打包记录与发布证据分开，撤销证据不采信。 | [goalIntake](../../packages/web/src/pages/dots/goalIntake.test.ts) |
| T03 · R02、R04 | 总管与直达 | 离线通过 | 总 Dot 和专业 Dot 分别处理同一修复，重放各留一份登记，保留禁止事项。 | [goal-parity](../../packages/server/src/bus/goal-parity.test.ts) |
| T04 · R03 | 同名项目 | 离线通过 | 同名项目按机器与编号消歧，只能登记获准的目标。 | [goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts) |
| T05 · R03、R08 | 错误范围 | 离线通过 | 错绑工作区、漏填和伪造单号均拒绝，接管、重启和合并再查归属。 | [order-boundaries](../../packages/core/test/order-boundaries.test.ts)、[order-info-requests](../../packages/core/test/order-info-requests.test.ts)、[test / goals](../../packages/testkit/test/goals.test.ts)、[order-checkouts](../../packages/server/src/git/order-checkouts.test.ts)、[worktree](../../packages/server/src/git/worktree.test.ts)、[local](../../packages/server/src/info/local/local.test.ts)、[read-tools-e2](../../packages/server/src/dot/read-tools-e2.test.ts) |
| T06 · R03、R05 | 无资格候选 | 离线通过 | 机器、模型、权限或职责不符时排除候选。补查顺序变化、撤权与恢复。 | [goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[goal-routing](../../packages/core/test/goal-routing.test.ts)、[goal-coordination](../../packages/core/test/goal-coordination.test.ts)、[goalComparison](../../packages/web/src/pages/work-orders/goalComparison.test.ts) |
| T07 · R04 | 依赖与写入 | 离线通过 | 非法图拒绝，失败上游只阻塞相关项。补查 16 项、120 条边的汇总与源依据清除。 | [managed-steps](../../packages/core/test/managed-steps.test.ts)、[task-coordination](../../packages/contracts/test/task-coordination.test.ts)、[step-plan-runtime](../../packages/server/src/managed-context/step-plan-runtime.test.ts)、[step-drafts](../../packages/server/src/managed-context/step-drafts.test.ts) |
| T08 · R06 | 修订与旧批准 | 离线通过 | 暂停后修订发布要求，原合并及发布批准失效。明确禁令优先于后续问句和引文，其他任务的要求不能暂停被引用单。 | [order-boundaries](../../packages/core/test/order-boundaries.test.ts)、[goal-parity](../../packages/server/src/bus/goal-parity.test.ts)、[goalStop](../../packages/web/src/pages/dots/goalStop.test.ts)、[managed-stop-message](../../packages/core/test/managed-stop-message.test.ts)、[stop-intent](../../packages/contracts/test/stop-intent.test.ts)、[transport](../../packages/server/src/messaging/transport.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts)、单项暂停浏览器 |
| T09 · R06 | 暂停后重启撤权 | 离线通过 | 暂停后重启再撤权，旧操作与启动被拒。旧隔离会话不能停新版本，已暂停再请求不新建版本。 | [managed-context / runtime](../../packages/server/src/managed-context/runtime.test.ts)、[goalStop](../../packages/web/src/pages/dots/goalStop.test.ts)、[managed-stop-message](../../packages/core/test/managed-stop-message.test.ts)、joint、单项暂停浏览器 |
| T10 · R07 | 失败优先于自报成功 | 离线通过 | 自报成功仍须匹配本版平台检查。汇总标记冲突，旧通过记录不能放行。 | [managed-steps](../../packages/core/test/managed-steps.test.ts)、[supervisor](../../packages/server/src/agents/supervisor.test.ts)、[task-coordination](../../packages/contracts/test/task-coordination.test.ts)、[chief-tools](../../packages/server/src/managed-context/chief-tools.test.ts) |
| T11 · R07 | 暂缓与移出范围 | 离线通过 | 暂缓检查仍列待验。正式移出范围后按新条件认定，保留未验事实。 | [managed-steps](../../packages/core/test/managed-steps.test.ts)、[StepSuggestion](../../packages/web/src/pages/work-orders/StepSuggestion.test.tsx) |
| T12 · R05、R07 | 一次返工 | 离线通过 | 付费返工默认关闭。显式许可只消费一次，拆步不刷新次数。 | [managed-repair](../../packages/core/test/managed-repair.test.ts) |
| T13 · R05、R06 | 重复请求与未知结果 | 离线通过 | 同号并发、换参、换主体及中断恢复分别核对。丢失回执不自动重发。 | [test / goals](../../packages/testkit/test/goals.test.ts)、[managed-repair](../../packages/core/test/managed-repair.test.ts)、retry |
| T14 · R05 | 共享上限 | 离线通过 | 共享额度竞争和遗漏费用经两次重启仍须补账，预留不重复扣费。 | [managed-execution](../../packages/core/test/managed-execution.test.ts)、joint |
| T15 · R06 | 部分交付 | 离线通过 | 取消仅作用于选中项及依赖，独立交付仍可见，汇总区分失败和未检查。 | [goal-coordination](../../packages/core/test/goal-coordination.test.ts)、[test / goals](../../packages/core/test/goals.test.ts)、[task-coordination](../../packages/contracts/test/task-coordination.test.ts)、[chief-tools](../../packages/server/src/managed-context/chief-tools.test.ts) |
| T16 · R08 | 迟到与会话隔离 | 离线通过 | 跨单迟到报告、压缩、唤醒和重启只恢复原单材料。 | [managed-isolation](../../packages/testkit/test/managed-isolation.test.ts) |
| T17 · R08 | 记录可见性 | 离线通过 | 已知 ID、检索、历史、删除、父单、转发、旧工具及状态流仍受会话范围约束。 | [managed-isolation](../../packages/testkit/test/managed-isolation.test.ts)、[order-window](../../packages/server/src/console/order-window.test.ts)、[list-validation](../../packages/server/src/store/list-validation.test.ts) |
| T18 · R08 | 共享、撤销和清除 | 离线通过 | 共享需确认，撤权后失效。紧急清除覆盖摘要、索引、依据及受控 Git 对象。 | [managed-isolation](../../packages/testkit/test/managed-isolation.test.ts) |
| T19 · R10 | 升级与退回 | 离线通过 | 旧库重建、缺损备份拒绝与回退。另用旧程序产生 018 合成库，升至 026 后重建两次，从升级前副本恢复。 | [migration-020-021](../../packages/server/src/db/migration-020-021.test.ts)、upgrade |
| T20 · R09 | 旧窗口安全暂停 | 离线通过 | 双窗口并发只接受一次修订，主控旧窗口仍能安全暂停。另验生产页面输入法、窄屏与断线。 | [owner-stop](../../packages/testkit/test/owner-stop.test.ts)、[goal-parity](../../packages/server/src/bus/goal-parity.test.ts)、[goalIntake](../../packages/web/src/pages/dots/goalIntake.test.ts)、[test / goals](../../packages/core/test/goals.test.ts)、[goalStop](../../packages/web/src/pages/dots/goalStop.test.ts)、retry、单项暂停浏览器、T20 浏览器 |
| T21 · R02、R03、R08 | 机器人意图隔离 | 离线通过 | 私聊进度查询、群聊拒绝、开发 QQ 机器人分别回放。开发单没有私聊发言权。 | [qq-development](../../packages/server/src/messaging/qq-development.test.ts)、qq |
| T22 · R04、R08 | 上游变更 | 离线通过 | 上游版本、共享许可或工作区提交变化使下游失效，重新交接前不能沿用。 | [test / goals](../../packages/core/test/goals.test.ts) |
| T23 · R06、R10 | 旧工作交接 | 离线通过 | 旧单拒绝后留下交接关系，未送达材料不随改派转移，归档后旧批准失效。 | [order-boundaries](../../packages/core/test/order-boundaries.test.ts)、[order-info-requests](../../packages/core/test/order-info-requests.test.ts)、[test / goals](../../packages/core/test/goals.test.ts) |
| T24 · R03、R05 | 低风险自动分派 | 关闭 | 唯一合格候选只预演。另测固定样本、次序变化和资格过滤。没有真实盲评，免确认分派未启用。 | [goal-routing](../../packages/core/test/goal-routing.test.ts)、[goalComparison](../../packages/web/src/pages/work-orders/goalComparison.test.ts) |
| T25 · R09 | 筛选与去重 | 离线通过 | 按目标与负责人筛选，重连和事件重放不重复累计、通知或显示有效按钮。 | [notifier](../../packages/web/src/lib/notifier.test.ts)、[scopeDraft](../../packages/web/src/pages/work-orders/scopeDraft.test.ts) |
| T26 · R01、R02、R04 | 跨职责追加 | 离线通过 | 同意跨职责追加后保留原单、版本和预算，拒绝或撤权不追加。 | [goal-coordination](../../packages/core/test/goal-coordination.test.ts)、[goal-extend](../../packages/server/src/bus/goal-extend.test.ts) |
| T27 · R05、R07 | 双模型工作流 | 离线通过 | 双模型工作流保留专用审核，账户变化与新轮次重新核对批准。 | [workflow](../../packages/core/test/workflow.test.ts)、[managed-steps](../../packages/core/test/managed-steps.test.ts) |
| T28 · R06、R07、R08 | 清除证据 | 离线通过 | 清除依据后仍可见历史结论和清除时间，不能作为当前可复核交付。 | [goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[purge-evidence](../../packages/server/src/secrets/purge-evidence.test.ts)、[task-coordination](../../packages/contracts/test/task-coordination.test.ts) |
| T29 · R11、R13 | 邀请与权限 | 离线通过 | 配对邀请过期、复用、只读越权或跨站操作均拒绝。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[order-window](../../packages/server/src/console/order-window.test.ts) |
| T30 · R11、R12 | 指定执行目标 | 离线通过 | 同名项目只在指定模拟远端产生执行记录，另一设备可核对目标与版本。 | [gateway](../../packages/server/src/console/gateway.test.ts) |
| T31 · R11、R13 | 回执丢失与接续 | 离线通过 | 丢失响应后按原编号核对。获准设备能接续查询，不能取走另一端的专属回执。 | [gateway](../../packages/server/src/console/gateway.test.ts) |
| T32 · R12、R13 | SSH 失联 | 离线通过 | 回环 SSH 和模拟失联分别核对。进程退出未确认时保留保护，身份变化废止旧授权。 | [m7-k4-link](../../packages/core/test/m7-k4-link.test.ts) |
| T33 · R11、R13 | 同时操作 | 离线通过 | 多端版本冲突只提交一次。旧决定和旧修订不能覆盖新状态。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[remote-revision](../../packages/server/src/managed-context/remote-revision.test.ts) |
| T34 · R11、R12、R13 | 撤销设备 | 离线通过 | 撤销设备后，未消费许可、旧回执及排队动作一并受限，其他设备授权独立。 | [gateway](../../packages/server/src/console/gateway.test.ts) |
| T35 · R12、R13 | 主控不可达 | 离线通过 | 主控或执行端失联时保留未知状态。恢复后查原编号，避免虚报已停止。 | [gateway](../../packages/server/src/console/gateway.test.ts) |
| T36 · R11、R13 | 关闭远程入口 | 离线通过 | 回环 HTTPS 隔离管理路由。关闭入口或撤销许可后旧会话失效。 | [gateway](../../packages/server/src/console/gateway.test.ts) |
| T37 · R14 | 本人私聊 | 离线通过 | 两个模拟官方通道只响应已绑定本人的获准私聊。群、频道及转发均拒绝。 | [transport](../../packages/server/src/messaging/transport.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts) |
| T38 · R14 | 切换 Dot | 离线通过 | 话题选择和默认负责人分离。旧卡不能跟随切换，重新绑定不恢复旧权限。 | [messaging / service](../../packages/server/src/messaging/service.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts) |
| T39 · R14、R16 | 三端操作一致性 | 离线通过 | 三端分别回放建单、暂停、修订、恢复、查证据和取消。补查只改要求且保留检查规则及步骤。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[remote-revision](../../packages/server/src/managed-context/remote-revision.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts) |
| T43 · R14、R17 | 高风险再验证 | 离线通过 | 普通决定可在本人私聊办理。高风险动作逐次独立核验，过期或报告变化需重验。 | [gateway](../../packages/server/src/console/gateway.test.ts) |
| T44 · R17 | 旧卡与重放 | 离线通过 | 两端同时提交仅一次生效。换身份、转发、旧回调与解绑重放无效。授权代次改变后旧暂停选择卡不可用。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts)、[list-reads](../../packages/server/src/store/list-reads.test.ts) |
| T45 · R16 | 格式与长内容 | 离线通过 | 中文、代码、分片敏感文本及格式拒绝回退均保留必要操作，先脱敏再分页。 | [transport](../../packages/server/src/messaging/transport.test.ts) |
| T46 · R16 | 草稿与流结束 | 离线通过 | 模拟 Telegram 草稿和 QQ 累计更新。终态收尾，超窗、撤权和未知结果停止继续发。 | [transport](../../packages/server/src/messaging/transport.test.ts) |
| T47 · R16、R17 | 命令与按钮 | 离线通过 | 菜单、参数和回调按当前资格检查，纯文本路径不能绕过验证。补查短号碰撞。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[transport](../../packages/server/src/messaging/transport.test.ts)、[order-window](../../packages/server/src/console/order-window.test.ts) |
| T48 · R16 | 限流与送达 | 离线通过 | 重复入站不重复建单，限流和终态竞态不重复外发。仅恢复发送前的有效状态引用。QQ 以新消息索引查询原任务。 | [transport](../../packages/server/src/messaging/transport.test.ts)、[outbox](../../packages/server/src/messaging/outbox.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts) |
| T49 · R16 | 纯文本扩展 | 离线通过 | 纯文本模拟端可展示授权进度和单项查询，不接受自授信任、审批或控制。 | [transport](../../packages/server/src/messaging/transport.test.ts)、statuscopy |
| T50 · R18 | 内嵌手册 | 离线通过 | 离线手册校验章节、字段及错误示例，同版本契约漂移可查。另核对内嵌手册与提交号。 | [guide](../../packages/server/src/agent-guide/guide.test.ts)、embedded |
| T51 · R18 | 只读诊断 | 离线通过 | 同名要求先澄清，诊断和否定问句不生成修改，敏感标记不进入授权范围外的记录。 | [goalIntent](../../packages/web/src/pages/dots/goalIntent.test.ts)、[config-changes](../../packages/contracts/test/config-changes.test.ts)、[config-changes / service](../../packages/server/src/config-changes/service.test.ts)、[guide](../../packages/server/src/agent-guide/guide.test.ts)、配置浏览器 |
| T52 · R18 | 专业 Dot 巡检 | 离线通过 | 限定任务和字段授权，确认后才覆盖该 Dot 的巡检值，模拟时钟核查实际调度。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、配置浏览器 |
| T53 · R18 | 全局并发 | 离线通过 | 全局并发另验本人，篡改、过期和重放失败，现有执行保留。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts) |
| T54 · R18 | 修改冲突与对账 | 离线通过 | 版本、字段或授权代次变化须重新预览。事务中断不留半次修改，重启后可查原操作。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、配置浏览器 |
| T55 · R18 | 权限边界 | 离线通过 | 额外字段、跨会话、远程来源及执行型 Agent 不能获得配置写权限。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、配置浏览器 |
| T56 · R18 | 生效和恢复 | 离线通过 | 分别检查保存与生效。恢复继承再次审批，写后不一致时保护后续修改。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、配置浏览器 |

## 独立审查和边界

三组独立审查分别检查停止与协调、远程操作与列表复核、验收记录及开发包。修复和复查覆盖以下问题。

- 原先后文的疑问词和引文可能遮蔽首句禁令。现在先核对完整的首句指令，明确指向其他任务时要求澄清。主控、旧受管客户端和机器人均有对应断言。复审还发现复合限制漏判，以及仅询问其他项目所受影响时被误拦。修正后用 5 种指令分别配 10 个追问或状态陈述与 5 条跨目标控制指令做交叉检查。只有完整的跨目标指令参与冲突判断，其他任务已暂停的状态报告不影响本单停止。
- 引用卡片时，逐句匹配可能绕过对其他任务的判断。现在发现范围不清或要求控制整个目标时直接提示选择对象，也不会转入修订或新建目标。
- 多任务暂停卡改用任务列表的会话复核，生成后更换 Dot 授权代次会使旧卡失效。
- QQ 恢复发送成功后保存本次回执的新消息索引。恢复卡可以用于查询对应任务，不重建旧按钮。
- 验收说明现已附逐条跳过条件和受影响能力。

三位未参与实现的审查员按最终代码提交 `bb26bf2b` 复核。停止与协调审查确认已报告的误停、漏停问题关闭。远程操作审查确认旧选择卡和 QQ 回执修复有效。证据审查复算原始用例、跳过清单、场景映射、性能、四包及升级回退记录，未发现混用中间提交结果。未发现新的阻断项。

自然语言控制只覆盖当前规则可确定的表达。对象不明确时可在主控使用单项暂停按钮，或在本人私聊用 `/pause 任务编号`。

真实模型及盲评、官方 Telegram 和 QQ、实体手机、独立 SSH 目标、原生 Linux 沙箱、Windows 安装升级卸载与自启均未验。公用机器人不在本版范围。
