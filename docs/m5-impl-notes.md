# 里程碑 5 实现笔记

这份笔记记录写代码时对 `m5-spec.md`（v0.4）的补充和细化，包括三类细节：spec 没写到的、写得和代码对不上的、实现时必须定下来的。

决定的编号：
- 写 spec 时定的决定是 `decisions.md` 的 D-279～D-309。
- "0 核对"之后改了设计的四处，记成 D-310～D-313，你都确认了。
- 写代码时加了一条 D-314（`decisions.md` 第三十四节）：你在 `CODEX_HOME` 里的用户级 `AGENTS.md`，提醒你、让 Dot 别照着做。这是 A 收尾时按你的选择定的。

现在写到 main 的 `afd52cc5bcac`。

已合入 main 的：
- S：骨架。
- A：外部大脑的公共层和 Codex；A 收尾。
- B：Claude。第一段是 runner 和驱动，第二段把 Claude 大脑接进 app。
- C：花费、预算、定时任务。
- D：外部程序令牌和 MCP 适配层。
- E1：密钥库的口令模式。
- E2：数据目录搬家。
- F：网页。
- G：跨块场景，分两部分。
- 整体审查的修复。

网页对照 design 检查出的问题的修复也已合入（`1bc18bff3d34`，31 个提交）：DOT-2、F-04、FORM-1 三条在 A 收尾里先修了；DOT-6 和失控暂停说明里的规格编号，由协调者在合并后补修（`b941695376b1`）。现在写到 main 的 `f9122f3e7922`（真实验收和验收后的修复都已合入）。

真实模型验收 2026-11-20 做了一部分，见最后一节"真实验收"：花费、密钥库、搬家都用真的跑过并通过；Codex 大脑因为开发环境当时的网络访问不了 ChatGPT 没跑，Claude 大脑因为没有 Anthropic 的密钥没跑，都标"没有用真模型验收过"。

## 做了什么、代码在哪里

2026-11-22 Codex Dot 回答流式显示：原来 `item/agentMessage/delta` 被 Dot 驱动忽略，只在完整条目和采样结束后显示。现在驱动转发当前线程/轮次的可见回答增量，运行时按原生条目汇总预览，完整条目覆盖增量；正式消息仍每次采样写一条。新增 `DotOutputFeed` 与全局 SSE 的 `dot-output` 帧，只在内存保留当前回答，每条预览最多 200,000 字符，首片立即发，后续 50ms 合并；重连发送完整快照，客户端替换而不拼接。最终消息带 `opendots.streamId`，页面按稳定标识及正式 ordinal 隐藏临时气泡，覆盖“正式消息先于 complete 帧”的顺序。暂停、进程退出、正常平台关闭时保存不完整文字为 excluded/aborted；模拟崩溃只清理预览，不提交消息。流式预览沿用密钥/代理令牌脱敏，扣住已知密钥及按格式识别的 `odt_`/`ods_` 未完成前缀。测试覆盖流式先于落库、最终正文修正/去重、跨片段脱敏、筛选、刷新重连、暂停及退出；只用假大脑/离线数据，不调真实模型。此轮仅为 Codex 可见回答接入增量，Claude 与 API 大脑仍走原来的消息路径。验证：314 项相关后端测试、748 项全部网页测试通过；全仓类型检查与网页生产构建通过，改动文件 lint 仅有原先的无用展开警告。

2026-11-22 内置 Apps 隔离修正：Codex 0.171.0-alpha.13 默认启用 `apps`，在 ChatGPT 后端登录下自动注册 `codex_apps`；之前无登录态的工具核对漏掉了这条路径。Dot 在线程配置和专用 app-server 的命令行两处关闭 Apps，关闭特性数增至 27；其他 MCP 服务仍必须明确 `disabled`，错误文案改为服务名和实际状态，避免把内置服务归因于用户配置。9 项回归先失败，修复后 215 项适配器、核对和大脑测试通过；类型检查通过，lint 仅有原先的无用展开警告。

精确版本验证使用 npm 官方 `0.171.0-alpha.13-linux-x64` 原生包，下载后通过官方 SHA-512 完整性校验。在 Linux 断网命名空间和临时合成 ChatGPT 登录下复现旧行为：`codex_apps` 处于 starting；修复后新建、冷恢复和摘要均不含该服务，Dot MCP 仍连接。另对同版本假 Responses 服务验证工具集合仅有 MCP echo 和 3 个资源工具，并实际调通 echo。验证没有读取真实凭据、配置，也未调用外部真实模型。可复用脚本为 `packages/testkit/e2e/m5-checks/codex/check-hosted-apps.ts`，需在仅有 lo 的网络命名空间中运行，并用 `OPENDOTS_M5CHK_CODEX` 指定原生程序。Windows 上的真实 Dot 对话仍待用户重试。

2026-11-22 Codex 特性兼容修正：`wake_on_agent_messages` 加入 Dot 强制关闭清单，关闭特性从 25 个增至 26 个。官方 0.171.0-alpha.13 的该开关只影响原生代理邮箱唤醒，OpenDots 的 MCP 消息由显式 `turn/start`、`turn/steer` 投递。未知版本白名单未扩大，其他未知特性、工具集合、沙箱及配置指纹仍照常核对。回归用例先复现 4 项失败，修正后相关 49 项通过；新建和恢复均覆盖启用该特性的 0.171.0-alpha.13，以及工具核对失败仍拒绝的路径。真正的 Codex 0.172.0-alpha.2 在断网命名空间、临时配置和假模型服务中分别以用户开关开/关验证，Dot 都强制关闭该特性，两次工具集合完全相同（MCP echo 加 3 个资源工具），MCP 调用成功，未调用外部真实模型。

2026-11-22 Windows 验收修正：Dot 的权限配置把根路径键从 `/` 改为 Codex 的跨平台特殊路径 `:root`。Windows 上的 Codex 0.171.0-alpha.13 把 `/` 视为非绝对路径，`thread/start` 因此报 `filesystem path / must be absolute`，工具核对尚未发出模拟模型请求就失败。新建、恢复、摘要和工具核对共用同一处配置，继续继承 `:read-only`、拒绝根路径、断网并拒绝审批。47 项相关测试通过，新增 Windows 盘符和 UNC 工作目录覆盖；断网命名空间中的 Codex 0.172.0-alpha.2 接受配置，返回 `opendots_dot`、`readOnly`、`networkAccess: false`，未启动模型轮次。Windows 更新包后的工具核对与实际权限行为仍待复验。

块的划分照 spec 第 14 节。有几块分了段：
- **B**：第一段是 runner 和驱动（`1744b690fb10`），要等 A 合并后才能接进 app，所以第二段（`e20c4ead7764`）放在后面。
- **E**：E1 是密钥库，E2 是数据目录。E1 先合进 E2，再一起合入 main（`771d13b072e4`）。
- **G**：两部分，`15c259f91935` 和 `67a12c9c795a`。
- **A 收尾**（`cfbb0c0a7e70`）：A 合并后剩下的工具锁定问题、Codex Agent 的花费来源，顺带修了网页审查的三条。

下表的 `server/`、`core/`、`web/`、`testkit/` 都在 `packages/` 下。

