# Spike：里程碑 5 的"0 核对"（离线，真程序加假接口）

> 结论已回写 [m5-spec.md](../m5-spec.md) v0.3（改过的句子标"（0 核对修订，见 m5-checks V<n>）"）和 [decisions.md](../decisions.md) 第三十三节（D-310～D-313，都待你确认）。

2026-11-19。对应 m5-spec 第 14 节的"0 核对"块、12.3（离线核对的做法）、17.1（V1～V33、V41、V49～V53）。脚本在 `packages/testkit/e2e/m5-checks/`：Codex 部分在 `codex/`（分支 `m5-checks-codex`），Claude 部分和 V32、V33 在 `claude/`（分支 `m5-checks-claude`），合并在分支 `m5-checks`。

**适用条件：**

| 项 | 值 |
| --- | --- |
| 系统 | Ubuntu 24.04.3，Linux 6.14，root |
| Node | v26.13.1（直接跑 .ts，类型擦除） |
| Codex | codex-cli 0.169.0（`/usr/bin/codex`） |
| Claude | `@anthropic-ai/claude-agent-sdk` 0.3.326，自带 CLI 2.1.326（linux-x64）；对等依赖 `@anthropic-ai/sdk` 1.9.0、`@modelcontextprotocol/sdk` 1.32.2、`zod` 4.6.7。和 claude-runner 安装时锁定的版本一样（`packages/adapter-claude/src/versions.ts`，m4-spec 5.2、5.10） |
| dsh | 0.2.2-rc.1（acp 验证装在 `/tmp/opendots-acp-spike/dsh` 的那份） |

**没有调用任何真模型。** 所有模型请求都打到脚本自己起的假接口：Codex 是假的 OpenAI Responses 服务，Claude 是假的 Anthropic Messages 服务，都在 127.0.0.1 上。没用你的登录、密钥，没读、没写、没列过 `~/.codex`、`~/.claude` 和真实的 HOME。花费：0。

下面的结论只在这些版本上成立。换版本要重跑（第 6 节）。

---

## 1. 做法和隔离（m5-spec 12.3）

### 1.1 断网

- 真的 `codex`、`claude`、`dsh` 只在 `unshare -rn` 建的网络命名空间里跑（用户命名空间加网络命名空间，不要 root）。进去后先 `ip link set lo up`，假接口和假 MCP 服务在同一个命名空间的 127.0.0.1 上。
- Codex 的入口 `run.ts` 不在命名空间里时，用 `unshare -rn sh -c 'ip link set lo up && exec "$@"'` 把自己重新起一遍；建不了命名空间就退出码 3，不跑。可选测试的外层同样把测试文件放进命名空间。
- **怎么确认真的断了：**
  - Codex：进去后先 `assertOffline()`：`/proc/self/net/dev` 只能有 lo，`bash -c 'exec 3<>/dev/tcp/1.1.1.1/443'` 必须失败（实测 "Network is unreachable"），否则抛错停下；起 app-server 之前再查一遍。命名空间里 `resolv.conf` 指向 127.0.0.53，连不上。
  - Claude：每个脚本先 `assertOffline()`，`os.networkInterfaces()` 除了 lo 还有别的就拒绝跑。vitest 的跳过判断在命名空间里跑同样的探测，再跑一次 `claude --version`，有一个不过就整组跳过。
  - V52 用 `strace -f`（execve、connect、sendto、sendmsg、sendmmsg）跟了整棵 app-server 进程树，见第 3 节 V52。
- Claude 一律带 `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`、`DISABLE_TELEMETRY=1`、`DISABLE_ERROR_REPORTING=1`、`DISABLE_AUTOUPDATER=1`，另加 `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`。
- Codex 的每个临时 `config.toml` 都写断网键：`check_for_update_on_startup = false`、`[analytics] enabled = false`、`[feedback] enabled = false`、`[otel] exporter = "none"`、`trace_exporter = "none"`、`metrics_exporter = "none"`、`log_user_prompt = false`。V52 发现还要加 `[features] plugins = false`。
- dsh 用 `env -i` 起，带 `DSH_TELEMETRY_DISABLED=1`，只发 ACP 的 initialize 和 session/new，不发 prompt。

### 1.2 临时目录和环境

- 每项一个临时目录，都在 `/tmp/m5chk-*` 下（Codex 的 `OPENDOTS_M5CHK_ROOT` 不以 `/tmp/m5chk-` 开头就抛错），里面有临时 HOME、`CODEX_HOME` 或 `CLAUDE_CONFIG_DIR`、TMPDIR、cwd。
- 环境变量从零拼。Codex：只有 `PATH=/usr/local/bin:/usr/bin:/bin`、HOME、`CODEX_HOME`、TMPDIR、LANG，加一个假提供方密钥。Claude：`env -i` 后加 HOME、`CLAUDE_CONFIG_DIR`、TMPDIR、`ANTHROPIC_BASE_URL`（指向假接口）、`ANTHROPIC_API_KEY=sk-fake-m5chk-not-a-real-key` 和上面的变量。dsh：临时 HOME、`DSH_HOME`、`DSH_AGENTS_HOME`。
- Codex 的临时 `config.toml` 用自定义提供方：`model_provider = "opendots_fake"`，`[model_providers.opendots_fake]` 的 `base_url` 指向假 Responses 服务，`wire_api = "responses"`，重试 0。登录只用假的（假 API 密钥、手写的假 JWT）。Dot 的 MCP 服务是 testkit 的 `FakeMcpServer`，stdio 的替身是 `stdio-mcp-stub.ts`。

### 1.3 用过的子命令

- Codex 只用了：`app-server`（stdio JSON-RPC）、`app-server --strict-config --print-startup-config`、`features list`、`debug models [--bundled]`、`mcp add/list/get/--help`、`login --with-api-key`（假密钥从标准输入传）、`login status`、`--version`。**没用 `codex exec`。**
- Claude 经 SDK 起 CLI，另跑了 `claude mcp add/list` 和 `--version`。

### 1.4 例外、安装、清理

- 例外如实写：Codex 那边最开始在命名空间外跑过一次 `codex --version` 和 `which codex`。只打印版本，没发模型请求，没碰任何配置。之后所有 codex 调用都在命名空间里，可选测试的版本检查也在 `unshare -rn` 里跑。
- 安装：Codex 没装任何包。Claude 的 SDK 包在命名空间外装进 `/tmp/m5chk-claude-sdk`（`npm install --ignore-scripts`，直连，没走代理）。
- 起的进程都已退出，没有残留的 codex、strace、claude 进程。

---

## 2. 结论一览

结论一栏：一致（as-spec）、不一致（differs）、没定论（inconclusive）。

