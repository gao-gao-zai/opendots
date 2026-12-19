# OpenDots 接入 Google Antigravity 可行性与 Codex 级专用适配方案

日期：2026-12-06。工作区：`<workspace>-worktrees/research-antigravity`（分支 `research-antigravity`，基点 `main` `f2bae9a`）。

> **事实依据**：本文已结合本机 `agy.exe` `1.5.25`（SHA-256 `c6b97f2ed1745ebca73357ef7299e16f65f03dc36e60a7e1a6c26121e0d6e954`）在 Windows 10/11 Pro 25H2（Build `26200.9974`）上的离线、零真模型调用 Check 1–4 实测结果更新；原始测试数据与命令见 [docs/spikes/antigravity.md](../spikes/antigravity.md) 与 `spikes/antigravity/`。

---

## 1. 核心结论

1. **走专用 `packages/adapter-antigravity`（`RuntimeKind: "antigravity"` / `rt:antigravity`）是实现 Codex 级体验的必要路径，通用 `packages/adapter-acp` 不足以安全落地。**
   - 通用 ACP 适配器按 `{ writes: "rules", network: "open", denyRead: "no" }` 保守估值（`packages/contracts/src/levels.ts`），且非 `full_access` 每次写文件/跑命令都要审批；同时通用 ACP 缺少对以下 Antigravity 实测特性的处理：
     - **越界写/读防线落差**：实测在 `accept-edits` + `proceed-in-sandbox` 下，`allowNonWorkspaceAccess: false` **未阻断** `write_file` 写入工作区外目录（返回 `"Created file."` 且无审批弹窗）；`permissions.deny` 在全局和项目 `.gemini/settings.json` 下均**未阻止** `read_file` 读取工作区内/外/隔离 `USERPROFILE` 秘密文件（三次直接读出明文）。
     - **HTTP MCP 自动放行落差**：在 `request-review` 模式下，即使配了 `permissions.allow: ["mcp(opendots_agent/*)"]`，调用 `mcp_opendots_agent_submit_report` 仍弹窗拦截；仅 `toolPermission: "always-proceed"` 下才免批直通 `tools/call`。
     - **初始模式落差**：即使 `settings.json` 配了 `agentMode: "accept-edits"`，`session/new` 仍固定以 `currentModeId: "default"` 启动，需显式发 `session/set_mode`。
     - **认证/配额错误通道落差**：HTTP `401 UNAUTHENTICATED` 不抛 JSON-RPC 错误，而是以 `stopReason: "end_turn"` 结束并输出文本分片 `"\n⚠ agent executor error: ... Error 401, Message: API key not valid., Status: UNAUTHENTICATED..."`；`429 RESOURCE_EXHAUSTED` 触发内置重试退避。
     - **Windows `--sandbox`（AppContainer）现网异常**：在当前 Windows 11 Build `26200.9974` + 隔离 `USERPROFILE` 环境下，`agy acp --sandbox` 下无论在 `%LOCALAPPDATA%\Temp` 还是 `E:\...` 运行 `run_command`，均耗时 15–26s 后退出 `-1073741502`（`0xC0000142`, `STATUS_DLL_INIT_FAILURE`）；关闭沙箱对照组立即退出 `0`。
     - **Windows Keyring OAuth 穿透**：不设 `GEMINI_API_KEY` 时，即便替换了 `USERPROFILE`/`HOME`/`APPDATA`/`LOCALAPPDATA`，`agy acp` 仍从 Windows 凭据管理器读取登录态并暴露 `_meta.antigravity.tier`（例如 `g1-ultra-tier`）。

