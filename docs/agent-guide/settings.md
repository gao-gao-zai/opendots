# 全局配置

[返回 Agent 手册](./README.md)

本章供 Agent 解读全局配置、分析影响并起草变更。Agent 不得借用主控浏览器会话、Cookie 或令牌，应把拟改字段、影响、检查办法和恢复值交给主人。

## 配置代改的字段和验证

**先确认对象**　用户问「为什么这么慢」时只检查本单可见的排队记录和配置来源。用户说「把开发助手的巡检改为半小时」时，不能按名字猜对象，也不要列举其他项目里的同名助手。请用户先确认要改哪位助手。如果指当前负责人，可让用户明确说「把本单巡检间隔改为 30 分钟」。如果指另一位助手，请在对应任务里重新确认并单独授权。澄清期间不生成提议，不写入设置。

在 Dot 页遇到这类请求，先引导本人打开对应的受管任务。在本版隔离会话中，本人明确指向本单或本单同名负责人时，输入「半小时」「每隔一个半小时」等时长，可先核对姓名、编号和换算结果，选择替换为 30 或 90 分钟的草稿。替换不发送消息，不授权，不生成提议。仍要本人另行发送明确分钟数，并按字段授权、模型间隔和差异审批流程核对。其他助手、全局设置和否定句不提供本单替换。不得把调整设置的请求当成修改任务内容或暂停任务的授权。

用户明确指定了字段和值且该字段已获准时，本次请求会随附同版本手册中该字段的说明。说明不含现场值，也不增加模型请求。本人可在原隔离会话输入「查看刚才的配置回执」。仅在这一会话只有一个有效字段授权且该授权已经生成过提议时，平台直接核对最新一笔操作，包括恢复提议。撤权、重新授权、重启或授权多个字段后，请本人在主控按编号查验。若使用模型工具核对回执，必须由本人在同一条消息中提供唯一的原操作编号。

本人可在同一主控受管会话输入「分项提议：本单巡检改为 30 分钟；全局并发改为 4」。使用中文分号或换行隔开 2 至 4 项。每个字段均须事先分别授权。主控本地解析，不由模型填写。重复字段、缺少授权或校验失败时不留下部分提议。相同值不生成差异。每份差异须独立批准，全局项逐次验证口令。上一项生效导致其他提议版本冲突时，本人在原主控会话可对仍有授权的未处理字段点击「重新预览此项」。只沿用原目标值，按现值生成新的单项差异。旧卡失效，仍需独立批准。已拒绝、已保存、已过期或已撤权的提议不能这样恢复。已保存项按原回执另行预览恢复并再次批准。

只有本机受管任务的隔离 API 专业 Dot 可按授权查询或提议。只读查询不会开放提议工具。请本人单独发出完整要求，例如「把巡检间隔改为 30 分钟」「把 maxConcurrentAgents 设为 4」「把 patrolIntervalMin 设为继承」。只能提议本轮明确要求的字段和值。每次只能指定表中一个完整标识，不能提交对象、额外字段或任意路径。数字提议使用正整数，只有 `info.maxPages` 也接受 0。只有 `patrolIntervalMin` 可用 `null` 恢复继承。若本单负责人已继承所要求的分钟数，保留继承，不生成覆盖提议。明确清除已有覆盖仍须单独批准。其余十三项都是全局设置，批准或恢复时本人都须在主控重新验证密钥库口令。其他配置由本人在主控操作。

