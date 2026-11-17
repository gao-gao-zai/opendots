# Spike：ACP 客户端与 DeepSeek Harness

2026-11-18。一次性技术验证，对应 m4-spec 第 1、2、4 节（外部智能体条目、通用 ACP 适配器、内置 DeepSeek Harness 条目）。代码与原始日志在 `spikes/acp/`。**全程没有调用任何模型**：没发过 `session/prompt`；API key 用假值 `sk-fake-spike`；base URL 指向 `http://127.0.0.1:9`；遥测关闭。

**适用条件：** `@agentclientprotocol/sdk` 2.7.0；`@deepseek-ai/dsh` 0.2.2-rc.1（npm `latest`）。环境是 Linux 6.14、root、Node 26.13.1，有 bwrap。dsh 用隔离的 HOME / DSH_HOME（在 `/tmp/opendots-acp-spike/run*` 下）。prompt 期间的行为全部来自读源码，没有实测。换版本要重测。

**标注：** 〔测〕本机实测；〔码〕读源码或类型定义；〔文〕只看文档。

---

## 1. 验证目标

1. 官方 TS SDK：客户端 API 和回调；`session/update` 的全部变体、stopReason、权限选项、MCP 形状；v1 与 unstable / v2 怎么区分；能不能用它的 agent 端造假 Agent 给测试用。
2. DeepSeek Harness（下称 dsh）：发布和许可；`dsh --profile acp` 的 initialize 和会话管理调用实际返回什么；能不能接 OpenDots 的 HTTP MCP 汇报服务；状态存在哪里；权限模式怎么对应 OpenDots 的预设；prompt 期间会发什么（读源码）。
3. 安全：dsh 怎么拿 DeepSeek API key，被注入的 Agent 能不能读到。
4. T3 Code 怎么接 ACP；官方注册表的地址和格式。
5. 产出：适配器的映射表、dsh 的能力矩阵、需要真实一轮才能回答的问题。

## 2. 环境

| 项 | 值 |
| --- | --- |
| 系统 | Linux 6.14，root，有 `bwrap`、`strace` |
| Node / TS | v26.13.1 直接跑 .ts；TypeScript 7.0.2 strict，`tsc --noEmit` 通过 |
| ACP SDK | `@agentclientprotocol/sdk` 2.7.0，Apache-2.0，2026-11-14 发布，npm `latest`，没有依赖。peer 依赖是 `zod ^3.25.76 \|\| ^4`（装的是 4.6.7） |
| dsh | `@deepseek-ai/dsh` 0.2.2-rc.1，MIT，`engines.node >=24.9.0`。另有 `next` 0.2.2-rc.4、`alpha` 0.2.2-alpha.3 |
| dsh 安装 | `npm install --prefix /tmp/opendots-acp-spike/dsh --ignore-scripts`，654 个包。跳过的安装脚本（koffi、node-pty、protobufjs、`dsh-subprocess-local` 的 `ensure-spawn-helper`）只在执行命令时才需要，本次不受影响 |
| dsh 子进程环境 | 从零拼：PATH、HOME、DSH_HOME、DSH_AGENTS_HOME、XDG_*、TMPDIR、LANG、`DSH_TELEMETRY_DISABLED=1`、`DEEPSEEK_API_KEY=sk-fake-spike`、`DEEPSEEK_BASE_URL=http://127.0.0.1:9`。不带任何 ANTHROPIC_* / OPENAI_* / DEEPSEEK_* 或代理变量 |

---

## 3. ACP TypeScript SDK

### 3.1 入口和 API

- 〔码〕**入口：** `.` 是稳定 v1；`/unstable` 是 v1 加不稳定功能；`/experimental/v2` 和 `/experimental/v2/unstable` 是 v2 草案。包内带 schema：`schema/v1/schema.json`、`schema.unstable.json`、`schema/v2/schema.json`。只从 `.` 导入，就只拿到 v1 稳定类型。
- 〔码〕**2.x 去掉了 1.x 的 `ClientSideConnection` 和 `AgentSideConnection`**（dsh 自己还钉在 SDK 1.4.0）。现在的写法：
  - `acp.client({name}).onRequest(方法, 处理).onNotification(...).connect(流)` 返回 `ClientConnection`，其中 `.agent` 用来发请求，另有 `.signal`、`.closed`、`.close()`。
  - 发请求：`conn.agent.request(acp.methods.agent.session.new, params)`；发通知用 `notify`。方法名常量都在 `acp.methods`，`"*"` 可以兜底没注册的方法。
  - Agent 端同理：`acp.agent()…connect(流或客户端应用)`。
