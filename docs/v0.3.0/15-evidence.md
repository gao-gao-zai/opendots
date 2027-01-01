# 15　v0.3.0 验收证据映射

[版本首页](README.md) · [验收计划](04-acceptance.md) · [S6 实测与恢复](14-s6.md)

本表逐项对照 A01–A48 和 X01–X12。S6 冻结代码、采集范围及结果见 [14 页](14-s6.md)。早期方案和阶段证据见 [S0/S1](06-s01.md)、[S2](08-s2.md)、[S3](09-s3.md)、[S4](10-s4.md)、[意图接续](11-intent.md) 和 [S5](12-s5.md)。测试数按用例计算，场景按用户目标判断。

**如何读表**　「离线单链」表示一个受控流程按顺序跑到所述结果。「拆项」表示多条测试分别覆盖条件。「部分」和「缺口」标出尚无直接证据的要求。离线使用合成数据、模拟模型、模拟执行器或回环环境。含有 native 或真实 Agent 字样的用例也以实际执行环境为准。

## 单项 A01–A48

| 编号 | 已有证据和可核对行为 | 判定与未覆盖范围 |
| --- | --- | --- |
| A01 | [路由开发测试](../../scripts/evaluation/s01-routing.test.ts)、[私网/私聊入口](../../packages/server/src/console/gateway.test.ts)、[生产页面](../../packages/web/scripts/dist-smoke.mjs)覆盖零单、无关单、多候选下可问。私网及页面另测列表故障。见 [S1](06-s01.md)。 | 拆项。四入口采用不同层级替身，不能把 600 次观察当 600 条独立题，也未证明各入口所有故障组合。 |
| A02 | [路由测试](../../scripts/evaluation/s01-routing.test.ts)、[停止反例](../../packages/contracts/test/stop-intent.test.ts)覆盖创作、引文、假设、普通问题不进入业务动作。 | 离线规则样本。不等于真实模型任意口语零误判。[旧题差异](06-s01.md)保留。 |
| A03 | [主控问答](../../packages/testkit/test/owner-dialogue.test.ts)、[设置帮助](../../packages/web/src/pages/settings/MainConsoleSettingsHelp.test.tsx)、[问答实现](../../packages/server/src/http/dialogue.ts)覆盖本地帮助独立可用，无工具 API 通道与费用确认。 | 拆项。外部大脑不能保证无工具时不直接放行。原生执行约束未实机验证。 |
| A04 | [问答集成](../../packages/testkit/test/owner-dialogue.test.ts)、[页面冒烟](../../packages/web/scripts/dist-smoke.mjs)覆盖显式引用与来源、移除引用恢复普通草稿。[接续集成](../../packages/testkit/test/owner-intent-guidance.test.ts)补充最近问答上下文。 | 拆项。来源限当前合格回执，不代表全历史正文可引用。 |
| A05 | [计划集成](../../packages/testkit/test/conversation-plans.test.ts)、[页面冒烟](../../packages/web/scripts/dist-smoke.mjs)覆盖歧义保留原句，选项目后仅补全唯一合格下级选项，不派发。 | 部分。已测同名项目及任务指代，不覆盖任意同名对象。 |
| A06 | [任务事实](../../packages/core/test/goals.test.ts)、[活动接口](../../packages/server/src/http/activity.s4.test.ts)、[私聊旧卡](../../packages/server/src/messaging/s4-service.test.ts)覆盖暂停/结束事实只读，旧版引用须重新核对，不据旧卡恢复执行。 | 拆项。正式平台消息与界面实际可见另验。 |
| A07 | [计划集成](../../packages/testkit/test/conversation-plans.test.ts)的 X02、[计划内容](../../packages/server/src/http/plan-content.test.ts)、[模型建议接续](../../packages/testkit/test/owner-intent-guidance.test.ts)覆盖选择方案、约束保留、放弃零派发。 | 离线单链并有反例。模拟回复预先给定，不证明真实模型拆分质量。 |
| A08 | [计划集成](../../packages/testkit/test/conversation-plans.test.ts)、[核心事务](../../packages/core/test/s2-transaction.test.ts)覆盖仅存/拒绝零动作、选项批准、并发重放、重启后不新增。S3 增加同批 1–16 项。 | 离线链路。新计划限主控本人、本机固定项目只读检查，其他入口不借此获权。 |
| A09 | [17 项链](../../packages/testkit/test/conversation-plans.test.ts)、[内容测试](../../packages/server/src/http/plan-content.test.ts)、[回执](../../packages/testkit/test/plan-receipts.test.ts)覆盖保留第 17 项、分批批准、原任务可查。 | 拆项。最多 64 项，超限明确提示。“旧链接可查”受来源、权限和清除状态限制。 |
| A10 | [计划集成](../../packages/testkit/test/conversation-plans.test.ts)、[问答队列](../../packages/server/src/http/s3-dialogue-lanes.test.ts)覆盖两模拟 Agent 工作时另问、排队/撤回与独立停止。 | 离线单链。真实执行器负载下的响应时间未由此证明。 |
| A11 | [指名失效](../../packages/testkit/test/conversation-plans.test.ts)、[资格筛选](../../packages/server/src/execution-selection/select.test.ts)覆盖归档、无此人、执行器不合格不替换默认人。 | 拆项。不能推定跨机器真实探测已通过。 |
| A12 | [改派与独立项](../../packages/testkit/test/conversation-plans.test.ts)、[迟到报告/项目与资料分离](../../packages/core/test/goals.test.ts)覆盖未发后继失效，晚报留在原单，独立项继续。 | 拆项。尚非真实写文件执行器下的完整接管演练。 |
| A13 | [计划集成](../../packages/testkit/test/conversation-plans.test.ts)覆盖前置须本人验收、证据有效、费用结清，才能推进本次批准的后继。未选项不启动。 | 离线单链。版本、权限、期限在出队及发出前复核。 |
| A14 | [失败事实](../../packages/contracts/test/task-failure-review.test.ts)、[调查修订事务](../../packages/core/test/investigation-review.s3.test.ts)、[失败面板](../../packages/web/src/pages/work-orders/FailureReview.s3.test.tsx)覆盖自动准备原因、未知、修订与费用影响。 | 拆项。模型能否正确诊断根因仍未实测。 |
| A15 | [失败事实](../../packages/contracts/test/task-failure-review.test.ts)、[工作流权限](../../packages/core/test/workflow.test.ts)、[返工发出前复核](../../packages/server/src/agents/supervisor.test.ts)覆盖无新事实、已消费批准、重复失败不得追加付费。 | 拆项。无新增自主返工权，原受管入口限制保留。 |
| A16 | [计划事务](../../packages/core/test/s2-transaction.test.ts)、[工作流权限](../../packages/core/test/workflow.test.ts)、[远端入口](../../packages/server/src/console/gateway.test.ts)覆盖动作、范围、账户、版本及次数分别绑定，不能扩大到新写区或收件人。 | 拆项。各入口不同授权类型不能合并成一个通用批准。 |
| A17 | [私聊 S4](../../packages/server/src/messaging/s4-service.test.ts)、[核心审批](../../packages/core/test/approval-review.test.ts)、[证据控制](../../packages/core/test/source-evidence.s3.test.ts)覆盖普通“同意”仅定位、旧卡/旧绑定/非本人及 Agent 不得替批。 | 拆项。转发和身份判断使用合成平台字段，官方身份链路未验。 |
| A18 | [主控并发](../../packages/testkit/test/conversation-plans.test.ts)、[四入口网关](../../packages/server/src/console/gateway.test.ts)、[私聊 S4](../../packages/server/src/messaging/s4-service.test.ts)覆盖同 ID 异参、重复业务、跨端竞争拒旧决定或只处理一次。 | 拆项。共享数据库/命令队列验证，未做四个真实客户端同时抢答。 |
| A19 | [停止语义](../../packages/contracts/test/stop-intent.test.ts)、[受管停止消息](../../packages/core/test/managed-stop-message.test.ts)、[页面冒烟](../../packages/web/scripts/dist-smoke.mjs)覆盖独立前置/后置禁令先停，引文与条件材料不触发。 | 拆项。限列出的规则样本，复杂自然语言仍可能未识别。 |
| A20 | [受管停止](../../packages/core/test/managed-stop-message.test.ts)、[双窗口停止](../../packages/testkit/test/owner-stop.test.ts)、[计划重启/撤权](../../packages/testkit/test/conversation-plans.test.ts)覆盖受理不冒充进程已停，旧版不启动新动作。 | 拆项。真实原生进程树终止、独立 SSH 故障及所有竞态交错尚未实测。 |
| A21 | [单项/目标](../../packages/core/test/goals.test.ts)、[全局暂停](../../packages/core/test/m6-c2-platform-pause.test.ts)、[关注接口](../../packages/server/src/http/watches.test.ts)、[生产页面](../../packages/web/scripts/dist-smoke.mjs)覆盖各类暂停有独立控制和范围。 | 拆项。未发现一个流程同时核对五种暂停的全量在途影响，不能把开关或受理视为已经停止。 |
| A22 | [来源证据](../../packages/core/test/source-evidence.s3.test.ts)、[目标/摘要](../../packages/core/test/goals.test.ts)、[S3 记录](09-s3.md)覆盖摘要草案、编辑、独立批准、撤销使旧预览失效。 | 拆项。最少摘要来自结构化事实，实际收件平台披露另验。 |
| A23 | [判定与版本](../../packages/core/test/goals.test.ts)、[独立审查与树版本](../../packages/core/test/workflow.test.ts)覆盖失败不被自报通过覆盖，新增写入使旧检查点失效。 | 拆项。未让真实执行器写入后重新独立审查。 |
| A24 | [混合交付](../../packages/core/test/goals.test.ts)、[失效传播](../../packages/core/test/source-evidence.s3.test.ts)、[活动接口](../../packages/server/src/http/activity.s4.test.ts)覆盖费用待核对、部分交付、证据清除保留原判定但不计当前通过。 | 拆项。未找到一条同时包含计划列出的全部五类结果的完整界面链路。 |
| A25 | [四入口路由](../../scripts/evaluation/s01-routing.test.ts)、[网关](../../packages/server/src/console/gateway.test.ts)、[远程建议](../../packages/server/src/console/intent-suggestion.test.ts)覆盖普通解释/帮助进入问答或说明真实能力缺项。 | 拆项。私聊是替身，未调用模型检验答案质量或接入官方平台。 |
| A26 | [跨端网关](../../packages/server/src/console/gateway.test.ts) C49、[私网整答恢复](../../packages/server/src/console/answer-recovery.s4.test.ts)、[S4](10-s4.md)覆盖临时窗口、单次副本、接续及清除/撤权/重启不复活正文。 | 拆项。各模式保留期限不同。原设备内存整答最多 15 分钟，重启不可恢复，跨设备时不能复用凭据。 |
| A27 | [私聊 S4](../../packages/server/src/messaging/s4-service.test.ts)、[网关设备权限](../../packages/server/src/console/gateway.test.ts)覆盖旧绑定、旧话题、设备撤销无权操作。文本/按钮后备和审批回主控。 | 拆项。真实设备密钥、官方消息送达与本人看到未验。 |
| A28 | [活动接口](../../packages/server/src/http/activity.s4.test.ts)、[私聊 S4](../../packages/server/src/messaging/s4-service.test.ts)、[Web 活动](../../packages/web/src/pages/activity/activity.s4.test.ts)覆盖同一原请求合并、竞争后重读、旧决定不再办。 | 部分。S4 明示未跑完整浏览器审批提交与其他端实时同步。 |
| A29 | [活动权限/分页](../../packages/server/src/http/activity.s4.test.ts)、[页面恢复](../../packages/server/src/console/page-activity.s4.test.ts)、[Web API 状态](../../packages/web/src/api/activity.s4.test.ts)覆盖断线只读、补读、无权片段不展示，游标变化重查。 | 拆项。不同入口授权/分页窗口造成计数差别。真实网络抖动与全端最终一致另验。 |
| A30 | [生产页面](../../packages/web/scripts/dist-smoke.mjs)、[私网页面](../../packages/server/src/console/page-activity.s4.test.ts)、[S4 限制](10-s4.md)覆盖390 像素、焦点、草稿隔离、模拟组合键/刷新与停止入口。 | 部分/实机缺口。实际读屏器、手机、真实中文输入法与活动刷新并发未验，不能列“可访问性全通过”。 |
| A31 | [设置帮助](../../packages/web/src/pages/settings/MainConsoleSettingsHelp.test.tsx)、[配置服务](../../packages/server/src/config-changes/service.test.ts)、[页面冒烟](../../packages/web/scripts/dist-smoke.mjs)覆盖别名到具体表单，无任务也能看说明和预览。 | 离线拆项。自然语言无法唯一形成草案时仍需原表单。 |
| A32 | [配置服务](../../packages/server/src/config-changes/service.test.ts)覆盖否定/错误目标/旧差异/无批准不写。批准后读回，恢复重新批准，敏感值不入普通草案。 | 离线服务及页面联测。不等于用户真实配置写入/恢复已验。 |
| A33 | [驱动探测](../../packages/adapter-codex/src/probe.test.ts)、[设置帮助](../../packages/web/src/pages/settings/MainConsoleSettingsHelp.test.tsx)覆盖缺程序、旧路径、版本不可读、未登录和权限不足分诊断。 | 拆项。没有实际安装 CLI 或调整用户 PATH。 |
| A34 | [额度服务](../../packages/server/src/quotas/service.test.ts)、[资格筛选](../../packages/server/src/execution-selection/select.test.ts)、[Web 额度](../../packages/web/src/api/quotas.test.ts) 和 [MCP 与 REST](../../packages/testkit/test/s134-mcp-endpoint.test.ts) 覆盖账号、窗口、新鲜度、零和未知样本。 | 拆项。只读 MCP 与 REST 有一致性断言，设置页与 Dot 的同步展示尚未在同一会话逐字段核对。上游读数另验。 |
| A35 | [资格筛选](../../packages/server/src/execution-selection/select.test.ts)、[核心事务](../../packages/core/test/s2-transaction.test.ts)、[驱动配置](../../packages/adapter-codex/src/driver.test.ts)覆盖硬预算、隔离能力、账户/模型变化优先于额度。 | 离线反例。原生沙箱和上游硬限额未验，不能证明的硬上限直接拒绝。 |
| A36 | [预算竞争](../../packages/server/src/bus/s6-budget-concurrency.test.ts) 以两种批量和两种提交次序竞争最后 1 美元。[费用链路](../../packages/testkit/test/managed-spend.test.ts)和[重置后选取](../../packages/server/src/execution-selection/select.test.ts)覆盖未知费用与过期样本。 | 离线。重复提交、重开、重建和新命令重试后仅有一份预留、一个 Agent 和一个待办动作。没有实际扣费。 |
| A37 | [关注引擎](../../packages/server/src/watches/engine.test.ts)、[额度关注](../../packages/server/src/quotas/watch.test.ts)覆盖持续低位一次提醒，只有新鲜恢复才重新置备。过期/重置/换号不推断恢复。 | 离线确定性。只推主控本地提醒，QQ 和 Telegram 实际通知未验。 |
| A38 | [月度演练](../../packages/server/src/watches/month.test.ts)、[调度引擎](../../packages/server/src/watches/engine.test.ts)覆盖30 个计划日、停查、两次重开/重建、时区和夏令时、积压合并并保留缺口。 | 离线单链加时区拆项。使用虚拟时钟，未在真实时间内连续运行 30 天。 |
| A39 | [关注接口](../../packages/server/src/http/watches.test.ts)、[额度来源](../../packages/server/src/quotas/watch.test.ts)、[引擎](../../packages/server/src/watches/engine.test.ts)覆盖暂停/删除/撤权前核对、无 CLI/上游刷新/模型调用接口。 | 离线拆项。虚拟时钟下 256 项同时到期，实际每分钟吞吐未测。 |
| A40 | [经验服务](../../packages/server/src/experience/service.test.ts)、[问答经验](../../packages/server/src/http/dialogue-experience.test.ts)覆盖保存后同范围入上下文，未确认草案不入模，拒绝仍保留本次禁令。 | 离线链路。经验仅注入本人主控无工具问答，不注入外部 Agent 或机器人。 |
| A41 | [经验范围](../../packages/server/src/experience/service.test.ts)、[问答范围](../../packages/server/src/http/dialogue-experience.test.ts)覆盖同名项目、路径/机器/身份/版本变化、压缩与新会话分别核权。 | 离线拆项。模型摘要本身不能证明权限或补齐缺失事实。 |
| A42 | [清除与重启](../../packages/server/src/experience/service.test.ts)、[问答/计划失效](../../packages/server/src/http/dialogue-experience.test.ts)、[活动清除](../../packages/server/src/http/activity.s4.test.ts)覆盖旧引用、历史重放、迟到回答、派生计划不得复活。经验批准措辞不产生授权。 | 拆项。清除不撤回已送模型的输入、用户另存副本或备份。外部副本仍需各自清理。 |
| A43 | [临时错误退避](../../packages/testkit/test/s21-provider-errors.test.ts)、[Dot 运行](../../packages/server/src/dot/runtime.test.ts)、[资料运行器](../../packages/server/src/info/runner.test.ts)及[发送边界](../../packages/server/src/agents/supervisor.test.ts)覆盖有限退避、停止和发送状态判断。 | 部分。普通调用耗尽重试会进入 error 或 failed。缺少在同一受管调用中证明明确未发、等待时能停止、超时转待核实的完整序列。 |
| A44 | [未知发送重启链](../../packages/testkit/test/conversation-plans.test.ts)、[修复](../../packages/core/test/managed-repair.test.ts)、[执行](../../packages/core/test/managed-execution.test.ts)、[工作流](../../packages/core/test/workflow.test.ts)和[预留](../../packages/core/test/s2-transaction.test.ts)覆盖避免重发、干净检查点、费用未明与晚报。 | 部分。各分支有证据，尚缺同一入口逐一核对明确未发、已完成、部分完成或已停止、仍不确定的依据、解锁条件和残余费用。 |
| A45 | [重启计划](../../packages/testkit/test/conversation-plans.test.ts)、[执行机断线](../../packages/server/src/executor/executor-machine.test.ts)、[问答关停](../../packages/server/src/http/s3-dialogue-quiesce.test.ts)、[私网恢复](../../packages/server/src/console/answer-recovery.s4.test.ts)覆盖关闭页不等于停进程，恢复不复活正文。 | 拆项。正常关停、模拟崩溃和模拟断线不同。实际断电、独立 SSH 与晚账恢复另验。 |
| A46 | [S1 历史基线](06-s01.md)、[活动万单切片](../../packages/server/src/http/activity.s4.test.ts)、[负载脚本](../../packages/server/scripts/c40-app-load-bench.mjs)、[依赖链](../../packages/server/scripts/chain-order-bench.mjs)、[集中到期](../../packages/server/scripts/watchdog-active-load-bench.mjs)。 | 分档数据见 [S6 性能](14-s6.md)。首屏、本地收件、私聊短号与暂停按场景单列。受理后实际进程退出、官方渠道送达与手机绘制仍需分测。 |
| A47 | [两版合成库升级](../../packages/server/scripts/upgrade-rehearsal.mjs)、[差异演练](../../packages/server/scripts/upgrade-delta-rehearsal.mjs)和[重启执行器](../../packages/server/src/executor/recovery-rehearsal.test.ts)。 | 离线。018 和 032 到 036，中断、重建两次、旧程序拒开、旧备份恢复。两份新库均保留新增执行和晚账。仅演练人工对账前的隔离恢复。 |
| A48 | [诊断正文隔离](../../packages/server/src/managed-context/chief-tools.test.ts)、[私网恢复审计](../../packages/server/src/console/answer-recovery.s4.test.ts)、[旧回执](../../packages/testkit/test/plan-receipts.test.ts)、[手册](13-evaluation-guide.md)和[包核验](14-s6.md)。 | 拆项。四包来源、版本、提交、依赖与校验值见报告。安装器仅做静态核对，真实 Windows 生命周期未验。 |