2. **好消息 — 实测已打通全部关键底层前提**：
   - **协议完备**：`agy acp` 暴露 ACP v1 完整能力：`protocolVersion: 1`、`loadSession: true`、`mcpCapabilities: { http: true }`、`sessionCapabilities: { resume, close, load, list, additionalDirectories, fork }`、以及 `_meta.antigravity: { tier: true, systemPrompt: { append: true }, autoReview: true }`。
   - **热恢复与 Token 轮换**：关闭会话并重启 `agy acp` 后，`session/resume` 与 `session/load` 均能恢复会话并按最新 `Authorization: Bearer ...` 重连 HTTP MCP。
   - **精确取消**：`session/cancel` 实测在 **30 ms** 内返回 `{ stopReason: "cancelled" }` 且立即杀死 `run_command` 子进程（`interruptStopsCommands: true`）。
   - **Dot 只读裁剪 (`dotToolCheck` / `K7`)**：配合 `.agents/agents/opendots-dot.md`（`tools: [], commandExecutionPolicy: off`）+ `--agent opendots-dot --include-default-customizations=false`，模型侧工具面从 18 个缩减为 **4 个**（`mcp_opendots_agent_submit_report`、`list_resources`、`read_resource`、`manage_task`），**零文件/Shell/Web/子代理工具**。
   - **条款与许可证合规**：Google Antigravity Additional Terms Section 6 允许以独立未修改子进程运行 `agy acp`；OpenDots 不分发闭源二进制，符合 `GPL-3.0-or-later`。

---

## 2. Codex 对标专用架构：`packages/adapter-antigravity`（`rt:antigravity`）

复用 `@opendots/adapter-acp` 的 JSON-RPC/stdio 传输、事件串行队列与基础协议编解码，新增独立包 `packages/adapter-antigravity`（并在 `packages/contracts` 注册 `RuntimeKind: "antigravity"`），模块划分对标 `packages/adapter-codex`：

### 2.1 启动与多代理目录隔离（`launch.ts` / `settings.ts`）

- **单会话不混用宿主 `~/.gemini`**：每个 Agent 实例在 OpenDots `agentStateRoot` 下构造独立 `USERPROFILE`/`HOME`/`APPDATA`/`LOCALAPPDATA`/`XDG_*` 目录，或传入 `--gemini-dir` + `--app-data-dir`。
- **固定启动参数**：`agy acp --process-per-session --disable-telemetry --log-file <agentLog>`（不使用顶层 CLI 的 `--settings`，因实测 `agy acp` 不识别 `--settings`）。
- **工作区外临时可写根**：仅对可信受控额外目录使用 `--add-dir <privateTmp>`（同时避免写入宿主真实 `%USERPROFILE%\.gemini\antigravity-cli`）。
- **生命周期托管**：沿用 OpenDots `ProcessManager`（Windows `odjob.exe` Job Object / Linux `cgroup`+`pgroup`）确保退出和异常崩溃时连带清理 `agy` 启动的 Worker / Language Server 子进程。

### 2.2 确定性权限与安全拦截层（`policy.ts` — 解决实测越界漏洞的核心设计）

针对 Check 4 暴露的“`accept-edits` 允许工作区外 `write_file`”、“`proceed-in-sandbox` 下 `permissions.deny` 无法阻断 `read_file`”、“`request-review` 下 `mcp(...)` 仍弹窗”三个关键事实，**不能把 `allowNonWorkspaceAccess` 或 `settings.json permissions.deny` 当安全边界**。

推荐采用 **`toolPermission: "strict"` + `agentMode: "default"` 作为统一入口，在 OpenDots 侧的 `session/request_permission` 拦截器中做 Codex 级强制仲裁**：