- 〔码〕**方法：** `acp.methods.agent` 有 `initialize`、`authenticate`、`logout`、`session/{new,load,list,delete,resume,close,set_mode,set_config_option,prompt,cancel}`。`acp.methods.client`（Agent 调客户端）有 `session/request_permission`、`session/update`、`fs/{read,write}_text_file`、`terminal/{create,output,release,wait_for_exit,kill}`、`elicitation/{create,complete}`。请求带 `cancellationSignal` 时会发协议级的 `$/cancel_request`。
- 〔码〕**传输：** `acp.ndJsonStream(写, 读, {maxMessageBytes})`，单条默认上限 32 MiB。`buildSession(cwd)` 和 `ActiveSession` 那一层便利封装适合写脚本，OpenDots 要自己管事件流，用不上。
- 〔测〕**通知处理是并发的。** SDK 不等上一个 `session/update` 处理完就调下一个：处理函数里有 20 ms 异步时，同时在跑的最多 4～6 个。适配器要自己串行排队，否则同一条消息的分片会乱序落库。
- 〔测〕**未知的 `session/update` 变体会被直接丢掉。** 校验失败后 SDK 在 stderr 打出 `Error handling notification`（`-32602`），处理函数收不到。

### 3.2 消息、结束原因、权限、MCP〔码〕

| 范围 | 内容 |
| --- | --- |
| v1 稳定的 `sessionUpdate` | `user_message_chunk`、`agent_message_chunk`、`agent_thought_chunk`（都带可选 `messageId`）、`tool_call`、`tool_call_update`、`plan`、`available_commands_update`、`current_mode_update`、`config_option_update`、`session_info_update`、`usage_update`（`used`、`size`，可选 `cost`）、`notice`、`compaction_update`、`compaction_summary_chunk` |
| 客户端声明了才发 | `notice` 要声明 `clientCapabilities.session.notices`；`compaction_*` 要声明 `session.compaction` |
| unstable 多出的 | `plan_update`、`plan_removed`、`prompt_suggestions_update`、`subagent_update`、`session_message(_chunk)`。`PromptResponse.usage` 只在 unstable 里 |
| `StopReason` | `end_turn`、`max_tokens`、`max_turn_requests`、`refusal`、`cancelled` |
| `ToolCall` | 字段：`toolCallId`、`title`、`name`、`kind`、`status`、`content`、`locations`、`rawInput`、`rawOutput`。`kind`：read、edit、delete、move、search、execute、think、fetch、switch_mode、other。`status`：pending、in_progress、completed、failed。`content` 有三种：普通内容块、`diff`（path、oldText、newText）、`terminal`（要客户端开 terminal 能力） |
| 权限请求 | `{sessionId, toolCall: ToolCallUpdate, options[{optionId, name, kind}]}`，`kind` 是 allow_once、allow_always、reject_once、reject_always 之一。回答 `{outcome:{outcome:"selected", optionId}}` 或 `{outcome:{outcome:"cancelled"}}` |
| MCP 服务器 | stdio `{name, command, args, env[]}`；http `{type:"http", name, url, headers[{name,value}]}`；sse `{type:"sse",…}`。Agent 用 `mcpCapabilities.{http,sse}` 声明支持哪种 |
| 会话 | 能力：`loadSession`、`sessionCapabilities.{list, delete, additionalDirectories, systemPrompt, resume, close}`。`session/new` 返回 `sessionId`、`modes`、`configOptions`（select 或 boolean，category 为 mode、model、model_config、thought_level 之一） |

- 〔文〕**取消**（v1 prompt-turn 文档）：客户端发 `session/cancel` 后，应把未完成的工具调用标为取消，并且**必须**用 `cancelled` 回答所有挂着的权限请求。Agent **必须**发完剩下的更新，再以 `stopReason: "cancelled"` 回答 prompt。取消之后客户端仍应接收更新。
- 〔文〕**插话：** v1 没有中途插话，同一会话同时只有一个 prompt。v2 草案改成 prompt 立即返回 `messageId`（"insertion"），轮次状态改由 `state_update` 报告，另加 `CancelToolCallRequest`、`terminal_update`、`replay_complete`。m4-spec 已定只用 v1。
- 〔码〕**系统提示：** 稳定 v1 有 `systemPrompt`（`sessionCapabilities.systemPrompt`，append 模式），可以用来传 `developerInstructions`，前提是 Agent 声明了。dsh 没声明。

### 3.3 用 SDK 的 agent 端造假 Agent〔测〕

`src/fake-roundtrip.ts` 用 `acp.agent()` 写了个假 Agent：依次发 message、tool_call、一个未知变体，请求权限，再发 tool_call_update 和 usage_update。客户端用进程内直连（`client.connect(agentApp)`）和 ndjson 流各跑一遍，都通过。顺带确认：同一会话的第二个 prompt 由 Agent 自己拒绝（假 Agent 照 dsh 的写法回 `-32602`）；`session/cancel` 之后第一个 prompt 回 `cancelled`；没注册的方法（例如 `session/load`）由 SDK 自动回 `-32601`。

结论：OpenDots 的测试可以直接用 SDK 造假 ACP Agent，不用另写 JSON-RPC。

---

## 4. DeepSeek Harness（dsh）

### 4.1 发布和启动

