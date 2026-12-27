# 第十四阶段条件跳过与未采集清单（1d2bf50e）

本轮使用内部开发提交 `1d2bf50e1f6a45e790f6b7870957158da52d9d52`。依照 `04-acceptance.md` 第 4 节，逐条列出条件跳过、整组未跑和受影响的能力。统计来自同一提交的 `regression.json`，条件与影响由测试源码静态核对。

- 本轮登记为 skipped 的有 **163 条**，涉及 **31 个文件**。
- 其中 **16 个文件**的全部已登记用例均跳过，已在下表单列。
- 整文件未采集的有 **1 个**，独立计数，不把未知执行状态算成通过、失败或 skipped。
- CI 与其他套件可能重叠，不把 CI 的 skipped 数与这里相加。

| 证据执行组 | skipped 条数 |
| --- | ---: |
| `claude` | 13 |
| `codex` | 23 |
| `isolated` | 19 |
| `server` | 39 |
| `unit` | 69 |

## 整组跳过

以下“整文件”仅指本证据已登记的全部用例均跳过。混合文件中整组跳过的 describe 也在后续逐文件条目明确标注。缺少运行时原因的条目仅列源码的可能触发条件，不臆测执行环境。

| 整文件全跳过 | 条数 |
| --- | ---: |
| `packages/adapter-claude/test/probe-orphan.test.ts` | 1 |
| `packages/builtin-toolhost/test/commands-windows-cleanup.test.ts` | 5 |
| `packages/builtin-toolhost/test/commands-windows.test.ts` | 5 |
| `packages/claude-runner/test/real-sdk-auto-inner.test.ts` | 16 |
| `packages/claude-runner/test/real-sdk-misc.test.ts` | 2 |
| `packages/claude-runner/test/real-sdk-tilde.test.ts` | 1 |
| `packages/claude-runner/test/real-sdk.test.ts` | 11 |
| `packages/server/src/builtin/windows-native.test.ts` | 13 |
| `packages/server/src/mcp/codex.e2e.test.ts` | 1 |
| `packages/server/src/process/windows-native-helper.test.ts` | 3 |
| `packages/testkit/e2e/m5-checks/claude/claude.offline.test.ts` | 12 |
| `packages/testkit/e2e/m5-checks/claude/dsh-v33.offline.test.ts` | 1 |
| `packages/testkit/e2e/m5-checks/codex/codex-checks.offline.test.ts` | 23 |
| `packages/testkit/test/real-sdk-auto.test.ts` | 1 |
| `packages/testkit/test/real-sdk-process-tree.test.ts` | 2 |
| `packages/testkit/test/scenario-processes-windows.test.ts` | 3 |

## 条件、影响与逐项标题

### `packages/adapter-claude/test/probe-orphan.test.ts`

证据执行组　`unit`。跳过 **1/1** 条。源码条件位置　`packages/adapter-claude/test/probe-orphan.test.ts:26`。

**跳过条件　**realSdkEntry() 仅在显式设置 OPENDOTS_CLAUDE_SDK_DIR，且找到 SDK 的 sdk.mjs 时返回入口。未设置或入口不存在则跳过。

**影响　**真实 Claude SDK 探测超时返回后的孤儿进程清理未验证。

**整组状态　**本证据中 `probe timeout cleanup` 对应下列用例全部跳过。

1. probe timeout cleanup no process of the probe survives after probeClaudeRuntime returns

### `packages/adapter-codex/src/replay/replay.test.ts`

证据执行组　`unit`。跳过 **1/37** 条。源码条件位置　`packages/adapter-codex/src/replay/replay.test.ts:168`。

**跳过条件　**用于生成 fixture 的 spike steer 日志不存在时跳过此条。不跳过已有转录回放。

**影响　**现有 fixture 与生成器重新生成结果的一致性未核对。不能因此否定其他转录回放已通过的结果。

1. 回放转录 和 build.ts 生成的一致（改了生成器要重新生成）

### `packages/builtin-toolhost/test/cli.test.ts`

证据执行组　`unit`。跳过 **1/5** 条。源码条件位置　`packages/builtin-toolhost/test/cli.test.ts:146`。

**跳过条件　**仅 Linux 执行。运行时还会因系统 bwrap 不存在，或 probeSandboxLaunch 的 proof.ok 为 false 而 context.skip()。本条证据未记录具体触发分支。

**影响　**真实 bwrap 中独立工具宿主的命令写范围与秘密遮盖隔离效果未验证。

1. 工具宿主单文件进程 实际 bwrap 中运行独立宿主，命令写范围与秘密遮盖生效

### `packages/builtin-toolhost/test/commands-windows-cleanup.test.ts`

证据执行组　`unit`。跳过 **5/5** 条。源码条件位置　`packages/builtin-toolhost/test/commands-windows-cleanup.test.ts:35`。

**跳过条件　**仅在 Windows 执行。源码在 process.platform 不是 win32 时跳过。

**影响　**Windows 命令后端的启动、就绪、取消与收尾失败保持致命状态等回归未执行。

**整组状态　**本证据中 `Windows command backend cleanup failures` 对应下列用例全部跳过。

1. Windows command backend cleanup failures preserves a cleanup_failed thrown directly by launch and keeps the runner fatal
2. Windows command backend cleanup failures preserves a cleanup_failed readiness rejection even after the broker has exited
3. Windows command backend cleanup failures does not let cancellation hide a later cleanup_failed readiness rejection
4. Windows command backend cleanup failures preserves a post-handshake ensureGone failure and does not release the runner
5. Windows command backend cleanup failures keeps an ordinary launch rejection recoverable

### `packages/builtin-toolhost/test/commands-windows.test.ts`

证据执行组　`unit`。跳过 **5/5** 条。源码条件位置　`packages/builtin-toolhost/test/commands-windows.test.ts:13`。