1. **`agy acp` 侧固定启动配置**：隔离 `settings.json` 固定写入 `"toolPermission": "strict"`，启动后立即发 `session/set_mode({ modeId: "default" })`。此时实测连 `read_file` 都会触发 `session/request_permission`。
2. **OpenDots `policy.ts` 在客户端实时仲裁每一笔 `session/request_permission`**：
   - **汇报工具无感放行**：若 `toolCall.name === "mcp_opendots_agent_submit_report"`（及只读 `list_resources` / `read_resource`），在所有权限档位下由适配器直接返回 `allow_once`，无需弹窗。
   - **只读与 `denyRead` / `excludedPaths`（K2）**：当 `toolCall.kind === "read"` 或 `search` 时，先对目标路径执行 `realpath`/符号链接解析与大小写规范化；命中 `excludedPaths`（OpenDots 数据目录、主密钥、其他工作区/凭据目录等）立即返回 `reject_once`；否则按 `strict` 策略无感放行工作区内安全读取或按档位转审。
   - **写入与 `.git` 排除（K2）**：当 `toolCall.kind === "edit"` / `"delete"` / `"move"`（`write_file`、`edit_file`）时，用 `realpath` 校对是否在 `writableRoots` 内且**绝不在任何 `.git` 目录内**；越界或命中 `.git` 时无条件拒绝（或在明确授权规则外不放行），从而彻底封堵 `write_file` 写入工作区外的问题。
   - **终端命令（`run_command`）与网络（`search_web`）**：结合 `probe.ts` 的实时沙箱探测结论：
     - 若平台沙箱通过自检（如 Linux `bwrap` 验证写隔离+断网生效），可对只读/工作区命令按 OpenDots 档位策略自动批准或放行；
     - 若平台沙箱自检失败（例如当前 Windows 11 Build `26200` 上的 `0xC0000142`），禁用 `--sandbox`，并按 `D-147` 如实降级能力评估，非 `full_access` 下 `run_command` 统一转用户一次性批准或只放行安全白名单命令。

### 2.3 启动沙箱自检探测（`probe.ts`）

- `agy --version`（确认二进制存在与版本，记录 SHA-256）、跨平台探测：
  - Linux：检查 `bwrap` 可用性并在临时隔离目录探测 `--sandbox` 下 `run_command` 能否成功执行且外部写/联网被阻断。
  - Windows：先检查 OS 版本（Build >= 26100 / 24H2+ 才具备 AppContainer 能力条件），再实际试跑最小受限 `--sandbox` 探针命令；**实测若出现 `-1073741502`（`0xC0000142`），探针返回 `{ sandboxAvailable: false, reason: "windows_appcontainer_dll_init_failure" }`**，适配器随后去掉 `--sandbox` 并在 CapabilityMatrix 中诚实上报，避免每次命令白等 15–26 秒必败。

### 2.4 会话、取消、插话与用量/错误翻译（`session.ts` / `auth.ts` / `errors.ts`）

- **会话与恢复**：完整映射 `session/new`、`session/resume`、`session/load`（忽略历史回放重放）、`session/fork`、`session/close`；通过 `additionalDirectories` 与 `--add-dir` 对齐多目录读写。
- **取消与插话**：`interruptStopsCommands: true`（30 ms 实测停进程）；因 ACP 下并发 `session/prompt` 不会主动打断旧轮次，适配器对外暴露 `steering: "cancel_then_reprompt"`（先发 `session/cancel` 等待 `cancelled`，再发新 `session/prompt`）或按队列处理。
- **认证与配额状态机**：
  - 区分 **Consumer OAuth keyring**（`unmetered`，从 `session/new._meta.antigravity.tier` 读取订阅档位并标明本地单用户直连、禁止走模型代理）与 **`GEMINI_API_KEY` / Vertex**（`modelProvider: "gemini"`，按量计费）。
  - 在 `session/update` 文本流处理器中拦截 `^\s*⚠ agent executor error:` 分片，匹配 `401`/`UNAUTHENTICATED`（切换 `auth_invalid`）与 `429`/`RESOURCE_EXHAUSTED`（触发 `quota_exceeded` 与指数退避/提示），防止因 `stopReason: "end_turn"` 误标成功。
  - 消费 `usage_update`（`used` / `size`）和 `PromptResponse.usage`（含 `thoughtTokens`、`cachedReadTokens`）。

