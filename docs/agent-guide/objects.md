# 对象配置参考

返回 [Agent 操作手册](./README.md)。

本章供 Agent 识别配置对象、核对影响并向主人提出变更建议。当前由主人在本机主控界面执行配置和确认。本单专业 Dot 的巡检间隔支持单独授权提议和主控批准，其余对象设置由本人操作。请使用自己的受限身份，避免借用主控网页会话、Cookie、配对码或管理员令牌。下文的命令名和字段片段用于定位实现和拟定变更，示例名称、路径和 ID 均为占位。

建议交给主人的变更说明包括对象名称与 ID、当前值、拟改值、影响范围、核验方法和恢复步骤。涉及后台工作的配置，保存后还要核对运行状态或结果事件。HTTP 映射见 [路由定义](../../packages/contracts/src/routes.ts)，业务字段见 [命令定义](../../packages/contracts/src/commands.ts)。

## 浏览器偏好、启动和数据目录

这些选项各有生效位置，不能放进全局设置补丁。先确认用户操作的是哪个浏览器、哪个系统账户和哪一个主控实例。

| 请求 | 本人操作与核验 | 恢复和限制 |
| --- | --- | --- |
| 改主题或按键 | 在目标浏览器的「设置 → 常规」选外观，或到「设置 → 快捷键」选动作、添加组合键，检查冲突。立即生效，刷新该浏览器核对 | 重新选原主题，按动作恢复默认或重录原按键。不会同步其他浏览器。[快捷键界面](../../packages/web/src/pages/settings/ShortcutsSettings.tsx) |
| 临时停工 | 在「设置 → 常规」或托盘暂停所有工作，查看状态横幅。要停止已运行的命令还要逐个检查 Agent 页 | 恢复前核对在途操作和队列，再选继续。全局暂停和各 Agent 的停止是独立动作 |
| 登录时启动 | Windows 托盘可用时，在「设置 → 常规」的启动和托盘区域切换，再刷新确认实际注册状态。终端模式核对用户自己的启动方式 | 通过原入口恢复原状态。自启注册、重启和登录实测都需另行确认。未登录验证时只能报告注册状态。[启动界面](../../packages/web/src/pages/settings/StartupSettings.tsx) |
| 更换主控端口 | 先查启动环境的 `OPENDOTS_PORT`，默认端口为 7787。本人在启动主控的环境改为可用端口，获准重启后核对实际监听地址及主控访问 | 恢复原变量或移除新增覆盖，再按原方式启动。这不会配置私网浏览器入口。[启动过程](../../packages/server/src/main.ts) |
| 数据目录搬家 | 「设置 → 数据目录」核对实际路径和来源。优先级为 `OPENDOTS_DATA_DIR`、搬家指针、默认主目录下的 `.opendots`。改环境变量只会选择路径。需要搬数据时，由本人确认备份和密钥恢复条件，在页面检查目标、空间、警告和在途任务，确认搬迁 | 等待服务重启重连，检查新路径、历史、任务和密钥库状态。失败先查看维护结果，保留新旧副本。禁止直接切回可能已过期的旧库或自行删除旧目录。系统配置目录中的主密钥需单独保护。[搬迁界面](../../packages/web/src/pages/settings/DataDirSettings.tsx) |

## Dot

