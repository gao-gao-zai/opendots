# 第十阶段 · 协调、接续与远程操作

本次内部开发包为 `0.2.0-dev.1`，对应提交 `193778ccbc6dcc2df3e3f9a537a64f52802550af`。本页在[第九阶段](17-stage9-results.md)基础上核对[产品目标](README.md)与[验收条件](04-acceptance.md)。只使用合成数据、模拟驱动和隔离的回环服务。未打发布标签，未做实机验收。

**原 53 项中，52 项有本轮离线通过证据，T24 保持关闭。另核对 18 组组合场景。** 组合场景与原项共享用例，不能相加计算完成率。固定模型响应可检查平台如何处理结果，不能证明真实模型拆解、选人和总结的质量。

## 实际能完成的工作

- **总 Dot 分批登记。** 从任务列表采用总 Dot 建议后，可以核对或取消由它协调的选项。手动创建时可自行选择。若提案仅某一项有待澄清的问题，可先登记负责人、范围、验收、依赖都齐全的独立分支。涉及全局的问题仍阻止整批确认。已登记部分从回执还原编号，剩余项按原依赖和当前完整版本逐项追加。尚未登记的内容保留在当前编辑器，关闭前提示，刷新或重启不能恢复。如果先登记的任务都已结束，原目标不能重开，需要本人另建关联目标。私用远端仍要求整批问题都已解决。
- **失败分析与接续。** 总 Dot 核对获准目标中的关联轮次、平台检查和上下游。专业 Dot 只处理当前版本。报告与平台冲突时明确列出冲突、子项和退出码，未知原因继续标为待核实。若原验收都通过或不适用，但本次执行或检查点收尾失败，活跃任务仍需重验。重验草案保留原验收和禁令，沿用原流程完成修订、派发和验收。待办由当前记录推导，页面不产生额外收件箱消息。未新增无人值守的重派、跨会话草案恢复或自动审批。
- **[私用远程入口](08-private-access.md)。** Telegram 和 QQ 以模拟私聊回放进度查询、改口、分步修改和并发冲突。`/structure` 与私网浏览器表单共用规则，整目标影响预览要求成员完整可见。结构变更要逐次核准，保存后仍暂停。
- **[配置代改](../agent-guide/settings.md)。** 仍限原 12 个字段。对本人明示且本轮已获准的字段附上当前手册说明。仅有一个有效字段授权时，可在本版隔离会话追问最近一次配置回执，平台直接读回，不增加模型请求。重新授权、跨浏览器或多字段时不隐式复用旧操作。按编号查询只接受当条消息提供的唯一编号。全局修改与恢复都需本人另验。
- **主控看板与私聊列表。** 主控 API 支持按状态、负责人、关闭时间、任务标题、目标和编号分页。看板一次默认 40 项，不将任务正文注入看板实时缓存。旧接口和全局编号索引保留。大列表的机器人按排序键分批读取，凑齐一张卡和后续项再返回。翻页、选择、发送前后仍核对权限与证据。任务、来源或授权发生相关变化时可能要求重新查询。

## 统一离线回归

首轮发现看板新增 view 选项后，OpenAPI 的说明、返回结构与断言没有同步。已补齐协议并核对实际分页响应。定向测试还发现总 Dot 诊断向模型携带了验收标题，现仅提供序号、状态、检查结果和待办类型等有限信息。诊断给本人显示为分项说明。以下只统计最终代码提交。

按仓库文件、测试名称、状态和重复次数核对，采集 **863 / 864** 个测试文件，**8,526 通过、0 失败、163 条件跳过**。CI 的 4,070 项已在主结果中，不重复计数。另有 `s18-check-sandbox.test.ts` 整个文件未执行。详见[跳过条件与缺失证据](18-stage10-skips.md)。

| 组别 | 文件 | 通过 | 跳过 |
| --- | ---: | ---: | ---: |
| unit | 430 | 3,934 | 69 |
| loop | 1 | 5 | 0 |
| server | 330 | 3,468 | 39 |
| web | 81 | 990 | 0 |
| isolated | 16 | 101 | 19 |
| codex | 1 | 0 | 23 |
| claude | 3 | 8 | 13 |
| host | 1 | 20 | 0 |