| 工具字段 | 作用范围与核验 |
| --- | --- |
| `patrolIntervalMin` | 只改负责本单的专业 Dot。至少 5 分钟，受模型缓存约束。核对覆盖值或继承来源，再看该 Dot 后续巡检。 |
| `patrol.intervalMin` | 默认巡检至少 5 分钟，检查沿用默认值的专业 Dot 的模型缓存，Claude 外部大脑也按 55 分钟上限核对。单独覆盖的 Dot 保留原值。预览后如有 Dot 新建、修改配置或归档，需重新预览。 |
| `maxConcurrentAgents` | 所有项目共用的 Agent 名额。核对下一次调度，调低不会主动中断已在运行的任务。 |
| `maxConcurrentHostAgents` | 只改本机电脑任务名额。核对本机的排队原因，全局并发和写锁仍可阻止启动。远端限额由本人到对应机器查看。 |
| `info.maxConcurrent` | 信息搜集独立计数。调高可能立即启动排队任务，调低不取消在途任务。查看之后的运行数与队列。 |
| `info.maxQueuedPerDot` | 每个 Dot 各自统计待审批、排队和运行中的信息搜集任务。核对下一次申请是否达到上限，不改变联网审批要求。 |
| `info.maxModelRequests` | 每次搜集最多请求模型多少次，重试和模型自带搜索也计入。剩余一次请求时开始收尾，设为 1 或 2 可能导致无法使用搜集工具。 |
| `info.maxToolCalls` | 每次搜集的工具调用上限，提交结果不计入。调高不扩展可用工具。 |
| `info.maxPages` | 仅限制内置 `fetch_url` 抓取的新网址数，缓存翻页不重复计。0 会阻止内置抓取，仍可使用已配置的搜索和获准的 MCP 工具。它们内部的抓取不计入此限额。 |
| `info.maxCharsRead` | 每次搜集的累计读取字数，最后一次读取可能超出上限。不会扩展可读目录。 |
| `info.maxInputTokens` | 每次搜集累计的输入 token，含缓存读写。模型请求结算后检查并触发收尾，实际用量可能超过上限。 |
| `workspace.initTimeoutMin` | 全局默认初始化超时。原值和新值都须为 1–1440 整数分钟。 |
| `workspace.checkTimeoutMin` | 全局默认检查超时。原值和新值都须为 1–1440 整数分钟。 |
| `info.resultMaxChars` | 每次搜集投递给 Dot 的结果正文长度。截短时可按提示查看已保存内容。 |

表中最后六项在新建信息搜集任务时固定。待批、排队、运行中或去重后复用的旧任务保留原限额。恢复同样只影响之后的新任务。网页抓取上限需等到新建联网搜集任务才能核验。新任务采用新限额时可能仍在等待审批，不能据此认定已执行、联网或产生费用。

全局默认超时仅对未指定超时的新项目命令提议生效。比如「把全局默认检查超时改为 20 分钟」。回执核对新提议采用的默认值，不能据此认定命令获批或已执行。恢复不会改写已经登记的命令，勿为了验证而新提命令。

授权最长 15 分钟，单份差异最长 3 分钟且不超过授权期限。缩短巡检间隔、增加名额或调高限额可能增加费用。回执分别报告保存结果和实际采用情况。巡检间隔在实际发生间隔比较后核对，并发和排队上限在相应的派发或排队规则使用后核对。没有适用任务时将继续等待，请稍后刷新，勿为消除提示启动付费任务。读值不一致时请核对或申请恢复。在主控按原操作编号预览恢复，再批准反向差异。全局设置版本若已变化，即使数值改回也要重新核对，旧提议和旧回执不能覆盖后续修改。

## 从哪里读写

- 网页「设置」按功能分组。「常规」包含并发、失控保护、看门狗、工作区、执行器和默认编排指引。「外部智能体」的内置 Codex 卡片包含 `codex`，「机器」包含 `remote.sshProgram`，「预算」同时包含 `runaway.dailyCostUsd` 和 `budget`。其余按自动审核、供应商和密钥、巡检、Dot、信息搜集、记忆和压缩、Dot 的大脑、定时任务、通知等页面寻找。主题和快捷键存于各浏览器，启动与托盘、全局暂停、令牌、密钥库、数据目录、项目、工作区和运行时条目各有自己的入口。 [设置页面](../../packages/web/src/pages/settings/SettingsPage.tsx) [常规设置](../../packages/web/src/pages/settings/GeneralSettings.tsx)
- `GET /api/v1/settings` 返回当前完整的 `Settings` 对象，路由允许网页会话及有效的只读档或更高档 API 令牌读取。可能包含本机目录、地址、编排指引和密钥名称，交接只摘录必要字段。接口能力和 Agent 的操作授权各自独立。 [读取实现](../../packages/server/src/http/reads.ts) [路由鉴权](../../packages/server/src/http/auth.ts)
- 网页保存对应 `PATCH /api/v1/settings`，JSON 请求体为 `{"commandId":"<本次操作的唯一标识>","patch":{...}}`，也可用 `Idempotency-Key` 请求头传标识。Core 收到的命令为 `settings.update`，其 `payload` 只有 `patch`。成功回执包含 `commandId`、`sequence` 和 `result`，其中 `result` 是解析后的完整配置。成功会写入 `settings.updated` 事件，网页据此刷新缓存。 [HTTP 路由](../../packages/contracts/src/routes.ts) [请求转换](../../packages/server/src/http/commands.ts) [写入实现](../../packages/core/src/handlers/project.ts) [网页缓存](../../packages/web/src/api/cacheUpdates.ts)
- HTTP 写路由对外部程序需要管理档令牌。即使持有管理档，`approvalReview.*`、`codex.*`、`providers`、`remote.*`、`info.model`、`info.searchSources`、`info.mcpServers`、`info.webRequiresApproval`、`info.allowedDirs` 仍由主人在网页修改。外部程序的补丁碰到受限字段、实际替换其父级，或带上该字段的原值，都会因权限被拒。禁止试探或绕过这些限制。 [字段权限检查](../../packages/core/src/handlers/api-token.ts)
- 对象按键递归合并，数组、标量及 `null` 整体替换。用嵌套 JSON，例如 `{"notify":{"kindOnly":true}}`。拼错的字段或点路径键可能被 schema 丢弃而保存成功，要回读实际字段。空对象不会重置一组已有值。只有声明可空的字段才能设为 `null`，可空字段各自定义其含义。数组要先拿到最新列表，再提交目标完整列表，`[]` 会清空。设置补丁没有 `baseRev`，对同一字段或数组的后续写入可能覆盖先前写入。 [合并与校验](../../packages/core/src/handlers/project.ts) [设置契约](../../packages/contracts/src/settings.ts)

