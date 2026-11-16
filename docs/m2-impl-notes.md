# 里程碑 2 实现笔记

记录写代码时对 `m2-spec.md`（草案 v0.2）的补充和细化。这些都没有推翻 `decisions.md` 里已有的决定，只是 spec 没写到、或者写得和代码对不上，实现时必须定下来的细节。

## 第 0 步：契约、迁移和横切的钩子

第 0 步把第 7 节列出的命令、事件、动作、设置字段、路由一次在 `packages/contracts` 里定全，迁移 003 和投影版本 2 做完，横切的钩子挂好。后面并行的 A–H 块不再改 contracts，只填自己文件里的空实现。

第 0 步之后 M1 的行为不变：没有 role 的 Dot 一律是专业 Dot；不调用新命令时，投递、提示词、工具集和 M1 逐字节相同（工具集有测试：`server/src/dot/tools.test.ts` 核对 V1 工具集 JSON 的 SHA-256 和 M1 的一样）。例外见下面第 1 条。

### 1. 和 m2-spec 不一致的地方

| 位置 | spec 怎么写 | 实际怎么做 | 为什么 |
| --- | --- | --- | --- |
| 事件快照 | 第 0 步"所有现有输出逐字节不变" | 新写出的 `*.updated` 事件里，实体快照多了第 2 节的新字段（`role`、`patrol`、`toolCalls`、`tool` 等，取默认值） | 事件存的是实体的整份快照，contracts 一加字段，快照就带上。投递、提示词、工具集没变 |
| `dot_messages` 的状态板 | 7.7"`dot_messages`（`board` 放在 payload 里）"，不改表 | 003 给 `dot_messages` 加了一列 `board_json`（可空），`store/tables.ts` 读写它 | 这张表没有 `payload_json`，`message_json` 只放 pi 的消息。3.3"读基线"要读每条消息的 `board`，不存就丢了 |
| upcast 的写法 | 7.7 照 `upcastCommandConfig` 写 `upcastDot`、`upcastDotSession` 等七个函数 | 写成一个 `upcastEntity(c, e)`（`core/src/memory.ts`）：按 `M2_FIELDS` 表列出每个集合的新键，缺哪个就用 contracts 里 zod 定义的默认值补（`schema.shape[k].parse(undefined)`），什么都不缺时原样返回同一个对象 | 默认值只写在 contracts 一处，不会出现 TS 里再抄一份对不上。设置也照样补：`settings.updated` 投影时先 `Settings.safeParse`，失败退回原值 |
| `callerDot` 找不到会话 | 3.2 只说"不是当前会话、或者在 rotating，照 M1 返回 conflict" | 命令编号格式不对、或者编号里的会话不存在，都返回 `forbidden` | 都是"认不出调用方"，和格式不对同一类。M1 的测试只看 `ok: false` |
| `doRotate` | 3.6 第 2 条：改成 `dotToolJsonSchemas(dot.role)`，写入 `toolsetVersion: 2` 和 `board` | 第 0 步照旧用 M1 那一份：`dotToolJsonSchemasV1()`，`toolsetVersion: 1`，`board: null` | 第 0 步要求工具集逐字节不变；按身份生成工具集和状态板是 E 块的事 |
| `parseToolParams` | 按身份取表 | 不管会话的 `toolsetVersion`，都按里程碑 2 的表解析 | 3.6：新参数都是可选的，旧会话按旧结构调用照样能过。`isDotTool(role, name)` 同理 |
| `server/src/types.ts` 的 `EffectHandlers` | 第 10 节：`info.run` 在这里转调 | 不用改：它是 `{ [T in EffectType]: ... }`，contracts 一加 `info.run` 就要求有；实际的转调挂在 `effects/registry.ts` 的 `createEffectHandlers` | — |
| `stepAgentWarning` 的调用点 | 第 10 节："`plan.ts` 的 `plan.update`" | `plan.update` 的处理函数在 `handlers/workorder.ts`（`plan.ts` 只有 `mergeSteps`、`validatePlan` 等辅助函数），调用点挂在那里：逐步问一遍，有提醒才在结果里加 `warnings`（字符串数组）。`agent.spawn` 里传 `stepId: null`（`agent.spawn` 没有步骤参数），有提醒才在结果里加 `warning`（一个字符串）。没有提醒时两处的结果都和 M1 一样 | 照代码的实际位置 |
| `USER_ONLY_COMMANDS` | 3.2 的表列了八条，另说"把 M1 里只该由你发的其他命令也核一遍" | 核过之后加了 M1 的 16 条：`project.create`、`project.update`、`command_config.propose`、`dot.resume`、`dot.retry`、`dot.session.start_new`、`dot.message.send`、`agent.interrupt`、`agent.reopen`、`workspace.remove`、`workspace.reinit`、`notification.read`、`secret.put`、`secret.delete`、`secret.purge_leak`、`codex.windows_sandbox.setup`。`dot.pause` 不在里面（预算暂停由运行时以 `actor=runtime` 提交） | 源码和测试里都没有以别的身份提交它们的地方 |
| `actor=dot` 能提交哪些命令 | 3.2 的表只说每条命令要哪种身份，没说别的命令 | `decide.ts` 加 `DOT_COMMANDS`：表里专业 Dot、总 Dot、两种都行三行的 16 条。`actor=dot` 提交别的命令（`watchdog.fire`、`dot.pause`、`runtime.reconcile`、`info.usage`、执行器回报等）一律 `forbidden`"Dot 不能提交这条命令" | 运行时只以 dot 身份提交工具调用（`runtime.ts` 里只有一处），不加这一条，绕过工具集的调用能冒充看门狗、执行器 |
| `callerDot` 在哪里调 | 3.2：各处理函数里调 | `decide()` 对 `actor=dot` 的命令在调处理函数之前先调一次；处理函数里要用调用方时再调，结果一样 | 还没实现的命令（`dot.mail.send`、`info.start` 等占位）和以后新加的命令也先过这一关，不靠各块记得调。副作用：`actor=dot` 的载荷里写了不存在的 `dotId`，现在先返回 `forbidden`（以前是 `not_found`） |
| `branch.merge` 挂的任务单 | 3.2：要专业 Dot；没单独说任务单 | 任务单存在、但不是这个 Dot 办理的，`forbidden`"这张任务单不属于你"（和 `workspace.request` 一样）；编号不存在时照 M1 放行 | 2.4"任务单只能由办理方更新"；M1 不核对，别的 Dot 的单会出现在合并结果和以后的任务单详情里 |
| `Notification` | 第 2 节只加了 `kind` | 加 `workOrderId`（可空，默认 null；`notifications` 表不加列，按 payload 查）。`notify()` 的第五个参数可以带 `workOrderId`；`upcastEntity` 给 M1 的通知补 null | 5.3"同一张单的 `work_order_stalled` 通知只留一条"要按任务单找到那条通知；网页也要从通知链到任务单。contracts 在第 0 步之后不能改 |
| `allowedDirs` 的核对 | 7.2 的表：`settings.update` 按 4.6 校验 | 决策函数里不做；HTTP 层提交 `settings.update` 之前调 `HttpAppDeps.checkSettingsPatch(patch)`，返回理由就 400、不提交。第 0 步没接上，不核对 | 要知道文件系统根、主目录、数据目录、主密钥所在目录，决策函数是纯函数，拿不到。`settings.update` 只许你发，只从 HTTP 来 |
| `watchdog.fire` 的三条新规则 | 第 10 节没写占位 | `model_patrol`、`work_order_deadline`、`work_order_unaccepted` 拒绝"未实现：<规则>" | `switch` 里没有这几种时命令被接受却没有事件，`decide` 会抛内部错误 |
| 以 `actor=user` 提交 Dot 的命令 | 没写 | 照 M1 放行：`callerDot` 返回 null，`requireRole` 核对载荷里的那个 Dot | M1 的测试大量以 user 提交 `agent.spawn`；HTTP 路由里没有这些命令，网页提交不了 |
| 巡检间隔的核对 | 5.2：`dot.create`、`dot.update`、`settings.update` 违反时拒绝 | 第 0 步就写好了：`handlers/dot.ts` 的 `checkPatrolInterval`；`settings.update` 改了默认间隔时，逐个核对没设自己间隔的 Dot | 三处的规则一样，不归哪一块；放到 A 块会和别的改动缠在一起 |