类型检查、静态检查和源码检查通过。生产页面完成 24 项浏览器检查，包括两页切换和打开详情。另验 360 像素视口、输入法、并发修订、断线补读和停止。配置浏览器模拟回放 21 项，Web 组件经测试 HTTP 宿主、配对会话、临时 SQLite、命令总线、受管运行时与临时密钥库联动 17 项。浏览器用本机回环桥接会话，模型、初始对象和巡检输入为合成数据，采用测试密钥派生参数。核对的是实际巡检间隔计算，没有等待真实巡检定时器。另在同一提交的生产页面以模拟接口回放一次建齐两项。确认前逐项选择范围，提交时核对总 Dot 代次、专业 Dot 归属和依赖顺序，未实际派发。核心记忆与远程进程专项的 30 项测试重复 6 轮，标准输入关闭场景重复 4 轮。附加压力及重复回放不并入主结果。

## 万单性能

同一构建机隔离目录，使用合成数据。单位为毫秒，列中给出中位数和最小至最大值。下表每种负载 3 轮，比较列来自第九阶段存档。机器同时负载可能不同，不能把差值解释为精确加速倍数。

| 一万单负载 | 上阶段机器人首卡中位数 | 本轮机器人首卡 | 本轮私网首 40 项 |
| --- | ---: | ---: | ---: |
| 一万活跃执行与进程记录 | 1,780.85 | 3.94（3.53–4.89） | 99.22（96.81–99.50） |
| 每组 16 项，共 9,375 条共享输入边 | 5,070.55 | 5.12（4.22–6.24） | 196.88（192.75–203.64） |
| 每组 16 项，共 75,000 条共享输入边 | 7,213.09 | 6.92（6.75–66.15） | 211.68（207.84–215.25） |

[活跃记录](../../packages/server/scripts/active-order-bench.mjs)和[共享依赖](../../packages/server/scripts/chain-order-bench.mjs)检查的是服务端生成卡片或首屏数据，不计 Telegram、QQ 传输和浏览器绘制。未放宽依赖上限或 SQLite 持久化要求。候选稀少、无匹配、完全失效或极多共享输入时，查询仍可能需要扫描更多行。

[交错写入对照](../../packages/server/scripts/progress-load-bench.mjs)在两版上均读取私网首 40 项。总计一万单，可见 6,666 项，无共享输入。依次运行旧、新、新、旧，各版合计 10 次。每次写入后检查卡片可用性，并确认页外实质修改使旧卡失效。

| 项目 | 第九阶段基线 | 本轮 |
| --- | ---: | ---: |
| 机器人短号查单 | 90.44（29.19–167.11） | 92.11（28.96–105.15） |
| 私网首屏 | 30.67（18.01–107.27） | 75.44（19.40–105.75） |
| 无关轮次变动后复核 | 0.26（0.18–0.48） | 0.23（0.17–0.27） |
| 等值写入后复核 | 3.90（3.30–57.57） | 0.25（0.18–0.33） |

本次交错测试的私网首屏中位数由 30.67 毫秒升至 75.44 毫秒。待本轮其余压力任务结束后，按新、旧、旧、新、旧、新、新、旧顺序另跑 8 组，每组预热后记录 5 次，每版各 20 次。私网首屏中位数为旧版 76.27 毫秒、新版 47.53 毫秒，新版范围为 18.99 至 173.61 毫秒。两次比较方向相反，不能认定私网首屏有稳定改善。短号查询复测中位数分别为 91.56 和 91.27 毫秒。等值写入后复核则从 4.08 降至 0.28 毫秒。以上数值均为服务端本地测量。

[主控对照](../../packages/server/scripts/owner-board-bench.mjs)在本版交错读取完整接口和分页接口，5 次，包含返回值序列化及 JSON 解析。原完整列表 5,311.73（5,022.02–5,498.82） 毫秒，响应 91,865,483 字节。首 40 项 1,198.22（1,097.81–1,392.82） 毫秒，响应 14,868 字节。第二页 1,200.76（1,098.33–1,292.62） 毫秒，唯一标题搜索 1,303.17（1,297.65–1,481.05） 毫秒。私聊自然语言列出任务 10.54（5.63–11.89） 毫秒。

看板仍需计算筛选、顺序、计数和一致性摘要，另取全局编号索引。同步查询仍有秒级等待。上面的响应体和计时仅指看板接口。跨连接更新会保守地要求重新读取。其他仍调用完整接口的页面不在该项测量内。

## 内部开发包与升级回退

Linux x64 包在隔离目录执行假模型及回环冒烟。Windows x64 便携包与 Linux 包严格静态对照，安装程序仅核对文件格式及校验值。源码归档的 3,000 个文件与受测提交一致。旧程序生成的合成 018 库升级至 026，投影连续重建两次。旧程序拒绝直接打开新版库，使用升级前副本恢复 018，核对事件、消息、费用和待处理副作用。没有在真实数据上做原地降级。