| 块 | 内容 | 位置 |
| --- | --- | --- |
| 0 核对 | 在本机核对 spec 第 17.1 节列的行为。用真的 Codex 0.169.0、Claude Agent SDK 0.3.326（CLI 2.1.326）、dsh 0.2.2-rc.1，对着假的模型接口跑。跑在断网的网络命名空间里，不调模型。改了设计的四处记成 D-310～D-313 | `docs/spikes/m5-checks.md`；脚本在 `packages/testkit/e2e/m5-checks/`（`codex/`、`claude/`） |
| S（骨架） | contracts 的全部新类型：大脑、令牌、定时任务、密钥库和数据目录的状态、花费、预算、新命令和事件、路由的令牌档位。另有：工具集第 5 版；迁移 009～012；投影版本 8；平台服务改名；脱敏器认令牌；拒绝读取加上 Dot 的目录和 Codex 的会话记录；各块的占位（core 的处理函数、`app.ts` 的工厂函数、空路由）；testkit 的假对象外壳 | `packages/contracts/src/`（`dot-brain.ts`、`abs-path.ts` 等）；`server/src/db/migrations/009`～`012`；`server/src/store/projector.ts`、`tables.ts`；`server/src/wiring.ts`；`server/src/secrets/redact.ts`；`server/src/runtime/env.ts`；`testkit/src/fake-responses.ts`、`mcp-client.ts` |
| A（公共层 + Codex） | **外部大脑的 Dot 运行时**：批和插话、送达、对话记录、用量、主动压缩和两层兜底、重启、额度暂停和自动恢复、失控保护。<br>**Dot 的本地 MCP 服务。**<br>**工具执行**：从 API 大脑里抽出来，两边共用。<br>**Codex 的 Dot 驱动**：线程参数、模型目录、工具核对 `dotToolCheck`（核对 Codex 自带的工具关干净没有）、登录方式和花费来源。<br>**core**：Dot 的大脑字段、会话字段、换大脑的接替。<br>**接口**：`GET /dots/:id/brain`。<br>**场景**：108～121、159 | `server/src/dot/external/`（`runtime.ts`、`usage.ts`、`content.ts`、`missed.ts`、`limit-timer.ts`）；`server/src/dot/`（`external.ts`、`codex-brain.ts`、`tool-dispatch.ts`、`prompt.ts`、`manager.ts`、`brain-hooks.ts`）；`server/src/mcp/dot-server.ts`；`server/src/http/dot-brain.ts`；`server/src/runtimes/codex-dot-check.ts`；`packages/adapter-codex/src/`（`dot-driver.ts`、`dot-config.ts`、`dot-catalog.ts`、`cost-source.ts`）；`core/src/handlers/{dot,compaction,dotmail-deliver}.ts`；`testkit/src/fake-codex.ts` |
| B 第一段（Claude） | **runner 协议第 2 版**：Dot 模式的会话、钩子、压缩后补回（`session.append`）、上下文读数、一次性摘要（`oneshot.run`）和它的工具锁定。<br>**Claude 的 Dot 驱动。**<br>**服务端**：起 runner、接代理的函数。<br>**假 runner**：补上 Dot 模式。<br>场景在第二段 | `packages/claude-runner/src/`（`protocol.ts`、`dot-session.ts`、`dot-map.ts`、`oneshot.ts`、`options.ts`、`runner.ts`）；`packages/adapter-claude/src/dot.ts`；`server/src/runtimes/claude-dot.ts`；`testkit/src/fake-claude-runner.ts` |
| B 第二段（`e20c4ead7764`） | **接线**：Claude 大脑接进 app，场景里能换成假 runner。<br>**修了 4 个缺陷**：<br>- 汇报挡住了插话；<br>- Claude 压缩后对话里没有压缩标记；<br>- 恢复失败时不生成摘要：契约加了可选的 `DotBrainDriver.summarize`（不开会话的一次性摘要），Claude 用一个短命的 runner 跑；<br>- 平台重启打断的那一轮没有通知：加了"上一轮被重启打断，请接着处理"。<br>**场景**：122～127、129 | `packages/adapter-claude/src/dot.ts`；`contracts/src/dot-brain.ts`；`server/src/app.ts`；`server/src/runtimes/claude-dot.ts`；`server/src/dot/external/runtime.ts`、`content.ts`；场景的公用部分在 `testkit/test/m5-b-claude-dot-helpers.ts` |
| C（花费、预算、定时） | **花费**：外部智能体的花费落盘，每一笔标来源；单价未知。<br>**上限和预算**：Dot 的日上限和月上限、平台总上限，放行和自动恢复；任务单预算。<br>**定时任务**：时间计算、申请和批准、到点触发、合并投递；状态板加"定时任务"一节。<br>**代理**：按归属记账，到上限拒绝。<br>**巡检**：加了新规则。<br>**场景**：137、139、140、142～147 | `core/src/{cost,schedule-time,schedule,board}.ts`；`core/src/handlers/{spend,budget,scheduled-task,workorder}.ts`；`server/src/proxy/{tokens,usage,pricing,server,spend}.ts`；`server/src/watchdog/rules.ts`、`server/src/watchdog.ts`；`server/src/http/{costs,schedules}.ts`；`server/src/runtime/models.ts` |
| D（令牌和 MCP 适配层） | **外部程序令牌**：新建、用配对码领取、三档权限、认证、吊销、过期提醒。<br>**外部程序发的命令**：记成"你经某个程序做的"（`via_client`）；外部程序派活要你批准。<br>**接口**：事件流认令牌；主端口的 `/mcp`；小程序 `opendots-mcp`；网页会话列表。<br>**场景**：130～136 | `core/src/{decide,draft,envelope}.ts`；`core/src/handlers/{api-token,request,agent}.ts`；`server/src/http/{auth,commands,sse,api-tokens,mcp-endpoint,web-sessions,info-probes}.ts`；`server/src/watchdog/rules-api-token.ts`；`server/src/cli/mcp-shim.ts` |
| E1（密钥库） | **主密钥文件**：两种格式（默认、口令）；切换和轮换；崩溃恢复。<br>**锁定和解锁**：防暴力破解；忘了口令。<br>**启动**：`start()` 拆成锁定前、解锁后两段；`quiesce()`（停下所有活、但不关 HTTP 和数据库）；`main.ts` 改成循环；关口（锁定、维护中）。<br>**场景**：148～151 | `server/src/secrets/{manager,key-file,recovery,crypto,vault}.ts`；`server/src/runtime/{gate,service-loop,master-key,self-check}.ts`；`server/src/http/{gate,vault}.ts`；`server/src/main.ts`、`app.ts`；`core/src/handlers/vault.ts` |
| E2（数据目录搬家） | **搬家前**：数据目录从哪里来；先检查。<br>**搬家**：复制和核对、切换、同进程重启。<br>**搬完**：善后（含旧 worktree 的 `.git` 改名）、改写库里的路径、`git worktree repair`。<br>**崩溃**：没做完的搬家怎么接着做。<br>**手动复制的目录**：确认是不是搬家。<br>**场景**：153、154、158 | `server/src/runtime/data-dir/`（`location`、`check`、`copy`、`relocate`、`switch`、`startup`、`cleanup`、`keys`、`records`、`service`）；`server/src/store/path-rewrite.ts`、`core/src/path-rewrite.ts`；`server/src/git/worktree.ts`；`server/src/http/data-dir.ts`；`core/src/handlers/data-dir.ts` |
| F（网页） | **通知**：系统通知、标题计数和角标。<br>**令牌页。**<br>**Dot**：大脑设置、大脑卡片、花费卡。<br>**设置**：预算、密钥库、数据目录；Codex 卡片上的工具核对。<br>**定时任务页。**<br>**三个关口页**：解锁、确认搬家、维护中。<br>**任务单**：预算和期限 | `web/src/lib/`（`notifier.ts`、`browserNotifier.ts`、`titleBadge.ts`、`gateNotice.ts`）；`web/src/pages/settings/`、`pages/dots/`、`pages/schedules/`、`pages/gate/`、`pages/work-orders/`；`web/src/api/`（`tokens`、`costs`、`schedules`、`vault`、`dataDir`、`dotBrain`）；`web/src/styles/m5.css` |
| A 收尾（`cfbb0c0a7e70`） | **用户级 `AGENTS.md` 的提醒（D-314）**：找出生效的文件；Codex 大脑的系统提示词加一句固定的话；大脑卡片和 Dot 表单照实写。<br>**推断出来的自带工具**：照实写"可能真的执行了，也可能是模型试了一个不存在的工具"。<br>**Codex Agent 的花费来源**：场景 159 的 Agent 那一条转正。<br>**重新核对**：单独的接口 `POST /runtimes/:id/dot-tool-check`。<br>**网页审查的三条**：大脑卡片写"重试中"；工具核对按没过的原因写结论和下一步；Dot 表单先写怎么修，退路的勾选放后面。<br>**Codex 恢复失败**：起一个短命的 app-server 做一次性摘要，场景 114d | `packages/adapter-codex/src/`（`user-instructions.ts`、`dot-driver.ts`、`driver.ts`、`session.ts`）；`contracts/src/{dot-brain,driver,entities,commands}.ts`；`server/src/dot/`（`prompt.ts`、`codex-brain.ts`、`external.ts`、`brain-hooks.ts`、`external/runtime.ts`）；`server/src/http/{dot-brain,runtimes}.ts`；`server/src/runtimes/codex-dot-check.ts`；`server/src/proxy/spend.ts`；`web/src/pages/dots/`（`BrainCard.tsx`、`brainForm.ts`、`DotForm.tsx`）、`web/src/pages/settings/`（`RuntimeCard.tsx`、`dotToolCheck.ts`） |
| G 第一部分（`15c259f91935`） | **testkit 不留孤儿进程**：假子进程盯着父进程，父进程没了就自己退出；场景按进程号加启动时间记下自己起的进程，结束时收掉。<br>**修了 2 个缺陷**：<br>- 记花费那一刻被打断的 Agent，没写进 `budget_reached` 通知；<br>- Dot 下单（`work_order_create`、`work_order_open`）时丢了预算。<br>**场景**：138 的 Agent 那一半、141、152、155、157 | `testkit/src/fake-child.ts`、`scenario-processes.ts`（测试 `testkit/test/harness-no-orphans.test.ts`）；`core/src/handlers/budget.ts`；`server/src/dot/tools.ts` |
| G 第二部分（`67a12c9c795a`） | **修了 1 个缺陷**：外部大脑的运行时没接上代理的账本，就是整体审查那条高（见"过程"）。<br>**场景**：128、156 | `server/src/dot/external.ts`（`dotProxyLedger`） |
| 整体审查的修复（`afd52cc5bcac`） | 整体审查的中、低 4 条：<br>- Claude 的 runner 一轮中途崩了，也重起、恢复、送通知；<br>- 一次性摘要在暂停时取消，Claude 和 Codex 都是；<br>- 不计量的 Dot 不受花费上限；<br>- 小程序认得 Dot 大脑进程的私有临时目录 | `server/src/dot/external/runtime.ts`；`packages/adapter-claude/src/dot.ts`；`packages/adapter-codex/src/dot-driver.ts`；`contracts/src/dot-brain.ts`；`core/src/handlers/dot.ts`；`server/src/cli/mcp-shim.ts` |

## 过程

按 handoff 5.1（D-255）和 spec 第 14 节的顺序：

1. **0 核对**（合入 `284f0de07a41`）：结论写在 `docs/spikes/m5-checks.md`。改了设计的四处记成 D-310～D-313。你确认后 spec 升到 v0.4（`6910bfbc9e1b`）。
2. **S 骨架**（`d91de7cf1a77`）：一个执行者（写代码的 agent）搭好契约、迁移、投影和各块的占位，集成者看 diff。
3. **A、B、C、D 四块并行**：
   - 各在自己的 worktree 里做。
   - 每块配 **1 个对抗审查**，修复交回原执行者。
   - 逐块合并。
   - B 分两段：第一段（runner 和驱动）先合（`1744b690fb10`）；第二段要等 A 合并后才能接进 app（`e20c4ead7764`）。
