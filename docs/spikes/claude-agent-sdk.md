# Spike：用 Claude Agent SDK 驱动 Claude Code（离线）

2026-11-18。一次性技术验证，对应 m4-spec 第 3、5、9 节和 design.md 5.4、5.5 节："Claude 独立进程"（MIT，引入官方 SDK，通过标准输入输出上的 JSON-RPC 和核心通信）具体怎么驱动 Claude。代码与原始日志在 `spikes/claude-agent-sdk/`。

**适用条件：** `@anthropic-ai/claude-agent-sdk` 0.3.326 和它自带的 `claude` 2.1.326（linux-x64），Node v26.13.1，Ubuntu 24.04.3，root。**没有调用任何真模型**：所有模型请求都打到 `fake-api.mjs`（127.0.0.1 上的假 Messages API，按提示里的指令回放工具调用或文本），密钥是假的 `sk-fake-spike`，模型名 `claude-sonnet-5-5` 只是个字符串。每个实验在新的网络命名空间里跑（`unshare -n`，只有回环），环境变量从零拼，`HOME`、`CLAUDE_CONFIG_DIR`、`TMPDIR` 都是临时目录，除非另说都是 `settingSources: []`。凡是取决于模型的行为（会不会照插话做、会不会先调 ToolSearch、auto 模式的分类器）都没验证，列在第 8 节。

**标注：** 〔测〕本机实测；〔读〕读类型或源码（`sdk.d.ts`、CLI 二进制里的字符串）；〔文〕只看文档。

---

## 1. 版本、许可、安装

- 〔测〕SDK 0.3.326（dist-tags latest = next = 0.3.326），`engines.node >= 18.14.0`。`license` 字段是 "SEE LICENSE IN README.md"，LICENSE.md 原文："© Anthropic PBC. All rights reserved. Use is subject to the Legal Agreements outlined here: https://code.claude.com/docs/en/legal-and-compliance."。不是开源许可：OpenDots 不能随仓库或安装包分发，只能由 MIT 的独立进程在运行时 import（和 m4-spec D-115"第一次启用时装到数据目录"一致）。
- 〔测〕peerDependencies：`zod ^4`、`@anthropic-ai/sdk >=0.93.0`、`@modelcontextprotocol/sdk ^1.29.0`，独立进程装 SDK 时要一起装。
- 〔测〕SDK 通过可选依赖 `@anthropic-ai/claude-agent-sdk-linux-x64` 自带原生 `claude`（371 MB）。`@anthropic-ai/claude-code` 2.1.326（`engines.node >= 22`，许可文字相同；dist-tags stable = 2.1.311、latest = 2.1.326）的 `claude.exe` 是 `@anthropic-ai/claude-code-linux-x64/claude` 的硬链接。两个二进制 sha256 相同（`b6b3647d981130dc44fc…`），`--version` 都是 `2.1.326 (Claude Code)`。即 SDK 0.3.N 配 CLI 2.1.N。
- 〔测〕`claude` 是原生程序，不需要 Node；Node 只给独立进程和 SDK 用。
- 〔读〕`pathToClaudeCodeExecutable` 可以指向你自己装的 `claude`（m4-spec 条目的 `executable`）。这时可选依赖用不上，可以 `npm i --omit=optional` 省掉 371 MB（〔文〕npm 行为，没测）。
- 〔读〕SDK 注释里的最低 CLI 版本：`mcpServersDelivery: 'initialize'`、`pluginDelivery: 'initialize'` 要 ≥ 2.1.261，`verbatimPrompts` 要 ≥ 2.1.248。建议独立进程要求 ≥ 2.1.261，测过的版本记 2.1.326。版本从 `system/init.claude_code_version` 读。
- 〔测〕本机经 <local-proxy> 代理装包 TLS 失败（ECONNRESET），直连加 `--fetch-retries 5 --fetch-timeout 600000` 成功。`@anthropic-ai/claude-code` 的 postinstall 报"not covered by allowScripts"，但二进制照样在。

## 2. SDK 和 CLI 之间的线路协议

〔测〕SDK 起的命令行（`logs/04-env-secrets.txt` 的 argv）：`claude --output-format stream-json --verbose --input-format stream-json --model=… --setting-sources= --permission-mode=…`，有 `canUseTool` 时加 `--permission-prompt-tool=stdio`，MCP 默认以 `--mcp-config <json>` 放在命令行上（含 Authorization 头，SDK 会打弃用警告；`mcpServersDelivery: 'initialize'` 改为在初始化请求里送），另有 `--settings <json>`、`--allow-dangerously-skip-permissions`。标准输入输出都是一行一个 JSON（`logs/10-wire.txt`）：

```
SDK→CLI {"type":"control_request","request":{"subtype":"initialize","systemPrompt":[""]}}
CLI→SDK {"type":"control_request","request_id":"9842…","request":{"subtype":"can_use_tool","tool_name":"Bash","display_name":"Bash",
         "input":{…},"description":"t","permission_suggestions":[…],"blocked_path":…,"tool_use_id":"toolu_fake_1"}}
SDK→CLI {"type":"control_response","response":{"subtype":"success","request_id":"9842…","response":{"behavior":"allow","updatedInput":{…},"toolUseID":"toolu_fake_1"}}}
SDK→CLI {"type":"control_request","request":{"subtype":"interrupt"}}
```

这是内部协议：初始化里有能力列表，控制请求的子类型随版本增加。**不要自己写客户端，也不要写假 CLI**，用 SDK。

## 3. SDK 接口要点（〔读〕`sdk.d.ts`）

