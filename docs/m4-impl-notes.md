# 里程碑 4 实现笔记（草稿）

记录写代码时对 `m4-spec.md`（v0.2）的补充和细化：spec 没写到、写得和代码对不上、或者实现时必须定下来的细节。实现中定下的、改变了行为的选择另记为 `decisions.md` 的 D-276、D-277（D-256～D-275 是写 spec 时定的）。现在写到 main 的 `3aff915f0e63`：A–D 块、F 块（场景 90–107）、E1/E2（网页）、整体审查的修正都已合入。真实模型验收：DeepSeek Harness 通过，Claude 没有用真模型验收过（见"真实验收"）。

## 做了什么、代码在哪里

| 块 | 内容 | 位置 |
| --- | --- | --- |
| S（骨架） | 外部智能体条目、四档权限的类型，迁移 007，投影版本 7，三个新包的空架子，测试注入点 | `packages/contracts`，`server/src/db/migrations/007_agent_runtimes.sql` |
| A | 核心：条目的命令和事件（`runtime.*`）、四档权限和降级、派生审批规则、按条目的账号、能力快照和兜底、没有沙箱时的处理、工具集第 4 版、几个问题按 q0～q3 回答 | `packages/core/src/handlers/runtime.ts`、`runtime-records.ts`、`lifecycle.ts`、`request.ts`、`questions.ts` |
| B | 通用 ACP 适配器、内置 DeepSeek Harness（dsh）、注册表安装（npm、uvx、二进制包）、检测 | `packages/adapter-acp`（`driver.ts`、`session.ts`、`translate.ts`、`dsh.ts`、`probe.ts`）；`server/src/runtimes/acp-install.ts`、`acp-registry.ts` |
| C | Claude 适配器、独立进程 `claude-runner`（动态加载 SDK）、SDK 安装、假的 runner | `packages/adapter-claude`、`packages/claude-runner`；`server/src/runtimes/claude-install.ts`；`testkit/src/fake-claude-runner.ts` |
| D | 服务：模型接口代理、环境变量白名单、每个 Agent 的状态目录、条目的检测和安装、外部智能体的 HTTP 接口、`AgentSupervisor` | `packages/server/src/runtimes/`、`server/src/agents/`、`server/src/http/runtimes.ts`、`server/src/app.ts`、`server/src/effects/runtimes.ts` |
| 集成 A–D | 后台接上各适配器：开会话用核心算好的状态目录和会话编号、`GET /system` 的 `runtimes`、capabilities 里不可用的条目写原因 | `server/src/app.ts`、`server/src/runtimes/bindings.ts` |
| E1 | 设置页的"外部智能体"：条目卡片、检测和安装、Claude 认证、模型接口代理、从注册表添加、填本地命令、默认条目 | `packages/web/src/pages/settings/` |
| E2 | 派 Agent 的表单、派活批准和 Claude 审批卡片、多问题提问、Agent 详情、不跑检查直接合并、输入框 Enter 发送 | `packages/web/src/components/`（`AgentForm.tsx`、`RequestCard.tsx`、`Composer.tsx`） |
| F | 场景 90–107 | `packages/testkit/test/s90-*.test.ts`～`s107-*.test.ts`；假智能体 `testkit/src/fake-acp.ts`、`fake-claude-runner.ts` |

网页在 M4 开始前先换成了第二版界面（v2，已合入 main），E1、E2 照 v2 的样式写。

## 过程

按 handoff 5.1（D-255）的流程做：

1. **A–D 四块**并行，各在自己的 worktree 里，每块配 **1 个对抗审查**，修复交回原实现者。修了：A（批准时重新核对、交接说明用实际联网、老的完全访问 Agent 实际联网为 true、在用的档位不能去掉）、B（权限回复不丢、uvx 安装加锁、检测进程整组补杀、TMPDIR 只对 dsh 去掉）、C（检测结束整组补杀不留孤儿 claude；SDK 同一版本一次只装一份，先装进暂存目录再换上）、D（坏密钥不毒化令牌作废、工作目录不在不算没有 Codex、代理用量可读）。
2. **F 块**三组（acp、rules、claude）并行写场景 90–107。场景 94 找到一个缺陷（几个问题的提问没法分别回答），修在核心（`681ac3cd9283`），`it.fails` 改成 `it`。
3. **E 网页**：E1、E2 各做完后由独立的人按真实界面检查，发现的问题都改了（`12031b2a1502`、`307c1896637f`：停用的条目写已停用、抽屉浮在上面、卡片只留要你做的事、改动一律自己保存；合并记录不露内部分支名、权限不截断、概况两行、约束强度只说一次）。检查还报了两处后台缺口，补在 `85ab7e62f21c`（见下面"偏差和已知缺口"）。
4. **整体审查**：2 个审查（并发和重启；安全和花钱），共 **7 条**，全部修好。每条都有一个修之前失败的测试，修完转绿为准。

