# 第十一阶段 · 持续协调、跨端接续和高负载读取

[版本目标](README.md)　[验收条件](04-acceptance.md)　[私用入口](08-private-access.md)　[Agent 操作指南](../agent-guide/README.md)　[条件跳过明细](19-stage11-skips.md)

内部开发包为 0.2.0-dev.1。统一回归和构建对应提交 `785df931702ee179e17cdb547f8cb863647b889b`。本轮只使用合成数据、隔离目录、假模型、模拟平台和回环服务，未在用户设备安装、接入真实账号、推送、打标签或发布。

按原表的 53 个编号逐项复核，52 项具备当前范围内的离线证据。T24 低风险免确认分派保持关闭。原有 18 组组合场景全部复查，另补 C19–C29。组合场景可由多个测试共同举证，部分与原表重叠，均不另加到测试总数。

## 1　用户可见的变化与限制

- **持续协调**　总 Dot 按本版任务、前置交付、执行轮次和平台检查更新待办。职责或等待条件变化时，同一目标只维护一条脱敏的收件箱提醒。专业 Dot 在隔离会话核对本单卡点、最小重验和下一次复查条件。重启后根据当前事实重新计算。第 028 次迁移记录清除当前证据或共享摘要后需要复核的任务编号与版本，紧急清除成功时刷新原提醒。它们不在后台自行调用付费模型或替本人批准。
- **长期接续**　主控分批登记后可主动保存待办，刷新或重启后在任务单页用原配对会话恢复。每个会话最多 12 份，每份至多 256 KiB，最长 7 天。换会话不能读取。成员或修订已变化时只能复制核对。恢复不带入澄清确认、合并许可或审批。原目标全部结束后，在原单另建关联目标，保留来源链接，重新确认工作内容和权限。
- **私用跨端**　私网浏览器、Telegram 和 QQ 本人私聊可以逐项回答问题，先登记前置齐全的独立分支。原总 Dot 接续已登记任务。暂缓项在回执里保留原编号和前置关系，需要本人回主控核对追加。不会把私聊原文自动写入主控草稿。旧设备或旧会话权限不延续，公用机器人未实现。
- **配置代改**　在原 12 个字段上增加初始化和检查命令的默认超时，合计 14 个。限定本机隔离受管 API 专业 Dot，每次只处理一项授权。两个超时的原值和新值都须为 1–1440 整数分钟，保存与恢复各自审批和复验本人。既有命令或显式超时不变，新命令提议确实采用默认值后才报告采用情况。
- **读取与翻页**　对话选单、收件箱和配置候选用受管摘要，按创建时间和任务编号翻页。任务详情、取消和协调等按一个目标取现行成员，最多 16 项。SSE 只使相关摘要失效。新匹配项可能出现在锚点之前，须回第一页。原完整接口、编号索引、部分侧栏仍保留，不能据此推断全应用每个页面都有同等收益。

## 2　统一离线回归与额外回放

清点受测提交内的测试文件，采集 870 / 871 个文件。按文件和用例核对，回环 SSH 独立分组取代默认跳过的同文件。通过 **8,553** 项，失败 **0** 项，条件跳过 **163** 项。CI 子集 4,085 项通过、3 项跳过，与主回归完全重叠。另有一个整文件未采集，见[跳过与缺失](19-stage11-skips.md)。

| 分组 | 文件 | 通过 | 条件跳过 |
|---|---:|---:|---:|
| unit | 434 | 3945 | 69 |
| loop | 1 | 5 | 0 |
| server | 332 | 3482 | 39 |
| web | 82 | 992 | 0 |
| isolated | 16 | 101 | 19 |
| codex | 1 | 0 | 23 |
| claude | 3 | 8 | 13 |
| host | 1 | 20 | 0 |

生产前端基础回放 24 项，配置页模拟接口 21 项，真实配置服务配合假模型 17 项。另核对主控建单、草稿恢复、窄屏、中文输入法、停止交互、跨端冲突、共享依据变化、内存检索 6 轮和标准输入关闭 4 轮。类型、Lint、源码包检查、前端构建及指南嵌入单独核对。

前两轮发现配置页模拟服务仍要求完整列表、旧版重放夹具残留新视图、契约测试仅列出旧的十二个字段。独立审查修复引入 028 之后，模拟 M3 旧库的测试未移除新表，导致场景 104 再次迁移时冲突。补齐旧库构造并检查迁移后的待复核表为空，随后统一重跑。真实沙箱、独立 SSH 目标、Windows 安装与自启、手机系统验证、真实模型与官方机器人均未验。临时 SSH 回环只验证隔离宿主上的协议路径。

## 3　智能协调离线评测

从 42 道开发题逐题判断是否有可明确评分的选人要求。21 题共 27 个结构化判断点，另 21 题记录不适用原因。对 3 种规则先预测后读取开发标签，检查调换候选顺序。混合方案直接调用当前生产推荐函数。详见[规则、输入和标签](evaluation/rules-development.md)。

| 策略 | 判断点 | 正确选择 | 正确保留 | 不支持 | 错误 | 候选次序改变结果 |
|---|---:|---:|---:|---:|---:|---:|
| 项目 | 27 | 19 | 1 | 7 | 0 | 0 |
| 职责 | 27 | 24 | 2 | 0 | 1 | 0 |
| 混合 | 27 | 25 | 2 | 0 | 0 | 0 |