**Options**（只列和 OpenDots 有关的）：
- 进程：`pathToClaudeCodeExecutable`、`cwd`、`env`（**整个替换** `process.env`，不是合并）、`stderr`、`abortController`、`spawnClaudeCodeProcess`、`extraArgs`。
- 配置来源：`settingSources`（不写 = 读 user、project、local 全部；`[]` = 隔离；要读 CLAUDE.md 必须含 `'project'`；管理员的 managed-settings 总是读）、`settings`、`managedSettings`（只收限制性的键）、`strictMcpConfig`、`additionalDirectories`。
- 权限：`permissionMode`（`default | acceptEdits | bypassPermissions | plan | dontAsk | auto`；不写时取 `permissions.defaultMode`，再没有就由 CLI 定）、`allowDangerouslySkipPermissions`、`canUseTool`、`permissionPrompts: 'host' | 'none'`、`allowedTools`、`disallowedTools`、`tools`（字符串数组或预设 `claude_code`）、`hooks`（回调跑在 SDK 进程里）。
- 会话：`sessionId`（预先指定 UUID）、`resume`、`forkSession`、`resumeSessionAt`、`continue`、`persistSession`、`sessionStore`（alpha）。
- 提示词：`systemPrompt`（字符串、带 `SYSTEM_PROMPT_DYNAMIC_BOUNDARY` 的数组、`{type:'custom', prompt, snapshot}`、`{type:'preset', preset:'claude_code', append, excludeDynamicSections, snapshot}`；`snapshot` 默认 true，第一次的提示词记进会话，之后不变）。
- 模型和预算：`model`、`fallbackModel`、`thinking`、`effort`、`maxTurns`、`maxBudgetUsd`、`taskBudget`、`includePartialMessages`。
- MCP：`mcpServers`（stdio / sse / http，http 带 `headers`；每个工具可设 `permission_policy`；`timeout`、`alwaysLoad`）、`mcpServersDelivery`。
- 沙箱：`sandbox`（`enabled`、`failIfUnavailable`、`autoAllowBashIfSandboxed`、`allowUnsandboxedCommands`、`network{allowedDomains, deniedDomains, strictAllowlist, allowLocalBinding, httpProxyPort…}`、`filesystem{allowWrite, denyWrite, denyRead, allowRead}`、`credentials{files, envVars: deny|mask}`、`enableWeakerNestedSandbox`、`bwrapPath`、`socatPath`…）。

**Query 方法：** `interrupt()`（新版 CLI 返回 `{still_queued}`）、`setPermissionMode`、`setModel`、`setMaxThinkingTokens`、`applyFlagSettings`、`updateSettings`、`initializationResult`、`supportedCommands/Models/Agents`、`mcpServerStatus`、`setMcpServers`、`reconnectMcpServer`、`toggleMcpServer`、`getContextUsage`、`accountInfo`、`rewindFiles`、`streamInput`、`stopTask`、`backgroundTasks`、`close`。

**SDKMessage 联合（40 种）：** assistant、user、user replay、result（`success`、`error_during_execution`、`error_max_turns`、`error_max_budget_usd`、`error_max_structured_output_retries`）、system/init、stream_event（`includePartialMessages`）、compact_boundary、status（`compacting`、`permissionMode`、`compact_result`）、api_retry、permission_denied、session_state_changed（`idle | running | requires_action`）、task_started/updated/progress/notification、hook_started/progress/response、tool_progress、tool_use_summary、rate_limit_event（订阅用户才有）、auth_status、notification、files_persisted、prompt_suggestion、elicitation_complete、local_command_output、model_refusal_*、memory_recall、conversation_reset、session_writes_lost 等。实测还收到 `command_lifecycle`（见 4.4）。

**SDKAssistantMessage.error：** `authentication_failed | billing_error | rate_limit | overloaded | invalid_request | model_not_found | server_error | max_output_tokens | …`。**result.terminal_reason：** `completed | aborted_streaming | aborted_tools | prompt_too_long | api_error | max_turns | budget_exhausted | model_error | …`。

**canUseTool：** `(toolName, input, {signal, suggestions?, blockedPath?, decisionReason?, title?, displayName?, description?, toolUseID, agentID?, mcpServer?})`，返回 `{behavior:'allow', updatedInput?, updatedPermissions?, decisionClassification?}` 或 `{behavior:'deny', message, interrupt?}`。`updatedPermissions` 的类型有 `addRules / replaceRules / removeRules / setMode / addDirectories / removeDirectories`，目的地有 `userSettings / projectSettings / localSettings / session / cliArg`。

**AskUserQuestion 输入：** `questions`（1～4 个）`{question, header(≤12 字), options(2～4 个){label, description, preview?}, multiSelect}`，另有可选的 `answers: Record<问题原文, string>`（"由权限组件收集"）和 `annotations: Record<问题原文, {preview?, notes?}>`。

## 4. 实验结果

### 4.1 init、会话、启动（a）

