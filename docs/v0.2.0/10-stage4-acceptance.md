# 10　第四阶段统一离线验收

[版本目标](README.md) · [53 个原始场景](04-acceptance.md) · [上一轮结论](09-stage3-acceptance.md) · [操作指南](08-private-access.md)

**本轮结论**　基于同一源码提交 `ce5eaf58b9355028d5c08ca607e6c11f81c0a087`，对照版本为 `v0.1.0-rc.1`（`3b9187a6`）。本轮确认 52 项离线通过，1 项保持关闭。第三阶段的 18 项分项证据和 3 项远程能力限制均按原判据重新检查。

- 离线通过表示关键行为已由对应测试或补充演练验证。下表区分模拟事件、回环服务、真实代码和仍需实测的环节。各项可以由多个用例共同覆盖。验收的隔离范围是 OpenDots 管理的命令、执行及读取入口，不保证同一 Git 仓库内任意进程之间的系统级隔离。
- T24 属于 P1。真实盲评尚未安排，仍须本人确认分派。仅验证预演、拒绝及关闭路径。
- 私用入口以已获准的日常操作为限。总 Dot 的恢复核验、专用工作流及修改平台检查规则仍需主控。高风险操作无法独立验证时停止。QQ 关闭主动推送，超出窗口后由本人重新查询。两平台均未接入真实账户。

### 与第三阶段相比

- 之前有 18 项分别验证了各个环节。本轮补做组合演练，涉及 T01、T05、T08、T13、T16、T17、T18、T20、T23、T25、T30、T31、T34、T35、T44、T47、T48、T51。表中标明了哪些使用模拟输入、哪些经过实际代码路径。
- 三项远程差异涉及 T39、T43、T46。三端均新增普通步骤核对和人工验收，符合条件的私聊申请可转交可信设备独立验证。QQ 可在原授权、原修订和有效时限内用终态结束已有流。
- 保留上轮的 31 项离线通过结论，复核了本轮相同源码上的回归记录。T24 继续关闭。

## 1　场景与证据