| 文件 | 字节 | SHA-256 |
| --- | ---: | --- |
| `OpenDots-0.2.0-dev.1-win-x64.zip` | 76,890,798 | `87c58b4a94dd2b5c4e39410f48b90100237be57042238a2904816aece92afc26` |
| `OpenDots-0.2.0-dev.1-setup-win-x64.exe` | 55,265,655 | `0174b2031a5dcee2da602ddc866086c15290da47a0e14a0b9a96b44650839419` |
| `opendots-0.2.0-dev.1-linux-x64.tar.gz` | 79,755,392 | `33bbaac17cbeaf107f697783041406779ef5999015dd2146fe098bcc8efeec53` |
| `opendots-0.2.0-dev.1-source.tar.gz` | 7,827,705 | `91821d8cf26b37a6b2aceff1820fa335163110e9e42345ee9e5e622e8ff1abfa` |

## 18 组新增组合场景

按本轮 41 条不同的通过用例、浏览器记录和附加回放复核。多条证据可以共同覆盖一个组合，部分采用模块级检查。

| 编号 | 组合 | 结果与边界 | 证据 |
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

## 原 53 项逐项复核

下表关联 291 条不同的通过记录和专项证据。T24 仅检验关闭路径。60 条合成样本通过结构校验，仅从 42 条开发样本导出三种方案的 126 个评测包，18 条留出样本未评分。