4. **E、F 第二波**：
   - E1、E2 各配一个对抗审查。
   - F 网页做完后，另外分三块对照 design 和你的原话检查。
5. **A 收尾**（`cfbb0c0a7e70`）：A 块审查留下的工具锁定问题（D-314、推断出来的自带工具照实写），加上 Codex Agent 的花费来源。网页审查里和 A 有关的三条也在这里先修了。
6. **G 跨块场景**，分两部分：
   - 第一部分（`15c259f91935`）：先修 testkit 留下孤儿进程的问题，再写场景 138 的 Agent 那一半、141、152、155、157。场景找出 2 个缺陷，当场修了（见上表）。
   - 第二部分（`67a12c9c795a`）：场景 128、156。场景 128 碰上了整体审查报的那条高，在这里修了（`b8e68593be8e`）。
7. **整体审查**：
   - spec 第 14 节写的是两个审查者。实际用了 3 个，各配一个核对人，对照第 15 节的不变量。
   - 三个角度：块和块之间的接缝（启动和停止的顺序、网页调的接口、合并时该接上的占位）；不变量 1～12（外部大脑）；不变量 13～30（令牌、花费、定时任务、密钥库、搬家）。
   - 看的是 B 第二段合入后的 main（`651946effb33`）。
   - 报了 7 条，去重后 5 条，都属实：高 1 条（三个审查者都报了），中 2 条，低 2 条。
   - 高的那条在 G 第二部分修了；中、低 4 条交回 B 的执行者，修完合入（`afd52cc5bcac`）。

**对抗审查怎么做：**
- 每块的审查分三个角度。
- 每条问题都要附一个测试，修之前这个测试是失败的。
- 另一个审查者照着复现，判定属不属实、严重度多高。
- 属实的交回执行者修，修完那个测试转绿为准。
- 下面括号里的编号（比如 A-LOCK-1）是审查结果里的编号。提交信息和测试名里用的也是它，方便你对照。

**执行者中途停下：**
- 执行者常常因为用量政策的拒绝，做到一半就停了。
- 处理办法：把它已经写的东西留成中间提交（提交信息以 WIP 开头），换一个新执行者从那里接着做。
- 这样留下的中间提交有 7 个：
  - A 块 5 个：`50183e2f9e15`、`e2620ce57635`、`f15619979778`、`859474a471e2`、`c15c440518db`；
  - B 块 1 个：`2484e45ef70e`；
  - F 块 1 个：`e24956e8a0f6`。
- 停下过的执行者：
  - A 块第一个，做了约两小时；
  - B 块第一个；
  - 写场景 108～114 的第一个，写完 108～110 停下；
  - F 块第一个；
  - E2 的执行者，没交回报告就停了，所以 E2 审查的修复换了新执行者做。
- 后来的做法：把活切小，一个执行者只做一段，做完一段就提交。
- 机器负载高，测试一律带 `--maxWorkers=3`。

**各块审查发现的：** 条数照审查结果文件 `/tmp/m5-*-review.json` 数。"属实"是复现后判定属实的条数；严重度按复现后的判定。

| 块 | 报出 | 属实 | 高 / 中 / 低 | 大概 |
| --- | --- | --- | --- | --- |
| A | 14 | 14 | 1 / 9 / 4 | **压缩那一轮出事**：暂停、到上限、进程退出时处理不对，共 7 条。<br>**送达**：重复发送、送达确认比投递先到。<br>**自带工具**：看到自带工具、打断以后，同一次采样里改东西的 MCP 调用照样执行。<br>**接替**：接替失败后不再发起。<br>**额度**：同一个重置时间的第二次额度暂停不自动恢复。<br>**工具锁定**：Codex 代码模式的 exec 看不见（A-LOCK-1）；你的全局 `AGENTS.md` 被塞给 Dot（A-LOCK-2）。<br>除了 A-LOCK-2 都修了 |
| B | 6 | 5 | 0 / 3 / 2 | **退出原因**：会话中途工具锁定失败时，退出原因不带协议码。两个角度报了同一条。<br>**压缩**：压缩失败也追加补回；压缩后还报压缩前的读数。<br>**参数**：Dot 模式的 `turn.start` 不查参数。<br>都修了。判定不属实的一条（关了代理时密钥进了 runner 进程）也顺手改了（`8528726f0693`） |
| C | 6 | 6 | 2 / 3 / 1 | **跨周期**：跨午夜、月底的 Agent 轮次不挡（高）。<br>**用量丢失**：流式响应没正常结束时用量丢了（高）。<br>**暂停**：按预算暂停的 Dot，你再暂停被吞掉。<br>**价格**：一轮里混了有价、没价的模型时，只记有价的那部分；价格查找的整表兜底永远对不上，moonshot 的名字写错。<br>**定时任务**：改定时任务时，"错过了怎么办"悄悄从跳过变成补一次。<br>都修了。另外补了审查提的缺口：外部智能体条目、API 提供方能填单价（`e1eadeba7f68`） |
| D | 8 | 7 | 2 / 1 / 4 | **派活审批**：操作档令牌能绕过派活审批（高）。权限、MCP 两个角度报了同一条。<br>**许可**：管理档令牌能改只有网页能给的 Dot 许可。<br>**探测接口**：两个探测接口对令牌回 403。<br>**脱敏**：脱敏器漏了紧跟在字母、数字后面的令牌。<br>**小程序**：`id` 为 null 的错误不回；令牌文件路径能穿越。<br>都修在 `60aaa95f22b4`。判定不属实的一条（限流查得太晚）也改了 |
| E1 | 6 | 6 | 1 / 2 / 3 | **主密钥**：关闭途中改口令，写进了全零的主密钥（高）。<br>**关闭时的竞态**：`stop()` 以后才算完的解锁，把主密钥装进已经关掉的密钥库、不清零（两个角度报了同一条）；第 6 步进行中调 `quiesce()` 时不等第 6 步。<br>**清零**：早期失败时，交过来的主密钥不清零。<br>**通知**：解锁状态下口令连错 5 次没有通知。<br>都修了 |
| E2 | 15 | 15 | 1 / 6 / 8 | **路径改写**：粗筛漏掉 Windows 的非 ASCII 路径（高）。<br>**同时启动**：第二个 OpenDots 启动时，把正在进行的搬家回滚了。<br>**删多了**：失败、取消时删掉你事先建的目标目录和别人放进去的文件。<br>**落盘**：切换前不 fsync。<br>**只读目录**：有只读目录时复制失败。<br>**主密钥**：回滚和选"不是"时，留下主密钥的复制件。<br>**进度**：不算数据库。<br>**检查漏了**：项目目录在数据目录里面；原目录还有 OpenDots 在用就确认搬家。<br>都修了：`035fa6accc9d`～`0a53ea92e2f6`，共 12 个提交 |
| 网页 | 49 | 45 | 3 / 12 / 30 | **说法不对**：外部大脑的说法照 API 大脑写；维护中页的说法和实际不符；Codex 核对没过一律说"关不干净"。<br>**只读模式**：把只是看内容的控件也禁了。<br>**定时任务**：错过次数的原因写错。<br>**通知**：任务单结束不算进标题计数。<br>其中三条在 A 收尾里先修了：大脑卡片写"重试中"（`d58ae7950e50`）；核对没过按原因写、Dot 表单先写怎么修（`60aba83fcaa9`）。其余修复在 F 第三部分（`1bc18bff3d34`）：维护中页按阶段说话（`8e49dd276add`）；只读模式只禁提交命令的控件（`290b642714a1`）；错过次数说法中性（`3955e8c6210d`）；任务单结束算进标题计数（`7fc312e9e481`）；高的三条见下表 |
| 整体审查 | 7 | 5（去重后） | 1 / 2 / 2 | **代理账本没接上**（高，三个审查者都报了）。<br>**Claude 崩溃**：runner 一轮中途崩了，不重起、不恢复。<br>**不计量的 Dot**：被花费上限暂停。<br>**小程序**：认不出 Dot 的私有临时目录。<br>**一次性摘要**：暂停时不停。<br>都修了 |

A-LOCK-1 和网页的维护中页那条，审查者报的是高，复核判成中，不在下表里。高严重度的：