| 场景和需求 | 核对项 | 结论 | 核对结果与边界 | 主要回归文件 |
| --- | --- | --- | --- | --- |
| T01 · R01、R10 | 迁移与无项目职责 | 离线通过 | 旧库中的两位项目助手及一位归档助手迁移后两次重建，身份、权限、会话与归属均不变。另从空库只建电脑助手，核对没有项目，也不能在未授权时开电脑任务。 | [testkit / goals](../../packages/testkit/test/goals.test.ts)、[migration-020-021](../../packages/server/src/db/migration-020-021.test.ts)、[core / goals](../../packages/core/test/goals.test.ts)、[goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[s169-host-agent](../../packages/testkit/test/s169-host-agent.test.ts) |
| T02 · R02 | 日常查询 | 离线通过 | 只有打包记录时明确未查到发布依据，查询使用本地记录。多目标先选择，缺少证据不推断。 | [goalIntake](../../packages/web/src/pages/dots/goalIntake.test.ts)、[goal-tools](../../packages/server/src/managed-context/goal-tools.test.ts) |
| T03 · R02、R04 | 总管与直达 | 离线通过 | 同一修复分别从两个入口建单并重放，各保留一单及相同验收条件。初次选定同项目工作区保留提议和禁止事项，直达不经总管重派。 | [goalIntake](../../packages/web/src/pages/dots/goalIntake.test.ts)、[goal-parity](../../packages/server/src/bus/goal-parity.test.ts)、[testkit / goals](../../packages/testkit/test/goals.test.ts)、[scopeDraft](../../packages/web/src/pages/work-orders/scopeDraft.test.ts) |
| T04 · R03 | 同名项目 | 离线通过 | 同名项目以机器和工作区区分。缺范围不能确认，目标身份改变后不执行旧建议。 | [goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[goalRouting](../../packages/web/src/pages/work-orders/goalRouting.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts) |
| T05 · R03、R08 | 错误范围 | 离线通过 | 同一负责人下，将 A 单指向 B 工作区，漏填或伪填单号，覆盖创建、接管、接续、信息搜集和合并。目录批准时核对本机实际路径，分支起点与合并两端再对照实际 Git 签出目录。拒绝时不返回 B 材料，无额外执行或写锁残留。匹配的原单仍可使用自己的工作区。 | [order-boundaries](../../packages/core/test/order-boundaries.test.ts)、[order-info-requests](../../packages/core/test/order-info-requests.test.ts)、[testkit / goals](../../packages/testkit/test/goals.test.ts)、[order-checkouts](../../packages/server/src/git/order-checkouts.test.ts)、[worktree](../../packages/server/src/git/worktree.test.ts)、[local](../../packages/server/src/info/local/local.test.ts)、[runner](../../packages/server/src/info/runner.test.ts)、[read-tools-e2](../../packages/server/src/dot/read-tools-e2.test.ts)、[core / goals](../../packages/core/test/goals.test.ts)、[managed-execution](../../packages/core/test/managed-execution.test.ts)、[goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts) |
| T06 · R03、R05 | 无资格候选 | 离线通过 | 负责人归档、模型失效、驱动权限过宽或机器不可用时不改用其他执行器。手动登记与实际执行资格分开检查。 | [goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[goal-routing](../../packages/core/test/goal-routing.test.ts)、[goal-coordination](../../packages/core/test/goal-coordination.test.ts) |
| T07 · R04 | 依赖与写入 | 离线通过 | 循环、缺失前置项、检查失败会阻止相应执行。独立步骤仍能交付，写入受工作区锁约束。 | [managed-steps](../../packages/core/test/managed-steps.test.ts)、[core / goals](../../packages/core/test/goals.test.ts)、[managed-execution](../../packages/core/test/managed-execution.test.ts) |
| T08 · R06 | 修订与旧批准 | 离线通过 | 同一目标的合并排队、发布派发待批，整体暂停后把发布项改为只打包。旧派发批准及合并预览均失效。已发出的合并仍须对账。回放的是业务命令，没有执行发布。 | [order-boundaries](../../packages/core/test/order-boundaries.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts)、[goal-parity](../../packages/server/src/bus/goal-parity.test.ts)、[managed-execution](../../packages/core/test/managed-execution.test.ts)、[core / goals](../../packages/core/test/goals.test.ts)、[goalIntent](../../packages/web/src/pages/dots/goalIntent.test.ts)、[goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts) |
| T09 · R06 | 暂停后重启撤权 | 离线通过 | 暂停后模拟崩溃重启，再撤销项目。旧恢复及新旧版本派发均被拒绝，执行轮次为零。另测在途模型请求撤权。 | [managed-repair](../../packages/core/test/managed-repair.test.ts)、[core / goals](../../packages/core/test/goals.test.ts)、[managed-context / runtime](../../packages/server/src/managed-context/runtime.test.ts)、[s161-platform-pause](../../packages/testkit/test/s161-platform-pause.test.ts) |
| T10 · R07 | 失败优先于自报成功 | 离线通过 | 只认可当前提交的有效平台证据，失败和旧报告不得放开下游。 | [managed-steps](../../packages/core/test/managed-steps.test.ts)、[goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[supervisor](../../packages/server/src/agents/supervisor.test.ts) |
| T11 · R07 | 暂缓与移出范围 | 离线通过 | 暂缓证据保持未检查，显式修订后记录移出原因，不能直接把必需项改为不适用。 | [managed-steps](../../packages/core/test/managed-steps.test.ts)、[goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts) |
| T12 · R05、R07 | 一次返工 | 离线通过 | 无授权不重试。已授权仅一次，环境变化、原结果不明或重启时不追加。改派后拆为多个执行步骤再恢复单项也不能重置次数。 | [managed-repair](../../packages/core/test/managed-repair.test.ts)、[supervisor](../../packages/server/src/agents/supervisor.test.ts) |
| T13 · R05、R06 | 重复请求与未知结果 | 离线通过 | 主控付费预览缺少请求编号时拒绝。相同编号并发重试只请求一次。回执自写入起三分钟内有效。服务重启不重新计时，原网页会话按原参数读回已保存的结果。跨会话、改参、密文损坏、候选失效、撤销、清除和过期时不交付旧回复。结果未知时不重发。 | [testkit / goals](../../packages/testkit/test/goals.test.ts)、[goal-extend](../../packages/server/src/bus/goal-extend.test.ts)、[managed-repair](../../packages/core/test/managed-repair.test.ts)、[managed-spend](../../packages/testkit/test/managed-spend.test.ts)、[owner-stop](../../packages/testkit/test/owner-stop.test.ts)、[goalIntake](../../packages/web/src/pages/dots/goalIntake.test.ts) |
| T14 · R05 | 共享上限 | 离线通过 | 两项各预留 1 美元并发竞争同一美元，只接受一项。预留占满后极小金额的新申请也被拒绝，原许可仍可启动。补账前连续两次重启均无新轮次，账单 0.15 美元只计一次。 | [managed-execution](../../packages/core/test/managed-execution.test.ts)、[managed-spend](../../packages/testkit/test/managed-spend.test.ts)、[reported-spend-restart](../../packages/testkit/test/reported-spend-restart.test.ts) |
| T15 · R06 | 部分交付 | 离线通过 | 取消只影响有关任务和依赖，独立成果保留。未确认轮次在分项摘要中显示待核实。 | [goal-coordination](../../packages/core/test/goal-coordination.test.ts)、[core / goals](../../packages/core/test/goals.test.ts) |
| T16 · R08 | 迟到与会话隔离 | 离线通过 | B 已生成摘要且另一次请求仍在途时，A 的报告和定时唤醒到达。模拟中断重启，B 标记原请求结果未知。核对模型输入、摘要、工具、状态板、通知和模拟驱动恢复材料，未发现 A 标记。 | [managed-isolation](../../packages/testkit/test/managed-isolation.test.ts)、[core / goals](../../packages/core/test/goals.test.ts)、[managed-context / runtime](../../packages/server/src/managed-context/runtime.test.ts) |
| T17 · R08 | 记录可见性 | 离线通过 | 同库核对跨单编号、历史、搜索、软删除、转发、父单、状态流、旧令牌和旧工具。受限入口不能读取其他范围的标题、正文和路径，历史读取也核对会话身份。 | [managed-isolation](../../packages/testkit/test/managed-isolation.test.ts)、[managed-context / runtime](../../packages/server/src/managed-context/runtime.test.ts)、[goalIntent](../../packages/web/src/pages/dots/goalIntent.test.ts) |
| T18 · R08 | 共享、撤销和清除 | 离线通过 | 项目经验先确认共享再撤销，重新共享后由另一任务引用验收。紧急清除后核对原单、副本、事件及索引、受控 Git、摘要与证据。已清内容不能继续作验收依据。 | [managed-isolation](../../packages/testkit/test/managed-isolation.test.ts)、[managed-context / runtime](../../packages/server/src/managed-context/runtime.test.ts)、[s86-purge-leak-memory](../../packages/testkit/test/s86-purge-leak-memory.test.ts)、[purge-evidence](../../packages/server/src/secrets/purge-evidence.test.ts) |
| T19 · R10 | 升级与退回 | 离线通过 | RC1 生成的 v18 实例升级到 v24，重建两次。旧程序拒读升级库，从独立旧快照恢复。另测 v19 备份失败及重建中断。 | [migration-020-021](../../packages/server/src/db/migration-020-021.test.ts)、[s61-upgrade-from-m1](../../packages/testkit/test/s61-upgrade-from-m1.test.ts)、[testkit / goals](../../packages/testkit/test/goals.test.ts) |
| T20 · R09 | 旧窗口安全暂停 | 离线通过 | 两个独立配对的 360 像素窗口并发修订，分别收到 200 和 409，冲突端读回新版本。断流时旧窗口可暂停、不能恢复。另窗刷新恢复后，重连补读详情和列表。合成选字、回车及焦点返回均通过。 | [双窗口](../../packages/web/scripts/t20-browser.mjs)、[owner-stop](../../packages/testkit/test/owner-stop.test.ts)、[goal-parity](../../packages/server/src/bus/goal-parity.test.ts)、[goalIntake](../../packages/web/src/pages/dots/goalIntake.test.ts)、[console / page](../../packages/server/src/console/page.test.ts)、[Composer](../../packages/web/src/components/Composer.test.ts)、[core / goals](../../packages/core/test/goals.test.ts)、[purge-evidence](../../packages/server/src/secrets/purge-evidence.test.ts) |
| T21 · R02、R03、R08 | 机器人意图隔离 | 离线通过 | QQ 私聊查单可用，群事件被丢弃。另在 SQLite 建立开发机器人项目单，模型尝试发言及复用私聊受众都被拒绝。本人可在绑定私聊明确提问。 | [transport](../../packages/server/src/messaging/transport.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts)、[goalIntake](../../packages/web/src/pages/dots/goalIntake.test.ts)、[qq-development](../../packages/server/src/messaging/qq-development.test.ts) |
| T22 · R04、R08 | 上游变更 | 离线通过 | 撤销摘要或检查点变化后旧下游依据失效，无关项不受影响。仅依据已观察到的变化。 | [core / goals](../../packages/core/test/goals.test.ts)、[managed-execution](../../packages/core/test/managed-execution.test.ts)、[purge-evidence](../../packages/server/src/secrets/purge-evidence.test.ts) |
| T23 · R06、R10 | 旧工作交接 | 离线通过 | 旧单仍有未送消息和待批动作时拒单，核对交接与归档。关联改派不复制旧材料，消息仍交付原人。过期批准不能启动 Agent。拒绝或取消单据同时撤回该单的待批目录请求，旧批准不能登记工作区。 | [order-boundaries](../../packages/core/test/order-boundaries.test.ts)、[order-info-requests](../../packages/core/test/order-info-requests.test.ts)、[core / goals](../../packages/core/test/goals.test.ts)、[migration-020-021](../../packages/server/src/db/migration-020-021.test.ts)、[goal-coordination](../../packages/core/test/goal-coordination.test.ts) |
| T24 · R03、R05 | 低风险自动分派 | 关闭 | 只验证预演、拒绝高风险与人工确认。免确认分派保持关闭，待另行真实盲评。 | [goal-routing](../../packages/core/test/goal-routing.test.ts)、[goalComparison](../../packages/web/src/pages/work-orders/goalComparison.test.ts) |
| T25 · R09 | 筛选与去重 | 离线通过 | 两个模拟标签页分别使用独立缓存，重放相同事件并交接通知职责。筛选函数按负责人和目标核对返回的工单，未筛选的收件箱核对总数、单行和唯一批准按钮。决定后按钮消失。系统通知接口只调用一次。 | [notifier](../../packages/web/src/lib/notifier.test.ts)、[scopeDraft](../../packages/web/src/pages/work-orders/scopeDraft.test.ts)、[goalIntent](../../packages/web/src/pages/dots/goalIntent.test.ts) |
| T26 · R01、R02、R04 | 跨职责追加 | 离线通过 | 同意转交时保留原目标和开发单，拒绝、授权变化与旧会话不能执行追加。 | [goal-coordination](../../packages/core/test/goal-coordination.test.ts)、[goal-extend](../../packages/server/src/bus/goal-extend.test.ts) |
| T27 · R05、R07 | 双模型工作流 | 离线通过 | 工作流专用审批与单独验收保留，登录或账户变化需重审，不通过通用返工绕过。 | [workflow](../../packages/core/test/workflow.test.ts)、[managed-steps](../../packages/core/test/managed-steps.test.ts) |
| T28 · R06、R07、R08 | 清除证据 | 离线通过 | 清除后保留原判定和清除记录，当前不可复核，正文不再作新证据。 | [goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[core / goals](../../packages/core/test/goals.test.ts)、[purge-evidence](../../packages/server/src/secrets/purge-evidence.test.ts) |
| T29 · R11、R13 | 邀请与权限 | 离线通过 | 待配对、邀请过期、重复使用、只读越权与跨站请求均不能发起控制。 | [gateway](../../packages/server/src/console/gateway.test.ts) |
| T30 · R11、R12 | 指定执行目标 | 离线通过 | 手机选中与本机同名的服务器 A 项目，确认实际生成的执行记录只含 A 的工作区。两个设备看到相同来源、执行目标、版本、检查点和核对依据。执行器为模拟驱动。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[g2-wiring](../../packages/server/src/remote/g2-wiring.test.ts) |
| T31 · R11、R13 | 回执丢失与接续 | 离线通过 | 手机提交后丢失响应，重用原编号核对和重试。另一台获准设备可接续看任务与费用，不能读取手机自己的命令回执。最终仅一份工单、一次启动和一轮执行。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[console / page](../../packages/server/src/console/page.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts) |
| T32 · R12、R13 | SSH 失联 | 离线通过 | 模拟 SSH 断线保留写锁，机器身份变化不续用旧授权。回环 SSH 使用隔离临时服务，不代表真实目标验收。 | [m7-k4-link](../../packages/core/test/m7-k4-link.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts)、[m7-s1-local-sshd](../../packages/testkit/test/m7-s1-local-sshd.test.ts)、[g2-wiring](../../packages/server/src/remote/g2-wiring.test.ts) |
| T33 · R11、R13 | 同时操作 | 离线通过 | 同一决定仅生效一次，修订后原端或另一设备使用过期版本会失败。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts)、[owner-stop](../../packages/testkit/test/owner-stop.test.ts) |
| T34 · R11、R12、R13 | 撤销设备 | 离线通过 | 手机的一份提案含两个交付项，已有一项派发获批。撤销后直接调用出队许可检查，得到拒绝，另一项未用核验作废。旧端不能读快照、查回执、再提案或控制，另一设备仍可暂停，撤销留有记录。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[core / goals](../../packages/core/test/goals.test.ts)、[supervisor](../../packages/server/src/agents/supervisor.test.ts) |
| T35 · R12、R13 | 主控不可达 | 离线通过 | 分别模拟页面断网和主控入口不可用。停止请求未获确认，恢复后按原编号查询，仍显示未知。另核对模拟执行机失联、重连和费用。没有伪造停止回执或重复派发。未断开真实机器。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[console / page](../../packages/server/src/console/page.test.ts)、[managed-repair](../../packages/core/test/managed-repair.test.ts)、[m7-k4-link](../../packages/core/test/m7-k4-link.test.ts)、[g2-wiring](../../packages/server/src/remote/g2-wiring.test.ts) |
| T36 · R11、R13 | 关闭远程入口 | 离线通过 | 回环 HTTPS 测试隔离管理路由，关停后旧入口失效。本机管理权限不按设备授权传递。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[managed-context / runtime](../../packages/server/src/managed-context/runtime.test.ts) |
| T37 · R14 | 本人私聊 | 离线通过 | 陌生人、群聊、频道及转发不得操作。只有绑定的本人私聊能访问允许内容。 | [transport](../../packages/server/src/messaging/transport.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts) |
| T38 · R14 | 切换 Dot | 离线通过 | 默认与当前 Dot 分开，旧卡仍绑定原任务。撤权、解绑和旧按钮不可复用。 | [messaging / service](../../packages/server/src/messaging/service.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts) |
| T39 · R14、R16 | 三端操作一致性 | 离线通过 | 私网浏览器、Telegram、QQ 分别完成同一资料任务的建单、暂停、修订、恢复、查证据和取消。按授权另核对默认目标、专业 Dot 控制、普通分步和人工验收。专用工作流及修改具名规则仍在主控办理。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[console / page](../../packages/server/src/console/page.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts) |
| T43 · R14、R17 | 高风险再验证 | 离线通过 | 两平台本人私聊可直接批准符合条件的低风险任务。派发、步骤核对、人工验收及恢复专业 Dot 可经获准设备独立核验并回到原私聊。执行中不能提前验收。报告、检查或参数变化及验证过期均会使旧决定失效。总 Dot 恢复等仍由主控独立核验。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts) |
| T44 · R17 | 旧卡与重放 | 离线通过 | 回放转发、换身份、旧版、重复点击、撤权与重新绑定。设备通行密钥和原私聊对应的主控核验同时提交同一决定，只有一次成功和一条有效审计记录。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts)、[transport](../../packages/server/src/messaging/transport.test.ts) |
| T45 · R16 | 格式与长内容 | 离线通过 | 长代码、中文、跨片敏感文本先处理再分页。平台拒绝格式可降级，保留普通文本操作。 | [transport](../../packages/server/src/messaging/transport.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts) |
| T46 · R16 | 草稿与流结束 | 离线通过 | Telegram 草稿完成或草稿被拒后保留正式结果。QQ 依次用累计全文更新，同授权同版本的跟踪进度可用新终态收尾。超窗、撤权或送达未知后停发，授权有效时可查单。正文先完整脱敏再分帧。 | [messaging / service](../../packages/server/src/messaging/service.test.ts)、[transport](../../packages/server/src/messaging/transport.test.ts) |
| T47 · R16、R17 | 命令与按钮 | 离线通过 | 按当前选择和可执行状态提供命令及参数提示。缺必需的独立核验、没有合格的执行器或共享预算已用完时不推荐派发。慢操作不阻塞同批回调应答。歧义、过期、错身份和伪造按钮不得执行，文本保留原验证要求。平台固定菜单由平台控制。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[messaging / service](../../packages/server/src/messaging/service.test.ts)、[transport](../../packages/server/src/messaging/transport.test.ts) |
| T48 · R16 | 限流与送达 | 离线通过 | 重复事件不重复建单。限流、缺少被动回复依据、拒收、发送结果未知和终态抢先均有回放。迟到进度不覆盖终态，任务状态可重查。QQ 未开放主动推送。 | [messaging / service](../../packages/server/src/messaging/service.test.ts)、[transport](../../packages/server/src/messaging/transport.test.ts)、[console / page](../../packages/server/src/console/page.test.ts) |
| T49 · R16 | 纯文本扩展 | 离线通过 | 纯文本模拟端可转述注入的获准进度和单项 /status 正文，屏蔽按钮。伪造身份、暂停或审批无效，未接入 OneBot 或其他真实协议。 | [transport](../../packages/server/src/messaging/transport.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts) |
| T50 · R18 | 内嵌手册 | 离线通过 | 断网查章节和字段，错误样例与契约漂移可检测。构建另核对内嵌手册及提交号。 | [guide](../../packages/server/src/agent-guide/guide.test.ts)、[config-changes / service](../../packages/server/src/config-changes/service.test.ts) |
| T51 · R18 | 只读诊断 | 离线通过 | 先查排队和写锁，再要求修改同名助手时先澄清。Dot 页和受管会话均优先识别配置意图，无歧义时引导到对应任务。其他项目和密钥标记未进入模型、提议、消息、回执或审计，未写配置。 | [goalIntent](../../packages/web/src/pages/dots/goalIntent.test.ts)、[config-changes](../../packages/contracts/test/config-changes.test.ts)、[config-changes / service](../../packages/server/src/config-changes/service.test.ts)、[guide](../../packages/server/src/agent-guide/guide.test.ts) |
| T52 · R18 | 专业 Dot 巡检 | 离线通过 | 目标继承值已满足时无提议。单独批准后改变所选对象，模拟时钟核验生效及恢复。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、[config-changes](../../packages/contracts/test/config-changes.test.ts) |
| T53 · R18 | 全局并发 | 离线通过 | 本人另验、单次消费，篡改、重放及过期均拒绝。已运行任务保留。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、[config-changes](../../packages/contracts/test/config-changes.test.ts) |
| T54 · R18 | 修改冲突与对账 | 离线通过 | 任务、字段、授权代次变化须重新预览，事务中断回滚，重启后可按原编号核对写入。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts) |
| T55 · R18 | 权限边界 | 离线通过 | 额外字段、非隔离执行器、远程任务或过期授权不得代改。手册检索与写权限分开。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts)、[guide](../../packages/server/src/agent-guide/guide.test.ts)、[managed-context / runtime](../../packages/server/src/managed-context/runtime.test.ts) |
| T56 · R18 | 生效和恢复 | 离线通过 | 分别读回保存值和实际生效值。恢复重新批准，期间发生新修改则拒绝覆盖，继承关系可恢复。 | [config-changes / service](../../packages/server/src/config-changes/service.test.ts) |