| 场景与需求 | 主题 | 结论 | 本轮核对重点 | 代表性证据 |
| --- | --- | --- | --- | --- |
| T01 · R01、R10 | 迁移与无项目职责 | 离线通过 | 旧项目助手、归档记录和权限不合并。新电脑助手无需项目，未授权不能启动。 | [test / goals](../../packages/testkit/test/goals.test.ts)、[migration-020-021](../../packages/server/src/db/migration-020-021.test.ts) |
| T02 · R02 | 日常查询 | 离线通过 | 询问是否发布时只查现有依据。打包记录与发布证据分开，撤销证据不采信。 | [goalIntake](../../packages/web/src/pages/dots/goalIntake.test.ts) |
| T03 · R02、R04 | 总管与直达 | 离线通过 | 总 Dot 和专业 Dot 分别处理同一修复，重放各留一份登记，保留禁止事项。 | [goal-parity](../../packages/server/src/bus/goal-parity.test.ts) |
| T04 · R03 | 同名项目 | 离线通过 | 同名项目按机器与编号消歧，只能登记获准的目标。 | [goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts) |
| T05 · R03、R08 | 错误范围 | 离线通过 | 错绑工作区、漏填和伪造单号均拒绝，接管、重启和合并再查归属。 | [order-boundaries](../../packages/core/test/order-boundaries.test.ts)、[order-info-requests](../../packages/core/test/order-info-requests.test.ts)、[test / goals](../../packages/testkit/test/goals.test.ts)、[order-checkouts](../../packages/server/src/git/order-checkouts.test.ts)、[worktree](../../packages/server/src/git/worktree.test.ts)、[local](../../packages/server/src/info/local/local.test.ts)、[read-tools-e2](../../packages/server/src/dot/read-tools-e2.test.ts) |
| T06 · R03、R05 | 无资格候选 | 离线通过 | 机器、模型、权限或职责不符时排除候选。补查顺序变化、撤权与恢复。 | [goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[goal-routing](../../packages/core/test/goal-routing.test.ts)、[goal-coordination](../../packages/core/test/goal-coordination.test.ts)、[goalComparison](../../packages/web/src/pages/work-orders/goalComparison.test.ts) |
| T07 · R04 | 依赖与写入 | 离线通过 | 非法图拒绝，失败上游只阻塞相关项。补查 16 项、120 条边的汇总与源依据清除。 局部澄清和分批登记保留原依赖。一次登记两项时核对总 Dot 与各负责人。 | [managed-steps](../../packages/core/test/managed-steps.test.ts)、[task-coordination](../../packages/contracts/test/task-coordination.test.ts)、[step-plan-runtime](../../packages/server/src/managed-context/step-plan-runtime.test.ts)、[step-drafts](../../packages/server/src/managed-context/step-drafts.test.ts)、[goalClarification](../../packages/web/src/pages/work-orders/goalClarification.test.ts)、[goal-preview](../../packages/server/src/http/goal-preview.test.ts)、[goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、主控建单请求回放 |
| T08 · R06 | 修订与旧批准 | 离线通过 | 暂停后修订发布要求，原合并及发布批准失效。明确禁令优先于后续问句和引文，其他任务的要求不能暂停被引用单。 | [order-boundaries](../../packages/core/test/order-boundaries.test.ts)、[goal-parity](../../packages/server/src/bus/goal-parity.test.ts)、[goalStop](../../packages/web/src/pages/dots/goalStop.test.ts)、[managed-stop-message](../../packages/core/test/managed-stop-message.test.ts)、[stop-intent](../../packages/contracts/test/stop-intent.test.ts)、[transport](../../packages/server/src/messaging/transport.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts)、单项暂停浏览器 |
| T09 · R06 | 暂停后重启撤权 | 离线通过 | 暂停后重启再撤权，旧操作与启动被拒。旧隔离会话不能停新版本，已暂停再请求不新建版本。 | [managed-context / runtime](../../packages/server/src/managed-context/runtime.test.ts)、[goalStop](../../packages/web/src/pages/dots/goalStop.test.ts)、[managed-stop-message](../../packages/core/test/managed-stop-message.test.ts)、joint、单项暂停浏览器 |
| T10 · R07 | 失败优先于自报成功 | 离线通过 | 自报成功仍须匹配本版平台检查。汇总标记冲突，旧通过记录不能放行。 假模型回放检查失败、连续追问和改版后重验。 | [managed-steps](../../packages/core/test/managed-steps.test.ts)、[supervisor](../../packages/server/src/agents/supervisor.test.ts)、[task-coordination](../../packages/contracts/test/task-coordination.test.ts)、[chief-tools](../../packages/server/src/managed-context/chief-tools.test.ts)、[continuity-runtime](../../packages/server/src/managed-context/continuity-runtime.test.ts) |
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
| T25 · R09 | 筛选与去重 | 离线通过 | 按目标与负责人筛选，重连和事件重放不重复累计、通知或显示有效按钮。 另验主控分页计数、跨页更新和缓存隔离。 | [notifier](../../packages/web/src/lib/notifier.test.ts)、[scopeDraft](../../packages/web/src/pages/work-orders/scopeDraft.test.ts)、[work-order-board](../../packages/server/src/store/work-order-board.test.ts)、[work-order-board](../../packages/web/src/api/work-order-board.test.ts) |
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
| T39 · R14、R16 | 三端操作一致性 | 离线通过 | 三端分别回放建单、暂停、修订、恢复、查证据和取消。补查只改要求且保留检查规则及步骤。 两种私聊各与浏览器回放结构修订冲突。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[remote-revision](../../packages/server/src/managed-context/remote-revision.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts)、[task-window](../../packages/server/src/messaging/task-window.test.ts) |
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
| T55 · R18 | 权限边界 | 离线通过 | 额外字段、跨会话、远程来源及执行型 Agent 不能获得配置写权限。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、配置浏览器、配置联动 |
| T56 · R18 | 生效和恢复 | 离线通过 | 分别检查保存与生效。恢复继承再次审批，写后不一致时保护后续修改。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、配置浏览器、配置联动 |

## 独立审查与剩余边界

三位未参与开发的审查者分工核对协调与接续、远程与配置权限、列表与性能。首次审查发现两个边界问题和一个原有入口缺口。修正后重新跑全仓离线回归并打包，三人分别复核修改与证据，未发现阻断内部离线交付的问题。

1. 旧验收已通过、本轮执行或检查点收尾失败时，活跃任务会列出要重新核对的原验收项。已结束、已改派、来源不明或需要专用审批时，诊断不再提供不可用的通用重验入口。
2. 从任务列表一次登记多项工作时，可明确选择总 Dot 协调。额外的生产页面回放使用模拟提案和接口，核对两项工作的负责人、依赖、协调者和会话代次，未真实调用模型。
3. 主控分页搜索沿用浏览器的 Unicode 大小写规则，补测了德语和西里尔字母、翻页和计数。在 1,800 单中清除共享证据后，首张卡、后续页与旧按钮一并失效。还在隔离副本中分别只写入轮次记录或平台检查记录，两次都使有共享输入的旧分页失效，重新查询后能看到仍有效的任务。两次附加回放未计入全仓用例数。

未验证真实模型、真实盲评、Telegram 和 QQ 官方平台、独立 SSH 目标、原生 Linux 沙箱、实体手机、Windows 安装升级卸载或自启。公用机器人暂不实现。本页不构成发布签收。