## 字段与默认值

表中的默认值来自 `DEFAULT_SETTINGS`。未另列范围的计数为正整数，时间单位由字段后缀标出。写入校验和网页输入控件有时采用不同下限，例如预算页金额输入最小 0.01 美元，`runaway.dailyCostUsd` 的契约接受任意正数或 `null`。 [设置契约](../../packages/contracts/src/settings.ts) [表单规则](../../packages/web/src/pages/settings/settingsForm.ts)

### 并发、失控、巡检与工作区

| 字段 | 默认值与影响 |
| --- | --- |
| `maxConcurrentAgents` | `6`，同时运行的 Agent 总上限，电脑任务也占名额。 |
| `maxConcurrentHostAgents` | `1`，本机电脑任务的额外并发上限，远端机器各用自己的设置。 |
| `runaway` | `toolCallsPerBatch=30`（每批工具调用）和 `modelRequestsPerBatch=40`（每批模型请求）。从一批投递进入 Dot 开始计数，下一批清零，触发后 Dot 暂停。`dailyCostUsd=null` 是每个 Dot 的默认日预算，见下文。 |
| `watchdog` | `intervalSec=30`（巡查周期，正整数秒）。以下各项均以分钟计，须为正数。`runningSilentMin=10`（运行无动静）、`stoppingTimeoutMin=2`（停止超时）、`approvalRemindMin=15`、`approvalRepeatMin=30`（首次及重复审批提醒）、`blockingQuestionMin=10`、`asyncQuestionMin=30`（两类提问提醒）、`drainCommandsMin=2`（中断后等命令退出）、`finishingStuckMin=30`（收尾卡住）、`idleCloseMin=10`（空闲关闭进程）。 |
| `executor` | `maxAttempts=5`（动作最多尝试次数），`steerMergeWindowMs=300`（插话合并窗口，非负整数毫秒）。 |
| `workspace` | `initTimeoutMin=15`、`checkTimeoutMin=10` 是新建项目命令未指定超时时使用的分钟数。既有命令保留其已记录的超时。`maxNewFileMB=50` 用于检查点提交的新文件上限。三项均为正数。 |
| `patrol` | `intervalMin=15`（至少 5 分钟），`stallPatrols=3`（判定停滞的巡检次数）。改全局间隔时检查继承该值、未归档且有 API 模型的专业 Dot。按当前缓存规则，Anthropic 最多 55 分钟，OpenAI 最多 25 分钟，未知供应商跳过此项比较。 |
| `rules` | 事件规则的阈值包括 `repeatedErrorCount=3`（重复错误）、`commandLoopCount=5`（命令循环）、`failedTurnsCount=3`（失败轮次）、`stepAgentsWarn=4`（步骤内 Agent 数提醒）、`unacceptedHours=2`（未接任务单的小时数，正数）。 |
| `dots` | `mailPerPairPerHour=20`、`dotWakesPerHour=30`、`workOrdersPerHour=20` 分别限制每对 Dot 的邮件、Dot 唤醒和任务单。`boardMaxChars=12000`、`forwardedReportMaxChars=8000`、`forwardedReportsMax=5` 限制公告板和转发报告。`mailMaxDepth=8` 可取 1–50，原始邮件深度为 0，回复比上一条加 1。`pendingProposalsMax=3` 可取 1–20，限制待处理的 `dot_propose`。 |
| `defaultOrchestrationGuide` | `null`，专业 Dot 没有自定义编排指引时使用。`null` 回到内置指引。 |
| `defaultChiefOrchestrationGuide` | `null`，总 Dot 的对应默认指引，指导拆分、下单和跟进。`null` 回到内置指引。 |