## 2　统一回归

使用 Linux 隔离目录、Node 26 和 pnpm 12.21 的冻结依赖，离线安装并禁用安装脚本。类型检查、lint、网页生产构建、服务端源码打包和手册内嵌及提交号检查均通过。Web 构建提示主脚本约 1,460.55 kB，gzip 后约 466.43 kB，分块超过 500 kB，且 GoalComposer 已由 DotView 静态导入，另一处动态导入不会将其单独分包。

| 分组 | 文件数 | 通过 | 跳过 |
| --- | ---: | ---: | ---: |
| 核心、契约、驱动、集成和打包脚本 | 426 | 3903 | 69 |
| 服务端 | 313 | 3363 | 39 |
| 远端工作区单列 | 1 | 19 | 0 |
| Web | 76 | 930 | 0 |
| 模拟沙箱和隔离场景 | 16 | 101 | 19 |
| 临时回环 SSH 服务 | 1 | 5 | 0 |
| Codex 兼容性专项 | 1 | 0 | 23 |
| Claude 与 dsh 兼容性专项 | 3 | 8 | 13 |
| 去重总计 | 837 | 8329 | 163 |

共 838 个受版本管理的测试文件。收集的 837 个中有 821 个至少通过一项，16 个文件整组条件跳过。失败 0，另有一整个[原生沙箱文件](../../packages/testkit/test/s18-check-sandbox.test.ts)未运行，未计入条件跳过。隔离组用限命令的模拟沙箱，只验证检查调度及结果处理。回环 SSH 单列，覆盖通用套件中同文件的条件跳过。按 `vitest.ci.config.ts` 另跑 3940 项通过、3 项条件跳过。通过的用例均能按文件、完整名称和同名用例出现次数在上表找到，不重复计数。实际启动的每组均要求进程成功退出，并核对测试报告及源码提交。

