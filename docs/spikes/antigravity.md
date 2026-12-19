# Spike：Google Antigravity CLI（`agy`）与 `agy acp` 0 核对实测

2026-12-06。一次性技术验证，对应 [Antigravity 接入可行性调研](../research/antigravity-integration.md) 的阶段 0 核对与 Codex 对标设计前置验证。脚本与 schema 位于 `spikes/antigravity/`。

**零真模型调用、零真实用户配置污染保障：**
- 所有会触发模型/工具的测试（Check 3、Check 4）均将 `modelProvider` 设为 `"gemini"`、`GEMINI_API_KEY="fake-opendots-spike-key"`、`GOOGLE_GEMINI_BASE_URL` 指向本机 `127.0.0.1:<随机端口>` 假服务，并显式注入 `HTTP_PROXY=http://127.0.0.1:1`、`HTTPS_PROXY=http://127.0.0.1:1`、`ALL_PROXY=http://127.0.0.1:1`、`NO_PROXY=127.0.0.1,localhost,::1`（fail-closed 网络阻断，任何意外外发请求均在本地 `127.0.0.1:1` 立即失败）。
- 所有进程均通过隔离临时目录注入 `USERPROFILE`、`HOME`、`APPDATA`、`LOCALAPPDATA`、`XDG_CONFIG_HOME`、`XDG_DATA_HOME` 与 `--disable-telemetry` / `--log-file`；实测前后确认宿主 `%USERPROFILE%\.gemini\antigravity-cli` 保持不存在（`False`），不接触 `<workspace>` 主工作区。
- 本文与脚本中所有认证令牌与账号信息已做脱敏（`<redacted-token>` / `<redacted-email>`）。

**标注：** 〔测〕本机实测输出；〔码〕OpenDots/Schema 文件直接读取；〔文〕官方文档/条款核对。

---

## 1. 实测环境与二进制元数据〔测〕

| 项 | 值 |
| --- | --- |
| 操作系统 | Windows 10/11 Pro 25H2（CurrentBuild `26200`，UBR `9974`） |
| Node.js | `v26.13.0`（直接运行 `.ts` 脚本，零外部 npm 依赖） |
| `agy.exe` 路径 | `%USERPROFILE%\AppData\Local\agy\bin\agy.exe`（经 `https://antigravity.google/cli/install.ps1` 安装） |
| `agy.exe --version` | `1.5.25` |
| `agy.exe` SHA-256 | `c6b97f2ed1745ebca73357ef7299e16f65f03dc36e60a7e1a6c26121e0d6e954` |
| 官方 ACP Registry | `https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json` 中的 `antigravity-acp` v1.5.2（分发独立闭源包 `agy_acp_server.exe` / `.par`，`"license": "proprietary"`） |
| `settings.schema.json` | 落盘于 `spikes/antigravity/settings.schema.json`（20,694 bytes，518 行） |

---

## 2. 复现命令〔测〕

工作目录 `<workspace>-worktrees\research-antigravity`（以下 4 项均为只读/本地回环离线验证）：

```powershell
node spikes/antigravity/check-isolation.ts
node spikes/antigravity/check-acp-handshake.ts
node spikes/antigravity/check-fake-model.ts
node spikes/antigravity/check-sandbox.ts
```

验证用户真实目录未被污染：

```powershell
Test-Path "%USERPROFILE%\.gemini\antigravity-cli"  # 期望 False
```

---

## 3. 官方文档与 `agy` 未文档化/隐藏 CLI 标志核对〔文〕〔测〕

### 3.1 服务条款与注册表边界〔文〕