**跳过条件　**仅在 Windows 执行。源码在 process.platform 不是 win32 时跳过。

**影响　**真实 odjob 的 PowerShell 输出、退出码、超时、取消、正常退出和关闭后的后代清理未验证。

**整组状态　**本证据中 `Windows command runner with real odjob` 对应下列用例全部跳过。

1. Windows command runner with real odjob captures PowerShell output and preserves its exit code
2. Windows command runner with real odjob kills the command and its detached descendant on timeout
3. Windows command runner with real odjob waits for detached descendants to end before cancellation resolves
4. Windows command runner with real odjob cleans background descendants after the root exits normally
5. Windows command runner with real odjob close cancels active work and leaves no detached child

### `packages/builtin-toolhost/test/patch-upgrade.test.ts`

证据执行组　`unit`。跳过 **2/25** 条。源码条件位置　`packages/builtin-toolhost/test/patch-upgrade.test.ts:158`。

**跳过条件　**仅在 Windows 执行。源码在 process.platform 不是 win32 时跳过。

**影响　**仅这两条 Windows 私有模式的 Delete/Move 前置拒绝及工作区内 junction 拒绝未验证。其他补丁用例状态见主证据。

1. multi-file patch file-tool integration private Windows mode denies Delete/Move before even a preceding Add
2. multi-file patch file-tool integration private Windows mode rejects even an in-workspace junction

### `packages/builtin-toolhost/test/private-windows-paths.test.ts`

证据执行组　`unit`。跳过 **8/9** 条。源码条件位置　`packages/builtin-toolhost/test/private-windows-paths.test.ts:29`。

**跳过条件　**仅在 Windows 执行。源码在 process.platform 不是 win32 时跳过。

**影响　**Windows 私有锚点解析、文件操作、链接与身份替换拒绝、只读约束未验证。文件内其他通过项不能替代此组。

**整组状态　**本证据中 `Windows sandbox broker-bound private directory resolution` 对应下列用例全部跳过。

1. Windows sandbox broker-bound private directory resolution initializes output paths and resolves nearest parents without realpath or ancestor inspection
2. Windows sandbox broker-bound private directory resolution refuses outside/control paths lexically before any filesystem lookup
3. Windows sandbox broker-bound private directory resolution rejects ambiguous raw command cwd before normalization or process creation
4. Windows sandbox broker-bound private directory resolution reads, writes, edits, lists and searches under private anchors without realpath
5. Windows sandbox broker-bound private directory resolution rejects junctions, dangling links and hardlinked files below the anchor
6. Windows sandbox broker-bound private directory resolution rejects replaced directory anchors and non-directory parents
7. Windows sandbox broker-bound private directory resolution gates private resolution to offline sandbox configurations and preserves read-only protection
8. Windows sandbox broker-bound private directory resolution keeps the ordinary resolver and omits the field when the private flag is false

### `packages/claude-runner/test/local-search-posix.test.ts`

证据执行组　`unit`。跳过 **1/20** 条。源码条件位置　`packages/claude-runner/test/local-search-posix.test.ts:240`。

**跳过条件　**这条是非 Linux 后端不可用的拒绝用例，在 Linux 时主动跳过。不是 Linux 搜索主组被跳过。

**影响　**未验证非 Linux 平台调用 Linux 描述符后端时的明确拒绝。Linux 主组状态另计。

1. fails clearly on platforms without the Linux descriptor backend

### `packages/claude-runner/test/local-search-windows.test.ts`

证据执行组　`unit`。跳过 **6/9** 条。源码条件位置　`packages/claude-runner/test/local-search-windows.test.ts:105`。

**跳过条件　**仅在 Windows 执行。源码在 process.platform 不是 win32 时跳过。

**影响　**Windows 真实受控搜索的链接、ACL、拒读子树、深度、预算和取消边界未验证。同文件的模拟项另计。

**整组状态　**本证据中 `Windows 受控搜索快照（不调用 CLI 或模型）` 对应下列用例全部跳过。

1. Windows 受控搜索快照（不调用 CLI 或模型） 读普通文件并跳过 junction、硬链接及拒读子树
2. Windows 受控搜索快照（不调用 CLI 或模型） 深度 1 只枚举直接子项，文件根返回单个文本快照
3. Windows 受控搜索快照（不调用 CLI 或模型） own 只绕过祖先 deny，内部 deny 子树仍然跳过
4. Windows 受控搜索快照（不调用 CLI 或模型） 活跃写句柄的拒读数据库仅核对名称，不阻断正常搜索
5. Windows 受控搜索快照（不调用 CLI 或模型） 拒读文件只允许属性查询时，仍可搜索公开文件且不泄漏禁读数据
6. Windows 受控搜索快照（不调用 CLI 或模型） 按项数和文本字节预算停止，取消后不启动后端

### `packages/claude-runner/test/real-sdk-auto-inner.test.ts`

证据执行组　`unit`。跳过 **16/16** 条。源码条件位置　`packages/claude-runner/test/real-sdk-auto-inner.test.ts:148`。

**跳过条件　**realSdkEntry() 仅在显式设置 OPENDOTS_CLAUDE_SDK_DIR，且找到 SDK 的 sdk.mjs 时返回入口。未设置或入口不存在则跳过。另须 OPENDOTS_CLAUDE_AUTO_ISOLATED=1。缺入口或不在隔离子宿主时整个内层组跳过。

**影响　**真实 SDK 原生 auto、hook/MCP 就绪拒绝、搜索别名 permit、越界拒绝与中断取消兼容性未验证。不包含真实模型或服务端分类器决定。

**整组状态　**本证据中 `真 SDK 原生 auto 到本地 MCP（无真实模型）` 对应下列用例全部跳过。