| 号 | 结论 | 影响 |
| --- | --- | --- |
| V1 | 不一致 | 只靠 features 关不干净，有的模型还剩协作、code mode、apply_patch 等工具。推荐写法加上每个 Dot 线程下发改过的模型目录以后，离线核对通过，只剩 3 个 MCP 资源工具。3.3 的清单整段换掉；D-310：下发改过的目录，D-308 的退路默认不用 |
| V2 | 不一致 | Codex 上的工具名是命名空间 `mcp__opendots_dot` 下的裸名，不是扁平的全名。2.5、2.7、3.3 |
| V3 | 一致 | 插话不取消 MCP 工具。2.4、3.6：Codex 的 `steerWhileToolRunning` 改成 true |
| V4 | 一致 | 一轮中自己压缩时能插话。轮次之间越过阈值的压缩落在下一轮开头。3.9 补一句 |
| V5 | 一致 | 恢复时重发同样的指令不会再加一条；换别的指令不生效。3.10 补一句 |
| V6 | 一致 | 线程配置的 MCP 服务按键合并，`enabled = false` 能按线程关掉。3.4 第 2 项改成"其余都是 disabled"；5.10 照写 |
| V7 | 不一致 | `memories` 要靠 `features.memories = false`；新加 `skills.include_instructions = false`；`include_apps_instructions` 离线核对不了；多智能体的两条说明关不掉。3.2 |
| V8 | 一致 | cwd 在拒绝读取的目录里没问题。3.2 不用开口子 |
| V9 | 一致 | 默认阈值是目录窗口的 90%（244800），约为报出窗口的 94.7%。2.12、3.2 补一句 |
| V10 | 一致 | 超长是 `contextWindowExceeded`；流里的额度错误是 `other`。3.9、3.11 补一句 |
| V11 | 一致 | `thread/turns/list` 在稳定协议里能用，能对账。2.8 |
| V12 | 一致 | 临时线程能并存、不留 rollout，只留一个 shell 快照。3.9 补一句 |
| V13 | 一致 | 三个键都生效，`omit_tools_from` 不能省。3.2 补一句 |
| V14 | 不一致 | 同一个 app-server 里线程还加载着时，`thread/resume` 不换 cwd。10.5 |
| V15 | 一致 | stdio MCP 子进程拿到 app-server 自己的 TMPDIR。5.10 第 3 点可行 |
| V16 | 一致 | 两家的 `mcp add` 写法都能用；默认超时都比 50 秒长。5.8、5.9（重新配对先 remove） |
| V17 | 一致 | `tools: []` 后只剩 MCP 工具；init 的 tools 是 MCP 服务的全部工具。4.4 补一句 |
| V18 | 一致 | 无 |
| V19 | 不一致 | `client_composed` 只管 `@` 和 `/`，不跳过环境说明。2.7、4.5 |
| V20 | 一致 | 带 `client_composed` 时插话仍有 system 包装。2.4、4.6 去掉条件 |
| V21 | 一致 | 只追加时 SDK 推一条 `num_turns: 0` 的 result。4.2 补一句 |
| V22 | 不一致 | 钩子都触发、1 万字上限属实，但完成信号在 system/status 上，不在 result 上。4.8 |
| V23 | 一致 | summary 不发请求。无 |
| V24 | 不一致 | 只认小写的 `1h`，别的写法悄悄退回 5 分钟；压缩请求看另一个变量。4.3、4.7 |
| V25 | 一致 | 只有 `clear_thinking`，没有清工具结果的编辑。4.7：风险降低，代理遇到别的编辑记警告 |
| V26 | 一致（只做了 Claude 那半） | 前缀稳定；Claude Dot 的固定开销约 334 加工具。2.11 的 Claude 默认值改小 |
| V27 | 一致 | 恢复时 CLI 自己补 tool_result；恢复时没有回放。4.10，顺带改 2.8 |
| V28 | 一致 | 优先级和读代码一致。4.3 补"不传"的两个变量 |
| V29 | 不一致 | 400 会被重试两次并永久改掉会话的 beta；402 加 `x-should-retry: false` 只发一次；出错时 subtype 仍是 success。4.11、2.14 |
| V30 | 一致 | 阈值是窗口减 33000，空闲、睡眠、冷压缩不设变量时都不生效。4.8 补一句 |
| V31 | 不一致 | `autoMemoryEnabled: false` 有效，`skills: []` 看不出效果。4.3 |
| V32 | 不一致 | 无状态传输对 GET 开 SSE 流、DELETE 回 200。5.8：路由自己对非 POST 回 405 |
| V33 | 一致 | OpenDots 起的 dsh 看不到你加的 MCP。无 |
| V41 | 不一致 | 自定义提供方时 `account/read` 一律读不出；内置提供方加 ChatGPT 登录离线卡 15 秒；登录状态有缓存。2.15、3.11 |
| V49 | 一致 | 凭据不写进任何文件，继续用 `http_headers`。2.5、3.1 去掉条件 |
| V50 | 不一致 | 只拒绝 sessions、archived_sessions 不够，别的线程的对话在 sqlite 的 -wal 里是明文。D-312：再拒绝 CODEX_HOME 顶层的 sqlite 库（你没选推荐的整个拒绝） |
| V51 | 不一致 | 拒绝家目录挡不住不碰家目录的命令；拒绝 `/` 才行。untrusted 让每条命令先问平台。D-311 |
| V52 | 不一致 | 断网键之外还要关插件，否则启动时连 github.com、chatgpt.com。12.3、3.3 |
| V53 | 不一致 | 不带 `client_composed` 时 `@` 和 `/` 都生效（绕过 canUseTool 和 denyRead）；带上只少这两样。D-313：Claude Agent 也带 |

**V1 和 D-308：** 只靠特性开关，V1 不过：照 D-308，退路会对所有目录里的模型生效（gpt-6.x 带协作工具和 code mode 的 `exec`、`apply_patch`，gpt-5.5 带 `apply_patch`）。每个 Dot 线程另外下发改过的模型目录以后，V1 离线通过。D-310 推荐这样做（待你确认）。这样 D-308 的退路默认不需要，只在两种情况下才用：真实验收（V44）发现 ChatGPT 后端下发的模型信息盖过了这份目录，或者以后某个 Codex 版本在改过的目录下核对仍不过。

---

## 3. Codex 部分（V1～V16 的 Codex 那半、V41、V49～V52）

脚本在 `packages/testkit/e2e/m5-checks/codex/`。V1 的原始结果当时写在 `/tmp/m5chk-full1/results/V1.json`，V1C 的在 `/tmp/m5chk-t10/results/V1C.json`（临时目录，会被清掉；重跑见第 6 节）。

### 两个总的发现

- **请求的写法：** 对自定义提供方，0.169.0 用 responses-lite 的写法（请求头 `x-openai-internal-codex-responses-lite: true`）。请求体没有顶层 `tools`，`instructions` 是空的。工具在 `input[0]` 里（`type: "additional_tools"`，`role: "developer"`），按命名空间分组。内置提示词是 input 里第一条 developer 消息。内置 `openai` 提供方（不是 lite）的写法离线没测，留给 V44。
- **给哪些自带工具，主要看模型目录：** 模型目录里这个模型的条目（`tool_mode`、`multi_agent_version`、`apply_patch_tool_type`、`web_search_tool_type`、`shell_type`、`experimental_supported_tools`、`supports_search_tool`）决定了大部分自带工具，`features` 关不掉它们。

### V1 关掉自带工具

- 设想：下发 14 个 `features.*=false`，加 `tools.web_search=false`、`tools.update_plan=false`，之后只剩 Dot 的工具。
- `features list` 列出 215 个特性，72 个默认开。线程配置里的 `config.features.*` 生效。
- 不认识的 `features.*`、`tools.*`、顶层键不报错，被忽略，同时推 `configWarning` 和 `warning`："Codex is ignoring 1 unrecognized configuration setting"。
- spec 原来的两个 `tools.*` 键：
  - `tools.update_plan = false` 让 thread/start 失败（"invalid type: boolean `false`, expected struct UpdatePlanToolConfig"）。写成 `tools.update_plan.enabled = false` 能过，但本来就没有 update_plan 工具。
  - `tools.web_search = false`、`tools.web_search.enabled = false` 都没用。顶层 `web_search = "disabled"` 才去掉 web_search。
- 其他键：`features.web_search_request` 已过时，下发会推一条警告。`features.rollout_budget = true` 会失败（要带 `limit_tokens`）。`tools.experimental_request_user_input.enabled = false` 去掉 request_user_input 和 request_user_input_async。
- 逐个翻转默认值，用了 gpt-6-luna、gpt-5.6-luna、gpt-5.5 和一个目录里没有的模型：
  - 关掉才少工具：goals、sleep_tool、shell_tool（exec_command、write_stdin）、view_image、multi_agent（gpt-5.5 的 tool_search）。
  - 打开会多工具：deferred_executor、executor_capability_discovery_v2、request_permissions_tool、send_message_to_user_async、token_budget、code_mode_tool_search、multi_agent_v2、current_time_reminder、code_mode、code_mode_only。
  - 打开会让 MCP 工具消失：code_mode_only_strict_3p_tools、mcp_2026_07_28。non_prefixed_mcp_tool_names 会把命名空间改成 `opendots_dot`。
  - mentions_v2 必须开着，关掉后 MCP 工具也没了。
  - 其余默认关的特性，在推荐写法上再打开，都不改工具（enableOnTop：188 个，名单见附录）。这就是"已知不加工具"的名单。rollout_budget 打开要带参数，没核对。
- **推荐写法：** 25 个特性设 false，mentions_v2 设 true，再加 `web_search = "disabled"` 和 `tools.experimental_request_user_input.enabled = false`。25 个是：apply_patch_freeform、code_mode、code_mode_only、code_mode_only_strict_3p_tools、code_mode_tool_search、current_time_reminder、default_mode_request_user_input、deferred_executor、executor_capability_discovery_v2、goals、js_repl、mcp_2026_07_28、memories、multi_agent、multi_agent_v2、non_prefixed_mcp_tool_names、request_permissions_tool、send_message_to_user_async、shell_tool、sleep_tool、token_budget、tool_search、unified_exec、view_image、web_search_request。V52 之后再加 plugins，共 26 个。
- **推荐写法下还剩这些，都来自模型目录：**
  - gpt-6.x：collaboration 6 个（spawn_agent 等），code mode 的 `exec`（里面套 apply_patch、clock__curr_time、3 个 MCP 资源工具），`wait`。
  - gpt-5.6-sol、gpt-5.6-terra：同上，没有 clock。gpt-5.6-luna：`exec` 和 `wait`。
  - gpt-5.5：`apply_patch`，加 3 个资源工具。
  - 目录里没有的模型：只剩 3 个资源工具。
  - 所以只靠 features，V1 不过。