**复跑划分**　主组运行仓库根目录 Vitest，排除服务端、隔离沙箱文件和上述原生文件。服务端将工作区相关的 checks、sandbox、sandbox-probe 三个文件交给隔离组，将 remote/host 单独运行。Web 按自身 package 的 test 脚本运行。M5 分别按各自配置运行，M7 只在临时回环 SSH 服务上启用。主控的浏览器组件演练、跨版本对照、补充组合场景和性能测量均另计。

### 按文件记录条件跳过

| 测试文件 | 跳过 | 受影响条件 |
| --- | ---: | --- |
| [probe-orphan](../../packages/adapter-claude/test/probe-orphan.test.ts) | 1 | 受控 Claude 探测子进程 |
| [replay](../../packages/adapter-codex/src/replay/replay.test.ts) | 1 | 原始转录未随源码分发 |
| [cli](../../packages/builtin-toolhost/test/cli.test.ts) | 1 | 实际 bwrap 隔离 |
| [commands-windows-cleanup](../../packages/builtin-toolhost/test/commands-windows-cleanup.test.ts) | 5 | Windows 原生接口、进程或构建条件 |
| [commands-windows](../../packages/builtin-toolhost/test/commands-windows.test.ts) | 5 | Windows 原生接口、进程或构建条件 |
| [patch-upgrade](../../packages/builtin-toolhost/test/patch-upgrade.test.ts) | 2 | Windows 私有工作区 |
| [private-windows-paths](../../packages/builtin-toolhost/test/private-windows-paths.test.ts) | 8 | Windows 原生接口、进程或构建条件 |
| [local-search-posix](../../packages/claude-runner/test/local-search-posix.test.ts) | 1 | 非 Linux 文件描述符后端 |
| [local-search-windows](../../packages/claude-runner/test/local-search-windows.test.ts) | 6 | Windows 原生接口、进程或构建条件 |
| [real-sdk-auto-inner](../../packages/claude-runner/test/real-sdk-auto-inner.test.ts) | 16 | Claude SDK 与隔离运行条件 |
| [real-sdk-misc](../../packages/claude-runner/test/real-sdk-misc.test.ts) | 2 | Claude SDK 与隔离运行条件 |
| [real-sdk-tilde](../../packages/claude-runner/test/real-sdk-tilde.test.ts) | 1 | Claude SDK 与隔离运行条件 |
| [real-sdk](../../packages/claude-runner/test/real-sdk.test.ts) | 11 | Claude SDK 与隔离运行条件 |
| [proc-service](../../packages/remote-helper/test/proc-service.test.ts) | 1 | root 与系统 systemd scope |
| [windows-native](../../packages/server/src/builtin/windows-native.test.ts) | 13 | Windows 原生接口、进程或构建条件 |
| [windows-workspace](../../packages/server/src/builtin/windows-workspace.test.ts) | 19 | Windows 原生接口、进程或构建条件 |
| [codex.e2e](../../packages/server/src/mcp/codex.e2e.test.ts) | 1 | 原生 Codex MCP |
| [linux](../../packages/server/src/process/linux.test.ts) | 3 | 宿主 cgroup 与进程管理条件 |
| [windows-native-helper](../../packages/server/src/process/windows-native-helper.test.ts) | 3 | Windows 原生接口、进程或构建条件 |
| [checks](../../packages/server/src/workspace/checks.test.ts) | 7 | 真实 Codex 沙箱 |
| [sandbox-probe](../../packages/server/src/workspace/sandbox-probe.test.ts) | 2 | 真实 Codex 沙箱 |
| [sandbox](../../packages/server/src/workspace/sandbox.test.ts) | 9 | 真实 Codex 沙箱 |
| [claude.offline](../../packages/testkit/e2e/m5-checks/claude/claude.offline.test.ts) | 12 | 匹配的 Claude SDK 与 CLI |
| [dsh-v33.offline](../../packages/testkit/e2e/m5-checks/claude/dsh-v33.offline.test.ts) | 1 | 未提供对应 dsh 版本 |
| [codex-checks.offline](../../packages/testkit/e2e/m5-checks/codex/codex-checks.offline.test.ts) | 23 | Codex 版本及网络命名空间 |
| [harness-windows-sandbox](../../packages/testkit/test/harness-windows-sandbox.test.ts) | 1 | Windows 原生接口、进程或构建条件 |
| [real-sdk-auto](../../packages/testkit/test/real-sdk-auto.test.ts) | 1 | Claude SDK 与隔离运行条件 |
| [real-sdk-process-tree](../../packages/testkit/test/real-sdk-process-tree.test.ts) | 2 | Windows 原生接口、进程或构建条件 |
| [s18-check-run-on](../../packages/testkit/test/s18-check-run-on.test.ts) | 1 | 真实 Codex 沙箱 |
| [scenario-processes-windows](../../packages/testkit/test/scenario-processes-windows.test.ts) | 3 | Windows 原生接口、进程或构建条件 |
| [windows-sandbox](../../scripts/package/lib/windows-sandbox.test.ts) | 1 | Windows 原生接口、进程或构建条件 |