- **入口和命令**　从 Dot 对话页新建，或到「设置 → Dot」修改。对应 `dot.create`、`dot.update`。总 Dot 可提出新增专业 Dot 的建议（`dot.propose`），主人在收件箱处理。
- **信息搜集范围**　[每次搜集限额](settings.md)全局共用，即使授权从一张任务单发起，也会影响其他 Dot 之后新建的搜集任务。若用户只想调整一个 Dot 的额度，请说明此限制。额度授权不能修改项目绑定、可读目录或联网审批。
- **范围和样例**　专业 Dot 按职责和项目分工，可配置 `charter`、`responsibility`、`projectIds: ["<项目 ID>"]`、`permissionCeiling: "workspace_write"`、`allowHostAgents: false`、`hostMachineIds`、`skillIds`、`workflowPolicy: "ask_before_design_build"`。电脑任务还受执行机及运行环境限制。总 Dot 每人至多一个，统筹专业 Dot，能只读查看各项目，固定只读上限且无项目绑定，不能直接派 Agent 或归档。角色 `chief` 或 `specialist` 只在创建时确定。
- **影响和核验**　API 大脑使用 `brain: {kind: "api"}` 和 `model` 模型引用。外部大脑使用相应条目，模型写在 `brain.model`，顶层 `model` 为 `null`。更换大脑在空闲时走会话接替。保存后重开详情核对范围和大脑，等待接替完成后查看会话状态。权限上限和机器名单由主人核对，已有任务按各自状态和权限核验。
- **恢复**　恢复原范围或大脑，并检查接替结果。需要暂时停止可由主人点暂停，之后按状态恢复（`dot.pause`、`dot.resume`）。归档专业 Dot（`dot.archive`）前处理请求、任务和交接，并归档 Agent，归档后可查看历史。 [Dot 决策实现](../../packages/core/src/handlers/dot.ts)

## 项目和工作区

### 项目

- **入口和命令**　「设置 → 项目 → 登记项目」支持本机目录、服务器现有目录或在服务器克隆。对应 `project.create`、`project.clone`。项目详情的可编辑设置走 `project.update`。本机 `machineId: null`，远端引用已登记机器，项目所在机器登记后固定。
- **字段和影响**　例如 `{name: "演示", rootPath: "/srv/demo", machineId: "<机器 ID>", defaultBranch: "main", docRules: ["docs/**"], copyIgnoredFiles: ["local.example.json"]}`。`docRules` 命中的文件可供 Dot 直接读，Agent 修改时会提供 diff。`copyIgnoredFiles` 是新建 worktree 时从项目根目录复制的相对路径。主人核对这些文件是否适合跟随工作区，尤其是本地认证和环境文件。
- **初始化与检查**　`command_config.propose` 提议 `kind: "init"` 或 `"check"`，字段包括 `name`、`commandLine`、`timeoutSec` 和替换旧条目的 `replaces`。检查可指定 `runOn: {afterReport: true, readOnlyAgents: false, beforeMerge: true}`。主人在收件箱确认命令，修改命令需要重新批准。
- **核验和恢复**　查看登记的机器、根路径、默认分支和命令批准状态。克隆要等结果。初始化或检查失败时查看相应检查记录和输出，恢复原项目值或提议恢复上一条已验证命令并由主人审批。跳过合并前检查属于主人单独决定的操作（`branch.merge.skip_checks`）。 [项目决策实现](../../packages/core/src/handlers/project.ts)

### 工作区

- **入口和命令**　「设置 → 工作区」查看、重新初始化和清理。主人可在新建 Agent 的表单直接新开 Git worktree（`workspace.create`），如 `{projectId: "<项目 ID>", baseRef: "main", shortName: "review"}`。Dot 可发出 `workspace.request`，种类包括 `worktree`、`project_root`、`existing_dir`，登记现有目录时带 `path`。工作区沿用项目所在机器。
- **影响和核验**　创建可能先显示 `creating`，复制文件或跑已批准初始化命令时显示 `initializing`。分派依赖工作区的任务前核对实际路径、分支、机器和 `ready` 状态。失败后核对初始化日志及排队任务结果。
- **恢复**　修复原因后由主人点重新初始化（`workspace.reinit`）。这会重试创建失败的 worktree 或重跑初始化。清理（`workspace.remove`）前检查活跃 Agent 和未提交变更，worktree 清理会涉及磁盘，现有目录只解除登记，项目根工作区不可清理。 [工作区决策实现](../../packages/core/src/handlers/workspace.ts)