| # | 块 | 严重度 | 问题 | 修法 | 测试 |
| --- | --- | --- | --- | --- | --- |
| 1 | A | 高 | 压缩那一轮（存记忆，或者 Codex 自己压缩）里你暂停 Dot：Codex 不被打断，照样在采样，网页却显示已暂停 | 压缩的一步在等对方、Dot 又暂停了：不排队，马上打断，叫醒这一步，随后结束进程。压缩的每个阶段在暂停时都停下，不算失败（`af79fd408808`） | `server/src/dot/external/review-a-pause-compaction.test.ts` |
| 2 | C | 高 | Agent 的一轮在午夜或月底前开始，之后花多少都不挡 | 轮次开始的周期和现在不同时，再按开始那个周期查一次上限。到了就打断这个 Agent，哪怕周期已经过去（`4f11966ce2cc`） | `core/test/review-c-money.test.ts` |
| 3 | C | 高 | 流式响应没正常结束时，这次请求的用量丢了。包括客户端断开或打断、令牌作废、上游断开、代理停止 | 每个请求结一次账：读到 `message_start` 就有用量，任何一种结束都记，记过的不再记。状态码 300 及以上的仍然不记（`6c31ca21866c`） | `server/src/proxy/review-c-proxy.test.ts`、`review-c-usage.test.ts` |
| 4 | D | 高 | 操作档令牌能绕过派活审批：先停掉、或者归档再重开等审批的 Agent，再给它发消息，它就带着完全访问或联网跑起来了，你拒绝过也一样 | core 按请求的历史判断这次派活批准过没有（`unapprovedSpawnRequest`），没批准的重新出审批卡片（`holdUnapprovedSpawns`）。有审批在等时，令牌不能停止、归档这个 Agent（`60aaa95f22b4`） | `core/test/m5-d-review.test.ts` |
| 5 | E1 | 高 | 改口令的途中关掉服务：主密钥文件被换成包装了全零主密钥的版本，所有已存的密钥都解不开了 | 密钥库加 `settle()`：关闭时不再开始新的切换，已经在写文件的那一段等它做完。每次 await 之后都查是否已关闭，关了就报错、不写文件。写 `.next` 前核对主密钥副本的 keyId（`0346477e6d43`） | `server/src/review-e1-stop-during-change.test.ts`；`server/src/secrets/manager.test.ts` 里补的几条 |
| 6 | E2 | 高 | 搬家时，改写库里路径的粗筛用 SQLite 的 `lower()`，它只转 ASCII。Windows 路径里有非 ASCII 大写字母（如 `C:\Users\Élodie`）或者用正斜杠时，读模型里的路径没改到 | Windows 写法的旧目录改在 JS 里筛，规则和 `relocatePath` 一样（core 的 `mayContainRelocatable`）。POSIX 的照旧在 SQL 里筛（`035fa6accc9d`） | `server/src/store/review-e2-path-rewrite-win.test.ts` |
| 7 | 网页 | 高 | 任务单页看不到已经花了多少，没法和预算对照 | `GET /work-orders/:id` 多一个平台算好的 `cost`（core 的 `workOrderCostParts`），网页照花费卡显示"已花 / 预算"、进度条和分项，网页不自己求和（`a6f35c6e8120`） | `server/src/http/costs-schedules.test.ts`、`web/src/m5-f-spend.test.ts` |
| 8 | 网页 | 高 | 系统通知读不到你的通知设置：分类开关和"只显示种类"在很多页面上不生效 | 通知器按服务端的通知设置决定弹不弹，缓存里还没有设置时先去拉一次，不退回默认值（`58bc4410ab15`） | `web/src/lib/notifier.test.ts` |
| 9 | 网页 | 高 | 令牌页给 Claude Code、Codex 的命令复制下来不能直接运行：第一步的命令不存在，第二步是尖括号占位符 | `GET /api-tokens` 多一个 `mcpShim`（node 路径、小程序路径、客户端目录、平台，`server/src/cli/shim-location.ts`），网页填成本机真实路径，和 `pair` 打印的一样；"其他程序"给 Windows 也能跑的写法（`c1a4751b3a06`） | `server/src/cli/shim-location.test.ts`、`web/src/pages/settings/tokens.test.ts` |
| 10 | 整体审查 | 高 | 外部大脑的 Dot 运行时没接上代理的账本：经代理的 Claude Dot 每一轮的花费都记成空，日、月、总上限都挡不住 | `dot/external.ts` 给运行时接上代理的账本（`dotProxyLedger(deps)`），按 Dot 会话读代理记下的花费（G 第二部分的 `b8e68593be8e`） | `testkit/test/review-m5w-claude-dot-proxy-cost.test.ts`（审查者写的，`13596d893903` 收进仓库）；`server/src/dot/review-g2-proxy-ledger.test.ts` |

中、低的修法在对应的提交里。测试在：

- **A**：
  - `server/src/dot/external/review-a-*.test.ts`（pause-compaction、flush-exit、compact-pause、budget、usage、limit-timer、builtin-race、delivered-race）；
  - `server/src/dot/external/runtime-review-fixes.test.ts`；
  - `server/src/dot/review-a-handover.test.ts`；
  - `core/test/m5-a-review-fixes.test.ts`。
  - A-LOCK-1 另修在 `9d7e17b692ec`，见"偏差和已知缺口"。
- **B**：`packages/adapter-claude/test/dot.test.ts`、`packages/claude-runner/test/dot.test.ts`、`server/src/runtimes/claude-dot.test.ts`。
- **C**：
  - `core/test/review-c-money.test.ts`、`review-c-schedule.test.ts`；
  - `server/src/proxy/review-c-proxy.test.ts`、`review-c-usage.test.ts`、`review-c-pricing.test.ts`；
  - `testkit/test/review-c-mixed-price.test.ts`。
- **D**：
  - `core/test/m5-d-review.test.ts`；
  - `server/src/http/m5-d-review.test.ts`；
  - `server/src/secrets/m5-d-redact.test.ts`；
  - `server/src/cli/mcp-shim.test.ts`。
- **E1**：`server/src/review-e1-*.test.ts`（stop-during-change、quiesce-during-open、carried-key-zero、unlock、unlock-after-stop、unlock-after-stop-gate）。
- **E2**：
  - `server/src/runtime/data-dir/review-e2-*.test.ts`（crash、http、target-race、fsync、ro、project-inside、confirm-key、progress、source）；
  - `server/src/store/review-e2-path-rewrite-win.test.ts`；
  - `testkit/test/review-e2-confirm-live.test.ts`。
- **整体审查的中、低**：

  | 严重度 | 问题 | 修法 | 测试 |
  | --- | --- | --- | --- |
  | 中 | Claude 的 runner 在一轮中途崩了、你的话已确认送达：运行时不重起、不恢复，也不送"上一轮被打断"的通知。你的话标成已送达，却没人处理 | 平台重启、大脑进程退出这两种开头都按"被打断的一轮"处理，进程退出时也跑一遍；通知等确认送达时才清；反复崩溃到次数上限进 error（`af95b186b946`） | `testkit/test/review-m5w-claude-dot-crash-notice.test.ts`、`review-m5w-v6-crash-control.test.ts` |
  | 中 | 不计量的外部大脑 Dot（订阅登录的 Codex）被花费上限暂停；额度暂停到点后，又被改成按总上限暂停 | 查上限、额度到点恢复时，先看这个 Dot 计不计量（`e2bbb20f4496`） | `server/src/dot/external/review-m5w-unmetered-cap.test.ts` |
  | 低 | 小程序 `opendots-mcp` 看到自己跑在私有临时目录下就拒绝启动（免得 Agent 用上你的令牌），但认不出 Dot 大脑进程的私有临时目录 | 认 `<数据目录>/dots/<id>/codex/tmp` 和 `…/claude/tmp`（`68ea4d32da56`） | `server/src/cli/review-m5w-shim-dot-tmp.test.ts` |
  | 低 | 恢复失败接替时，一次性摘要在跑，这时暂停 Dot：短命的进程不结束，请求照发 | 一次性摘要能取消：暂停、关会话、停服务时取消，进程结束、令牌作废。Claude 和 Codex 都接上了（`0a4800871a20`、`3f6806d61af4`） | `testkit/test/review-m5w-claude-dot-oneshot-pause.test.ts`、`review-m5w-v6-oneshot-control.test.ts` |

  两个 `review-m5w-v6-*` 是核对人写的对照测试。`oneshot-control` 里有一句断言记的是修之前的样子，和最后一句矛盾，修的时候改了。

**最后的检查**（2026-11-20，main `b6147220e46c`，所有分支合入之后）：

- testkit：185 个文件，581 条通过（没有 `test.fails`）。
- 其他包：3687 条通过，23 条跳过。
- 网页：701 条通过。

真实验收以后的修复合入后（main `f9122f3e7922`）又跑了一次：testkit 191 个文件、589 条，其他包 3702 条通过、23 条跳过，网页 703 条，都通过；`pnpm typecheck`、`pnpm lint` 0 个错误。
- `pnpm typecheck`、`pnpm lint`：0 个错误。

## 迁移 009～012

四个迁移都是 S 块加的（`858d5bc82242`）。每个配一个单元测试：`server/src/db/migration-009.test.ts`～`migration-012.test.ts`。

| 迁移 | 改了什么 | 为什么 |
| --- | --- | --- |
| `009_process_owner_dot.sql` | `processes.owner_kind` 的取值加 `'dot'`。SQLite 改不了 CHECK，照 008 的办法整表重建 | 外部大脑的 Dot 每个有一个大脑进程（Codex 的 app-server、Claude 的 runner），要经进程管理器登记，归属是这个 Dot。这样重启时能按记录清掉残留的进程组 |
| `010_budget_schedules.sql` | **`agent_turns` 加四列**：`dot_id`、`work_order_id`、`cost_usd`、`cost_source`，再加两个覆盖索引。<br>**`requests` 重建**：kind 加 `'schedule_request'`。<br>**新表 `scheduled_tasks`**：带两个索引 | **花费**：Agent 的花费要算进 Dot 的日、月上限，还要算进任务单预算（spec 6.2、6.3）。汇总直接由索引给出。<br>**申请**：Dot 申请定时任务，和别的请求一样进收件箱。<br>**定时任务**：是新实体（spec 7.1） |
| `011_api_tokens.sql` | **`api_tokens`**：按令牌的哈希查，领取前哈希为空；状态是 pending、active、revoked。令牌原文从不落库。<br>**`api_token_usage`**：最后使用时间 | **令牌**：外部程序的令牌（spec 第 5 节）。<br>**最后使用时间**：不是投影出来的，所以重建读模型不会清掉它 |
| `012_platform_state.sql` | 新表 `platform_state`，两行：`vault`、`data_dir`。由 `vault.updated`、`data_dir.updated` 投影 | 启动时要先从库里读到主密钥编号，才能处理留下的 `.next`、核对主密钥（spec 9.8、9.9）。数据目录的状态也放这里。老数据目录没有这两行，第一次启动时补记 |