- **改模型目录（V1C）：** 线程配置下发 `model_catalog_json = <文件>`。文件用 `codex debug models --bundled` 的输出生成：去掉 tool_mode、multi_agent_version、apply_patch_tool_type、web_search_tool_type，清空 experimental_supported_tools，shell_type 设 disabled，supports_search_tool 设 false。
  - 改完以后 10 个模型（目录里的 9 个加一个目录外的）都只剩 list_mcp_resources、list_mcp_resource_templates、read_mcp_resource，加 Dot 的工具。
  - `debug models --bundled` 离线能用，有 12 个模型。不带 `--bundled` 时离线输出一样。
  - 内置提示词：6.x 和 5.6 不变。gpt-5.5 少了 160 字（apply_patch 的说明）。
  - 线程用的模型不在文件里：用兜底元数据，推一条警告（"Model metadata for `…` not found. Defaulting to fallback metadata"），工具也只剩 3 个。
  - 条目最少要 11 个字段：slug、display_name、supported_reasoning_levels、shell_type、visibility、supported_in_api、priority、support_verbosity、truncation_policy、experimental_supported_tools、base_instructions。
- 3 个资源工具：只要配了任何 MCP 服务就有，没配就没有，关不掉。
- 关掉以后 MCP 工具能正常调（要用命名空间写法，见 V2）。推荐写法、推荐写法加改目录，4 个代表模型都调通了。
- **结论：** 只靠 features，V1 不过。加上改过的模型目录，离线通过。这个线程的模型元数据因此由 OpenDots 提供；用 ChatGPT 登录时后端下发的模型信息会不会盖过它，离线看不到，留给 V44。见第 2 节末尾和 D-310。

### V2 MCP 工具名

- 设想：模型看到 `mcp__opendots_dot__<名字>`。
- 实测：工具在 `additional_tools` 里，形如 `{type: "namespace", name: "mcp__opendots_dot", tools: [{type: "function", name: "echo"}]}`。也就是命名空间 `mcp__opendots_dot` 下的裸名。
- 模型要回 `{type: "function_call", namespace: "mcp__opendots_dot", name: "<名字>"}` 才调得通。回扁平名时，模型收到 "unsupported call: mcp__opendots_dot__echo"。
- code mode 的模型上，没写 `omit_tools_from` 时 MCP 工具会套进 `exec` 的说明里（另见 V13）。
- 结论：提示词里给 Codex 写裸名，说明在 `mcp__opendots_dot` 命名空间下。dotToolCheck 按命名空间认工具。Claude 照旧。

### V3 插话落在 MCP 工具执行期间

- 慢工具（4 秒）执行中，turn/steer 被接受（返回 `{turnId}`）。
- 工具没被取消：MCP 替身收到的只有 initialize、initialized、tools/list、tools/call，没有 `notifications/cancelled`。mcpToolCall 是 completed，结果照样送回模型。
- 下一次请求的 input 结尾依次是：function_call、function_call_output（带工具结果）、插话的 user 消息。
- 结论：`steerWhileToolRunning` 改成 true。

### V4 一轮中自己压缩

- 自定义提供方走本地压缩：压缩请求也是 `POST /v1/responses`，`x-codex-turn-metadata` 里 `request_kind` 是 `compaction`，请求里照样带工具。
- 事件顺序：mcpToolCall 完成 → tokenUsage → item/started contextCompaction → 压缩请求 → tokenUsage 三次 → item/completed contextCompaction → 接着下一次采样。
- 压缩期间、刚结束时插话都被接受（同一个 turnId），压缩之后作为 userMessage 送进下一次请求。
- 轮次之间越过阈值时，压缩在下一轮开头做：turn/started → contextCompaction → userMessage → 采样，请求序列是 turn、compaction、turn。
- 下发的 `model_auto_compact_token_limit = 20000` 被遵守。

### V5 恢复时重发 developerInstructions

- 重发同样的指令不会再加一条（两次恢复后仍只有一条）。
- 另外发现：恢复时换成别的指令不生效，旧的还在；不带也保留旧的。
- 结论：照写。指令只在 thread/start 时生效，要换系统提示词只能新开线程（和 m5-spec 2.7"整个会话不变"一致）。

### V6 线程配置里的 mcp_servers

- 按键合并，不是整表替换。线程配置写 `mcp_servers = {}` 或只写 opendots_dot，config.toml 里的 stdio、http 服务照样连上（runtimeStatus connected）。
- 每开一个线程，config.toml 里的 stdio 服务被拉起 2 次。
- 线程配置写 `<名字> = { enabled = false }` 就能按线程关掉：状态 "disabled"，进程不起（0 次），工具不在请求里，模型调它收到 "unsupported call"。
- 同名条目里的其他字段（command、args）也能按线程覆盖。
- 没关掉、也没写 `default_tools_approval_mode` 的服务：在 gpt-5.5 上被延迟到 tool_search 后面；approvalPolicy 为 never 时调用失败（"MCP tool call requires approval, but approval policy is never"）。
- 关掉的服务仍出现在 mcpServerStatus/list 里，状态是 "disabled"。不带 threadId 调时，列的是 config.toml 里的服务，runtimeStatus 为 null。
- 结论：3.5、5.10 照写，必须对每个服务都下发 `enabled = false`。3.4 的自检改成"除了 opendots_dot，其余都是 disabled"。

### V7 关掉 Codex 自己加的上下文

- `include_environment_context = false` 去掉了 `<environment_context>`。`project_doc_max_bytes = 0` 去掉了 AGENTS.md。
- `include_apps_instructions`：核对不了，假环境里没有 apps，开不开都没有 apps 说明。
- `memories = {generate_memories = false, use_memories = false}`：`features.memories` 关着时看不出区别。`features.memories = true` 时，Codex 会自己起一个整理记忆的子 Agent（cwd 是 memories_v2，提示 "Consolidate the supplied rollout summaries…"）去调模型。所以 `features.memories = false` 必须下发（在 V1 的清单里）。
- 新发现的键：`skills.include_instructions = false` 去掉 `<skills_instructions>`。
- gpt-6.x 等 multi_agent v2 模型的 `<multi_agent_role>`、`<multi_agent_mode>` 两条 developer 消息一直在，features 关不掉（来自模型目录）。改目录以后还在不在，这次没记。

### V8 cwd 在拒绝读取的目录里

- 三种 thread/start 都接受，一轮跑完，MCP 调通：cwd 在被拒绝读取的数据目录里；再给 cwd 开一个 read 口子；直接拒绝 cwd 本身。
- 返回的 sandbox 是 `{type: readOnly, networkAccess: false}`，profile 是 `{id: opendots_dot, extends: ":read-only"}`。
- 结论：不用给 `work/` 开口子。

### V9 默认的自动压缩阈值

- config/read 里 `model_auto_compact_token_limit` 是 null。
- 报出的 modelContextWindow 是 258400（gpt-6-luna、gpt-5.5、目录外的模型都一样）。
- 实际默认触发点是目录 context_window 272000 的 90%，即 244800（用量 input+output）。244790+5 不触发，244795+5 触发（请求序列 turn、compaction、turn）。按 258400 算约在 94.7%。
- 下发的阈值会被遵守（V4 的 20000）。
- 结论：OpenDots 按 0.9 × 报出的窗口下发，比 Codex 默认早一点触发，没问题。不知道窗口时"用 Codex 默认"是 244800。

### V10 上下文超长和额度的 codexErrorInfo

- 流里 `response.failed` 的 context_length_exceeded，和 HTTP 400 的 context_length_exceeded：都是 turn failed、`contextWindowExceeded`，error 通知 `willRetry: false`，只发 1 次请求。
- HTTP 429 insufficient_quota 是 `usageLimitExceeded`。
- 流里 `response.failed` 的 usage_limit_reached 是 `other`（消息 "stream disconnected before completion: The usage limit has been reached"）。
- 真后端什么样留给 V44。

### V11 thread/turns/list

- 稳定协议（`experimentalApi: false`）里能用。已加载的线程三种 itemsView（默认、summary、full）都行；app-server 重启后不恢复线程也能用。
- 返回 `{data, nextCursor, backwardsCursor}`，最新的在前。userMessage 的文字原样在里面，批的信封标记能找到。

### V12 临时线程

- ephemeral 线程和普通线程在同一个 app-server 里并存，各自跑完。
- ephemeral 线程 path 是 null，不写 rollout（sessions 目录前后一样），thread/list 里没有。thread/unsubscribe 后再 resume 报 "no rollout found for thread id …"。
- 只在 `CODEX_HOME/shell_snapshots/<线程编号>.*.sh` 留了一个 shell 环境快照，不是对话内容。

### V13 http 服务的三个键