## 机器

- **入口和命令**　「设置 → 机器」。登记 `machine.create` 例如 `{name: "build", sshAlias: "build-host", port: null, singleUserAck: true}`。机器名固定。更新用 `machine.update`，可调整 SSH 别名、端口、启用开关及 `settings.paths`、`settings.proxy`、`settings.inheritEnv`、`settings.maxConcurrentHostAgents`。更新某个配置组会整体替换该组。
- **主人确认**　主人确认单人使用、SSH 主机指纹（`machine.confirm_host_key`）、机器身份变化（`machine.confirm_identity`）以及安装 Claude SDK（`machine.install_claude_sdk`）。指纹或身份异常时，先独立核对机器的真实信息，后在主控确认。
- **影响和核验**　用连接、断开、检测界面操作（`machine.connect`、`machine.disconnect`、`machine.refresh`）核对连接状态、远端探测结果、可用执行器和项目路径。连接中的别名、端口和相关机器设置可延至重连生效。先检查远端在跑的进程，再安排需要断开连接的操作。
- **恢复**　恢复原 SSH 或设置，重连并复核身份与探测结果。断连后检查待清理进程，主人按显示的进程列表决定是否放弃跟踪（`machine.abandon_processes`）。删除（`machine.delete`）在有运行进程记录时会被拒绝，且服务端实例目录留待主人另行处置。 [机器字段](../../packages/contracts/src/machine.ts)

## 执行器和模型资料

- **执行器**　在「设置 → 外部智能体」维护。对应 `runtime.create`、`runtime.update`、`runtime.install`、`runtime.probe`、`runtime.delete`。如为现有条目设置 `{runtimeId: "<条目 ID>", defaultModel: "<模型 ID>"}`，也可在支持的条目上配置 `launch`、`modelApi`、`price` 或远端条目的 `remote`。新建条目初始停用。主人核对安装源、认证方式和启动命令，缺少校验和的安装由主人单独确认。内置条目和仍被 Agent 引用的条目有删除限制。
- **执行器核验和恢复**　保存后查看检测状态和认证提示，并在实际目标机器、工作区和档位核验新会话。遇到故障时恢复原模型、启动配置或认证引用，重新检测。也可以先停用故障条目，另行处理正在使用它的任务。
- **模型资料**　在「设置 → 模型资料」维护，走 `model_profile.upsert`、`model_profile.delete`。同一资料可关联 `provider`、`modelIds`、`runtimeKinds`，例如 `preferredRoles: ["implementation"]`、`avoidRoles: ["research"]`、`requiresSupervision: true`。可附带证据的来源、核对日期、置信度，以及按百万 token 计价的 USD 单价和条件。修改资料会影响后续推荐和匹配，已经批准或运行的分工保留原资料快照。保存后核对资料匹配和新分工的模型、档位及报价。恢复时可重填原资料或调整启用状态。 [技能和模型资料字段](../../packages/contracts/src/skills.ts)

## Skills

- **入口和命令**　「设置 → Skills」导入与启停版本，分别走 `skill.install`、`skill.set_enabled`。在「设置 → Dot」以 `dot.update.skillIds` 选择该 Dot 使用的技能。
- **字段和范围**　例如 `skillId: "review-notes"`、`version: "1.0"`、`roles: ["specialist"]`、`targetKinds: ["workspace"]`，配合标题、正文、资源以及所需工具或执行器。标为外部导入的包由主人审查正文和资源后导入。相同技能版本的内容冲突时需换版本号。
- **生效和恢复**　会话记录选定的技能版本、正文及校验信息。核对目录版本、启用状态、Dot 的绑定与新会话快照。恢复时由主人禁用问题版本或取消绑定，有需要时开启新会话以获取当前配置。若同一技能的较新版本停用，快照选择逻辑会跳过该技能，需核对期望版本实际被选中。 [目录与快照实现](../../packages/core/src/handlers/skills-models.ts)