[并发调度](../../packages/core/src/schedule.ts) [巡检缓存校验](../../packages/contracts/src/cache.ts)

### 外部程序、模型、审核与预算

| 字段 | 默认值与影响 |
| --- | --- |
| `codex` | `binary=null` 从 PATH 找程序，`codexHome=null` 使用默认 Codex 家目录，`defaultModel=null` 交给运行时选默认模型。前两个非空时填绝对路径。`windowsSandbox="auto"`，也接受 `"mxc"` 或 `"elevated"`。保存后在内置 Codex 卡片查看检测结果。 |
| `agents` | `defaultRuntime="rt:codex"`。用于未指定运行时的 `agent.create` 和支持默认运行时的新版 `agent_spawn`。第 3 版工具的 `agent_spawn` 固定用 `rt:codex`。填已有可用条目的 ID，具体任务仍要满足目标、可用能力和权限要求。 |
| `dotBrain` | 外部大脑设置。`idleStopMin=30`（非负分钟，0 表示常驻），`codexAutoCompactFraction=0.9`（Codex 自动压缩占窗口比例，0.05–1）。`toolTimeoutSec=120`、`compactTimeoutSec=600`、`summaryTimeoutSec=300` 分别为 MCP 调用、压缩、摘要的秒数。`claudeCacheTtl="1h"`，也可设 `"5m"`。`reseedMaxChars=10000` 限制 Claude 钩子能直接补回的字符数。 |
| `remote` | `sshProgram=null`。Linux 等使用 PATH 查找，Windows 使用 `%SystemRoot%\System32\OpenSSH\ssh.exe`。自定义值填本机存在且可执行的绝对路径，下次拨号生效。 |
| `providers` | 默认 `[]`。每条含 `provider`（pi-ai 供应商键）、`label`，可带 `baseUrl`、`apiKeySecret`（都默认 `null`）和 `price`。价格以美元／百万 token 计，填 `inputPerM`、`outputPerM`、`cacheReadPerM`、`cacheWritePerM`，可另填 `cacheWrite1hPerM`，允许 0。密钥字段只填密钥库名称。更改提供方可能撤销受影响 Dot 的 API 上下文及停止相关执行。 |
| `approvalReview` | `enabled=false`，优先用原生审核。独立模型仅审核支持的内置 Agent 工具请求以及可选的派活请求，由 `reviewSpawns=false` 控制派活。独立 `model=null`，配置它时供应商与模型名必填且非空。`timeoutSec=30`（5–120 秒）、`maxRequestsPerDay=100`（1–10000）、`dailyCostUsd=1`（正数或 `null`）约束独立模型审核。超时、达到审核限额或设了金额上限却无法核价时拒绝本次请求。原生审核在新开或恢复 Agent 会话时生效。独立审核缺少模型会拒绝相关请求，费用软上限可能被最后一次请求略微超过。审核结论仍受平台权限约束。 |
| `budget` | `dotMonthlyUsd=null`、`totalDailyUsd=null`、`totalMonthlyUsd=null`，分别为每 Dot 默认月预算、全平台日预算及月预算，非空值至少 0.01 美元。每 Dot 默认日预算在 `runaway.dailyCostUsd`，单个 Dot 可继承、覆盖或明确不设。预算针对可计量花费，涵盖 Dot 本身、信息搜集和有计量的 Agent。全平台还计入主人直接派出的有计量 Agent。`warnPercent=80`（1–100），`autoResume=true`（周期切换后自动恢复符合条件的预算暂停），`interruptMetered=true`（到上限打断在跑的有计量 Agent）。 |