上述分母只覆盖合成的选人判断。按项目的规则对部分非项目任务缺少支持。职责方案多保留一次。这里没有对自然语言拆解、执行质量和跨任务总结做真实模型盲评。18 道留出题未评分。T24 保持关闭。

## 4　高负载测量

对应脚本包括[应用取数](../../packages/server/scripts/app-read-bench.mjs)、[主控看板](../../packages/server/scripts/owner-board-bench.mjs)、[活跃任务](../../packages/server/scripts/active-order-bench.mjs)、[依赖链](../../packages/server/scripts/chain-order-bench.mjs)和[交错负载](../../packages/server/scripts/progress-load-bench.mjs)。

旧版看板、全局索引与完整接口仍有单独的读取成本。下述取数耗时不能代表点击到可交互的总时间。

本轮使用 10,016 个合成任务单，预热后取 5 次，每次两页间执行 100 次进度写入。摘要页上限 40 项，详情只读一个 16 项目标。下表计时从服务内发起 HTTP 请求到解析 JSON，包含摘要检索与计数。没有计入真实网络、页面绘制、全量编号索引加载和中间的 100 次写入。

| 请求 | 中位毫秒（最小–最大） | 最大响应字节 |
|---|---:|---:|
| 对话选单 | 2.99 （2.71–64.32） | 8373 |
| 写入后翻页 | 3.66 （3.42–64.32） | 8537 |
| 收件箱 | 5.64 （2.95–72.66） | 8850 |
| 配置候选 | 1.19 （1.04–1.70） | 3214 |
| 16 项详情 | 1.29 （1.10–1.68） | 16883 |

第 027 次迁移把读取所需的标量、分组和候选状态与任务单同事务更新，提交失败一并回滚。查询减少了解析正文的工作，但新增写入和存储开销。读写测量未覆盖真实用户数据分布。

下表给出 WAL、FULL 模式下各 3 轮服务端回放。每种负载均有万单。活跃组含一万条合成运行轮次和进程记录，不启动一万个系统进程。共享输入组有 9,375 条依赖边，密集组有 75,000 条。单个目标至多 16 项。

| 负载 | 私网首页毫秒（最小–最大） | 私聊建卡毫秒（最小–最大） |
|---|---:|---:|
| 活跃任务 | 101.64 （97.77–106.93） | 3.73 （3.19–4.59） |
| 共享输入链 | 178.26 （132.92–188.42） | 7.00 （4.51–63.73） |
| 密集依赖图 | 209.79 （206.43–274.80） | 6.22 （5.96–7.03） |

全量私网快照只用于核对分页结果。万条活跃记录、共享链、密集依赖下，请求到返回响应的中位数分别约 6.32、9.02、10.28 秒，未计响应解析。分页只读取前 40 项。测量包含预热，不代表第一次打开页面所需的总时间。

另以相同脚本对第十阶段基线（2404de5d）和本轮各取 10 个样本，共一万单，其中 6,666 项可见。使用共享构建机，绝对时间和极值受并发负载影响。观察数据不能证明所有场景稳定提速。

| 动作 | 第十阶段毫秒（最小–最大） | 本轮毫秒（最小–最大） |
|---|---:|---:|
| 按短号查单 | 86.64 （21.92–117.79） | 93.28 （28.44–176.91） |
| 私网首 40 项 | 76.89 （20.02–91.71） | 81.44 （22.07–95.92） |
| 无关轮次写入后复核 | 0.23 （0.18–0.30） | 0.23 （0.19–0.42） |
| 任务等值写入后复核 | 0.23 （0.20–0.41） | 0.23 （0.20–0.27） |

### 连续写入与读取成本

另开隔离磁盘库，用同一个脚本按旧、新、新、旧交错测量。每组预热一次，记录 4 次，每版共 8 次。每次在一万单中更新 100 个受管单，逐条独立提交，核对时间戳和条数。两版都使用 WAL 与 FULL。旧版收件箱从全量接口取回一万单，新版取 40 项摘要并计数，读取耗时也包含 JSON 解析。两边的返回规模不同，不能当成相同查询的纯数据库性能对比。

| 量度 | 第十阶段中位（范围） | 本轮中位（范围） |
|---|---:|---:|
| 100 次独立写入毫秒 | 554.00 （498.71–765.22） | 644.07 （512.93–2018.44） |
| 收件箱取数毫秒 | 5045.43 （4649.74–5264.76） | 3.29 （2.53–4.46） |
| 响应字节 | 91865483.00 （91865483.00–91865483.00） | 9132.00 （9132.00–9132.00） |

即使本轮首页只取 40 个任务，原主控任务看板查询仍需读取更多上下文，5 次中位为 1174.29 毫秒。这个查询与上表的收件箱摘要接口不同。跨任务全文搜索、全局编号索引和剩余侧栏仍需单独优化。

相同规模写入中，本次新版本中位耗时增加约 16%，最慢一轮约 2.02 秒。私网首 40 项和私聊短号定位的中位数也略有上升。后续应重点调查写入长尾和全量看板，不能用少量摘要替代这些路径的测量。