## 组合 X01–X12

| 编号 | 可复核的证据映射 | 当前结论与缺口 |
| --- | --- | --- |
| X01 | [S1 路由/页面](06-s01.md)、[配置服务](../../packages/server/src/config-changes/service.test.ts)、[普通问答接续](../../packages/testkit/test/owner-intent-guidance.test.ts)、[双 Agent 期间提问](../../packages/testkit/test/conversation-plans.test.ts)。 | 拆项。问答、改值预览、拒绝零写、后台独立问答均有证据。未找到从零单到全序列的一条完整端到端用例，不计整组通过。 |
| X02 | [同名 X02 集成用例](../../packages/testkit/test/conversation-plans.test.ts)覆盖讨论/引用第二案、只读与禁发布、同时批准、另问缓存，经 HTTP/总线/SQLite/模拟会话仅一次执行。S3 批量批准另列。 | 离线单链成立于主控本机只读路径。网络边界、模型文本与执行器均受控，真实模型与实机交办仍待验收。 |
| X03 | [S3 计划改派/独立项](../../packages/testkit/test/conversation-plans.test.ts)、[项目与资料分离及晚报](../../packages/core/test/goals.test.ts)、[禁令优先停止](../../packages/core/test/managed-stop-message.test.ts)。 | 拆项。独立交付、旧报告归属、停止权限已测。未真实代码写入后停写并核对文件差异，不能把只读检查等同代码修复。 |
| X04 | [A22/X04 来源反例](../../packages/core/test/source-evidence.s3.test.ts)、[摘要/依赖失效](../../packages/core/test/goals.test.ts)、[S3](09-s3.md)。 | 部分单链，撤下后旧交接预览不能产生副本/执行、失效沿依赖传播。未以两个真实端重演整个顺序，也未核验实际消息撤回。 |
| X05 | [四入口网关](../../packages/server/src/console/gateway.test.ts)、[私聊 S4](../../packages/server/src/messaging/s4-service.test.ts)、[S4](10-s4.md)覆盖两私聊建资料任务、主控/私网竞争暂停、另一私聊读新版本、旧卡与设备撤销。 | 拆项。旧授权不继承。该实测序列与“私聊草案→主控改范围→旧版批准→QQ 重绑”不完全相同。主控对话计划仍限原会话，不承诺跨端批准新计划。 |
| X06 | [C49 网关组合](../../packages/server/src/console/gateway.test.ts)、[私网恢复](../../packages/server/src/console/answer-recovery.s4.test.ts)、[私聊引用](../../packages/server/src/messaging/s4-service.test.ts)。 | 拆项/受控组合，两平台参数化、临时副本/接续/来源清除有证据。未找到精确含“暂停卡起点、双向接续、清除、回查原工作”全部步骤的同一条实测链。 |
| X07 | [未知发送重启核账](../../packages/testkit/test/conversation-plans.test.ts)、[晚到费用](../../packages/testkit/test/managed-spend.test.ts)、[执行机隔离](../../packages/server/src/agents/supervisor.test.ts)、[机器队列](../../packages/server/src/executor/executor-machine.test.ts)。 | 拆项。单发、迟到结果、原轮结算、无回落本机分别有证据。未做独立执行机断线到恢复的完整实机链。[S6](14-s6.md)只能补实际演练覆盖的条件。 |
| X08 | [额度服务](../../packages/server/src/quotas/service.test.ts)、[资格筛选](../../packages/server/src/execution-selection/select.test.ts)、[额度关注](../../packages/server/src/quotas/watch.test.ts)、[核心事务](../../packages/core/test/s2-transaction.test.ts)。 | 拆项。共享去重、窗口不相加、过重置无样本不推断恢复、换账户失效。未将完整序列在双 Dot 真实平台运行。额度和费用不能互代。 |
| X09 | [工作流一次授权](../../packages/core/test/workflow.test.ts)、[失败事实与新事实要求](../../packages/contracts/test/task-failure-review.test.ts)、[调查修订](../../packages/core/test/investigation-review.s3.test.ts)。 | 拆项。旧批准不复用、分析不启动执行、失败不变通过。未找到整条“再失败→请求复核→只提交分析”统一交互链，不能借模拟事实说明模型会正确分析。 |
| X10 | [30 天状态回放](../../packages/server/src/store/continuity-soak.test.ts)、[隔离和清除](../../packages/testkit/test/managed-isolation.test.ts)、[问答清除](../../packages/server/src/http/dialogue-experience.test.ts)、[依赖失效](../../packages/core/test/source-evidence.s3.test.ts)和[浏览器重开](../../packages/web/scripts/S6-performance.md)。 | 拆项。已单跑一万单、三次重开、两次重建、大消息输入和历史资源计数。尚未把压缩、跨单依赖、清除来源与新问串成同一条 30 天链，无法据此排除长期内存增长。 |
| X11 | [活动万单取消](../../packages/server/src/http/activity.s4.test.ts)、[S3 轮转](09-s3.md)、[页面窄屏/草稿](../../packages/web/scripts/dist-smoke.mjs)、[暂停恢复](../../packages/server/src/console/page-activity.s4.test.ts)。 | 拆项。长筛选与 100 次暂停已交错运行，另测取消、窄屏与草稿。尚未把万单无结果、集中回报、输入、整目标暂停和断线补读串成单链。 |
| X12 | [历史升级中断/独立备份](../../packages/server/scripts/upgrade-rehearsal.mjs)、[新增事实差异演练](../../packages/server/scripts/upgrade-delta-rehearsal.mjs)、[S6 回执](14-s6.md)。 | 合成演练。每条基线均有一次新增执行、一笔晚账和四项未决，回退后旧快照未重复执行。差异清单禁止恢复派发。生产环境全面封锁、逐项对账和重新放行仍需人工处置。 |

## 放行边界与后续核对

1. 原生沙箱 S18 整文件未采集。条件跳过、整组跳过和历史对照见 [S6](14-s6.md)。SSH 的五项仅使用回环。T24 关闭。
2. A28 的浏览器跨端同步、A30 的辅助技术、A43 和 A44 的完整恢复序列以及 X10 和 X11 的跨模块组合仍需补证。
3. C78 和 I14 仅是已有开发集路由评分。未启用真实模型盲评，也未用留出集调参。
4. 以上为逐项证据清单。内部验收、实机验收和发布决定分开记录。