`ModelRef` 用于 `approvalReview.model` 和 `info.model`。基本值为 `{"provider":"openai","modelId":"<已配置的模型 ID>"}`，还可填 `reasoning`、`baseUrl`、`apiKeySecret`、`contextWindow`，这四项默认 `null`，窗口非空时为正整数。密钥用名称引用。要切换整个模型配置时，先核对之前的可空字段，直接发送新 `provider`、`modelId` 会保留旧对象中的自定义地址、密钥引用及窗口等值，须显式填入所需值或 `null`。 [模型结构和价格](../../packages/contracts/src/entities.ts) [自动审核条件](../../packages/core/src/approval-review.ts) [审核设置页](../../packages/web/src/pages/settings/ApprovalReviewSettings.tsx) [预算计算](../../packages/core/src/cost.ts)

### 信息搜集

`info.model` 默认为 `null`，未配置时 `info_search` 会报错。以下控制信息搜集任务，派发任务前还要检查 Dot 的模式权限。 [信息搜集处理](../../packages/core/src/handlers/info.ts) [信息搜集页面](../../packages/web/src/pages/settings/InfoSettings.tsx)

| `info` 子项 | 默认值与影响 |
| --- | --- |
| `maxConcurrent` / `maxQueuedPerDot` | `3` / `5`，平台同时运行数和每 Dot 的在途上限，后者含待审批、排队和运行中的任务。 |
| `maxModelRequests` / `maxToolCalls` | `25` / `50`，每项任务的模型请求、工具调用上限。 |
| `maxPages` / `maxCharsRead` / `maxInputTokens` | `20` / `500000` / `1500000`，页数、读取字符、输入 token 上限。`maxPages` 可为 0。 |
| `maxCostUsd` / `timeoutMin` | `null` / `10`。前者是任务费用上限（正数美元或不设），后者为正数分钟。 |
| `resultMaxChars` / `fetchMaxBytes` / `webQuestionMaxChars` | `8000` / `5242880` / `2000`，分别限制结果字符、单次抓取字节和网页模式问题字符。 |
| `webRequiresApproval` | `false`。为 `true` 时网页模式任务须先由主人批准。 |
| `allowedDirs` | `[]`，仅供总 Dot 的本地模式读取，填平台主机的绝对目录。HTTP 拒绝根目录、等于或包含用户主目录、数据目录、主密钥所在目录的路径，以及落入后两者内部的路径。Windows 还拒绝 UNC、设备路径、盘符相对路径。检查同时考虑可解析的真实路径，符号链接也可能被拦截。 |
| `searchSources` | `[]`。条目含 `id`、`kind`、`label`、`enabled`，可带 `baseUrl`、`apiKeySecret`。种类为 `brave`、`tavily`、`searxng`、`model_native`（实验）、`deepseek`。DeepSeek 未填地址时用默认搜索服务地址，须提供密钥名称。 |
| `mcpServers` | `[]`。条目含 `id`、`label`、`url`、`enabled`、`allowedTools`，可带 `tokenSecret`。先在网页列出并勾选工具，名单记录 `name`、`description`、`inputSchema`、`hash`。远端工具说明或结构改变导致哈希不一致时，需重新核对并选择。 |

「试搜」和「列出工具」会访问远端，试搜可能消耗额度，留给主人执行。 [目录校验](../../packages/server/src/info/settings-check.ts) [探测接口](../../packages/contracts/src/routes.ts)

### 上下文、记忆、定时任务与通知

| 字段 | 默认值、写入范围与影响 |
| --- | --- |
| `usage` | `warnAbsoluteTokens=150000`（1000–10000000），`warnFraction=0.8`、`hardFraction=0.95`（两者均 0.05–1，硬上限比例必须严格大于触发比例）。普通压缩触发点取绝对 token 数与窗口乘以触发比例的较小值。硬线用于拦截超量请求并触发紧急处理。 |
| `compaction` | `keepRecentTokens=20000`（0–2000000，保留原文）、`reserveTokens=16384`（1–65536，摘要回复预留）、`flushMaxModelRequests=8`（1–100）、`flushMaxToolCalls=20`（1–500，后两项约束存记忆轮次）、`userMessagesMaxChars=6000`（0–50000，带进新会话的用户原话）、`summaryMaxChars=30000`（1000–200000）、`autoFailuresMax=3`（1–100，自动压缩连续失败上限）、`maxPerHour=6`（1–120，自动和紧急压缩每小时次数上限）。改动下次压缩时生效。 |
| `memory` | `indexMaxLines=200`（1–5000），`indexMaxBytes=25600`（1–262144，UTF-8 字节），索引限制下次压缩或开新会话时生效。`entryMaxChars=8000`（1–20000）、`maxEntriesPerDot=500`（1–10000）、`profileMaxChars=4000`（1–20000）限制之后的写入，用户档案会随每个 Dot 的请求发送。 |
| `schedules` | `minIntervalMin=60`（15–1440，最低间隔的分钟数），`maxPerDot=10`（单个 Dot 的定时任务上限）。另有固定的每 Dot 3 条待批定时任务申请上限。 |
| `notify` | 浏览器系统通知的全局分类开关。`pendingRequests`（待处理请求）、`dotQuestion`、`workOrderFinished`、`dotTrouble`、`budget`、`vault`、`machineLink` 默认 `true`，`scheduleFired`、`agentTurnEnded` 默认 `false`。`suppressWhenFocused=true` 时前台有焦点只显示页内提示，`kindOnly=false` 可改为 `true` 以隐藏系统通知正文。各浏览器还要允许系统通知。 |