在审查前的 697b466b 上另一次反向交错测量中，旧版与新版的百次写入中位为 588.03 和 561.88 毫秒。正向测量为 529.16 和 599.84 毫秒。两次差值方向相反，不能据此承诺写入加速或给出固定的写入损耗。上表使用修复后同一提交的重新测量数据。临时基准脚本最初按 027 断言版本，更新到 028 后完整重跑新旧两版，保留数据量和持久性检查。

## 5　内部包和回退

四个文件均按 SHA-256 清单检查。源码归档逐一与受测提交的 Git 内容比对，便携包核对内嵌提交。Linux 包运行假模型与回环冒烟，Windows ZIP 完成静态严格比对。安装程序只检查清单、文件头和哈希，未启动或安装。

| 文件 | 字节 | SHA-256 |
|---|---:|---|
| OpenDots-0.2.0-dev.1-win-x64.zip | 76989228 | `100ac38827ecc643abdbd1c025ac01082cb47f6ea030b43454ca0883ad4dfb0f` |
| OpenDots-0.2.0-dev.1-setup-win-x64.exe | 55347188 | `9341704ed0de81a9f9faa6e6a191a942c1530ab85318a55f95279b7b7a05d4a7` |
| opendots-0.2.0-dev.1-linux-x64.tar.gz | 79856725 | `fe664f8b1a89b5b1d6a974ede4bfadea55b13a33f7a4d92c1752139a2658a26d` |
| opendots-0.2.0-dev.1-source.tar.gz | 7891238 | `cd33cbebedb953f08c2140ca7b19031f678b5cea60b52f885492f24bdd97726f` |

使用旧版程序建立独立合成库，从 018 迁移到 028 并重建两次，核对权限、任务、费用、未决审批、消息和待执行、已执行、结果未知的副作用。旧程序拒绝新库后，使用升级前副本恢复到 018，重新核验数据及完整性。此演练没有对新库原地降级，也没有在用户设备执行安装升级。

## 6　独立审查

三名未参与开发的审查者在首轮全绿后分别检查了持续协调与恢复、私用远程操作与配置授权、摘要读取与评测证据。审查者发现，清除验收证据后，阻塞状态已变化，但原来已读的目标提醒未恢复为未读。

修复时增加迁移 028。清除过程只记录当前受影响的任务编号和版本，清除成功后在审计事务中消耗记录并更新原提醒。记忆仓库重建中断时保留待办。客户端不能在清除报告中注入任务地址。已取消、被改派、仅改写历史依据或无关的任务不触发新提醒。重复清除不会重复提醒。原审查者复核通过，24 个文件的 72 项定向测试全部通过。修正场景 104 的旧库构造后，与场景 87 一并复测通过。最终按同一提交再跑统一回归、构建和升级回退。

本轮没有扩展免确认权限。T39 的设置只覆盖已授权的受管范围，暂未开放总 Dot 的通用远程对话或任意配置写入。私聊暂缓项仍需本人回主控追加，不复制私聊或继承审批。真实平台、模型和用户设备仍待独立验收。

最终提交 785df931 完成回归后，独立审查者二次核对了清除事务与重试、旧库迁移、回归明细与跳过数、53 项和 29 组的证据、四包哈希、回退日志和性能限制，未发现阻断项。

## 7　53 项原始场景

下表对应 319 个不重复的具名用例。按[原始条件](04-acceptance.md)逐条关联本轮实际通过的测试。远程平台、设备和模型场景的“离线通过”仅描述受控输入与模拟边界，不代表这些条件已完成实机签收。