- 〔测〕npm 包 `@deepseek-ai/dsh`，bin 名 `dsh`，MIT，源码在 `deepseek-ai/deepseek-harness` 的 `apps/cli`。npm 上的 `deepseek-harness` 是占位包（0.0.1）。ACP 部分的依赖链：`@deepseek-ai/dsh-acp-app` → `@deepseek-ai/dsh-acp` → `@agentclientprotocol/sdk` 1.4.0。
- 〔测〕**dsh 不在官方 ACP 注册表里**：2026-11-18 的 registry.json 有 46 个智能体，没有 DeepSeek。T3 Code 的文档也是让用户把它加成本地命令 `dsh --profile acp`。
- 〔测〕`dsh --profile acp` 是一套组装好的插件配置（约 100 个插件），在 stdio 上跑 ACP Agent；`--dump-config` 的输出存在 `logs/dsh-acp-dump-config.yml`。stdout 只有协议帧，stderr 全程为空。另有 `--patch <文件>`（叠加配置，可以给多次）。
- 〔测〕**冷启动慢**：`initialize` 要约 7.8 s（strace 下 18.5 s）。之后 `session/new` 不带 MCP 约 80 ms，带 HTTP MCP 约 450～700 ms。关掉 stdin 后 0.3～0.5 s 退出，退出码 0。
- 〔测〕`initialize` 的返回：
  ```json
  {"protocolVersion":1,"agentInfo":{"name":"deepseek-harness-acp","version":"0.0.1"},
   "agentCapabilities":{"mcpCapabilities":{"http":true},
     "promptCapabilities":{"image":false,"audio":false,"embeddedContext":false},
     "sessionCapabilities":{"close":{},"list":{},"resume":{}}},"authMethods":[]}
  ```
  - `agentInfo.version` 是写死的 0.0.1〔码〕。**版本要用 `dsh --version` 取（得到 0.2.2-rc.1）**；m4-spec 第 5 节"从 initialize 取版本"对 dsh 不成立。
  - `image` 随当前模型路由变〔码〕。`authenticate` 是空操作、`authMethods` 为空：key 只从环境变量和文件来（第 5 节）。

### 4.2 会话管理实测〔测〕

| 调用 | 结果 |
| --- | --- |
| `session/new` | 成功，返回 `configOptions` 两项，没有 `modes` |
| `configOptions.model` | category 为 `model`，带分组的 select。值是 JSON 字符串，如 `["deepseek-official","deepseek-v4-flash"]`。可选 deepseek-v4-flash、DeepSeek-V4.1-Flash（`deepseek-flash`）、DeepSeek-V4-Pro |
| `configOptions.reasoning_effort` | category 为 `thought_level`，可选 off / low / high / max，默认 high |
| `set_config_option` | 改模型、改思考强度都成功，返回全部 configOptions。切到 `deepseek-flash` 后，选项里的 v4-flash 消失（奇怪，但无害）。未知的 configId 回 `-32602` |
| `set_mode`、`load` | `-32601`，没实现。没有 modes，权限模式不能按会话改（见 4.4） |
| sse MCP | `-32602`，"transport sse is not supported" |
| HTTP MCP 连不上，或 token 错 | `-32603`，`data.details` 为 "mcp-client(opendots): initial connection or tool synchronization failed"。两种情况分不出来 |
| cwd 是相对路径；带 `additionalDirectories` | `-32602` |
| cwd 不存在 | **接受** |
| `session/list` | 不列当前进程里活着的会话，关掉的会列，`cwd` 过滤有效。**失败的 `session/new`（MCP 连不上、token 错、sse）也会留下会话文件，出现在列表里，而且可以恢复** |
| `cancel`（空闲时）、`close` | 都不报错；`close` 返回 `{}` |
| 新进程里 `session/resume` | cwd 必须和原来一致（比较 realpath），否则 `-32602`。成功时返回的 configOptions **保留了**之前改过的模型和思考强度。MCP 要重新传，会重新握手。**不回放历史**（没有任何 update）。会话已经活着时回 `-32602`（"already active"）；不认识的 id 回 `-32602`（"not resumable"） |
| 以上调用期间的 `session/update` | 一条都没有 |

### 4.3 prompt 期间会发什么〔码〕

来源：`@deepseek-ai/dsh-acp/lib/index.js`，没有实测。

- **消息：** `agent_thought_chunk` 和 `agent_message_chunk` **每条已提交的助手消息发一次，按块分**，带 `messageId`。不是流式增量，所以 `onOutput` 的增量只能整段给。
- **工具开始：** 工具调用落盘时发 `tool_call`。`title` 是工具名（`bash`、`write`、`edit`、`mcp__opendots__submit_report` 等）；**`kind` 永远是 `"other"`**；`status` 为 `in_progress`；`rawInput` 是解析后的参数；不带 `locations` 和 `content`。
- **工具结束：** 工具结果落盘时发 `tool_call_update`，`completed` 或 `failed`（对应 `isError`），`content` 是文本块。**不发 `diff`，也不发 `terminal`。**
- **用量：** 每条带用量的助手消息之后发 `usage_update {used, size}`。`used` 是 dsh token-meter 的测量值：以最近一次接口回报的用量为锚，加上估算的新增内容。`size` 是上下文窗口。不带 `cost`。
- **配置：** 模型列表或路由变化时发 `config_option_update`。
- **不发的：** `plan`、`available_commands_update`、`current_mode_update`、`session_info_update`、`notice`、`compaction_*`、`user_message_chunk`。也不调用客户端的 fs、terminal、elicitation。
- **结束：** dsh 内部结果到 stopReason 的对应：`completed` → `end_turn`；`max-tokens` → `max_tokens`；用户取消 → `cancelled`；`aborted`、`blocked` → `end_turn`。模型或 Agent 出错时，**prompt 返回 JSON-RPC `-32603`**，`data.details` 为 `turn failed: <消息>`。额度用尽、上下文超限都走这里，只能靠文本区分。
- **并发：** 同一会话的第二个 prompt 回 `-32602`（"a prompt is already in flight for this session"）。dsh 自带 `subagent` 工具，子 Agent 还在跑时 prompt 不会结束。
- **取消：** 有 prompt 在跑时，`session/cancel` 以用户名义取消 Agent，prompt 回 `cancelled`；没有 prompt 时取消后台的自主工作；不认识的会话 id 静默忽略。