1. 真 SDK 原生 auto 到本地 MCP（无真实模型） 真实 SDK 握手后 hooks_applied=false 时拒绝启动，不发业务请求
2. 真 SDK 原生 auto 到本地 MCP（无真实模型） 真实 SDK 握手后 hooks_applied=undefined 时拒绝启动，不发业务请求
3. 真 SDK 原生 auto 到本地 MCP（无真实模型） 真实 SDK 握手后 hook_on_failure_supported=false 时拒绝启动，不发业务请求
4. 真 SDK 原生 auto 到本地 MCP（无真实模型） 真实 SDK 握手后 hook_on_failure_supported=undefined 时拒绝启动，不发业务请求
5. 真 SDK 原生 auto 到本地 MCP（无真实模型） 真实 SDK 握手后 mcp_servers_applied=false 时拒绝启动，不发业务请求
6. 真 SDK 原生 auto 到本地 MCP（无真实模型） 真实 SDK 握手后 mcp_servers_applied=undefined 时拒绝启动，不发业务请求
7. 真 SDK 原生 auto 到本地 MCP（无真实模型） 外部 HTTP MCP 提供真实应用回执，且可与进程内搜索共同完成零模型核对
8. 真 SDK 原生 auto 到本地 MCP（无真实模型） Grep 原生别名在 auto 下经 PreToolUse 把一次性 permit 传至真实 SDK MCP
9. 真 SDK 原生 auto 到本地 MCP（无真实模型） Glob 原生别名在 auto 下经 PreToolUse 把一次性 permit 传至真实 SDK MCP
10. 真 SDK 原生 auto 到本地 MCP（无真实模型） LS 原生别名在 auto 下经 PreToolUse 把一次性 permit 传至真实 SDK MCP
11. 真 SDK 原生 auto 到本地 MCP（无真实模型） 权限 hook throw 时原生许可也不能继续进入 MCP
12. 真 SDK 原生 auto 到本地 MCP（无真实模型） 权限 hook invalid 时原生许可也不能继续进入 MCP
13. 真 SDK 原生 auto 到本地 MCP（无真实模型） 平台越界根的 PreToolUse 拒绝带理由，不进入 MCP
14. 真 SDK 原生 auto 到本地 MCP（无真实模型） 平台允许的工作区外 Write 仍由原生 auto 拒绝并保留分类器不可用的理由
15. 真 SDK 原生 auto 到本地 MCP（无真实模型） CLI 已传入 MCP 但尚未执行时中断，permit 失效且不读取快照
16. 真 SDK 原生 auto 到本地 MCP（无真实模型） MCP 执行中的中断取消真实调用，不返回扫描内容

### `packages/claude-runner/test/real-sdk-misc.test.ts`

证据执行组　`unit`。跳过 **2/2** 条。源码条件位置　`packages/claude-runner/test/real-sdk-misc.test.ts:74`。

**跳过条件　**realSdkEntry() 仅在显式设置 OPENDOTS_CLAUDE_SDK_DIR，且找到 SDK 的 sdk.mjs 时返回入口。未设置或入口不存在则跳过。

**影响　**真实 SDK 的待处理插话中断和 deny_stop 结束语义未验证。

**整组状态　**本证据中 `review misc` 对应下列用例全部跳过。

1. review misc interrupt with a steer still queued: turn interrupted once, steer either processed or listed in a notice
2. review misc deny_stop ('拒绝并停止') ends the turn as interrupted, not failed

### `packages/claude-runner/test/real-sdk-tilde.test.ts`

证据执行组　`unit`。跳过 **1/1** 条。源码条件位置　`packages/claude-runner/test/real-sdk-tilde.test.ts:19`。

**跳过条件　**realSdkEntry() 仅在显式设置 OPENDOTS_CLAUDE_SDK_DIR，且找到 SDK 的 sdk.mjs 时返回入口。未设置或入口不存在则跳过。

**影响　**真实 SDK 对 HOME 缩写路径的 deny-read 拒绝未验证。

**整组状态　**本证据中 `deny-read with ~` 对应下列用例全部跳过。

1. deny-read with ~ Read of a file under <HOME>/.ssh must be denied when <HOME>/.ssh is on the deny-read list

### `packages/claude-runner/test/real-sdk.test.ts`

证据执行组　`unit`。跳过 **11/11** 条。源码条件位置　`packages/claude-runner/test/real-sdk.test.ts:47`。

**跳过条件　**分两组　外层命名空间用例在 NETNS 不可用时跳过。NETNS 要求有 SDK 入口、尚未置 OPENDOTS_CLAUDE_SDK_NETNS=1、Linux 且 unshare -rn 或 -n 能建立回环命名空间。业务组在 SDK 入口缺失或外层 NETNS 已可用时跳过，后一种由外层子进程代跑。realSdkEntry() 仅在显式设置 OPENDOTS_CLAUDE_SDK_DIR，且找到 SDK 的 sdk.mjs 时返回入口。未设置或入口不存在则跳过。

**影响　**下列跳过项没有提供真实 SDK 的相应兼容证据。覆盖初始化、配置隔离、审批、问答、汇报、插话、中断、压缩、恢复与错误处理。外层转交子进程时须另查其成功结果。两组都跳过时不能宣称这些已验证，也不能仅凭 skip 推断唯一缺失前置。

**整组状态　**本证据中 `真 SDK　放进网络命名空间。真 SDK` 对应下列用例全部跳过。