- `http_headers`：有它时 authStatus 是 bearerToken，MCP 服务看到 `Authorization: Bearer <凭据>`；没有它时服务 runtimeStatus failed（401）。
- `default_tools_approval_mode = "approve"`：approvalPolicy 是 never、on-request、untrusted 时都不发审批请求，直接调通。去掉它以后：never 下自动失败；on-request、untrusted 下发 `mcpServer/elicitation/request`，客户端拒绝后是 "user rejected MCP tool call"。
- `omit_tools_from = ["code_mode", "deferred"]`：去掉它以后，gpt-6-luna 的请求里完全看不到 Dot 工具（推荐写法和 Codex 默认都一样）；gpt-5.5 用 Codex 默认时工具被延迟到 tool_search 后面。不过模型直接用命名空间写法去调，照样调得通。
- granular 审批要在 initialize 里声明 experimentalApi，否则 thread/start 报 "askForApproval.granular requires experimentalApi capability"。
- 结论：三个键都要留，`omit_tools_from` 不能省。

### V14 Agent 的 thread/resume 换 cwd

- 设想：resume 带新 cwd，Codex 照收。
- 实测：线程还加载在同一个 app-server 里时，resume 带新 cwd B，返回的 cwd 还是 A，之后 pwd 也在 A。
- 先 thread/unsubscribe 再 resume，返回 B，pwd 在 B。app-server 重启后 resume 带 C，返回 C，pwd 在 C。
- turn/start 带 cwd 参数，这一轮和以后的轮次都在新目录。
- 结论：搬位置时，进程还在、线程还加载着的话，要先退订再恢复，或者在下一次 turn/start 带新 cwd。进程是新起的，照写就行。

### V15 stdio MCP 子进程的 TMPDIR

- 会传。默认拿到 app-server 进程自己的 TMPDIR。
- 子进程的环境只有 HOME、LANG、PATH、TMPDIR。CODEX_HOME 和假提供方密钥都不传。
- `env = { TMPDIR = … }` 能覆盖。`env_vars = ["TMPDIR"]` 和默认一样。线程配置里的 stdio 服务也一样。
- 结论：m5-spec 5.10 第 3 点可行，前提是 Agent、Dot 的 app-server 的 TMPDIR 就是私有临时目录（D-170）。

### V16（Codex 那半）`codex mcp add` 和默认超时

- 写法：`codex mcp add <名字> [--env K=V] -- <命令> <参数>...`，或 `--url <地址> [--bearer-token-env-var <变量>]`。写进 `$CODEX_HOME/config.toml`，输出 "Added global MCP server"。
- `-- node /opt/opendots/mcp.js --flag "value with space" --port=3` 原样写成 `command = "node"`、`args = ["/opt/opendots/mcp.js", "--flag", "value with space", "--port=3"]`。`--env` 写成 `[mcp_servers.x.env]` 表。
- 没有 `--scope`，加了报 "unexpected argument '--scope'"，退出码 2。m5-spec 5.9 的 codex 那行本来就没带，可以用。同名再加一次的行为没测。
- `mcp list --json`、`mcp get --json` 里，不写超时时 `tool_timeout_sec` 是 null。
- 默认工具超时：不写 tool_timeout_sec 时，一个 200 秒才回的工具正常完成（durationMs 200013）。确切默认值没测（没等更久）。
- `tool_timeout_sec = 3` 时 3 秒失败（"timed out awaiting tools/call after 3s"），同时给 MCP 服务发了 `notifications/cancelled`。
- 结论：opendots_wait 的 50 秒比 Codex 的默认超时短。

### V41 account/read

- schema（GetAccountResponse）：`account` 是 null，或者 `{type: "apiKey"}`、`{type: "chatgpt", email, planType, workspaceName?}`、`{type: "amazonBedrock", usesCodexManagedCredentials}`、`{type: "gcp"}` 之一。另有 userId、requiresOpenaiAuth，返回里还有 workspaceRouting。
- **用自定义提供方时一律读不出：** `{account: null, userId: null, requiresOpenaiAuth: false, workspaceRouting: null}`。没登录、apiKey 登录后、手写 ChatGPT 的 auth.json、auth.json 坏了，都一样。这时 `codex login status` 是能分清的（"API key configured"、"Logged in using ChatGPT"、"failed to deserialize CLI auth from file"）。
- `account/login/start {type: apiKey}`：返回 `{type: "apiKey"}`，推 account/login/completed（success）和 account/updated（authMode apikey）。auth.json 写成 `{auth_mode: "apikey", OPENAI_API_KEY: <明文>}`，权限 0600。account/logout 删掉 auth.json。
- **用内置 openai 提供方时：** 没登录是 account null、requiresOpenaiAuth true。同一进程里登录后马上读到 apiKey。另一个进程用 `codex login --with-api-key` 登录后，正在跑的 app-server 还读到 null，重启后才读到。auth.json 坏了是 account null，不报错。
- **内置提供方加手写的 ChatGPT 登录：** account/read 先要联网做 workspace routing discovery。离线时 15 秒后报 -32603 "workspace routing discovery timed out"；带 refreshToken 也是 15 秒后报错。
- 真的 chatgpt 结构（email、planType）离线拿不到，只能照 schema。
- 结论：自定义提供方下登录方式一律当不明。account/read 只在 model_provider 是 openai 时调，要设超时，报错当不明。app-server 会缓存登录状态，你在终端里重新登录后，Dot 的 app-server 要重起才读得到。

### V49 凭据会不会写进文件

- 试了两种传法：线程配置里 `http_headers` 带凭据，和 `bearer_token_env_var`（凭据在 app-server 的环境变量里）。
- 各跑一个 Dot 线程：调 MCP 工具、再跑一轮、config/read、thread/read，重启后 resume 再跑一轮。然后在整个临时目录里搜凭据原文 `odc_m5chk_SECRET_7f3a9b`。
- 两种都一个文件都没搜到：rollout、所有 `*.sqlite` 和 `-wal`、logs、shell_snapshots、tmp 里都没有。thread/start 的返回、config/read、thread/read、发给模型的请求体和请求头里也没有。
- 对照：同一轮的工具结果 "echo:v49" 在 rollout 和 `thread_history_1.sqlite-wal` 里搜得到，说明搜法能搜到这些文件。
- 结论：继续用 http_headers。

### V50 Agent 拒绝读取 sessions、archived_sessions

- Agent 线程参数用 adapter-codex 的 `buildThreadStartParams` 生成（read_only），denyRead 设成 `<CODEX_HOME>/sessions` 和 `archived_sessions`。
- thread/start 正常，rollout 照写，重启后 thread/resume 正常。沙箱里 ls、cat 这两个目录和 rollout 都是 Permission denied。
- **但没挡住：** 别的线程的对话文字在 `<CODEX_HOME>/thread_history_1.sqlite-wal`、`state_5.sqlite-wal` 里是明文（grep 到了标记）。config.toml 和别的 sqlite 文件也读得到。CODEX_HOME 下还有 goals_1、logs_2、memories_1、queue_1、state_5、thread_history_1 这几个 sqlite 库（名字里的数字跟着版本变）。
- 改成整个拒绝 CODEX_HOME：ls、cat、grep 全部读不到，thread/start、写 rollout、重启后 resume 照常。
- archived_sessions 第一次归档时才建，开头不存在。
- 结论：只拒绝两个目录不够。改成拒绝整个 CODEX_HOME，或者再加上下面所有的 sqlite 文件（`-wal`、`-shm` 会随时新建，逐个列不稳）。Codex 进程自己读写不经沙箱，不受影响。见 D-312（你选了后一种，按后缀现列）。

### V51 Dot 拒绝家目录、根目录；审批

- Dot 线程用 `config.permissions.opendots_dot = {extends: ":read-only", filesystem: {...}, network: {enabled: false}}`。为了看命令，临时打开了 shell 工具。
- **拒绝整个家目录：** thread/start、Codex 进程、MCP 调用、写 rollout 都照常。但命令不是一律失败：bash 先报读不了 .bashrc；`ls /`、`cat /etc/hostname`、`echo` 照样成功，只有碰家目录的命令失败。
- **拒绝 "/"**（加不加 cwd 的 read 口子都一样）：Codex 进程、MCP、rollout 照常。每条命令都失败，exitCode 1，报 "bwrap: execvp …/codex: No such file or directory"。
- **审批：**
  - `untrusted` 让每条命令先发 `item/commandExecution/requestApproval`，ls、echo、pwd、cat 也问，没看到"已知安全"的命令绕过。客户端拒绝后命令不执行。只读配置和拒绝 `/` 都是这样。
  - never、on-request 从不问。
  - granular 在稳定协议下被拒（要 experimentalApi）；声明 experimentalApi 后各项都设 true，命令也不问。
  - untrusted 不影响 Dot 的 MCP 调用（有 `default_tools_approval_mode = "approve"`，V13）。
- 连 127.0.0.1 的 curl 失败（exit 7）。
- 没核对：code mode 的 `exec`、apply_patch 在 untrusted 下会不会也先审批（V51 看的是 shell 命令）。
- 结论：要"命令一律失败"得拒绝 "/"。approvalPolicy 可以改成 untrusted，平台一律拒绝，比 never 多一层。见 D-311。