## 3　补充演练

- **T05**　命令层用同盘符、大小写变化和尾分隔符的 Windows 路径测试目录归属。Linux 集成用例在临时目录中实际建立符号链接，并在临时 Git 仓库里切换签出分支。另验证在同一台机器上用相同路径重复申请，以及跨机器同名目录。未实测 Windows 文件系统、网络共享或真实执行机。
- **T09 和 T14**　临时集成脚本基于 [Scenario](../../packages/testkit/src/scenario.ts) 和模拟 Codex，使用真实命令总线、SQLite 和重启。T09 在暂停后崩溃重启再清空项目权限，验证旧恢复及派发均失败。T14 并发提交两个相同额度的预留，在未收到用量时崩溃重启两次，分别核对账本、轮次和被拒的第二项，再对账。
- **T13**　并发两笔同编号请求只调用一次。在回执写入后的三分钟内，原网页会话可从持久化密文取回已保存的回复。换会话、候选变化、结果尚未保存、已过期或紧急清除后无法恢复。另测在重启后重新配对，不能取得旧回复或触发再次收费。
- **T19**　RC1 代码写入 v18 模拟库，含待批、未送达消息、旧单、归档与活跃 Agent、0.25 美元费用。独立副本升级到 v24，重建两次均为 7 个事件。旧程序拒读新库，在另一目录从经逐字节比对的升级前快照恢复。排队、已发、结果未知的动作状态及尝试次数未变。演练全程未启动旧队列。另用 v19 夹具测试备份失败和重建回滚。关闭新目标后，旧回执可重查，新建和付费预览均被拒绝，已有控制继续检查修订。
- **T20**　[无头浏览器脚本](../../packages/web/scripts/t20-browser.mjs)在 Web 包目录以 `node scripts/t20-browser.mjs` 运行。两个 360 像素同源框架分别使用独立配对会话，回环 HTTP 读写同一临时主控。并发修订分别返回 200、409，之后的修订、旧端暂停和刷新恢复各成功一次。键盘、输入法和事件流状态由脚本合成。界面每次只保留一个修订表单，重连后补读列表和详情。
- **T21**　临时脚本使用原私聊测试的凭据模拟器和 SQLite 主控，补入 QQ 官方事件解析及主控开发意图识别，在同一轮核对私聊查单、群输入和开发请求的意图分类。另在受管 API 集成测试中实际创建开发单，确认模拟模型无法调用发言工具。本人通过 QQ 提问得到回复后，同一个 Dot 及本地主控都不能拿该私聊受众另发消息。仅核对命令及会话权限，未检验原生进程的网络隔离。
- **T24**　[七条固定样本](../../packages/web/src/pages/work-orders/goalComparison.test.ts)比较三种推荐规则。项目优先 3 条不支持，已支持项 0 条错选。纯职责优先错选 1 条。混合规则无错选，两条必须澄清的输入都保留选择。项目优先和职责优先为只读规则对照，非旧版本模型实测。未评测真实拆分质量、手动操作次数、端到端费用和成功率，继续要求本人确认。
- **T39、T43、T47**　浏览器选定普通步骤并申请派发。模拟执行结束后，分别在 Telegram 和 QQ 私聊核对该轮次，由可信设备作独立验证。只有获准设备可获取对应验证请求。另在核心和网关核对共享预留占满后旧申请无法新增派发，包括极小正金额。
- **T37–T49 中的私用入口**　以模拟请求和回放检查 Telegram 官方事件与 QQ C2C 私聊。Telegram 另用模拟 getUpdates 批次检查回调接收，用受阻的建单事务核对应答及执行顺序。未连接真实长轮询、QQ 网关或平台账户，也未测平台时限。设备端验证使用合成凭据，不宣称硬件、移动系统或特定客户端兼容。私用入口默认关闭。公用机器人和 OneBot 未接入。
- **T49**　除进度卡外，另从 QQ 私聊测试对象读取已获准的单项 `/status` 卡片，核对与 Telegram 的状态正文一致。将该卡注入纯文本模拟端，断言重复和伪造批准事件只产生一次纯文本结果，未触发暂停。只覆盖授权后的转述，未提供第三方登录和授权流程。