- 〔测〕`query()` 后约 3 秒收到 `system/init`（strace 包装下）。字段：`cwd`、`session_id`、`tools`、`mcp_servers[{name,status,source}]`、`model`、`permissionMode`、`slash_commands`、`apiKeySource`（`ANTHROPIC_API_KEY` / `apiKeyHelper`）、`claude_code_version`、`skills`（自带 deep-research、dataviz 等）、`plugins`、`capabilities`（含 `interrupt_receipt_v1`、`ask_user_question_unanswered_v1`）、`analytics_disabled: true`。**每一轮开头都会再发一次 init。**
- 〔测〕工具数：不设 `canUseTool` 时 22 个：Task、Bash、Read、Edit、Write、NotebookEdit、WebFetch、WebSearch、ToolSearch、Skill、CronCreate/CronDelete/CronList、ScheduleWakeup、Monitor、Workflow、SendMessage、ListAgents、TaskStop、EnterWorktree/ExitWorktree、ReportFindings；设了 25 个（多 AskUserQuestion、EnterPlanMode、ExitPlanMode）；接一个 MCP 再多 1 个。没有 Glob、Grep、TodoWrite。
- 〔测〕`accountInfo()` = `{tokenSource:none, apiKeySource:ANTHROPIC_API_KEY, apiProvider:firstParty}`；`supportedModels()` 返回 default（→ claude-opus-5-5）、opus、fable、sonnet、haiku。
- 〔测〕全部实验的 293 个请求里，CLI 只请求过 `POST /v1/messages?beta=true`（12 号带 `/p/rt-claude` 前缀）：没有起标题、没有 count_tokens、没有 `/v1/models`。

### 4.2 权限矩阵（b）

`canUseTool` 一律允许，看哪些操作会问（`logs/02-perm-matrix*.txt`、`logs/15-bash-classes.txt`）。〔测〕

| 模式 | 不问直接执行 | 交给 canUseTool | 不问直接拒绝 |
| --- | --- | --- | --- |
| `default` | cwd 内的只读：Read、`cat hello.txt`、`grep -r .`、`git status`、`echo` | cwd 外的读（Read、`cat /etc/hostname`、`ls /`）、`env`、`python3`、`curl`、重定向写、`mkdir`、`sed -i`、`rm`、Edit/Write（cwd 内外） | 无 |
| `acceptEdits` | 上一行 + cwd 内的 Edit/Write 和文件类命令（`touch`、`mkdir`、`rm`、`sed -i`、`>` 重定向） | cwd 外的读写、`python3`、`curl`、`env` | 无 |
| `dontAsk` | 只有 cwd 内的只读 | 从不调用 | 其余全部（"…running in don't ask mode"），包括 AskUserQuestion，即使它在 `allowedTools` 里 |
| `plan` | 只读 | Edit/Write（没有建议），**宿主允许就真的写了** | Bash 写操作（"Auto mode is unavailable…"） |
| `auto` | cwd 内编辑和 `touch` | 从不调用 | cwd 外的写（离线时分类器不可用：`no_classifier_for_session`） |
| `bypassPermissions` | 全部 | 只有 AskUserQuestion（SDK 警告 `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED`） | 无 |

- 〔测〕root 下 `bypassPermissions` 直接失败："--dangerously-skip-permissions cannot be used with root/sudo privileges"；子进程环境里加 `IS_SANDBOX=1` 才能用（〔读〕CLI 里叫 `isRootOutsideDeliberateSandbox`）。
- 〔测〕建议（`suggestions`）常见三种：`addRules` 目的地 `localSettings`（会写工作区的 `.claude/settings.local.json`）、`addDirectories` 目的地 `session`、`setMode acceptEdits` 目的地 `session`。

### 4.3 允许与拒绝（c）

〔测〕`logs/03-decisions.txt`：
- `deny` + `message`：消息原样作为 `is_error` 的 tool_result 给模型，这一轮继续，result 是 success，`permission_denials` 里有记录。
- `deny` + `interrupt: true`：自定义消息被换成 "The user doesn't want to proceed with this tool use… STOP…"，再加一条 "[Request interrupted by user for tool use]"；result 是 `error_during_execution`，`terminal_reason: aborted_tools`。
- `allow` + `updatedInput`：执行的是改过的命令。
- `updatedPermissions: [{type:'addRules', destination:'session'}]`：同一命令不再问。`setMode acceptEdits`（session）：发出 `system/status {permissionMode:'acceptEdits'}`，之后的写不再问。

### 4.4 插话（d）

在一个 `sleep 4` 的 Bash 执行中送 `SDKUserMessage`（`logs/06-steer-interrupt.txt`、`logs/16-steer-merge-compact.txt`）。〔测〕

| `priority` | 结果 |
| --- | --- |
| `next` 或不写 | 等工具跑完，**同一轮**里作为一条 `role: system` 消息插在工具结果后面：「The user sent a new message while you were working:\n<原文>\n\nThis is how Claude Code surfaces messages the user sends mid-turn…」。只有一个 result |
| `now` | 立刻中止正在跑的命令（`<error>Command was aborted before completion</error>`，`sleep` 后面的 `touch` 没执行），先出一个 result（`aborted_tools`），再开新一轮，工具结果和插话在同一条 user 消息里。两个 result |
| `later` | 当前轮正常结束后，作为新的一轮 |

- 〔测〕连续两条 `next`：**合并**成一条 system 消息（两段原文先后拼接），只采样一次。
- 〔测〕送达确认：`command_lifecycle {command_uuid, state: queued → started → completed}`，`command_uuid` 就是我们给消息设的 `uuid`。〔读〕assistant 和 result 上还有 `user_message_uuids`。
- 〔测〕压缩进行中插话：不报错，`queued`，压缩结束后作为新的一轮送出。

### 4.5 中断（e）

〔测〕`interrupt()` 约 20 ms 返回 `{still_queued: []}`。
- 工具执行中：命令被杀（`touch` 没执行），result `error_during_execution`，`terminal_reason: aborted_tools`，`result` 字段是 "[ede_diagnostic] …"。
- 流式输出中：result `error_during_execution`，`aborted_streaming`；没输出完的 assistant 消息丢掉，下一轮请求里原提示、"[Request interrupted by user]" 和新消息并成一条 user 消息。
- 两种情况之后，同一个 query 都能继续下一轮。

### 4.6 压缩（f）