| # | 严重度 | 问题 | 修法 | 测试 |
| --- | --- | --- | --- | --- |
| 1 | 中 | 重新打开的 Claude Agent 开新会话失败后，下一条消息去恢复一个从没建成的会话编号，卡死 | `Agent.nativeThreadPending`：开成功前不算可恢复，失败后照"会话恢复不了"开新会话附接续说明 | `review-m4-claude-continuation-stuck.test.ts` |
| 2 | 中 | 命令输出超过 8 KB 要先落盘，后面的事件先入库，时间线顺序错 | `AgentSupervisor` 按 Agent + 代次把 `forward()` 串成 promise 链；`supervisor.idle()` 等链跑完 | `review-m4-acp-event-order.test.ts` |
| 3 | 中 | 平台崩溃后，检测进程树成孤儿（在进程管理器之外起的） | 检测经进程管理器起，登记成 `owner_kind=runtime`，重启时按记录结束整组；迁移 008 | `migration-008`、`probe-spawn`（单元测试） |
| 4 | 低 | `app.stop` 要等进行中的检测自己结束（最长 60/90 秒） | `runtime.probe` 把中止信号传进检测，中止时整组 SIGKILL，不再提交结果 | `review-m4-stop-waits-probe.test.ts` |
| 5 | 低 | Claude 收下但模型还没看到的插话，平台崩溃后悄悄丢了 | 记在 `AgentTurn.queuedSteers`，轮次结束时清空；崩溃、意外退出、停止时列为没送到 | `review-m4-claude-steer-lost-on-crash.test.ts` |
| 6 | 低 | 安装中途崩溃留下的暂存目录（几百 MB）永远不清 | 开装前在锁里清掉本版本的 `.staging-*`、`.old-*`；正式目录不在而旧目录完整时先挪回来 | `claude-install-crash.test.ts`、`acp-install-crash.test.ts` |
| 7 | 中 | 实时输出（SSE `output`）没脱敏，代理令牌和密钥库的值会原样到网页 | `RedactingOutputFeed`：推出去前过同一个 `redactText`，每个 (agent, item, stream) 留一小段尾巴，切在片段之间的值也认 | `review-m4-output-redact.test.ts` |

第 3 条审查时没单独写一个 `review-m4-*` 测试，修的时候配了 `migration-008`、`probe-spawn`、`probe-abort` 三个单元测试。第 6 条的测试在 `packages/server/src/runtimes/`。

**最后的检查**（2026-11-18，main `3aff915f0e63`）：

- testkit：125 个文件，453 条通过。
- 其他包：2888 条通过，23 条跳过。
- 网页：398 条通过。
- `pnpm lint`：0 个错误。

## 迁移 008

`processes.owner_kind` 的取值加了 `'runtime'`（`contracts` 的 `ProcessOwnerKind`；`server/src/db/migrations/008_process_owner_runtime.sql` 重建 `processes` 表放宽 CHECK）。

为什么要有：整体审查第 3 条。ACP 和 Claude 的检测进程原来在进程管理器之外起，平台崩溃后查不到、杀不掉。改成经进程管理器起，登记为属于条目（不属于任何 Agent）的进程，重启时按记录结束整组。老的 CHECK 只允许 agent、project 等取值，必须放宽。

测试：降级到 M3 的形状时 `processes` 表也要改回去，所以 s104、s61、s87 三个场景跟着改了（`1b379cd1eef5`）。

## 偏差和已知缺口

**和 m4-spec 不一致、或 spec 没写清：**