## 预算

- **入口和范围**　「设置 → 预算」通过 `settings.update` 保存平台上限和 Dot 的默认上限。个别 Dot 在详情用 `dot.update`，例如 `{budget: {daily: {kind: "usd", usd: 2}, monthly: {kind: "inherit"}}}`。`none` 清除这个 Dot 的该项上限，`inherit` 使用平台的默认值。任务单详情可提交 `work_order.set_budget`，例如 `{workOrderId: "<任务单 ID>", costUsd: 5}`，`null` 清除。调高任务单预算和周期放行由主人决定。
- **影响和核验**　按平台进程本地时区计算日、月周期。缺单价、走订阅额度和登录方式不明的 Agent 用量不计入。触及上限可能暂停 Dot、阻挡计量工作的新一轮。若启用了打断，也会打断在跑的计量 Agent。核对月度汇总、计价来源、暂停原因和已排队任务。
- **恢复**　恢复原预算值或按设定等周期翻篇。临时放行由主人点「今天放行」或「本月放行」（`dot.resume` 的 `overCap: "daily" | "monthly"`），检查暂停原因是否清除、积压任务是否重新得到调度。 [预算决策实现](../../packages/core/src/handlers/budget.ts)

## 定时任务

- **入口和命令**　主导航「定时任务」管理任务本身，支持 `schedule.create`、`schedule.update`、`schedule.pause`、`schedule.resume`、`schedule.delete`。Dot 可用 `schedule.request` 申请，主人在收件箱通过带 `fromRequestId` 的 `schedule.create` 批准并可调整内容。修改指令会将指令作者标为主人。Dot 可在规则允许时取消自己的申请或任务（`schedule.cancel`）。
- **字段和影响**　例如 `{dotId: "<Dot ID>", title: "周初提醒", instruction: "检查待验收任务并汇报", schedule: {kind: "daily", times: ["09:00"], weekdays: [1]}, timezone: "Asia/Shanghai", catchUp: "skip"}`。也支持 `once` 的当地日期时间和 `interval` 的 `everyMinutes`。`catchUp` 可选 `once` 或 `skip`。到点会向指定 Dot 投递指令，产生执行与模型用量。
- **核验和恢复**　保存后核对时区、下次触发、目标和追补策略，再核对实际投递。发生错误可由主人先暂停，再改回原值并恢复。删除后需按原设置重建。平台最小间隔和每 Dot 上限另见「设置 → 定时任务」。 [定时任务决策实现](../../packages/core/src/handlers/scheduled-task.ts)

## 审批

- **人工处理**　主控收件箱处理待办，`request.respond` 使用请求 ID 和 `optionId` 或 `text` 等字段。平台提案按界面批准或拒绝，运行时审批选项以本次界面提供的值为准。Dot 和 Agent 可提交请求并提供上下文，主人决定高权限、机器授权、项目命令等事项。调用范围见 [命令路由和令牌范围](../../packages/contracts/src/routes.ts)。
- **自动审核**　在「设置 → 自动审核」配置 `settings.update` 的 `approvalReview`。例如 `{enabled: true, reviewSpawns: false, timeoutSec: 30, maxRequestsPerDay: 100, dailyCostUsd: null}` 是相关字段片段。Codex 和 Claude 原生工具审核在新开或恢复会话时生效。内置工具和开启后的派活审核使用配置的独立模型，接收脱敏上下文。缺模型、超时、权限变化或额度条件不足时拒绝。原生审核和独立模型审核的费用条件各自核对。自动审核只决定单次操作，无法提高平台权限上限或授权新机器。
- **核验和恢复**　查看该请求的结论和理由，核对实际执行是否符合批准范围。已有待处理请求也可能受开关变化影响。恢复时由主人调整审核设置，新旧会话分别检查，已结束的请求按需要重新提出。 [自动审核说明](../approval-review.md)