1. 真 SDK　放进网络命名空间 在只有回环网卡的网络命名空间里跑这个文件
2. 真 SDK initialize 读到 SDK 和 claude 的版本。probe 不发模型请求，做完 runner 退出 0
3. 真 SDK 一轮　工作区的 .claude/settings.json 和 .mcp.json 都不起作用。请求带代理令牌、开发者指令、汇报工具
4. 真 SDK ask　Bash 要审批（settings.json 的放行规则没用）。拒绝就不执行，允许才执行
5. 真 SDK AskUserQuestion → agent_question。选的答案回到工具结果里
6. 真 SDK 汇报走 MCP　submit_report 不用审批，带 Bearer 令牌
7. 真 SDK 插话　进行中的一轮回 steered，插的话进了之后的模型请求。整轮只结束一次
8. 真 SDK 中断　模型还在回的时候中断，轮次以 interrupted 结束
9. 真 SDK 压缩　compaction 条目完成，指令带进了压缩请求
10. 真 SDK 恢复　新 runner 用 resume 接着原会话（压缩后的历史还在）。read_only 下 Bash 不问直接拒绝
11. 真 SDK 接口出错　轮次以 failed 结束，带原因

### `packages/remote-helper/test/proc-service.test.ts`

证据执行组　`unit`。跳过 **1/12** 条。源码条件位置　`packages/remote-helper/test/proc-service.test.ts:350`。

**跳过条件　**仅同时满足 Linux、系统 systemd 运行标记存在、systemd-run 存在且当前 UID 为 0 时运行。任一不满足整组跳过。

**影响　**系统级 systemd scope 对逃出进程组后代的统一清理未验证。进程组测试不覆盖此能力。

**整组状态　**本证据中 `root　系统 systemd 的 scope` 对应下列用例全部跳过。

1. root　系统 systemd 的 scope（4.1 最后一行） 进程在本实例的 scope 里。逃出进程组的也一起杀掉

### `packages/server/src/builtin/windows-native.test.ts`

证据执行组　`server`。跳过 **13/13** 条。源码条件位置　`packages/server/src/builtin/windows-native.test.ts:12`。

**跳过条件　**仅在 Windows 执行。源码在 process.platform 不是 win32 时跳过。

**影响　**真实 Windows Job 资源限制、身份与完整性、KillOnClose、SDK 闭包锁定，以及 MXC 系统能力与 fail-closed 探测未验证。

**整组状态　**本证据中 `Windows builtin resource Job。Windows MXC 实际系统能力` 对应下列用例全部跳过。

1. Windows builtin resource Job（实际进程，无模型） 显式版本区别于旧 LPAC helper
2. Windows builtin resource Job（实际进程，无模型） 不存在的保护路径扩大到最近真实父目录，未来新建文件仍在拒绝边界内
3. Windows builtin resource Job（实际进程，无模型） 正常退出也先结束 detached 后代，再报告 cleaned
4. Windows builtin resource Job（实际进程，无模型） 资源存活时限结束后清空整棵 Job
5. Windows builtin resource Job（实际进程，无模型） 原生 active-process 上限拒绝多余子进程
6. Windows builtin resource Job（实际进程，无模型） 原生内存上限阻止超限提交
7. Windows builtin resource Job（实际进程，无模型） 强杀 resource helper 时 KillOnClose 生效，恢复检查不会误报 live Job 已结束
8. Windows builtin resource Job（实际进程，无模型） 运行期间锁住整个 SDK 闭包，包括同文件的硬链接别名
9. Windows builtin resource Job（实际进程，无模型） 重复启动同一策略只拒绝竞争者，不结束已有资源 Job
10. Windows builtin resource Job（实际进程，无模型） runtime 内容篡改在执行受信 broker 前拒绝
11. Windows builtin resource Job（实际进程，无模型） broker 内容篡改在执行受信 broker 前拒绝
12. Windows builtin resource Job（实际进程，无模型） sdk 内容篡改在执行受信 broker 前拒绝
13. Windows MXC 实际系统能力（无模型） 不支持的系统明确 failclosed，支持的系统必须通过完整隔离与工具链探测

### `packages/server/src/builtin/windows-workspace.test.ts`

证据执行组　`server`。跳过 **19/21** 条。源码条件位置　`packages/server/src/builtin/windows-workspace.test.ts:24`。

**跳过条件　**仅在 Windows 执行。源码在 process.platform 不是 win32 时跳过。

**影响　**Windows 私有工作区真实句柄 I/O 的复制、发布、身份绑定、冲突、拒读、链接、预算和恢复日志边界未验证。

**整组状态　**本证据中 `Windows private workspace real handle I/O` 对应下列用例全部跳过。

1. Windows private workspace real handle I/O publishes non-Git work and output together but never stages or publishes tmp or the owner marker
2. Windows private workspace real handle I/O leaves both managed destinations intact on output conflict or missing command result
3. Windows private workspace real handle I/O rejects swapped private output anchors and changed host ownership
4. Windows private workspace real handle I/O creates a short private base without changing the shared temporary parent ACL
5. Windows private workspace real handle I/O binds short-base preparation and empty cleanup to the recorded identity
6. Windows private workspace real handle I/O cleans an empty temporary base after preparation failure
7. Windows private workspace real handle I/O refuses replacement bases during workspace and empty-base cleanup
8. Windows private workspace real handle I/O secures only current-agent temporary paths and refuses junction aliases
9. Windows private workspace real handle I/O copies ordinary binary/text files without original git/config or credentials
10. Windows private workspace real handle I/O initializes isolated Git metadata without reading source Git configuration
11. Windows private workspace real handle I/O writes through pinned source handles, supports new subdirectories and advances baseline
12. Windows private workspace real handle I/O detects concurrent source edits before any changed file is written
13. Windows private workspace real handle I/O exports empty directories and rejects concurrently created directory targets
14. Windows private workspace real handle I/O refuses deletion, protected writes and read-only mutations without changing the original
15. Windows private workspace real handle I/O excludes deny-read subtrees and rejects creating a protected target
16. Windows private workspace real handle I/O rejects source junctions and hard-linked files instead of following them
17. Windows private workspace real handle I/O rejects malicious staged hard links and changed source directory identities
18. Windows private workspace real handle I/O enforces budgets, pre-aborted cancellation and identity-bound cleanup
19. Windows private workspace real handle I/O bounds cumulative durable recovery journals before additional source writes