〔测〕把 `/compact focus on the report` 当普通用户消息送入（`logs/08-mcp-compact-resume.txt`）：`status: compacting` → `status: null, compact_result: success` → init → `compact_boundary {trigger: manual, pre_tokens, post_tokens, preserved_segment}` → 一条合成的 user 消息（"This session is being continued…" + 摘要）→ replay 的 "<local-command-stdout>Compacted </local-command-stdout>" → result（success，`num_turns: 0`，没有 `terminal_reason`）。
- 压缩请求沿用同样的 system 和 tools，在最后一条 user 消息后面附 "CRITICAL: Respond with TEXT ONLY…"，自定义要求作为 "Additional Instructions:\nfocus on the report" 附上。**能带自定义要求。**
- `post_tokens` 是 CLI 本地估的（假 API 的用量下 pre 370、post 2628），不是接口返回的数。

### 4.7 恢复（g）

〔测〕新开一个 query，`resume: <session_id>`（`logs/08…`、`logs/09-resume-config.txt`）：
- 历史从 `CLAUDE_CONFIG_DIR/projects/<cwd>/<session>.jsonl` 读回（压缩后的版本）。
- **不保留**：权限模式（acceptEdits / plan 恢复后变回 default）、MCP 服务器（"No such tool available"）、canUseTool。都要重新传。
- **保留且改不了**：系统提示词（第一次的 append 还在，恢复时传新的 append 被忽略，`snapshot` 的效果）。
- `sessionId` 预先指定 UUID 可用；`forkSession: true` 得到新的 session_id；会话中途 `setPermissionMode()` 生效（发 status，下一轮 init 显示新模式）。
- `total_cost_usd` 和 `modelUsage` 是会话累计，跨进程恢复后接着累计。

### 4.8 HTTP MCP 加 Bearer（h）

〔测〕`mcpServers: {opendots: {type:'http', url, headers:{Authorization:'Bearer …'}}}`：令牌到了服务器（顺序 server/discover、initialize、notifications/initialized、GET、tools/list、tools/call），status connected，source `dynamic`。工具名 `mcp__opendots__submit_report`。`default` 模式下调用会走 canUseTool（`mcpServer: {name:'opendots', source:'dynamic'}`）；`allowedTools: ['mcp__opendots__submit_report']` 在 default 和 dontAsk 下都直接放行。〔测〕MCP 工具默认是"延迟加载"的（请求里只给名字，另有一条 system 消息让模型先用 ToolSearch 加载），假模型直接调用也成功了；真模型会不会先调 ToolSearch 见第 8 节；〔读〕`alwaysLoad: true` 可以免掉。

### 4.9 AskUserQuestion（i）

〔测〕`logs/07-ask-user-question.txt`：
- 只有设了 `canUseTool` 才有这个工具。调用时 canUseTool 收到 `toolName: 'AskUserQuestion'`、`input: {questions}`。
- 回答：`{behavior:'allow', updatedInput:{...input, answers:{[问题原文]: '标签'}}}`，模型看到 `Your questions have been answered: "Which database…"="SQLite", "Which features…"="Search, Sync". You can now continue…`。多选用 ", " 连接。加 `annotations: {[问题]: {notes}}` 后变成 "The user answered: … notes: …"。
- 不给 `answers`："The user did not answer the questions."；`deny`：message 原样作为错误结果。
- `bypassPermissions` 下照样问；`dontAsk` 下直接拒绝（即使在 `allowedTools` 里）。

### 4.10 请求体与前缀稳定（j）

〔测〕`logs/01-init.txt`、`logs/08…`：
- `POST /v1/messages?beta=true`，user-agent `claude-cli/2.1.326 (external, sdk-ts, agent-sdk/0.3.326, client-app/opendots-spike/0)`（来自 `CLAUDE_AGENT_SDK_CLIENT_APP`），带 `x-claude-code-session-id`、`x-app: cli`、一长串 `anthropic-beta`（claude-code-20250219、interleaved-thinking、context-management、per-turn-control、mid-conversation-tool-changes、advanced-tool-use、effort…）。密钥放在 `x-api-key`。
- body：`max_tokens: 128000`、`thinking: {type: adaptive, display: updates}`、`context_management`、`output_config.effort: medium`、`metadata.user_id`（含 device_id、session_id）。
- 不传 `systemPrompt`：system 只有两块：计费头 "x-anthropic-billing-header: cc_version=2.1.326.<hash>; cc_entrypoint=sdk-ts;"（不缓存）和 "You are a Claude agent, built on Anthropic's Claude Agent SDK."；约 9.2k 字的环境说明（延迟加载的工具名、子 Agent 类型、技能）放在第一条 user 消息后面的一条 `role: system` 消息里。第一条 user 消息还带一段要求加 Co-Authored-By 的 system-reminder。
- `systemPrompt: {type:'preset', preset:'claude_code', append}`：system 三块，计费头 73 字、"You are Claude Code…" 94 字、5589 字（以 append 结尾），后两块有 cache_control。请求里 12～13 个工具，其余走 ToolSearch。
- 同一会话的各轮之间 tools 和 system 完全相同；cache_control 挪到最后一条消息上。压缩后计费头里的 hash 变了（`.521` → `.e27`），之前那条 system 消息从块数组变成了字符串。真实命中率要真模型测。

### 4.11 CLI 自带的沙箱（k）