**投影版本 7 → 8：** 启动时按事件重建读模型。老数据补默认值：
- 大脑是 API；
- 预算跟随平台；
- 压缩由 OpenDots 发起；
- 汇报服务名是 `opendots`；
- 花费为空；
- 大脑代数为 0。

**跟着改的老场景**（`858d5bc82242`）：
- **s61**（从里程碑 1 升级）：要跑的迁移多了 009～012，新表多了两个取值核对。
- **s87**：核对的迁移版本号多了 9～12。
- **s104**（老事件）：把库降回里程碑 3 的形状时，也要撤掉 009～012 的表、列、索引和第 5 版的事件字段。

## 偏差和已知缺口

**和 m5-spec 不一致、或 spec 没写清：**

| 位置 | spec 怎么写 | 实际怎么做 |
| --- | --- | --- |
| 忘了口令（9.11） | 放弃密钥以后"照现有规则"：用到被放弃密钥的外部智能体条目进 `needs_auth` | **为什么改**：现有规则做不到，启动时的检测会把条目改回 ready。<br>**`vault.reset`**：直接把用到被放弃密钥的条目标成 `needs_auth`。<br>**检测**：报 ready 但密钥不在时，也记 `needs_auth`。<br>变成 `needs_auth` 的是这些条目，不是密钥库本身 |
| 口令连错 5 次的通知（9.10） | 错满 5 次发一条系统通知 | **锁定时**：错了不马上发，等解锁时随 `vault.unlocked` 一起发（这次启动错满 5 次才发）。<br>**解锁状态下**：验现在的口令连错 5 次（改口令、关口令、轮换时），提交新加的内部命令 `vault.passphrase_failures`，马上发。<br>它是命令，不是事件 |
| `GET /api/vault`（11.1） | 列了模式、状态、路径、参数、已错次数等 | **多三个字段**：<br>- `notice`：启动时的提示，比如"上次的切换没有完成"；<br>- `renamePending`：主密钥文件没换成；<br>- `lastUnlockFailedAttempts`：上次启动时口令错了几次。<br>**其他**：密钥库的 7 个接口都在响应里带上整个密钥库状态；回 429 时加 `Retry-After` 头 |
| 留下的 `.next`（9.2、9.8） | 按三个主密钥编号的对照表处理；拒绝读取加上 `<主密钥文件>.next` | **对照表**：照做。<br>**空的 `.next`**（写到一半就崩了）：直接删。<br>**Windows**：`.next` 存在时才加进拒绝读取 |
| 启动时有没做完的搬家（10.6） | 按搬家记录补完或回滚 | 有一种情况拒绝启动、什么都不改：记录是 copying 或 verified，而旧目录的实例锁被别的 OpenDots 占着（说明搬家正在进行）。设了自己 `OPENDOTS_DATA_DIR` 的开发实例也一样被拒 |
| 搬家失败、取消时删目标（10.3） | 删掉我们建的目标目录（只删里面有同一个 `RELOCATING.json` 的） | 只删复制写进去的东西。目标目录是你事先建好的，就留着它；别人放进去的文件也留着。复制普通文件用独占创建，不覆盖已有的 |
| 复制时跳过的（10.4） | 实例锁、`instance.json`、数据库和它的 `-wal`、`-shm`、`-journal`、`MOVED-TO.json`、`logs/` | 另外跳过 `instance.lock-journal`、`instance.lock-wal`、`instance.lock-shm` 和 `RELOCATING.json`（`copy.ts` 的顶层跳过清单 `SKIP_TOP`）。不跳的话，锁的 journal 会被复制过去，回滚时又被当成别人的文件 |
| 主密钥的复制件（10.3 第 5 步、10.6） | 没写回滚时、在确认搬家页选"不是"时，放过去的主密钥怎么办 | 删掉。但只删和原来内容一模一样、又不是同一个文件的那一份（`keys.ts` 的 `removeKeyCopy`） |
| 搬家进度（10.4） | `GET /api/data-dir` 返回已复制字节数和总字节数 | **数据库那一步**：用 `backup()` 复制时进度不动，备份完一次加上（没接 `backup()` 的进度回调）。库大时，这一步看起来像卡住。<br>**其他文件**：照常有进度 |
| 暂停时点"现在压缩"（2.13、2.14；m3-spec 7.7） | 没写外部大脑怎么办 | **外部大脑**：要等恢复以后才做，因为暂停时大脑进程不能跑。<br>**API 大脑**：照 m3-spec 7.7，暂停期间照做。<br>两种大脑不一样 |
| 换大脑的接替被拒之后（2.1、2.12） | 没写 | **API 大脑**：接替被拒，或者这次启动已经发起过接替，就照常在旧的 API 会话上投递。<br>**外部大脑**：会话的大脑和 Dot 的大脑不一致时，一律不投递。<br>两边不对称 |
| 额度暂停后自动恢复（2.14） | 到重置时间自动恢复 | 同一个重置时间第二次暂停时，原来的命令编号已经用过，就另起编号 `…:again:<时间>`，最早 60 秒后再提交。60 秒是实现时定的 |
| 被截停的轮次（2.4、2.12、13.1） | 2.12 说代理挡住的那一轮"记 `budget`"；但 13.1 里 `dot.turn.record` 的错误类型只有 retry_exhausted、context_overflow、aborted、other 四种，没有 budget | 因花费上限或账号额度结束的轮次，包括存记忆那一轮，错误类型（errorKind）记成 `aborted`，原因写在错误信息里。花费照常记 |
| 一次性摘要的花费（6.2） | 每一笔花费都记 | 只在"经代理估算"（`proxy_estimate`）时记。另外两种来源时，摘要那一次的花费不记：Codex 用 API 密钥时按 token 估算（`token_estimate`）；智能体自己报（`agent_reported`）。恢复失败时用短命进程做的摘要也一样 |
| 一次性摘要在哪里跑（2.12、3.9） | 3.9 原来写"在同一个 app-server 里开临时线程" | 恢复失败时没有开着的会话，所以 Claude 起一个短命的 runner，Codex 起一个短命的 app-server，开临时线程做（B 第二段、A 收尾；2.12、3.9、12.4 已补）。Codex 这条路没在真的 Codex 0.169.0 上跑过，留给真实验收 |
| Claude 的花费到上限（4.11、6.5） | 代理回专用错误，驱动报 `budget`，打断、暂停 | 收到 402 后，CLI 自己结束这一轮，平台没有另外的打断动作；随后照常暂停 |
| 经代理的会话花费（6.2、6.8） | 没写一个会话里混了有价、没价的请求怎么办 | 按查得到单价的那部分算，和 Agent 一样（C 块审查 C-MONEY-3）。`runtime.ts` 里的注释还写着"有没定价的请求返回 null"，要改 |
| 中断后补说明（2.10、2.14） | 补说明（告诉 Dot 哪些操作已经做了、它却没看到结果）放在下一批的第一项；大脑进程意外退出后重起并恢复 | **大脑进程意外退出**：只剩补说明、没有别的投递时，退避重起后单独开一轮，只带补说明（不然重起了也没事做）。<br>**OpenDots 重启**：不这样，补说明照样随下一批。<br>这和定时任务无关 |
| 找 Dot 自己提交的命令（2.10） | 查 `actor=dot`、命令编号前缀是本会话的命令 | 回执表不记谁提交的，只按命令编号的前缀 `cmd:dot:<会话>:` 认，用范围查询 |
| 固定开销 `baseOverheadTokens`（2.2、2.11） | 是会话字段，取本会话第一条真实读数减去当时的估算 | 作为 `dot.session.bind` 命令的可选字段写进去。一个会话只认第一次的值，重发、晚到的都不改 |
| 退路模式的勾选（3.3、D-308） | 每个 Dot 要你勾"我知道它可能执行只读命令"，才能在 Codex 自带工具关不干净时照样用 Codex（退路模式） | **取消勾选**：总是允许，不再核对条目；正在跑的退路模式会话会被关掉。<br>**退路模式下 Codex 用了自带工具**：只记录，不打断、不暂停，也不发通知 |
| 退路收紧（3.3、D-308、D-287） | D-308：退路只针对"自带工具关不干净"。D-287：核对不过或没核对过，就不能选 Codex | **A 收尾改了**：核对结论加了"没过的原因"，分五种（多出了自带工具、Dot 的工具不对、提供方没生效、权限配置不对、没跑成）。<br>**现在**：只有"多出了自带工具"能勾退路放行；其余四种都不能，要先改配置、重新核对。<br>**以前**：只要没通过，勾了就放行，比两条决定宽。<br>**旧的结论**：没有原因字段，按"多出了自带工具"对待。<br>spec 3.3 已补 |
| 重新核对（3.3） | 按你的配置、Dot 实际的模型核对 | 单独的接口 `POST /runtimes/:id/dot-tool-check`，只有网页能调。按各个 Codex 大脑的 Dot 实际用的模型逐个核对，但条目只存一份结论：有没过的，就存没过的那份（3.3 已补） |
| 运行中发现自带工具（2.16、3.3；A-LOCK-1） | 运行中出现自带工具的条目，就打断、暂停 | **为什么改**：Codex 0.169.0 上，代码模式的 exec（模型目录被后端盖过时才有）不出任何条目，原来的办法看不到。<br>**现在的办法**：驱动按采样边界推断（`UnseenToolDetector`，`9d7e17b692ec`）。一轮里一次采样既没有文字、也没有调 Dot 的工具，后面又采样了一次，就当它用了看不见的自带工具。<br>**会误报**：比如模型调了一个不存在的工具，Codex 回"不支持"后重新采样，和真的 exec 分不出来。<br>**会漏报**：同一次采样里先说话再调 exec；中间夹着插话或重试；上游不给用量；调用之后的请求失败了。<br>**说法**：A 收尾改成照实写（`d1f60176f9b8`）。对话里的平台说明写"可能是自带工具真的执行了，也可能是模型试了一个不存在的工具"；通知不再说"没关干净"；大脑卡片写明会多报也会漏报。打断和暂停照旧。spec 2.9、2.16、3.3 已补 |
| Codex 的用户级 `AGENTS.md`（2.7、2.16、3.2；A-LOCK-2） | 没提 | **问题**：Codex 每一轮都会读 `<CODEX_HOME>/AGENTS.override.md` 或 `AGENTS.md`，塞给 Dot，0.169.0 没有开关关掉它。<br>**你的选择**：提醒并让 Dot 忽略，记成 D-314（`f645bd4f1621`）。<br>**做法**：OpenDots 不改、不挪这个文件。Codex 大脑的系统提示词加一句固定的话，让 Dot 别照着做；大脑卡片和 Dot 表单写出文件路径，标"只靠提示词"。spec 2.7、2.16、3.2 已改 |
| Codex Agent 的花费来源（2.15、6.1） | 登录方式先看提供方，`account/read` 带超时 | **看什么**：看线程响应里的 `modelProvider`，不调 `config/read`。不是 openai 的记 `unknown_auth`；是 openai 的再调 `account/read`。<br>**花费**：每次采样的用量随事件报上来，按单价算 token 估算。<br>**缺口**：每次采样的用量只在内存里，平台重启时，那一轮重启前的部分不计（2.15 已补） |
| 重启打断的通知（4.10） | 进行中的那一轮：已经确认送达的不重发，恢复后送一条"上一轮被重启打断，请接着处理" | **范围**：只对 Claude 大脑；平台重启和大脑进程退出两种都送（后者是整体审查后加的）。<br>**判法**：这一轮开始以后记下过你的消息（消息时间不早于这一轮的开始时间），就算有被打断的输入。同一毫秒里可能多送一次。<br>**清掉的时机**：通知等确认送达才清 |
| 补发和开头内容（2.7、4.8） | 列了补发和开头内容里有什么 | 多一条平台说明（`platform_notice`） |
| 搬家时 Codex 换 cwd（10.5） | 恢复前先退订旧线程，再用新的 cwd 恢复 | 搬家时进程都停了，走不到"先退订"这一步 |
| 搬家后 Claude Dot 的接替（10.3 第 1 步） | 确认页写"Claude 上的 Dot 会新开会话接替" | 不是搬完就接替：下次收到消息、恢复失败时才接替 |
| 搬家后在跑的 Agent（10.3 第 1 步；design 第 542 行） | 确认页写"它们会停下，搬完接着跑" | **实际**：照 design 第 542 行"OpenDots 重启"的语义：Agent 记为已中断，通知 Dot，由 Dot 用 `agent_send` 让它接着做，不会自己续跑（场景 155）。<br>**文案**：确认页那句已改成照实说（`a98be3132768`） |
| 外部程序的 OpenAPI（11.1） | OpenAPI 加 `bearerAuth` 安全方案，每个路由标档位 | 没加。OpenAPI 里只有网页会话的 cookie 一种认证 |
| `/mcp` 的响应头（5.8） | 照 API 的 CSP | 给的是网页的 CSP（`PAGE_CSP`）：认 API 路径时只认 `/api` 开头的 |
| 标题计数（8.4） | 待处理请求数 + "需要注意的"未读通知数，没列哪些算 | 只是告诉你一声、不用你做什么的通知不算（`notifier.ts` 的 `INFORMATIONAL_KINDS`）：<br>- 重启摘要、驱动版本；<br>- 预算恢复、Agent 更新、你的资料改了；<br>- 令牌被领取、任务单结束。<br>网页审查认为任务单结束也该算，已改：任务单完成或失败的通知算进标题计数和角标（`7fc312e9e481`）；令牌被领取也算进去了（`31f381aeb57f`）。Agent 更新还算"只是告知" |