### 4.4 权限、沙箱和模式〔码〕

- **模式是进程级的。** `sandbox-policy.mode` 取 `process.env.DSH_PERMISSION_MODE`，默认 `'workspace-write'`，可选 `read-only`、`workspace-write`、`danger-full-access`。工作区根是会话的 cwd。审批策略 `approval.policy` 在 `danger-full-access` 时为 `never`，其他为 `ask`；`never` 时越权请求直接被拒，不问用户。
- **只有沙箱越权才会请求权限。** bash 调用带上 `sandbox_permissions`（附理由），要求升到 workspace-write 或 danger-full-access 时，dsh 发 `session/request_permission`；子 Agent 和插件管理也会请求。文件读写工具不请求，工作区外的写直接拒绝（`FS_SANDBOX_DENIED`）；MCP 工具、web 工具也不请求。所以**没有"每步都问"这一档**。
- **权限请求的形状：** 先把之前的更新发完再发请求。`toolCall` 只有 `{toolCallId}`，没有 title 和 kind。两个固定选项：`{optionId:"allow-once", kind:"allow_once"}`、`{optionId:"reject-once", kind:"reject_once"}`。回答 `cancelled` 是取消，选 `allow-once` 是准一次，其他任何 optionId 都算拒绝。
- **Linux 沙箱：** 有 bwrap 就用 bwrap（`--ro-bind / /`、`--unshare-pid`、新的 `/proc`、`--die-with-parent`）。workspace-write 再把工作区可写地挂进来，`/tmp` 每条命令一个临时 tmpfs。没有 bwrap 时退到 Landlock。`danger-full-access` 不套沙箱。
  - **网络在所有模式下都不限，读也在所有模式下都不限**，deny-read 做不到。
  - 工作区（含 `.git`）可写，Agent 能自己提交。
- **内置工具：** bash、read、read_image、write、edit、apply_patch（acp 配置里关着）、glob、grep（自带 ripgrep，**不进沙箱**）、web_search（用同一个 DeepSeek key）、web_fetch、job_kill / job_list / job_output（后台任务）、todo_write、plan、skill、goal 系列、subagent、subagent_fork、working_directory 等。
- 〔测〕**`--patch` 能改配置：** `spikes/acp/opendots-patch.example.yml` 关掉 `tool-web`、设 `approval.policy: never`、关掉 `session-telemetry-otel`。用 `--dump-config` 确认三项都生效。

### 4.5 状态、环境变量、外连

- 〔测〕**状态都在 `DSH_HOME`（默认 `~/.dsh`）下：** `profiles/acp/`（首次启动时生成）；`sessions/<cwd 编码>/<会话 id>/` 下的 `session.v4.jsonl.zstd` 和 `session.lock`；`storages/session_projcache/…`。另外在 `TMPDIR` 下解出原生插件。HOME 下的其他地方没有写。
- 〔码〕**环境变量：**
  - key 和接口：`DEEPSEEK_API_KEY`；`DEEPSEEK_BASE_URL`（默认 `https://api.deepseek.com/anthropic`，Anthropic 兼容接口）；`DEEPSEEK_SEARCH_BASE_URL`。
  - 目录和模式：`DSH_HOME`；`DSH_AGENTS_HOME`（默认 `~/.agents`，放技能）；`DSH_PERMISSION_MODE`。
  - 遥测：`DSH_TELEMETRY_DISABLED`（非空即关）、`DSH_TELEMETRY_MODE`、`DSH_TELEMETRY_OTLP_URL`。
  - 网页工具：`DSH_WEB_SEARCH_PROVIDER`、`DSH_WEB_FETCH_PROVIDER`。
- 〔码〕**遥测默认开着：** `session-telemetry-otel` 默认是 `FEEDBACK_ONLY` 模式，导出到 `https://dsh-otel-collector.deepseeksvc.com/v1/logs`；匿名 id 存在 `$DSH_HOME/.anonymous-user-id`。OpenDots 应设 `DSH_TELEMETRY_DISABLED=1`，并用 patch 关掉这个插件。
- 〔测〕**外连：** 用 strace 记录 dsh 整个进程树的 `connect()`。initialize、session/new、resume 期间，网络连接**只有到 127.0.0.1 MCP 端口的**，外加一次连 nscd unix socket（不存在）。关了遥测、base URL 指向本机时**没有任何外连**。
  - strace 里也没有连 :9 的记录。推断：9 是 fetch 规范的禁用端口，undici 直接拒绝。OpenDots 的代理不能用这类端口。