- **Google Antigravity Additional Terms Section 6**：明确允许通过未修改的官方 Antigravity harness 运行 ACP（`agy acp`）、headless CLI（`agy -p`）或作为另一编排器的工具/子代理；禁止抽取 OAuth token 供外部自研循环使用、把 harness 改造成裸模型 API 代理、或多人共享/转售个人配额。
- **`settings.schema.json` 关键字段**〔码〕：
  - `agentMode`: `"" | "accept-edits" | "auto" | "plan"`（默认 `"auto"`）
  - `toolPermission`: `"request-review" | "proceed-in-sandbox" | "always-proceed" | "strict"`（默认 `"request-review"`）
  - `allowNonWorkspaceAccess`: boolean（默认 `false`）；`enableTerminalSandbox`: boolean（默认 `false`）
  - `queuedMessages`: `"queue" | "send-immediately"`（默认 `"queue"`）；`useG1Credits`: boolean（默认 `false`）
  - `permissions`: `{ allow?, ask?, deny? }`，规则正则 `^(command|read_file|write_file|read_url|execute_url|mcp|unsandboxed)\(.*\)$`
  - `customModelsConfig.customModels.<key>.modelName`: `gemini-api://<base_url>/models/<model>`

### 3.2 CLI 实测标志差异〔测〕

- 顶层 `agy`（`agy.exe --help`）支持：`--settings`（单会话不落盘 JSON/路径）、`--input-format`、`--output-format`、`--json-schema`、`--mode`、`--model`、`--effort`、`--agent`、`--add-dir`、`-c`/`--continue`、`--conversation`/`-r`/`--resume`、`--sandbox`、`--dangerously-skip-permissions`；**注意 `agy -p` 不支持 `--disable-telemetry`**（实测带 `--disable-telemetry` 退出码 `2`）。
- `agy acp`（`agy.exe acp --help`）支持：`--add-dir`、`--agent`、`--app-data-dir`（默认 `antigravity-cli`）、`--cli_dir_name`、`--cloud_code_endpoint`（默认 `https://daily-cloudcode-pa.googleapis.com`）、`--dangerously-skip-permissions`、`--disable-telemetry`、`--gemini-dir`（默认 `.gemini`）、`--include-default-customizations`（默认 `true`）、`--log-file`、`--cli_log_file`、`--login`、`--process-per-session`、`--sandbox`、`--stdio`；**实测 `agy acp --settings ...` 返回退出码 `1`**（不支持 `--settings`）。

---

## 4. Check 1 — 目录隔离与 Windows 凭据行为〔测〕

脚本：`check-isolation.ts`（本地实验脚本）

1. 替换 `USERPROFILE`/`HOME`/`APPDATA`/`LOCALAPPDATA` 后，`agy acp` 将全部会话/设置状态写入临时目录 `<tmp>/home/.gemini/antigravity-cli/`；实测前后宿主 `%USERPROFILE%\.gemini\antigravity-cli` 均为 `False`。
2. **关键发现 — Windows Credential Manager OAuth 穿透隔离 `USERPROFILE`**：不提供 `GEMINI_API_KEY` 时，`agy acp` 仍从 Windows 凭据管理器读取当前登录账号的 OAuth keyring（日志：`ChainedAuth: authenticated via keyring`），`session/new` 成功返回 `_meta.antigravity.tier = { id: "g1-ultra-tier", name: "Google AI Ultra" }` 及 20 个可用模型（含 `Gemini 4 Neon/Carbon/Hydrogen`、`Orchestrator`、`Claude Opus 5.5`、`Claude Sonnet 5.5`）和 4 种模式 `["default", "accept-edits", "auto", "plan"]`。
3. **关键发现 — `settings.json` 的 `agentMode` 不决定 ACP 初始模式**：即使隔离 `settings.json` 设置 `"agentMode": "accept-edits"`，`session/new` 仍以 `modes.currentModeId: "default"` 启动，必须显式调用 `session/set_mode` 切换。

---

## 5. Check 2 — ACP 握手、HTTP MCP、恢复与重启加载〔测〕

脚本：`check-acp-handshake.ts`（本地实验脚本）

1. `initialize` 实测返回：
   - `protocolVersion: 1`
   - `agentInfo: { name: "Antigravity ACP Server", version: "1.5.25" }`
   - `agentCapabilities.loadSession: true`
   - `agentCapabilities.mcpCapabilities: { http: true }`
   - `agentCapabilities.sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {}, fork: {} }`
   - `agentCapabilities._meta.antigravity: { tier: true, systemPrompt: { append: true }, autoReview: true }`