## 4　空库及一万单基线

八个 Dot 的合成已完成任务，SQLite 按更新时间倒序取 50 条。切换范围限定一个 Dot。同条件采集三轮，取中位数，队列列取三次最大值。下表单位均为毫秒。队列使用同时入队的 100 条交替暂停与恢复命令，从提交到进入决策计时，未运行实际 Agent。最后两列为另一次同进程交替读库，预热 2 轮后各取 30 轮中位数。

| 版本 | 任务单 | 首次列表 | 切换范围 | 重建 | 20 次范围查询 | 最大命令等待 | 交替列表 | 交替范围 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| RC1 | 0 | 0.7 | 0.3 | 80.2 | 2.9 | 5008.75 | 0.02 | 0.02 |
| 开发版 | 0 | 0.5 | 0.2 | 79.9 | 1.1 | 4504.04 | 0.02 | 0.02 |
| RC1 | 10000 | 12.3 | 7.9 | 2364.4 | 391.2 | 4545.25 | 17.62 | 7.79 |
| 开发版 | 10000 | 17.7 | 54.1 | 2498 | 432.4 | 5808.56 | 43.9 | 8.45 |

两版每次 20 次范围读取均发出 20 条查询。一万单事件正文均为 8,907,780 字节，100 条控制命令各轮合计增加 5,695 字节。这里只计事件正文，未测操作系统日志或浏览器绘制时间。