| 编号 | 范围 | 结果 | 本轮核对 | 相关用例与补充回放 |
|---|---|---|---|---|
| T01 · R01、R10 | 迁移与无项目职责 | 离线通过 | 旧项目助手、归档记录和权限不合并。新电脑助手无需项目，未授权不能启动。 | [test / goals](../../packages/testkit/test/goals.test.ts)、[migration-020-021](../../packages/server/src/db/migration-020-021.test.ts) |
| T02 · R02 | 日常查询 | 离线通过 | 询问是否发布时只查现有依据。打包记录与发布证据分开，撤销证据不采信。 | [goalIntake](../../packages/web/src/pages/dots/goalIntake.test.ts) |
| T03 · R02、R04 | 总管与直达 | 离线通过 | 总 Dot 和专业 Dot 分别处理同一修复，重放各留一份登记，保留禁止事项。 | [goal-parity](../../packages/server/src/bus/goal-parity.test.ts) |
| T04 · R03 | 同名项目 | 离线通过 | 同名项目按机器与编号消歧，只能登记获准的目标。 | [goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts) |
| T05 · R03、R08 | 错误范围 | 离线通过 | 错绑工作区、漏填和伪造单号均拒绝，接管、重启和合并再查归属。 | [order-boundaries](../../packages/core/test/order-boundaries.test.ts)、[order-info-requests](../../packages/core/test/order-info-requests.test.ts)、[test / goals](../../packages/testkit/test/goals.test.ts)、[order-checkouts](../../packages/server/src/git/order-checkouts.test.ts)、[worktree](../../packages/server/src/git/worktree.test.ts)、[local](../../packages/server/src/info/local/local.test.ts)、[read-tools-e2](../../packages/server/src/dot/read-tools-e2.test.ts) |
| T06 · R03、R05 | 无资格候选 | 离线通过 | 机器、模型、权限或职责不符时排除候选。补查顺序变化、撤权与恢复。 | [goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[goal-routing](../../packages/core/test/goal-routing.test.ts)、[goal-coordination](../../packages/core/test/goal-coordination.test.ts)、[goalComparison](../../packages/web/src/pages/work-orders/goalComparison.test.ts) |
| T07 · R04 | 依赖与写入 | 离线通过 | 非法图拒绝，失败上游只阻塞相关项。补查 16 项、120 条边的汇总与源依据清除。 局部澄清和分批登记保留原依赖。一次登记两项时核对总 Dot 与各负责人。 | [managed-steps](../../packages/core/test/managed-steps.test.ts)、[task-coordination](../../packages/contracts/test/task-coordination.test.ts)、[step-plan-runtime](../../packages/server/src/managed-context/step-plan-runtime.test.ts)、[step-drafts](../../packages/server/src/managed-context/step-drafts.test.ts)、[goalClarification](../../packages/web/src/pages/work-orders/goalClarification.test.ts)、[goal-preview](../../packages/server/src/http/goal-preview.test.ts)、[goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[task-duties](../../packages/contracts/test/task-duties.test.ts)、[remote-plan](../../packages/server/src/managed-context/remote-plan.test.ts)、[goal-resume](../../packages/testkit/test/goal-resume.test.ts)、主控建单请求回放 |
| T08 · R06 | 修订与旧批准 | 离线通过 | 暂停后修订发布要求，原合并及发布批准失效。明确禁令优先于后续问句和引文，其他任务的要求不能暂停被引用单。 | [order-boundaries](../../packages/core/test/order-boundaries.test.ts)、[goal-parity](../../packages/server/src/bus/goal-parity.test.ts)、[goalStop](../../packages/web/src/pages/dots/goalStop.test.ts)、[managed-stop-message](../../packages/core/test/managed-stop-message.test.ts)、[stop-intent](../../packages/contracts/test/stop-intent.test.ts)、[transport](../../packages/server/src/messaging/transport.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts)、单项暂停浏览器 |
| T09 · R06 | 暂停后重启撤权 | 离线通过 | 暂停后重启再撤权，旧操作与启动被拒。旧隔离会话不能停新版本，已暂停再请求不新建版本。 | [managed-context / runtime](../../packages/server/src/managed-context/runtime.test.ts)、[goalStop](../../packages/web/src/pages/dots/goalStop.test.ts)、[managed-stop-message](../../packages/core/test/managed-stop-message.test.ts)、joint、单项暂停浏览器 |
| T10 · R07 | 失败优先于自报成功 | 离线通过 | 自报成功仍须匹配本版平台检查。汇总标记冲突，旧通过记录不能放行。 假模型回放检查失败、连续追问和改版后重验。 | [managed-steps](../../packages/core/test/managed-steps.test.ts)、[supervisor](../../packages/server/src/agents/supervisor.test.ts)、[task-coordination](../../packages/contracts/test/task-coordination.test.ts)、[chief-tools](../../packages/server/src/managed-context/chief-tools.test.ts)、[continuity-runtime](../../packages/server/src/managed-context/continuity-runtime.test.ts)、[task-duties](../../packages/core/test/task-duties.test.ts) |
| T11 · R07 | 暂缓与移出范围 | 离线通过 | 暂缓检查仍列待验。正式移出范围后按新条件认定，保留未验事实。 | [managed-steps](../../packages/core/test/managed-steps.test.ts)、[StepSuggestion](../../packages/web/src/pages/work-orders/StepSuggestion.test.tsx) |
| T12 · R05、R07 | 一次返工 | 离线通过 | 付费返工默认关闭。显式许可只消费一次，拆步不刷新次数。 | [managed-repair](../../packages/core/test/managed-repair.test.ts) |
| T13 · R05、R06 | 重复请求与未知结果 | 离线通过 | 同号并发、换参、换主体及中断恢复分别核对。丢失回执不自动重发。 | [test / goals](../../packages/testkit/test/goals.test.ts)、[managed-repair](../../packages/core/test/managed-repair.test.ts)、retry |
| T14 · R05 | 共享上限 | 离线通过 | 共享额度竞争和遗漏费用经两次重启仍须补账，预留不重复扣费。 | [managed-execution](../../packages/core/test/managed-execution.test.ts)、joint |
| T15 · R06 | 部分交付 | 离线通过 | 取消仅作用于选中项及依赖，独立交付仍可见，汇总区分失败和未检查。 | [goal-coordination](../../packages/core/test/goal-coordination.test.ts)、[test / goals](../../packages/core/test/goals.test.ts)、[task-coordination](../../packages/contracts/test/task-coordination.test.ts)、[chief-tools](../../packages/server/src/managed-context/chief-tools.test.ts) |
| T16 · R08 | 迟到与会话隔离 | 离线通过 | 跨单迟到报告、压缩、唤醒和重启只恢复原单材料。 | [managed-isolation](../../packages/testkit/test/managed-isolation.test.ts) |
| T17 · R08 | 记录可见性 | 离线通过 | 已知 ID、检索、历史、删除、父单、转发、旧工具及状态流仍受会话范围约束。 | [managed-isolation](../../packages/testkit/test/managed-isolation.test.ts)、[order-window](../../packages/server/src/console/order-window.test.ts)、[list-validation](../../packages/server/src/store/list-validation.test.ts) |
| T18 · R08 | 共享、撤销和清除 | 离线通过 | 共享需确认，撤权后失效。紧急清除覆盖摘要、索引、依据及受控 Git 对象。 | [managed-isolation](../../packages/testkit/test/managed-isolation.test.ts) |
| T19 · R10 | 升级与退回 | 离线通过 | 旧库重建、缺损备份拒绝与回退。另用旧程序产生 018 合成库，升至 028 后重建两次，从升级前副本恢复。 | [migration-020-021](../../packages/server/src/db/migration-020-021.test.ts)、[migration-026](../../packages/server/src/db/migration-026.test.ts)、[s104-legacy-events-codex](../../packages/testkit/test/s104-legacy-events-codex.test.ts)、[s87-migration-006](../../packages/testkit/test/s87-migration-006.test.ts)、[goal-resume](../../packages/testkit/test/goal-resume.test.ts)、upgrade |
| T20 · R09 | 旧窗口安全暂停 | 离线通过 | 双窗口并发只接受一次修订，主控旧窗口仍能安全暂停。另验生产页面输入法、窄屏与断线。 | [owner-stop](../../packages/testkit/test/owner-stop.test.ts)、[goal-parity](../../packages/server/src/bus/goal-parity.test.ts)、[goalIntake](../../packages/web/src/pages/dots/goalIntake.test.ts)、[test / goals](../../packages/core/test/goals.test.ts)、[goalStop](../../packages/web/src/pages/dots/goalStop.test.ts)、[goal-resume](../../packages/testkit/test/goal-resume.test.ts)、retry、单项暂停浏览器、T20 浏览器、草稿恢复前端回放 |
| T21 · R02、R03、R08 | 机器人意图隔离 | 离线通过 | 私聊进度查询、群聊拒绝、开发 QQ 机器人分别回放。开发单没有私聊发言权。 | [qq-development](../../packages/server/src/messaging/qq-development.test.ts)、qq |
| T22 · R04、R08 | 上游变更 | 离线通过 | 上游版本、共享许可或工作区提交变化使下游失效，重新交接前不能沿用。 | [test / goals](../../packages/core/test/goals.test.ts) |
| T23 · R06、R10 | 旧工作交接 | 离线通过 | 旧单拒绝后留下交接关系，未送达材料不随改派转移，归档后旧批准失效。 | [order-boundaries](../../packages/core/test/order-boundaries.test.ts)、[order-info-requests](../../packages/core/test/order-info-requests.test.ts)、[test / goals](../../packages/core/test/goals.test.ts) |
| T24 · R03、R05 | 低风险自动分派 | 关闭 | 唯一合格候选只预演。另测固定样本、次序变化和资格过滤。没有真实盲评，免确认分派未启用。 本轮 27 个开发集选人判断点单独评分。 | [goal-routing](../../packages/core/test/goal-routing.test.ts)、[goalComparison](../../packages/web/src/pages/work-orders/goalComparison.test.ts)、[rules](../../scripts/evaluation/rules.test.ts)、开发集规则对照 |
| T25 · R09 | 筛选与去重 | 离线通过 | 按目标与负责人筛选，重连和事件重放不重复累计、通知或显示有效按钮。 另验主控分页计数、跨页更新和缓存隔离。 | [notifier](../../packages/web/src/lib/notifier.test.ts)、[scopeDraft](../../packages/web/src/pages/work-orders/scopeDraft.test.ts)、[work-order-board](../../packages/server/src/store/work-order-board.test.ts)、[work-order-board](../../packages/web/src/api/work-order-board.test.ts)、[work-order-summary](../../packages/server/src/store/work-order-summary.test.ts)、[work-order-summary](../../packages/web/src/api/work-order-summary.test.ts)、[task-duties](../../packages/core/test/task-duties.test.ts) |
| T26 · R01、R02、R04 | 跨职责追加 | 离线通过 | 同意跨职责追加后保留原单、版本和预算，拒绝或撤权不追加。 另验原会话加密草稿与并行追加。 | [goal-coordination](../../packages/core/test/goal-coordination.test.ts)、[goal-extend](../../packages/server/src/bus/goal-extend.test.ts)、[goal-resume](../../packages/testkit/test/goal-resume.test.ts)、草稿恢复前端回放 |
| T27 · R05、R07 | 双模型工作流 | 离线通过 | 双模型工作流保留专用审核，账户变化与新轮次重新核对批准。 | [workflow](../../packages/core/test/workflow.test.ts)、[managed-steps](../../packages/core/test/managed-steps.test.ts) |
| T28 · R06、R07、R08 | 清除证据 | 离线通过 | 清除依据后仍可见历史结论和清除时间，不能作为当前可复核交付。 清除当前依据后，原提醒转未读，中断恢复与重复清除不产生重复通知。 | [goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[purge-evidence](../../packages/server/src/secrets/purge-evidence.test.ts)、[task-coordination](../../packages/contracts/test/task-coordination.test.ts) |
| T29 · R11、R13 | 邀请与权限 | 离线通过 | 配对邀请过期、复用、只读越权或跨站操作均拒绝。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[order-window](../../packages/server/src/console/order-window.test.ts) |
| T30 · R11、R12 | 指定执行目标 | 离线通过 | 同名项目只在指定模拟远端产生执行记录，另一设备可核对目标与版本。 | [gateway](../../packages/server/src/console/gateway.test.ts) |
| T31 · R11、R13 | 回执丢失与接续 | 离线通过 | 丢失响应后按原编号核对。获准设备能接续查询，不能取走另一端的专属回执。 | [gateway](../../packages/server/src/console/gateway.test.ts) |
| T32 · R12、R13 | SSH 失联 | 离线通过 | 回环 SSH 和模拟失联分别核对。进程退出未确认时保留保护，身份变化废止旧授权。 | [m7-k4-link](../../packages/core/test/m7-k4-link.test.ts) |
| T33 · R11、R13 | 同时操作 | 离线通过 | 多端版本冲突只提交一次。旧决定和旧修订不能覆盖新状态。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[remote-revision](../../packages/server/src/managed-context/remote-revision.test.ts)、[goal-resume](../../packages/testkit/test/goal-resume.test.ts) |
| T34 · R11、R12、R13 | 撤销设备 | 离线通过 | 撤销设备后，未消费许可、旧回执及排队动作一并受限，其他设备授权独立。 | [gateway](../../packages/server/src/console/gateway.test.ts) |
| T35 · R12、R13 | 主控不可达 | 离线通过 | 主控或执行端失联时保留未知状态。恢复后查原编号，避免虚报已停止。 | [gateway](../../packages/server/src/console/gateway.test.ts) |
| T36 · R11、R13 | 关闭远程入口 | 离线通过 | 回环 HTTPS 隔离管理路由。关闭入口或撤销许可后旧会话失效。 | [gateway](../../packages/server/src/console/gateway.test.ts) |
| T37 · R14 | 本人私聊 | 离线通过 | 两个模拟官方通道只响应已绑定本人的获准私聊。群、频道及转发均拒绝。 | [transport](../../packages/server/src/messaging/transport.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts) |
| T38 · R14 | 切换 Dot | 离线通过 | 话题选择和默认负责人分离。旧卡不能跟随切换，重新绑定不恢复旧权限。 | [messaging / service](../../packages/server/src/messaging/service.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts) |
| T39 · R14、R16 | 三端操作一致性 | 离线通过 | 三端分别回放建单、暂停、修订、恢复、查证据和取消。补查只改要求且保留检查规则及步骤。 两种私聊各与浏览器回放结构修订冲突。 局部澄清与暂缓独立分支已接入。设置仅限受管范围。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[remote-revision](../../packages/server/src/managed-context/remote-revision.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts)、[task-window](../../packages/server/src/messaging/task-window.test.ts)、[goal-coordination](../../packages/core/test/goal-coordination.test.ts)、[remote-plan](../../packages/server/src/managed-context/remote-plan.test.ts) |
| T43 · R14、R17 | 高风险再验证 | 离线通过 | 普通决定可在本人私聊办理。高风险动作逐次独立核验，过期或报告变化需重验。 | [gateway](../../packages/server/src/console/gateway.test.ts) |
| T44 · R17 | 旧卡与重放 | 离线通过 | 两端同时提交仅一次生效。换身份、转发、旧回调与解绑重放无效。授权代次改变后旧暂停选择卡不可用。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts)、[list-reads](../../packages/server/src/store/list-reads.test.ts) |
| T45 · R16 | 格式与长内容 | 离线通过 | 中文、代码、分片敏感文本及格式拒绝回退均保留必要操作，先脱敏再分页。 | [transport](../../packages/server/src/messaging/transport.test.ts) |
| T46 · R16 | 草稿与流结束 | 离线通过 | 模拟 Telegram 草稿和 QQ 累计更新。终态收尾，超窗、撤权和未知结果停止继续发。 | [transport](../../packages/server/src/messaging/transport.test.ts) |
| T47 · R16、R17 | 命令与按钮 | 离线通过 | 菜单、参数和回调按当前资格检查，纯文本路径不能绕过验证。补查短号碰撞。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[transport](../../packages/server/src/messaging/transport.test.ts)、[order-window](../../packages/server/src/console/order-window.test.ts)、[task-window](../../packages/server/src/messaging/task-window.test.ts) |
| T48 · R16 | 限流与送达 | 离线通过 | 重复入站不重复建单，限流和终态竞态不重复外发。仅恢复发送前的有效状态引用。QQ 以新消息索引查询原任务。 | [transport](../../packages/server/src/messaging/transport.test.ts)、[outbox](../../packages/server/src/messaging/outbox.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts) |
| T49 · R16 | 纯文本扩展 | 离线通过 | 纯文本模拟端可展示授权进度和单项查询，不接受自授信任、审批或控制。 | [transport](../../packages/server/src/messaging/transport.test.ts)、statuscopy |
| T50 · R18 | 内嵌手册 | 离线通过 | 离线手册校验章节、字段及错误示例，同版本契约漂移可查。另核对内嵌手册与提交号。 | [guide](../../packages/server/src/agent-guide/guide.test.ts)、embedded |
| T51 · R18 | 只读诊断 | 离线通过 | 同名要求先澄清，诊断和否定问句不生成修改，敏感标记不进入授权范围外的记录。 | [goalIntent](../../packages/web/src/pages/dots/goalIntent.test.ts)、[config-changes](../../packages/contracts/test/config-changes.test.ts)、[config-changes / service](../../packages/server/src/config-changes/service.test.ts)、[guide](../../packages/server/src/agent-guide/guide.test.ts)、配置浏览器、配置联动 |
| T52 · R18 | 专业 Dot 巡检 | 离线通过 | 限定任务和字段授权，确认后才覆盖该 Dot 的巡检值，模拟时钟核查实际调度。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、配置浏览器、配置联动 |
| T53 · R18 | 全局并发 | 离线通过 | 全局并发另验本人，篡改、过期和重放失败，现有执行保留。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、配置联动 |
| T54 · R18 | 修改冲突与对账 | 离线通过 | 版本、字段或授权代次变化须重新预览。事务中断不留半次修改，重启后可查原操作。 最近操作按本次授权隔离，重新授权不沿用。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、配置浏览器、配置联动 |
| T55 · R18 | 权限边界 | 离线通过 | 额外字段、跨会话、远程来源及执行型 Agent 不能获得配置写权限。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、[config-changes](../../packages/contracts/test/config-changes.test.ts)、配置浏览器、配置联动 |
| T56 · R18 | 生效和恢复 | 离线通过 | 分别检查保存与生效。恢复继承再次审批，写后不一致时保护后续修改。 命令默认超时等到新提议实际采用后才报告。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、配置浏览器、配置联动 |

## 8　18 组复查与 11 组新增

共关联 73 个不重复的具名用例，另附浏览器回放、基准和升级演练。

| 编号 | 主题 | 核对结果 | 相关用例与补充回放 |
|---|---|---|---|
| C01 | 总 Dot 分项澄清 | 未选清的交付项和依赖它的后续项保持待办，其他分支可先登记。一次建齐也可确认由总 Dot 协调。 | [work-orders/goalClarification](../../packages/web/src/pages/work-orders/goalClarification.test.ts)、[http/goal-preview](../../packages/server/src/http/goal-preview.test.ts)、[work-orders/goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、主控建单请求回放 |
| C02 | 改口与原要求 | 变更范围、验收或依赖后须再确认，老格式问题继续全局阻塞，禁止事项不丢。 | [work-orders/goalClarification](../../packages/web/src/pages/work-orders/goalClarification.test.ts) |
| C03 | 同一目标分批接续 | 追加时映射原依赖并重验版本向量，不能重复追加。暂停、缺成员和前置失败时停下。 | [work-orders/goalClarification](../../packages/web/src/pages/work-orders/goalClarification.test.ts) |
| C04 | 总 Dot 失败分析 | 当前失败优先于历史通过，说明对下游的影响。原始命令、报告和检查文本不外发。 | [managed-context/chief-tools](../../packages/server/src/managed-context/chief-tools.test.ts)、[test/task-coordination](../../packages/contracts/test/task-coordination.test.ts) |
| C05 | 可办理的任务提示 | 从平台事实生成失败或暂停待办，入口保留原审批，跨单诊断参数无效。 | [work-orders/StepSuggestion](../../packages/web/src/pages/work-orders/StepSuggestion.test.tsx)、[managed-context/goal-tools](../../packages/server/src/managed-context/goal-tools.test.ts) |
| C06 | 专业会话连续追问 | 执行自报和平台检查冲突时回显本版证据，下一轮历史不夹带上次工具回显。 | [managed-context/continuity-runtime](../../packages/server/src/managed-context/continuity-runtime.test.ts) |
| C07 | 重验与修订 | 活跃任务在新轮次失败且旧验收已通过时，重验草案仍覆盖原验收项。普通文本不能伪造可采用的草案，改版后原建议失效。 | [test/task-coordination](../../packages/contracts/test/task-coordination.test.ts)、[managed-context/continuity-runtime](../../packages/server/src/managed-context/continuity-runtime.test.ts) |
| C08 | 重验中途撤权 | 撤权中止请求，重新授权不恢复迟到结果，不增加一次模型调用。 | [managed-context/continuity-runtime](../../packages/server/src/managed-context/continuity-runtime.test.ts) |
| C09 | 无引用私人查询 | Telegram 和 QQ 分别识别问进度与改要求，多候选时不新建或选最近单。 | [console/gateway](../../packages/server/src/console/gateway.test.ts) |
| C10 | 私聊修订与浏览器竞争 | 两种机器人分别完成结构修订，旧页面冲突，规则、依赖和专用工作流约束保留。 | [console/gateway](../../packages/server/src/console/gateway.test.ts)、[managed-context/remote-revision](../../packages/server/src/managed-context/remote-revision.test.ts) |
| C11 | 跨单影响预览 | 无步骤权限不能改步骤，目标目录不完整时不能预览整个目标。 | [console/gateway](../../packages/server/src/console/gateway.test.ts) |
| C12 | 配置代改与恢复 | 核对手册、查阅、生成提议、逐次本人批准、观察巡检及另批恢复，工具结果不回送。 | [config-changes/service](../../packages/server/src/config-changes/service.test.ts)、Web 配置联动 |
| C13 | 授权歧义与回执 | 只接受本人当条消息的唯一操作编号。多字段、另一浏览器或重新授权均不隐式选中旧操作。 | [config-changes/service](../../packages/server/src/config-changes/service.test.ts)、[test/config-changes](../../packages/contracts/test/config-changes.test.ts)、Web 配置联动 |
| C14 | 机器人连续翻页 | 同时间戳保持顺序，页外变更、共享证据撤销、授权变化和旧卡回调重新核对。 | [messaging/task-window](../../packages/server/src/messaging/task-window.test.ts)、仅轮次或检查记录变化的回放 |
| C15 | 自然语言查单与改口 | 短号、进度、验收证据和改口复用授权内筛选，歧义保留选择，不提前修改。 | [messaging/task-window](../../packages/server/src/messaging/task-window.test.ts) |
| C16 | 主控分页和原接口 | 主控只取标量，保留原接口，核对 Unicode 大小写搜索、全局编号、栏目计数、截止日顺序和分页不重不漏。 | [store/work-order-board](../../packages/server/src/store/work-order-board.test.ts) |
| C17 | 看板与机器人并用 | 无关写入不阻断第二页，相关变化使旧页失效，打开看板不破坏机器人守卫。 | [store/work-order-board](../../packages/server/src/store/work-order-board.test.ts) |
| C18 | 实时更新与浏览器翻页 | 不同查询缓存隔离，事件不注入正文。生产页面回放首屏 40 项、下一页、上一页与打开详情。 | [api/work-order-board](../../packages/web/src/api/work-order-board.test.ts)、生产页面 |
| C19 | 总 Dot 持续协调 | 跟踪上游交付、失败和清除，独立分支继续可办。重复事件和重载不增加提醒，交付完成后收起。 | [test/task-duties](../../packages/contracts/test/task-duties.test.ts)、[test/task-duties](../../packages/core/test/task-duties.test.ts)、[secrets/purge-evidence](../../packages/server/src/secrets/purge-evidence.test.ts) |
| C20 | 专业 Dot 接续 | 失败追问和重验建议使用当前依据。任务状态变化要重新判断，不自动触发模型或执行器。 | [managed-context/continuity-runtime](../../packages/server/src/managed-context/continuity-runtime.test.ts)、[test/task-duties](../../packages/contracts/test/task-duties.test.ts) |
| C21 | 加密草稿与并行追加 | 原会话崩溃恢复，旧写入、旧删除和跨会话读取失败。另一窗口已追加后只能核对旧稿，原确认不会带入新操作。 | [test/goal-resume](../../packages/testkit/test/goal-resume.test.ts)、[work-orders/goalClarification](../../packages/web/src/pages/work-orders/goalClarification.test.ts)、加密草稿生产前端模拟回放 |
| C22 | 原目标结束后继续 | 核对全组结束和版本，另建目标只引用来源，不沿用原单材料、接单和执行许可。 | [test/goal-resume](../../packages/testkit/test/goal-resume.test.ts) |
| C23 | 私网分项登记与总 Dot | 仅明确选中的独立分支可先办。暂缓项保留原序号、疑问和前置。旧代次或错来源不能登记。 | [console/gateway](../../packages/server/src/console/gateway.test.ts)、[test/goal-coordination](../../packages/core/test/goal-coordination.test.ts)、[console/page](../../packages/server/src/console/page.test.ts) |
| C24 | Telegram 与 QQ 私聊接续 | 两平台补答案、保留未办项、重新校验原始来源。全局问题仍阻断，回执不能重复消费。 | [messaging/service](../../packages/server/src/messaging/service.test.ts)、[managed-context/remote-plan](../../packages/server/src/managed-context/remote-plan.test.ts) |
| C25 | 连续写入时翻页 | 两页之间更新一百次、删除锚点并插入记录。同时间、空时间与筛选变化分别核验。 | [store/work-order-summary](../../packages/server/src/store/work-order-summary.test.ts)、万单摘要读写 |
| C26 | 全应用列表与详情 | 受管范围、摘要检索、收件箱分组、配置候选和目标详情分别复核。事件失效不得把正文混入页面。 | [store/work-order-summary](../../packages/server/src/store/work-order-summary.test.ts)、[api/work-order-summary](../../packages/web/src/api/work-order-summary.test.ts)、万单摘要读写 |
| C27 | 默认超时与配置恢复 | 授权、本人复验、另批恢复。未指定超时的新提议才报告采用，旧值不可恢复或超出范围时拒绝。 | [config-changes/service](../../packages/server/src/config-changes/service.test.ts) |
| C28 | 智能协调离线评分 | 42 道开发题显式记录覆盖范围，路由预测和标签分离。候选顺序变化、标签缺失和输入漂移均有断言。 | [evaluation/rules](../../scripts/evaluation/rules.test.ts)、三方案评分 |
| C29 | 摘要表升级、重放与回退 | 旧记录回填，不纳入已改派原单。更新和回滚与原任务一致，历史事件重建和旧库副本恢复另验。 | [db/migration-026](../../packages/server/src/db/migration-026.test.ts)、[test/s104-legacy-events-codex](../../packages/testkit/test/s104-legacy-events-codex.test.ts)、[test/s87-migration-006](../../packages/testkit/test/s87-migration-006.test.ts)、018 → 028 → 副本恢复 018 |