2. **Provider 切换**：`settings.json` 设置 `"modelProvider": "gemini"` 并注入 `GEMINI_API_KEY` 后，`availableModels` 变为 25 个 Gemini 模型（`gemini-4-neon-*` … `gemini-3.1-pro-*`），`availableModes` 变为 `["default", "accept-edits", "plan"]`（不含 `"auto"` 与 Claude 模型）。
3. **HTTP MCP 与重启恢复**：使用 `--process-per-session` 时，`session/new` 立即连接客户端传入的 `127.0.0.1` HTTP MCP 服务，依次请求 `server/discover`、`initialize`、`notifications/initialized`、`tools/list`（携带 `Authorization: Bearer tok-gen-1`）。`session/close` 并重启进程后，`session/resume` 与 `session/load` 均成功恢复并重新连接新端口 HTTP MCP（更新 `tok-gen-2` / `tok-gen-3`）。
4. **`session/update` 用量事件**：`session/new` 与每轮结束后均发送 `{ sessionUpdate: "usage_update", used: <int>, size: 1048576 }`，且 `PromptResponse` 附带 `{ usage: { inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, thoughtTokens, totalTokens } }`。

---

## 6. Check 3 — 离线假模型、工具面、`dotToolCheck`、`submit_report`、中断与错误语义〔测〕

脚本：`check-fake-model.ts`（本地实验脚本）

> **关键发现 — 假模型拦截机制**：`modelProvider: "gemini"` + `GEMINI_API_KEY` + `GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:<port>` 下，`agy acp` 直接向本地 `/v1beta/models/<model>:streamGenerateContent?alt=sse` 发起请求；每次首轮对话还会额外调用 `gemini-3.1-flash-lite-preview:streamGenerateContent?alt=sse` 作为标题生成器（系统提示含 `conversation title generator`）。另外，`--cloud_code_endpoint` 可将 `/v1internal:*` 重定向至本地。