### `packages/server/src/mcp/codex.e2e.test.ts`

证据执行组　`server`。跳过 **1/1** 条。源码条件位置　`packages/server/src/mcp/codex.e2e.test.ts:64`。

**跳过条件　**仅 OPENDOTS_CODEX_E2E=1 时运行，否则整组跳过。用例另需可用的真实 Codex app-server。

**影响　**真实 Codex thread/start 注入汇报 MCP 并 ready 的端到端连接未验证。该测试不发送模型轮次。

**整组状态　**本证据中 `Codex 连上汇报服务（端到端，不调模型）` 对应下列用例全部跳过。

1. Codex 连上汇报服务（端到端，不调模型） thread/start 注入的 MCP 服务状态为 ready

### `packages/server/src/process/linux.test.ts`

证据执行组　`server`。跳过 **3/16** 条。源码条件位置　`packages/server/src/process/linux.test.ts:312`。

**跳过条件　**完整文件仅 Linux 执行。其中“残留容器重启清理”“cleanupPlatformContainer”“releaseInstance”三条仅 strategy 不是 pgroup 时运行，在 pgroup 分支正常跳过。systemd 和 cgroup 参数分支还按系统与可写条件动态加入，不加入的分支不会产生 skipped 条目。

**影响　**pgroup 无对应容器语义，这三条不能算 pgroup 失败。系统级 systemd/cgroup 是否另有运行证据必须检查参数分支，不能由 pgroup 通过推断已覆盖。

1. Linux 进程管理器　pgroup 重启清理　没有记录的残留容器也清掉。cgroup 已经空了的记录直接算清理完
2. Linux 进程管理器　pgroup cleanupPlatformContainer 结束平台容器里的所有进程，确认之后返回 true
3. Linux 进程管理器　pgroup releaseInstance　进程都结束后收掉本实例的空容器。还有进程时不动

### `packages/server/src/process/windows-native-helper.test.ts`

证据执行组　`server`。跳过 **3/3** 条。源码条件位置　`packages/server/src/process/windows-native-helper.test.ts:11`。

**跳过条件　**仅在 Windows 执行。源码在 process.platform 不是 win32 时跳过。

**影响　**原生 helper 的退出输出与状态、清理失败不能变成功、ResumeThread 失败前清理等真实进程契约未验证。

**整组状态　**本证据中 `Windows helper cleanup contract (real processes, no model)` 对应下列用例全部跳过。

1. Windows helper cleanup contract (real processes, no model) native exit preserves command output and nonzero exit status after confirmed cleanup
2. Windows helper cleanup contract (real processes, no model) a cleanup failure cannot become the command's successful exit status
3. Windows helper cleanup contract (real processes, no model) failed ResumeThread ends the suspended child without running its code

### `packages/server/src/workspace/checks.test.ts`

证据执行组　`isolated`。跳过 **7/26** 条。源码条件位置　`packages/server/src/workspace/checks.test.ts:470`。

**跳过条件　**须为 Linux 且 hasCodex() 成功。hasCodex() 以 codex sandbox --help 成功退出为判断，非 Linux 或命令失败则跳过。记录没有给出具体是哪一项前置不满足。

**影响　**真实沙箱中检查产物筛选、只读/断网、通过树、并发变更、初始化及合并检查未验证。

**整组状态　**本证据中 `沙箱里的检查和初始化` 对应下列用例全部跳过。

1. 沙箱里的检查和初始化 runChecks　每条都跑，结果和产物。产物不含被忽略的和原有的未跟踪文件
2. 沙箱里的检查和初始化 runChecks　只读预设下写不了工作区，默认断网
3. 沙箱里的检查和初始化 runChecks　只读检查期间同一工作区里别人新建的未跟踪文件不算产物，也不给通过的树
4. 沙箱里的检查和初始化 runChecks　跑完工作区仍然干净、HEAD 没变才给通过的树。检查自己留下的产物不算改动
5. 沙箱里的检查和初始化 runChecks　检查期间有人改了被跟踪的文件　结果照旧，但不给通过的树
6. 沙箱里的检查和初始化 runInit　先复制被忽略的文件，再跑初始化命令。一条失败就停
7. 沙箱里的检查和初始化 runMergeCheck　在临时 worktree 里初始化、检查，用完就删

### `packages/server/src/workspace/sandbox-probe.test.ts`

证据执行组　`isolated`。跳过 **2/18** 条。源码条件位置　`packages/server/src/workspace/sandbox-probe.test.ts:263`。

**跳过条件　**须为 Linux 且 hasCodex() 成功。hasCodex() 以 codex sandbox --help 成功退出为判断，非 Linux 或命令失败则跳过。记录没有给出具体是哪一项前置不满足。

**影响　**真实 Codex 沙箱的四项隔离探测与联网反例识别未验证。其他探测解析和模拟项不代替实测。

**整组状态　**本证据中 `probeSandbox（Linux）／真实 codex sandbox` 对应下列用例全部跳过。

1. probeSandbox（Linux） 真实 codex sandbox 正常的沙箱　四项都通过，临时工作区跑完删掉
2. probeSandbox（Linux） 真实 codex sandbox 联网跑　能发现断网没生效

### `packages/server/src/workspace/sandbox.test.ts`

证据执行组　`isolated`。跳过 **9/18** 条。源码条件位置　`packages/server/src/workspace/sandbox.test.ts:160`。

**跳过条件　**须为 Linux 且 hasCodex() 成功。hasCodex() 以 codex sandbox --help 成功退出为判断，非 Linux 或命令失败则跳过。记录没有给出具体是哪一项前置不满足。

**影响　**真实 Codex 沙箱的退出输出、写与拒读范围、私有临时目录、网络、环境变量、超时进程树与停止取消未验证。

**整组状态　**本证据中 `runSandboxed（真实 codex sandbox）` 对应下列用例全部跳过。