〔测〕`sandbox: {enabled: true, …}` 后每条 Bash 都失败："apply-seccomp: write /proc/self/setgroups (nested userns is capability-restricted; caller must provide CAP_SYS_ADMIN)"，命令不执行（失败即关闭）。`enableWeakerNestedSandbox` 没用。本机 `kernel.apparmor_restrict_unprivileged_userns = 1`（Ubuntu 24.04 默认）；bwrap 0.9.0 本身能跑（5.1 的 B2），失败的是 seccomp 那一步的嵌套用户命名空间。所以沙箱的网络白名单、`denyRead`、`credentials` 在本机都测不了。没装 socat 时报 "Sandbox dependencies not available: socat not installed"。

### 4.12 写哪些文件、连哪些地址（l）

- 〔测〕`CLAUDE_CONFIG_DIR` 下：`.claude.json`（machineID、userID 等）、`backups/`、`plugins/`、`projects/<cwd 转成的名字>/<session>.jsonl`（会话记录，恢复靠它）、自动记忆目录 `projects/…/memory`。用了 MCP 时 `HOME/.cache/claude-cli-nodejs/<名字>/mcp-logs-<服务器>/`。没有写真实的 `~/.claude`。
- 〔测〕strace 跟踪所有进程的 `connect`：只连过 127.0.0.1（假 API、MCP），没有 DNS，没有对外连接。前提是环境里有 `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`、`DISABLE_TELEMETRY=1`、`DISABLE_ERROR_REPORTING=1`、`DISABLE_AUTOUPDATER=1`；不设这些时的行为没测。

### 4.13 补充：出错、用量、工作区里的配置文件

- 〔测〕接口出错（`logs/11-api-errors.txt`，`CLAUDE_CODE_MAX_RETRIES=1`）：401 → 先 `system/api_retry {error_status: 401, error: authentication_failed}`，再 assistant `error: authentication_failed`、文本 "Invalid API key · Fix external API key"，result 是 **`success` 但 `is_error: true`**，`terminal_reason: api_error`。429 同理（`error: rate_limit`）。400 "prompt is too long" 不重试，`error: invalid_request`，`terminal_reason: prompt_too_long`。连不上时默认重试 10 次，间隔指数增长到 30 多秒。
- 〔测〕用量：每条 assistant 的 `message.usage` 是那一次请求的（`input / cache_creation / cache_read`，三者之和就是上下文占用）；result 的 `usage` 是这一轮的合计；`model_usage_since_last_result` 是上个 result 以来按模型的增量（含压缩请求）；`modelUsage[模型].contextWindow` 是 1000000，`maxOutputTokens` 128000；`total_cost_usd` 是会话累计，CLI 按价目表本地算。
- 〔测〕`ANTHROPIC_BASE_URL` 带路径前缀可用（`logs/12-base-url-prefix.txt`）：设成 `http://127.0.0.1:<端口>/p/rt-claude`，请求发到 `/p/rt-claude/v1/messages?beta=true`。
- 〔测〕**工作区里的配置文件能改行为**（`logs/13-setting-sources.txt`、`logs/14-project-mcp-json.txt`）：`settingSources` 含 `'project'` 时，工作区 `.claude/settings.json` 里的 `env.ANTHROPIC_BASE_URL` 把模型请求（连同密钥）改发到了别的地址，`permissions.defaultMode` 把模式改成 acceptEdits；工作区 `.mcp.json` 里的 stdio 服务器不经询问就被启动（等于执行任意命令）。`settingSources: []` 时三者都不生效；`strictMcpConfig: true` 也能挡住 `.mcp.json`。

## 5. 密钥能不能被命令看到

**结论：** 密钥放在 `ANTHROPIC_API_KEY` 里时，Bash 命令、hooks、stdio MCP 都看得到，还能从 `/proc/<claude 进程>/environ` 读到。`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` 在装了 bwrap 和 socat 的机器上能挡住；apiKeyHelper 让密钥不进环境，但同一用户的命令能自己执行这个 helper。

〔测〕`logs/04-env-secrets*.txt`。每个变体让模型执行 `printenv ANTHROPIC_API_KEY | wc -c` 和 `cat /proc/[0-9]*/environ | grep -c ANTHROPIC_API_KEY=`，同时用一个 PreToolUse 命令 hook 和一个 stdio MCP 记录各自看到的长度（14 = 假密钥 13 字 + 换行）：

| 变体 | Bash 看到 | /proc 里带密钥的进程 | hook | stdio MCP |
| --- | --- | --- | --- | --- |
| A：密钥在环境变量里 | 14 | 6 | 14 | 14 |
| B：A + `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`，没有 socat | 命令不执行（"Sandbox is required but failed to initialize… socat not installed"） | – | 0 | 0 |
| B2：B + socat 在 PATH 上 | 0（命令在 bwrap 里，自己的 pid 命名空间，pid = 2） | 0 | 0 | 0 |
| C：密钥不放环境，用 `settings.apiKeyHelper`（`apiKeySource: apiKeyHelper`） | 0 | 0 | 0 | 0 |
| D：A + `sandbox.credentials.envVars` deny | 沙箱起不来（4.11），命令不执行 | – | 14 | 14 |