| 位置 | spec 怎么写 | 实际怎么做 |
| --- | --- | --- |
| 私有临时目录（第 9.3、4.2 节，D-275 最后一句，第 16 节第 19 题） | 第 9.3 节：TMPDIR 是私有临时目录，dsh 除外 | 按第 9.3 节：**只有 dsh 不设**，其他 ACP 条目、Codex、Claude 都有。D-275 最后一句写成"只对 Codex 和 Claude"，是错的，已记为 D-277 |
| 输入框发送（第 11.2 节没写） | 没写 | Enter 发送，Shift+Enter 换行（D-276，待你确认）。后来快捷键可以自定义了（D-278）：这只是默认值，要改去设置 → 快捷键，不用改代码 |
| HTTP 接口（第 11.1 节） | 没有 `GET /runtimes/:id/install` 和 `POST /merges/:id/skip-checks` | 都加了。前者给网页轮询安装结果；后者发命令 `branch.merge.skip_checks`（第 10 节说"要你点"，但没列路由，E2 才发现缺） |
| `request.respond`（第 5.7 节） | 提问回复只有一段文字 | 加了可选的 `answers`（q0～q3），按问题一组一组地发；`text` 同时写成"q0: …"一行一个 |
| `Scenario.settle` | 没写 | 现在先等 `supervisor.idle()`（整体审查第 2 条的修法） |

**已知缺口（都不影响主流程，下一次改时再看）：**

- **没有列出密钥名的接口。** 网页用现有的供应商和密钥页，条目只记密钥名。
- **服务端不给 Claude 订阅登录默认的 `configDir`。** 网页自己算 `<数据目录>/claude/<编号 sanitize 后>/config`，服务端没有对应的默认值。
- **安装结果只在内存里。** 网页轮询 `GET /runtimes/:id/install`；重启后丢，看到的是"没有最近一次安装"。
- **`/acp-registry` 运行时去拉真的 ACP 注册表**（预期如此，后台缓存 10 分钟）；`AcpRegistryEntry` 类型不在 contracts 里，只在 `server/src/runtimes/acp-registry.ts`。
- **条目没有"检测中"状态。** spec 和 E1 的卡片都提到，但 `AgentRuntime.status.state` 没有 probing 这一档；检测时卡片显示上一次的结果。
- **模型接口代理直连，不看 `HTTPS_PROXY`。** 这台机器能直连 DeepSeek；放在 HTTP 代理后面的机器要改。
- **`FakeClaudeRunner` 没有打断通知。** 场景里测不到"打断时 CLI 回的说明"。
- **旧样式已清。** `legacy.css` 已删，抽屉里重复的面板早先已合并（`ba46eda27bb2`），见 handoff。

## 真实验收

2026-11-18，你同意后跑的（D-272）。脚本是 `packages/testkit/e2e/real-m4-acceptance.ts`，流程在 `m4-acceptance/run.ts`。

### DeepSeek Harness：通过

- **结果：** 85 项检查全过，0 项没验证到。
- **用量：** 模型 DeepSeek-V4.1-Flash（dsh 的默认）；模型请求 11 次，估算 $0.0040；整个流程 73 秒。
- **环境：** 临时数据目录和临时 HOME，端口不是 7787，进程隔离用 systemd。
- **密钥：** 只读一次，加密存进密钥库。dsh 拿到的是代理令牌和本机代理地址。跑完删了主密钥，扫描环境变量、进程命令行、数据目录、日志、ACP 记录、报告，都没有密钥原文。

每一步：

1. **检测：** dsh 0.2.2-rc.1 检测到 ready，有模型列表和思考强度，汇报走 MCP。
   - 这次没经平台安装：npm 在这台机器上连 registry 超时（ETIMEDOUT，以前装 dsh 时也要试好几次）。改用已经装好的同一版本（`OPENDOTS_E2E_DSH_PREFIX=/tmp/opendots-acp-spike/dsh`），平台把启动命令换成它的入口。
   - 安装失败时，条目状态显示的是 npm 的报错，这一路是对的。
2. **汇报和权限请求：** 用户直接派 Agent（`POST /agents`），工作区可写一档。
   - 7 次工具调用：read、write、bash ×4、submit_report。
   - 每个调用都映射成了对的条目。
   - 两个越权命令各出了一个权限请求：批准的那条真的写出了工作区外的文件；拒绝的那条没有执行，工具调用以失败结束。
   - 汇报经 MCP 的 `submit_report` 交，状态 done。
3. **开发者指令：** 平台写的 `$DSH_HOME/AGENTS.md` 进了模型上下文（汇报里有标记指令要求的那行）。
   - dsh 进程的环境：`DSH_PERMISSION_MODE=workspace-write`、关了遥测、没有 `TMPDIR`（D-277）。