1. runSandboxed（真实 codex sandbox） 退出码原样传出，完整输出写进文件
2. runSandboxed（真实 codex sandbox） 能写工作区，写不了 .git（包括 linked worktree 指向的 git 目录）
3. runSandboxed（真实 codex sandbox） 私有临时目录（D-170）　/tmp 写不了，TMPDIR 指向私有目录、能写，跑完删掉。不给时 /tmp 照旧可写
4. runSandboxed（真实 codex sandbox） 只读预设写不了工作区
5. runSandboxed（真实 codex sandbox） 拒绝读取的文件和目录读不到（包括 ~/.ssh）
6. runSandboxed（真实 codex sandbox） 断网时连不上（连本机端口也不行），联网时能连上
7. runSandboxed（真实 codex sandbox） 环境变量只带最少的　平台环境里的密钥进不去，额外变量用 set 传入
8. runSandboxed（真实 codex sandbox） 超时结束整棵进程树（沙箱里的命令在新会话里）
9. runSandboxed（真实 codex sandbox） 被停止时取消

### `packages/testkit/e2e/m5-checks/claude/claude.offline.test.ts`

证据执行组　`claude`。跳过 **12/12** 条。源码条件位置　`packages/testkit/e2e/m5-checks/claude/claude.offline.test.ts:61`。

**跳过条件　**skipReason 非空则整组跳过　非 Linux、SDK 入口缺失、SDK 不等于 0.3.326、随附 CLI 缺失、隔离网络命名空间不可用，或 CLI 不等于 2.1.326。动态标题中的安装位置与 stderr 已脱敏。

**影响　**固定 Claude SDK/CLI 的 MCP 配置、工具许可、文本解释、插话、压缩、缓存、恢复、错误重试和记忆配置兼容性全未验证。假 API 不提供真实模型或计费结论。

**记录的运行时原因　**固定 SDK 入口未安装。安装位置已脱敏。

**整组状态　**本证据中 `m5 checks, Claude（固定 SDK/CLI）` 对应下列用例全部跳过。

1. m5 checks, Claude (SDK 0.3.326 / CLI 2.1.326)（跳过原因见上文，位置已脱敏） V16 claude mcp add --scope user 写进配置目录的 .claude.json（没设 CLAUDE_CONFIG_DIR 时是 HOME/.claude.json）
2. m5 checks, Claude (SDK 0.3.326 / CLI 2.1.326)（跳过原因见上文，位置已脱敏） V16 补充（5.10 第 4 点）你用 mcp add --scope user 加的 opendots，Dot 和 Agent 的参数下都不加载。放开 strictMcpConfig 时会加载
3. m5 checks, Claude (SDK 0.3.326 / CLI 2.1.326)（跳过原因见上文，位置已脱敏） V17、V18 tools: [] 加 dontAsk、写全名的 allowedTools　只剩 MCP 工具。名单外的被拒。内置工具都不存在
4. m5 checks, Claude (SDK 0.3.326 / CLI 2.1.326)（跳过原因见上文，位置已脱敏） V19、V53 不带 client_composed 时 @路径 和开头的 / 真的被处理。U+2060 挡得住。带上以后都不处理，请求的其余部分不变
5. m5 checks, Claude (SDK 0.3.326 / CLI 2.1.326)（跳过原因见上文，位置已脱敏） V19 每轮开头的附加内容　M4 的参数下改了读过的文件也没有附加，带不带 client_composed 一样
6. m5 checks, Claude (SDK 0.3.326 / CLI 2.1.326)（跳过原因见上文，位置已脱敏） V20、V21 next 插话带 client_composed 仍包成 system 消息。shouldQuery: false 不发请求，下一条带上
7. m5 checks, Claude (SDK 0.3.326 / CLI 2.1.326)（跳过原因见上文，位置已脱敏） V22 SessionStart(compact) 手动、自动压缩后都触发。additionalContext 进 Environment 那条 system 消息。超过 1 万字存文件只留预览
8. m5 checks, Claude (SDK 0.3.326 / CLI 2.1.326)（跳过原因见上文，位置已脱敏） V23、V30 getContextUsage(summary) 不发请求。1M 窗口的模型阈值 967000，200k 的 167000
9. m5 checks, Claude (SDK 0.3.326 / CLI 2.1.326)（跳过原因见上文，位置已脱敏） V24、V28、V25 只有字面的 1h 生效。FORCE_5M > 环境变量 > 设置 > ENABLE_1H。压缩请求看 SUBAGENT 那个变量。context_management 只有 clear_thinking
10. m5 checks, Claude (SDK 0.3.326 / CLI 2.1.326)（跳过原因见上文，位置已脱敏） V26、V27 各轮、关掉恢复、杀掉恢复前后 system 和 tools 不变，messages 只追加。杀掉时在跑的工具恢复后补一条中断结果
11. m5 checks, Claude (SDK 0.3.326 / CLI 2.1.326)（跳过原因见上文，位置已脱敏） V29 429、529 退避重试（默认 10 次）。x-should-retry: false 时 429、409 不重试。400 会去掉 beta 再试两次
12. m5 checks, Claude (SDK 0.3.326 / CLI 2.1.326)（跳过原因见上文，位置已脱敏） V31 自定义系统提示词时请求里本来就没有记忆说明。autoMemoryEnabled: false 去掉 init 的 memory_paths。skills: [] 不改 init.skills

### `packages/testkit/e2e/m5-checks/claude/dsh-v33.offline.test.ts`

证据执行组　`claude`。跳过 **1/1** 条。源码条件位置　`packages/testkit/e2e/m5-checks/claude/dsh-v33.offline.test.ts:39`。

**跳过条件　**skipReason 非空则整组跳过　非 Linux、DSH 入口缺失、package.json 不可读或版本不等于 0.2.2-rc.1，或隔离网络命名空间不可用。动态标题中的安装位置与 stderr 已脱敏。