**已知缺口（都不影响主流程，下一次改时再看）：**

- **Agent 自报费用的恢复（rc.1 后更新）。** Claude 和 ACP 已将轮次的自报起点和最新有效读数落盘，重启时只补记有证据的差额。中断或失败时标注可能不完整。旧记录、未上报的费用和 Codex Agent 内存中的逐次采样无法据此补算。下文两条记录原行为。
  - 这种花费按每轮的累计差值算，一轮开始时的累计值只记在内存里。
  - OpenDots 在一轮中途重启，这一轮的花费就不记。
  - CLI 崩溃时没有最后一次报告，也记不到。
- **后续已补专业 Dot 归档。** 在「设置 → Dot」确认归档，`dot.archive` 会结束会话，调用 `onDotDeleted` 撤销定时任务和待批申请。归档前须处理未完成的工作和请求，等用户消息、Agent 交接说明送达。正在排队或执行的合并会阻止归档。缺少沙箱时待批的「不跑检查直接合并」申请随归档撤销，分支和受阻的合并记录保留。总 Dot 不能归档。归档不可恢复，保留历史和费用，可从历史会话进入记忆页。归档记忆仍可删除，不能新建、修改或撤销。删除保留写入历史，清理其中的敏感内容请用「设置 → 清除泄露」。
  - 场景 147 的归档部分见 `core/test/m5-c-schedule.test.ts`，网页权限和历史读取见 `server/src/http/m5-d-auth.test.ts`。
- **场景 143 的一部分只在 core 里测了。** 管理档令牌直接建定时任务、触发时带"经外部程序"（`via_client`）这一段，只在 `core/test/m5-c-schedule.test.ts` 里测。
- **没有老会话的场景。** 老会话用工具集第 4 版，没有 `schedule_request`，spec 场景 147 要求测，但没有场景。
- **配对码只在当前标签页的内存里。** 刷新或关掉页面就没了，要重新生成。
- **网页会话名字是"浏览器 N"。**
  - 会话列表里按顺序叫"浏览器 1""浏览器 2"，只多一个"当前"标记，另有建立、最后使用、过期的时间。
  - 看不出是哪台机器、哪个浏览器。
  - 序号按列表排，吊销一个以后后面的会变。
- **几处网页类型不在 contracts 里。** 花费、数据目录、Dot 大脑、令牌、定时任务、密钥库这几个接口的响应类型，是从服务端复制到 `web/src/api/` 的。服务端改了，网页不会报错。
- **任务单的期限在网页上设不了。**
  - 没有改期限的命令：`work_order.update` 不带 `deadline`。
  - `work_order.create` 没有网页路由。
  - 填"多长时间"的 `DeadlineField` 写好了，但没放到任何页面上。
- **Claude 直接用密钥时，一次性摘要的花费没报上来。** 驱动的 `summarize()` 只返回文字（`adapter-claude/src/dot.ts`）。
- **场景都齐了，有几处是变通着测的。** spec 第 12.4 节的场景 108～159 都有了；A 收尾另加了 114d；不再有标 `test.fails` 的场景。变通的几处：
  - **场景 141**：专员没有改预算的工具，所以直接以 Dot 的身份发命令，测它被拒。
  - **场景 157**：线程配置是把平台生成线程参数的函数，套在假 Codex 收到的输入上核对的。
  - **场景 156**：假 runner 默认按会话编号存对话记录，这个场景用一个辅助函数模拟"按工作目录存"。
  - **场景 129**：没核对 Dot 撞上额度时，会不会把 Claude 的账号标成受限。
- **几处说明文字过时了。**
  - `server/src/dot/external/runtime.ts` 里，代理账本那两行注释还写着"C 块还没合并时不给""有没定价的请求返回 null"。
  - 网页 `zh.ts` 里两个旧键（`brainText.reason.toolCheckFailed`、`needsAck`）已经不用了，还没删。
- **插话可能一直留在"在途"。** 插话在这一轮结束后才被接受、又一直没收到送达确认时，那一批会留在"在途"，直到下一轮结束或者会话关掉。这是 A 块执行者报告的，没有专门的测试。
- **D-278 还有一处待你确认。** 快捷键里新加的动作有哪些，以及它们默认不设键，`decisions.md` 里还标着"待你确认"。这是里程碑 4 之后的决定，不属于这次的 D-279～D-313。

**小的偏差（都照实现写，不影响用法）：**

- **令牌和小程序**：
  - 过期的令牌每 1 秒扫一次，spec 写的是每分钟。
  - 经 MCP 的 `agent_create` 默认只读。
  - 配对码错回 403。
  - 格式错的请求也占限流名额。
  - 除了 `/dots/:id/brain`，里程碑 5 的读接口要什么令牌档位，写在 `server/src/http/auth.ts` 的 `EXTRA_RULES` 里，不在 contracts 的路由表里。
- **密钥库**：
  - 切换期间写密钥回 409。
  - 口令超过 4096 字节回 400。
  - Argon2 稳定性那一条核对（V38）没做。
- **搬家**：设了 `OPENDOTS_DATA_DIR` 时，搬完以后来源仍算环境变量。
- **网页**：
  - 标签页图标上的红点用 SVG 的 `data:` 图，spec 写的是 canvas。
  - 拒绝定时任务申请时，只有网页要求写理由。
  - `/agents/:id/model-usage` 不带花费。