### 2.5 Dot 大脑可选支持（`dotToolCheck` / `K7`）

- `Check 3 Scenario A2` 已证实：由 OpenDots 在隔离目录或工作区配置写入只读 agent 定义（`tools: []`, `commandExecutionPolicy: off`）并传 `--agent opendots-dot --include-default-customizations=false`，模型侧仅余 `mcp_opendots_agent_submit_report`、`list_resources`、`read_resource`、`manage_task`（配合 `"strict"` 拦截器还能拒绝多余工具调用），技术上可满足 `dotToolCheck`（K7）。是否开放给 Dot 大脑由后续决策定夺。

---

## 3. 待确认设计决策清单（`/grill-me` 拍板项）

实现前建议逐项确认以下 6 个架构与安全决策：

1. **运行时定位（独立一等适配器 vs ACP 预设）**
   - **建议方案**：新建独立包 `packages/adapter-antigravity`（`RuntimeKind: "antigravity"`，`rt:antigravity`），内部复用 `@opendots/adapter-acp` 的 JSON-RPC 传输层。理由：`policy.ts` 的 `strict` 模式客户端强拦截、`probe.ts` 的 Windows `0xC0000142` 探针、`⚠ agent executor error:` 解析、以及 `OAuth keyring unmetered` 归类都超出了通用 ACP 配置表能力范围。
2. **`denyRead` / 工作区外写入的强保障方案（`strict` 拦截器 vs 仅靠 Antigravity `settings.json`）**
   - **建议方案**：采用 **`toolPermission: "strict"` + `mode: "default"` 由 `adapter-antigravity` 在 `session/request_permission` 统一拦截**（配合 `.git` 硬拒与 `excludedPaths` `realpath` 检查）。理由：Check 4 已实测证明 `accept-edits`/`proceed-in-sandbox` 下 `allowNonWorkspaceAccess: false` 与 `permissions.deny` 均不足以阻断 `write_file`/`read_file`。
3. **Windows 终端沙箱失败（`-1073741502` / `0xC0000142`）处理策略**
   - **建议方案**：启动时运行 `probe.ts` 探测 `--sandbox`；Windows 上若探针返回 `0xC0000142`，自动关闭 `--sandbox`、将 `rt:antigravity` 在该宿主的 shell 沙箱状态诚实标注为 `unverified`，并对非 `full_access` 工作单强制要求用户审批终端命令（后续再单独排查是否因隔离 `TEMP`/`USERPROFILE` 缺少 `ALL APPLICATION PACKAGES` `S-1-15-2-1` ACL 导致）。
4. **Windows Credential Manager OAuth 穿透的隔离边界**
   - **建议方案**：在“运行时列表”里将使用系统 Keyring 登录的条目显式标为“共享本机 Google 账号 OAuth 凭据（`unmetered`）”；若用户配置了独立 `GEMINI_API_KEY`（`modelProvider: "gemini"`），可实现真正的 per-runtime 凭据隔离；同时把宿主 `~/.gemini/antigravity*` 目录加入 Codex/Builtin 等其他智能体的 `denyRead` 清单。
5. **首版是否开放 `rt:antigravity` 作为 Dot 大脑（K7）**
   - **建议方案**：**首版仅作为执行者（Agent）上线**，保留 `--agent opendots-dot` 实验能力开关给二期开放。理由：Dot 还需要验证长会话记忆、规划质量与并发调度稳定性，先跑稳 Agent 主链路风险更低。
6. **二进制安装与发现体验（自检路径 vs 一键引导安装）**
   - **建议方案**：优先自动发现 `%LOCALAPPDATA%\agy\bin\agy.exe` 与 `PATH` 中的 `agy`，未安装时在 UI 展示官方 `install.ps1` / `install.sh` 引导与版本/SHA-256 校验，暂不内置自动下载官方 ACP Registry 闭源 zip/par（因为用户已安装的 `agy` 本体覆盖全量功能且协议兼容）。