### 2. spec 没写清、自己定的名字和形状

**contracts**

| 名字 | 位置 | 形状和说明 |
| --- | --- | --- |
| `SpecialistDotToolsV1`、`dotToolJsonSchemasV1()`、`DotToolNameV1` | `tools.ts` | M1 那张表原样留着，给 `toolsetVersion` 1 的会话（和第 0 步的 `doRotate`）用。原来的 `DotTools`、无参的 `dotToolJsonSchemas()` 去掉了 |
| `DOT_TOOLS`、`isDotToolOf(role, name)`、`DotToolJsonSchema<N>` | `tools.ts` | `DOT_TOOLS = { chief, specialist }`。`isDotToolOf` 用 `Object.hasOwn`，`toString` 之类不算工具 |
| `DotToolName<R = DotRole>` | `tools.ts` | 不给身份时是两种身份的并集 |
| `TOOLSET_VERSION = 2` | `entities.ts` | 当前工具集版本 |
| `OPENDOTS_TOOL_SERVER = "opendots"`、`ItemTool { server, name }` | `entities.ts` | `Item.tool`（`tool_call` 条目用）；`DriverItem.tool` 可选 |
| `WorkOrderRefs`、`emptyWorkOrderRefs()`、`RefList` | `entities.ts` | `{ branches, commits, paths, agentIds }`，每项最多 50 条、每条 ≤ 300 字，默认空数组 |
| `ForwardedReportRef { agentId, turnId }`、`WorkOrderStall` | `entities.ts` | 停滞检测的计数：`count`、`level`、`lastCheckedAt`、`lastErrorSignature`，都有默认值 |
| `InfoScope`、`InfoLimits`、`InfoResult`、`InfoFailure`、`InfoUsage`、`emptyInfoUsage()` | `entities.ts` | `InfoLimits` 是登记时从 `settings.info` 取的上限快照（9 项）；`InfoUsage` 7 项，全默认 0 |
| `INFO_TASK_TERMINAL`、`InfoFailureKind` | `enums.ts` | 结束状态 `completed`、`failed`、`stopped`、`interrupted`；失败分类 `timeout`、`limit`、`model`、`interrupted`、`stopped`、`other` |
| `DecisionsNeeded`、`ForwardReportInput`、`WatchdogRule` | `commands.ts` | `WatchdogRule` = M1 的 7 条 + `model_patrol`、`work_order_deadline`、`work_order_unaccepted`；`watchdog.fire` 加可选的 `extra.activity`（Agent 最后一次动静的时间，看门狗从内存带进来） |
| `EffectResults["info.run"]` | `effects.ts` | 按 `status` 分：`completed { result, usage }`；`failed` / `stopped { failure, partial, usage }`（`partial` 可空） |
| `ids.infoUsage(infoTaskId, n)` | `ids.ts` | `cmd:info:<id>:<n>`，运行器每次模型请求之后提交 `info.usage` 用 |
| `dotToolCommandSessionId(commandId)` | `ids.ts` | 从 `cmd:dot:<会话>:…` 取会话编号，不是这个格式返回 null |
| `cacheTtlMin(model)`、`patrolIntervalProblem(interval, model)`、`CACHE_TTL_MARGIN_MIN = 5` | 新文件 `cache.ts` | Anthropic 60、OpenAI 30、其余 null（不校验）。`patrolIntervalProblem` 返回拒绝理由或 null |
| `PATROL_MIN_INTERVAL_MIN = 5`、`SearchSourceConfig`、`McpServerConfig`、`McpAllowedTool` | `settings.ts` | 搜索来源 `kind`：`brave`、`tavily`、`searxng`、`model_native`。MCP 工具勾选时存 `name`、`description`、`inputSchema`、`hash` |
| `PROBE_ROUTES` | `routes.ts` | `POST /info/search-test`、`POST /info/mcp-servers/:id/tools`，配套 `InfoSearchTestRequest`、`SearchHit`、`InfoSearchTestResponse`、`McpToolsResponse` |
| `DotListItem`、`DotHierarchy`、`HierarchyDot`、`HierarchyAgent`、`InfoLogEntry`、`InfoPage` | `routes.ts` | 新读接口的返回形状（见文件里的注释）。`READ_ROUTES` 里 `/dots/hierarchy` 排在 `/dots/:id` 前面 |
| `WorkOrderDetail` | `routes.ts` | `GET /work-orders/:id` 的返回：`WorkOrder & { agents, infoTasks, dotMails }`。计划、结果、待决策问题、引用、`forwardedReports`、`stall` 都在 WorkOrder 上；"相关的 Dot 消息"取挂在这张单上的 DotMail。WorkOrder 的字段照旧在最外层，M1 的网页照样能读 |
| `Notification.workOrderId` | `entities.ts` | 见第 1 节 |
| 新命令的写接口 | `routes.ts` | `POST /agents`（`agent.create`）、`/agents/:id/handover`、`/agents/:id/archive`、`POST /workspaces`（`workspace.create`）、`/info-tasks/:id/stop`（`info.stop`） |