**影响　**用户 DSH_HOME 与平台私有 DSH_HOME 对用户 MCP 配置的隔离差异未验证。此测试只握手和新建会话，不调用模型。

**记录的运行时原因　**DSH 入口不存在。安装位置已脱敏。

**整组状态　**本证据中 `m5 checks, dsh（固定版本）` 对应下列用例全部跳过。

1. m5 checks, dsh 0.2.2-rc.1（跳过原因见上文，位置已脱敏） V33 用户自己跑 dsh 时 ~/.dsh/cordis.patch.yml 里的 MCP 会启动。照 OpenDots 的方式（私有 DSH_HOME）启动时不会

### `packages/testkit/e2e/m5-checks/codex/codex-checks.offline.test.ts`

证据执行组　`codex`。跳过 **23/23** 条。源码条件位置　`packages/testkit/e2e/m5-checks/codex/codex-checks.offline.test.ts:49`。

**跳过条件　**外层要求尚未进入命名空间、可建立 unshare -rn 命名空间，且其中 Codex 版本等于固定 0.169.0。内层要求 OPENDOTS_M5CHK_IN_NETNS=1 且隔离环境中版本吻合。两层分别按 !OUTER、!INNER 跳过。记录未保留唯一失败前置，不能直接断言是缺二进制或命名空间不可用。

**影响　**固定 Codex 版本的工具配置、插话/压缩/恢复、MCP、目录与上下文、凭据隔离、沙箱及未见工具推断等 0 核对全未验证。这些是本地假 Responses API，不是真实模型评估。

**整组状态　**本证据中 `0 核对 Codex　放进网络命名空间。0 核对 Codex（命名空间里，真的 app-server 对假 Responses 服务）` 对应下列用例全部跳过。

1. 0 核对 Codex　放进网络命名空间 在只有 lo 的网络命名空间里跑这个文件
2. 0 核对 Codex（命名空间里，真的 app-server 对假 Responses 服务） V1、V2　推荐的关法、改模型目录后只剩 3 个 MCP 资源工具。MCP 工具要用命名空间调
3. 0 核对 Codex（命名空间里，真的 app-server 对假 Responses 服务） V1C　debug models 能离线拿到目录。目录条目的最少字段
4. 0 核对 Codex（命名空间里，真的 app-server 对假 Responses 服务） V3　MCP 工具执行期间插话，工具不取消，结果照样送回
5. 0 核对 Codex（命名空间里，真的 app-server 对假 Responses 服务） V4　一轮中本地压缩，压缩期间和刚结束时都能插话
6. 0 核对 Codex（命名空间里，真的 app-server 对假 Responses 服务） V5　恢复时重发同样的 developerInstructions 不重复。换了也不生效
7. 0 核对 Codex（命名空间里，真的 app-server 对假 Responses 服务） V6　线程配置的 mcp_servers 按键合并。enabled=false 按线程关掉 config.toml 里的服务
8. 0 核对 Codex（命名空间里，真的 app-server 对假 Responses 服务） V7　include_environment_context、project_doc_max_bytes、skills.include_instructions 生效
9. 0 核对 Codex（命名空间里，真的 app-server 对假 Responses 服务） V8　cwd 在拒绝读取的目录里，thread/start 照收
10. 0 核对 Codex（命名空间里，真的 app-server 对假 Responses 服务） V9　不下发阈值时，按目录 context_window 272000 的 90% 触发压缩
11. 0 核对 Codex（命名空间里，真的 app-server 对假 Responses 服务） V10　上下文超长 → contextWindowExceeded。额度 429 → usageLimitExceeded
12. 0 核对 Codex（命名空间里，真的 app-server 对假 Responses 服务） V11　thread/turns/list 能用，能找到 userMessage 的文字
13. 0 核对 Codex（命名空间里，真的 app-server 对假 Responses 服务） V12　临时线程和普通线程并存，不留 rollout
14. 0 核对 Codex（命名空间里，真的 app-server 对假 Responses 服务） V13　三个键都生效。少了 omit_tools_from 工具就看不见，少了 default_tools_approval_mode 就要审批
15. 0 核对 Codex（命名空间里，真的 app-server 对假 Responses 服务） V14　已加载的线程 resume 换 cwd 不生效。先退订或重启后才生效。turn/start 的 cwd 生效
16. 0 核对 Codex（命名空间里，真的 app-server 对假 Responses 服务） V15　stdio MCP 子进程默认拿到 TMPDIR（只有 HOME、LANG、PATH、TMPDIR）
17. 0 核对 Codex（命名空间里，真的 app-server 对假 Responses 服务） V16（Codex 那半）　codex mcp add 的写法。tool_timeout_sec 生效
18. 0 核对 Codex（命名空间里，真的 app-server 对假 Responses 服务） V49　凭据不进 CODEX_HOME 下的任何文件（对照　工具结果搜得到）
19. 0 核对 Codex（命名空间里，真的 app-server 对假 Responses 服务） V50　拒绝读 sessions、archived_sessions 后照常。但 SQLite 的 WAL 里还读得到别的线程。拒绝整个 CODEX_HOME 才读不到
20. 0 核对 Codex（命名空间里，真的 app-server 对假 Responses 服务） V51　拒绝根目录后命令一律失败、Codex 照常。untrusted 让每条命令都先问客户端
21. 0 核对 Codex（命名空间里，真的 app-server 对假 Responses 服务） V41　自定义提供方下 account/read 一律读不出。内置提供方下 API 密钥登录读得出，别的进程登录要重启才看见
22. 0 核对 Codex（命名空间里，真的 app-server 对假 Responses 服务） V52　命名空间只有 lo。断网键 strict 下认得。连外网的只有插件同步，关 plugins 后一个都没有
23. 0 核对 Codex（命名空间里，真的 app-server 对假 Responses 服务） 看不见的工具（A-LOCK-1）　真的 Dot 驱动推断出代码模式的 exec，普通轮次不误报。不存在的工具也报、先说一句再调 exec 的报不出