- 〔码〕**模型列表：** 只有 base URL 是官方地址时，dsh 才用 key 去 `GET /models`，否则用内置列表。

### 4.6 和 OpenDots 现有汇报服务的兼容性〔测〕

`src/probe-dsh-mcp-compat.ts` 起了真的 `McpReportServer`（`packages/server/src/mcp/report-server.ts`，MCP SDK 1.32.2），中间加了一个记日志的转发器。

- **握手过程：** dsh 先发 `server/discover`（`MCP-Protocol-Version: 2026-07-28`），汇报服务回 400 "Server not initialized"。dsh 退回发 `initialize`，协商到 2025-11-25，回 200。之后 `notifications/initialized` 回 202，`tools/list` 拿到 `submit_report`，再用 GET 开 SSE，回 200。
- **`session/new` 成功，汇报服务不用改。**
- **token 必须每次重传：** token 错时第一个请求就是 401，`session/new` 回 `-32603`。所以每次 resume（新代次、新 token）都要把新 token 放进 `mcpServers` 重传，dsh 不会记住旧的。
- **工具名：** 模型看到的是 `mcp__opendots__submit_report`，ACP `tool_call.title` 也是这个。

---

## 5. 安全：DeepSeek API key 会不会被 Agent 读到

**结论：有途径读到，dsh 自己没有能挡住的选项。** 不要把真 key 交给 dsh 进程，改由 OpenDots 的本机代理注入。

### 5.1 key 从哪来〔码〕

来源：`dsh-llm-deepseek-api-key`、`dsh-credentials-local`。

- 配置项 `apiKeyEnv` 默认是 `DEEPSEEK_API_KEY`。key 作为 `x-api-key` 头发到 `DEEPSEEK_BASE_URL`；web_search 也用它。不用系统钥匙串。
- 解析顺序，前面的优先：
  1. `$DSH_HOME/.credentials.yaml`（dsh 自己写，权限 0600）
  2. 继承的进程环境
  3. **dsh 启动目录下的 `.env`**
  4. `$DSH_HOME/.env`
- `.env` 里的值会写进 dsh 自己的 `process.env`，已有的不覆盖。
- 项目 `.env` 不能设"启动专用"变量（PATH、HOME、`DEEPSEEK_BASE_URL`、`DEEPSEEK_SEARCH_BASE_URL`、代理变量、`DSH_*`、`XDG_*` 等），设了的话 dsh 拒绝启动。

### 5.2 工具子进程的环境〔码＋测〕

- bash、终端、stdio MCP、插件管理的子进程，环境都从 `dsh-subprocess` 的 `scrubbedParentEnv()` 起步：去掉名字匹配 `/KEY|PASSWORD|SECRET|TOKEN/i` 的变量和 `DSH_*`。
- 单独调用这个函数实测（`src/probe-key-exposure.ts`）：输入 `DEEPSEEK_API_KEY`、`MY_TOKEN`、`GH_PAT`、`OPENROUTER_AUTH`、`DSH_HOME`、`FOO`，输出保留 `FOO`、`GH_PAT`、`OPENROUTER_AUTH`，另加 PATH、HOME。
  - 所以 **`DEEPSEEK_API_KEY` 不会直接进 bash 的环境**。
  - 但名字里不带这几个词的凭据会进，所以 OpenDots 给 dsh 的环境必须按白名单拼。
- 之后 `dsh-shell-env` 又往 bash 里放回 `DSH_HOME`、`DSH_SHELL`、`DSH_SESSION_ID`、`DSH_PROFILE`。也就是说，Agent 知道 `.credentials.yaml` 和 `.env` 在哪里。

### 5.3 仍然能读到的途径

1. **文件〔码〕。** 所有模式下读都不受限。key 只要在 `$DSH_HOME/.credentials.yaml`、`$DSH_HOME/.env` 或启动目录的 `.env` 里，`cat` 就能读到。
2. **procfs〔测〕。** key 通过环境变量传给 dsh 时，会出现在 `/proc/<dsh pid>/environ` 里，同一用户的进程都能读。
   - bwrap 的 `--unshare-pid` 加新 `/proc` 能挡住这一条。实测沙箱里只看得到 5 个进程，看不到宿主进程；PID 1 是 bwrap，它的环境就是清洗过的环境。
   - 三种情况没有 PID 隔离：`danger-full-access` 不套沙箱；没有 bwrap 时退到 Landlock；grep 工具的 ripgrep 本来就不进沙箱。
   - 实测：没有 PID 隔离时，一个把自己环境清空了的子进程，仍能从 `/proc/<父 pid>/environ` 读到父进程里的假 key。