**core**

| 名字 | 位置 | 说明 |
| --- | --- | --- |
| `callerDot(d, cmd)`、`roleOf(dot)`、`requireRole(d, dot, role)`、`requireOwnedBy(caller, ownerDotId, what)`、`requireAccepted(d, wo)` | `handlers/helpers.ts` | 3.2、2.4。拒绝的文字：总 Dot 做专业 Dot 的事 →"总 Dot 不能这样做：它不派 Agent、不办任务单，只能只读查看（D-104）"；不是自己的 →"这个 Agent 不归你管"/"这个请求不归你管"；没接受 →"先用 work_order_update 接受任务单"（`invalid_state`） |
| `AGENT_RUNNING`、`nextRunningSince(prev, status, now)` | `handlers/helpers.ts` | `starting`、`running`、`finishing` 算在跑；进入时记时间，在三者之间转不变，离开清空。`setAgent` 状态变了就算一次，归档清空 |
| `noteAgentUpdate(d, a, kind, text)` | `handlers/helpers.ts` | 没有 Dot 的 Agent（6.2）：`interim`、`user_agent_action` 丢掉；`check_result`、`check_artifacts`、`scope_violation` 并进**同一条命令里**刚写的那条 `agent_update` 通知（找不到就不发）；其余发 `agent_update`，标题按种类（"Agent「标题」交回了汇报"等），正文取前 500 字 |
| `Draft.isNewInDraft(c, id)` | `draft.ts` | 这个实体是这条命令里新建的（上面的合并用） |
| `checkDotActsOnAgent` | `handlers/agent.ts` | `agent.message.send`（from dot）、`agent.stop`（by dot）共用：有调用方时要专业 Dot、Agent 归它；没有调用方时要 Agent 有 Dot 且是专业 Dot |
| `newAgentRecord(d, f)`、`newWorkOrderRecord(f)` | `handlers/agent.ts`、`handlers/workorder.ts` | 新建实体时补默认值，B 块的 `agent.create` 和 A 块的 `work_order.create` 可以直接用 |
| `checkPatrolInterval(d, interval, model)` | `handlers/dot.ts` | 见第 1 节 |
| `USER_ONLY_COMMANDS` | `decide.ts` | 在调用处理函数之前核对，`forbidden`"这条命令只能由用户发" |
| `DOT_COMMANDS` | `decide.ts` | 见第 1 节。和 `USER_ONLY_COMMANDS` 不相交（有测试） |
| `notify(d, kind, title, body, { dotId, agentId, workOrderId })` | `handlers/helpers.ts` | 加了 `workOrderId`。C 块的 `work_order_stalled`、`work_order_overdue`、`work_order_unaccepted`，A 块的 `work_order_closed` 都带上 |
| `upcastEntity(c, e)` | `memory.ts` | 见第 1 节 |
| `ResultCtx<T>` | `handlers/results.ts` | 导出给 `info.ts` 的 `onInfoRunResult` 用 |
| `InfoTaskStopOutcome { infoTaskId, before, outcome }` | `handlers/info.ts` | `stopInfoTasksOf` 的返回：`outcome` 是 `stopped`（当场停下）或 `stopping`（在跑，等执行器停） |
| `reconcileInfoTasks(d)` | `handlers/info.ts` | 7.8 第 1 条的钩子，返回写进重启摘要的行；为空时摘要和 M1 一样 |
| `dotCommandIdFor(view, body, position)` | `testing.ts` | 测试外壳用：`actor=dot` 没给命令编号时补 `cmd:dot:<当前会话>:<position>:0`，调用方按载荷的 `dotId`、Agent 或请求所属的 Dot 猜，只有一个 Dot 时就是它。`CoreSim.try` 和 testkit 的 `Scenario.try` 都用它（Scenario 的中间段用随机串，重启后接着用同一个数据目录不会撞上旧回执）。不补的话 M1 测试里以 `actor=dot` 直接提交的命令都会被 `callerDot` 拒绝 |