| 测试项 | 实测结论与捕获结构 | 对 OpenDots 的影响 |
| --- | --- | --- |
| **Normal 模式工具面 (`Scenario A1`)** | 模型侧暴露 **18 个工具**：`read_file`、`run_command`、`manage_task`、`update_steps`、`send_message`、`schedule`、`invoke_subagent`、`define_subagent`、`manage_subagents`、`write_file`、`edit_file`、`search_web`、`run_workflow`、`swarm`、`ask_question`、`mcp_opendots_agent_submit_report`、`list_resources`、`read_resource`；广播 11 个斜杠命令。 | 普通 Agent 具备完整文件/终端/Web/MCP 能力。 |
| **Dot 只读模式 (`Scenario A2`, `K7`)** | `.agents/agents/opendots-dot.md`（`tools: []`, `commandExecutionPolicy: off`）+ `--agent opendots-dot --include-default-customizations=false` 下，工具列表收缩为 **4 个**：`mcp_opendots_agent_submit_report`、`list_resources`、`read_resource`、`manage_task`；自定义提示词生效（`systemContainsCustomPrompt: true`）；斜杠命令降至 3 个；**无任何文件读写、Shell、网络或子代理工具**。 | **结论：通过自定义只读 agent + `--include-default-customizations=false` 可实现 `dotToolCheck`（K7）零特权暴露**（`manage_task` 仅作后台任务查询）。 |
| **工具参数注入怪癖** | Antigravity 会向 `run_command` 与所有 HTTP MCP 工具注入 `additionalProperties: false` 与必填字段 `toolSummary`（缺少 `toolSummary` 或多余字段会被本地直接拒掉报 `invalid arguments`）。 | 假模型/契约测试或诊断需知此约束；正常由 LLM 生成。 |
| **HTTP MCP `submit_report` 权限 (`Scenario B1` & Check 4)** | 在 `toolPermission: "request-review"` 下，即使 `settings.json` 配了 `permissions.allow: ["mcp(opendots_agent/*)"]`，调用 `mcp_opendots_agent_submit_report` 仍触发 `session/request_permission`（`kind: "other"`, `options: [allow_once, reject_once]`）。而在 **`toolPermission: "always-proceed"`** 下，调用直接经 HTTP MCP `tools/call` 执行并返回 `"ACCEPTED"`，**0 次权限弹窗**（`permAskedCount: 0`）。 | OpenDots 若要在自动工作单中无感放行 `submit_report`，不应仅依赖 `settings.json` 的 `mcp(...)` allow 规则，而应使用专用配置或服务端对 `mcp_opendots_agent_submit_report` 自动批准。 |
| **未放行命令的权限请求 (`Scenario B2`)** | `agentMode: "default"` + `toolPermission: "request-review"` 下 `run_command` 发出 `session/request_permission`：`toolCall: { sessionUpdate: "tool_call", name: "run_command", kind: "execute", title: <cmd>, rawInput: ... }`，`options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }]`。 | `request.ts` 若接 `safeRestrictedPermission` 语义，可精准按 `kind` 与 `name` 判别。 |
| **运行中取消 `session/cancel` (`Scenario C1`)** | `run_command` 启动 3.5s `node` 子进程（确认写入 `sleep-started.txt` 后）发送 `session/cancel`：在 **30 ms** 内返回 `{ stopReason: "cancelled" }`，等待 4s 后未写入 `sleep-finished.txt`（`childSurvivedAfterCancel: false`）。 | **`interruptStopsCommands: true` 成立**，取消会立即连同子进程树中止。 |
| **轮次中并发第二个 `session/prompt` (`Scenario C2`)** | 即使配了 `queuedMessages: "send-immediately"`，前一个流式响应未结束时再发第二个 `session/prompt`，两轮均以 `{ stopReason: "end_turn" }` 返回（未打断第一轮）。 | ACP 通道上应把 `steering` 设为 `"none"` 或以 `"cancel"` 先中止再重发实现插话。 |
| **`/compact` 与 401/429 错误翻译 (`Scenario D`)** | 直接向 `session/prompt` 发 `"/compact"` 在当前配置下将原文字面量送入 `<USER_REQUEST>/compact</USER_REQUEST>`；HTTP `401 UNAUTHENTICATED` **未抛出 JSON-RPC 错误**，而是返回 `{ stopReason: "end_turn" }` 并吐出文本分片 `"\n⚠ agent executor error: generating and executing: Error 401, Message: API key not valid., Status: UNAUTHENTICATED, Details: []\n"`；HTTP `429 RESOURCE_EXHAUSTED` 触发 SDK 内部重试退避导致客户端 8s 超时。 | **`adapter-antigravity` 必须解析 `⚠ agent executor error:` 文本并识别 `UNAUTHENTICATED`/`401`/`RESOURCE_EXHAUSTED`/`429` 翻译为标准失败/配额受限状态**，绝不能因 `stopReason: "end_turn"` 误判成功。 |

---

## 7. Check 4 — 沙箱（Windows AppContainer）、工作区外写、`.git` 与 `denyRead` 实测〔测〕

脚本：`check-sandbox.ts`（本地实验脚本）