### V52 断网

- 本机能用 `unshare -rn`：只有 lo，resolv.conf 指向 127.0.0.53，连 1.1.1.1 "Network is unreachable"。
- 键名：`check_for_update_on_startup = false`、`[analytics] enabled = false`、`[feedback] enabled = false`、`[otel] exporter = "none"`、`trace_exporter = "none"`、`metrics_exporter = "none"`、`log_user_prompt = false`。
  - `app-server --strict-config --print-startup-config` 认这些键（退出码 0）。在同一张表里加一个 bogus 键就失败（退出码 1，"startup configuration unavailable"），说明键名对。
  - 也可以用 `-c key=value` 在命令行传。
- strace 跟整棵进程树，流程是开线程、调一次 MCP、account/read、model/list、空闲 8 秒。有没有这些键结果一样：
  - DNS 查 github.com、api.github.com、chatgpt.com（经 127.0.0.53:53）。
  - 启动时执行 `git -c safe.bareRepository=explicit ls-remote https://github.com/openai/plugins.git HEAD`。这是插件市场同步，features.plugins 默认开。
- config.toml 写 `[features] plugins = false` 或命令行 `--disable plugins` 以后：没有 DNS，没有 git，除了回环上的假服务、nscd 套接字和 netlink 什么都不连。不加那几个键、只关 plugins 也一样。
- app-server 默认就不开统计（请求头的元数据里 `analytics_enabled: false`）。
- 结论：断网键要再加 `features.plugins = false`。你在 config.toml 里装的插件会不会给 Dot 线程加工具，没核对，所以 Dot 线程和 dotToolCheck 也关掉插件。

---

## 4. Claude 部分（V16～V31、V53，另含 V32、V33）

脚本在 `packages/testkit/e2e/m5-checks/claude/`。CLI 的 HOME、CLAUDE_CONFIG_DIR、TMPDIR、cwd 都在 `/tmp/m5chk-claude-run/` 下。下面的"Agent 的参数"指 claude-runner 现在给 Agent 的 query 参数（`settingSources: []`、`strictMcpConfig: true`、canUseTool 加 denyRead），"Dot 的参数"指 m5-spec 4.3。

### V16 `claude mcp add` 的写法和默认超时

- 写法：`claude mcp add --scope user opendots -- "/opt/opendots/node dir/node" /opt/opendots/opendots-mcp.mjs --token-file <文件>`。退出码 0，打印 "Added stdio MCP server opendots ... to user config"。
- 写到哪：设了 CLAUDE_CONFIG_DIR 时写进 `$CLAUDE_CONFIG_DIR/.claude.json`，没设时写进 `$HOME/.claude.json`，旁边还建一个 backups 目录。条目是 `mcpServers.opendots = {type: "stdio", command, args, env: {}}`，路径里的空格原样保留。
- 同名再加一次：退出码 1，报 "MCP server opendots already exists in user config"。
- `-e` 会吞掉后面的参数（`-e FOO=bar opendots2` 报 "Invalid environment variable format: opendots2"），名字要写在 `-e` 前面。
- http 写法加的 `--header` 会把令牌明文存进 .claude.json。
- `claude mcp list` 会把服务都启动一遍，做健康检查。
- 默认超时（读 CLI 代码）：总超时取服务的 `timeout`（≥1000 时）、`MCP_TOOL_TIMEOUT`、1e8 毫秒中第一个有的；空闲超时取 `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT`，默认 stdio 1800 秒、http 300 秒。50 秒比这些都短。
- 补充（m5-spec 5.10 第 4 点）：配置目录里先照用户的做法用 `mcp add --scope user` 加一条 opendots，再用 Dot 的参数、Agent 的参数开会话，它都没有启动，init.mcp_servers 里只有动态加的那个。对照组（strictMcpConfig false、settingSources [user]）会启动，source 是 user，标记文件也出现了。
- 结论：一致。重新配对时先提示 `claude mcp remove --scope user opendots`。

### V17 `tools: []` 去掉了哪些工具

- `tools: []` 加 dontAsk 加写全名的 allowedTools：请求的 `tools` 只剩 MCP 工具（`mcp__opendots_dot__dot_echo`、`mcp__opendots_dot__dot_unlisted`）。
- ToolSearch、Skill、Task/Agent、AskUserQuestion 都没有了。调它们回 "No such tool available: X. X is disabled for this session"。
- init 的 `tools` 就是 MCP 服务 tools/list 的全部，包括不在 allowedTools 里的，不按 allowedTools 过滤。init 每一轮都重发，内容一样。
- init 的 `skills`（16 个）、`slash_commands`（44 个）在 `skills: []` 下也不空。
- 不设 `ENABLE_TOOL_SEARCH=false` 时，请求里多一个 `DeferredToolPlaceholder`。不设 `CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS` 时，init 列出 5 个 agent。
- oneshot（`persistSession: false`、`maxTurns: 1`、不挂 MCP）：init 的 tools、mcp_servers、agents 都是空的，只发 1 次请求（tools 为空），不写会话记录。
- 结论：一致。4.4 的"init.tools 是 allowedTools 的子集"实际要求 MCP 服务的工具清单是 allowedTools 的子集，两者都来自冻结的工具集，成立。不要核对 skills 和 slash_commands。4.3 的两个变量要保留。

### V18 dontAsk 加全名的 allowedTools

- 名单里的 MCP 工具直接执行（假 MCP 收到了 tools/call）。
- 服务列出、但不在名单里的工具不执行，结果是 "don't ask mode" 的拒绝，记进 `result.permission_denials`。
- 自带工具都回 "No such tool available"，Bash 没有跑。

### V19 `client_composed` 的效果

- 关掉了两件事：`@路径` 的展开；开头的 `/` 当命令（不带时 /context 在本地执行、不发请求，/model 换了模型；带上以后都当普通文字发出去）。
- **没有跳过环境说明。** 带和不带时，第一条请求的 system 块、tools、消息结构完全一样：
  - Agent 的参数：826 字的 user 提醒（含 gitStatus）、583 字的署名提醒、用户的文字，再一条 9122 字的 role:system "# Environment" 消息。
  - Dot 的参数：用户的文字，加一条 868 字的 "# Environment" system 消息。
- 每轮开头的附加内容：settingSources 为 [] 时，带不带都没有。改了读过的文件、放嵌套的 CLAUDE.md、放根目录的 CLAUDE.md，第二轮都没多东西。
- 结论：不一致。4.5 要改：client_composed 只管 `@` 和 `/`。Agent 不带它的理由（会丢掉工作目录、平台、git、日期、CLAUDE.md）不成立，见 V53。

### V20 插话

- 带 client_composed 时，MCP 工具执行期间送的 `next` 插话，在下一条请求里是一条 role 为 system 的消息，放在 tool_result 后面。
- 文字："The user sent a new message while you were working:\n<原文>\n\nThis is how Claude Code surfaces messages ... Address the message above as you continue this turn."
- 带和不带一样。在跑的 MCP 调用没有被打断。
- 结论：一致。4.6 的前提成立，steerSources 维持只有"你"。

### V21 `shouldQuery: false`

- 不发请求。
- SDK 仍然推一条 result/success，`num_turns` 是 0，还有 command_lifecycle 事件。
- 下一条真正发请求的消息带上了前面追加的两段（APPEND-ONLY-TEXT-1、-2），各是一个 text 块，放在正文前面。
- 结论：一致。runner 收到 `session.append` 之后那条 `num_turns: 0` 的 result，不能当成一轮结束、轮次记录或出错。

### V22 压缩钩子

- SDK 模式下，手动 `/compact` 和自动压缩后，SessionStart（source 为 compact）都触发。手动、自动、大的手动三种的顺序都是：PreCompact、SessionStart（any）、SessionStart（compact）、PostCompact。
- PreCompact 收到 `{trigger, custom_instructions}`。auto 时返回的 systemMessage，以 "Additional Instructions:\n..." 并进压缩请求，和 `/compact` 的要求同一个位置。
- **补回落在哪：** `additionalContext` 落在下一条请求末尾那条 role:system 的 "# Environment" 消息里，写作 "SessionStart hook additional context: …"。
- **超过 1 万字**（测了 12046 字）：存成 `$CLAUDE_CONFIG_DIR/projects/<cwd>/<会话>/tool-results/hook-…-SessionStart-…-additionalContext.txt`，上下文里只留 `<persisted-output>` 里的 "Preview (first 2KB)"。
- **完成信号：**
  - `/compact` 的 result 是 `{subtype: "success", is_error: false, num_turns: 0, result: "", local_command: …}`，没有 `compact_result` 字段。
  - `compact_result` 在一条 system/status 消息上：先有 status 为 "compacting" 的，再有 `{subtype: "status", status: null, compact_result: "success"}`。