### `packages/testkit/test/harness-windows-sandbox.test.ts`

证据执行组　`unit`。跳过 **1/2** 条。源码条件位置　`packages/testkit/test/harness-windows-sandbox.test.ts:23`。

**跳过条件　**仅 process.platform 为 win32 时运行这条 Scenario 用例。

**影响　**Windows 显式假沙箱边界下的 Scenario 启动未验证。该用例本身也不代表真实 Windows 隔离能力。

1. Windows Scenario 通过显式假边界启动，找不到真实 codex 也不影响假智能体流程

### `packages/testkit/test/real-sdk-auto.test.ts`

证据执行组　`unit`。跳过 **1/1** 条。源码条件位置　`packages/testkit/test/real-sdk-auto.test.ts:20`。

**跳过条件　**未显式设置 OPENDOTS_CLAUDE_SDK_DIR，或已处于 OPENDOTS_CLAUDE_AUTO_ISOLATED=1 子宿主时，外层组跳过。显式设置但入口无效时应失败，不能归为跳过。

**影响　**无凭据、无代理、临时 HOME 的真实 SDK auto 隔离宿主及完整兼容子用例未由这条外层测试验证。

**整组状态　**本证据中 `真 SDK auto 隔离宿主` 对应下列用例全部跳过。

1. 真 SDK auto 隔离宿主 在无凭据、无代理的临时 HOME 子进程中执行全部兼容用例

### `packages/testkit/test/real-sdk-process-tree.test.ts`

证据执行组　`unit`。跳过 **2/2** 条。源码条件位置　`packages/testkit/test/real-sdk-process-tree.test.ts:27`。

**跳过条件　**仅在 Windows 执行。源码在 process.platform 不是 win32 时跳过。

**影响　**SDK 测试宿主的真实 Windows Job 后代回收和 watchdog 终止行为未验证。

**整组状态　**本证据中 `SDK 测试的 Windows Job 容器（纯进程 fixture）` 对应下列用例全部跳过。

1. SDK 测试的 Windows Job 容器（纯进程 fixture） 根先退出时清理仍存活的后代，再报告退出
2. SDK 测试的 Windows Job 容器（纯进程 fixture） watchdog 关闭 odjob 后，根与后代均被 Job 终止

### `packages/testkit/test/s18-check-run-on.test.ts`

证据执行组　`isolated`。跳过 **1/2** 条。源码条件位置　`packages/testkit/test/s18-check-run-on.test.ts:33`。

**跳过条件　**这条真实只读写拒绝探针仅 Linux 运行。同文件纯调度用例不受这个平台门影响。

**影响　**只读 Agent 汇报后按 runOn 选择检查，并在真实沙箱拒绝写入工作区的组合行为未验证。

1. 场景 18　只读 Agent 交回汇报后只跑「只读 Agent 也跑」的检查，在只读沙箱里写不了工作区

### `packages/testkit/test/scenario-processes-windows.test.ts`

证据执行组　`unit`。跳过 **3/3** 条。源码条件位置　`packages/testkit/test/scenario-processes-windows.test.ts:44`。

**跳过条件　**三条用例均仅 process.platform 为 win32 时运行。

**影响　**Windows Job 退出后 PID 记录移除、PID 复用不误杀和真实创建时间身份查询未验证。

1. 正常退出通知立即移除旧 PID 记录，随后关闭不会杀复用它的无关进程
2. 崩溃后的旧 Job 已不存在，即使 PID 被复用也不能结束无关进程
3. 真实进程身份查询区分同一个活 PID 的当前创建时间和旧记录

### `scripts/package/lib/windows-sandbox.test.ts`

证据执行组　`unit`。跳过 **1/2** 条。源码条件位置　`scripts/package/lib/windows-sandbox.test.ts:34`。

**跳过条件　**仅在 Windows 执行。源码在 process.platform 不是 win32 时跳过。

**影响　**实际 .NET Framework 编译及 PE、Framework 引用、协议版本核对未执行。源参数一致性检查不能替代真实编译。

1. 内置 Windows 沙箱的打包编译 用打包参数编译 helper，核对 PE、Framework 引用和协议版本

## 整文件未采集

- 文件　`packages/testkit/test/s18-check-sandbox.test.ts`。源码位置　`packages/testkit/test/s18-check-sandbox.test.ts:56`。
- 用例　场景 18——Agent 修改测试脚本后，检查仍在沙箱中执行，读不到平台数据库和主密钥，也不能连接本机端口。
- 条件　源码仅在 Linux 运行，涉及真实 Codex 沙箱及 Linux shell、临时目录语义。平台门本身不能解释为什么证据里完全没有此文件。
- 实际状态　本轮 `missing` 明确列出该文件。没有可用逐项结果，不能称其“已通过”或“按平台条件跳过”，也不能推断是否启动过。
- 影响　缺少恶意检查脚本对平台数据库、主密钥和本机网络的隔离集成证据。普通工作区可读、共享临时目录不可写、私有临时目录可写且回收，以及沙箱外对照也未由本文件验证。

## 口径与限制

- 此附件只分析跳过与缺失，不把主回归整体结果改写成成功，也不覆盖失败诊断。
- 源码条件是静态前置，不等于运行时根因。SDK、二进制、权限、命名空间和系统能力均未在生成附件时探测。
- systemd/cgroup 等未进入参数列表的分支可能不会产生 skipped 条目。本清单不宣称穷举所有未运行能力。
- 真实模型、原生设备、SSH 目标、安装升级、真实平台和发布均不能据此标为已验证。
- 已脱敏处理标题中的动态安装位置和跳过时的标准错误输出。