## 私用机器人和私网浏览器

- **私用机器人**　在「设置 → 私用机器人」管理 Telegram、QQ。专用管理接口为 `GET/POST /api/v1/private-bots/:platform`，通过 `action` 选择操作。常用配置有 `botId`、`allow: ["<Dot ID>"]`、`defaultDot`、`features` 和数据发送确认 `disclose: true`。主人在主控输入平台凭据、同意发送私聊指令及必要任务和审批摘要、核对邀请绑定，高风险操作由本人独立核验。仅接受本人私聊。`/settings` 可切换默认负责人、暂停整个 Dot 或申请恢复。`/verification` 可核对或撤回待验证操作。QQ 受 C2C 开通权限和回复窗口限制。
- **机器人核验和恢复**　核对连接状态、账户、默认 Dot 和最近回复状态，可由主人在已绑定私聊检查 `/status` 和 `/inbox`。异常时在主控自检、解绑或停用。自检重连会废止现有按钮，更换凭据会清除绑定。泄露的上游凭据由主人在平台撤销。 [机器人管理界面](../../packages/web/src/pages/settings/BotSettings.tsx)
- **私网浏览器**　在「设置 → 私网浏览器」管理，专用接口为 `GET/POST /api/v1/private-console`。主人选择受信私网 IPv4、端口、证书名称，提供匹配的 PEM 证书链与私钥并确认可达范围。入口只在本次运行期间启用。配对时主人核对设备标识、授权目标、期限和每项预算，例如 `{hours: 8, maxUsd: 1, permissions: []}` 表示只读。可分别授予 `create`、`accept`、`revise`、`control`、`request`、`inbox`、`ask` 和 `plan`。`inbox` 可在目标和预算内回答当前执行器的普通在线提问，以及处理主控明确送入待办的本机项目断网派发。批准单项预算超过 1 美元或工作区写入须由本人独立验证。写入还需设备的派发和写入权限。秘密输入和 MCP 审批留在主控。`ask` 在本次入口内共享同一目标和任务版本的问答，`plan` 允许调用总 Dot 生成临时提案。单独授予 `talk` 后，所选专业 Dot 可独立问答，同时获准规划时也可询问总 Dot。默认仅发送当次问题。开启临时问答后，可携带最近三轮问答。这些模型调用可能计费，均不提供修改配置的授权。查看工作目录需额外允许 `directory`，项目工作区写入同时需要 `request` 与 `write`。
- **步骤和验收**　`steps` 允许核对普通步骤，还需按具体动作授予修订、派发或 `review` 权限。本人在私聊可用 `/step 任务编号` 查看步骤，用 `/review` 核对验收项。人工核对不能改变平台检查结果。普通步骤的具名检查与适用条件可用 `/structure` 完整修订。专用工作流仍由主控办理。
- **负责人和核验**　`dotControl` 允许暂停和申请恢复已授权的专业 Dot，影响它在全部入口的工作。暂停不会停止已启动的执行器。独立核验可由本人在主控输入密钥库口令。可信设备须另获 `verify`，并具有对应动作权限、登记通行密钥且经主控信任后，才能核验获准的派发、步骤核对、人工验收或恢复专业 Dot。只认本次具体动作。任何这些权限都不授予配置代改权。
- **私网浏览器核验和恢复**　核对设备列表、授权到期时间、目标、权限和最近操作。要收回权限可撤销设备或关闭入口，关闭同时撤销设备与待验证操作，已受理工作要另查任务状态。机器身份或授权变化后按入口提示重新配对。 [私网控制台字段](../../packages/contracts/src/private-console.ts)

## API 令牌、供应商和密钥