4. **中断：** 跑 `sleep` 时中断。平台发了 `session/cancel`，prompt 回 `cancelled`。
   - 620 ms 后这一轮以 interrupted 结束，674 ms 后 sleep 进程没了，没有残留。
   - dsh 进程还在，Agent 可以接着发消息。
5. **重启后恢复：** 关平台时 dsh 进程和容器一起结束。重启后用 `session/resume` 接上原会话，没有另开新会话。
   - 追问之前删掉了写出的文件；这一轮只调了 `submit_report`，却答对了文件名、那一行和第一轮读到的口令。答案只能来自会话历史。
6. **错误文本：** 另建一个用无效密钥的通用 ACP 条目。
   - prompt 回 JSON-RPC 错误 `-32603`，文字是 `Internal error: turn failed: Authentication Fails, Your api key: ****xxxx is invalid (request_id: …)`。
   - 这一轮以失败结束（kind 是 `other`）。
   - 代理记下上游 401，条目标成 needs_auth；内置 dsh 条目不受影响。
7. **代理用量：** `GET /agents/:id/model-usage` 有数。重启后代理从零记起，追问那一轮也记到了。上游拒绝的请求不算用量。

acp 验证第 8 节的问题，这次看到的：

| 题 | 结果 |
| --- | --- |
| 1 顺序 | 权限请求前，同编号的 `tool_call` 已经发出（间隔 0～1 ms），请求里只带 `toolCallId`。平台用 tool_call 补全标题和命令，对上了 |
| 2 消息 | 助手消息整段发，一条消息一个 chunk；推理也是整段 |
| 3 cancel | 正在跑的 bash 被杀（674 ms），工具结果是 `Error: tool call aborted`，prompt 回 `cancelled` |
| 4 字段名 | read：`file_path`；write：`file_path`、`content`；bash：`command`、`description`、`justification`、`sandbox_permissions`、`timeoutMs`。退出码不在字段里，只在失败命令的结果文本里有 `[exit code: N]`（命令条目的 exitCode 记 null） |
| 5 usage_update | 每次模型请求后一条；`size` 是 1048576，`used` 随对话涨（这次 6.7k→9.4k） |
| 6 submit_report | 模型照要求调了，参数合规（status、summary、changes、openIssues、decisionsNeeded） |
| 7 错误文本 | 无效密钥：`-32603`，`turn failed: Authentication Fails, Your api key: … is invalid`。额度用尽、上下文超限、限流这次没碰到，dsh 的这几条识别规则还没有真实样本 |
| 8 权限 | 选项是 `allow-once`、`reject-once`。批准后命令照常跑；拒绝后工具调用失败，模型接着做别的。只读档和 cancelled 这次没测 |
| 9 subagent | 没测 |
| 10 AGENTS.md | 进了上下文 |
| 11 代理 | 经本机代理转发的 Anthropic 兼容流式接口正常，dsh 自己报的模型列表够用 |
| 12 resume | 恢复后看得到之前的历史 |
| 13 延迟和花费 | 11 次请求 $0.0040；缓存命中高（输入 2872、缓存读 81920 token） |

没覆盖的：
- 平台的 npm 安装这次没在真实网络上成功（见上）；
- 只读档的越权；
- 权限请求被取消；
- subagent；
- dsh 自动压缩；
- 额度、上下文、限流的错误文本；
- image-offload 的 `/v1/files` 路径（m4-spec 9.2）。

验收脚本在真实跑的时候改了两处（`cf4bd964680e`、`a671ae8d7744`），都是脚本自己的问题，产品没有问题：
- 启用后要等检测到 ready。同一条目的检测按顺序排队，改配置之前就开始的那次，结果会晚一点回来，脚本先前把它当成了最终结果。
- dsh 的 write 参数叫 `file_path`，不叫 `path`。

前两次没有调用模型就停了，花费是 0。第三次跑到底，只有这一项检查不过，用了 11 次请求，约 $0.0073。

### Claude：没有用真模型验收过

**Claude 没有用真模型验收过**：没有 Anthropic API 密钥。

现在只有离线验证：
- 假的 runner；
- 设了 `OPENDOTS_CLAUDE_SDK_DIR` 时，用真的 runner 加 SDK 自带的 claude，对着假的 Messages API 跑。

有密钥以后，照 m4-spec 12.6 补验。