同进程交替读取一万单时，两版查询计划一致。列表均全表扫描再排序，指定 Dot 后均先按索引定位再排序。列表第 90 百分位为 RC1 的 75.22 毫秒和开发版的 79.55 毫秒。范围切换对应 68.21 和 13.25 毫秒。

**并发负载影响**　上表采样期间，其他回归组也在运行。一万单范围切换和交替列表的中位数波动较大。为区分查询本身与并发负载的影响，本轮主组、服务端、Web 和隔离套件全部退出后，按相同顺序再做三轮对照。一万单首次列表中位数分别为 14.2 和 12.5 毫秒，范围切换为 6.2 和 6.6 毫秒，重建为 2096.2 和 2044.7 毫秒。三轮中最大命令等待分别为 940.73 和 722.7 毫秒。另以同进程交替读取各 30 次，列表的中位数为 13.36 和 13.12 毫秒，范围切换为 7.18 和 7.02 毫秒。测试期间没有独占构建机或清空系统缓存。这些数据只反映合成数据库，不能推断整机冷启动或真实任务性能。

**待观察的命令等待时间**　一万张合成任务单下，每轮同时提交 100 条控制命令。按轮次列出各自的最长等待时间，单位为毫秒。

| 版本 | 第一轮 | 第二轮 | 第三轮 | 三个峰值的中位数 |
| --- | ---: | ---: | ---: | ---: |
| RC1 | 940.73 | 650.64 | 685.37 | 685.37 |
| 开发版 | 722.7 | 693.82 | 690.28 | 693.82 |

