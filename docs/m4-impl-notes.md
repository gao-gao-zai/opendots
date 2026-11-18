# 里程碑 4 实现笔记（草稿）

记录写代码时对 `m4-spec.md`（v0.2）的补充和细化：spec 没写到、写得和代码对不上、或者实现时必须定下来的细节。实现中定下的、改变了行为的选择另记为 `decisions.md` 的 D-276、D-277（D-256～D-275 是写 spec 时定的）。现在写到 main 的 `6225df0`：A–D 块、F 块（场景 90–107）、E1/E2（网页）、整体审查的修正都已合入。真实模型验收还没跑（见"真实验收（待补）"）。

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
2. **F 块**三组（acp、rules、claude）并行写场景 90–107。场景 94 找到一个缺陷（几个问题的提问没法分别回答），修在核心（`02a86f4`），`it.fails` 改成 `it`。
3. **E 网页**：E1、E2 各做完后由独立的人按真实界面检查，发现的问题都改了（`1a7560c`、`db56c5f`：停用的条目写已停用、抽屉浮在上面、卡片只留要你做的事、改动一律自己保存；合并记录不露内部分支名、权限不截断、概况两行、约束强度只说一次）。检查还报了两处后台缺口，补在 `3a8f60c`（见下面"偏差和已知缺口"）。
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

**最后的检查**（2026-11-18，main `6225df0`）：

- testkit：125 个文件，453 条通过。
- 其他包：2888 条通过，23 条跳过。
- 网页：398 条通过。
- `pnpm lint`：0 个错误。

## 迁移 008

`processes.owner_kind` 的取值加了 `'runtime'`（`contracts` 的 `ProcessOwnerKind`；`server/src/db/migrations/008_process_owner_runtime.sql` 重建 `processes` 表放宽 CHECK）。

为什么要有：整体审查第 3 条。ACP 和 Claude 的检测进程原来在进程管理器之外起，平台崩溃后查不到、杀不掉。改成经进程管理器起，登记为属于条目（不属于任何 Agent）的进程，重启时按记录结束整组。老的 CHECK 只允许 agent、project 等取值，必须放宽。

测试：降级到 M3 的形状时 `processes` 表也要改回去，所以 s104、s61、s87 三个场景跟着改了（`8020d92`）。

## 偏差和已知缺口

**和 m4-spec 不一致、或 spec 没写清：**

| 位置 | spec 怎么写 | 实际怎么做 |
| --- | --- | --- |
| 私有临时目录（第 9.3、4.2 节，D-275 最后一句，第 16 节第 19 题） | 第 9.3 节：TMPDIR 是私有临时目录，dsh 除外 | 按第 9.3 节：**只有 dsh 不设**，其他 ACP 条目、Codex、Claude 都有。D-275 最后一句写成"只对 Codex 和 Claude"，是错的，已记为 D-277 |
| 输入框发送（第 11.2 节没写） | 没写 | Enter 发送，Shift+Enter 换行（D-276，待你确认） |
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
- **旧样式没清。** 见 handoff 的"待清理"。

## 真实验收（待补）

TODO：真实验收要先征得你的同意（D-272），跑完后把结果填在这里：

- DeepSeek Harness：用你的 DeepSeek 密钥、经代理跑一小轮；验证汇报、权限请求、中断、恢复，以及 acp 验证第 8 节的几个问题。每一步的花费和结果。
- Claude：**Claude 没有用真模型验收过**，要你提供 Anthropic API 密钥才能验。没有密钥就只有离线验证（假的 runner；设了 `OPENDOTS_CLAUDE_SDK_DIR` 时用真的 runner 加 SDK 自带的 claude 对着假 Messages API 跑）。网页和 handoff 都要写明这一点。