压缩与记忆表格列出额外的写入校验范围。旧配置若已有超出这些范围的值，原有问题会保留，Core 拒绝补丁新引入的范围或比例问题。默认值仅用于补齐缺失字段，也可作为主人决定恢复目标时的参照。 [范围与比例校验](../../packages/contracts/src/settings.ts) [记忆和压缩页面](../../packages/web/src/pages/settings/MemorySettings.tsx) [通知页面](../../packages/web/src/pages/settings/NotifySettings.tsx)

## 主人确认用的最小载荷

以下各段是独立的 `PATCH /api/v1/settings` 请求体示例，供 Agent 对照字段和起草变更，主人按对应网页字段实际保存。新的独立操作使用新的命令标识，重试同一操作且内容相同时沿用原标识。

把 Agent 总并发改为 4。

```json
{"commandId":"settings-example-001","patch":{"maxConcurrentAgents":4}}
```

把新建联网搜集任务的内置 `fetch_url` 抓取上限设为 0，保留搜索能力、已授权的 MCP 工具和当前联网审批要求。

```json
{"commandId":"settings-example-006","patch":{"info":{"maxPages":0}}}
```

把压缩触发比例改为 75%，硬线改为 90%，保留当前绝对触发点。

```json
{"commandId":"settings-example-002","patch":{"usage":{"warnFraction":0.75,"hardFraction":0.9}}}
```

设置每 Dot 的默认日预算为 2 美元，保持其他失控保护阈值。

```json
{"commandId":"settings-example-003","patch":{"runaway":{"dailyCostUsd":2}}}
```

主人在「机器」中清空本机 SSH 程序的自定义值。此字段仅可通过主人网页会话改动。

```json
{"commandId":"settings-example-004","patch":{"remote":{"sshProgram":null}}}
```

启用通知隐私选项，只显示种类。

```json
{"commandId":"settings-example-005","patch":{"notify":{"kindOnly":true}}}
```

## 验证与恢复

1. 保存前核对当前值、改动路径和继承关系。记下要改字段的原值。数组或多字段模型要保存可供恢复的原配置，交接时仅提供必要字段和密钥名称。
2. 保存后回读当前值并对照预期差异。遇到 `bad_request` 时依据消息检查数据类型、范围、巡检缓存、目录或关联字段。遇到 `forbidden` 时由主人核对字段是否仅网页可改。若请求超时，先刷新并核对实际字段。确需重试且内容相同时沿用原标识。
3. 用对应运行结果验证生效。并发检查后续调度是否按新名额进队，压缩检查下一次压缩记录，通知在允许系统通知的浏览器验证前后台行为，Codex 看重新检测的结果，SSH 程序等下一次经主人发起的连接验证。保存成功证明配置已写入，外部地址、模型、目录可读性和用量计价还取决于实际运行环境。
4. 如需恢复，主人以原值提交反向补丁，再回读和观察。期间有其他改动时先比较最新状态，只撤回本次改动。恢复配置可以影响之后的处理，已发生的费用、已发出的通知、被停止的执行等须各自处理。预算暂停的 Dot 视原因确认是否需要在网页恢复。 [预算处理](../../packages/core/src/handlers/budget.ts)

### 多个字段同时获准时核对回执

请本人明确指定字段，例如「核对 patrolIntervalMin 的最近回执」或「查看全局默认检查超时的最近回执」。只核对本单本轮有效授权下该字段的最近提议，不将回执发给模型。若只有模糊的「最近配置」且存在多个授权，请先确认字段。重启或重新授权后改用原操作编号。恢复提议仍要核对写后版本，由本人再次批准。手册与运行版本、配置、命令、对象或远程权限契约失配时停止代改。