- **Claude**：`checkText`、`preserveInstructions` 写死在 adapter-claude 里。
- **Claude Agent 的消息**：前面带"【用户】"，里程碑 4 就这样。

**老场景跟着改的：**

- **假 runner 的单测**（`97eba4f5eea8`）：B 第二段起，Dot 主动压缩时驱动会推一条压缩标记，这条单测漏改了，全量测试时发现。
- **场景 57**（`9fab73db491d`）：到上限的通知改成 `budget_reached`。C 块改了通知，漏改了这个老场景。
- **场景 21**（`b6756ad147b0`）：S 块起，Dot 的开头内容变成约 11000 token，原来第一段就超了。改成按实际长度重新定两段的长度。
- **C 块合并前**（`615112d265c2`）：按 spec 改的断言：
  - Agent 的花费算进 Dot；
  - 暂停带周期；
  - 到上限发 `budget_reached`。

  涉及 s63、s67、m2-d-info、m2-info-daily-cap、dot/daily-cost、store/day-cost。
- **S 块**：改了 s61、s87、s104（见"迁移"）。也改了里程碑 3 的验收脚本：
  - Dot 的 `model` 现在可以为空（外部大脑没有 API 模型），写法跟着改。
  - 它的空跑测试不再要求小窗口正好是 60k，改成不小于 60k、而且是 1 万的整数倍。原因是工具集第 5 版的提示词变长了，自动选的窗口跟着变。

## 真实验收

2026-11-20 你同意后跑的（m5-spec 12.5）。你同意的范围：
- Codex 大脑用你 `~/.codex` 的登录、花 ChatGPT 订阅额度；
- DeepSeek 跑 dsh 两小轮，不到 1 美元；
- 外部程序令牌让 `codex` 真的调一次工具；
- Claude 大脑不提供密钥，标注没有验收。

| 项 | 结果 |
| --- | --- |
| 花费、密钥库、搬家、外部程序令牌（`real-m5-spend.ts`） | 真跑过。97 项：和 Codex 无关的全部通过；7 项没过，都是因为 Codex 连不上 ChatGPT |
| Codex 大脑（`real-m5-codex-dot.ts`） | **没有用真模型验收过。** 开发环境当时的网络访问不了 ChatGPT 和 OpenAI：`chatgpt.com`、`api.openai.com` 直连和经本机代理都超时，DeepSeek 是通的。你选了标注没有验收。脚本只干跑过（真的 codex 对着假接口，断网） |
| Claude 大脑 | **没有用真模型验收过：** 没有 Anthropic 的 API 密钥 |
| 系统通知 | 没在浏览器里实测：这台机器只有 Chrome，没有 Firefox，也没装 Playwright。只有网页的单元测试 |
| Windows 上的核对（17.3 的 V42、V43） | 没做，要 Windows 机器 |

### 花费、密钥库、搬家、外部程序令牌

`OPENDOTS_E2E_REAL_M5_SPEND=1 OPENDOTS_E2E_M5_CODEX_THREAD_TURN=1 node packages/testkit/e2e/real-m5-spend.ts`，用时 492 秒，花费 $0.0032。

- **花费（V46）：**
  - dsh 用 DeepSeek-V4.1-Flash，经平台的代理。
  - 代理记下的 `message.model` 是 `deepseek-flash`，对上了目录里的 `catalog:deepseek/deepseek-flash`。这就是 V46 的答案：真的 DeepSeek 回的模型名在目录里。
  - 两小轮共 6 次请求：输入 7871、输出 499、缓存读 32640 个 token。花费记录落了库，来源是代理估算，合计和代理记的一样。
- **密钥库**（真实的默认参数：Argon2id，64 MiB、3 遍、并行 4）：
  - 切到口令模式 320 毫秒；
  - 锁着启动 279 毫秒，命令回 423；
  - 错口令 419 毫秒，回 403；
  - 解锁 480 毫秒，解锁到关口打开 586 毫秒；
  - 解锁后密钥还解得开，花费记录还在。
- **搬家**（真的 git）：
  - 搬了 1091 毫秒，阶段从 quiescing 到 verifying；新目录上启动用了 1257 毫秒，端口不变，交过来的主密钥直接解锁。
  - 工作区路径改写了，`git worktree list` 是新位置，旧副本的 `.git` 改了名。
  - dsh 在新目录接着做完了一步。它收到的接续说明里有原来的简报、最近一次汇报和"旧路径已停用，不要在那里用 git"，我看过，够用。
  - Codex 线程（直接用驱动开，用你的 `~/.codex`）：`thread/start` 成功；先做一小轮这一步 120 秒超时，因为连不上 ChatGPT；搬家后 `thread/resume` 换了新的 cwd，还是同一个线程，成功了。
- **外部程序令牌（V48）：**
  - `pair` 打印的命令和令牌页上的一字不差，令牌文件权限 0600。
  - `codex mcp list` 列出了这个服务。配置只用命令行的 `-c` 临时加，没改你的文件。
  - `codex exec` 失败了：一直报 "workspace routing discovery timed out"，连不上 ChatGPT。所以 Codex 经小程序调工具、测试 Dot 收到那句话这几项没验证到。
  - `claude` 用 0 核对时留下的 SDK 自带程序（2.1.326），HOME 和配置目录都是临时的：`mcp add`、`mcp list` 连上了 OpenDots。没调模型，所以列不出工具名，这一项记为没跑。
- **你的 `~/.codex`：**
  - `config.toml` 没有被改。
  - `sessions/2026/11/20/` 下多了一个对话记录，是上面那个线程的。
  - 顶层多了几个 sqlite 的 `-shm`、`-wal` 文件，是 Codex 自己开库留下的。
- **去秘密：** 扫了 99 个文件（报告、日志、两个数据目录、临时 HOME），没有密钥、令牌原文或像 JWT 的字符串。主密钥跑完就删了。

### Codex 大脑的脚本（只干跑过）

`OPENDOTS_E2E_DRY=1 node packages/testkit/e2e/real-m5-codex-dot.ts`：
- 用真的 codex 0.169.0，对着本机的假 Responses 服务；
- 在 `unshare -rn` 断网的命名空间里跑，CODEX_HOME 是临时的，不调模型。

最后一次干跑（上面的修复以后，322 秒）：111 项通过。没过的 5 项：
- 第 2 项 4 条：Codex Agent 的汇报没送到专员。原因在干跑的假模型：Agent 用 Codex 自带的模型目录（gpt-6.x 是代码模式，`submit_report` 要先搜工具），假模型没写这条路；真模型会自己搜。Dot 这边派单、接单、Agent 只读都过了。
- 第 9 项 1 条软检查：Dot 自己收到的额度推送不进额度快照（见下面的已知缺口）。

12.5 的 9 项和 V44 都写成了检查。要人判断的（摘要质量等），原文放在报告的 review 字段里。真跑预计 Dot 25～35 轮、60～100 次模型请求、30～50 分钟，全走 ChatGPT 订阅额度。网络好了以后：

`OPENDOTS_E2E_REAL_M5_CODEX=1 node packages/testkit/e2e/real-m5-codex-dot.ts`

### 验收中发现的产品问题

- **全新的数据目录里没有 `<数据目录>/tmp`。** `codex debug models --bundled` 用它当工作目录，起进程报 ENOENT，结果核对 Codex 自带工具跑不成，建不了 Codex Dot，真用户也会碰上。已修：`ensurePaths` 一并建好这个目录，权限 0700（`a3e50639b46a`，`server/src/runtime/basics.test.ts`）。
- **建了 `tmp` 以后，场景测试在后台跑了真的 `codex`。** 假 Codex 一探测到 Codex 条目就绪，平台就在后台核对 Dot 的自带工具；以前这一步因为没有 `tmp` 起不来，修了以后真的跑起来了：
  - 用的是 PATH 里真的 `codex`，把真的 `~/.codex/config.toml` 复制到临时目录（不复制 `auth.json`，没有登录，调不了模型）；
  - 2026-11-20 中午到下午的几次测试里跑了约 567 次，你的 `config.toml` 没被改（前后哈希一样）。
  - 已修（`100868c03a44`）：testkit 加 `noRealCodexBrain()`，场景默认用它，测 Codex 大脑的场景自己传假的；m2～m4 的干跑脚本也换了。
  - 顺着这条路修了两个真的进程泄漏：核对被中止或超时时，之后才交回来的 app-server 没人结束；核对生成模型目录期间平台停了，等完还会接着起 app-server。各有单测，`harness-no-orphans` 加了一条崩溃后按记录清理检测进程的场景。
  - 降级到 M1、M2 的测试库只搬那时就有的进程主人（`M1_PROCESS_FILTER`）。
