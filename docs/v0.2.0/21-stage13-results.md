# 第十三阶段 · 整目标控制、审批与持续协调

本次离线验收对应内部开发版 `0.2.0-dev.1`，源码提交 `a9a20a4f5b01c22886249615c294c58675ea356f`。前一阶段基线为 `3d2f9af644c37b80fadbc0a6f9e4e6918700876a`。项目构建与测试均在隔离的 Linux 构建目录进行，使用合成数据和离线替身。无真实模型调用、真实机器人、外部机器验收或公开发布。

**结果**　全仓去重通过 8,636 项，失败 0 项，跳过 163 项。原始 53 个场景中 52 项在离线范围通过，T24 保持关闭。53 组组合场景都有本轮执行证据。实机验证和发布签收仍待安排。

- [逐项验收](#验收场景)
- [组合场景](#组合场景)
- [跳过及未采集清单](21-stage13-skips.md)
- [实际操作](07-implementation.md)与[远程入口](08-private-access.md)

## 开发范围与边界

- 远程整组操作须先展示全体成员、版本与在途影响，再按原范围确认。缺一项授权或出队前状态变化即拒绝。暂停后仍需核实进程是否已退出，已发生的写入和费用仍需核对。
- 待办批准涵盖固定工作区的本机断网单项派发。单项超过 1 美元或工作区写入须本人独立验证，私网写入还须另授权。旧按钮、重复提交和更换参数不能启动第二次执行。
- 同一产物的执行与审查记录共同进入交付判断。连续改口、反复失败、重启与撤权后重新计算下一步，不自动沿用旧批准。
- 默认单次问答。显式新建后主控内存最多保留三轮、最长十五分钟，跨端一次性交接需同一 Dot 权限，原端清除后副本失效。
- 巡检每页最多 128 单，按页汇总三类费用。编号按变更更新。看板按当前过滤条件合并计数和版本核对，仍需遍历匹配集合。
- 配置代改保持十四项逐字段授权。内部开发包沿用 0.2.0-dev.1，依据提交和校验值辨别，未打发行标签。

## 全仓统一离线回归

按同一提交的文件及用例记录去重，采集 881 / 882 个受跟踪测试文件。回环 SSH 单独采集。CI 与主套件重叠，其中 4,156 项通过、3 项跳过，额外用例 0 项。条件跳过另列，`s18-check-sandbox.test.ts` 整文件未采集。

| 组 | 文件数 | 通过 | 跳过 |
|---|---:|---:|---:|
| unit | 436 | 3,966 | 69 |
| loop | 1 | 5 | 0 |
| server | 339 | 3,536 | 39 |
| web | 84 | 1,000 | 0 |
| isolated | 16 | 101 | 19 |
| codex | 1 | 0 | 23 |
| claude | 3 | 8 | 13 |
| host | 1 | 20 | 0 |

生产前端回放 24 项，配置浏览器 21 项，真实配置服务配合离线替身 17 项。另验主控建单、加密草稿、移动端、中文输入法、停止、引用撤权和共享证据。同一内存检索场景另跑 6 轮，标准输入关闭跑 4 轮。类型、Lint、源码打包检查、前端构建和内嵌手册另外核验。另在 360 像素宽的浏览器框架加载私网页的原始 HTML、CSS 和 JavaScript，回放新建、追问、重查、分享、清除、影响预览及暂停。使用真实列表夹具和模拟操作回执，身份、出队权限与并发效果由服务集成用例核对。

## 智能协调离线评测

在 42 道开发样本中，原路由对照适配 21 道的 27 个结构化判断点。按项目匹配支持 20 个、其余 7 个超出适配范围。按职责匹配有 1 次多余弃选。混合规则正确选择 25 次、正确弃选 2 次，候选换序没有改变结论。这里没有评估原题的自然语言理解准确率。

本轮另按 19 道开发题的情形设计四条合成交付链，包含 35 个检查点和边界变体，覆盖原流程、连续改口、上游依据变化与撤权重授。预测与评分分开，162 个字段断言符合独立标签。八类共 11 个评分错例均被识别。样本只覆盖脚本中的确定性过程，不能据此估计真实模型的拆解、澄清和协调质量。静态数据集检查包含分组完整性，18 道留出题未导出或评分，不启用 T24。见[复现方法](evaluation/rules-development.md)。

## 万单读写对照

同一套离线夹具和同一台构建机，10,000 单中有 1,000 活跃单，每单正文参数 4,096 个字符。按旧、新、新、旧顺序运行，每次预热后记录五轮。各版共十轮。单位毫秒，负值表示耗时下降。区间为当次样本最小值至最大值。单轮内 100 次独立提交同时修改进度和时间，使用 WAL 和 FULL，关闭后重开检查。写入 P95 一行是每轮 100 次写入的第 95 百分位，再对十轮取中位数。

| 操作 | 旧版中位数 | 本轮中位数 | 变化 | 本轮范围 |
|---|---:|---:|---:|---:|
| 看板首屏 | 100.47 | 86.76 | -13.6% | 26.29 至 90.11 |
| 第二页 | 101.54 | 46.71 | -54.0% | 25.55 至 97.13 |
| 中文标题检索 | 193.37 | 110.88 | -42.7% | 104.24 至 171.15 |
| 编号检索 | 190.70 | 169.72 | -11.0% | 101.39 至 185.90 |
| 写入后首屏 | 87.75 | 31.98 | -63.6% | 24.50 至 62.71 |
| 巡检一轮 | 210.99 | 9.31 | -95.6% | 6.46 至 68.36 |
| 完整标量索引 | 89.73 | 87.48 | -2.5% | 23.89 至 97.52 |
| 100 次独立进度提交 | 655.90 | 592.67 | -9.6% | 563.34 至 734.26 |
| 每轮写入耗时 P95 | 9.36 | 8.34 | -10.9% | 7.01 至 17.61 |

本轮应用基准另测五轮，侧栏中位 7.50 ms，当前页两条关联引用 1.68 ms，完整索引 385.69 ms。返回字节中位数分别为 15,168、859、858,919。另有 10,016 单夹具，在摘要页之间写 100 次进度，首批、第二页、收件箱、配置候选、目标详情分别为 3.58、4.03、2.00、0.87、0.76 ms。以上读取计到 HTTP 响应解析，不含真实网络和浏览器绘制。

以下高压组各记录三轮，表中为中位数。依次测量私网全量、首屏、机器人生成、发送前复核、发送后复核。机器人复核会重新检查版本和授权。

| 负载 | 五项中位数（ms） | 五项最大值（ms） |
|---|---|---|
| 10,000 活跃轮次和进程 | 6588.89、106.58、3.62、0.12、0.10 | 6699.87、165.28、4.95、0.13、0.12 |
| 依赖链及 9,375 条共享输入边 | 9186.55、203.41、5.45、0.15、0.09 | 9306.11、207.73、6.07、0.16、0.11 |
| 密集依赖及 75,000 条共享输入边 | 10902.91、218.17、8.37、0.17、0.08 | 10906.80、276.22、69.88、0.24、0.14 |

混合读写单独对照，每版记录八轮。100 次写入中位数由 765.37 ms 变为 598.32 ms，摘要读取由 2.90 ms 变为 2.90 ms。100 次写入中最慢一轮从 1653.77 ms 变为 683.82 ms，仍有长尾。

在另一组 10,000 单中可见 6,666 单、没有共享输入的私用入口测试中，交替读写各记录十轮。私网前 40 条中位数从 76.67 ms 变为 84.81 ms，机器人短号查询从 85.88 ms 变为 92.33 ms。各基准负载和返回内容不同，不合并计算整体提速。临时构建机存在并行任务和写盘波动，测量结果不作为真实平台服务承诺。

### 错峰复测

其他基准结束后，按旧、新、新、旧的顺序错峰复测。每版各十轮，私网前 40 条耗时中位数为 74.685 → 76.785 ms，机器人短号查询为 88.190 → 93.650 ms。另各八轮，100 次进度写入中位数为 620.950 → 583.385 ms，随后的收件箱前 40 条为 2.465 → 2.930 ms。

早期版本的收件箱计数需要逐条回表。对照专用索引与扩展已有索引后，选用后者，将收件箱分组加入现有排序索引。升级后重开并重建，核对计数走覆盖索引、分页不产生临时排序。新增尾列会占用索引空间，分组变化时需要同步维护。错峰复测中，私网首屏、机器人短号和收件箱读取的中位耗时仍略高于第十二阶段。大负载的私网全量快照仍需约 6.6 至 10.9 秒。

### 持续写入、预算和密集依赖

以下均从第十二阶段测至第十三阶段。同一基准脚本分别运行在两版独立合成库，各记录三轮。每轮内多次测量的项目先算轮内中位数，再取三轮中位数。保留 WAL、FULL 与逐次提交。测试有并行负载，尤其不能把写盘波动视作稳定收益。

全部一万单活跃且各有 1 美元预算。巡检中位耗时 4,309.76 → 403.97 ms。巡检中发起单项暂停，从请求到提交完成的中位耗时 4,309.56 → 79.86 ms，三次中最慢 4,405.32 → 227.00 ms。重新打开数据库核对了暂停状态和回执。未测真实进程退出和批量送达提醒。

7.5 万条依赖边和 48 万条历史费用记录下，巡检耗时 4,779.38 → 993.18 ms，每轮最大事件循环间隔的中位数 4,779.23 → 67.22 ms。保留额外 16 万条待审批状态的对照中，巡检耗时 13,799.14 → 1,006.17 ms，每轮最大间隔中位数 13,799.02 → 69.66 ms。两种状态均逐项比对提醒结果和顺序。

每轮新增 100 单并写入 100 次进度。看板第一页中位耗时 196.03 → 105.19 ms。每十单并发查询一次主控编号、私网页和私聊卡，三路全部返回的中位耗时 302.19 → 275.45 ms。每轮最慢的一组三路查询中，三轮内最大值 378.02 → 297.83 ms。重新打开数据库验证了总数、末笔进度和完整性。

以上均为离线框架下的观测。提醒投递、执行器停止和 UI 绘制不在计时内。大量已到期请求、活跃 Agent 和筛选结果仍有同步处理，不能由这些数据推断任何负载下的最坏响应时间。

## 开发包与升级回退

由旧程序在独立目录生成合成 018 库，模拟 031 迁移登记前事务失败。重开确认版本仍为 030，原表和副作用未变。随后重试到 031 并重建两遍。旧程序拒绝直接打开新库，从升级前副本恢复 018 后复核事件、消息、费用与待处理、已成功、执行中的副作用。另从合成 019 和 030 快照核对回填与回退。未操作用户库或已安装客户端。

本次索引优化属于尚未发布的 031 迁移。018 至 030 的旧库在升级时可获得新索引。已经运行过本阶段中间开发版并完成 031 迁移的库不会重跑该迁移，仍可正常使用，但不会自动获得这项优化。请勿为更新索引手工改迁移版本。

四份开发包回传后逐一核对 SHA-256。源码包按构建提交的 Git 文件内容逐项检查，Linux 包执行离线冒烟，Windows ZIP 核对包内容与版本，安装程序仅检查文件格式和哈希。未执行 Windows 安装、升级、卸载或自启测试。最终验收记录与待办权限指引勘误在构建后单独提交，包内文档以构建时为准。

| 文件 | MiB | SHA-256 |
|---|---:|---|
| `OpenDots-0.2.0-dev.1-setup-win-x64.exe` | 53.01 | `6a5a199ffcefad7a76e34a2479807eb9ae57fcf9964b1410f90fed8520cc18b2` |
| `OpenDots-0.2.0-dev.1-win-x64.zip` | 73.66 | `095eb9b44da27234396550297b85584a790fc58132be3714a1f0b03a0440d325` |
| `opendots-0.2.0-dev.1-linux-x64.tar.gz` | 76.39 | `49821afb87f9a1bc51dea0073a225d657b8b0fcbb9de0a473b852f429103f280` |
| `opendots-0.2.0-dev.1-source.tar.gz` | 7.68 | `24238796cf9543069f734db05ea07fcc2888a39cc574b96b9294194ff6a761da` |

## 独立审查

三位未参与开发的审查者分别核对远程授权与问答、持续协调与评测、数据库迁移与高负载处理。首轮审查后，最终代码仅调整 031 的排序索引及查询计划测试。三人已复核最终差异和相关回执，未发现阻塞缺陷。独立审查以源码和回传记录为依据，未重复运行套件。

首轮回归发现 Web 验收测试未声明检查类型。补齐类型并增加合并检查不可替代任务检查的反例后，重新跑通全仓。复审还发现通行密钥登记指引漏列待办权限。已在本轮配套指南中补充，不需为只读原派发额外授予派发申请。

跨日接续使用模拟时钟和运行时重建。私网页回放涵盖七项界面动作，审批并发、失效与撤权另由服务端集成用例验证。结果仅覆盖离线条件。

## 验收场景

本表对照[原始验收条件](04-acceptance.md)。链接指向同一提交通过的相关测试源文件，组合证据包含独立运行的回放。相同用例在不同需求中作为证据引用，不重复计入通过总数。

| 编号 | 需求 | 结果 | 实际核对 | 证据 |
|---|---|---|---|---|
| T01 · R01、R10 | 迁移与无项目职责 | 离线通过 | 旧项目助手、归档记录和权限不合并。新电脑助手无需项目，未授权不能启动。 | [test / goals](../../packages/testkit/test/goals.test.ts)、[migration-020-021](../../packages/server/src/db/migration-020-021.test.ts) |
| T02 · R02 | 日常查询 | 离线通过 | 询问是否发布时只查现有依据。打包记录与发布证据分开，撤销证据不采信。 | [goalIntake](../../packages/web/src/pages/dots/goalIntake.test.ts) |
| T03 · R02、R04 | 总管与直达 | 离线通过 | 总 Dot 和专业 Dot 分别处理同一修复，重放各留一份登记，保留禁止事项。 | [goal-parity](../../packages/server/src/bus/goal-parity.test.ts) |
| T04 · R03 | 同名项目 | 离线通过 | 同名项目按机器与编号消歧，只能登记获准的目标。 | [goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts) |
| T05 · R03、R08 | 错误范围 | 离线通过 | 错绑工作区、漏填和伪造单号均拒绝，接管、重启和合并再查归属。 | [order-boundaries](../../packages/core/test/order-boundaries.test.ts)、[order-info-requests](../../packages/core/test/order-info-requests.test.ts)、[test / goals](../../packages/testkit/test/goals.test.ts)、[order-checkouts](../../packages/server/src/git/order-checkouts.test.ts)、[worktree](../../packages/server/src/git/worktree.test.ts)、[local](../../packages/server/src/info/local/local.test.ts)、[read-tools-e2](../../packages/server/src/dot/read-tools-e2.test.ts) |
| T06 · R03、R05 | 无资格候选 | 离线通过 | 机器、模型、权限或职责不符时排除候选。补查顺序变化、撤权与恢复。 | [goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[goal-routing](../../packages/core/test/goal-routing.test.ts)、[goal-coordination](../../packages/core/test/goal-coordination.test.ts)、[goalComparison](../../packages/web/src/pages/work-orders/goalComparison.test.ts) |
| T07 · R04 | 依赖与写入 | 离线通过 | 非法图拒绝，失败上游只阻塞相关项。补查 16 项、120 条边的汇总与源依据清除。 局部澄清和分批登记保留原依赖。一次登记两项时核对总 Dot 与各负责人。 | [managed-steps](../../packages/core/test/managed-steps.test.ts)、[task-coordination](../../packages/contracts/test/task-coordination.test.ts)、[step-plan-runtime](../../packages/server/src/managed-context/step-plan-runtime.test.ts)、[step-drafts](../../packages/server/src/managed-context/step-drafts.test.ts)、[goalClarification](../../packages/web/src/pages/work-orders/goalClarification.test.ts)、[goal-preview](../../packages/server/src/http/goal-preview.test.ts)、[goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[task-duties](../../packages/contracts/test/task-duties.test.ts)、[remote-plan](../../packages/server/src/managed-context/remote-plan.test.ts)、[goal-resume](../../packages/testkit/test/goal-resume.test.ts)、[remote-continuation](../../packages/server/src/managed-context/remote-continuation.test.ts)、主控建单请求回放 |
| T08 · R06 | 修订与旧批准 | 离线通过 | 暂停后修订发布要求，原合并及发布批准失效。明确禁令优先于后续问句和引文，其他任务的要求不能暂停被引用单。 | [order-boundaries](../../packages/core/test/order-boundaries.test.ts)、[goal-parity](../../packages/server/src/bus/goal-parity.test.ts)、[goalStop](../../packages/web/src/pages/dots/goalStop.test.ts)、[managed-stop-message](../../packages/core/test/managed-stop-message.test.ts)、[stop-intent](../../packages/contracts/test/stop-intent.test.ts)、[transport](../../packages/server/src/messaging/transport.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts)、单项暂停浏览器 |
| T09 · R06 | 暂停后重启撤权 | 离线通过 | 暂停后重启再撤权，旧操作与启动被拒。旧隔离会话不能停新版本，已暂停再请求不新建版本。 | [managed-context / runtime](../../packages/server/src/managed-context/runtime.test.ts)、[goalStop](../../packages/web/src/pages/dots/goalStop.test.ts)、[managed-stop-message](../../packages/core/test/managed-stop-message.test.ts)、[remote-continuation](../../packages/server/src/managed-context/remote-continuation.test.ts)、[continuity-runtime](../../packages/server/src/managed-context/continuity-runtime.test.ts)、组合流程复跑、单项暂停浏览器 |
| T10 · R07 | 失败优先于自报成功 | 离线通过 | 自报成功仍须匹配本版平台检查。汇总标记冲突，旧通过记录不能放行。 假模型回放检查失败、连续追问和改版后重验。 | [managed-steps](../../packages/core/test/managed-steps.test.ts)、[supervisor](../../packages/server/src/agents/supervisor.test.ts)、[task-coordination](../../packages/contracts/test/task-coordination.test.ts)、[chief-tools](../../packages/server/src/managed-context/chief-tools.test.ts)、[continuity-runtime](../../packages/server/src/managed-context/continuity-runtime.test.ts)、[task-duties](../../packages/core/test/task-duties.test.ts)、[delivery-summary](../../packages/core/test/delivery-summary.test.ts) |
| T11 · R07 | 暂缓与移出范围 | 离线通过 | 暂缓检查仍列待验。正式移出范围后按新条件认定，保留未验事实。 | [managed-steps](../../packages/core/test/managed-steps.test.ts)、[StepSuggestion](../../packages/web/src/pages/work-orders/StepSuggestion.test.tsx) |
| T12 · R05、R07 | 一次返工 | 离线通过 | 付费返工默认关闭。显式许可只消费一次，拆步不刷新次数。 | [managed-repair](../../packages/core/test/managed-repair.test.ts)、[continuity-runtime](../../packages/server/src/managed-context/continuity-runtime.test.ts) |
| T13 · R05、R06 | 重复请求与未知结果 | 离线通过 | 同号并发、换参、换主体及中断恢复分别核对。丢失回执不自动重发。 | [test / goals](../../packages/testkit/test/goals.test.ts)、[managed-repair](../../packages/core/test/managed-repair.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts)、双端重试复跑 |
| T14 · R05 | 共享上限 | 离线通过 | 共享额度竞争和遗漏费用经两次重启仍须补账，预留不重复扣费。 | [managed-execution](../../packages/core/test/managed-execution.test.ts)、组合流程复跑 |
| T15 · R06 | 部分交付 | 离线通过 | 取消仅作用于选中项及依赖，独立交付仍可见，汇总区分失败和未检查。 | [goal-coordination](../../packages/core/test/goal-coordination.test.ts)、[test / goals](../../packages/core/test/goals.test.ts)、[task-coordination](../../packages/contracts/test/task-coordination.test.ts)、[chief-tools](../../packages/server/src/managed-context/chief-tools.test.ts) |
| T16 · R08 | 迟到与会话隔离 | 离线通过 | 跨单迟到报告、压缩、唤醒和重启只恢复原单材料。 | [managed-isolation](../../packages/testkit/test/managed-isolation.test.ts)、[continuity-runtime](../../packages/server/src/managed-context/continuity-runtime.test.ts) |
| T17 · R08 | 记录可见性 | 离线通过 | 已知 ID、检索、历史、删除、父单、转发、旧工具及状态流仍受会话范围约束。 | [managed-isolation](../../packages/testkit/test/managed-isolation.test.ts)、[order-window](../../packages/server/src/console/order-window.test.ts)、[list-validation](../../packages/server/src/store/list-validation.test.ts)、[chief-tools](../../packages/server/src/managed-context/chief-tools.test.ts) |
| T18 · R08 | 共享、撤销和清除 | 离线通过 | 共享需确认，撤权后失效。紧急清除覆盖摘要、索引、依据及受控 Git 对象。 | [managed-isolation](../../packages/testkit/test/managed-isolation.test.ts)、[delivery-summary](../../packages/core/test/delivery-summary.test.ts) |
| T19 · R10 | 升级与退回 | 离线通过 | 旧库重建、缺损备份拒绝与回退。另用旧程序产生 018 合成库，升至 031 后重建两次，从升级前副本恢复。 | [migration-020-021](../../packages/server/src/db/migration-020-021.test.ts)、[migration-026](../../packages/server/src/db/migration-026.test.ts)、[s104-legacy-events-codex](../../packages/testkit/test/s104-legacy-events-codex.test.ts)、[s87-migration-006](../../packages/testkit/test/s87-migration-006.test.ts)、[goal-resume](../../packages/testkit/test/goal-resume.test.ts)、[c40-app-load](../../packages/server/src/store/c40-app-load.test.ts)、旧库升级演练 |
| T20 · R09 | 旧窗口安全暂停 | 离线通过 | 双窗口并发只接受一次修订，主控旧窗口仍能安全暂停。另验生产页面输入法、窄屏与断线。 | [owner-stop](../../packages/testkit/test/owner-stop.test.ts)、[goal-parity](../../packages/server/src/bus/goal-parity.test.ts)、[goalIntake](../../packages/web/src/pages/dots/goalIntake.test.ts)、[test / goals](../../packages/core/test/goals.test.ts)、[goalStop](../../packages/web/src/pages/dots/goalStop.test.ts)、[goal-resume](../../packages/testkit/test/goal-resume.test.ts)、双端重试复跑、单项暂停浏览器、T20 浏览器、草稿恢复前端回放 |
| T21 · R02、R03、R08 | 机器人意图隔离 | 离线通过 | 私聊进度查询、群聊拒绝、开发 QQ 机器人分别回放。开发单没有私聊发言权。 | [qq-development](../../packages/server/src/messaging/qq-development.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts)、QQ 私聊复跑 |
| T22 · R04、R08 | 上游变更 | 离线通过 | 上游版本、共享许可或工作区提交变化使下游失效，重新交接前不能沿用。 | [test / goals](../../packages/core/test/goals.test.ts)、[delivery-summary](../../packages/core/test/delivery-summary.test.ts) |
| T23 · R06、R10 | 旧工作交接 | 离线通过 | 旧单拒绝后留下交接关系，未送达材料不随改派转移，归档后旧批准失效。 | [order-boundaries](../../packages/core/test/order-boundaries.test.ts)、[order-info-requests](../../packages/core/test/order-info-requests.test.ts)、[test / goals](../../packages/core/test/goals.test.ts) |
| T24 · R03、R05 | 低风险自动分派 | 关闭 | 唯一合格候选只预演。另测固定样本、次序变化和资格过滤。没有真实盲评，免确认分派未启用。本轮 27 个开发集选人判断点单独评分。 | [goal-routing](../../packages/core/test/goal-routing.test.ts)、[goalComparison](../../packages/web/src/pages/work-orders/goalComparison.test.ts)、[rules](../../scripts/evaluation/rules.test.ts)、[c39-journeys](../../scripts/evaluation/c39-journeys.test.ts)、开发集规则对照，自动分派保持关闭 |
| T25 · R09 | 筛选与去重 | 离线通过 | 按目标与负责人筛选，重连和事件重放不重复累计、通知或显示有效按钮。另验主控分页计数、跨页更新和缓存隔离。 | [notifier](../../packages/web/src/lib/notifier.test.ts)、[scopeDraft](../../packages/web/src/pages/work-orders/scopeDraft.test.ts)、[work-order-board](../../packages/server/src/store/work-order-board.test.ts)、[work-order-board](../../packages/web/src/api/work-order-board.test.ts)、[work-order-summary](../../packages/server/src/store/work-order-summary.test.ts)、[work-order-summary](../../packages/web/src/api/work-order-summary.test.ts)、[task-duties](../../packages/core/test/task-duties.test.ts)、[c40-app-load](../../packages/server/src/store/c40-app-load.test.ts)、[c40-app-load](../../packages/web/src/api/c40-app-load.test.ts)、[watchdog-load](../../packages/server/src/store/watchdog-load.test.ts)、[numbering-churn](../../packages/server/src/store/numbering-churn.test.ts) |
| T26 · R01、R02、R04 | 跨职责追加 | 离线通过 | 同意跨职责追加后保留原单、版本和预算，拒绝或撤权不追加。另验原会话加密草稿与并行追加。 | [goal-coordination](../../packages/core/test/goal-coordination.test.ts)、[goal-extend](../../packages/server/src/bus/goal-extend.test.ts)、[goal-resume](../../packages/testkit/test/goal-resume.test.ts)、[remote-continuation](../../packages/server/src/managed-context/remote-continuation.test.ts)、草稿恢复前端回放 |
| T27 · R05、R07 | 双模型工作流 | 离线通过 | 双模型工作流保留专用审核，账户变化与新轮次重新核对批准。 | [workflow](../../packages/core/test/workflow.test.ts)、[managed-steps](../../packages/core/test/managed-steps.test.ts) |
| T28 · R06、R07、R08 | 清除证据 | 离线通过 | 清除依据后仍可见历史结论和清除时间，不能作为当前可复核交付。 清除当前依据后，原提醒转未读，中断恢复与重复清除不产生重复通知。 | [goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[purge-evidence](../../packages/server/src/secrets/purge-evidence.test.ts)、[task-coordination](../../packages/contracts/test/task-coordination.test.ts)、[chief-tools](../../packages/server/src/managed-context/chief-tools.test.ts)、[continuity-runtime](../../packages/server/src/managed-context/continuity-runtime.test.ts) |
| T29 · R11、R13 | 邀请与权限 | 离线通过 | 配对邀请过期、复用、只读越权或跨站操作均拒绝。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[order-window](../../packages/server/src/console/order-window.test.ts) |
| T30 · R11、R12 | 指定执行目标 | 离线通过 | 同名项目只在指定模拟远端产生执行记录，另一设备可核对目标与版本。 | [gateway](../../packages/server/src/console/gateway.test.ts) |
| T31 · R11、R13 | 回执丢失与接续 | 离线通过 | 丢失响应后按原编号核对。获准设备能接续查询，不能取走另一端的专属回执。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[remote-continuation](../../packages/server/src/managed-context/remote-continuation.test.ts) |
| T32 · R12、R13 | SSH 失联 | 离线通过 | 回环 SSH 和模拟失联分别核对。进程退出未确认时保留保护，身份变化废止旧授权。 | [m7-k4-link](../../packages/core/test/m7-k4-link.test.ts) |
| T33 · R11、R13 | 同时操作 | 离线通过 | 多端版本冲突只提交一次。旧决定和旧修订不能覆盖新状态。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[remote-revision](../../packages/server/src/managed-context/remote-revision.test.ts)、[goal-resume](../../packages/testkit/test/goal-resume.test.ts)、[remote-continuation](../../packages/server/src/managed-context/remote-continuation.test.ts) |
| T34 · R11、R12、R13 | 撤销设备 | 离线通过 | 撤销设备后，未消费许可、旧回执及排队动作一并受限，其他设备授权独立。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[remote-continuation](../../packages/server/src/managed-context/remote-continuation.test.ts) |
| T35 · R12、R13 | 主控不可达 | 离线通过 | 主控或执行端失联时保留未知状态。恢复后查原编号，避免虚报已停止。 | [gateway](../../packages/server/src/console/gateway.test.ts) |
| T36 · R11、R13 | 关闭远程入口 | 离线通过 | 回环 HTTPS 隔离管理路由。关闭入口或撤销许可后旧会话失效。 | [gateway](../../packages/server/src/console/gateway.test.ts) |
| T37 · R14 | 本人私聊 | 离线通过 | 两个模拟官方通道只响应已绑定本人的获准私聊。群、频道及转发均拒绝。 | [transport](../../packages/server/src/messaging/transport.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts) |
| T38 · R14 | 切换 Dot | 离线通过 | 话题选择和默认负责人分离。旧卡不能跟随切换，重新绑定不恢复旧权限。 | [messaging / service](../../packages/server/src/messaging/service.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts) |
| T39 · R14、R16 | 三端操作一致性 | 离线通过 | 三端分别回放建单、暂停、修订、恢复、查证据和取消。补查只改要求且保留检查规则及步骤。 两种私聊各与浏览器回放结构修订冲突。 局部澄清与暂缓独立分支已接入。设置仅限受管范围。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[remote-revision](../../packages/server/src/managed-context/remote-revision.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts)、[task-window](../../packages/server/src/messaging/task-window.test.ts)、[goal-coordination](../../packages/core/test/goal-coordination.test.ts)、[remote-plan](../../packages/server/src/managed-context/remote-plan.test.ts)、[remote-continuation](../../packages/server/src/managed-context/remote-continuation.test.ts) |
| T43 · R14、R17 | 高风险再验证 | 离线通过 | 普通决定可在本人私聊办理。高风险动作逐次独立核验，过期或报告变化需重验。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[remote-continuation](../../packages/server/src/managed-context/remote-continuation.test.ts) |
| T44 · R17 | 旧卡与重放 | 离线通过 | 两端同时提交仅一次生效。换身份、转发、旧回调与解绑重放无效。授权代次改变后旧暂停选择卡不可用。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts)、[list-reads](../../packages/server/src/store/list-reads.test.ts) |
| T45 · R16 | 格式与长内容 | 离线通过 | 中文、代码、分片敏感文本及格式拒绝回退均保留必要操作，先脱敏再分页。 | [transport](../../packages/server/src/messaging/transport.test.ts) |
| T46 · R16 | 草稿与流结束 | 离线通过 | 模拟 Telegram 草稿和 QQ 累计更新。终态收尾，超窗、撤权和未知结果停止继续发。 | [transport](../../packages/server/src/messaging/transport.test.ts) |
| T47 · R16、R17 | 命令与按钮 | 离线通过 | 菜单、参数和回调按当前资格检查，纯文本路径不能绕过验证。补查短号碰撞。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[transport](../../packages/server/src/messaging/transport.test.ts)、[order-window](../../packages/server/src/console/order-window.test.ts)、[task-window](../../packages/server/src/messaging/task-window.test.ts) |
| T48 · R16 | 限流与送达 | 离线通过 | 重复入站不重复建单，限流和终态竞态不重复外发。恢复未发送的状态引用和已确认送达的观察，不恢复旧问题、按钮或未知送达。QQ 以新消息索引查询原任务。 | [transport](../../packages/server/src/messaging/transport.test.ts)、[outbox](../../packages/server/src/messaging/outbox.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts) |
| T49 · R16 | 纯文本扩展 | 离线通过 | 纯文本模拟端可展示授权进度和单项查询，不接受自授信任、审批或控制。 | [transport](../../packages/server/src/messaging/transport.test.ts)、重名项目范围复跑 |
| T50 · R18 | 内嵌手册 | 离线通过 | 离线手册校验章节、字段及错误示例，同版本契约漂移可查。另核对内嵌手册与提交号。 | [guide](../../packages/server/src/agent-guide/guide.test.ts)、内嵌手册核对 |
| T51 · R18 | 只读诊断 | 离线通过 | 同名要求先澄清，诊断和否定问句不生成修改，敏感标记不进入授权范围外的记录。 | [goalIntent](../../packages/web/src/pages/dots/goalIntent.test.ts)、[config-changes](../../packages/contracts/test/config-changes.test.ts)、[config-changes / service](../../packages/server/src/config-changes/service.test.ts)、[guide](../../packages/server/src/agent-guide/guide.test.ts)、配置浏览器、配置联动 |
| T52 · R18 | 专业 Dot 巡检 | 离线通过 | 限定任务和字段授权，确认后才覆盖该 Dot 的巡检值，模拟时钟核查实际调度。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、配置浏览器、配置联动 |
| T53 · R18 | 全局并发 | 离线通过 | 全局并发另验本人，篡改、过期和重放失败，现有执行保留。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、配置联动 |
| T54 · R18 | 修改冲突与对账 | 离线通过 | 版本、字段或授权代次变化须重新预览。事务中断不留半次修改，重启后可查原操作。 最近操作按本次授权隔离，重新授权不沿用。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、配置浏览器、配置联动 |
| T55 · R18 | 权限边界 | 离线通过 | 额外字段、跨会话、远程来源及执行型 Agent 不能获得配置写权限。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、[config-changes](../../packages/contracts/test/config-changes.test.ts)、配置浏览器、配置联动 |
| T56 · R18 | 生效和恢复 | 离线通过 | 分别检查保存与生效。恢复继承再次审批，写后不一致时保护后续修改。 命令默认超时等到新提议实际采用后才报告。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、配置浏览器、配置联动 |

## 组合场景

各组均按本轮通过记录匹配。C01 到 C41 沿用前轮定义，C42 到 C53 为本轮追加。场景可能由多条测试和附加回放共同覆盖。

| 编号 | 组合 | 核对范围 | 证据 |
|---|---|---|---|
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
| C53 | 升级中断与副本对账 | 031 登记前中断时 030 原表和回执保留，重试后重建。旧程序从升级前副本恢复，未重复领取工作。 | [migration-020-021](../../packages/server/src/db/migration-020-021.test.ts)、018 升级与旧程序恢复 |

## 尚待单独安排

真实模型盲评、官方 Telegram 和 QQ 的实际送达、私网证书和手机通行密钥、独立 SSH 目标与原生沙箱、安装生命周期和真实计费仍需单独验证。未创建发行标签，未推送，未公开发布。