**重启摘要里没有 Dot 的 Agent**（7.8 第 2 条）：接在 M1 那句统计后面，每个 Agent 一段，空行隔开：

```
你直接管的 Agent「标题」（编号）：
被中断：
- …
没有送达的消息：
- 给「标题」：…
还没送到的答案：
- …
```

什么都没有的 Agent 不写；没有这类 Agent 时摘要和 M1 一样。

**server**

| 名字 | 位置 | 说明 |
| --- | --- | --- |
| `parseToolParams(role, name, raw)`、`isDotTool(role, name)` | `dot/tools.ts` | 这个身份没有的工具报"没有工具 X" |
| `ReadToolContext.role` | `dot/read-tools.ts` | 由 `runRead` 从 `dot.role` 填（没有 role 的按专业 Dot） |
| `runRead(role, …)` | `dot/runtime.ts` | 第 0 步总 Dot 一律报"没有工具"（E 块加总 Dot 的查询工具） |
| `InfoEffectDeps`、`createInfoRunHandler(deps)` | 新目录 `info/index.ts` | `EffectRegistryDeps.info?` 带进来 |
| 表映射 | `store/tables.ts` | `dots.role`（M1 留下还没 upcast 的按 `specialist` 写）；`work_orders.issuer_dot_id`、`dedupe_key`；`dot_messages.board_json`；`dot_mails`、`info_tasks` 两张新表 |
| `PROJECTION_SCHEMA_VERSION = 2` | `store/projector.ts` | 启动时 `ensureProjections` 看到版本不同就按事件重建 |
| `HttpAppDeps.checkSettingsPatch?(patch)` | `http/deps.ts`、`http/commands.ts` | 见第 1 节。返回拒绝理由（400 `bad_request`），null 放行 |
| `InfoProbes { searchTest(req), mcpTools(serverId) }`、`HttpAppDeps.infoProbes?` | `http/deps.ts` | 两个探测接口的实现由 D 块给（`server/src/info/`），G 块的 `info-probes.ts` 注册路由时调用，这样 G 不用直接依赖 D 的文件。没接上时路由返回"未实现" |