- **手动覆盖的窗口不生效。** 只改 `brain.contextWindow` 时不接替（这是对的），但会话里存的大脑快照没改，开会话和算上限都用快照，所以要等下一次接替才生效。这不符合 2.11（"窗口优先用 `brain.contextWindow`"）。已修（`a776e243b6a7`）：
  - core 的 `windowOverrideOf`：会话和 Dot 现在的大脑只差窗口时，用 Dot 现在的窗口；触发点、硬线、Dot 列表、大脑卡片都跟着变。
  - 驱动加能力 `appliesContextWindow`。Codex 是 true：下一轮开始前、没有在途的批和在跑的工具时，用新配置恢复同一个线程，`model_auto_compact_token_limit` 跟着变。Claude 是 false：CLI 用自己的阈值，覆盖只影响 OpenDots 自己的触发点。
  - 2.11 加了实现注。测试：`testkit/test/review-m5w-codex-window-override.test.ts`（拿修之前的代码跑会失败）和 core、server 的单测。
  - 这次修复做了一次对抗审查（两个审查者、每条独立核对）：报 6 条，属实 4 条（中 3、低 1），1 条重复，1 条驳回。都由原执行者修了（`494208245a10`），审查者的测试收进仓库、已变绿：
    - 去掉覆盖时，Codex 会话里按旧覆盖换算的阈值一直不清，8～9 万就压缩（`review-m5w-codex-window-override-stale-limit`、`review-lens-window-remove-stale-limit`）；
    - 一轮进行中调大覆盖，这一轮结束时还按旧阈值，多一次不存记忆的紧急压缩（同一文件第 2 条）；
    - 先只改窗口、再换模型，旧会话存记忆和做摘要时覆盖被悄悄撤掉（`review-lens-window-handover-snapshot`）；
    - 覆盖调到当前读数以下时，没先做 OpenDots 自己的压缩（先存记忆）就重开（`review-lens-window-lowered-below-reading`）。
- **同一轮里压缩以后反复补发。** 干跑里，窗口改得只比当时的上下文大一点：Codex 压缩会保留用户消息，压完仍在阈值之上；平台每次压缩后都插话补发，Codex 采样完又压缩，循环约 30 次，直到失控保护暂停 Dot。已修（`494208245a10`）：同一轮里插话补发最多一次，之后再压缩就随下一轮的输入补发（3.9 实现注）。顺带修了新开一轮的轮次号多算一轮（turn.started 先于 deliver 返回时），补发会记到下一轮名下。场景 `review-m5w-codex-window-then-model` 和运行时单测。
- **网页没写"没有用真模型验收过"。** 第 16 节第 22 题要求网页和交接文档都写明，网页上漏了。已修（`eefdfb128e3e`）：Dot 表单选 Codex 或 Claude 时、大脑卡片上，都写"这个大脑还没有用真模型验收过：只用模拟的程序测过，真用起来可能遇到还没发现的问题"。
- **场景测试的环境用的是真的 HOME。** 已修（`307443d8d28d`）：测试不再读写你真的主目录。
  - **原来的问题**：场景给平台的 `hostEnv` 是真的 `HOME=/root`，平台里好几处还直接用 `os.homedir()`。于是：
    - 检查命令、工作区初始化（s01、s09、s12、s14～s16、s18、s19、s24、s26、s30 等）跑的真 `codex sandbox` 读你的 `~/.codex/config.toml`（放一个坏的 config.toml 它就报 TOML 错），还往 `~/.codex/tmp/arg0-linux/` 写辅助程序；
    - 平台的单测 `workspace/checks.test.ts`、`sandbox.test.ts`、`sandbox-probe.test.ts` 直接拿 `process.env` 当 `hostEnv`，同样读写你的 `~/.codex`；
    - 平台的 git 读你的 `~/.gitconfig`；
    - 拒绝读取清单要列出 `~/.codex` 顶层的 sqlite 库，会读这个目录；
    - Codex 大脑的 `codexHome()` 没设时退回 `os.homedir()/.codex`，这是 `dotToolCheck` 复制 config.toml 的来处（场景靠 `noRealCodexBrain` 才没走到）。
  - **改法**：
    - 场景的主目录是 `<临时根目录>/home`（`Scenario.hostEnv`），重启不变。`Scenario.create` 遇到 HOME、CODEX_HOME、XDG_CONFIG_HOME、git 全局配置指到真主目录的 `hostEnv` 直接报错；
    - 平台的主目录一律从 `hostEnv` 取（`hostHomeDir`，app.ts 和 codex-brain.ts）。正式运行时 `hostEnv` 就是 `process.env`，结果和 `os.homedir()` 一样；
    - testkit 自己跑的 git、假 Codex 和假 runner 的子进程用一个进程级的临时主目录（`test-home.ts`），git 不读全局、系统配置；
    - 根目录 `vitest.config.ts` 加了 setupFiles：每个测试进程开跑前把 HOME 换成临时目录，去掉指到真主目录的 XDG_*、CODEX_HOME、CLAUDE_CONFIG_DIR、git 全局配置。直接继承 `process.env` 的单测和子进程也就碰不到真主目录；
    - TMPDIR 也换：测试进程的 TMPDIR 是和临时主目录并列的另一个临时目录，场景的是 `<临时根目录>/tmp`。主目录要是在 codex 认的临时目录里面（TMPDIR，没设是 /tmp），codex 不在 CODEX_HOME 下建辅助程序，输出里多一行 `WARNING: proceeding, even though we could not create PATH aliases`。这样会和真用时不一样，`checks.test.ts` 比对检查输出的那条就会失败；
    - 干跑：m2 的干跑原来用真的 HOME，改成临时目录；m5 花费的干跑原来会在后台跑真的 Codex 大脑 `dotToolCheck`，现在也用 `noRealCodexBrain`。
  - **真的 `codex sandbox` 保留**：用 strace 核对过，它不连网（没有 inet 的 connect），不调模型，只读写 `$HOME/.codex`。s18 要验证的是真沙箱拦得住（拒绝读取、断网），换成假的就测不到了。现在它拿到的是临时 HOME。
  - **`gpg failed to sign` 那一行**：不是真的 git 配置（你的 `~/.gitconfig` 里没有 gpgsign）。是 s29 的对照步骤故意在测试仓库里配了 `commit.gpgsign=true` 和一个假的 gpg，确认不加固的 git 会执行它。testkit 的 `git()` 现在把标准错误收进错误信息，不再打到输出里。
  - **守卫**：`testkit/test/harness-home-isolation.test.ts`，查这几件事：
    - 测试进程和 testkit 的 git 环境不指到真主目录；
    - 守卫自己认得出 HOME、CODEX_HOME、XDG_CONFIG_HOME、GIT_CONFIG_GLOBAL、CLAUDE_CONFIG_DIR 指到真主目录，也认得出没给 HOME；
    - 场景的 `hostEnv` 指到真主目录时 `Scenario.create` 报错；
    - Codex 大脑按场景主目录找 `.codex`；
    - 真 `codex sandbox` 里的初始化命令看到的是场景的 HOME；
    - 拒绝读取清单没有真主目录下的路径；
    - 检查点提交的身份来自场景主目录的 `.gitconfig`。

    拿改之前的平台代码跑，Codex 大脑和拒绝读取那两条失败；拿真 HOME 的场景跑，场景那几条全失败。
  - **全量核对**：在私有挂载命名空间里，把 `/root` 换成放了"金丝雀"文件的 tmpfs（每次读都更新访问时间）。金丝雀有坏的 `~/.codex/config.toml`、`auth.json`，开了 gpgsign、用户名是 REAL-HOME-CANARY 的 `~/.gitconfig`，还有 `~/.config/git/`、`~/.claude/settings.json`、`~/.ssh/`。在里面跑了：
    - 全量 testkit：192 个文件、600 条通过；
    - `pnpm test` 剩下的部分（server、core、contracts、三个 adapter、claude-runner、testkit/src）：314 个文件、3722 条通过、23 条跳过；
    - 干跑：m2、m3、m4、m5 花费（设了 `OPENDOTS_E2E_M5_NO_CODEX=1`，不跑那一次对着假模型的 `codex exec`）都通过；m5 Codex 大脑和上一次干跑一样，111 项通过，没过的还是上面那 4 项和 1 项软检查。

    跑完 `/root` 下的金丝雀一个都没被读过、改过。唯一新建的是 `~/.local/share/vitest/.vitest-secret-token`：这是 vitest 主进程自己在 setupFiles 之前写的（它的 API 令牌，按 XDG_DATA_HOME 或 `~/.local/share` 放），不是测试写的，干跑没有它。`pnpm typecheck`、`pnpm lint` 0 个错误。网页的测试（`packages/web`，不在 `pnpm test` 里）没改，没重跑。
  - **还会用真 `~/.codex` 的**：只有真验收（不是干跑）的 `real-m5-codex-dot.ts` 和 `real-m5-spend.ts`，它们要用你的 Codex 登录，是有意的，跑之前要你同意。
- **Codex Dot 额度快照（rc.1 后更新）。** 当前会话的额度推送已写入绑定账号的快照，原有到限通知仍保留。下列两点记录此前的验收结果。
  - spec 只要求 Dot 收到到上限的推送时报 `limit.reached`，这个做了。
  - 但额度百分比只来自 Codex Agent 的推送，所以只用 Codex Dot、不跑 Agent 时，花费页上看不到额度百分比。
- **codex 0.169.0 说 `[features].web_search_request` 已废弃。** Dot 线程下发这个开关时，Codex 推一条 deprecationNotice。已改（`494208245a10`，3.3 实现注）：不再下发它，联网搜索由 `web_search = "disabled"` 关，强制关的特性变成 25 个。用离线的真 codex 0.169.0 核对过：`codex debug models --bundled` 列的 12 个模型 `dotToolCheck` 都通过，只剩 Dot 的工具和 3 个 MCP 资源工具；你在 config.toml 里打开它也不会多出工具（不加工具的已知名单现在 189 个）。
- **`codex exec` 下标了 destructive 的工具可能被自动拒绝：**
  - 涉及的是 `opendots_agent_control` 和 `opendots_work_order_cancel`。
  - 这是按 m5-checks V13 和工具的标注推断的，没测。
  - 令牌页要不要提示一句，等你定。