此前在提交 `9cae7b24` 上，同样三轮中的最大值分别是 RC1 的 777.43 毫秒、开发版的 987.69 毫秒。上表单独报告最新提交的测量值。两次峰值的高低顺序不同。列表和范围切换的差距也未在相同量级复现。共享机器上每版只有三轮，仍需观察并发负载下的排队时间。

## 5　独立审查与修复

**回归中发现的问题**　首次运行中，手册指纹未随字段解析契约更新，打包和相关读取检查失败。复核并补充澄清示例、回执与设备授权说明后更新指纹。两条私聊长流程还曾将另一任务的完成通知当作当前指令的回复，现按本次事件、账号和话题选取回执。双窗口演练发现同层组件重复使用标识，可能留下多个修订表单。修正后要求每个窗口仅有一份可用的修订表单。

**首轮独立审查**　三名未参与相应开发的审查人分别核对了私用入口、任务与回执以及场景证据。首次通过回归的提交 `43b80f8f` 仍有遗漏，本轮未据此签收。

- **T05、T23**　工作区起点与合并分支需核对归属，登记和执行都只使用对应本地分支。补查了信息搜集和普通会话的工作区可见性。旧单拒绝或取消后撤销目录申请，批准时重新检查当前工单和已登记目录。
- **T13、T25**　主控的付费预览缺少请求编号时不请求模型。通知器测试用两份独立缓存，模拟断线、交接和重放。筛选函数检查命中的单据，页面渲染检查总数、行和按钮。
- **T43、T47**　旧验收卡不能批准另一轮报告。私聊和浏览器核对执行状态，按当前轮次、检查和报告确认。派发菜单过滤无法执行或验证的选项。
- **T51**　Dot 页和原单对话优先识别配置请求。已测的具名助手巡检请求先确认对象。本单使用“一小时”等口语时长时先确认分钟数，不打开任务修订表单。
- **证据边界**　更正 T34 的两项交付与出队许可检查、T35 的断网模拟方式。补充脚本与断言随本地回归证据保留。

**第二轮复核**　三名独立审查人核对修复后的 `ec96ff09`，发现以下情况仍须处理，均增加了回归覆盖。

- **T05**　同一目录可能因路径写法不同而重复登记，已有 Git 工作树也可能没有记录分支。审批时对照同一机器上所有仍有效的目录记录，核对本机实际路径，拒绝重复或冲突的归属。工作树创建以及合并准备、检查和应用时，通过 Git 查询实际签出位置，保护已切换分支或未登记分支的工作区。
- **T39、T47**　共享预算已被其他项预留、必需的独立验证未配置或默认模型尚未就绪时，私用入口不再提供相应派发选项。提交和核验仍复查。
- **T51**　增加“每 30 分钟一次”“每隔一个半小时”等周期表达的澄清路径。未按这些表达推断授权或修改任务。另以修改按钮、演示动画和周报为反例。

**预算边界复核**　再次审查发现，预留额度已经占满时，旧申请的极小金额仍可能落入浮点容差。修复前的复现快照中，核心和两种私聊夹具下的网关用例共三项失败。修复后，先核对已付和已预留合计是否耗尽预算，再处理新预留。出队核对已有预留时不重复占用。原许可仍能启动，新增派发被拒绝。两个文件的 55 项定向用例通过。补齐 QQ 普通步骤成功路径后，两个平台都实际运行了浏览器派发、私聊核对步骤、可信设备确认的组合用例。

**单实例保护测试**　此前的 `393f0c61` 在跨进程互斥测试中失败一次。用相同源码在隔离目录做垃圾回收对照，原测试子进程没有保留锁对象，强制回收后重现失败。持有对象时同组 5 项通过。[实际应用](../../packages/server/src/app.ts)保留锁直到关闭，未修改加锁逻辑。[测试子进程](../../packages/server/src/runtime/instance-lock.test.ts)现在保留锁对象并在发出就绪信号前强制回收。连续 5 轮通过，随后在这份提交上重跑全仓统一回归。定向用例不额外计入总数。

**最终独立复核**　基于 `ce5eaf58`，由未参与最后两次修改的审查人分别核对代码差异和验收记录。共享预算占满后拒绝新预留，原先已获准的任务仍能启动。两个私聊平台的步骤确认、核验失效和跨进程锁保护均有对应通过记录。独立复算 837 个文件的结果，按原编号检查 53 行，核对 250 条测试引用和补充演练，未发现影响上述离线结论的差异。测试引用可跨场景复用，数量不计入用例总数。本轮审查没有连接真实平台。

## 6　签收边界

模型、执行器、授权凭据和平台事件使用离线替身。没有实测模型决策质量、原生沙箱、移动客户端、系统通知、通行密钥硬件、官方机器人收发、实际 SSH 执行机或安装升级。未执行公开发布。需要回退时先保存现状，在独立目录验旧备份，核对未完成动作和计费。升级后的新记录无法自动带回旧版。