- compact_boundary 的 compact_metadata 有 trigger、pre_tokens、post_tokens、cumulative_dropped_tokens、duration_ms；自动压缩还有 preserved_segment、preserved_messages（保留的最近消息）。
- 钩子的状态行（"<local-command-stdout>Compacted PreCompact [callback] completed successfully"）和命令提示块也进了下一轮的上下文。
- 压缩请求用 5 分钟缓存（见 V24）。
- 结论：钩子部分一致，1 万字的退路要留；完成信号和 spec 不一样。4.8 改成看 system/status 上的 `compact_result`，再等那条 num_turns 为 0 的 result。

### V23 `getContextUsage`

- summary：轮前、轮后都不发请求。full：发 2 次 `/v1/messages/count_tokens`。
- summary 返回 16 个字段：agents、apiUsage、autoCompactThreshold、autocompactSource、categories、gridRows、isAutoCompactEnabled、maxTokens、mcpInstructions、mcpTools、memoryFiles、messageBreakdown、model、percentage、rawMaxTokens、totalTokens。例：maxTokens 1000000，autoCompactThreshold 967000，isAutoCompactEnabled true。
- 结论：一致，只用 summary。

### V24 缓存时长的写法

- 只有小写的 `CLAUDE_CODE_PROMPT_CACHE_TTL=1h` 生效：请求带 `cache_control: {type: "ephemeral", ttl: "1h"}` 和 `extended-cache-ttl-2025-04-11` beta。
- 写成 `3600`、`60m`、`1H`、`5m`，都悄悄退回 `{type: "ephemeral"}`（5 分钟），也没有 beta。不设时，用 API 密钥也是 5 分钟。
- 压缩请求不看这个变量，看 `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL`，默认 5 分钟。TTL=1h 时压缩请求仍是 `{type: "ephemeral"}`；再设 SUBAGENT 的为 1h，压缩请求也变成 1 小时。
- 结论：写法有坑，按常量传 "1h"。压缩请求要不要 1 小时可以不管：它是一次性的，读的还是 1 小时的前缀。

### V25 `context_management`

- 测了十个模型（sonnet-5-5、opus-5-5、haiku-5-5、fable-5-2、opus-4-6、sonnet-4-6、opus-4-5、sonnet-4-5、haiku-4-5，opus-4-1 被换成 opus-5-5），都只发 `context_management: {edits: [{type: "clear_thinking_20251015", keep: "all"}]}`。
- 思考：4-5 及更早的用 `{type: enabled, budget_tokens: 31999}`，更新的用 adaptive。
- 读代码：清工具结果（clear_tool_uses）只来自"空闲后清理工具结果"，由服务端开关 tengu_jiggly_blossom 控制，默认关；拿不到开关时是 unknown，不发。
- 结论：一致，风险比预想的小。剩下的风险是服务端开关被打开，而 Dot 经常空闲。建议代理看到 clear_thinking 以外的编辑时记警告，真实验收再看一次。

### V26 前缀是否稳定、固定开销

- 7 条主请求（各轮之间、关掉后恢复、SIGKILL 后恢复）：system（去掉计费块、去掉 cache_control）和 tools 每次都一样。
- 计费头在一个会话里不变（"x-anthropic-billing-header: cc_version=2.1.326.94d; cc_entrypoint=sdk-ts;"），不同会话之间后缀不同。
- messages 只追加，唯一的变化是缓存标记所在的块在字符串和数组写法之间切换。Environment 消息（864 字）一直在第 2 条。
- Dot 的固定开销（按 m3 的换算）：计费块 73 字约 25；SDK 开场白 "You are a Claude agent, built on Anthropic's Claude Agent SDK." 62 字约 21；Environment 864 字约 288；合计约 334。
- 请求里 2 个工具的定义是 315 字，对应的 MCP tools/list JSON 是 275 字，多约 15%。接口自己加的工具说明离线量不到。
- Codex 那半没做。顺带的数：V1C 里 Codex 的内置提示词 1.8 万～2.2 万字（gpt-6-luna 18037，gpt-6.1-sol 21769，gpt-5.5 约 2.1 万）。
- 结论：一致。2.11 Claude 的默认值 10000 太大，改成约 1000 加 1.15 倍的工具清单估算，有真实读数后照旧替换。

### V27 杀掉时有 MCP 工具在跑

- 在 MCP 工具 dot_slow（8 秒）执行时 SIGKILL 掉 CLI（经包装脚本的 pid 文件）。假 MCP 看到 HTTP 请求断开，会话记录以一个没配对的 tool_use 结尾。
- 恢复后 CLI 自己补一条 tool_result："[Tool call interrupted: the session ended before this call's result was recorded, so its outcome is unknown. Check whether it took effect before relying on it or running it again.]"，再补一条 assistant "No response requested."。
- 下一次请求合法（tool_use、tool_result 配对），result 不报错。第一次新请求之前没有回放的 SDK 消息。
- 结论：一致。平台的"上一轮被重启打断"通知仍有用，因为工具结果不确定。集成者补注：恢复时不回放，m5-spec 2.8 原来写的"Claude 看 CLI 回放的记录对账"做不到，没确认的投递照 4.10 原样重发。

### V28 缓存开关的优先级

- 实测：FORCE_PROMPT_CACHING_5M > CLAUDE_CODE_PROMPT_CACHE_TTL > 设置里的 promptCacheTtl > ENABLE_PROMPT_CACHING_1H。FORCE_5M 加 TTL=1h 是 5 分钟；TTL=5m 加设置 1h 是 5 分钟；TTL=5m 加 ENABLE_1H 是 5 分钟；设置 5m 加 ENABLE_1H 是 5 分钟；只有设置 1h、或只有 ENABLE_1H 时是 1 小时。
- CLI 的解析函数和这个一致。另有 `CLAUDE_CODE_MESSAGES_PROMPT_CACHE_TTL=5m`，会强制消息部分用 5 分钟。
- 结论：一致。FORCE_PROMPT_CACHING_5M 和 CLAUDE_CODE_MESSAGES_PROMPT_CACHE_TTL 不能进 Dot 的环境。

### V29 接口出错

- **429、529：** 指数退避，不看 retry-after-ms。一直 429 时的间隔：523、1242、2092、4516、9821、16227、32273、32427、33764、37325 毫秒。共 11 次（max_retries 10），约 3 分钟。
  - 每次重试推 `system/api_retry {attempt, max_retries: 10, retry_delay_ms, error_status: 429|529, error: "rate_limit"|"overloaded"}`。用 API 密钥时没有 rate_limit_event。
  - 最后的 result：subtype 是 "success"（！），但 `is_error: true`，`terminal_reason: "api_error"`，带 `api_error_status`。assistant 的 error 是 rate_limit 或 server_error，result 文字是 "API Error: Request rejected (429) · ..." 或 "API Error: 529 ..."。
- **额度不足的 400：** 只发 1 次，error 是 billing_error，"Credit balance is too low"。
- **上限专用的 400**（invalid_request_error、`opendots_budget_cap:` 前缀、`x-should-retry: false`）：
  - 共 3 次请求，没有 api_retry 事件。CLI 不理这个头：去掉 `thinking-token-count-2026-05-13` beta 重试一次，再去掉 `thinking-display-updates-2026-08-18` 和 `thinking.display` 又试一次。
  - 去掉的东西在这个会话里一直不加回来（400-once-sticky：后面的请求还是没有那个 beta），前缀因此变了。
  - result："API Error: 400 opendots_budget_cap: ..."，error 是 unknown。
- **加 `x-should-retry: false` 的其他状态码：**
  - 429：只发 1 次，但 error 是 rate_limit。
  - 409：只发 1 次，error 是 unknown。
  - 402（`billing_error`）：只发 1 次，error 是 unknown。
  - 三种的 result.result 里都能看到前缀，例如 "API Error: 402 opendots_budget_cap: this Dot reached its spending cap for today."。
- 结论：不一致。到上限的专用错误不用 400（CLI 照样重试两次，还永久改掉会话的 beta 和思考参数），改用 402 加 `x-should-retry: false` 加前缀：只发 1 次，不当成认证出错，也不当成限流。适配器认错误要看 `is_error`、`terminal_reason`、`api_error_status`，不能看 subtype。"重试中"可能持续 3 分钟左右。经代理的 dsh 等别的智能体对 402 的反应没核对。

### V30 自动压缩阈值

- 阈值是窗口减 33000。
  - 1M 窗口：maxTokens 1000000，阈值 967000。包括 default/opus（→ claude-opus-5-5）、sonnet、haiku（→ claude-haiku-5-5）、fable（→ claude-fable-5-2）、claude-fable-5-5、claude-sonnet-5-5[1m]。
  - claude-haiku-4-5、claude-sonnet-4-5：200000 和 167000。
  - claude-opus-4-1 被换成 claude-opus-5-5。isAutoCompactEnabled 是 true。