- 〔读〕变量名就是 `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`（CLI 字符串）：值为真时开启；在 `GITHUB_ACTIONS` 下默认开启，除非显式设为假。报错文本："requires bubblewrap"、"set CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=0 to disable (loses subprocess isolation)"。清除的名单包括 `ANTHROPIC_API_KEY`、`ANTHROPIC_AUTH_TOKEN`、`CLAUDE_CODE_OAUTH_TOKEN`、AWS/GCP/Azure 的凭据，以及它们的 `INPUT_` 变体。它不需要 seccomp 那一步，所以在 Ubuntu 24.04 默认设置下能用（只要有 bwrap 和 socat）。
- 〔测〕没开 SCRUB 时，光从命令环境里删掉密钥不够：`/proc/<pid>/environ` 同用户可读（A 里有 6 个进程带着它）。SCRUB 有效是因为命令在独立的 pid 命名空间里。
- 〔测〕C 的漏洞：helper 是个脚本，Agent 的 Bash 和它同一用户，直接执行就拿到密钥。
- 〔读〕`sandbox.credentials` 只作用于沙箱里的 Bash，hooks 和 MCP 不受影响（D 的 hook、MCP 都是 14）。
- 〔测〕命令环境里还有 CLI 注入的变量：`CLAUDECODE`、`CLAUDE_CODE_SESSION_ID`、`CLAUDE_CODE_CHILD_SESSION`、`CLAUDE_PID`、`CLAUDE_EFFORT`、`CLAUDE_CODE_EXECPATH`、`CLAUDE_CODE_MESSAGING_SOCKET`、`CLAUDE_CODE_MESSAGING_TOKEN`、`CLAUDE_CONFIG_DIR` 等，以及 `ANTHROPIC_BASE_URL`。
- **对 m4-spec 9.2 的意义：** 按 9.2 把代理令牌放 `ANTHROPIC_API_KEY`、代理地址（带 `/p/<条目>`）放 `ANTHROPIC_BASE_URL` 可行（4.13），令牌在 `x-api-key` 里。没有 bwrap 和 socat 时令牌能被命令读到，这在 9.2 的设计之内。代理要原样转发查询串 `?beta=true` 和所有 `anthropic-*` 头，并能透传 `messages` 里的 `role: system` 消息。**必须 `settingSources: []`**，否则工作区文件能把请求连同令牌改发到别处（4.13）。

## 6. T3 Code 的做法

〔读〕主要读的是 f12527e（2026-11-14，SDK `^0.3.321`），又抽查了 HEAD e5d757f（2026-11-17，晚 741 个提交），文件仍是 `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts`。
- `query()` 加流式输入队列；新会话预先指定 `sessionId`，之后用 `resume`；`includePartialMessages`；`systemPrompt` 用 preset + append；`settingSources` 是 `['user','project','local']`（自定义 home 时 `['project','local']`），即**会**读工作区配置，和本文建议相反。
- canUseTool 发出待处理请求，等一个 Deferred：同意 → allow + `updatedInput` + `decisionClassification: user_temporary`；本会话都同意 → 把 suggestions 的目的地改成 `session` 再放进 `updatedPermissions`（超出档位上限的 `setMode` 去掉）；拒绝 → deny；取消 → deny + `interrupt: true`。
- AskUserQuestion → allow，`updatedInput: {questions, answers}`，多选用 ", " 连接。
- 档位：plan → plan；需要批准 → default；自动接受编辑 → acceptEdits；auto → auto；完全访问 → bypassPermissions（+ allowDangerously…）；只读 → dontAsk，`tools`/`allowedTools` 只给 Read、Glob、Grep。不允许 bypass 时降到 auto，再降到 default。
- 插话用 `priority: 'now'`（先把前台子 Agent 转到后台），用 `user_message_uuids` / `command_lifecycle` 确认送达。中断：`interrupt()` 等 10 秒，不行就 `close()`。`terminal_reason` 为 `aborted_*` 算中断；注意 `success` 也可能带接口错误；`rate_limit_event` 记为额度；MCP 在初始化后用 `setMcpServers` 设。
- f12527e 之后相关的提交：943de8fe（没人回答的请求 10 分钟后失败）、629d5083（恢复时会话不见了就开新的）、0072f66e（启动或 MCP 注册超时后重开一次新会话）、2904c397（原生 fork 正在跑的会话）。

## 7. 建议

### 7.1 独立进程固定的启动参数