- **API 令牌**　在「设置 → API 令牌」创建、重命名或吊销（`api_token.create`、`api_token.update`、`api_token.revoke`）。样例 `{name: "只读客户端", scope: "read", expiresAt: "<ISO 到期时间>"}`。范围有 `read`、`operate`、`admin`，具体接口仍受对应路由和业务规则限制。主人在主控生成配对码，授权的客户端按配对流程领取（`api_token.claim`）。凭据由主人和接入客户端直接处理。核对已领取状态、档位、到期时间和最近活动。权限选错或疑似泄露时吊销旧令牌，再按正确范围重新签发。
- **供应商和密钥**　在「设置 → 供应商和密钥」核对供应商地址、定价和密钥引用。供应商走 `settings.update`，密钥走 `secret.put`、`secret.delete`。可用示例密钥引用 `apiKeySecret: "demo-provider-key"`。项目、Dot、执行器和审核等条目按各自字段引用密钥名。真值由主人在主控输入，服务端加密后写入。核对名称与引用关系，并在实际消费者的检测或一次受控请求中核对认证。轮换或删除前查清所有引用。故障时恢复原引用或由主人重新录入有效值。
- **密钥库**　在「设置 → 密钥库」查看模式和锁定状态。解锁、切换模式、修改口令、轮换和重置使用 `/api/v1/vault` 下的专用接口。主人本人输入口令和确认操作，重置会放弃现存密钥，之后需要重填并逐项复查外部连接。发生泄露时由主人先撤销外部凭据，再按需在「设置 → 清除泄露」处理本地记录。 [密钥库接口](../../packages/server/src/http/vault.ts)

## 远程接续和问答

- 私聊使用 `/chat` 明确指定一次独立问答，用 `/settings` 修改本机器人的简洁或详细偏好。任务问答另用 `/ask`。不要把远程入口当作本地配置授权。
- 用 `/pending` 和 `/continue` 核对未办事项。只有本人确认留存和跨端共享的清单才可在另一个获准入口继续。检查原编号、负责人、范围、版本、前置项、预算和回执，结果不明时只查原命令。
- 目标进度只用状态计数和短编号。重启后可以恢复已送达卡片的短期观察，不能恢复原按钮或问答，也不能依据通知判定验收成功。
- 专业 Dot 的交付摘要需本人逐条授权供总 Dot 读取。撤回后重新核对当前证据，不能使用旧副本代替验收。


### 本人远程接续与诊断

- 用 `/goal 任务编号` 或私网页的「整目标影响与控制」核对成员、依赖、版本和在途执行。整组暂停、恢复或取消需要完整成员权限及明确确认。原批准不会因恢复而重新生效。停机回执或费用未明时，请先核实原执行记录。
- 用 `/inbox` 查看原派发，先核对执行器、写入范围和预算。验证只对原申请有效。不要索要口令、交接码或替用户完成验证。此操作不授予配置权限。
- 本人在私聊可用 `/chat + 问题` 和 `/chat > 问题` 主动开启或继续临时问答。主控内存最多保留三轮、最长十五分钟。断线用 `/chat last` 重查，不重复发起模型请求。原端 `/chat clear` 清除并撤销接收副本。交接只允许同一 Dot 的获准本人端，不能复制任何执行授权。
- 跨日接续先查最新版本、原平台结果和当前授权。多位 Agent 对同一产物意见不一致时，把分歧及依据交给本人。反复失败后不要自动续费重试。旧提交只用来核对变更，不能抵作新验收。

## 通过外部 Agent 方案设置已登记对象