- 读代码：
  - 空闲压缩（设置 idleCompaction，默认开）只对有人值守的入口生效，sdk-ts 不算，而且还要 1 小时缓存。
  - 睡眠压缩要 CLAUDE_CODE_SLEEP_COMPACT 加 CLAUDE_CODE_REMOTE；冷压缩要 CLAUDE_CODE_COLD_COMPACT。
  - CLAUDE_AUTOCOMPACT_PCT_OVERRIDE 只在 CLAUDE_CODE_REMOTE 下生效。IDLE_THRESHOLD_MINUTES、IDLE_TOKEN_THRESHOLD 只管 TUI 里提示 /clear。
- 结论：一致，不设变量时这三种都是关的。

### V31 `autoMemoryEnabled`、`skills: []`

- 用自定义字符串的 systemPrompt 时，请求里本来就没有记忆说明，设不设都一样。
- `autoMemoryEnabled: false` 去掉了 init 的 memory_paths。对照：用 claude_code 预设、不设设置时，system 从 3678 字长到 5776 字（多了 "# Memory" 一节），还建了 `CONFIG/projects/-tmp/memory`；设了 `autoMemoryEnabled: false` 两样都没有。
- `skills: []` 看不出任何效果：init 的 skills（16）和 slash_commands（44）带不带都一样，请求里也没有技能清单，因为 `tools: []` 已经去掉了 Skill 工具。
- 测试环境的副作用：project 键是 "-tmp"、"Is a git repository: true"，是因为本机有一个无关的 `/tmp/.git`。
- 结论：一半不一致。`autoMemoryEnabled: false` 保留；`skills: []` 无害但不起作用，不要把它算作锁定。

### V32 无状态的 MCP 传输

- 做法：SDK 1.32.2，每个请求新建 Server 和 `WebStandardStreamableHTTPServerTransport({sessionIdGenerator: undefined, enableJsonResponse: true})`。
- POST：
  - 不经 initialize，直接 tools/call、tools/list：200，application/json，没有 mcp-session-id。initialize 也行，同样不发会话编号。
  - 通知回 202。
  - 不认识的 MCP-Protocol-Version 回 400。
  - Accept 只有 application/json 时回 406（两种都要有）。
- 其他方法：GET 带 `Accept: text/event-stream` 回 200，是一条开着的 SSE 流；不带回 406。DELETE 回 200。PUT 回 405。
- 复用一个无状态的传输会抛错（"cannot be reused"）。
- 结论：GET、DELETE 和 spec 不一样。5.8 的 Hono `/mcp` 路由要在交给传输之前，自己对所有非 POST 回 405。5.9 的小程序 Accept 要带两种类型（spec 已经这样写）。

### V33 dsh 读不读用户级的 MCP 配置

- 读源码和文档：dsh 只从自己的配置读 MCP 服务：profile 里的配置、`$DSH_HOME/profiles/<p>/cordis.patch.yml`、`$DSH_HOME/cordis.patch.yml`、`--patch` 给的文件，加上 ACP 的 session/new 带的 mcpServers。不读 `~/.claude.json`、`.mcp.json`、`~/.codex`。`$DSH_HOME` 没设时是 `~/.dsh`，`$DSH_AGENTS_HOME` 没设时是 `~/.agents`。
- 实测（只发 initialize 和 session/new，不调模型）：在临时 HOME 的 `~/.dsh/cordis.patch.yml` 里放一条会建标记文件的 stdio MCP。
  - 只设 HOME（你自己跑 dsh）：它启动了，标记文件出现。
  - 照 OpenDots 的方式启动（私有的 DSH_HOME、DSH_AGENTS_HOME，`--patch` 用 dshPatchYaml 生成，带 DSH_PERMISSION_MODE）：它没有启动。私有 `$DSH_HOME/cordis.patch.yml` 里放的对照那条启动了。
  - 两种 session/new 都成功。
- 结论：一致。OpenDots 自己的 dsh Agent 看不到你加的 `opendots`。

### V53 Agent 不带 `client_composed` 时（第 24 题、D-288）

用 claude-runner 的 Agent 参数，canUseTool 一律拒绝，denyRead 里有 `~/.ssh`。

- **`@` 展开成文件内容**的写法：普通的 `@文件`；`@~/.ssh/id_rsa`（临时 HOME 里的假文件，在 denyRead 里）；工作区外的绝对路径；`@"..."`；前面是句号 。、不换行空格、制表符、换行的。全程没有调用 canUseTool。
- **不展开**的写法：`@` 前插零宽空格或 U+2060（带引号、带 `~` 的也挡住）；反引号、括号、全角 ＠、反斜杠。
- **开头的 `/`：** /context 在本地执行，不发请求；`/model claude-haiku-4-5` 换了后面请求的模型；/dataviz 展开了技能；不认识的命令带一段 system-reminder 发给模型。前面加空格、换行、零宽空格、U+2060、反引号，或者写成 `//`、全角 ／，就当普通文字发给模型。
- **带上 client_composed 以后**，上面这些都不发生。Agent 请求里的其他东西一样不少：system、tools 一字不差，826 字的上下文提醒（含 gitStatus）、583 字的署名提醒、9122 字的 Environment 都在。settingSources 为 [] 时带不带都没有每轮开头的附加内容。
- 也就是说，client_composed 只去掉两样：`@路径`、`@server:resource` 的展开，和斜杠命令（本地命令、/model、技能）。
- 结论：第 4.5 节和第 24 题推荐方案的前提不成立。建议 Agent 也带 client_composed：什么都不少，还堵上了绕过 canUseTool 和 denyRead 的口子。以后的 CLI 不认这个字段时，再由 runner 在每个 `@` 和开头的 `/` 前插 U+2060，这个写法挡住了测过的所有变体。每次升级 CLI 都重跑 V19、V53。见 D-313。

---

## 5. 回写了什么

都在 [m5-spec.md](../m5-spec.md) v0.3，改过的句子标"（0 核对修订，见 m5-checks V<n>）"。

- **改了你确认过的决定，记成新决定，都待你确认：**
  - **D-310**（修订 D-287 的做法、D-308 的适用条件；V1、V2、V7、V52）：Codex Dot 线程的关闭清单换成实测的写法；每个 Dot 线程下发由 `codex debug models --bundled` 生成、去掉工具字段的模型目录；dotToolCheck 按 `additional_tools` 的命名空间认工具，放行 3 个 MCP 资源工具。D-308 的退路默认不用。
  - **D-311**（修订 D-308 和 3.2；V51）：Dot 线程整个拒绝读取 `/`；approvalPolicy 改成 untrusted，命令的审批请求平台一律拒绝。
  - **D-312**（修订 D-309；V50）：推荐把 Agent 的拒绝读取从 `sessions/`、`archived_sessions/` 改成整个 `<CODEX_HOME>`；2026-11-19 你选了只拒绝对话记录文件，改成两个目录之外再拒绝 `<CODEX_HOME>` 顶层现有的 sqlite 库文件。
  - **D-313**（修订 D-288 的 Agent 部分；V19、V53）：Claude Agent 的消息也带 client_composed。
- **只改 spec 的：** 工具名（2.5、2.7，V2）；Codex 插话可以落在 MCP 工具执行期间（2.4、3.6，V3）；自检第 2 项（3.4，V6）；登录方式先看提供方、account/read 带超时（2.15、3.11，V41）；搬家时换 cwd（10.5，V14）；断网键加插件（12.3，V52）；Claude 的压缩完成信号（4.8，V22）、缓存时长的写法（4.3、4.7，V24、V28）、到上限的专用错误改用 402（4.11，V29）、固定开销的默认值（2.11，V26）、`num_turns: 0` 的 result（4.2，V21）；`/mcp` 路由自己挡非 POST（5.8，V32）；重新配对先 remove（5.9，V16）；拒绝读取相关的单测、场景、不变量、文件归属跟着改。
- **条件定下来、决定本身不变的：** D-288 的两个条件（V3：插话不取消工具，放开；V20：有包装，Claude 照旧只插你的消息）；D-290 的 V6（按键合并，D-159 第 2 点不用另改）；D-309 依据里的 V49（凭据不落盘，继续用 `http_headers`）。

---

## 6. 留给真实验收的

离线做不到、要你同意后在真实验收（m5-spec 12.5、17.4）里看：

