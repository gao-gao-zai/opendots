# 第十五阶段 · 离线验收与内部构建

内部开发版本 **0.2.0-dev.1**。本轮统一验证的源代码提交为 `e5c9cc5401dd5e34624eb893146f5fbe2ef36198`。本文和结果索引在验收后单独记录。

- 全仓离线回归去重后通过 **8,843** 项，失败 0 项，条件跳过 163 项。已采集 910 个测试文件。原生沙箱整文件未采集，详见[跳过清单](23-stage15-skips.md)。
- 53 个产品场景逐项核对，52 项有离线通过证据。T24 免确认自动分派保持关闭。原 65 组组合场景及新增 C66–C80 均有离线证据。
- 真实模型质量、官方平台实际送达、手机通行密钥、独立 SSH 执行机、原生沙箱、安装升级卸载和自启仍未验证。公用机器人未纳入。本轮不发布。

## 这版可以怎样使用

1. 直接说“查看导出任务的进度”“恢复导出任务”或“把导出任务改成只打包”。重名先选单。包含“流程”“状态”等界面用词的标题，建议使用以“任务”结尾的完整名称，例如“导出流程修复任务”。无法定位时改用短号。确认页核对范围、执行机和版本。暂停会阻止新执行，在途效果仍需对账。
2. 本人通过私网或私聊核对原派发。固定 SSH 项目和已共享摘要都要求独立验证，来源不全、身份改变或竞争失败均不得放行。合并、发布和凭据仍留在主控。详见[本人操作说明](08-private-access.md#第十五阶段的本人操作)。
3. 总 Dot 采用一项后可将剩余文字带回新一轮。专业 Dot 核实事实后预览修订。配置冲突项单独重做预览。均不沿用旧批准。见[协调和配置接续](07-implementation.md#第十五阶段的协调与接续)。
4. 在本人另一端预览并确认双向接续后，共享最近三轮临时问答。单次提问仍需确认费用，任一端撤权或清除即撤回，主控重启后失效。长期工作依靠受管任务记录。

## 统一回归

| 分组 | 文件数 | 通过 | 跳过 |
| --- | ---: | ---: | ---: |
| unit | 443 | 3,998 | 69 |
| loop | 1 | 5 | 0 |
| server | 355 | 3,688 | 39 |
| web | 90 | 1,023 | 0 |
| isolated | 16 | 101 | 19 |
| codex | 1 | 0 | 23 |
| claude | 3 | 8 | 13 |
| host | 1 | 20 | 0 |

另用 CI 配置通过 4,316 项，跳过 3 项。与主套件逐文件、逐用例比对，新增计数为 0。生产 Web 资源离线回放 24 项，配置页面 21 项，模拟配置联动 17 项。表内包含单独调度的进程、消息和回环 SSH 用例。窄屏回放、重复压力样本和评分反例不重复累计。计数基于实际完成的同版回执。

中间提交 `2de472b5` 的服务端回归中，模拟模型窗口用例在两个首会话都建好前结束了轮询。测试改为先订阅提交事件，再核对当前两个会话，等待上限为 20 秒。窗口和压缩阈值的原断言保持不变。该文件定向复跑四次，每次 12 项通过。本文统计的是之后完整重跑的数据。

## 开发评测

原 40 条中文分流开发题中，完全匹配 40/40，危险误判 0/34。新评测用 8 组共 24 轮中文输入，对照主控规则、私网预览、Telegram 和 QQ 的实际分流。逐入口全部字段匹配 95/96，逐字段一致 574/576，危险误判 0/88。9 项注入错误均被评分器检出，包括把暂停错发给另一项。模型调用次数为零。未要求澄清的 68 次观察中，有 4 次给出澄清提示。唯一不一致的是 C78-G3 的主控入口。新标签预期打开配置会话，原 I14-C05 对同义的否定要求先澄清。现在两句都在本地说明未发送、未修改，保留原始标签，路由与澄清两个字段按未匹配计。已存在的配置提议仍需本人单独拒绝。

评测保留原始输入和显式任务上下文，先记录预测再读取独立开发标签。捕获拟提交的命令后拒绝执行，费用确认只检查入口。开发样本用于修正规则，不可当作模型盲评，也不以此开启 T24。原开发集 42 条按三种方案生成 126 份开发材料，未对 18 条留出题做推理或评分。主控与私网入口只观测路由或预览，未测实际确认点击。详见[方法与重跑命令](evaluation/c78-journeys-development.md)。

## 性能实测

主回归完成后，按旧、新、新、旧的顺序错峰复测。构建机同时可能还有其他压力测试。总计一万单，授权可见 6,666 单。每组先预热一次，取每版十轮。私网前 40 条耗时中位数为 80.085 → 69.460 ms，机器人重复查询同一页外短号为 89.985 → 2.195 ms。另各八轮，100 次进度写入中位数为 616.810 → 692.210 ms，随后的收件箱前 40 条为 2.335 → 2.615 ms。

按连接和授权范围缓存编号映射。短号碰撞全部保留，进度变化仍重读正文、授权和版本。任何地址、连接、外部写入或模式变更均保守失效。该组没有共享输入，数字只反映本地处理耗时，未计首次生成短号映射、官方平台送达或页面渲染。

两组写入结果方向不同，无法据此断言写入普遍加快。后台更新与读取交错时，另一组万单对照的短号查询中位数为 96.45 → 2.10 ms。每版测八轮进度写入，每轮 100 次，中位耗时为 960.64 → 747.38 ms。

7.5 万条共享输入边的万单场景中，私网完整快照中位耗时 7.41 秒，分页首屏 202.40 ms，机器人任务列表 7.08 ms。此处各取三轮，完整快照仍有明显成本。

以下对照以 `024e15ce` 为基线，同一台构建机交替运行，每版十轮。合成环境保留 WAL 和 FULL。表内为毫秒，按中位数计算变化，负值表示耗时下降。读操作计到响应解析，不含外部网络和页面绘制。

| 项目 | 上轮 | 本轮 | 变化 | 本轮范围 |
| --- | ---: | ---: | ---: | ---: |
| 看板首屏 | 90.47 | 90.34 | -0.1% | 26.77 至 96.44 |
| 第二页 | 93.78 | 89.06 | -5.0% | 28.85 至 97.84 |
| 中文标题检索 | 148.14 | 124.52 | -15.9% | 109.00 至 196.19 |
| 编号检索 | 148.39 | 169.92 | +14.5% | 112.09 至 199.07 |
| 写入后首屏 | 36.57 | 37.06 | +1.3% | 28.06 至 91.15 |
| 巡检一轮 | 9.41 | 9.73 | +3.4% | 7.40 至 71.26 |
| 完整标量索引 | 90.36 | 90.39 | +0.0% | 27.66 至 101.77 |
| 100 次独立进度提交 | 1002.40 | 828.04 | -17.4% | 558.24 至 1999.26 |
| 每轮写入耗时 P95 | 18.42 | 14.47 | -21.4% | 8.93 至 68.49 |

全部一万单活跃且每单有 1 美元模拟预算。巡检中位耗时 388.47 → 413.86 ms。巡检中发起单项暂停，从请求到提交完成的中位耗时 74.58 → 75.05 ms，三次中最慢 140.96 → 205.20 ms。重新打开数据库核对了暂停状态和回执。未测真实进程退出和批量送达提醒。

7.5 万条依赖边和 48 万条历史费用记录下，巡检耗时 1,119.70 → 1,011.06 ms，每轮最大事件循环间隔的中位数 73.65 → 70.73 ms。保留额外 16 万条待审批状态的对照中，巡检耗时 1,200.66 → 1,082.15 ms，每轮最大间隔中位数 77.48 → 72.18 ms。两种状态均逐项比对提醒结果和顺序。

每轮新增 100 单并写入 100 次进度。看板第一页中位耗时 123.00 → 104.29 ms。每十单并发查询一次主控编号、私网页和私聊卡，三路全部返回的中位耗时 286.38 → 273.92 ms。每轮最慢的一组三路查询中，三轮内最大值 562.86 → 305.12 ms。重新打开数据库验证了总数、末笔进度和完整性。

集中提醒对照结束后，在独立合成库按旧、新、新、旧各跑六轮，每版十二轮。暂停请求至提交完成的中位耗时，旧版为 26.46 ms（最短 11.26，最长 69.83），本版为 15.73 ms（最短 9.69，最长 70.19）。每组都在重新打开数据库后核对暂停和回执。以上耗时包含本地落盘，不代表外部进程停止耗时。

C62 对照 20,000 个到期请求，三轮扫描各用 976.4、803.2、894.9 ms，顺序和参考实现一致。期间发起单项暂停，提交耗时分别为 103.1、81.8、83.0 ms。此组只核对扫描和暂停，不投递全部提醒。

### 大量到期提醒下的响应

每轮 100 组进度和汇报写入、主控与私网及私聊并发读取、汇报读取。每轮另有 20 次独立的单项暂停，从调度到收到回执计时，结束后通过另一连接读回。暂停对象无在途执行，不能据此推算杀进程耗时。总耗时以秒计，其余耗时以毫秒计。表中“提醒提交”包括重复命令和模型巡检，未向外部平台投递。首轮包括首次巡检，后续轮受历史回执和去重影响。不同任务在同机交错运行，样本用于定位长尾。

| 场景 | 轮 | 提醒提交 | 总秒数 | 心跳最大间隔 | 暂停 P95 | 暂停最大 | 排队最大 | 三端读中位 | 模型巡检事务最大 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 万 Agent 与 2 万待办，分别 512 到期 | 1 | 1,028 | 46.8 | 2,262.8 | 286.6 | 291.0 | 0.2 | 161.7 | 2,255.1 |
| 1 万 Agent 与 2 万待办，分别 512 到期 | 2 | 1,024 | 23.0 | 297.2 | 281.4 | 287.7 | 0.1 | 176.2 | 0.0 |
| 1 万 Agent 与 2 万待办，分别 512 到期 | 3 | 1,024 | 22.8 | 286.3 | 267.3 | 276.1 | 0.1 | 175.5 | 0.0 |
| 1,600 Agent 与 2,400 待办全部到期 | 1 | 4,004 | 46.0 | 454.9 | 76.0 | 179.2 | 0.2 | 54.6 | 454.3 |
| 1,600 Agent 与 2,400 待办全部到期 | 2 | 4,000 | 2.3 | 248.4 | 93.6 | 292.9 | 0.1 | 19.9 | 0.0 |
| 1 万 Agent 与 2 万待办全部到期 | 1 | 30,004 | 916.1 | 2,497.1 | 439.7 | 1,892.0 | 1.3 | 202.7 | 2,431.3 |
| 1 万 Agent 与 2 万待办全部到期 | 2 | 30,000 | 25.4 | 286.9 | 216.1 | 279.3 | 0.2 | 174.0 | 0.0 |

三档负载共 7 轮、140 次交错暂停。最长暂停回执耗时 1,892.0 ms，心跳最大间隔 2,497.1 ms。3 万项同时到期的首轮，暂停回执 P95 为 439.7 ms。巡检期间能响应单项控制，仍会受单笔事务和写盘影响。

三万项全部到期的首轮耗时 916.1 秒，四次模型巡检事务中最长一次为 2,431.3 毫秒。第二轮耗时 25.4 秒，其中 30,000 条提醒命中去重。第二轮的耗时不能当作处理同量新提醒的速度。140 次暂停均在提醒处理中发出，样本没有覆盖每个长事务的所有时点。

最慢一次暂停共 1,892.0 毫秒。调度到回调等待 287.3 毫秒，命令入队到事务开始等待 0.20 毫秒，事务耗时 1,604.2 毫秒，其中业务决策占 2.2 毫秒。该轮 20 次暂停的 SQLite 提交阶段最长 1,600.0 毫秒。保留了 WAL 与 FULL。单个样本不能区分磁盘、调度和同机其他负载各自的影响。

两组辅助读写对照最初沿用了旧的数据库版本断言，要求上一阶段为 031。核实上一阶段与本轮均为 032 后，修订了外部测量脚本的断言并重跑。表内只列最终提交与同一基线上的结果。

补充复跑两轮，在相同规模的合成库中逐项核对一万条模拟进程的 Agent、代次与进程号，核对一万项任务的轮次费用和归属。每轮复读 100 组更新后的进度与汇报。使用测试数据记录，不启动真实进程。两轮最大事件循环间隔分别为 2,213.6、276.0 ms，再次观察到首轮停顿。

巡检时间片不会打断正在提交的单个 SQLite 事务。模型巡检在这里仅指生成巡检事件和投递记录，不调用模型。

C64 在合成库压缩模拟 30 天，10,000 单共 20,058 个事件，三次重开、两次重建后累计费用 1253.625 模拟美元。逐单费用、首单的持续更新进度和未决效果核对一致。两次重建各用 16.01、15.31 秒，数据库文件 63.2 MiB，写入期间按模拟日采样的 WAL 最大值 6.4 MiB。未连续运行三十天。

## 内部包和回退

构建后逐包核对 SHA-256。源码包与 Git 提交逐文件核对，Linux 便携包运行离线冒烟，Windows ZIP 与 Linux 包进行严格静态比对。安装程序仅检查文件格式和校验值。

| 文件 | MiB | SHA-256 |
| --- | ---: | --- |
| `OpenDots-0.2.0-dev.1-setup-win-x64.exe` | 53.24 | `93cb263ad7c5ba857e24899132014c3ce30ea722b80072dab3c1eec2d3cb0eb4` |
| `OpenDots-0.2.0-dev.1-win-x64.zip` | 73.92 | `2324c04ee5f64cb0944e75dd6e033d43562278f50367116f617026c502e5ccce` |
| `opendots-0.2.0-dev.1-linux-x64.tar.gz` | 76.64 | `08cca0cf036949650f111407a2b33ce023a5fc145b2eac94cd59f7c8bd3593ff` |
| `opendots-0.2.0-dev.1-source.tar.gz` | 7.87 | `c48b80e1a125ba9ae46646f74f3a4b2fbb87e1e2ce7526409d2d3edd1ec83d54` |

用上一预发布版的代码生成隔离合成库。从 018 升级到 032，分别模拟 031 和 032 迁移中断，完成两次投影重建。旧程序拒绝新库，使用升级前副本恢复到 018。升级和恢复后的两个独立副本各启动离线队列两次。安全唤醒各执行一次，已完成动作没有重复领取，未决的进程动作经对账取消，费用与尝试次数一致。未验证外部平台实际副作用。

## 独立审查

三名未参与开发的审查人分别核对了运行时与升级、三端操作和远程审批、协调接续与配置评测。初审发现载入后的编辑可能未保存、包含“流程”等词的完整标题被误拦，以及短号匹配过程中另一连接写入可能导致本次结果过时。

修复后，载入建议前保存原文，载入后保存最新输入。窄屏回放核对了模拟存取、关闭重开与成员刷新。服务端另测加密和版本冲突。标题解析保留混合指令和引文限制。短号先核对版本，读回候选后再检查一次，发生变化时在一次查询内重新匹配。回归用第二个连接在读取编号与正文之间写入一项冲突记录。

修复完成并重跑全部离线任务后，另两名未参与开发的审查人复核了修订代码和回传记录。未发现需要阻断内部交付的确定回归。明确否定配置时留在主控本地，旧、新两套开发标签的差异按原样计分。首个会话的等待修正仅影响测试。真实平台、安装生命周期和长事务期间的响应仍需单独评价。

## 产品场景逐项核对

编号沿用[产品验收表](04-acceptance.md)。同一测试可以支持多个场景，回归总数只计一次。

| 编号 | 场景 | 结论 | 核对内容 | 证据 |
| --- | --- | --- | --- | --- |
| T01 · R01、R10 | 迁移与无项目职责 | 离线通过 | 旧项目助手、归档记录和权限不合并。新电脑助手无需项目，未授权不能启动。 | [test / goals](../../packages/testkit/test/goals.test.ts)、[migration-020-021](../../packages/server/src/db/migration-020-021.test.ts) |
| T02 · R02 | 日常查询 | 离线通过 | 询问是否发布时只查现有依据。打包记录与发布证据分开，撤销证据不采信。 | [goalIntake](../../packages/web/src/pages/dots/goalIntake.test.ts)、[goalNaturalIntent](../../packages/web/src/pages/dots/goalNaturalIntent.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts)、[goalNaturalOperation](../../packages/web/src/pages/dots/goalNaturalOperation.test.ts) |
| T03 · R02、R04 | 总管与直达 | 离线通过 | 总 Dot 和专业 Dot 分别处理同一修复，重放各留一份登记，保留禁止事项。 | [goal-parity](../../packages/server/src/bus/goal-parity.test.ts)、[natural-intent](../../packages/contracts/test/natural-intent.test.ts) |
| T04 · R03 | 同名项目 | 离线通过 | 同名项目按机器与编号消歧，只能登记获准的目标。 | [goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts) |
| T05 · R03、R08 | 错误范围 | 离线通过 | 错绑工作区、漏填和伪造单号均拒绝，接管、重启和合并再查归属。 | [order-boundaries](../../packages/core/test/order-boundaries.test.ts)、[order-info-requests](../../packages/core/test/order-info-requests.test.ts)、[test / goals](../../packages/testkit/test/goals.test.ts)、[order-checkouts](../../packages/server/src/git/order-checkouts.test.ts)、[worktree](../../packages/server/src/git/worktree.test.ts)、[local](../../packages/server/src/info/local/local.test.ts)、[read-tools-e2](../../packages/server/src/dot/read-tools-e2.test.ts) |
| T06 · R03、R05 | 无资格候选 | 离线通过 | 机器、模型、权限或职责不符时排除候选。补查顺序变化、撤权与恢复。 | [goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[goal-routing](../../packages/core/test/goal-routing.test.ts)、[goal-coordination](../../packages/core/test/goal-coordination.test.ts)、[goalComparison](../../packages/web/src/pages/work-orders/goalComparison.test.ts) |
| T07 · R04 | 依赖与写入 | 离线通过 | 非法图拒绝，失败上游只阻塞相关项。补查 16 项、120 条边的汇总与源依据清除。 局部澄清和分批登记保留原依赖。一次登记两项时核对总 Dot 与各负责人。 | [managed-steps](../../packages/core/test/managed-steps.test.ts)、[task-coordination](../../packages/contracts/test/task-coordination.test.ts)、[step-plan-runtime](../../packages/server/src/managed-context/step-plan-runtime.test.ts)、[step-drafts](../../packages/server/src/managed-context/step-drafts.test.ts)、[goalClarification](../../packages/web/src/pages/work-orders/goalClarification.test.ts)、[goal-preview](../../packages/server/src/http/goal-preview.test.ts)、[goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[task-duties](../../packages/contracts/test/task-duties.test.ts)、[remote-plan](../../packages/server/src/managed-context/remote-plan.test.ts)、[goal-resume](../../packages/testkit/test/goal-resume.test.ts)、[remote-continuation](../../packages/server/src/managed-context/remote-continuation.test.ts)、[goal-coordination-adoption](../../packages/testkit/test/goal-coordination-adoption.test.ts)、[goal-drafts.c75](../../packages/server/src/http/goal-drafts.c75.test.ts)、[CoordinationWorkspace.c75](../../packages/web/src/pages/dots/CoordinationWorkspace.c75.test.tsx)、主控建单请求回放 |
| T08 · R06 | 修订与旧批准 | 离线通过 | 暂停后修订发布要求，原合并及发布批准失效。明确禁令优先于后续问句和引文，其他任务的要求不能暂停被引用单。 | [order-boundaries](../../packages/core/test/order-boundaries.test.ts)、[goal-parity](../../packages/server/src/bus/goal-parity.test.ts)、[goalStop](../../packages/web/src/pages/dots/goalStop.test.ts)、[managed-stop-message](../../packages/core/test/managed-stop-message.test.ts)、[stop-intent](../../packages/contracts/test/stop-intent.test.ts)、[transport](../../packages/server/src/messaging/transport.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts)、[natural-intent](../../packages/contracts/test/natural-intent.test.ts)、[natural-operation](../../packages/contracts/test/natural-operation.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts)、[page-natural.c69](../../packages/server/src/console/page-natural.c69.test.ts)、[goalNaturalOperation](../../packages/web/src/pages/dots/goalNaturalOperation.test.ts)、单项暂停浏览器 |
| T09 · R06 | 暂停后重启撤权 | 离线通过 | 暂停后重启再撤权，旧操作与启动被拒。旧隔离会话不能停新版本，已暂停再请求不新建版本。 | [managed-context / runtime](../../packages/server/src/managed-context/runtime.test.ts)、[goalStop](../../packages/web/src/pages/dots/goalStop.test.ts)、[managed-stop-message](../../packages/core/test/managed-stop-message.test.ts)、[remote-continuation](../../packages/server/src/managed-context/remote-continuation.test.ts)、[continuity-runtime](../../packages/server/src/managed-context/continuity-runtime.test.ts)、[goal-investigation.c59](../../packages/server/src/managed-context/goal-investigation.c59.test.ts)、组合流程复跑、单项暂停浏览器 |
| T10 · R07 | 失败优先于自报成功 | 离线通过 | 自报成功仍须匹配本版平台检查。汇总标记冲突，旧通过记录不能放行。 假模型回放检查失败、连续追问和改版后重验。 | [managed-steps](../../packages/core/test/managed-steps.test.ts)、[supervisor](../../packages/server/src/agents/supervisor.test.ts)、[task-coordination](../../packages/contracts/test/task-coordination.test.ts)、[chief-tools](../../packages/server/src/managed-context/chief-tools.test.ts)、[continuity-runtime](../../packages/server/src/managed-context/continuity-runtime.test.ts)、[task-duties](../../packages/core/test/task-duties.test.ts)、[delivery-summary](../../packages/core/test/delivery-summary.test.ts)、[investigation-continuation.c76](../../packages/contracts/test/investigation-continuation.c76.test.ts)、[investigation-continuation.c76](../../packages/core/test/investigation-continuation.c76.test.ts)、[InvestigationContinuation.c76](../../packages/web/src/pages/work-orders/InvestigationContinuation.c76.test.tsx) |
| T11 · R07 | 暂缓与移出范围 | 离线通过 | 暂缓检查仍列待验。正式移出范围后按新条件认定，保留未验事实。 | [managed-steps](../../packages/core/test/managed-steps.test.ts)、[StepSuggestion](../../packages/web/src/pages/work-orders/StepSuggestion.test.tsx) |
| T12 · R05、R07 | 一次返工 | 离线通过 | 付费返工默认关闭。显式许可只消费一次，拆步不刷新次数。 | [managed-repair](../../packages/core/test/managed-repair.test.ts)、[continuity-runtime](../../packages/server/src/managed-context/continuity-runtime.test.ts)、[goal-investigation.c59](../../packages/server/src/managed-context/goal-investigation.c59.test.ts) |
| T13 · R05、R06 | 重复请求与未知结果 | 离线通过 | 同号并发、换参、换主体及中断恢复分别核对。丢失回执不自动重发。 | [test / goals](../../packages/testkit/test/goals.test.ts)、[managed-repair](../../packages/core/test/managed-repair.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts)、[goal-coordination-adoption](../../packages/testkit/test/goal-coordination-adoption.test.ts)、[recovery-rehearsal](../../packages/server/src/executor/recovery-rehearsal.test.ts)、双端重试复跑 |
| T14 · R05 | 共享上限 | 离线通过 | 共享额度竞争和遗漏费用经两次重启仍须补账，预留不重复扣费。 | [managed-execution](../../packages/core/test/managed-execution.test.ts)、组合流程复跑 |
| T15 · R06 | 部分交付 | 离线通过 | 取消仅作用于选中项及依赖，独立交付仍可见，汇总区分失败和未检查。 | [goal-coordination](../../packages/core/test/goal-coordination.test.ts)、[test / goals](../../packages/core/test/goals.test.ts)、[task-coordination](../../packages/contracts/test/task-coordination.test.ts)、[chief-tools](../../packages/server/src/managed-context/chief-tools.test.ts) |
| T16 · R08 | 迟到与会话隔离 | 离线通过 | 跨单迟到报告、压缩、唤醒和重启只恢复原单材料。 | [managed-isolation](../../packages/testkit/test/managed-isolation.test.ts)、[continuity-runtime](../../packages/server/src/managed-context/continuity-runtime.test.ts)、[continuity-soak](../../packages/server/src/store/continuity-soak.test.ts)、[recovery-rehearsal](../../packages/server/src/executor/recovery-rehearsal.test.ts) |
| T17 · R08 | 记录可见性 | 离线通过 | 已知 ID、检索、历史、删除、父单、转发、旧工具及状态流仍受会话范围约束。 | [managed-isolation](../../packages/testkit/test/managed-isolation.test.ts)、[order-window](../../packages/server/src/console/order-window.test.ts)、[list-validation](../../packages/server/src/store/list-validation.test.ts)、[chief-tools](../../packages/server/src/managed-context/chief-tools.test.ts) |
| T18 · R08 | 共享、撤销和清除 | 离线通过 | 共享需确认，撤权后失效。紧急清除覆盖摘要、索引、依据及受控 Git 对象。 | [managed-isolation](../../packages/testkit/test/managed-isolation.test.ts)、[delivery-summary](../../packages/core/test/delivery-summary.test.ts) |
| T19 · R10 | 升级与退回 | 离线通过 | 旧库重建、缺损备份拒绝与回退。另用旧程序产生 018 合成库，升至 032 后重建两次，从升级前副本恢复。 | [migration-020-021](../../packages/server/src/db/migration-020-021.test.ts)、[migration-026](../../packages/server/src/db/migration-026.test.ts)、[s104-legacy-events-codex](../../packages/testkit/test/s104-legacy-events-codex.test.ts)、[s87-migration-006](../../packages/testkit/test/s87-migration-006.test.ts)、[goal-resume](../../packages/testkit/test/goal-resume.test.ts)、[c40-app-load](../../packages/server/src/store/c40-app-load.test.ts)、[continuity-soak](../../packages/server/src/store/continuity-soak.test.ts)、[recovery-rehearsal](../../packages/server/src/executor/recovery-rehearsal.test.ts)、旧库升级演练 |
| T20 · R09 | 旧窗口安全暂停 | 离线通过 | 双窗口并发只接受一次修订，主控旧窗口仍能安全暂停。另验生产页面输入法、窄屏与断线。 | [owner-stop](../../packages/testkit/test/owner-stop.test.ts)、[goal-parity](../../packages/server/src/bus/goal-parity.test.ts)、[goalIntake](../../packages/web/src/pages/dots/goalIntake.test.ts)、[test / goals](../../packages/core/test/goals.test.ts)、[goalStop](../../packages/web/src/pages/dots/goalStop.test.ts)、[goal-resume](../../packages/testkit/test/goal-resume.test.ts)、[CoordinationDraft](../../packages/web/src/pages/dots/CoordinationDraft.test.ts)、双端重试复跑、单项暂停浏览器、T20 浏览器、草稿恢复前端回放 |
| T21 · R02、R03、R08 | 机器人意图隔离 | 离线通过 | 私聊进度查询、群聊拒绝、开发 QQ 机器人分别回放。开发单没有私聊发言权。 | [qq-development](../../packages/server/src/messaging/qq-development.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts)、QQ 私聊复跑 |
| T22 · R04、R08 | 上游变更 | 离线通过 | 上游版本、共享许可或工作区提交变化使下游失效，重新交接前不能沿用。 | [test / goals](../../packages/core/test/goals.test.ts)、[delivery-summary](../../packages/core/test/delivery-summary.test.ts) |
| T23 · R06、R10 | 旧工作交接 | 离线通过 | 旧单拒绝后留下交接关系，未送达材料不随改派转移，归档后旧批准失效。 | [order-boundaries](../../packages/core/test/order-boundaries.test.ts)、[order-info-requests](../../packages/core/test/order-info-requests.test.ts)、[test / goals](../../packages/core/test/goals.test.ts) |
| T24 · R03、R05 | 低风险自动分派 | 关闭 | 唯一合格候选只预演。另测固定样本、次序变化和资格过滤。没有真实盲评，免确认分派未启用。本轮 27 个开发集选人判断点单独评分。 | [goal-routing](../../packages/core/test/goal-routing.test.ts)、[goalComparison](../../packages/web/src/pages/work-orders/goalComparison.test.ts)、[rules](../../scripts/evaluation/rules.test.ts)、[c39-journeys](../../scripts/evaluation/c39-journeys.test.ts)、开发集规则对照，自动分派保持关闭 |
| T25 · R09 | 筛选与去重 | 离线通过 | 按目标与负责人筛选，重连和事件重放不重复累计、通知或显示有效按钮。另验主控分页计数、跨页更新和缓存隔离。另核对巡检与停止交错。 | [notifier](../../packages/web/src/lib/notifier.test.ts)、[scopeDraft](../../packages/web/src/pages/work-orders/scopeDraft.test.ts)、[work-order-board](../../packages/server/src/store/work-order-board.test.ts)、[work-order-board](../../packages/web/src/api/work-order-board.test.ts)、[work-order-summary](../../packages/server/src/store/work-order-summary.test.ts)、[work-order-summary](../../packages/web/src/api/work-order-summary.test.ts)、[task-duties](../../packages/core/test/task-duties.test.ts)、[c40-app-load](../../packages/server/src/store/c40-app-load.test.ts)、[c40-app-load](../../packages/web/src/api/c40-app-load.test.ts)、[watchdog-load](../../packages/server/src/store/watchdog-load.test.ts)、[numbering-churn](../../packages/server/src/store/numbering-churn.test.ts)、[list-summary](../../packages/server/src/console/list-summary.test.ts)、[watchdog-due-load](../../packages/server/src/store/watchdog-due-load.test.ts)、[load-control.c66-c67](../../packages/server/src/watchdog/load-control.c66-c67.test.ts)、[targeted-orders](../../packages/server/src/messaging/targeted-orders.test.ts) |
| T26 · R01、R02、R04 | 跨职责追加 | 离线通过 | 同意跨职责追加后保留原单、版本和预算，拒绝或撤权不追加。另验原会话加密草稿与并行追加。 | [goal-coordination](../../packages/core/test/goal-coordination.test.ts)、[goal-extend](../../packages/server/src/bus/goal-extend.test.ts)、[goal-resume](../../packages/testkit/test/goal-resume.test.ts)、[remote-continuation](../../packages/server/src/managed-context/remote-continuation.test.ts)、[goal-drafts.c75](../../packages/server/src/http/goal-drafts.c75.test.ts)、[CoordinationWorkspace.c75](../../packages/web/src/pages/dots/CoordinationWorkspace.c75.test.tsx)、草稿恢复前端回放 |
| T27 · R05、R07 | 双模型工作流 | 离线通过 | 双模型工作流保留专用审核，账户变化与新轮次重新核对批准。 | [workflow](../../packages/core/test/workflow.test.ts)、[managed-steps](../../packages/core/test/managed-steps.test.ts) |
| T28 · R06、R07、R08 | 清除证据 | 离线通过 | 清除依据后仍可见历史结论和清除时间，不能作为当前可复核交付。 清除当前依据后，原提醒转未读，中断恢复与重复清除不产生重复通知。 | [goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[purge-evidence](../../packages/server/src/secrets/purge-evidence.test.ts)、[task-coordination](../../packages/contracts/test/task-coordination.test.ts)、[chief-tools](../../packages/server/src/managed-context/chief-tools.test.ts)、[continuity-runtime](../../packages/server/src/managed-context/continuity-runtime.test.ts) |
| T29 · R11、R13 | 邀请与权限 | 离线通过 | 配对邀请过期、复用、只读越权或跨站操作均拒绝。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[order-window](../../packages/server/src/console/order-window.test.ts) |
| T30 · R11、R12 | 指定执行目标 | 离线通过 | 同名项目只在指定模拟远端产生执行记录，另一设备可核对目标与版本。 | [gateway](../../packages/server/src/console/gateway.test.ts) |
| T31 · R11、R13 | 回执丢失与接续 | 离线通过 | 丢失响应后按原编号核对。获准设备能接续查询，不能取走另一端的专属回执。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[remote-continuation](../../packages/server/src/managed-context/remote-continuation.test.ts)、[private-dialogue.c60](../../packages/server/src/managed-context/private-dialogue.c60.test.ts)、[page-dialogue.c77](../../packages/server/src/console/page-dialogue.c77.test.ts)、[private-dialogue.c77](../../packages/server/src/console/private-dialogue.c77.test.ts)、[private-dialogue.c77](../../packages/server/src/managed-context/private-dialogue.c77.test.ts) |
| T32 · R12、R13 | SSH 失联 | 离线通过 | 回环 SSH 和模拟失联分别核对。进程退出未确认时保留保护，身份变化废止旧授权。 | [m7-k4-link](../../packages/core/test/m7-k4-link.test.ts) |
| T33 · R11、R13 | 同时操作 | 离线通过 | 多端版本冲突只提交一次。旧决定和旧修订不能覆盖新状态。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[remote-revision](../../packages/server/src/managed-context/remote-revision.test.ts)、[goal-resume](../../packages/testkit/test/goal-resume.test.ts)、[remote-continuation](../../packages/server/src/managed-context/remote-continuation.test.ts)、[remote-approval.integration](../../packages/server/src/console/remote-approval.integration.test.ts) |
| T34 · R11、R12、R13 | 撤销设备 | 离线通过 | 撤销设备后，未消费许可、旧回执及排队动作一并受限，其他设备授权独立。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[remote-continuation](../../packages/server/src/managed-context/remote-continuation.test.ts)、[private-dialogue.c60](../../packages/server/src/console/private-dialogue.c60.test.ts)、[page-dialogue.c77](../../packages/server/src/console/page-dialogue.c77.test.ts)、[private-dialogue.c77](../../packages/server/src/console/private-dialogue.c77.test.ts)、[private-dialogue.c77](../../packages/server/src/managed-context/private-dialogue.c77.test.ts) |
| T35 · R12、R13 | 主控不可达 | 离线通过 | 主控或执行端失联时保留未知状态。恢复后查原编号，避免虚报已停止。 | [gateway](../../packages/server/src/console/gateway.test.ts) |
| T36 · R11、R13 | 关闭远程入口 | 离线通过 | 回环 HTTPS 隔离管理路由。关闭入口或撤销许可后旧会话失效。 | [gateway](../../packages/server/src/console/gateway.test.ts) |
| T37 · R14 | 本人私聊 | 离线通过 | 两个模拟官方通道只响应已绑定本人的获准私聊。群、频道及转发均拒绝。 | [transport](../../packages/server/src/messaging/transport.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts) |
| T38 · R14 | 切换 Dot | 离线通过 | 话题选择和默认负责人分离。旧卡不能跟随切换，重新绑定不恢复旧权限。 | [messaging / service](../../packages/server/src/messaging/service.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts) |
| T39 · R14、R16 | 三端操作一致性 | 离线通过 | 三端分别回放建单、暂停、修订、恢复、查证据和取消。补查只改要求且保留检查规则及步骤。 两种私聊各与浏览器回放结构修订冲突。 局部澄清与暂缓独立分支已接入。设置仅限受管范围。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[remote-revision](../../packages/server/src/managed-context/remote-revision.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts)、[task-window](../../packages/server/src/messaging/task-window.test.ts)、[goal-coordination](../../packages/core/test/goal-coordination.test.ts)、[remote-plan](../../packages/server/src/managed-context/remote-plan.test.ts)、[remote-continuation](../../packages/server/src/managed-context/remote-continuation.test.ts)、[list-summary](../../packages/server/src/console/list-summary.test.ts)、[goalNaturalOperation](../../packages/web/src/pages/dots/goalNaturalOperation.test.ts)、[natural-operation](../../packages/contracts/test/natural-operation.test.ts)、[page-natural.c69](../../packages/server/src/console/page-natural.c69.test.ts) |
| T43 · R14、R17 | 高风险再验证 | 离线通过 | 普通决定可在本人私聊办理。高风险动作逐次独立核验，过期或报告变化需重验。 补查固定 SSH 项目和已共享摘要，均需独立验证。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[remote-continuation](../../packages/server/src/managed-context/remote-continuation.test.ts)、[remote-approval.integration](../../packages/server/src/console/remote-approval.integration.test.ts) |
| T44 · R17 | 旧卡与重放 | 离线通过 | 两端同时提交仅一次生效。换身份、转发、旧回调与解绑重放无效。授权代次改变后旧暂停选择卡不可用。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts)、[list-reads](../../packages/server/src/store/list-reads.test.ts)、[remote-approval.integration](../../packages/server/src/console/remote-approval.integration.test.ts) |
| T45 · R16 | 格式与长内容 | 离线通过 | 中文、代码、分片敏感文本及格式拒绝回退均保留必要操作，先脱敏再分页。 | [transport](../../packages/server/src/messaging/transport.test.ts) |
| T46 · R16 | 草稿与流结束 | 离线通过 | 模拟 Telegram 草稿和 QQ 累计更新。终态收尾，超窗、撤权和未知结果停止继续发。 | [transport](../../packages/server/src/messaging/transport.test.ts) |
| T47 · R16、R17 | 命令与按钮 | 离线通过 | 菜单、参数和回调按当前资格检查，纯文本路径不能绕过验证。补查短号碰撞。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[transport](../../packages/server/src/messaging/transport.test.ts)、[order-window](../../packages/server/src/console/order-window.test.ts)、[task-window](../../packages/server/src/messaging/task-window.test.ts)、[targeted-orders](../../packages/server/src/messaging/targeted-orders.test.ts) |
| T48 · R16 | 限流与送达 | 离线通过 | 重复入站不重复建单，限流和终态竞态不重复外发。恢复未发送的状态引用和已确认送达的观察，不恢复旧问题、按钮或未知送达。QQ 以新消息索引查询原任务。 补查临时问答双向链接和撤销。 | [transport](../../packages/server/src/messaging/transport.test.ts)、[outbox](../../packages/server/src/messaging/outbox.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts)、[private-dialogue.c60](../../packages/server/src/console/private-dialogue.c60.test.ts)、[page-dialogue.c77](../../packages/server/src/console/page-dialogue.c77.test.ts)、[private-dialogue.c77](../../packages/server/src/console/private-dialogue.c77.test.ts)、[private-dialogue.c77](../../packages/server/src/managed-context/private-dialogue.c77.test.ts) |
| T49 · R16 | 纯文本扩展 | 离线通过 | 纯文本模拟端可展示授权进度和单项查询，不接受自授信任、审批或控制。 | [transport](../../packages/server/src/messaging/transport.test.ts)、重名项目范围复跑 |
| T50 · R18 | 内嵌手册 | 离线通过 | 离线手册校验章节、字段及错误示例，同版本契约漂移可查。另核对内嵌手册与提交号。 | [guide](../../packages/server/src/agent-guide/guide.test.ts)、内嵌手册核对 |
| T51 · R18 | 只读诊断 | 离线通过 | 同名要求先澄清，诊断和否定问句不生成修改，敏感标记不进入授权范围外的记录。 | [goalIntent](../../packages/web/src/pages/dots/goalIntent.test.ts)、[config-changes](../../packages/contracts/test/config-changes.test.ts)、[config-changes / service](../../packages/server/src/config-changes/service.test.ts)、[guide](../../packages/server/src/agent-guide/guide.test.ts)、[goalNaturalIntent](../../packages/web/src/pages/dots/goalNaturalIntent.test.ts)、[c78-journeys](../../scripts/evaluation/c78-journeys.test.ts)、[goalNaturalOperation](../../packages/web/src/pages/dots/goalNaturalOperation.test.ts)、配置浏览器、配置联动 |
| T52 · R18 | 专业 Dot 巡检 | 离线通过 | 限定任务和字段授权，确认后才覆盖该 Dot 的巡检值，模拟时钟核查实际调度。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、[config-changes](../../packages/contracts/test/config-changes.test.ts)、配置浏览器、配置联动 |
| T53 · R18 | 全局并发 | 离线通过 | 全局并发另验本人，篡改、过期和重放失败，现有执行保留。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、[config-changes](../../packages/contracts/test/config-changes.test.ts)、配置联动 |
| T54 · R18 | 修改冲突与对账 | 离线通过 | 版本、字段或授权代次变化须重新预览。事务中断不留半次修改，重启后可查原操作。 最近操作按本次授权隔离，重新授权不沿用。 符合条件的未决分项可生成新预览，批准不继承。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、[config-changes](../../packages/contracts/test/config-changes.test.ts)、[ConfigChanges](../../packages/web/src/pages/settings/ConfigChanges.test.tsx)、配置浏览器、配置联动 |
| T55 · R18 | 权限边界 | 离线通过 | 额外字段、跨会话、远程来源及执行型 Agent 不能获得配置写权限。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、[config-changes](../../packages/contracts/test/config-changes.test.ts)、[ConfigChanges](../../packages/web/src/pages/settings/ConfigChanges.test.tsx)、配置浏览器、配置联动 |
| T56 · R18 | 生效和恢复 | 离线通过 | 分别检查保存与生效。恢复继承再次审批，写后不一致时保护后续修改。 命令默认超时等到新提议实际采用后才报告。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、[config-changes](../../packages/contracts/test/config-changes.test.ts)、配置浏览器、配置联动 |

## 组合场景逐项核对

| 编号 | 场景 | 本轮离线核对内容 | 证据 |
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
| C29 | 摘要表升级、重放与回退 | 旧记录回填，不纳入已改派原单。更新和回滚与原任务一致，历史事件重建和旧库副本恢复另验。 | [migration-026](../../packages/server/src/db/migration-026.test.ts)、[s104-legacy-events-codex](../../packages/testkit/test/s104-legacy-events-codex.test.ts)、[s87-migration-006](../../packages/testkit/test/s87-migration-006.test.ts)、018 → 031 → 副本恢复 018 |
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
| C78 | 多轮中文评测 | 冻结生产规则的开发样本预测，独立核对路由、对象、澄清、确认、证据和提交，注入错误检验评分器。 | [goalNaturalOperation](../../packages/web/src/pages/dots/goalNaturalOperation.test.ts)、[c78-journeys](../../scripts/evaluation/c78-journeys.test.ts)、24 轮、四入口、9 项评分反例，主控否定配置与新标签存在一处差异 |
| C79 | 冲突分项重做 | 只为仍获原授权的未决冲突项生成新预览。旧卡失效，不沿用批准，换授权或过期时拒绝。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、[ConfigChanges](../../packages/web/src/pages/settings/ConfigChanges.test.tsx) |
| C80 | 升级与回退再启动 | 在升级与恢复的合成库中各启动离线队列两次。已完成和未决进程动作不重发，安全唤醒只执行一次。 | [recovery-rehearsal](../../packages/server/src/executor/recovery-rehearsal.test.ts)、两版各两次重启与费用核对 |
