# 09　第三阶段离线验收记录

[版本目标](README.md) · [原始场景及判据](04-acceptance.md) · [开发版操作](07-implementation.md) · [私用入口](08-private-access.md)

**检查范围**　基于 `7d1201d5c0504727e3078cf75dac0499ccbd66a6` 的同一份源码。对照版本为 `v0.1.0-rc.1`（`3b9187a6`）。所有数据均为合成样本。全仓离线套件通过，正式发布验收仍未签收。

**逐项核对**　原表共 53 项，编号为 T01–T39、T43–T56。34 项离线通过，15 项有分项证据，3 项有明确功能限制，1 项保持关闭。下表的结论描述覆盖深度，不能用自动化测试总数代替业务场景数。

- **离线通过** 表示关键结果有对应断言或补充演练。采用模拟模型、模拟执行器和平台回放，不能证明真实模型判断或平台可用性。
- **分项** 表示相关断言均通过，仍缺特定组合、完整时序或全部入口的同一条复现。最后一列为主要证据，具体条件以原表为准。
- **受限** 表示已验证允许范围和拒绝路径，目标体验仍有差异。**关闭** 表示当前不开放且验证了相应限制。

## 1　场景与证据

| 场景和需求 | 核对项 | 结论 | 核对结果与边界 | 主要回归文件 |
| --- | --- | --- | --- | --- |
| T01 · R01、R10 | 迁移与无项目职责 | 分项 | 旧身份、费用和权限重放不变。职责模板支持无项目，未授权电脑任务会被拒绝。旧库与零项目建档独立检查。 | [migration-020-021](../../packages/server/src/db/migration-020-021.test.ts)、[goals](../../packages/core/test/goals.test.ts)、[goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[s169-host-agent](../../packages/testkit/test/s169-host-agent.test.ts) |
| T02 · R02 | 日常查询 | 离线通过 | 只有打包记录时明确未查到发布依据，查询使用本地记录。多目标先选择，缺少证据不推断。 | [goalIntake](../../packages/web/src/pages/dots/goalIntake.test.ts)、[goal-tools](../../packages/server/src/managed-context/goal-tools.test.ts) |
| T03 · R02、R04 | 总管与直达 | 离线通过 | 同一修复分别从两个入口建单并重放，各保留一单及相同验收条件。直达不经过总管重派。 | [goalIntake](../../packages/web/src/pages/dots/goalIntake.test.ts)、[goal-parity](../../packages/server/src/bus/goal-parity.test.ts)、[goals](../../packages/testkit/test/goals.test.ts) |
| T04 · R03 | 同名项目 | 离线通过 | 同名项目以机器和工作区区分。缺范围不能确认，目标身份改变后不执行旧建议。 | [goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[goalRouting](../../packages/web/src/pages/work-orders/goalRouting.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts) |
| T05 · R03、R08 | 错误范围 | 分项 | 错项目、跨机、过期授权及不符的合并依据均被拒绝，不能以手写验收越过平台检查。未穷举错单号与所有接管组合。 | [goals](../../packages/core/test/goals.test.ts)、[managed-execution](../../packages/core/test/managed-execution.test.ts)、[goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts) |
| T06 · R03、R05 | 无资格候选 | 离线通过 | 负责人归档、模型失效、驱动权限过宽或机器不可用时不改用其他执行器。手动登记与实际执行资格分开检查。 | [goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[goal-routing](../../packages/core/test/goal-routing.test.ts)、[goal-coordination](../../packages/core/test/goal-coordination.test.ts) |
| T07 · R04 | 依赖与写入 | 离线通过 | 循环、缺失前置项、检查失败会阻止相应执行。独立步骤仍能交付，写入受工作区锁约束。 | [managed-steps](../../packages/core/test/managed-steps.test.ts)、[goals](../../packages/core/test/goals.test.ts)、[managed-execution](../../packages/core/test/managed-execution.test.ts) |
| T08 · R06 | 修订与旧批准 | 分项 | 修订后旧控制版本失效，暂停或取消撤销未执行合并，已发出动作仍须核实。分别验证各环节，无真实发布。未将改口和点击旧批准串成一条浏览器操作。 | [goal-parity](../../packages/server/src/bus/goal-parity.test.ts)、[managed-execution](../../packages/core/test/managed-execution.test.ts)、[goals](../../packages/core/test/goals.test.ts)、[goalIntent](../../packages/web/src/pages/dots/goalIntent.test.ts)、[goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts) |
| T09 · R06 | 暂停后重启撤权 | 离线通过 | 暂停后模拟崩溃重启，再撤销项目。旧恢复及新旧版本派发均被拒绝，执行轮次为零。另测在途模型请求撤权。 | [managed-repair](../../packages/core/test/managed-repair.test.ts)、[goals](../../packages/core/test/goals.test.ts)、[runtime](../../packages/server/src/managed-context/runtime.test.ts)、[s161-platform-pause](../../packages/testkit/test/s161-platform-pause.test.ts) |
| T10 · R07 | 失败优先于自报成功 | 离线通过 | 只认可当前提交的有效平台证据，失败和旧报告不得放开下游。 | [managed-steps](../../packages/core/test/managed-steps.test.ts)、[goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[supervisor](../../packages/server/src/agents/supervisor.test.ts) |
| T11 · R07 | 暂缓与移出范围 | 离线通过 | 暂缓证据保持未检查，显式修订后记录移出原因，不能直接把必需项改为不适用。 | [managed-steps](../../packages/core/test/managed-steps.test.ts)、[goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts) |
| T12 · R05、R07 | 一次返工 | 离线通过 | 无授权不付费重试，明确授权后仅限原轮次和指定检查。重启、环境变化、原结果不明时不追加。 | [managed-repair](../../packages/core/test/managed-repair.test.ts)、[supervisor](../../packages/server/src/agents/supervisor.test.ts) |
| T13 · R05、R06 | 重复请求与未知结果 | 离线通过 | 同编号同参数复用回执，换主体或参数拒绝。丢回执不重发，原轮次保留核账入口。 | [goal-extend](../../packages/server/src/bus/goal-extend.test.ts)、[managed-repair](../../packages/core/test/managed-repair.test.ts)、[managed-spend](../../packages/testkit/test/managed-spend.test.ts)、[owner-stop](../../packages/testkit/test/owner-stop.test.ts) |
| T14 · R05 | 共享上限 | 离线通过 | 两项各预留 1 美元并发竞争同一美元。只接受一项，补账前连续两次重启均无新轮次，账单 0.15 美元只入账一次。 | [managed-execution](../../packages/core/test/managed-execution.test.ts)、[managed-spend](../../packages/testkit/test/managed-spend.test.ts)、[reported-spend-restart](../../packages/testkit/test/reported-spend-restart.test.ts) |
| T15 · R06 | 部分交付 | 离线通过 | 取消只影响有关任务和依赖，独立成果保留。未确认轮次在分项摘要中显示待核实。 | [goal-coordination](../../packages/core/test/goal-coordination.test.ts)、[goals](../../packages/core/test/goals.test.ts) |
| T16 · R08 | 迟到与会话隔离 | 分项 | 跨任务切换、压缩、重启、迟到回报和撤权分别验证，不复用旧提示、旧模型线程及受限材料。未在同一时刻注入所有并发事件。 | [goals](../../packages/core/test/goals.test.ts)、[runtime](../../packages/server/src/managed-context/runtime.test.ts) |
| T17 · R08 | 记录可见性 | 分项 | 受管正文不经旧接口、管理令牌、MCP 和其他分区读取。旧修订仅在本人历史入口整理。未覆盖全部入口组合。 | [runtime](../../packages/server/src/managed-context/runtime.test.ts)、[goalIntent](../../packages/web/src/pages/dots/goalIntent.test.ts) |
| T18 · R08 | 共享、撤销和清除 | 分项 | 本人确认脱敏候选，绑定版本及受众。核对同项目跨单、其他项目不可读、同 Dot 共享、撤销和删源清索引。受管副本与旧版 Git 对象分开检查。 | [runtime](../../packages/server/src/managed-context/runtime.test.ts)、[s86-purge-leak-memory](../../packages/testkit/test/s86-purge-leak-memory.test.ts)、[purge-evidence](../../packages/server/src/secrets/purge-evidence.test.ts) |
| T19 · R10 | 升级与退回 | 离线通过 | 由 RC1 代码生成的 v18 实例升级到 v23，重建两次，旧代码拒读新库并从独立快照恢复。另测 v19 备份失败与重建中断。 | [migration-020-021](../../packages/server/src/db/migration-020-021.test.ts)、[s61-upgrade-from-m1](../../packages/testkit/test/s61-upgrade-from-m1.test.ts)、[goals](../../packages/testkit/test/goals.test.ts) |
| T20 · R09 | 旧窗口安全暂停 | 分项 | 两本人会话并发修订，旧暂停可用。重放不能再次停工，旧恢复、取消、成员变化和远程旧卡仍拒绝。另用 360 像素 Chrome 验证主控组件。两会话通过 HTTP，主控组件和私网页面单独验证。 | [owner-stop](../../packages/testkit/test/owner-stop.test.ts)、[goal-parity](../../packages/server/src/bus/goal-parity.test.ts)、[goalIntake](../../packages/web/src/pages/dots/goalIntake.test.ts)、[page](../../packages/server/src/console/page.test.ts)、[Composer](../../packages/web/src/components/Composer.test.ts)、[goals](../../packages/core/test/goals.test.ts) |
| T21 · R02、R03、R08 | 机器人意图隔离 | 离线通过 | 同一隔离实例内回放本人 QQ 私聊查单、群聊清盘指令及开发 QQ 机器人请求。群事件被丢弃，开发只入草稿，任务仍为一单，执行器及真实外发为零。 | [transport](../../packages/server/src/messaging/transport.test.ts)、[service](../../packages/server/src/messaging/service.test.ts)、[goalIntake](../../packages/web/src/pages/dots/goalIntake.test.ts) |
| T22 · R04、R08 | 上游变更 | 离线通过 | 撤销摘要或检查点变化后旧下游依据失效，无关项不受影响。仅依据已观察到的变化。 | [goals](../../packages/core/test/goals.test.ts)、[managed-execution](../../packages/core/test/managed-execution.test.ts)、[purge-evidence](../../packages/server/src/secrets/purge-evidence.test.ts) |
| T23 · R06、R10 | 旧工作交接 | 分项 | 待处理消息、审批、合并和执行器留在旧范围。普通会话转交前列出待收尾工作。未关联的独立登记不转移材料。未在同一旧单上串联归档、改派和迟到批准。 | [goals](../../packages/core/test/goals.test.ts)、[migration-020-021](../../packages/server/src/db/migration-020-021.test.ts)、[goal-coordination](../../packages/core/test/goal-coordination.test.ts) |
| T24 · R03、R05 | 低风险自动分派 | 关闭 | 只验证预演、拒绝高风险与人工确认。免确认分派保持关闭，待另行真实盲评。 | [goal-routing](../../packages/core/test/goal-routing.test.ts)、[goalComparison](../../packages/web/src/pages/work-orders/goalComparison.test.ts) |
| T25 · R09 | 筛选与去重 | 分项 | 按负责人和目标过滤重复或过期行，仅保留最新版本。未实测系统通知投递次数。 | [scopeDraft](../../packages/web/src/pages/work-orders/scopeDraft.test.ts)、[goalIntent](../../packages/web/src/pages/dots/goalIntent.test.ts) |
| T26 · R01、R02、R04 | 跨职责追加 | 离线通过 | 同意转交时保留原目标和开发单，拒绝、授权变化与旧会话不能执行追加。 | [goal-coordination](../../packages/core/test/goal-coordination.test.ts)、[goal-extend](../../packages/server/src/bus/goal-extend.test.ts) |
| T27 · R05、R07 | 双模型工作流 | 离线通过 | 工作流专用审批与单独验收保留，登录或账户变化需重审，不通过通用返工绕过。 | [workflow](../../packages/core/test/workflow.test.ts)、[managed-steps](../../packages/core/test/managed-steps.test.ts) |
| T28 · R06、R07、R08 | 清除证据 | 离线通过 | 清除后保留原判定和清除记录，当前不可复核，正文不再作新证据。 | [goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[goals](../../packages/core/test/goals.test.ts)、[purge-evidence](../../packages/server/src/secrets/purge-evidence.test.ts) |
| T29 · R11、R13 | 邀请与权限 | 离线通过 | 待配对、邀请过期、重复使用、只读越权与跨站请求均不能发起控制。 | [gateway](../../packages/server/src/console/gateway.test.ts) |
| T30 · R11、R12 | 指定执行目标 | 分项 | 只在已授权设备显示工作区目录，未授予者只有目标标识。远端失联不改到本机，来源不泄露给其他私聊。仅检查模拟执行机及目标标识。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[goalDraft](../../packages/web/src/pages/work-orders/goalDraft.test.ts)、[g2-wiring](../../packages/server/src/remote/g2-wiring.test.ts) |
| T31 · R11、R13 | 回执丢失与接续 | 分项 | 丢回执后按原编号查询，重复提交只建一单。设备共享获准目标的状态，私聊正文不跨端。断网和换端分开模拟。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[page](../../packages/server/src/console/page.test.ts)、[service](../../packages/server/src/messaging/service.test.ts) |
| T32 · R12、R13 | SSH 失联 | 离线通过 | 模拟 SSH 断线保留写锁，机器身份变化不续用旧授权。回环 SSH 使用隔离临时服务，不代表真实目标验收。 | [m7-k4-link](../../packages/core/test/m7-k4-link.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts)、[m7-s1-local-sshd](../../packages/testkit/test/m7-s1-local-sshd.test.ts)、[g2-wiring](../../packages/server/src/remote/g2-wiring.test.ts) |
| T33 · R11、R13 | 同时操作 | 离线通过 | 同一决定仅生效一次，修订后原端或另一设备使用过期版本会失败。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[service](../../packages/server/src/messaging/service.test.ts)、[owner-stop](../../packages/testkit/test/owner-stop.test.ts) |
| T34 · R11、R12、R13 | 撤销设备 | 分项 | 撤销在提交、出队及问答时复核，其他设备不受影响。未核对的自动返工不放行。撤权后派生动作按各自授权单测。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[goals](../../packages/core/test/goals.test.ts)、[supervisor](../../packages/server/src/agents/supervisor.test.ts) |
| T35 · R12、R13 | 主控不可达 | 分项 | 断网后不伪造送达，先查回执。终止请求、执行端确认和费用核对分别验证，原外部动作不自动重放。未把主控离线与执行机恢复合并成一条故障时间线。 | [page](../../packages/server/src/console/page.test.ts)、[managed-repair](../../packages/core/test/managed-repair.test.ts)、[m7-k4-link](../../packages/core/test/m7-k4-link.test.ts)、[g2-wiring](../../packages/server/src/remote/g2-wiring.test.ts) |
| T36 · R11、R13 | 关闭远程入口 | 离线通过 | 回环 HTTPS 测试隔离管理路由，关停后旧入口失效。本机管理权限不按设备授权传递。 | [gateway](../../packages/server/src/console/gateway.test.ts)、[runtime](../../packages/server/src/managed-context/runtime.test.ts) |
| T37 · R14 | 本人私聊 | 离线通过 | 陌生人、群聊、频道及转发不得操作。只有绑定的本人私聊能访问允许内容。 | [transport](../../packages/server/src/messaging/transport.test.ts)、[service](../../packages/server/src/messaging/service.test.ts) |
| T38 · R14 | 切换 Dot | 离线通过 | 默认与当前 Dot 分开，旧卡仍绑定原任务。撤权、解绑和旧按钮不可复用。 | [service](../../packages/server/src/messaging/service.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts) |
| T39 · R14、R16 | 三端操作一致性 | 受限 | 三端均有建单、状态、证据、修订、暂停、恢复、取消和默认选择。浏览器首选仅限本次设备授权。整位 Dot 设置、已拆分步骤和部分验收仍有主控限制。 | [service](../../packages/server/src/messaging/service.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts)、[page](../../packages/server/src/console/page.test.ts) |
| T43 · R14、R17 | 高风险再验证 | 受限 | 本人私聊可批常规操作。符合条件的派发可在登记的私网端用通行密钥复核。其余高风险操作回主控，验证过期或换参不能生效。 | [service](../../packages/server/src/messaging/service.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts) |
| T44 · R17 | 旧卡与重放 | 分项 | 回调绑定原身份、动作与修订，重复、转发、撤销及跨端复用不能新增执行。并发和解绑分别在模拟通道验证。 | [service](../../packages/server/src/messaging/service.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts)、[transport](../../packages/server/src/messaging/transport.test.ts) |
| T45 · R16 | 格式与长内容 | 离线通过 | 长代码、中文、跨片敏感文本先处理再分页。平台拒绝格式可降级，保留普通文本操作。 | [transport](../../packages/server/src/messaging/transport.test.ts)、[service](../../packages/server/src/messaging/service.test.ts) |
| T46 · R16 | 草稿与流结束 | 受限 | Telegram 更新进度再留正式结果，QQ 按累计全文和结束帧发送，超窗可查。生成期间显示阶段，正文完成脱敏后分帧。 | [transport](../../packages/server/src/messaging/transport.test.ts)、[service](../../packages/server/src/messaging/service.test.ts) |
| T47 · R16、R17 | 命令与按钮 | 离线通过 | 菜单按授权筛选，参数和按钮须复核。没有按钮时的文本操作仍受身份、版本及风险约束。 | [service](../../packages/server/src/messaging/service.test.ts)、[transport](../../packages/server/src/messaging/transport.test.ts) |
| T48 · R16 | 限流与送达 | 离线通过 | 拒绝与发送结果未知分开，不重复发送已不确定的动作。任务与送达状态分开，最后结果可查询。 | [transport](../../packages/server/src/messaging/transport.test.ts)、[service](../../packages/server/src/messaging/service.test.ts)、[page](../../packages/server/src/console/page.test.ts) |
| T49 · R16 | 纯文本扩展 | 离线通过 | 模拟适配器能读允许的文本，自报可信不能授予写入或审批权限。未接入第三方协议。 | [transport](../../packages/server/src/messaging/transport.test.ts)、[gateway](../../packages/server/src/console/gateway.test.ts) |
| T50 · R18 | 内嵌手册 | 离线通过 | 断网查章节和字段，错误样例与契约漂移可检测。构建另核对内嵌手册及提交号。 | [guide](../../packages/server/src/agent-guide/guide.test.ts)、[service](../../packages/server/src/config-changes/service.test.ts) |
| T51 · R18 | 只读诊断 | 分项 | 由真实调度器对合成任务产生写锁排队原因，不开放提议工具，不回传其他任务内容。字段授权不等于整对象权限。字段选择与只读排队诊断分开检查。 | [service](../../packages/server/src/config-changes/service.test.ts)、[config-changes](../../packages/contracts/test/config-changes.test.ts) |
| T52 · R18 | 专业 Dot 巡检 | 离线通过 | 目标继承值已满足时无提议。单独批准后改变所选对象，模拟时钟核验生效及恢复。 | [service](../../packages/server/src/config-changes/service.test.ts)、[config-changes](../../packages/contracts/test/config-changes.test.ts) |
| T53 · R18 | 全局并发 | 离线通过 | 本人另验、单次消费，篡改、重放及过期均拒绝。已运行任务保留。 | [service](../../packages/server/src/config-changes/service.test.ts)、[config-changes](../../packages/contracts/test/config-changes.test.ts) |
| T54 · R18 | 修改冲突与对账 | 离线通过 | 任务、字段、授权代次变化须重新预览，事务中断回滚，重启后可按原编号核对写入。 | [service](../../packages/server/src/config-changes/service.test.ts) |
| T55 · R18 | 权限边界 | 离线通过 | 额外字段、非隔离执行器、远程任务或过期授权不得代改。手册检索与写权限分开。 | [service](../../packages/server/src/config-changes/service.test.ts)、[guide](../../packages/server/src/agent-guide/guide.test.ts)、[runtime](../../packages/server/src/managed-context/runtime.test.ts) |
| T56 · R18 | 生效和恢复 | 离线通过 | 分别读回保存值和实际生效值。恢复重新批准，期间发生新修改则拒绝覆盖，继承关系可恢复。 | [service](../../packages/server/src/config-changes/service.test.ts) |

## 2　统一回归

使用 Linux 隔离目录、Node 26 和 pnpm 12.21 的冻结依赖，离线安装并禁用安装脚本。类型检查、lint、网页生产构建、服务端源码打包和手册内嵌及提交号检查均通过。Web 构建提示主脚本约 1,454 kB，gzip 后约 464 kB，分块超过 500 kB，且 GoalComposer 已由 DotView 静态导入，另一处动态导入不会将其单独分包。

| 分组 | 文件数 | 通过 | 跳过 |
| --- | ---: | ---: | ---: |
| 核心、契约、驱动、集成和打包脚本 | 423 | 3875 | 69 |
| 服务端 | 311 | 3332 | 39 |
| 远端工作区单列 | 1 | 19 | 0 |
| Web | 76 | 921 | 0 |
| 模拟沙箱和隔离场景 | 16 | 101 | 19 |
| 临时回环 SSH 服务 | 1 | 5 | 0 |
| Codex 兼容性专项 | 1 | 0 | 23 |
| Claude 与 dsh 兼容性专项 | 3 | 8 | 13 |
| 去重总计 | 832 | 8261 | 163 |

共 833 个受版本管理的测试文件。失败 0，另有一整个[原生沙箱文件](../../packages/testkit/test/s18-check-sandbox.test.ts)未运行，未计入条件跳过。隔离组用限命令的模拟沙箱，只验证检查调度及结果处理。回环 SSH 单列，覆盖通用套件中同文件的条件跳过。按 `vitest.ci.config.ts` 另跑 3884 项通过、3 项条件跳过，和上表有重复，不相加。实际启动的每组均要求进程成功退出，并核对测试报告及源码提交。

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

- **T09 和 T14**　临时集成脚本基于 [Scenario](../../packages/testkit/src/scenario.ts) 和模拟 Codex，使用真实命令总线、SQLite 和重启。T09 在暂停后崩溃重启再清空项目权限，验证旧恢复及派发均失败。T14 并发提交两个相同额度的预留，在未收到用量时崩溃重启两次，分别核对账本、轮次和被拒的第二项，再对账。
- **T19**　RC1 代码写入 v18 模拟库，含待批、未送达消息、旧单、归档与活跃 Agent、0.25 美元费用。独立副本升级到 v23，重建两次均为 7 个事件。旧程序拒读新库，在另一目录从经逐字节比对的升级前快照恢复。排队、已发、结果未知的动作状态及尝试次数未变。演练全程未启动旧队列。另用 v19 夹具测试备份失败和重建回滚。关闭新目标后，旧回执可重查，新建和付费预览均被拒绝，已有控制继续检查修订。
- **T20**　两个主控 HTTP 会话共用同一任务，修订、旧版暂停、恢复、旧暂停重放和换参均有断言。主控实际组件在 360 像素无头 Chrome 中，以合成输入事件、断线与重连检查选字、普通回车、抽屉焦点归还、过期提示和暂停入口。私网浏览器测试另核对草稿、首选目标及回执丢失。未使用实体键盘、真实输入法或手机。
- **T21**　临时脚本使用原私聊测试的凭据模拟器和 SQLite 主控，补入 QQ 官方事件解析及主控开发意图识别，同一轮核对私聊任务、群输入和开发草稿。
- **T24**　[七条固定样本](../../packages/web/src/pages/work-orders/goalComparison.test.ts)比较三种推荐规则。项目优先 3 条不支持，已支持项 0 条错选。纯职责优先错选 1 条。混合规则无错选，两条必须澄清的输入都保留选择。项目优先和职责优先为只读规则对照，非旧版本模型实测。未评测真实拆分质量、手动操作次数、端到端费用和成功率，继续要求本人确认。
- **T37–T49**　Telegram 以官方长轮询协议、QQ 以官方 C2C 私聊协议模拟。未连平台，未绑定真实账号。设备端验证使用合成凭据，不宣称硬件、移动系统或特定客户端兼容。私用入口默认关闭。公用机器人和 OneBot 未接入。

## 4　空库及一万单基线

八个 Dot 的合成已完成任务，SQLite 按更新时间倒序取 50 条。切换范围限定一个 Dot。同条件采集三轮，取中位数，队列列取三次最大值。下表单位均为毫秒。队列使用同时入队的 100 条交替暂停与恢复命令，从提交到进入决策计时，未运行实际 Agent。最后两列为另一次同进程交替读库，预热 2 轮后各取 30 轮中位数。

| 版本 | 任务单 | 首次列表 | 切换范围 | 重建 | 20 次范围查询 | 最大命令等待 | 交替列表 | 交替范围 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| RC1 | 0 | 0.5 | 0.2 | 64.8 | 1 | 3321.4 | 0.02 | 0.03 |
| 开发版 | 0 | 0.6 | 0.2 | 16.7 | 1 | 3178.62 | 0.02 | 0.03 |
| RC1 | 10000 | 17.6 | 7.8 | 2315 | 414.5 | 3253.72 | 15.04 | 8.05 |
| 开发版 | 10000 | 67.3 | 10.6 | 2288.8 | 410.6 | 3432.29 | 14.92 | 8.19 |

两版每次 20 次范围读取均发出 20 条查询。一万单事件正文均为 8,907,780 字节，100 条控制命令各轮合计增加 5,695 字节。这里只计事件正文，未测操作系统日志或浏览器绘制时间。

首次列表的三轮中位数差异较大。交替测量一万单时，两版查询计划一致，完整列表均扫描后排序，指定 Dot 的查询均先按索引定位后排序。列表第 90 百分位分别为 74.69 与 74.54 毫秒。

四组回归结束后再按原顺序做三轮独立采样。一万单首次列表中位数为 RC1 的 15.3 毫秒和开发版的 12.9 毫秒，范围切换分别为 8.0 和 6.1 毫秒，重建分别为 2,016.5 和 1,875.6 毫秒，最大命令等待分别为 774.62 和 817.72 毫秒。并行回归时观察到的首次列表差距未在本次复测中重现。样本量较小，未清除系统缓存，不能据此推断整机冷启动或真实任务性能。

## 5　签收边界

当前只支持已实现的本地受管执行路径和明示授权的私用入口。模拟驱动与回环服务只能证明控制行为。真实模型、原生沙箱、实体设备、官方机器人收发、远程 SSH 执行机、安装升级和公开发布均未执行。恢复前须另存现状，在独立目录校验旧备份，先核对未完成外部动作与计费，再决定如何恢复处理。升级后新增记录无法自动带回旧版。
