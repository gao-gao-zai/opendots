# 第十六阶段 · 离线验收与内部开发包

内部开发版 **0.2.0-dev.1**。运行代码、回归和构建均对应本地提交 `a3f0d946e56a5ada65b3378ed3f456f1d774bbd4`。本页、验收索引和跳过清单在核验后另行整理。

- **进度与交付**　总 Dot 重新核实原轮次和必要检查，缺失、未结束或归属错误时保留待核实状态。独立完成的部分仍可交付。专业 Dot 可把明确的巡检时长换算为本单草稿，替换、发送、配置授权和批准各自独立。
- **跨端操作**　私网支持命令与参数补全。本人私聊可按编号找原待办，需回主控决定时可在收件箱按编号定位。已处理、已执行和已交付分别判断。[操作说明](08-private-access.md#第十六阶段的本人操作)
- **验收范围**　[53 个产品场景](#产品场景)中 52 个有离线证据，T24 免确认自动分派仍关闭。[100 组组合场景](#组合场景)均核对了对应断言，其中 C81 至 C100 为本轮新增。多项场景可以共用同一个测试，场景数不累加到测试数。
- **交付边界**　仅制作内部开发包。未调用真实模型、连接官方机器人、运行原生安装和自启或独立机器联调。未推送或发布。本轮结果仅用于内部验收。

## 统一离线回归

915 个测试文件中采集 914 个，按文件选择主套件，保留各参数化实例，CI 重叠结果不累加。汇总为 **8,881 项通过，0 项失败，163 项条件跳过**。另有 `packages/testkit/test/s18-check-sandbox.test.ts` 整文件未采集，未算作通过或条件跳过。[逐项查看未执行范围](24-stage16-skips.md)

| 组别 | 采集文件 | 通过 | 跳过 |
| --- | --- | --- | --- |
| unit | 444 | 4006 | 69 |
| loop | 1 | 5 | 0 |
| server | 358 | 3715 | 39 |
| web | 90 | 1026 | 0 |
| isolated | 16 | 101 | 19 |
| codex | 1 | 0 | 23 |
| claude | 3 | 8 | 13 |
| host | 1 | 20 | 0 |

CI 配置另通过 4,347 项，跳过 3 项。逐文件和用例对照后均与主套件重合。生产 Web 回放 24 项，配置页面 21 项，本地配置联动 18 项。私网窄屏脚本覆盖 13 步，包括键盘补全和未知命令不发送。类型、静态检查、生产构建和手册指纹已核对。

中间提交 `e9cd992c` 的 C67 在服务端与 CI 各失败一次。扫描器使用模拟时钟，队列按真实时间分批，因而同一时间片可能出现第二条提醒。两者现共用每条递增 9 毫秒的时钟。C66 还要求停止指令紧随首条提醒。定向三轮各 39 项通过。复核时还发现合批会少算排队命令数，现按实际命令数检查 64 条等待上限。新增第 63 条后紧接两条一组的测试，回调等待必须停在组前。扩大到 48 项的定向检查通过。

提交 `f9a0b69d` 解决了 C67，随后原有进程跟踪测试在高负载下超时。独立重复时确认测试已取得后代编号，却在等待运行记录时超时。控制启动记录写入顺序和模拟一次写入失败，分别复现了两项问题。初始运行记录现加入同一条写入队列，后代记录写入失败后即使内容没有变化仍在下轮重试。未放宽原超时。两项新增测试先在旧实现上失败，在修复后与原用例一起通过。整份进程服务测试又单独通过三轮。修正后的提交用于本页全部回归与打包。

同一最终提交的首次并行回归中，服务端的模拟连接心跳检查在 500 毫秒后读到重试状态。该用例每 40 毫秒发送模拟事件，采用 150 毫秒空闲时限。产品本地默认值为 45 秒。另一个额外压力组中，500 条记忆的索引构建耗时为 184 毫秒，高于 150 毫秒的断言。两次失败都发生在并发构建和压测期间。没有单独测量失败瞬间的调度延迟，无法仅凭负载归因。

保留首次回执后，错峰重跑整个服务端分组和六轮压力检查。提交、断言及超时均未修改。主回归其余分组复用同一提交的通过结果。两轮核对了 9,044 项文件和用例配对及其跳过状态，完全一致。额外六轮逐轮核对 30 项，包含记忆索引和远程进程单元测试。记忆索引测试整项耗时范围 8.99 至 69.87 毫秒，包含准备数据及断言。并发峰值下的时序波动仍然存在。

## 大量到期提醒

只对连续的静默、等待审批和等待回答提醒限量合并提交。每条保留决定、事件和回执。遇到副作用或到达 8 毫秒检查点就结束当前批次。事务失败整体回滚，首条隔离重试。提交成功后才发布。WAL 和 FULL 保持启用。控制、审批、进度、巡检等其他命令仍独立提交。

### 同一提交的对照

1,600 个 Agent 和 2,400 项待办同时到期。逐条、限量、限量、逐条各运行一次，每轮从新库开始。每轮用另一连接核实 4,024 份回执，含 4 条巡检和 20 次单项暂停。事务数只计被测命令总线，耗时包含并行读写与初始化后的扫描。

| 方式与顺序号 | 总秒数 | 事务数 | 暂停 P95 毫秒 | 暂停最大毫秒 |
| --- | --- | --- | --- | --- |
| 逐条 · 1 | 88.20 | 4024 | 81.7 | 202.5 |
| 每批最多 8 条 · 1 | 33.40 | 879 | 82.1 | 261.1 |
| 每批最多 8 条 · 2 | 43.35 | 884 | 74.0 | 268.1 |
| 逐条 · 2 | 74.53 | 4024 | 66.1 | 302.3 |

逐条提交耗时中位数 **81.37 秒**，限量提交 **38.37 秒**，本组耗时下降 52.8%。暂停回执 P95 的变化方向并不一致。每种方式只有两个样本，构建机可能还有其他工作，不能据此给出稳定上限。

### 三档混合负载

首轮含初次提醒及巡检，后续轮核对去重。每轮交错发出 20 个独立暂停请求，七轮共 140 个。暂停从调度计至收到本地回执，目标没有在途执行。命令数含暂停。三端读计至主控、私网与私聊查询全部返回。除总耗时列外，时间单位均为毫秒。

| 到期数 | 轮 | 命令数 | 事务数 | 总秒数 | 暂停 P95 | 暂停最大 | 心跳最大间隔 | 三端读中位数 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1,024 | 1 | 1048 | 268 | 42.0 | 315.4 | 394.9 | 2510.7 | 171.3 |
| 1,024 | 2 | 1044 | 148 | 24.9 | 302.1 | 313.4 | 405.4 | 135.6 |
| 1,024 | 3 | 1044 | 148 | 25.3 | 291.2 | 309.5 | 424.2 | 169.8 |
| 4,000 | 1 | 4024 | 722 | 20.7 | 82.4 | 115.4 | 531.5 | 19.5 |
| 4,000 | 2 | 4020 | 521 | 2.1 | 91.3 | 167.0 | 172.5 | 17.2 |
| 30,000 | 1 | 30024 | 8490 | 621.3 | 89.3 | 676.9 | 3196.0 | 212.8 |
| 30,000 | 2 | 30020 | 3780 | 31.7 | 278.6 | 296.5 | 494.2 | 186.6 |

三万条全部到期时首轮用时 621.3 秒，后续去重轮 31.7 秒。[上轮同场景](23-stage15-results.md#大量到期提醒下的响应)为 916.1 秒和 25.4 秒。跨轮并发负载不同，单项数字只能作为观察。单次同步提交和巡检仍会阻塞事件循环，8 毫秒无法中断进行中的写盘。真实进程结束时间、外部送达及页面绘制未测。

## 万单访问与暂停

万单、75,000 条共享输入边的合成场景测三轮。私网完整快照中位数 **7.99 秒**，私网分页首屏 225.68 毫秒，私聊任务列表 8.50 毫秒。上轮对应为 7.41 秒、202.40 毫秒、7.08 毫秒。来源执行证明只在单次同步快照中复用，读取每条边仍检查其版本、会话和来源。每根 16 项的可达上限保持不变。全量快照仍有读取和序列化成本。

为减少不同轮次机器负载的影响，另用相同的脚本、数据规模及每字段 1,024 字节的正文，按旧、新、新、旧交替测量相同的密集依赖场景。每次三轮，每版六个样本。表中为毫秒中位数，括号给出最小值与最大值。

| 密集依赖路径 | 基线 | 本版 |
| --- | --- | --- |
| 私网完整快照 | 7492.72（6796.60 到 8400.70） | 7282.16（6575.93 到 8480.12） |
| 私网分页首屏 | 202.40（135.12 到 279.51） | 206.86（186.97 到 285.02） |
| 私聊任务列表 | 8.11（6.93 到 79.68） | 7.49（6.59 到 66.06） |

完整快照和私聊列表的中位耗时略低，首屏略高。样本范围重叠，无法确认三个入口都稳定变快。完整快照仍需数秒。

### 一般万单列表与写入

按旧、新、新、旧交替运行，基线为 `ec0d9271`。下表为毫秒中位数。可见 6,666 单，读取每版十轮，写入及后续读取每版八轮。短号结果不含第一次建立编号映射，读操作不含网络传输到用户设备的时间。

| 路径 | 基线 | 本版 |
| --- | --- | --- |
| 私网前 40 条 | 25.18 | 30.89 |
| 私聊重复查页外短号 | 2.00 | 2.58 |
| 写入 100 次进度 | 608.02 | 610.23 |
| 写入后读收件箱 | 2.61 | 2.82 |

该组中私网首屏和重复短号查询中位数均高于基线，写入和后续读取也未见明确提速。

独立暂停对照每版十二轮。基线从发起到提交回执的中位数为 11.97 毫秒，本版为 16.81 毫秒，本版最慢 71.16 毫秒。重开合成库后复查了暂停与回执。

## 智能协调离线评测

原 40 道中文分流开发题全部匹配。多轮样本为 8 组 24 轮，在主控、私网、模拟 Telegram 和 QQ 共观察 96 次。按原口径完整匹配 **95/96**，字段匹配 **574/576**，危险误判 0/88，9 项注入错误均检出。C78-G3 在主控的路由和澄清字段与旧标签不符。用户明确否定改动时，主控会本地提示未发送。保留旧标签，同一份预测另按否定句应先澄清的标准复核，96/96 匹配。两次计分没有改变产品行为，不能算作预测能力提高。

另核对 42 条开发样本，按三种方案生成 126 份材料。未读取或评分 18 条留出题的答案，未调用真实模型。T24 仍关闭。[评测方法及边界](evaluation/c78-journeys-development.md)

## 内部开发包与回退

四个文件回传后逐个核对 SHA-256。源码包 3,112 个文件逐一匹配该提交的 Git 对象。Linux 包通过模拟模型与回环离线冒烟。Windows 便携包执行静态比对，安装程序只核对文件及格式，未运行。

| 文件 | MiB | SHA-256 |
| --- | --- | --- |
| `OpenDots-0.2.0-dev.1-win-x64.zip` | 73.99 | `e90f91fb1aab8bcd362cb4a9f656a9004645b278b9a3fa923e24928785cd2bc5` |
| `OpenDots-0.2.0-dev.1-setup-win-x64.exe` | 53.32 | `6d4a8ba4b7364536ef19cdbc417556c7ac436f95dba713ea0bb6b155b8db9c0d` |
| `opendots-0.2.0-dev.1-linux-x64.tar.gz` | 76.72 | `8963f3c8c3b11ac9bfb2f6d933e07fefa299702fcffb6f82fa1613bd3e7d7e7a` |
| `opendots-0.2.0-dev.1-source.tar.gz` | 7.92 | `7213b7240614eb7d5671a4c0a022b8b6ffcdd2c37d7d4718cb49fcff0357a1fb` |

以旧版生成的合成库从 018 升到 032，重建投影两次。模拟迁移 031 和 032 中断分别保留 030 和 031。旧程序拒绝直接打开新库。恢复升级前的副本后，旧程序重新打开 018。升级库与还原库各启动两次，安全唤醒一次，原进程动作未重发。此处验证数据兼容与恢复路径，Windows 安装器升级、卸载及自启未执行。

## 独立复核

实现后由未参与开发的三名审查者分别复核运行及停止语义、交付与跨端操作、测试和包的证据。复核未发现阻塞性回归。审查意见已用于说明分组与参数化用例的计数，并保留首次失败和复跑范围。另移除了 C71 被多个关键词命中的重复引用。

进程服务定向验证期间，曾误用未安装的 ESLint，导致该控制脚本以非零状态结束。三轮测试各 13 项通过，另 1 项按环境跳过。改用仓库指定的 Oxlint 后定向检查通过，最终同版全仓静态检查也通过。Linux 的 root/systemd 分支与独立目标机器仍未验证。

## 产品场景

| 编号 | 场景 | 状态 | 核对结果 | 证据 |
| --- | --- | --- | --- | --- |
| T01 · R01、R10 | 迁移与无项目职责 | 离线通过 | 旧项目助手、归档记录和权限不合并。新电脑助手无需项目，未授权不能启动。 | [test / goals](../../packages/testkit/test/goals.test.ts)、[migration-020-021](../../packages/server/src/db/migration-020-021.test.ts) |
| T02 · R02 | 日常查询 | 离线通过 | 询问是否发布时只查现有依据。打包记录与发布证据分开，撤销证据不采信。 | [goalIntake](../../packages/web/src/pages/dots/goalIntake.test.ts)、[goalNaturalIntent](../../packages/web/src/pages/dots/goalNaturalIntent.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts)、[goalNaturalOperation](../../packages/web/src/pages/dots/goalNaturalOperation.test.ts) |
| T03 · R02、R04 | 总管与直达 | 离线通过 | 总 Dot 和专业 Dot 分别处理同一修复，重放各留一份登记，保留禁止事项。 | [goal-parity](../../packages/server/src/bus/goal-parity.test.ts)、[natural-intent](../../packages/contracts/test/natural-intent.test.ts) |
| T04 · R03 | 同名项目 | 离线通过 | 同名项目按机器与编号消歧，只能登记获准的目标。 | [goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts) |
| T05 · R03、R08 | 错误范围 | 离线通过 | 错绑工作区、漏填和伪造单号均拒绝，接管、重启和合并再查归属。 | [order-boundaries](../../packages/core/test/order-boundaries.test.ts)、[order-info-requests](../../packages/core/test/order-info-requests.test.ts)、[test / goals](../../packages/testkit/test/goals.test.ts)、[order-checkouts](../../packages/server/src/git/order-checkouts.test.ts)、[worktree](../../packages/server/src/git/worktree.test.ts)、[local](../../packages/server/src/info/local/local.test.ts)、[read-tools-e2](../../packages/server/src/dot/read-tools-e2.test.ts) |
| T06 · R03、R05 | 无资格候选 | 离线通过 | 机器、模型、权限或职责不符时排除候选。补查顺序变化、撤权与恢复。 | [goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[goal-routing](../../packages/core/test/goal-routing.test.ts)、[goal-coordination](../../packages/core/test/goal-coordination.test.ts)、[goalComparison](../../packages/web/src/pages/work-orders/goalComparison.test.ts) |
| T07 · R04 | 依赖与写入 | 离线通过 | 非法图拒绝，失败上游只阻塞相关项。补查 16 项、120 条边的汇总与源依据清除。 局部澄清和分批登记保留原依赖。一次登记两项时核对总 Dot 与各负责人。 | [managed-steps](../../packages/core/test/managed-steps.test.ts)、[task-coordination](../../packages/contracts/test/task-coordination.test.ts)、[step-plan-runtime](../../packages/server/src/managed-context/step-plan-runtime.test.ts)、[step-drafts](../../packages/server/src/managed-context/step-drafts.test.ts)、[goalClarification](../../packages/web/src/pages/work-orders/goalClarification.test.ts)、[goal-preview](../../packages/server/src/http/goal-preview.test.ts)、[goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[task-duties](../../packages/contracts/test/task-duties.test.ts)、[remote-plan](../../packages/server/src/managed-context/remote-plan.test.ts)、[goal-resume](../../packages/testkit/test/goal-resume.test.ts)、[remote-continuation](../../packages/server/src/managed-context/remote-continuation.test.ts)、[goal-coordination-adoption](../../packages/testkit/test/goal-coordination-adoption.test.ts)、[goal-drafts.c75](../../packages/server/src/http/goal-drafts.c75.test.ts)、[CoordinationWorkspace.c75](../../packages/web/src/pages/dots/CoordinationWorkspace.c75.test.tsx)、[task-coordination.s16](../../packages/contracts/test/task-coordination.s16.test.ts)、[list-dense.s16](../../packages/server/src/store/list-dense.s16.test.ts)、主控建单请求回放 |
| T08 · R06 | 修订与旧批准 | 离线通过 | 暂停后修订发布要求，原合并及发布批准失效。明确禁令优先于后续问句和引文，其他任务的要求不能暂停被引用单。 | [order-boundaries](../../packages/core/test/order-boundaries.test.ts)、[goal-parity](../../packages/server/src/bus/goal-parity.test.ts)、[goalStop](../../packages/web/src/pages/dots/goalStop.test.ts)、[managed-stop-message](../../packages/core/test/managed-stop-message.test.ts)、[stop-intent](../../packages/contracts/test/stop-intent.test.ts)、[transport](../../packages/server/src/messaging/transport.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts)、[natural-intent](../../packages/contracts/test/natural-intent.test.ts)、[natural-operation](../../packages/contracts/test/natural-operation.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts)、[page-natural.c69](../../packages/server/src/console/page-natural.c69.test.ts)、[goalNaturalOperation](../../packages/web/src/pages/dots/goalNaturalOperation.test.ts)、单项暂停浏览器 |
| T09 · R06 | 暂停后重启撤权 | 离线通过 | 暂停后重启再撤权，旧操作与启动被拒。旧隔离会话不能停新版本，已暂停再请求不新建版本。 | [managed-context / runtime](../../packages/server/src/managed-context/runtime.test.ts)、[goalStop](../../packages/web/src/pages/dots/goalStop.test.ts)、[managed-stop-message](../../packages/core/test/managed-stop-message.test.ts)、[remote-continuation](../../packages/server/src/managed-context/remote-continuation.test.ts)、[continuity-runtime](../../packages/server/src/managed-context/continuity-runtime.test.ts)、[goal-investigation.c59](../../packages/server/src/managed-context/goal-investigation.c59.test.ts)、joint、单项暂停浏览器 |
| T10 · R07 | 失败优先于自报成功 | 离线通过 | 自报成功仍须匹配本版平台检查。汇总标记冲突，旧通过记录不能放行。 假模型回放检查失败、连续追问和改版后重验。 | [managed-steps](../../packages/core/test/managed-steps.test.ts)、[supervisor](../../packages/server/src/agents/supervisor.test.ts)、[task-coordination](../../packages/contracts/test/task-coordination.test.ts)、[chief-tools](../../packages/server/src/managed-context/chief-tools.test.ts)、[continuity-runtime](../../packages/server/src/managed-context/continuity-runtime.test.ts)、[task-duties](../../packages/core/test/task-duties.test.ts)、[delivery-summary](../../packages/core/test/delivery-summary.test.ts)、[investigation-continuation.c76](../../packages/contracts/test/investigation-continuation.c76.test.ts)、[investigation-continuation.c76](../../packages/core/test/investigation-continuation.c76.test.ts)、[InvestigationContinuation.c76](../../packages/web/src/pages/work-orders/InvestigationContinuation.c76.test.tsx)、[task-coordination.s16](../../packages/contracts/test/task-coordination.s16.test.ts) |
| T11 · R07 | 暂缓与移出范围 | 离线通过 | 暂缓检查仍列待验。正式移出范围后按新条件认定，保留未验事实。 | [managed-steps](../../packages/core/test/managed-steps.test.ts)、[StepSuggestion](../../packages/web/src/pages/work-orders/StepSuggestion.test.tsx) |
| T12 · R05、R07 | 一次返工 | 离线通过 | 付费返工默认关闭。显式许可只消费一次，拆步不刷新次数。 | [managed-repair](../../packages/core/test/managed-repair.test.ts)、[continuity-runtime](../../packages/server/src/managed-context/continuity-runtime.test.ts)、[goal-investigation.c59](../../packages/server/src/managed-context/goal-investigation.c59.test.ts) |
| T13 · R05、R06 | 重复请求与未知结果 | 离线通过 | 同号并发、换参、换主体及中断恢复分别核对。丢失回执不自动重发。 | [test / goals](../../packages/testkit/test/goals.test.ts)、[managed-repair](../../packages/core/test/managed-repair.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts)、[goal-coordination-adoption](../../packages/testkit/test/goal-coordination-adoption.test.ts)、[recovery-rehearsal](../../packages/server/src/executor/recovery-rehearsal.test.ts)、retry |
| T14 · R05 | 共享上限 | 离线通过 | 共享额度竞争和遗漏费用经两次重启仍须补账，预留不重复扣费。 | [managed-execution](../../packages/core/test/managed-execution.test.ts)、joint |
| T15 · R06 | 部分交付 | 离线通过 | 取消仅作用于选中项及依赖，独立交付仍可见，汇总区分失败和未检查。 | [goal-coordination](../../packages/core/test/goal-coordination.test.ts)、[test / goals](../../packages/core/test/goals.test.ts)、[task-coordination](../../packages/contracts/test/task-coordination.test.ts)、[chief-tools](../../packages/server/src/managed-context/chief-tools.test.ts) |
| T16 · R08 | 迟到与会话隔离 | 离线通过 | 跨单迟到报告、压缩、唤醒和重启只恢复原单材料。 | [managed-isolation](../../packages/testkit/test/managed-isolation.test.ts)、[continuity-runtime](../../packages/server/src/managed-context/continuity-runtime.test.ts)、[continuity-soak](../../packages/server/src/store/continuity-soak.test.ts)、[recovery-rehearsal](../../packages/server/src/executor/recovery-rehearsal.test.ts) |
| T17 · R08 | 记录可见性 | 离线通过 | 已知 ID、检索、历史、删除、父单、转发、旧工具及状态流仍受会话范围约束。 | [managed-isolation](../../packages/testkit/test/managed-isolation.test.ts)、[order-window](../../packages/server/src/console/order-window.test.ts)、[list-validation](../../packages/server/src/store/list-validation.test.ts)、[chief-tools](../../packages/server/src/managed-context/chief-tools.test.ts) |
| T18 · R08 | 共享、撤销和清除 | 离线通过 | 共享需确认，撤权后失效。紧急清除覆盖摘要、索引、依据及受控 Git 对象。 | [managed-isolation](../../packages/testkit/test/managed-isolation.test.ts)、[delivery-summary](../../packages/core/test/delivery-summary.test.ts) |
| T19 · R10 | 升级与退回 | 离线通过 | 旧库重建、缺损备份拒绝与回退。另用旧程序产生 018 合成库，升至 032 后重建两次，从升级前副本恢复。 | [migration-020-021](../../packages/server/src/db/migration-020-021.test.ts)、[migration-026](../../packages/server/src/db/migration-026.test.ts)、[s104-legacy-events-codex](../../packages/testkit/test/s104-legacy-events-codex.test.ts)、[s87-migration-006](../../packages/testkit/test/s87-migration-006.test.ts)、[goal-resume](../../packages/testkit/test/goal-resume.test.ts)、[c40-app-load](../../packages/server/src/store/c40-app-load.test.ts)、[continuity-soak](../../packages/server/src/store/continuity-soak.test.ts)、[recovery-rehearsal](../../packages/server/src/executor/recovery-rehearsal.test.ts)、upgrade |
| T20 · R09 | 旧窗口安全暂停 | 离线通过 | 双窗口并发只接受一次修订，主控旧窗口仍能安全暂停。另验生产页面输入法、窄屏与断线。 | [owner-stop](../../packages/testkit/test/owner-stop.test.ts)、[goal-parity](../../packages/server/src/bus/goal-parity.test.ts)、[goalIntake](../../packages/web/src/pages/dots/goalIntake.test.ts)、[test / goals](../../packages/core/test/goals.test.ts)、[goalStop](../../packages/web/src/pages/dots/goalStop.test.ts)、[goal-resume](../../packages/testkit/test/goal-resume.test.ts)、[CoordinationDraft](../../packages/web/src/pages/dots/CoordinationDraft.test.ts)、retry、单项暂停浏览器、T20 浏览器、草稿恢复前端回放 |
| T21 · R02、R03、R08 | 机器人意图隔离 | 离线通过 | 私聊进度查询、群聊拒绝、开发 QQ 机器人分别回放。开发单没有私聊发言权。 | [qq-development](../../packages/server/src/messaging/qq-development.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts)、qq |
| T22 · R04、R08 | 上游变更 | 离线通过 | 上游版本、共享许可或工作区提交变化使下游失效，重新交接前不能沿用。 | [test / goals](../../packages/core/test/goals.test.ts)、[delivery-summary](../../packages/core/test/delivery-summary.test.ts) |
| T23 · R06、R10 | 旧工作交接 | 离线通过 | 旧单拒绝后留下交接关系，未送达材料不随改派转移，归档后旧批准失效。 | [order-boundaries](../../packages/core/test/order-boundaries.test.ts)、[order-info-requests](../../packages/core/test/order-info-requests.test.ts)、[test / goals](../../packages/core/test/goals.test.ts) |
| T24 · R03、R05 | 低风险自动分派 | 关闭 | 唯一合格候选只预演。另测固定样本、次序变化和资格过滤。没有真实盲评，免确认分派未启用。 本轮 27 个开发集选人判断点单独评分。 | [goal-routing](../../packages/core/test/goal-routing.test.ts)、[goalComparison](../../packages/web/src/pages/work-orders/goalComparison.test.ts)、[rules](../../scripts/evaluation/rules.test.ts)、[c39-journeys](../../scripts/evaluation/c39-journeys.test.ts)、开发集规则对照，自动分派保持关闭 |
| T25 · R09 | 筛选与去重 | 离线通过 | 按目标与负责人筛选，重连和事件重放不重复累计、通知或显示有效按钮。 另验主控分页计数、跨页更新和缓存隔离。 另核对巡检与停止交错。 | [notifier](../../packages/web/src/lib/notifier.test.ts)、[scopeDraft](../../packages/web/src/pages/work-orders/scopeDraft.test.ts)、[work-order-board](../../packages/server/src/store/work-order-board.test.ts)、[work-order-board](../../packages/web/src/api/work-order-board.test.ts)、[work-order-summary](../../packages/server/src/store/work-order-summary.test.ts)、[work-order-summary](../../packages/web/src/api/work-order-summary.test.ts)、[task-duties](../../packages/core/test/task-duties.test.ts)、[c40-app-load](../../packages/server/src/store/c40-app-load.test.ts)、[c40-app-load](../../packages/web/src/api/c40-app-load.test.ts)、[watchdog-load](../../packages/server/src/store/watchdog-load.test.ts)、[numbering-churn](../../packages/server/src/store/numbering-churn.test.ts)、[list-summary](../../packages/server/src/console/list-summary.test.ts)、[watchdog-due-load](../../packages/server/src/store/watchdog-due-load.test.ts)、[load-control.c66-c67](../../packages/server/src/watchdog/load-control.c66-c67.test.ts)、[targeted-orders](../../packages/server/src/messaging/targeted-orders.test.ts)、[command-bus](../../packages/server/src/bus/command-bus.test.ts)、[watchdog](../../packages/server/src/watchdog/watchdog.test.ts)、[watchdog-control.c66-c67](../../packages/server/src/store/watchdog-control.c66-c67.test.ts) |
| T26 · R01、R02、R04 | 跨职责追加 | 离线通过 | 同意跨职责追加后保留原单、版本和预算，拒绝或撤权不追加。 另验原会话加密草稿与并行追加。 | [goal-coordination](../../packages/core/test/goal-coordination.test.ts)、[goal-extend](../../packages/server/src/bus/goal-extend.test.ts)、[goal-resume](../../packages/testkit/test/goal-resume.test.ts)、[remote-continuation](../../packages/server/src/managed-context/remote-continuation.test.ts)、[goal-drafts.c75](../../packages/server/src/http/goal-drafts.c75.test.ts)、[CoordinationWorkspace.c75](../../packages/web/src/pages/dots/CoordinationWorkspace.c75.test.tsx)、草稿恢复前端回放 |
| T27 · R05、R07 | 双模型工作流 | 离线通过 | 双模型工作流保留专用审核，账户变化与新轮次重新核对批准。 | [workflow](../../packages/core/test/workflow.test.ts)、[managed-steps](../../packages/core/test/managed-steps.test.ts) |
| T28 · R06、R07、R08 | 清除证据 | 离线通过 | 清除依据后仍可见历史结论和清除时间，不能作为当前可复核交付。 清除当前依据后，原提醒转未读，中断恢复与重复清除不产生重复通知。 | [goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[purge-evidence](../../packages/server/src/secrets/purge-evidence.test.ts)、[task-coordination](../../packages/contracts/test/task-coordination.test.ts)、[chief-tools](../../packages/server/src/managed-context/chief-tools.test.ts)、[continuity-runtime](../../packages/server/src/managed-context/continuity-runtime.test.ts) |
| T29 · R11、R13 | 邀请与权限 | 离线通过 | 配对邀请过期、复用、只读越权或跨站操作均拒绝。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[order-window](../../packages/server/src/console/order-window.test.ts) |
| T30 · R11、R12 | 指定执行目标 | 离线通过 | 同名项目只在指定模拟远端产生执行记录，另一设备可核对目标与版本。 | [gateway](../../packages/server/src/console/gateway.test.ts) |
| T31 · R11、R13 | 回执丢失与接续 | 离线通过 | 丢失响应后按原编号核对。获准设备能接续查询，不能取走另一端的专属回执。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[remote-continuation](../../packages/server/src/managed-context/remote-continuation.test.ts)、[private-dialogue.c60](../../packages/server/src/managed-context/private-dialogue.c60.test.ts)、[page-dialogue.c77](../../packages/server/src/console/page-dialogue.c77.test.ts)、[private-dialogue.c77](../../packages/server/src/console/private-dialogue.c77.test.ts)、[private-dialogue.c77](../../packages/server/src/managed-context/private-dialogue.c77.test.ts) |
| T32 · R12、R13 | SSH 失联 | 离线通过 | 回环 SSH 和模拟失联分别核对。进程退出未确认时保留保护，身份变化废止旧授权。 | [m7-k4-link](../../packages/core/test/m7-k4-link.test.ts)、[proc-service](../../packages/remote-helper/test/proc-service.test.ts) |
| T33 · R11、R13 | 同时操作 | 离线通过 | 多端版本冲突只提交一次。旧决定和旧修订不能覆盖新状态。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[remote-revision](../../packages/server/src/managed-context/remote-revision.test.ts)、[goal-resume](../../packages/testkit/test/goal-resume.test.ts)、[remote-continuation](../../packages/server/src/managed-context/remote-continuation.test.ts)、[remote-approval.integration](../../packages/server/src/console/remote-approval.integration.test.ts) |
| T34 · R11、R12、R13 | 撤销设备 | 离线通过 | 撤销设备后，未消费许可、旧回执及排队动作一并受限，其他设备授权独立。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[remote-continuation](../../packages/server/src/managed-context/remote-continuation.test.ts)、[private-dialogue.c60](../../packages/server/src/console/private-dialogue.c60.test.ts)、[page-dialogue.c77](../../packages/server/src/console/page-dialogue.c77.test.ts)、[private-dialogue.c77](../../packages/server/src/console/private-dialogue.c77.test.ts)、[private-dialogue.c77](../../packages/server/src/managed-context/private-dialogue.c77.test.ts)、[remote-approval.integration](../../packages/server/src/console/remote-approval.integration.test.ts) |
| T35 · R12、R13 | 主控不可达 | 离线通过 | 主控或执行端失联时保留未知状态。恢复后查原编号，避免虚报已停止。 | [gateway](../../packages/server/src/console/gateway.test.ts) |
| T36 · R11、R13 | 关闭远程入口 | 离线通过 | 回环 HTTPS 隔离管理路由。关闭入口或撤销许可后旧会话失效。 | [gateway](../../packages/server/src/console/gateway.test.ts) |
| T37 · R14 | 本人私聊 | 离线通过 | 两个模拟官方通道只响应已绑定本人的获准私聊。群、频道及转发均拒绝。 | [transport](../../packages/server/src/messaging/transport.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts) |
| T38 · R14 | 切换 Dot | 离线通过 | 话题选择和默认负责人分离。旧卡不能跟随切换，重新绑定不恢复旧权限。 | [messaging / service](../../packages/server/src/messaging/service.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts) |
| T39 · R14、R16 | 三端操作一致性 | 离线通过 | 三端分别回放建单、暂停、修订、恢复、查证据和取消。补查只改要求且保留检查规则及步骤。 两种私聊各与浏览器回放结构修订冲突。 局部澄清与暂缓独立分支已接入。设置仅限受管范围。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[remote-revision](../../packages/server/src/managed-context/remote-revision.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts)、[task-window](../../packages/server/src/messaging/task-window.test.ts)、[goal-coordination](../../packages/core/test/goal-coordination.test.ts)、[remote-plan](../../packages/server/src/managed-context/remote-plan.test.ts)、[remote-continuation](../../packages/server/src/managed-context/remote-continuation.test.ts)、[list-summary](../../packages/server/src/console/list-summary.test.ts)、[goalNaturalOperation](../../packages/web/src/pages/dots/goalNaturalOperation.test.ts)、[natural-operation](../../packages/contracts/test/natural-operation.test.ts)、[page-natural.c69](../../packages/server/src/console/page-natural.c69.test.ts)、[page-commands.s16](../../packages/server/src/console/page-commands.s16.test.ts) |
| T43 · R14、R17 | 高风险再验证 | 离线通过 | 普通决定可在本人私聊办理。高风险动作逐次独立核验，过期或报告变化需重验。 补查固定 SSH 项目和已共享摘要，均需独立验证。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[remote-continuation](../../packages/server/src/managed-context/remote-continuation.test.ts)、[remote-approval.integration](../../packages/server/src/console/remote-approval.integration.test.ts) |
| T44 · R17 | 旧卡与重放 | 离线通过 | 两端同时提交仅一次生效。换身份、转发、旧回调与解绑重放无效。授权代次改变后旧暂停选择卡不可用。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts)、[list-reads](../../packages/server/src/store/list-reads.test.ts)、[remote-approval.integration](../../packages/server/src/console/remote-approval.integration.test.ts) |
| T45 · R16 | 格式与长内容 | 离线通过 | 中文、代码、分片敏感文本及格式拒绝回退均保留必要操作，先脱敏再分页。 | [transport](../../packages/server/src/messaging/transport.test.ts) |
| T46 · R16 | 草稿与流结束 | 离线通过 | 模拟 Telegram 草稿和 QQ 累计更新。终态收尾，超窗、撤权和未知结果停止继续发。 | [transport](../../packages/server/src/messaging/transport.test.ts) |
| T47 · R16、R17 | 命令与按钮 | 离线通过 | 菜单、参数和回调按当前资格检查，纯文本路径不能绕过验证。补查短号碰撞。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[transport](../../packages/server/src/messaging/transport.test.ts)、[order-window](../../packages/server/src/console/order-window.test.ts)、[task-window](../../packages/server/src/messaging/task-window.test.ts)、[targeted-orders](../../packages/server/src/messaging/targeted-orders.test.ts)、[page-commands.s16](../../packages/server/src/console/page-commands.s16.test.ts) |
| T48 · R16 | 限流与送达 | 离线通过 | 重复入站不重复建单，限流和终态竞态不重复外发。恢复未发送的状态引用和已确认送达的观察，不恢复旧问题、按钮或未知送达。QQ 以新消息索引查询原任务。 补查临时问答双向链接和撤销。 | [transport](../../packages/server/src/messaging/transport.test.ts)、[outbox](../../packages/server/src/messaging/outbox.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts)、[private-dialogue.c60](../../packages/server/src/console/private-dialogue.c60.test.ts)、[page-dialogue.c77](../../packages/server/src/console/page-dialogue.c77.test.ts)、[private-dialogue.c77](../../packages/server/src/console/private-dialogue.c77.test.ts)、[private-dialogue.c77](../../packages/server/src/managed-context/private-dialogue.c77.test.ts) |
| T49 · R16 | 纯文本扩展 | 离线通过 | 纯文本模拟端可展示授权进度和单项查询，不接受自授信任、审批或控制。 | [transport](../../packages/server/src/messaging/transport.test.ts)、statuscopy |
| T50 · R18 | 内嵌手册 | 离线通过 | 离线手册校验章节、字段及错误示例，同版本契约漂移可查。另核对内嵌手册与提交号。 | [guide](../../packages/server/src/agent-guide/guide.test.ts)、embedded |
| T51 · R18 | 只读诊断 | 离线通过 | 同名要求先澄清，诊断和否定问句不生成修改，敏感标记不进入授权范围外的记录。 | [goalIntent](../../packages/web/src/pages/dots/goalIntent.test.ts)、[config-changes](../../packages/contracts/test/config-changes.test.ts)、[config-changes / service](../../packages/server/src/config-changes/service.test.ts)、[guide](../../packages/server/src/agent-guide/guide.test.ts)、[goalNaturalIntent](../../packages/web/src/pages/dots/goalNaturalIntent.test.ts)、[c78-journeys](../../scripts/evaluation/c78-journeys.test.ts)、[goalNaturalOperation](../../packages/web/src/pages/dots/goalNaturalOperation.test.ts)、配置浏览器、配置联动 |
| T52 · R18 | 专业 Dot 巡检 | 离线通过 | 限定任务和字段授权，确认后才覆盖该 Dot 的巡检值，模拟时钟核查实际调度。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、[config-changes](../../packages/contracts/test/config-changes.test.ts)、配置浏览器、配置联动 |
| T53 · R18 | 全局并发 | 离线通过 | 全局并发另验本人，篡改、过期和重放失败，现有执行保留。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、[config-changes](../../packages/contracts/test/config-changes.test.ts)、配置联动 |
| T54 · R18 | 修改冲突与对账 | 离线通过 | 版本、字段或授权代次变化须重新预览。事务中断不留半次修改，重启后可查原操作。 最近操作按本次授权隔离，重新授权不沿用。 符合条件的未决分项可生成新预览，批准不继承。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、[config-changes](../../packages/contracts/test/config-changes.test.ts)、[ConfigChanges](../../packages/web/src/pages/settings/ConfigChanges.test.tsx)、配置浏览器、配置联动 |
| T55 · R18 | 权限边界 | 离线通过 | 额外字段、跨会话、远程来源及执行型 Agent 不能获得配置写权限。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、[config-changes](../../packages/contracts/test/config-changes.test.ts)、[ConfigChanges](../../packages/web/src/pages/settings/ConfigChanges.test.tsx)、配置浏览器、配置联动 |
| T56 · R18 | 生效和恢复 | 离线通过 | 分别检查保存与生效。恢复继承再次审批，写后不一致时保护后续修改。 命令默认超时等到新提议实际采用后才报告。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、[config-changes](../../packages/contracts/test/config-changes.test.ts)、配置浏览器、配置联动 |

## 组合场景

| 编号 | 主题 | 核对结果 | 证据 |
| --- | --- | --- | --- |
| C01 | 总 Dot 分项澄清 | 未选清的交付项和依赖它的后续项保持待办，其他分支可先登记。一次建齐也可确认由总 Dot 协调。 | [goalClarification](../../packages/web/src/pages/work-orders/goalClarification.test.ts)、[goal-preview](../../packages/server/src/http/goal-preview.test.ts)、[goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、主控建单请求回放 |
| C02 | 改口与原要求 | 变更范围、验收或依赖后须再确认，老格式问题继续全局阻塞，禁止事项不丢。 | [goalClarification](../../packages/web/src/pages/work-orders/goalClarification.test.ts) |
| C03 | 同一目标分批接续 | 追加时映射原依赖并重验版本向量，不能重复追加。暂停、缺成员和前置失败时停下。 | [goalClarification](../../packages/web/src/pages/work-orders/goalClarification.test.ts) |
| C04 | 总 Dot 失败分析 | 当前失败优先于历史通过，说明对下游的影响。原始命令、报告和检查文本不外发。 | [chief-tools](../../packages/server/src/managed-context/chief-tools.test.ts)、[task-coordination](../../packages/contracts/test/task-coordination.test.ts) |
| C05 | 可办理的任务提示 | 从平台事实生成失败或暂停待办，入口保留原审批，跨单诊断参数无效。 | [StepSuggestion](../../packages/web/src/pages/work-orders/StepSuggestion.test.tsx)、[goal-tools](../../packages/server/src/managed-context/goal-tools.test.ts) |
| C06 | 专业会话连续追问 | 执行自报和平台检查冲突时回显本版证据，下一轮历史不夹带上次工具回显。 | [continuity-runtime](../../packages/server/src/managed-context/continuity-runtime.test.ts) |
| C07 | 重验与修订 | 活跃任务在新轮次失败且旧验收已通过时，重验草案仍覆盖原验收项。普通文本不能伪造可采用的草案，改版后原建议失效。 | [task-coordination](../../packages/contracts/test/task-coordination.test.ts)、[continuity-runtime](../../packages/server/src/managed-context/continuity-runtime.test.ts) |
| C08 | 重验中途撤权 | 撤权中止请求，重新授权不恢复迟到结果，不增加一次模型调用。 | [continuity-runtime](../../packages/server/src/managed-context/continuity-runtime.test.ts) |
| C09 | 无引用私人查询 | Telegram 和 QQ 分别识别问进度与改要求，多候选时不新建或选最近单。 | [gateway](../../packages/server/src/console/gateway.test.ts) |
| C10 | 私聊修订与浏览器竞争 | 两种机器人分别完成结构修订，旧页面冲突，规则、依赖和专用工作流约束保留。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[remote-revision](../../packages/server/src/managed-context/remote-revision.test.ts) |
| C11 | 跨单影响预览 | 无步骤权限不能改步骤，目标目录不完整时不能预览整个目标。 | [gateway](../../packages/server/src/console/gateway.test.ts) |
| C12 | 配置代改与恢复 | 核对手册、查阅、生成提议、逐次本人批准、观察巡检及另批恢复，工具结果不回送。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、Web 配置联动 |
| C13 | 授权歧义与回执 | 只接受本人当条消息的唯一操作编号。多字段、另一浏览器或重新授权均不隐式选中旧操作。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、[config-changes](../../packages/contracts/test/config-changes.test.ts)、Web 配置联动 |
| C14 | 机器人连续翻页 | 同时间戳保持顺序，页外变更、共享证据撤销、授权变化和旧卡回调重新核对。 | [task-window](../../packages/server/src/messaging/task-window.test.ts)、仅轮次或检查记录变化的回放 |
| C15 | 自然语言查单与改口 | 短号、进度、验收证据和改口复用授权内筛选，歧义保留选择，不提前修改。 | [task-window](../../packages/server/src/messaging/task-window.test.ts) |
| C16 | 主控分页和原接口 | 主控只取标量，保留原接口，核对 Unicode 大小写搜索、全局编号、栏目计数、截止日顺序和分页不重不漏。 | [work-order-board](../../packages/server/src/store/work-order-board.test.ts) |
| C17 | 看板与机器人并用 | 无关写入不阻断第二页，相关变化使旧页失效，打开看板不破坏机器人守卫。 | [work-order-board](../../packages/server/src/store/work-order-board.test.ts) |
| C18 | 实时更新与浏览器翻页 | 不同查询缓存隔离，事件不注入正文。生产页面回放首屏 40 项、下一页、上一页与打开详情。 | [work-order-board](../../packages/web/src/api/work-order-board.test.ts)、生产页面 |
| C19 | 总 Dot 持续协调 | 跟踪上游交付、失败和清除，独立分支继续可办。重复事件和重载不增加提醒，交付完成后收起。 | [task-duties](../../packages/contracts/test/task-duties.test.ts)、[task-duties](../../packages/core/test/task-duties.test.ts)、[purge-evidence](../../packages/server/src/secrets/purge-evidence.test.ts) |
| C20 | 专业 Dot 接续 | 失败追问和重验建议使用当前依据。任务状态变化要重新判断，不自动触发模型或执行器。 | [continuity-runtime](../../packages/server/src/managed-context/continuity-runtime.test.ts)、[task-duties](../../packages/contracts/test/task-duties.test.ts) |
| C21 | 加密草稿与并行追加 | 原会话崩溃恢复，旧写入、旧删除和跨会话读取失败。另一窗口已追加后只能核对旧稿，原确认不会带入新操作。 | [goal-resume](../../packages/testkit/test/goal-resume.test.ts)、[goalClarification](../../packages/web/src/pages/work-orders/goalClarification.test.ts)、加密草稿生产前端模拟回放 |
| C22 | 原目标结束后继续 | 核对全组结束和版本，另建目标只引用来源，不沿用原单材料、接单和执行许可。 | [goal-resume](../../packages/testkit/test/goal-resume.test.ts) |
| C23 | 私网分项登记与总 Dot | 仅明确选中的独立分支可先办。暂缓项保留原序号、疑问和前置。旧代次或错来源不能登记。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[goal-coordination](../../packages/core/test/goal-coordination.test.ts)、[page](../../packages/server/src/console/page.test.ts) |
| C24 | Telegram 与 QQ 私聊接续 | 两平台补答案、保留未办项、重新校验原始来源。全局问题仍阻断，回执不能重复消费。 | [messaging / service](../../packages/server/src/messaging/service.test.ts)、[remote-plan](../../packages/server/src/managed-context/remote-plan.test.ts) |
| C25 | 连续写入时翻页 | 两页之间更新一百次、删除锚点并插入记录。同时间、空时间与筛选变化分别核验。 | [work-order-summary](../../packages/server/src/store/work-order-summary.test.ts)、万单摘要读写 |
| C26 | 全应用列表与详情 | 受管范围、摘要检索、收件箱分组、配置候选和目标详情分别复核。事件失效不得把正文混入页面。 | [work-order-summary](../../packages/server/src/store/work-order-summary.test.ts)、[work-order-summary](../../packages/web/src/api/work-order-summary.test.ts)、万单摘要读写 |
| C27 | 默认超时与配置恢复 | 授权、本人复验、另批恢复。未指定超时的新提议才报告采用，旧值不可恢复或超出范围时拒绝。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts) |
| C28 | 智能协调离线评分 | 42 道开发题显式记录覆盖范围，路由预测和标签分离。候选顺序变化、标签缺失和输入漂移均有断言。 | [rules](../../scripts/evaluation/rules.test.ts)、三方案评分 |
| C29 | 摘要表升级、重放与回退 | 旧记录回填，不纳入已改派原单。更新和回滚与原任务一致，历史事件重建和旧库副本恢复另验。 | [migration-026](../../packages/server/src/db/migration-026.test.ts)、[s104-legacy-events-codex](../../packages/testkit/test/s104-legacy-events-codex.test.ts)、[s87-migration-006](../../packages/testkit/test/s87-migration-006.test.ts)、018 → 032 → 副本恢复 018 |
| C30 | 总 Dot 获准汇总交付 | 同状态不同成果给出不同的获准摘要。原始证据和无权项不进入模型输入。 | [chief-tools](../../packages/server/src/managed-context/chief-tools.test.ts)、[DeliverySummary](../../packages/web/src/pages/work-orders/DeliverySummary.test.ts) |
| C31 | 撤销、撤权、清除与迟到回复 | 复核证据指纹和会话，提交时再查，撤回后不把旧模型回复带进下一轮。 | [delivery-summary](../../packages/core/test/delivery-summary.test.ts)、[continuity-runtime](../../packages/server/src/managed-context/continuity-runtime.test.ts)、[task-coordination](../../packages/contracts/test/task-coordination.test.ts)、[StepSuggestion](../../packages/web/src/pages/work-orders/StepSuggestion.test.tsx) |
| C32 | 专业 Dot 按原因接续 | 区分检查、环境、执行、依据变化和未知，旧重验建议不能覆盖新依据。 | [task-coordination](../../packages/contracts/test/task-coordination.test.ts)、[delivery-summary](../../packages/core/test/delivery-summary.test.ts)、[StepSuggestion](../../packages/web/src/pages/work-orders/StepSuggestion.test.tsx) |
| C33 | 反复失败与中途变化 | 验证连续失败不再出重验草案，撤回时不自动重试，同版新结果使旧草案失效。 | [continuity-runtime](../../packages/server/src/managed-context/continuity-runtime.test.ts) |
| C34 | 跨端本人授权交付 | QQ 建单、Telegram 接续、浏览器逐项验收并复核批准，原目标与依赖保持一致，清除后不能从原回执复活正文。 | [remote-continuation](../../packages/server/src/managed-context/remote-continuation.test.ts) |
| C35 | 分批登记、冲突及拒绝 | 核对每个原序号和前置映射。重复追加不多建，守卫拒绝后释放预留，撤权时旧卡失效。 | [remote-continuation](../../packages/server/src/managed-context/remote-continuation.test.ts) |
| C36 | 重启接续与短期观察 | 同绑定重建只认原话题。只恢复已确认送达且仍有效的观察，原问题、回调与不明送达不恢复。 | [remote-continuation](../../packages/server/src/managed-context/remote-continuation.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts) |
| C37 | 目标级通知与不明送达 | 末项改变更新全组状态，不能带出正文。模拟回执丢失、限流、拒绝和进程中断，不能重复投递或执行。 | [messaging / service](../../packages/server/src/messaging/service.test.ts)、[remote-continuation](../../packages/server/src/managed-context/remote-continuation.test.ts) |
| C38 | 跨端独立问答和偏好 | 单次确认、入口授权、调用记账、切换偏好和重复回执。原任务提问继续使用独立权限。页面为慢问答保留响应时间。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts) |
| C39 | 协调过程离线评测 | 分离预测与评分，以独立标签核对三分支合成链，故意错例验证评分器能发现漏判。 | [c39-journeys](../../scripts/evaluation/c39-journeys.test.ts)、合成链独立评分与八类错例 |
| C40 | 万单全应用读写 | 主控、侧栏和关联引用有界，编号遇增删或回滚后正确，巡检每轮复用，同步写盘后重开核验。 | [c40-app-load](../../packages/server/src/store/c40-app-load.test.ts)、[c40-app-load](../../packages/web/src/api/c40-app-load.test.ts)、万单读写和重开 |
| C41 | 手册契约及配置恢复 | 核对权限、入口和字段语法，多项授权须指明字段，恢复仍需独立批准。 | [guide](../../packages/server/src/agent-guide/guide.test.ts)、[config-changes / service](../../packages/server/src/config-changes/service.test.ts) |
| C42 | QQ 整目标操作与私网页 | QQ 确认暂停后逐成员核对在途状态，保留终态。只读、旧版本和重复确认不能误操作。 | [gateway](../../packages/server/src/console/gateway.test.ts)、窄屏私网页离线回放 |
| C43 | Telegram 恢复遇到撤权 | 部分授权撤销后，确认和出队都重查整组范围，不能恢复其中一部分。 | [gateway](../../packages/server/src/console/gateway.test.ts) |
| C44 | 三端审批与独立核验 | 浏览器、QQ、Telegram 竞争同一原派发。高低风险各测一次，写入须有额外权限。改参、缺权或重放不能另启执行器。 | [gateway](../../packages/server/src/console/gateway.test.ts) |
| C45 | 同一产物上的冲突 | 两份完成报告不能盖过同一产物的独立审查失败。合法连续写入不误报。迟到回复再次核对依据。 | [task-coordination](../../packages/contracts/test/task-coordination.test.ts)、[delivery-summary](../../packages/core/test/delivery-summary.test.ts)、[chief-tools](../../packages/server/src/managed-context/chief-tools.test.ts) |
| C46 | 连续三次改口 | 按当前版本重新计算接续，旧内容和原授权不复用。四条合成链按独立标签计分。 | [task-coordination](../../packages/contracts/test/task-coordination.test.ts)、[c39-journeys](../../scripts/evaluation/c39-journeys.test.ts) |
| C47 | 专业 Dot 反复失败 | 连续失败仅更新一条提醒。普通步骤建议也需先核对当前事实，不能重新触发付费尝试。 | [continuity-runtime](../../packages/server/src/managed-context/continuity-runtime.test.ts)、[task-coordination](../../packages/contracts/test/task-coordination.test.ts)、[task-duties](../../packages/core/test/task-duties.test.ts) |
| C48 | 跨日重启与部分撤权 | 跨日重建后只响应新请求，不丢失未核对状态。部分撤权拒绝原范围，重新授权不能复用旧回复。 | [continuity-runtime](../../packages/server/src/managed-context/continuity-runtime.test.ts)、[task-coordination](../../packages/contracts/test/task-coordination.test.ts) |
| C49 | 跨端问答断线重查 | 两种本人私聊均可接收一次临时副本。重查不重复调用模型，原端删除后不能继续读取。 | [gateway](../../packages/server/src/console/gateway.test.ts)、窄屏私网页离线回放 |
| C50 | 万单活跃预算与暂停 | 每页 128 单，巡检中途允许暂停先提交。核实暂停回执与落盘状态，不涵盖真实进程终止。 | [watchdog-load](../../packages/server/src/store/watchdog-load.test.ts)、同版万单压力回执 |
| C51 | 历史费用与密集依赖 | 逐单原算法与分批聚合比对，未知费用、未启动审批与临界值分开验证。另测大量未到期审批。 | [watchdog-load](../../packages/server/src/store/watchdog-load.test.ts)、同版万单压力回执 |
| C52 | 持续建单与多端查询 | 持续新增和进度写入后，主控编号、私网第一页和私聊任务卡都能找到新单。另验删除、重排、回滚及重开。 | [numbering-churn](../../packages/server/src/store/numbering-churn.test.ts)、同版万单压力回执 |
| C53 | 升级中断与副本对账 | 031 登记前中断时 030 原表和回执保留，重试后重建。旧程序从升级前副本恢复，待执行动作的状态和尝试次数保持不变。 | [migration-020-021](../../packages/server/src/db/migration-020-021.test.ts)、018 升级与旧程序恢复 |
| C54 | 单项卡原因追问 | 回复任务卡询问原因只进入提问确认。明确停写、修改另走各自动作。 | [goalNaturalIntent](../../packages/web/src/pages/dots/goalNaturalIntent.test.ts)、[natural-intent](../../packages/contracts/test/natural-intent.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts)、40 条中文开发输入及 10 个评分反例、窄屏隔离追问和只查本地进度 |
| C55 | 直接交代多项 | 先选择总 Dot，保留禁止事项，生成提案前核对费用，不自动登记。 | [natural-intent](../../packages/contracts/test/natural-intent.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts)、40 条中文开发输入及 10 个评分反例 |
| C56 | 浏览器和私聊文字分流 | 普通报告与询问不写入，清晰交办先预览。私网浏览器填入草稿，紧急停写指向任务控制，混合高风险要求先澄清。 | [list-summary](../../packages/server/src/console/list-summary.test.ts)、[goalNaturalIntent](../../packages/web/src/pages/dots/goalNaturalIntent.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts)、40 条中文开发输入及 10 个评分反例、窄屏文字分流 |
| C57 | 建议可编辑可采用 | 修订保留原规则与禁止事项，可核对差异和下游影响。由用户选择追加范围和负责人，一次确认仅登记一项，保留其余草稿的已编辑文本。 | [CoordinationDraft](../../packages/web/src/pages/dots/CoordinationDraft.test.ts)、[goal-coordination-adoption](../../packages/testkit/test/goal-coordination-adoption.test.ts)、模拟采用、编辑并保存，重开恢复、刷新成员与清除剩余建议 |
| C58 | 旧协调回执作废 | 版本、依据、关联成员和登录会话变化均阻止采用；入队后继续核对，不能更换请求编号重放。 | [goal-coordination-adoption](../../packages/testkit/test/goal-coordination-adoption.test.ts) |
| C59 | 连续失败后调查 | 答复、费用或环境未明时保留阻塞，允许生成只读调查材料。依据改变后不能复制旧稿，无自动返工。 | [goal-investigation.c59](../../packages/server/src/managed-context/goal-investigation.c59.test.ts)、[InvestigationWorksheet.c59](../../packages/web/src/pages/work-orders/InvestigationWorksheet.c59.test.tsx) |
| C60 | 跨日与临时接续 | 长期任务跨日核账。问答可回看、延长或交接；预览不泄露正文，授权撤销、来源变化和过期都拒绝旧票据。 | [continuity-runtime](../../packages/server/src/managed-context/continuity-runtime.test.ts)、[page-dialogue.c60](../../packages/server/src/console/page-dialogue.c60.test.ts)、[private-dialogue.c60](../../packages/server/src/console/private-dialogue.c60.test.ts)、[private-dialogue.c60](../../packages/server/src/managed-context/private-dialogue.c60.test.ts) |
| C61 | 原步骤并发审批 | 原执行及独立审查均核对固定工作区、断网、预算、前置依据与独立验证。三端并发只批准原步骤一次。两种私聊都能核对纯数字短号，含敏感字段的模拟标题仍阻止批准。 | [remote-approval.integration](../../packages/server/src/console/remote-approval.integration.test.ts) |
| C62 | 到期问题和审批 | 先后顺序与参考结果一致。单页至多 128 条，提交逐条等待，出错保留前缀，下一轮补未读部分。 | [watchdog-due-load](../../packages/server/src/store/watchdog-due-load.test.ts)、20,000 个到期请求对照 |
| C63 | 活跃任务与多端同读 | 交错写入、汇报、提醒和多端读。百 Dot 巡检只遍历一次 Agent 页。按范围分批统计费用与进程；核对旧待送、同命令新增与停止。 | [watchdog-due-load](../../packages/server/src/store/watchdog-due-load.test.ts)、[list-summary](../../packages/server/src/console/list-summary.test.ts)、10,000 个活跃 Agent 混合负载、逐单费用及 10,000 条模拟进程归属 |
| C64 | 长任务重建与费用 | 模拟 30 天，重开三次并重建两次，逐单核对费用，保留最新进度与未决效果。032 中断后无半建索引。 | [continuity-soak](../../packages/server/src/store/continuity-soak.test.ts)、万单跨日库与 032 中断恢复 |
| C65 | 多字段部分采用 | 逐项授权、批准和拒绝，过期版本不可重放，恢复重新批准。末项非法或未授权时整批不预览。 | [config-changes](../../packages/contracts/test/config-changes.test.ts)、[config-changes / service](../../packages/server/src/config-changes/service.test.ts)、[goalNaturalIntent](../../packages/web/src/pages/dots/goalNaturalIntent.test.ts) |
| C66 | 提醒与停止交错 | 持续提醒时主动让出执行时间。停机截断未提交部分，等在途命令完成后再关闭存储。 | [load-control.c66-c67](../../packages/server/src/watchdog/load-control.c66-c67.test.ts)、[watchdog-control.c66-c67](../../packages/server/src/store/watchdog-control.c66-c67.test.ts)、三档负载与 140 次暂停请求 |
| C67 | 故障与巡检写入 | 处理中断后保持已确认前缀，重新检查未完成命令。巡检标记写入、回滚和索引变化均保持一致。 | [load-control.c66-c67](../../packages/server/src/watchdog/load-control.c66-c67.test.ts)、[watchdog-due-load](../../packages/server/src/store/watchdog-due-load.test.ts)、三档负载与 140 次暂停请求 |
| C68 | 万单短号 | 进度改变后仍核对权限和最新版本。换绑、碰撞、外部写入、回滚和触发器缺失均不得沿用失效的匹配。 | [targeted-orders](../../packages/server/src/messaging/targeted-orders.test.ts)、同机新旧版本万单短号查询 |
| C69 | 三端定位 | 按完整标题、编号或短号在授权范围内定位，页外任务可找回，歧义时本人选择，未选不执行。 | [natural-operation](../../packages/contracts/test/natural-operation.test.ts)、[work-order-summary](../../packages/server/src/store/work-order-summary.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts)、[goalNaturalOperation](../../packages/web/src/pages/dots/goalNaturalOperation.test.ts)、窄屏私网主动选单回放 |
| C70 | 原任务改口 | 暂停、恢复、取消和修改要求沿用原任务及确认流程，修订后保留验收规则和步骤。 | [natural-operation](../../packages/contracts/test/natural-operation.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts)、[goalNaturalOperation](../../packages/web/src/pages/dots/goalNaturalOperation.test.ts)、窄屏私网主动选单回放 |
| C71 | 误操作保护 | 拒绝把引文、假设、否定、模糊对象和陈旧引用当成执行指令，保留明确紧急停写。 | [natural-operation](../../packages/contracts/test/natural-operation.test.ts)、[goalNaturalOperation](../../packages/web/src/pages/dots/goalNaturalOperation.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts)、[page-natural.c69](../../packages/server/src/console/page-natural.c69.test.ts)、窄屏私网主动选单回放 |
| C72 | 固定 SSH 项目 | 三端复核已固定的模拟远端项目和原派发，独立验证后仅放行原请求。机器或执行条件变化时拒绝。 | [remote-approval.integration](../../packages/server/src/console/remote-approval.integration.test.ts) |
| C73 | 共享摘要审批 | 逐层核对来源可见性。仅显示已明确共享的直接摘要，缺少上游权限或材料不完整时拒绝。 | [remote-approval.integration](../../packages/server/src/console/remote-approval.integration.test.ts) |
| C74 | 并发审批与撤权 | 三端竞争与撤权交错时原动作最多生效一次，不能用旧卡改参数或补发。 | [remote-approval.integration](../../packages/server/src/console/remote-approval.integration.test.ts) |
| C75 | 总 Dot 协调接续 | 仅保留未采用文字。原会话可加密保存、恢复或删除，单独生成下一轮请求，旧批准不可沿用。 | [goal-drafts.c75](../../packages/server/src/http/goal-drafts.c75.test.ts)、[CoordinationWorkspace.c75](../../packages/web/src/pages/dots/CoordinationWorkspace.c75.test.tsx)、编辑后保存、关闭重开、恢复与成员刷新 |
| C76 | 专业 Dot 核实事实 | 本人确认调查事实后预览最小修订，再核对依据版本并保存。保留原始要求、步骤和验收，不自动派发。 | [investigation-continuation.c76](../../packages/contracts/test/investigation-continuation.c76.test.ts)、[investigation-continuation.c76](../../packages/core/test/investigation-continuation.c76.test.ts)、[InvestigationContinuation.c76](../../packages/web/src/pages/work-orders/InvestigationContinuation.c76.test.tsx) |
| C77 | 双向临时问答 | 本人两端显式确认后共享最近三轮。并发只放行一轮，撤权、删除、到期或版本变化阻止旧操作。 | [page-dialogue.c77](../../packages/server/src/console/page-dialogue.c77.test.ts)、[private-dialogue.c77](../../packages/server/src/console/private-dialogue.c77.test.ts)、[private-dialogue.c77](../../packages/server/src/managed-context/private-dialogue.c77.test.ts) |
| C78 | 多轮中文评测 | 冻结生产规则的开发样本预测，独立核对路由、对象、澄清、确认、证据和提交，注入错误检验评分器。 | [goalNaturalOperation](../../packages/web/src/pages/dots/goalNaturalOperation.test.ts)、[c78-journeys](../../scripts/evaluation/c78-journeys.test.ts)、24 轮、四入口、9 项评分反例，主控否定配置在历史口径有一处差异，另附修订口径 |
| C79 | 冲突分项重做 | 只为仍获原授权的未决冲突项生成新预览。旧卡失效，不沿用批准，换授权或过期时拒绝。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、[ConfigChanges](../../packages/web/src/pages/settings/ConfigChanges.test.tsx) |
| C80 | 升级与回退再启动 | 在升级与恢复的合成库中各启动离线队列两次。已完成和未决进程动作不重发，安全唤醒只执行一次。 | [recovery-rehearsal](../../packages/server/src/executor/recovery-rehearsal.test.ts)、两版各两次重启与费用核对 |
| C81 | 提交与发布 | 同批先读到前项投影，落盘后才发布。重复编号去重，重入排在既有用户操作之后。 | [command-bus](../../packages/server/src/bus/command-bus.test.ts) |
| C82 | 中段写入失败 | 模拟中间一项出错，整批回滚，无虚假发布。隔离重试首条，重送时逐项去重。 | [command-bus](../../packages/server/src/bus/command-bus.test.ts) |
| C83 | 批次边界 | 混入用户、停止超时或其他来源时拒绝合批。超量拒绝，达到时间片只提交前缀。 | [command-bus](../../packages/server/src/bus/command-bus.test.ts) |
| C84 | 扫描中停止 | 停机保留已确认前缀，再次扫描补齐尚未提交的提醒，不重复发送。 | [watchdog](../../packages/server/src/watchdog/watchdog.test.ts) |
| C85 | 时长草稿与授权 | 口语时长换算为分钟，未经确认的原文不能直接生成单项或批量提议。浏览器替换后另行发送才生成差异。 | [config-changes](../../packages/contracts/test/config-changes.test.ts)、真实本地配置链配合模拟模型 |
| C86 | 配置对象消歧 | 指定助手且排除其他助手时只在当前同名负责人会话提供草稿，异名、全局、条件句及否定句均不替换。 | [config-changes](../../packages/contracts/test/config-changes.test.ts) |
| C87 | 先实现再审查 | 原轮次或必需检查缺失、尚未结束时，旧通过记录不能计作交付。相关下游等待，独立成果保留。 | [task-coordination.s16](../../packages/contracts/test/task-coordination.s16.test.ts) |
| C88 | 重读后结果变化 | 离线重建并重复读取，正确检查到达后解除等待，迟到的检查失败重新阻塞，核对来源指纹。 | [task-coordination.s16](../../packages/contracts/test/task-coordination.s16.test.ts) |
| C89 | 错归属与在途 | 别的工作区不能替代原始检查，运行中的工作等原结果，无需检查的合法成果仍可交付。 | [task-coordination.s16](../../packages/contracts/test/task-coordination.s16.test.ts) |
| C90 | 共享来源复查 | 16 单 120 条边复用同一来源证明的核对结果。更换输入版本、会话、验收或证明后必须重新拒绝不匹配的边。 | [list-dense.s16](../../packages/server/src/store/list-dense.s16.test.ts) |
| C91 | 跨快照失效 | 后续读取重新检查轮次、工作区、检查及清除状态。已核对的 16 项前缀不能使第 17 项越界通过。 | [list-dense.s16](../../packages/server/src/store/list-dense.s16.test.ts) |
| C92 | 大批巡检摘要 | 逐字对照完整、简版和截断摘要，每名 Agent 保留原有标记事件。 | [model-patrol-load](../../packages/server/src/store/model-patrol-load.test.ts) |
| C93 | 巡检归属与时间 | 跨批次核对合并时间、冻结条件和跨 Dot 归属。受管任务与工作流不混入普通运行及等待摘要。 | [model-patrol-load](../../packages/server/src/store/model-patrol-load.test.ts) |
| C94 | 巡检事务中断 | 模拟后续批次读取失败，前页停滞状态与巡检标记一同回滚。以原编号重试并复读回执。 | [model-patrol-load](../../packages/server/src/store/model-patrol-load.test.ts) |
| C95 | 私网补全与撤权 | 按授权和分页刷新候选，撤销权限或切页后旧候选不再出现，补全不触发操作。 | [page-commands.s16](../../packages/server/src/console/page-commands.s16.test.ts) |
| C96 | 私网键盘与窄屏 | 输入法、反向 Tab 和 Esc 不误触发。窄屏核对指令与参数填入，未知指令留在本页。 | [page-commands.s16](../../packages/server/src/console/page-commands.s16.test.ts)、窄屏离线浏览器 |
| C97 | 目标与默认值 | 目标前缀碰撞时延长辨识，切换或保存仍走原确认流程，取消后保留原选择。 | [page-commands.s16](../../packages/server/src/console/page-commands.s16.test.ts) |
| C98 | 跨端待办定位 | 两种私聊提示回主控并按准确编号定位。主控拒绝后查到已处理，不代表派发成功。 | [remote-approval.integration](../../packages/server/src/console/remote-approval.integration.test.ts)、[requests](../../packages/web/src/lib/requests.test.ts) |
| C99 | 结束状态与撤权 | 两种私聊核对已处理、已过期及已取消请求。不可恢复、撤权或不在范围时不回显正文和原生参数。 | [remote-approval.integration](../../packages/server/src/console/remote-approval.integration.test.ts) |
| C100 | 否定配置与评分 | 冻结同一组跨端预测，保留旧标签的差异，另以拒绝修改应本地澄清的口径复核。错误地进入配置发送路径时应检出。 | [c78-journeys](../../scripts/evaluation/c78-journeys.test.ts)、原口径与澄清口径 |