```ts
query({ prompt: inputQueue, options: {
  pathToClaudeCodeExecutable, cwd,
  env: { /* 白名单（m4-spec 9.3）*/ PATH, HOME, LANG, TMPDIR, CLAUDE_CONFIG_DIR,
         ANTHROPIC_API_KEY: proxyToken, ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}/p/${runtimeId}`,
         CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1",
         DISABLE_AUTOUPDATER: "1", CLAUDE_AGENT_SDK_CLIENT_APP: `opendots/${version}`,
         /* 有 bwrap + socat 时 */ CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
         /* 只在完全访问且是 root 时 */ IS_SANDBOX: "1" },
  settingSources: [], strictMcpConfig: true,
  mcpServers: { opendots: { type: "http", url, headers: { Authorization: `Bearer ${token}` } } },
  mcpServersDelivery: "initialize", allowedTools: ["mcp__opendots__submit_report"],
  systemPrompt: { type: "preset", preset: "claude_code", append: developerInstructions },
  permissionMode, canUseTool, includePartialMessages: true, model, effort,
  ...(resume ? { resume: nativeThreadId } : { sessionId: randomUUID() }),
}});
```

- 定时、后台、跨会话、换工作目录类的工具（CronCreate/CronDelete/CronList、ScheduleWakeup、Monitor、Workflow、SendMessage、ListAgents、EnterWorktree/ExitWorktree）建议先放进 `disallowedTools`：它们会在一轮之外继续动作或离开工作区，和 OpenDots 的进程、工作区管理冲突。具体行为没测。
- 每次开会话（包括恢复）都重传权限模式、MCP、canUseTool、allowedTools（4.7）。开发者指令只在第一次生效；要改只能开新会话或 fork。
- 建议目的地一律改成 `session`（不让它写工作区的 `.claude/settings.local.json`），超出档位的 `setMode` 去掉。
- `CLAUDE_CONFIG_DIR` 每个条目一个（订阅登录时里面有凭据，要进拒绝读取清单）。会话记录在里面，恢复靠它。

### 7.2 消息到统一事件的映射

| SDK 消息 | OpenDots |
| --- | --- |
| 第一条 `system/init` | `session.updated {status: ready, nativeThreadId: session_id, model}`；之后每轮的 init 只用来核对模式和 MCP 状态 |
| 推入 user 消息（自设 `uuid`） | `turn.updated running`，`nativeTurnId` = 这个 uuid（Claude 没有轮次编号） |
| `stream_event` 的 text_delta / thinking_delta | `OutputDelta` assistant_text / reasoning |
| assistant 的 text / thinking 块 | `item.updated` assistant_message / reasoning（completed） |
| assistant 的 `tool_use` Bash | command 条目 in_progress（`command`、`cwd`）；对应的 user `tool_result` → completed/failed。`tool_use_result` 是 `{stdout, stderr, interrupted, …}`，失败时是 "Error: Exit code N…" 文本，退出码只能从文本解析 |
| `tool_use` Edit / Write / NotebookEdit | file_change 条目；`tool_use_result` 有 `filePath`、`structuredPatch`、`type: create|update` |
| `tool_use` `mcp__<服务器>__<工具>`、WebFetch、WebSearch | tool_call 条目，`tool` 填服务器和工具名 |
| `parent_tool_use_id` 不为空的消息 | 子 Agent 的内部过程，挂在父 tool_call 下或忽略 |
| canUseTool（非 AskUserQuestion） | `request.updated` `agent_approval` pending，选项：允许、本会话都允许、拒绝、拒绝并停止；回答后 resolved |
| canUseTool（AskUserQuestion） | `agent_question`，`isBlocking: true`，答案按问题原文放进 `answers` |
| `system/permission_denied`、`result.permission_denials` | 对应条目标 declined |
| `system/status compacting` → `compact_boundary` | 压缩条目 in_progress → completed；`usage.updated {contextTokens: post_tokens, isEstimate: true}` |
| assistant `message.usage` | `usage.updated {contextTokens: input + cache_creation + cache_read, isEstimate: false, window: modelUsage[..].contextWindow}` |
| `result`，`terminal_reason: completed` | `turn.terminal completed` |
| `result`，`aborted_tools` / `aborted_streaming` | `turn.terminal interrupted` |
| `result` `is_error` + `api_error`（assistant `error: rate_limit / billing_error`） | `turn.terminal failed {kind: usage_limit}`，必要时 `limit.reached` |
| `result`，`prompt_too_long` | `failed {kind: context}` |
| 其他 `is_error`、`error_max_*` | `failed {kind: other}` |
| `rate_limit_event`（订阅才有） | `account.updated` |
| `command_lifecycle`、`api_retry`、`task_*`、`session_state_changed` | 不出事件：插话送达确认、日志、给命令条目补状态 |

花费：result 的 `total_cost_usd` 是会话累计、本地按价目表算；每轮的增量用 `model_usage_since_last_result`。m4-spec 9.2 的代理自己读用量更可靠。

### 7.3 Claude 的能力值

| 字段 | 值 | 依据 |
| --- | --- | --- |
| `turns.steering` | `after_tools` | `priority: 'next'`，等当前工具结束后同一轮里送达〔测〕。`now` 会杀掉正在跑的命令，不用 |
| `turns.steeringMergesMessages` | `true` | 两条 next 合并成一条〔测〕 |
| `turns.interruptStopsCommands` | `true` | 中断时命令被杀〔测〕 |
| `turns.steerDuringCompaction` | `true` | 不报错，压缩结束后作为新的一轮送达〔测〕 |
| `sessions.resumable` | `true` | 〔测〕 |
| `sessions.resumeKeepsConfig` | `false` | 模式、MCP、canUseTool 都要重传；系统提示词反而改不了〔测〕 |
| `sessions.pendingRequestsSurviveRestart` | `false` | 待回答的 canUseTool 是进程里的控制请求，进程没了就没了（推断，没测） |
| `context.canCompact` / `compactAcceptsInstructions` | `true` / `true` | `/compact <要求>`〔测〕 |
| `workspace.agentCanCommit` | 同 Codex | 有 Bash 就能跑 git；CLI 会让模型加 Co-Authored-By（〔读〕可用 `attribution` / `includeCoAuthoredBy` 设置关掉） |
| `reports.supportsMcp` | `true` | 〔测〕 |
| `usage.reportsContextUsage` | `estimated_after_compaction` | 平时每次请求有准确用量，压缩后只有本地估计的 `post_tokens`〔测〕 |

### 7.4 权限档位

前提：本机这类 Ubuntu 24.04 上 CLI 的沙箱起不来（4.11），所以**下面的限制全部靠 CLI 的权限判断和我们的 canUseTool，没有操作系统层面的隔离**。一条命令一旦被允许，它能写任何地方、能联网。

| OpenDots 档位 | `permissionMode` | 其他设置 | canUseTool 怎么答 | 保证不了的 |
| --- | --- | --- | --- | --- |
| 只读 | `default` | `disallowedTools: [Edit, Write, NotebookEdit]` | AskUserQuestion 转给 Dot；Read/Glob/Grep 读 cwd 外：路径不在拒绝读取清单就允许；其余（Bash 等）自动拒绝 | CLI 认定的"cwd 内只读命令"不经过我们（`cat`、`grep -r`、`git status`）；`git status` 会读仓库配置，有没有执行风险没测。不用 `dontAsk`，因为它连 AskUserQuestion 也拒 |
| 每步都问 | `default` | – | 每个请求转给 Dot 或你 | 同上，cwd 内只读命令不问 |
| 自动接受编辑 | `acceptEdits` | – | 其余转给 Dot 或你 | cwd 内的 `rm`、`sed -i`、重定向也自动执行，不止 Edit/Write |
| 工作区可写 | `acceptEdits` | `allowedTools` 里可加你确认过的命令前缀（如 `Bash(npm test:*)`） | cwd 外的写、`python3`、`curl` 等转给 Dot | 被允许的命令不受限（没有沙箱）；`auto` 模式依赖 Anthropic 的分类器，离线时直接拒绝，真模型下要再测，暂不用 |
| 完全访问 | `bypassPermissions` | `allowDangerouslySkipPermissions: true`，root 时 `IS_SANDBOX=1` | 只会收到 AskUserQuestion | 什么都不限 |
| 联网开关 | – | 关网时 `disallowedTools` 加 WebFetch、WebSearch | 关网时拒绝看得出要联网的命令 | 关不住：任何被允许的命令都能联网 |

- 不用 `plan`：宿主允许的 Edit/Write 会真的写（4.2）。
- 拒绝读取（m4-spec 9.4 的表）：Claude 填"不能"。只有 cwd 外的 Read/Glob/Grep 经过 canUseTool，可以按路径拦；Bash 和完全访问都拦不住。沙箱能用的机器上 `sandbox.filesystem.denyRead` 也许可以，本机没法验证。
- 设计 5.5 / D-135：Claude Agent 只要允许任何命令，就按"可能联网、能读到你所有的文件"对待，网页写明。

### 7.5 测试策略

1. **核心这边（`adapter-claude`）：** 用一个说 OpenDots JSON-RPC 的假独立进程，接进 testkit 的 `Scenario`（m4-spec 12.1）。完全确定、不需要 SDK。
2. **独立进程（`claude-runner`）：** 真 SDK + 固定版本的真 `claude`，对着脚本化的假 Messages API（本 spike 的 `fake-api.mjs`：从提示里读 `[[tool:…]]`、`[[slow:…]]`、`[[text:…]]`，也能返回 HTTP 错误）。离线、确定，启动一次约 3 秒。覆盖本文第 4 节的各项：权限矩阵、允许/拒绝、插话、中断、压缩、恢复、MCP、AskUserQuestion、出错、密钥可见性。SDK 是商业许可，作为可选测试：没装就跳过，不进安装包。能 `unshare -n` 时放进网络命名空间跑。
3. **不写假 CLI**：stream-json 是内部协议，跟版本走（第 2 节）。
4. **真模型验收**一小轮，先征得同意，回答第 8 节的问题。
5. 版本检测：独立进程启动时比对 `claude_code_version` 和测过的版本；遇到不认识的消息类型只记日志，不报错。

## 8. 需要真模型确认的问题

1. `auto` 模式的分类器在 API 密钥（经代理）下能不能用；离线时是 `no_classifier_for_session`。
2. 模型会不会照 `next` 插话（system 消息形式）去做。
3. 提示缓存的真实命中率：各轮之间、压缩后（计费头 hash 变了）、恢复后、fork 后。
4. 延迟加载的 MCP 工具：模型会不会先调 ToolSearch，还是要 `alwaysLoad`。
5. AskUserQuestion 实际多常用、问题和选项长什么样（header 限 12 字）。
6. canUseTool 长时间不回答时 CLI 或接口有没有超时（T3 自己设了 10 分钟）。
7. 真实的 429（`retry-after`）、529 overloaded、额度用尽时的消息形态；订阅登录时的 `rate_limit_event` 和 `apiKeySource`。
8. 压缩摘要的质量；`post_tokens` 估计和下一次真实输入差多少。
9. WebFetch 是 CLI 进程自己联网还是走接口；WebSearch（服务端工具）经代理是否正常。
10. 沙箱在没有用户命名空间限制的发行版上：网络白名单、`denyRead`、`credentials` 是否有效。

## 9. 怎么复现

```bash
cd spikes/claude-agent-sdk
npm i --fetch-retries 5 --fetch-timeout 600000   # 本机代理握手失败时直连
./run.sh 01-init.mjs                             # 需要 root（unshare -n）；摘要写到 logs/<编号>-*.txt
SPIKE_IS_SANDBOX=1 ./run.sh 02-perm-matrix.mjs bypassPermissions
./run.sh 04-env-secrets.mjs B2,D                 # 需要 socat：apt-get download socat && dpkg -x 到 /tmp/opendots-spike-claude/socat-root
```

| 脚本 | 内容 |
| --- | --- |
| `lib.mjs`、`fake-api.mjs`、`mcp-http.mjs`、`run.sh` | 公共部分：从零拼环境、strace 包装 `claude`、假 API、带 Bearer 的 HTTP MCP、网络命名空间 |
| `01-init` / `02-perm-matrix` / `03-decisions` | 4.1 / 4.2 / 4.3 |
| `04-env-secrets` / `05-sandbox` | 第 5 节 / 4.11 |
| `06-steer-interrupt` / `16-steer-merge-compact` | 4.4、4.5 |
| `07-ask-user-question` / `08-mcp-compact-resume` / `09-resume-config` | 4.9 / 4.6～4.8 / 4.7 |
| `10-wire` / `11-api-errors` / `12-base-url-prefix` | 第 2 节 / 4.13 / 4.13 |
| `13-setting-sources` / `14-project-mcp-json` / `15-bash-classes` | 4.13 / 4.13 / 4.2 |

- 临时目录都在 `/tmp/opendots-spike-claude/`，结束后已删除。日志里的密钥只有假的，MCP 令牌已改成 `<redacted-fake-token>`。
- 本次花费：0（没有调用任何真模型）。