1. （V44）用 ChatGPT 登录、内置 `openai` 提供方时：Dot 线程下发的模型目录是否照样生效，真实请求里有没有 dotToolCheck 没见过的工具；请求的写法（离线只见过自定义提供方的 responses-lite）；工具名是不是仍是命名空间写法。
2. （V44）真后端的额度错误走 `usageLimitExceeded` 还是 `other`；`account/read` 的 chatgpt 结构（email、planType）。
3. （V44）`include_apps_instructions` 在有 apps 时是否生效；gpt-6.x 的多智能体说明在改过的目录下还在不在。
4. （V45）Claude 的 `context_management` 在真接口上是否仍只有 `clear_thinking`；接口自己加的工具说明有多长（V26 的余量够不够）。

---

## 7. 怎么重跑

**Codex**（要装 codex-cli 0.169.0，本机能用 `unshare -rn`）：

```bash
# 全部核对，结果每项一个 JSON，写到 $OPENDOTS_M5CHK_ROOT/results/（必须在 /tmp/m5chk-* 下）
node packages/testkit/e2e/m5-checks/codex/run.ts
node packages/testkit/e2e/m5-checks/codex/run.ts --only V1,V1C --full    # V1 的全量扫描（215 个特性 × 4 个模型），慢
# 关键结论的可选测试（21 条）；没装 0.169.0 或建不了命名空间时整组跳过
npx vitest run --config packages/testkit/e2e/m5-checks/codex/vitest.config.ts
```

**Claude**（要装钉住的 SDK，本机能用 `unshare -rn`）：

```bash
npm install --prefix /tmp/m5chk-claude-sdk --ignore-scripts \
  @anthropic-ai/claude-agent-sdk@0.3.326 @anthropic-ai/sdk@1.9.0 @modelcontextprotocol/sdk@1.32.2 zod@4.6.7
pnpm exec vitest run --config packages/testkit/e2e/m5-checks/claude/vitest.config.ts   # 约 5 分钟
M5CHK_CLAUDE_SLOW=1 pnpm exec vitest run --config packages/testkit/e2e/m5-checks/claude/vitest.config.ts  # V29 加跑"一直 429 / 529"，各约 3 分钟
```

- SDK 放在别处时设 `OPENDOTS_CLAUDE_SDK_DIR`。SDK 不在、版本不对、不能用网络命名空间时整组跳过；dsh 不在 `/tmp/opendots-acp-spike/dsh` 时 V33 那一条跳过。
- 2026-11-19 跑过一遍：Codex 21 条全过；Claude 12 条、V32 8 条、dsh 1 条全过。
- 这些测试不在根目录的 vitest 里跑，CI 也不跑。断言写的是 2026-11-19 在上面这些版本上看到的样子；Codex 或 Claude CLI 升级后哪条不过了，说明对应的结论要重核，先改本文，再改 m5-spec。

| 文件 | 内容 |
| --- | --- |
| `codex/run.ts`、`checks.ts` | 入口和登记表；自己进命名空间 |
| `codex/app-server.ts`、`env.ts`、`util.ts` | 起 app-server（stdio）、断网检查、从零拼环境、临时目录 |
| `codex/fake-responses.ts`、`tool-snapshot.ts` | 假 Responses 服务（responses-lite 的写法）、从请求里取工具清单 |
| `codex/dot-params.ts`、`stdio-mcp-stub.ts` | Dot 线程的参数、打印环境变量的 stdio MCP 替身 |
| `codex/v01-tools.ts`、`v01c-catalog.ts` | V1、V1C |
| `codex/v03-v10-turns.ts` / `v05-v12-threads.ts` / `v06-v49-mcp.ts` / `v14-v51-sandbox.ts` / `v41-v52-misc.ts` | V3、V4、V9、V10 / V5、V7、V8、V11、V12 / V6、V13、V15、V16、V49 / V14、V50、V51 / V41、V52 |
| `codex/codex-checks.offline.test.ts` | 可选测试 |
| `claude/harness.ts`、`fake-anthropic.ts`、`fake-mcp.ts` | 公共部分：找 SDK、起 CLI、假 Messages 接口、假 HTTP MCP |
| `claude/check-v*.ts` | 每个文件一组核对，文件名带号；单独跑：`unshare -rn sh -c 'ip link set lo up && exec "$@"' sh node <文件>`，最后一行是 `M5CHK-RESULT <JSON>` |
| `claude/claude.offline.test.ts`、`dsh-v33.offline.test.ts`、`v32-mcp-stateless.offline.test.ts` | 可选测试 |

---

## 附录：0.169.0 上"已知不加工具"的特性（V1 的 enableOnTop，188 个）

在 V1 的推荐写法上逐个打开，请求里的工具都不变。m5-spec 3.3 开线程前的特性检查用它。不在名单里的：推荐写法强制设置的 26 个（25 个关、mentions_v2 开）、rollout_budget（打开要带 limit_tokens，没核对），共 27 个；V52 之后 plugins 也强制关。注意：名单里的 `remote_models`、`api_key_model_discovery` 和"模型信息从后端来"有关，离线看不出效果。

```
agent_message_board agent_message_board_mcp analytics_plan_history api_key_cyber_access_programs
api_key_model_discovery app_server_websocket_compression apply_patch_preserve_line_endings
apply_patch_streaming_events apps apps_early_resource_discovery apps_mcp_path_override artifact
async_compaction async_compaction_root_only auth_elicitation background_paginated_rollout_migration
bedrock_setup_wizard browser_annotation_api browser_use browser_use_external browser_use_full_cdp_access
chronicle cli_daybreak cli_resume_account_check code_mode_buffered_exec code_mode_host code_mode_host_grpc
code_mode_host_output_truncation code_mode_interrupt code_mode_prewarm code_mode_tool_description_first
codex_apps_mcp_2026_07_28 codex_git_commit collaboration_modes command_sessions_world_state
compaction_image_budget computer_use concurrent_reasoning_summaries content_item_kinds context_management
credential_masking critical_path_timing cwd_relative_turn_diffs daemon_auto_start
daybreak_program_propagation defer_mailbox_preemption deferred_tool_world_state elevated_windows_sandbox
enable_fanout enable_mcp_apps enable_request_compression exec_permission_approvals
executed_tool_call_metadata executor_capability_discovery experimental_windows_sandbox
external_agent_memory_import external_migration fast_mode gateway_setup_wizard gcp_setup_wizard
guardian_approval guardian_conversation_history_tools guardian_denial_reconsideration
guardian_enhanced_node_repl_transcripts guardian_ext guardian_include_additional_context
guardian_native_multi_agent_history guardian_node_repl_transcript_images guardian_recorded_items
guardian_reuse_parent_compaction guardian_root_handoff_context guardian_trust_orchestrator_connectors
guardianv2 guardianv2.thread_context guardianv2_decisions_comparison guardianv3 hooks hosted_search_policy
image_detail_original image_generation image_generation_animation image_resize_notice in_app_browser
in_app_chat in_app_dictation in_app_local_automation in_app_updates in_app_voice incremental_exec_tools
incremental_tools incremental_tools_legacy incremental_tools_legacy_gcp instant_interrupt
interrupt_on_cancel item_ids js_repl_tools_only local_thread_store_compression
local_thread_store_shared_compression login_shell_package_path mcp_connection_sharing
mcp_lazy_stdio_startup mcp_oauth_refresh_coordination mcp_tool_list_changed model_catalog_in_context
multi_agent_mode multi_agent_v2_dynamic_tools multi_env_copy_file network_proxy nonfatal_clock_read_errors
omit_app_server_notification_media omit_skill_descriptions output_token_replay personality
plugin_discovery_prefetch plugin_hooks plugin_sharing plugins powershell_shell_version
prediction_preserve_parent_tools prefer_mxc prevent_idle_sleep psp realtime_conversation
reasoning_effort_override recommended_plugins remote_compaction_v2 remote_control remote_models
remote_plugin request_rule resize_all_images respect_system_proxy responses_websockets
responses_websockets_v2 retain_client_developer_messages retain_client_tool_outputs
runtime_agent_instances runtime_metrics search_tool secret_auth_storage send_async_message shell_snapshot
shell_snapshot_v2 shell_zsh_fork simplified_selection_hints skill_catalog_deltas
skill_env_var_dependency_prompt skill_mcp_dependency_install skill_search skip_host_skill_discovery sqlite
stable_environment_tools standalone_web_search steer step_model_switching subagent_default_context_limits
subagent_thread_environments suppress_model_change_announcements system_proxy_fallback
terminal_resize_reflow terminal_visualization_instructions tool_call_mcp_elicitation
tool_search_always_defer_mcp_tools tool_suggest transcript_v2 tui_app_server tui_extensions_statusline
tui_multi_backend tui_workspace ultrafast_mode unavailable_dummy_tools unbounded_connection_retries undo
unified_exec_tty unified_exec_zsh_fork unified_image_budget untrusted_as_tool_output use_agent_identity
use_legacy_landlock use_linux_sandbox_bwrap use_xaa wake_on_agent_messages web_search_cached
windows_sandbox_service workspace_dependencies workspace_owner_usage_nudge worktrees write_stdin_approval
```