3. **正则预言机〔测＋推断〕。** dsh 自带的 ripgrep 搜 `/proc/<pid>/environ` 时只回 "binary file matches"，不打印内容。但前缀猜对时退出码是 0，猜错是 1。模型能控制正则，所以可以逐字符猜出 key：慢，但可行。
4. **`read_image`〔码〕。** fs 的 `read` 工具在 dsh 进程内读文件，`/proc/self/environ` 含 NUL，会被当成二进制拒绝。`read_image` 用的 `readBytes` 没有这个检查，能不能借它读出来没有验证。
5. **没有开关〔码〕。** 除了上面的环境清洗，dsh 没有别的开关，也没有让 key 不进 dsh 进程的办法。即使放在 `.credentials.yaml` 里，也是读进内存，而且文件本身可读。

### 5.4 建议

- **用代理令牌代替真 key：**
  - dsh 拿到的 `DEEPSEEK_API_KEY` 是 OpenDots 为这个 Agent 生成的一次性令牌，不是真 key。
  - `DEEPSEEK_BASE_URL` 指向 OpenDots 在 127.0.0.1 上的转发代理（端口不能是 fetch 禁用端口）。`DEEPSEEK_BASE_URL` 是启动专用变量，仓库里的 `.env` 改不了它。
  - 代理核对令牌，换上真 key，转发到 `https://api.deepseek.com/anthropic`，要透传流式响应。
  - 效果：令牌即使泄露，也只能在本机通过代理花钱，Agent 结束就作废。代理还能顺便记花费、按条目限额。
- **web_search 同样处理：** `DEEPSEEK_SEARCH_BASE_URL` 也指向代理，或者用 patch 直接关掉 `tool-web`。
- **key 不落到 dsh 能读的文件里：** 不在 `DSH_HOME` 里存 key，不跑 dsh 的登录或设置命令。
- **启动目录用 OpenDots 自己的空目录**，不用工作区，否则 dsh 会读工作区的 `.env`。工作区通过会话的 cwd 传。
- **改 m4-spec 第 2 节：** `secretEnv`（环境变量名 → 密钥库里的密钥）对 dsh 应改成"代理令牌"。其他来历不明的 ACP Agent 如果直接把真 key 放进环境变量，就要接受同样的风险，网页上要写明。

---

## 6. T3 Code 和 ACP 注册表

**T3 Code 的实现〔码〕**（`pingdotgg/t3code`，MIT，看的是 commit `38f7761`，2026-11-17）

- 不用官方 SDK，自己写了 `packages/effect-acp`。通用接入在 `packages/provider-acp/src/server/adapter.ts`，权限策略在同目录的 `clientPolicy.ts`，注册表在 `packages/provider-acp-registry/` 和 `packages/contracts/src/acpRegistry.ts`，用户文档 `docs/user/providers-acp.md`。
- 优先协商 v2 预览，不行退回 v1。
- 能力声明为 `supportsActiveSteering: false`、`supportsSteeringByInterruptRestart: true`、`supportsQueuedMessages: true`：通用 ACP 不插话，用"打断再重发"或排队。原生插话只给个别 Agent 的扩展。
- **工具 kind 映射：** execute → 命令；read / search / fetch → 读文件；edit / delete / move → 改文件；其他一律当命令。
- **权限策略：** read、search、think 从不问；"需审批"模式下都问；workspaceWrite 模式下，cwd 或可写根之内（按规范化路径判断）的改动自动准。
- **选项怎么挑：** 接受本会话 → `allow_always`，没有就用 `allow_once`；接受 → `allow_once`；拒绝 → `reject_once`；取消 → `cancelled`。只带 id 的权限请求，按之前记下的同 id 工具调用的 kind 判断，dsh 发的正是这种。
- 〔文〕T3 文档对 DeepSeek Harness 的说法：本地命令 `dsh`，参数 `--profile acp`；key 由用户放在实例的环境变量里，正是第 5 节说的风险。

**官方注册表〔测〕**

- 地址：`https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`。格式为 `{version:"1.0.0", agents:[…], extensions:[]}`，2026-11-18 有 46 个智能体。
- 每个 agent 的字段：`id`、`name`、`version`、`description`、`repository`、`website`、`authors`、`license`、`license_url`、`icon`、`distribution`。
- `distribution` 可以有以下一种或几种：`binary: {<os>-<arch>: {archive, sha256?, cmd, args?, env?}}`、`npx: {package, args?}`、`uvx: {package, args?}`。
- 例子：`codex-acp` 是 `npx @agentclientprotocol/codex-acp@2.7.0`；`gemini` 是 `npx @google/gemini-cli@0.68.0 --acp`。
- T3 的安装方式：装到 `tools/<agent-id>/<version>/`；有 sha256 就校验；npx 和 uvx 用 T3 自己的安装前缀，装注册表里写死的版本。

---

## 7. 建议

### 7.1 ACP 到 OpenDots 的映射