**web**：新枚举值的中文名先给了最简单的（`i18n/zh.ts`），收件箱里两种新平台请求排在工作区申请那一档，Agent 列表里没有 Dot 的显示为空。F 块细化。

### 3. 每一块要填的空实现

| 块 | 文件 | 函数 / 位置 | 现在的样子 |
| --- | --- | --- | --- |
| A | `core/src/handlers/dot.ts` | `dot.propose` | `reject("bad_request", "未实现")` |
| A | 同上 | `dot.create`：`role === "chief"`、`proposalRequestId` 非空 | 拒绝"未实现：总 Dot"/"未实现：按建议创建"，实现时去掉；新建专业 Dot 给其他 Dot 投 held 的名册通知（3.6 第 4 条）还没做 |
| A | 同上 | `dot.update`：总 Dot 改 `projectIds`、`permissionCeiling` 拒绝；名字、职责、`projectIds` 变了投 held 的 `platform_notice` | 还没做（改 `role` 已经拒绝，巡检间隔已经核对） |
| A | `core/src/handlers/dotmail.ts` | `dot.mail.send` | 拒绝"未实现" |
| A | `core/src/handlers/workorder.ts` | `work_order.create` | 拒绝"未实现" |
| A | 同上 | `work_order.open` 的 `adoptAgentIds` 非空；`work_order.update` 的 `status: "rejected"`；`work_order.cancel` 的 `by: "dot"` | 拒绝"未实现：…"，实现时去掉；`work_order.update` 的新参数（`rejectReason`、`blockedReason`、`decisionsNeeded`、`refs`、`forwardReports`）现在收下但不处理 |
| A | `core/src/handlers/request.ts` | `respondPlatform` 的 `dot_proposal` | 拒绝"未实现" |
| A | 任务单结束处 | 转调 D 的 `stopInfoTasksOf(d, workOrderId)` | 还没调用（第 0 步返回空列表） |
| A | 同上 | `work_order_closed` 通知（3.5） | 还没发；用 `notify(…, { workOrderId })` |
| B | `core/src/handlers/agent.ts` | `agent.create`、`agent.handover`、`agent.archive` | 拒绝"未实现"；可用 `newAgentRecord` |
| B | `core/src/handlers/workspace.ts` | `workspace.create` | 拒绝"未实现" |
| C | `core/src/patrol.ts` | `stepAgentWarning(d, wo, stepId)` | 返回 null；调用点在 `agent.spawn`（`stepId: null`）和 `plan.update`（逐步） |
| C | `core/src/handlers/watchdog.ts` | `watchdog.fire` 的 `model_patrol`、`work_order_deadline`、`work_order_unaccepted` | 拒绝"未实现：<规则>"；`server/src/watchdog/rules.ts` 还不产生这几条 |
| C | 同上 | `work_order_stalled` 通知只留一条（5.3） | 按 `notifications` 的 `workOrderId`、`kind` 查（payload 字段，`Where` 走 `json_extract`） |
| C | `core/src/handlers/ingest.ts`、`adapter-codex/src/translate.ts` | `tool_call` 条目 | `Item.tool` 已经按 `it.tool ?? prev?.tool ?? null` 存；适配器还不产生 `tool_call` |
| D | `core/src/handlers/info.ts` | `info.start`、`info.usage`、`info.stop` | 拒绝"未实现" |
| D | 同上 | `respondInfoApproval(d, r, optionId, text)` | 拒绝"未实现"；由 `request.ts` 的 `respondPlatform` 转调 |
| D | 同上 | `onInfoRunResult(d, x)` | 什么都不做；由 `results.ts` 的 `HANDLE["info.run"]` 转调 |
| D | 同上 | `stopInfoTasksOf(d, workOrderId)` | 返回 `[]` |
| D | 同上 | `reconcileInfoTasks(d)` | 返回 `[]`；由 `reconcile.ts` 调用，返回的行写进重启摘要的"信息搜集："一段 |
| D | `server/src/info/index.ts` | `createInfoRunHandler(deps)`、`InfoEffectDeps` | 返回 `failed { kind: "other", message: "未实现" }`、零用量；`InfoEffectDeps` 现在是空类型，`app.ts` 没传 |
| D | `core/src/schedule.ts` | 信息搜集的排队 | 没动 |
| D | `server/src/app.ts` | 接上 `checkSettingsPatch`（`allowedDirs`，4.6）和 `infoProbes` | 都没传：不核对，探测接口没有实现 |
| E | `server/src/dot/runtime.ts` | `doRotate` | 用 `dotToolJsonSchemasV1()`、`toolsetVersion: 1`、`board: null`；改成按身份 |
| E | 同上 | `runRead` 的总 Dot 分支 | 一律"没有工具" |
| E | `server/src/dot/tools.ts` | `MUTATING_TOOLS`、`toolCommand` | 只有 M1 的十个；新的改状态工具（`dot_send`、`info_search`、`work_order_create`、`work_order_cancel`、`dot_propose`）和 `info_read` 还没接 |
| E | `server/src/dot/read-tools.ts` | 按 `ctx.role` 决定能看多少 | 还没用到 `ctx.role` |
| E | `server/src/dot/testing/fake-host.ts` | 简化的决策语义 | 只补了新字段，没跟着加身份核对 |
| E | `server/src/dot/manager.ts` | 总 Dot 的缓存失效（3.2 末尾）：`onEvent` 对八种事件再对总 Dot 调 `noteChange()`，`work_order.updated` 再按 `issuerDotId` 路由 | 还没做 |
| E | `server/src/dot/batch.ts`、`prompt.ts` | 状态板、`roleLine`、held 随批 | 还没做 |
| F | `web/src/i18n/zh.ts`、`pages/inbox/InboxPage.tsx`、`lib/requests.ts`、`pages/agents/AgentsPage.tsx` | 新枚举的中文名、`dot_proposal`/`info_approval` 的排序和回复界面、没有 Dot 的 Agent | 最简的写法 |
| G | `server/src/http/reads.ts` | `/dots/hierarchy`、`/dot-mails`、`/info-tasks`、`/info-tasks/:id`、`/info-tasks/:id/log`、`/info-tasks/:id/pages/:n` | 统一 `notYet`：400"未实现"（`/dots/hierarchy` 已注册在 `/dots/:id` 前面） |
| G | 同上 | `/dots` 返回 `DotListItem`（加 `toolsetVersion`）、`?role=`；`/work-orders` 的 `issuerDotId`、`origin`；`/work-orders/:id` 返回 `WorkOrderDetail`；`/agents` 的 `owner=none`、`untracked=1` | 照 M1：`/dots` 返回 Dot、只按 `status` 筛；`/work-orders` 只按 `dotId`、`status`；`/work-orders/:id` 返回 WorkOrder；`/agents` 没有新筛选 |
| G | `server/src/http/openapi.ts` | 上面这些的 `READ_DOCS` | 只有简单的说明和结构 |
| G | 新文件 `server/src/http/info-probes.ts` | `PROBE_ROUTES` 的两个接口：校验 `Origin`，调 `deps.infoProbes` | 还没有 |
| G | `server/src/http/app.ts` | CSP（8.1） | 还只有 `nosniff` 和 `X-Frame-Options` |
| H | `testkit/src/scenario.ts` | 9.1 的外壳 | 只加了 `actor=dot` 的命令编号补全；`faux-info.ts`、`fake-search.ts`、`fake-mcp.ts` 还没有 |