先看[提交与批准方式](settings.md#外部-agent-如何提交一份方案)。单次只用一个三字段对象，例如 `{"field":"project.description","target":"prj_1","value":"维护桌面应用"}`。使用实际对象编号。禁止猜测同名对象、修改身份或混入命令。此入口不会新建、安装、登录、绑定或删除对象。涉及职责、模型或费用时务必读清预览，现有任务的授权和执行可能受影响。

| 固定字段 | 值与条件 | 影响 |
| --- | --- | --- |
| `dot.name` | 非空单行，最多 100 字 | 显示名字、名册通知。不能改身份 |
| `dot.charter` | 最多 8000 字 | 影响职责。会撤销受管授权、停止相关执行，交付可能需要修订和重新验收 |
| `dot.orchestrationGuide` | 最多 8000 字或 null | 后续编排提示。不声称已有会话立即采用 |
| `dot.workflowPolicy` | `off` / `ask_before_design_build` | 改后续工作流询问策略，不改历史工作流 |
| `dot.patrolIntervalMin` | 5–1440 的整数或 null。仅 API 专业 Dot，仍须满足模型缓存约束 | null 恢复继承。保存与实际巡检采用分开核对 |
| `dot.model.modelId` | [模型名规则](settings.md#外部-agent-如何提交一份方案)，现有 API 大脑 | 沿用供应商、接口与密钥引用。撤销受管授权并停止相关执行 |
| `dot.model.reasoning` | null / `off` / `minimal` / `low` / `medium` / `high` / `xhigh` | 同上，实际供应商是否支持仍取决于原模型接口 |
| `dot.model.contextWindow` | null 或 1–1000000 的整数 | 同上。只是窗口配置，不能保证供应商接受 |
| `dot.budget.daily` / `dot.budget.monthly` | `inherit` / `none` / 0.01–1000000 的美元金额 | 改费用限制。none 取消此项上限，不自动恢复已暂停 Dot |
| `dot.responsibility.template` | `development` / `computer` / `research` / `writing` / `dedicated` / `custom`。已有职责资料的专业 Dot | 仅推荐偏好。不授权项目、机器或执行 |
| `dot.responsibility.examples` / `dot.responsibility.exclusions` | 最多 2000 字。同上 | 沿用并校验职责版本 |
| `dot.responsibility.defaultDuty` | 最多 80 字。同上 | 同上 |
| `project.name` | 非空单行，最多 120 字 | 显示资料 |
| `project.description` | 最多 8000 字 | 说明资料 |
| `project.defaultBranch` | 安全的 Git 分支名，最多 200 字 | 后续工作区默认分支。不切换已有工作区 |
| `machine.maxConcurrentHostAgents` | 1–16 的整数。身份或主机指纹发生变化且待确认时拒绝 | 仅电脑任务并发。不启停、连接、断开机器或终止已有执行 |
| `runtime.name` | 1–40 字，字母、数字、连字符、汉字。本机条目，名字不得冲突 | 后续按名字选择条目。远端条目名固定跟随机器 |
| `runtime.defaultModel` | 模型名或 null。仅 Claude / ACP / Antigravity。探测提供模型列表时必须在列表内 | 后续未指定模型的新会话。不能改已有运行 Agent 的模型 |
| `runtime.price.inputPerM` / `runtime.price.outputPerM` / `runtime.price.cacheReadPerM` / `runtime.price.cacheWritePerM` | 0–1000000 数字。必须已有完整单价对象 | 美元/百万 token 的后续估算。不改历史花费和真实扣费 |
| `runtime.price.cacheWrite1hPerM` | 同上或 null。null 移除这一可选覆盖 | 同上 |
| `runtime.builtin.maxModelRequests` | 1–1000000 的整数。仅已有 builtin 配置的轻量助手 | 沿用现有模型。重测，不声称现有执行已采用 |
| `runtime.builtin.maxDurationMin` | 1–1440 的整数。同上 | 同上，单位分钟 |
| `modelProfile.name` | 非空单行，最多 120 字 | 保存为用户资料，改变后续推荐显示 |
| `modelProfile.enabled` / `modelProfile.requiresSupervision` | 布尔值 | 后续推荐开关/监督建议。不是真实执行权限 |
| `modelProfile.userNotes` | 最多 8000 字 | 后续模型推荐说明。历史工作流快照不变 |
| `modelProfile.price.inputPerM` / `modelProfile.price.outputPerM` / `modelProfile.price.cacheReadPerM` / `modelProfile.price.cacheWritePerM` | null 或 0–1000000 数字。只允许已有 `sourceKind=user_preference` 且 `sourceUrl=null` 的报价 | 改基础单价，保留已有条件和有效期。不冒充官方报价，不改真实费用 |
| `provider.label` | target 用唯一的供应商 provider 名，值为最多 120 字的单行名称 | 供应商资料变化会撤销相关 Dot 的受管会话授权。先核对在途任务 |
| `provider.price.inputPerM` / `provider.price.outputPerM` / `provider.price.cacheReadPerM` / `provider.price.cacheWritePerM` / `provider.price.cacheWrite1hPerM` | 仅已有单价的供应商。0–1000000 美元每百万 token。最后一项可用 null 清空 | 会撤销相关受管会话授权。只改变估算，不改计费、服务地址或认证 |
| `searchSource.label` / `mcpServer.label` | target 用唯一的已登记来源或服务编号。最多 120 字的单行名称 | 保留其他条目、地址、密钥引用与已选工具 |
| `searchSource.enabled` / `mcpServer.enabled` | 布尔值，编号同上。启用前先请主人核对原地址和工具 | 后续搜集可能向该服务发出查询。不能新增地址、工具或改变审批流程 |
| `skill.enabled` | 布尔值。target 使用已安装技能包记录的 `id`，不能填逻辑 `skillId` 或自行拼接版本号 | 新会话才取新快照。不安装或改写包 |
| `schedule.title` | 非空单行，最多 120 字。未删除且所属 Dot 未归档 | 不改时间、指令或启停状态 |
| `schedule.catchUp` | `once` / `skip`。同上 | 以后错过到点时补一次或跳过。不立即发送指令 |

## 私用机器人方案

先核对平台和 `botId`。QQ 填开放平台应用的 AppID，勿填个人 QQ 号。Telegram 填机器人数字 ID，勿填 Bot Token。两者都用 3–20 位数字字符串，首位不能是零。首次连接可以先只给 `platform` 和 `botId`，主人再从主控表单选择允许的 Dot 和默认 Dot。

- `allow` 若提供，须为 1–100 个不重复的现有 Dot 编号，整体替换列表。`defaultDot` 必须在合并后的授权范围内。不确定其他授权时让主人在表单勾选。
- `features` 只填已确认的功能。QQ 的 `stream` 需要原生 `markdown`，`buttons` 需要原生 Markdown 或已审核的 `template`。模板编号最多 80 个英文字母、数字、下划线或连字符，空字符串可清除。Telegram 仅接受 `buttons` 和 `stream`。

在「设置 → 私用机器人」选择平台，接收已授权客户端提交的方案或粘贴 JSON。只填平台、机器人编号及可选的已有 Dot 范围、默认 Dot 和已获批的平台功能。省略项沿用页面已有设置。主人预览时核对差异，再单独确认填入表单。预览和填表都会清空凭据输入、核验口令草稿与披露同意。

- QQ 纯文本示例为 `{"platform":"qq","botId":"1234567","features":{"markdown":false,"stream":false,"buttons":false,"template":""}}`。流式回复需原生 Markdown，按钮需 Markdown 或已审核的模板。
- Telegram 示例为 `{"platform":"telegram","botId":"1234567","allow":["dot_1"],"defaultDot":"dot_1","features":{"stream":false,"buttons":true}}`。默认负责人须在允许列表中。

本人只在主控表单补录凭据、确认披露和保存连接。更换编号或凭据会清除旧绑定，旧按钮、待核验和未发内容会失效。同一机器人留空凭据沿用已有凭据。首次接入或更换凭据后，由主人生成邀请，在本人私聊发完整绑定指令，并在主控比对身份。勿传入密钥、同意、邀请、核验信息或版本。冲突时刷新并重新核对，禁止覆盖他端变更。连接成功、平台权限可用和消息实际送达要分别确认。