| ACP | OpenDots | 说明 |
| --- | --- | --- |
| 发出 prompt | `turn.updated`，进行中 | |
| prompt 返回 `end_turn` | `turn.terminal` completed | |
| `cancelled` | `turn.terminal` interrupted | |
| `max_tokens`、`max_turn_requests` | completed，外加一个 `notice` 条目 | 轮次正常结束但被截断，提示一下即可 |
| `refusal` | failed，kind 为 other | |
| prompt 返回 JSON-RPC 错误 | failed，kind 按 `data.details` 的文本猜 usage_limit 或 context，猜不出就 other | 文本格式要真实一轮确认 |
| `agent_message_chunk` | `assistant_message` 条目（按 `messageId` 聚合），加 `onOutput` 的 assistant_text | 没有 `messageId` 时，把连续的同类分片聚成一条 |
| `agent_thought_chunk` | `reasoning` 条目，加 `onOutput` 的 reasoning | |
| `user_message_chunk` | `user_message` | 只在回放时出现，dsh 不发 |
| `tool_call`、`tool_call_update` | 按 `toolCallId` 合成一个条目，类型见表下 | dsh 的 kind 全是 other，要改按 `title` 映射 |
| `request_permission` | `DriverRequest` agent_approval；`options` 为 `{id: optionId, label: name}`；`itemNativeId` 取 `toolCallId`；`grantsNetwork` 为 false | 只带 id 的请求，从已记下的工具调用补全标题。`respond({decision})` 对应 selected；轮次被打断或会话关闭时回 `cancelled` |
| `usage_update` | `usage.updated`，`contextTokens` 取 `used`，`window` 取 `size` | dsh 报的是估算值，`isEstimate: true` |
| `config_option_update`、`current_mode_update`、`session_info_update` | `session.updated` | |
| `plan`、`available_commands_update` | 忽略，或转成 `notice` | |
| `notice`、`compaction_*` | `notice` 条目、`compaction` 条目 | 要在 initialize 里声明 `session.notices` 和 `session.compaction` 才会收到 |
| 未知变体 | SDK 会丢弃 | |

工具调用条目：
- **类型按 `kind` 定：** execute → `command`（`command` 取 `rawInput.command`）；edit、delete、move → `file_change`（`files` 取 `locations` 或 `diff.path`）；MCP 工具 → `tool_call`，带 `tool {server, name}`；其他 → `tool_call`。
- **dsh 改按 `title` 定：** `bash` → command；`write`、`edit`、`apply_patch` → file_change；`mcp__<server>__<tool>` → tool_call。
- **状态：** pending 和 in_progress → in_progress；completed → completed；failed → failed。文本内容放进 `output`。

`account.updated`、`limit.reached` 在 ACP 里没有对应的消息，ACP 条目不发这两种。

### 7.2 dsh 的能力矩阵（`AgentCapabilities`）

| 字段 | 值 | 依据 |
| --- | --- | --- |
| `turns.steering` | `"none"` | 〔码〕第二个 prompt 被拒；v1 本来就没有插话 |
| `turns.steeringMergesMessages` | false | 不插话，消息排到轮次结束 |
| `turns.interruptStopsCommands` | 待定，倾向 true | 〔码〕cancel 会中止 Agent 的信号。bash 是否立即被杀、后台 job 会不会留下，要真实一轮才知道 |
| `turns.steerDuringCompaction` | false | |
| `sessions.resumable` | true | 〔测〕在新进程里 `session/resume` 成功 |
| `sessions.resumeKeepsConfig` | true | 〔测〕模型、思考强度都保留。权限模式是进程环境、MCP 要重传，这两项由 OpenDots 每次启动时给 |
| `sessions.pendingRequestsSurviveRestart` | false | 〔码〕权限请求是进程内的 JSON-RPC 请求 |
| `context.canCompact` | false | 〔码〕ACP 下没有压缩入口；dsh 内部自动压缩，不报告 |
| `context.compactAcceptsInstructions` | false | |
| `workspace.agentCanCommit` | true | 〔码〕workspace-write 下工作区（含 `.git`）可写 |
| `reports.supportsMcp` | true | 〔测〕HTTP MCP，和现有汇报服务连得上 |
| `usage.reportsContextUsage` | 现有枚举里没有合适的值 | 〔码〕每条助手消息之后报一个估算值。建议给枚举加 `"estimated"`，或者报 `"exact"`、但每条 `usage.updated` 都带 `isEstimate: true` |

通用 ACP 条目（非 dsh）的默认值：steering 为 none；resumable 看 `sessionCapabilities.resume` 或 `loadSession`；supportsMcp 看 `mcpCapabilities.http`；canCompact 为 false；reportsContextUsage 先报 none，收到第一条 `usage_update` 后再改；interruptStopsCommands 保守地按 false 处理。

### 7.3 预设怎么对应 dsh

| OpenDots | dsh 的启动方式 | 差距 |
| --- | --- | --- |
| `read_only` | `DSH_PERMISSION_MODE=read-only`，patch 设 `approval.policy: never` | 和 Codex 的 read_only（approval never）一致。读不受限，`denyRead` 做不到 |
| `workspace_write` | `workspace-write`（approval ask） | 越权时发 `request_permission`，进收件箱 |
| `full_access` | `danger-full-access` | 不套沙箱，approval 自动是 never |
| 每步审批、自动接受编辑（design 5.5 四档里的两档） | 没有 | 文件写、MCP、web 从不请求权限，只能降成 workspace_write |
| 网络开关 | 没有 | 所有模式都不限网络。最多用 patch 关掉 `tool-web`，bash 照样能联网。按 D-135，dsh 的 Agent 应一律当"开了网络"处理，网页上写明 |
| `tmpDir` | 不用管 | bwrap 下每条命令有一个临时 `/tmp` |