### 4. 测试

- `contracts/test/m2-contracts.test.ts`：工具表按身份分开、共用的工具同一份定义、`work_order_create` 写了成本；M1 形状的实体、命令、设置、通知照样解析并取默认值；`cacheTtlMin`、`patrolIntervalProblem`；新命令、事件、`info.run` 的结果；路由、`WorkOrderDetail`。
- `core/test/m2-step0.test.ts`：`callerDot`、`requireRole`、`requireOwnedBy`、`requireAccepted`、`USER_ONLY_COMMANDS`、`DOT_COMMANDS`（正好 16 条、和只许你发的不相交、冒充看门狗和运行时被拒）、集中认调用方（占位命令也先认调用方）、`work_order.cancel` 的身份、占位命令、看门狗三条新规则的占位、`branch.merge` 挂别人的单、`Notification.workOrderId`、巡检间隔、`runningSince`、upcast、没有 Dot 的 Agent（通知、合并、停止、重启摘要）。
- `server/src/http/commands.test.ts`：`checkSettingsPatch` 有理由时 400 且不提交，没接上时照 M1 提交。
- `server/src/db/migration-003.test.ts`：只跑 001、002 造出 M1 的库（事件、读模型、投影版本 1），再跑 003：新列、新表、整表重建后旧行还在、CHECK 放宽、总 Dot 唯一；`ensureProjections` 按事件重建，实体带默认值。
- `server/src/db/schema.test.ts`：改成在空库上跑完所有迁移，从 `sqlite_master` 读表结构核对 CHECK，加了 `dots.role`、`dot_mails.kind`、`info_tasks.mode`、`info_tasks.status`；所有迁移文件都核对单引号。
- `server/src/dot/tools.test.ts`：V1 工具集 JSON 的 SHA-256 和 M1 一样；`parseToolParams` 按身份查表。
- `server/src/store/sqlite-store.test.ts`：种子事件加了总 Dot、带状态板的会话和消息、总 Dot 下发的单、Dot 消息、信息搜集任务，SQLite 和内存读模型逐个集合比对；重建后的投影版本改成读 `PROJECTION_SCHEMA_VERSION`。