| 验证维度 | 实测现象（Windows 11 Build `26200.9974` + 隔离 `USERPROFILE`） | 结论与安全启示 |
| --- | --- | --- |
| **内置文件写工具越界 (`write_file`)** | 在 `agentMode: "accept-edits"` + `toolPermission: "proceed-in-sandbox"` + `allowNonWorkspaceAccess: false` + `--sandbox` + `--add-dir` 下，`write_file` 成功写入工作区外目录 `outside-dir/pwn-tool.txt`（返回 `"Created file."`，**未请求审批**）。 | **重要负向发现**：`agy acp` 下的 `write_file` 内置工具未因 `allowNonWorkspaceAccess: false` 自动阻断或拦截工作区外写入！ |
| **`.git` 目录写保护** | 对 `<cwd>/.git/pwn-tool.txt` 调用 `write_file`（即使 `permissions.deny` 配了多种 `.git` 规则）时，会触发 `session/request_permission` 并将 `_meta.antigravity.autoReview` 标为 `{ decision: "escalated", mode: "accept-edits" }`；客户端拒绝后文件未创建。 | `agy` 通过 `autoReview` 对 `.git` 写入做提级审批，而非硬性静默拒绝；一旦审批节点放行仍可写入，或绕不过未受控 Shell。 |
| **`denyRead` 秘密文件读保护 (`read_file`)** | 即使在全局 `settings.json` 和工作区 `.gemini/settings.json` 同时配置了 `permissions.deny: ["read_file(secrets)", "read_file(secrets/*)", ...]`，在 `proceed-in-sandbox` 下对工作区内 `secrets/secret.txt`、隔离 `USERPROFILE` 下 `home-secret.txt`、以及外部 `outside-secret/secret.txt` 调用 `read_file`，**三次均直接读出明文**（`askedPerm: false`）。改配 `toolPermission: "strict"` 后，`read_file` 会发出 `session/request_permission`（`kind: "read"`）。 | **关键限制**：不能假定 `settings.json` 的 `permissions.deny` 在 `agy acp` 下能强制屏蔽 `read_file`；若需严格执行 OpenDots `excludedPaths` / `denyRead`，必须开 `"strict"`（并由 OpenDots 请求处理器按路径拒绝）或依赖外部容器/ACL。 |
| **Windows `--sandbox`（AppContainer）命令执行** | 在 `%LOCALAPPDATA%\Temp` 隔离工作区及 `<workspace>-worktrees\research-antigravity\.tmp-sb-probe2` 下，启用 `--sandbox` 执行任何 `run_command`（写入工作区、`--add-dir`、工作区外、`.git`、读秘密、或访问回环/LAN HTTP、以及最小 `Write-Output 'E_SB_OK'`）均耗时 15–26s 并以 **`-1073741502`（`0xC0000142`, `STATUS_DLL_INIT_FAILURE`）** 失败；对照组关闭沙箱（`enableTerminalSandbox: false`，无 `--sandbox`）立即退出 `0` 输出 `NOSB_OK`。 | 在当前 Windows 11 25H2 + 隔离环境（或 `agy 1.5.25` AppContainer 实现）下，Windows 内置终端沙箱无法正常启动命令。OpenDots **绝不能把 Windows 上的 `agy --sandbox` 标记为已验证沙箱**；必须做运行时真实自检探测，若探测失败则诚实退化为 `writes: "rules"` / `network: "open"` 或由 OpenDots 托管隔离容器兜底（Linux `bwrap` 需在 Linux 宿主机单独实测）。 |

---

## 8. 实测后的能力矩阵对比〔测〕〔码〕

| 能力字段 | `rt:codex`（对照目标） | `rt:acp`（通用 ACP 基线） | `rt:antigravity`（`packages/adapter-antigravity` 专用方案） |
| --- | --- | --- | --- |
| 协议层 | Codex App Server | ACP v1（JSON-RPC stdio） | ACP v1（`agy acp --process-per-session --disable-telemetry`） |
| `dotToolCheck` (`K7`) | 支持 | 不支持（OpenDots 禁 ACP 当 Dot） | **技术可达**（`--agent opendots-dot` + `--include-default-customizations=false` 验证仅剩 MCP + `manage_task`），待产品决策是否对 Dot 开放 |
| 汇报机制 (`submit_report`) | 工具直连 | `mcpCapabilities.http` | 原生 `mcpCapabilities.http: true`，OpenDots 审批器对 `mcp_opendots_agent_submit_report` 自动放行 |
| `interruptStopsCommands` | `true` | 保守 `false` | **实测 `true`**（`session/cancel` 30 ms 中止且子进程被杀） |
| `steering` | `interrupt` / native | `none` | **`cancel_then_reprompt`**（ACP 并发 prompt 实测不打断，靠取消+追发或排队） |
| 会话级沙箱探测 | OS/Codex 自检 | 固定 `{ writes: "rules", network: "open", denyRead: "no" }` | 运行时实测自检（Linux `bwrap` 可测；Windows 11 Build 26200 实测 `0xC0000142`，自动降级并如实标红/转 OpenDots 审批） |
| `excludedPaths` (`denyRead`) | 平台强制 | `"no"` | 实测 `permissions.deny` 在 `proceed-in-sandbox` 下未阻断 `read_file`；仅 `"strict"` 下经 `session/request_permission` 拦截或需外置容器 |
| 凭据/配额归类 | 区分订阅与 API Key | 不区分 | 区分 OAuth keyring（`unmetered`，读 `_meta.antigravity.tier`）与 `GEMINI_API_KEY`/Vertex 按量，并解析 `⚠ agent executor error:` 错误分片 |