权限模式是进程级的，所以一个 OpenDots Agent 对应一个 dsh 进程（冷启动约 8 s）；换预设就是换进程，再 `session/resume`。

### 7.4 适配器的其他要点

- **启动：** `dsh --profile acp --patch <OpenDots 的 patch>`。cwd 用 OpenDots 自己的空目录；环境按白名单拼；设 `DSH_TELEMETRY_DISABLED=1`；`DSH_HOME` 由 OpenDots 指定，会话文件和 `.anonymous-user-id` 都在里面。
- **版本：** 用 `dsh --version`，不用 `agentInfo.version`。
- **事件顺序：** `session/update` 的处理要自己串行排队。
- **以自己记的 `sessionId` 为准：** 失败的 `session/new` 会在 dsh 里留下可以恢复的"空会话"，所以不要靠 `session/list` 判断哪些会话有效。
- **`session/new` 失败分不出原因：** 统一回 `-32603`，"MCP 连不上"和"token 错"无法区分。可以先自己探一下汇报服务。
- **`developerInstructions` 放哪里：** dsh 没声明 `systemPrompt`。两个办法：拼进第一条 prompt 的文本；或者写进 `$DSH_HOME/AGENTS.md`〔码〕。`dsh-agent-instructions` 会把它当用户级指令读取，工作区的 `AGENTS.md`、`CLAUDE.md` 也会读；DSH_HOME 按 Agent 分开时，就可以按 Agent 放。是否真的进了上下文，要真实一轮确认。

---

## 8. 需要真实一轮才能回答的问题

1. 一轮里 `tool_call`、`request_permission`、`tool_call_update` 的实际顺序和间隔。发权限请求时，对应的 `tool_call` 是否已经发出（决定只带 id 的请求能不能补全）。
2. 助手消息是否真的只整段发；长回复时延迟有多大。
3. cancel 时，正在跑的 bash（比如 `sleep 30`）会不会被杀、多久被杀；后台 job（job_* 工具）会不会留下；prompt 多久回 `cancelled`。
4. bash、write、edit 的 `rawInput` 字段名（`command`、`path`、`cwd`……），能不能映射成 command 和 file_change；工具结果文本里有没有退出码。
5. `usage_update` 的频率；`used` 和实际计费用量差多少；`size` 是多少。dsh 自动压缩时 ACP 上能看到什么（估计只是 `used` 突然下降）。
6. 模型会不会真的调用 `mcp__opendots__submit_report`，参数是否合规。
7. key 无效、额度用尽、上下文超限、DeepSeek 限流时，prompt 的错误码和 `data.details` 文本（用来判断 usage_limit 和 context）。
8. read-only 和 workspace-write 下越权时真实的权限请求；分别回答 allow-once、reject-once、cancelled 之后，dsh 怎么表现。
9. subagent 工具对 prompt 结束时间的影响；子 Agent 的工具调用会不会也发到父会话的 update 里。
10. `$DSH_HOME/AGENTS.md` 里写的指令会不会进入模型上下文。
11. 通过第 5 节的代理转发时，Anthropic 兼容的流式接口是否正常；拿不到 `/models` 时，内置模型列表够不够用。
12. `session/resume` 之后接着 prompt，模型看不看得到之前的历史（resume 不回放，但上下文应该还在）。
13. 一轮的端到端延迟和花费（含缓存命中）。

---

## 9. 文件

所有代码和日志都在 `spikes/acp/` 下。

| 文件 | 内容 |
| --- | --- |
| `package.json` | 脚本：`install:dsh`（装到 `/tmp/opendots-acp-spike/dsh`）、`probe:dsh`、`probe:mcp`、`probe:key`、`fake`、`typecheck` |
| `src/fake-roundtrip.ts` | 用 SDK 造假 Agent 跑一轮，日志 `logs/fake-roundtrip.jsonl` |
| `src/probe-dsh.ts` | 驱动 dsh 跑 initialize 和会话管理调用。`STRACE=0` 时日志为 `logs/dsh-probe.jsonl`；否则为 `logs/dsh-probe-strace.jsonl`，外加 `logs/dsh-{A,B}.strace` |
| `src/probe-dsh-mcp-compat.ts` | dsh 对接 OpenDots 的真汇报服务，日志 `logs/dsh-mcp-compat.jsonl` |
| `src/probe-key-exposure.ts` | 第 5 节的环境清洗、procfs、bwrap、ripgrep 实测，全用假值，日志 `logs/key-exposure.jsonl` |
| `opendots-patch.example.yml` | 示例 patch |
| `logs/dsh-acp-dump-config.yml` | `--dump-config` 的输出 |
