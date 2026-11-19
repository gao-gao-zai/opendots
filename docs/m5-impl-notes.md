# 里程碑 5 实现笔记（草稿）

这份笔记记录写代码时对 `m5-spec.md`（v0.4）的补充和细化，包括三类细节：spec 没写到的、写得和代码对不上的、实现时必须定下来的。

决定的编号：
- 写 spec 时定的决定是 `decisions.md` 的 D-279～D-309。
- "0 核对"之后改了设计的四处，记成 D-310～D-313，你都确认了。
- 写代码时没有再加新的决定。

现在写到 main 的 `c8ce9b8`。

已合入 main 的块：
- S：骨架。
- A：外部大脑的公共层和 Codex。
- B 第一段：Claude 的 runner 和驱动。
- C：花费、预算、定时任务。
- D：外部程序令牌和 MCP 适配层。
- E1：密钥库的口令模式。
- E2：数据目录搬家。
- F：网页。

还在做、后面补的，文中标"（待补）"：
- **B 第二段**：Claude 大脑接进 app，场景 122～127、129。
- **A 收尾**：A 块审查留下的工具锁定问题，和几处说明文字。
- **G 块**：跨块场景，然后整套 testkit 跑一遍。
- **网页对照 design 的修复**：检查出的问题还没修完。

真实模型验收还没做。

## 做了什么、代码在哪里

块的划分照 spec 第 14 节。E 块拆成两段做：E1 是密钥库，E2 是数据目录。E1 先合进 E2，再一起合入 main（`628a508`）。

下表的 `server/`、`core/`、`web/`、`testkit/` 都在 `packages/` 下。

| 块 | 内容 | 位置 |
| --- | --- | --- |
| 0 核对 | 在本机核对 spec 第 17.1 节列的行为。用真的 Codex 0.169.0、Claude Agent SDK 0.3.326（CLI 2.1.326）、dsh 0.2.2-rc.1，对着假的模型接口跑。跑在断网的网络命名空间里，不调模型。改了设计的四处记成 D-310～D-313 | `docs/spikes/m5-checks.md`；脚本在 `packages/testkit/e2e/m5-checks/`（`codex/`、`claude/`） |
| S（骨架） | contracts 的全部新类型：大脑、令牌、定时任务、密钥库和数据目录的状态、花费、预算、新命令和事件、路由的令牌档位。另有：工具集第 5 版；迁移 009～012；投影版本 8；平台服务改名；脱敏器认令牌；拒绝读取加上 Dot 的目录和 Codex 的会话记录；各块的占位（core 的处理函数、`app.ts` 的工厂函数、空路由）；testkit 的假对象外壳 | `packages/contracts/src/`（`dot-brain.ts`、`abs-path.ts` 等）；`server/src/db/migrations/009`～`012`；`server/src/store/projector.ts`、`tables.ts`；`server/src/wiring.ts`；`server/src/secrets/redact.ts`；`server/src/runtime/env.ts`；`testkit/src/fake-responses.ts`、`mcp-client.ts` |
| A（公共层 + Codex） | **外部大脑的 Dot 运行时**：批和插话、送达、对话记录、用量、主动压缩和两层兜底、重启、额度暂停和自动恢复、失控保护。<br>**Dot 的本地 MCP 服务。**<br>**工具执行**：从 API 大脑里抽出来，两边共用。<br>**Codex 的 Dot 驱动**：线程参数、模型目录、工具核对 `dotToolCheck`（核对 Codex 自带的工具关干净没有）、登录方式和花费来源。<br>**core**：Dot 的大脑字段、会话字段、换大脑的接替。<br>**接口**：`GET /dots/:id/brain`。<br>**场景**：108～121、159 | `server/src/dot/external/`（`runtime.ts`、`usage.ts`、`content.ts`、`missed.ts`、`limit-timer.ts`）；`server/src/dot/`（`external.ts`、`codex-brain.ts`、`tool-dispatch.ts`、`prompt.ts`、`manager.ts`、`brain-hooks.ts`）；`server/src/mcp/dot-server.ts`；`server/src/http/dot-brain.ts`；`server/src/runtimes/codex-dot-check.ts`；`packages/adapter-codex/src/`（`dot-driver.ts`、`dot-config.ts`、`dot-catalog.ts`、`cost-source.ts`）；`core/src/handlers/{dot,compaction,dotmail-deliver}.ts`；`testkit/src/fake-codex.ts` |
| B 第一段（Claude） | **runner 协议第 2 版**：Dot 模式的会话、钩子、压缩后补回（`session.append`）、上下文读数、一次性摘要（`oneshot.run`）和它的工具锁定。<br>**Claude 的 Dot 驱动。**<br>**服务端**：起 runner、接代理的函数。<br>**假 runner**：补上 Dot 模式。<br>`app.ts` 已经建了 Claude 大脑，但场景里还换不成假 runner，所以还没有场景 | `packages/claude-runner/src/`（`protocol.ts`、`dot-session.ts`、`dot-map.ts`、`oneshot.ts`、`options.ts`、`runner.ts`）；`packages/adapter-claude/src/dot.ts`；`server/src/runtimes/claude-dot.ts`；`testkit/src/fake-claude-runner.ts` |
| B 第二段 | （待补）：Claude 大脑接进 app，场景 122～127、129 | （待补） |
| C（花费、预算、定时） | **花费**：外部智能体的花费落盘，每一笔标来源；单价未知。<br>**上限和预算**：Dot 的日上限和月上限、平台总上限，放行和自动恢复；任务单预算。<br>**定时任务**：时间计算、申请和批准、到点触发、合并投递；状态板加"定时任务"一节。<br>**代理**：按归属记账，到上限拒绝。<br>**巡检**：加了新规则。<br>**场景**：137、139、140、142～147 | `core/src/{cost,schedule-time,schedule,board}.ts`；`core/src/handlers/{spend,budget,scheduled-task,workorder}.ts`；`server/src/proxy/{tokens,usage,pricing,server,spend}.ts`；`server/src/watchdog/rules.ts`、`server/src/watchdog.ts`；`server/src/http/{costs,schedules}.ts`；`server/src/runtime/models.ts` |
| D（令牌和 MCP 适配层） | **外部程序令牌**：新建、用配对码领取、三档权限、认证、吊销、过期提醒。<br>**外部程序发的命令**：记成"你经某个程序做的"（`via_client`）；外部程序派活要你批准。<br>**接口**：事件流认令牌；主端口的 `/mcp`；小程序 `opendots-mcp`；网页会话列表。<br>**场景**：130～136 | `core/src/{decide,draft,envelope}.ts`；`core/src/handlers/{api-token,request,agent}.ts`；`server/src/http/{auth,commands,sse,api-tokens,mcp-endpoint,web-sessions,info-probes}.ts`；`server/src/watchdog/rules-api-token.ts`；`server/src/cli/mcp-shim.ts` |
| E1（密钥库） | **主密钥文件**：两种格式（默认、口令）；切换和轮换；崩溃恢复。<br>**锁定和解锁**：防暴力破解；忘了口令。<br>**启动**：`start()` 拆成锁定前、解锁后两段；`quiesce()`（停下所有活、但不关 HTTP 和数据库）；`main.ts` 改成循环；关口（锁定、维护中）。<br>**场景**：148～151 | `server/src/secrets/{manager,key-file,recovery,crypto,vault}.ts`；`server/src/runtime/{gate,service-loop,master-key,self-check}.ts`；`server/src/http/{gate,vault}.ts`；`server/src/main.ts`、`app.ts`；`core/src/handlers/vault.ts` |
| E2（数据目录搬家） | **搬家前**：数据目录从哪里来；先检查。<br>**搬家**：复制和核对、切换、同进程重启。<br>**搬完**：善后（含旧 worktree 的 `.git` 改名）、改写库里的路径、`git worktree repair`。<br>**崩溃**：没做完的搬家怎么接着做。<br>**手动复制的目录**：确认是不是搬家。<br>**场景**：153、154、158 | `server/src/runtime/data-dir/`（`location`、`check`、`copy`、`relocate`、`switch`、`startup`、`cleanup`、`keys`、`records`、`service`）；`server/src/store/path-rewrite.ts`、`core/src/path-rewrite.ts`；`server/src/git/worktree.ts`；`server/src/http/data-dir.ts`；`core/src/handlers/data-dir.ts` |
| F（网页） | **通知**：系统通知、标题计数和角标。<br>**令牌页。**<br>**Dot**：大脑设置、大脑卡片、花费卡。<br>**设置**：预算、密钥库、数据目录；Codex 卡片上的工具核对。<br>**定时任务页。**<br>**三个关口页**：解锁、确认搬家、维护中。<br>**任务单**：预算和期限 | `web/src/lib/`（`notifier.ts`、`browserNotifier.ts`、`titleBadge.ts`、`gateNotice.ts`）；`web/src/pages/settings/`、`pages/dots/`、`pages/schedules/`、`pages/gate/`、`pages/work-orders/`；`web/src/api/`（`tokens`、`costs`、`schedules`、`vault`、`dataDir`、`dotBrain`）；`web/src/styles/m5.css` |
| G（跨块场景） | （待补）：场景 128、138 里打断 Agent 的部分、152、155、156、157；然后整套 testkit | （待补） |

## 过程

按 handoff 5.1（D-255）和 spec 第 14 节的顺序：

1. **0 核对**（合入 `5aa6cdd`）：结论写在 `docs/spikes/m5-checks.md`。改了设计的四处记成 D-310～D-313。你确认后 spec 升到 v0.4（`4af1065`）。
2. **S 骨架**（`96e08a8`）：一个执行者（写代码的 agent）搭好契约、迁移、投影和各块的占位，集成者看 diff。
3. **A、B、C、D 四块并行**：
   - 各在自己的 worktree 里做。
   - 每块配 **1 个对抗审查**，修复交回原执行者。
   - 逐块合并。
   - B 分两段：第一段（runner 和驱动）先合（`09e1723`）；第二段要等 A 合并后才能接进 app。
4. **E、F 第二波**：
   - E1、E2 各配一个对抗审查。
   - F 网页做完后，另外分三块对照 design 和你的原话检查。
5. **G 跨块场景**：（待补）。
6. **整体审查**：spec 第 14 节要两个审查者，一个看并发和重启，一个看安全和花费。（待补）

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
  - A 块 5 个：`719452d`、`6379c2c`、`f8f0702`、`3c11ae1`、`b965b72`；
  - B 块 1 个：`ced20a0`；
  - F 块 1 个：`0020a2f`。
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
| B | 6 | 5 | 0 / 3 / 2 | **退出原因**：会话中途工具锁定失败时，退出原因不带协议码。两个角度报了同一条。<br>**压缩**：压缩失败也追加补回；压缩后还报压缩前的读数。<br>**参数**：Dot 模式的 `turn.start` 不查参数。<br>都修了。判定不属实的一条（关了代理时密钥进了 runner 进程）也顺手改了（`8429191`） |
| C | 6 | 6 | 2 / 3 / 1 | **跨周期**：跨午夜、月底的 Agent 轮次不挡（高）。<br>**用量丢失**：流式响应没正常结束时用量丢了（高）。<br>**暂停**：按预算暂停的 Dot，你再暂停被吞掉。<br>**价格**：一轮里混了有价、没价的模型时，只记有价的那部分；价格查找的整表兜底永远对不上，moonshot 的名字写错。<br>**定时任务**：改定时任务时，"错过了怎么办"悄悄从跳过变成补一次。<br>都修了。另外补了审查提的缺口：外部智能体条目、API 提供方能填单价（`18c3188`） |
| D | 8 | 7 | 2 / 1 / 4 | **派活审批**：操作档令牌能绕过派活审批（高）。权限、MCP 两个角度报了同一条。<br>**许可**：管理档令牌能改只有网页能给的 Dot 许可。<br>**探测接口**：两个探测接口对令牌回 403。<br>**脱敏**：脱敏器漏了紧跟在字母、数字后面的令牌。<br>**小程序**：`id` 为 null 的错误不回；令牌文件路径能穿越。<br>都修在 `88da4b8`。判定不属实的一条（限流查得太晚）也改了 |
| E1 | 6 | 6 | 1 / 2 / 3 | **主密钥**：关闭途中改口令，写进了全零的主密钥（高）。<br>**关闭时的竞态**：`stop()` 以后才算完的解锁，把主密钥装进已经关掉的密钥库、不清零（两个角度报了同一条）；第 6 步进行中调 `quiesce()` 时不等第 6 步。<br>**清零**：早期失败时，交过来的主密钥不清零。<br>**通知**：解锁状态下口令连错 5 次没有通知。<br>都修了 |
| E2 | 15 | 15 | 1 / 6 / 8 | **路径改写**：粗筛漏掉 Windows 的非 ASCII 路径（高）。<br>**同时启动**：第二个 OpenDots 启动时，把正在进行的搬家回滚了。<br>**删多了**：失败、取消时删掉你事先建的目标目录和别人放进去的文件。<br>**落盘**：切换前不 fsync。<br>**只读目录**：有只读目录时复制失败。<br>**主密钥**：回滚和选"不是"时，留下主密钥的复制件。<br>**进度**：不算数据库。<br>**检查漏了**：项目目录在数据目录里面；原目录还有 OpenDots 在用就确认搬家。<br>都修了：`3e5d6e1`～`8b52ad7`，共 12 个提交 |
| 网页 | 49 | 45 | 3 / 12 / 30 | **说法不对**：外部大脑的说法照 API 大脑写；维护中页的说法和实际不符；Codex 核对没过一律说"关不干净"。<br>**只读模式**：把只是看内容的控件也禁了。<br>**定时任务**：错过次数的原因写错。<br>**通知**：任务单结束不算进标题计数。<br>修复（待补） |

A-LOCK-1 和网页的维护中页那条，审查者报的是高，复核判成中，不在下表里。高严重度的：

| # | 块 | 严重度 | 问题 | 修法 | 测试 |
| --- | --- | --- | --- | --- | --- |
| 1 | A | 高 | 压缩那一轮（存记忆，或者 Codex 自己压缩）里你暂停 Dot：Codex 不被打断，照样在采样，网页却显示已暂停 | 压缩的一步在等对方、Dot 又暂停了：不排队，马上打断，叫醒这一步，随后结束进程。压缩的每个阶段在暂停时都停下，不算失败（`4f053b4`） | `server/src/dot/external/review-a-pause-compaction.test.ts` |
| 2 | C | 高 | Agent 的一轮在午夜或月底前开始，之后花多少都不挡 | 轮次开始的周期和现在不同时，再按开始那个周期查一次上限。到了就打断这个 Agent，哪怕周期已经过去（`6691ce1`） | `core/test/review-c-money.test.ts` |
| 3 | C | 高 | 流式响应没正常结束时，这次请求的用量丢了。包括客户端断开或打断、令牌作废、上游断开、代理停止 | 每个请求结一次账：读到 `message_start` 就有用量，任何一种结束都记，记过的不再记。状态码 300 及以上的仍然不记（`42eb3b8`） | `server/src/proxy/review-c-proxy.test.ts`、`review-c-usage.test.ts` |
| 4 | D | 高 | 操作档令牌能绕过派活审批：先停掉、或者归档再重开等审批的 Agent，再给它发消息，它就带着完全访问或联网跑起来了，你拒绝过也一样 | core 按请求的历史判断这次派活批准过没有（`unapprovedSpawnRequest`），没批准的重新出审批卡片（`holdUnapprovedSpawns`）。有审批在等时，令牌不能停止、归档这个 Agent（`88da4b8`） | `core/test/m5-d-review.test.ts` |
| 5 | E1 | 高 | 改口令的途中关掉服务：主密钥文件被换成包装了全零主密钥的版本，所有已存的密钥都解不开了 | 密钥库加 `settle()`：关闭时不再开始新的切换，已经在写文件的那一段等它做完。每次 await 之后都查是否已关闭，关了就报错、不写文件。写 `.next` 前核对主密钥副本的 keyId（`95a07dc`） | `server/src/review-e1-stop-during-change.test.ts`；`server/src/secrets/manager.test.ts` 里补的几条 |
| 6 | E2 | 高 | 搬家时，改写库里路径的粗筛用 SQLite 的 `lower()`，它只转 ASCII。Windows 路径里有非 ASCII 大写字母（如 `C:\Users\Élodie`）或者用正斜杠时，读模型里的路径没改到 | Windows 写法的旧目录改在 JS 里筛，规则和 `relocatePath` 一样（core 的 `mayContainRelocatable`）。POSIX 的照旧在 SQL 里筛（`3e5d6e1`） | `server/src/store/review-e2-path-rewrite-win.test.ts` |
| 7 | 网页 | 高 | 任务单页看不到已经花了多少，没法和预算对照 | （待补） | （待补） |
| 8 | 网页 | 高 | 系统通知读不到你的通知设置：分类开关和"只显示种类"在很多页面上不生效 | （待补） | （待补） |
| 9 | 网页 | 高 | 令牌页给 Claude Code、Codex 的命令复制下来不能直接运行：第一步的命令不存在，第二步是尖括号占位符 | （待补） | （待补） |

中、低的修法在对应的提交里。测试在：

- **A**：
  - `server/src/dot/external/review-a-*.test.ts`（pause-compaction、flush-exit、compact-pause、budget、usage、limit-timer、builtin-race、delivered-race）；
  - `server/src/dot/external/runtime-review-fixes.test.ts`；
  - `server/src/dot/review-a-handover.test.ts`；
  - `core/test/m5-a-review-fixes.test.ts`。
  - A-LOCK-1 另修在 `b88ff27`，见"偏差和已知缺口"。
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

**最后的检查：**（待补）。整套测试等 G 块之后再跑。

## 迁移 009～012

四个迁移都是 S 块加的（`c41dff3`）。每个配一个单元测试：`server/src/db/migration-009.test.ts`～`migration-012.test.ts`。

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

**跟着改的老场景**（`c41dff3`）：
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
| 被截停的轮次（2.12、6.5） | 没写记什么错误类型 | 因花费上限或账号额度结束的轮次，包括存记忆那一轮，错误类型（errorKind）记成 `aborted`。`dot.turn.record` 的错误类型只有 retry_exhausted、context_overflow、aborted、other 四种，没有 budget。花费照常记 |
| 一次性摘要的花费（6.2） | 每一笔花费都记 | 只在"经代理估算"（`proxy_estimate`）时记。另外两种来源时，摘要那一次的花费不记：Codex 用 API 密钥时按 token 估算（`token_estimate`）；智能体自己报（`agent_reported`） |
| 中断后补说明（2.10、2.14） | 补说明（告诉 Dot 哪些操作已经做了、它却没看到结果）放在下一批的第一项；大脑进程意外退出后重起并恢复 | **大脑进程意外退出**：只剩补说明、没有别的投递时，退避重起后单独开一轮，只带补说明（不然重起了也没事做）。<br>**OpenDots 重启**：不这样，补说明照样随下一批。<br>这和定时任务无关 |
| 找 Dot 自己提交的命令（2.10） | 查 `actor=dot`、命令编号前缀是本会话的命令 | 回执表不记谁提交的，只按命令编号的前缀 `cmd:dot:<会话>:` 认，用范围查询 |
| 固定开销 `baseOverheadTokens`（2.2、2.11） | 是会话字段，取本会话第一条真实读数减去当时的估算 | 作为 `dot.session.bind` 命令的可选字段写进去。一个会话只认第一次的值，重发、晚到的都不改 |
| 退路模式的勾选（3.3、D-308） | 每个 Dot 要你勾"我知道它可能执行只读命令"，才能在 Codex 自带工具关不干净时照样用 Codex（退路模式） | **取消勾选**：总是允许，不再核对条目；正在跑的退路模式会话会被关掉。<br>**退路模式下 Codex 用了自带工具**：只记录，不打断、不暂停，也不发通知 |
| 运行中发现自带工具（2.16、3.3；A-LOCK-1） | 运行中出现自带工具的条目，就打断、暂停 | **为什么改**：Codex 0.169.0 上，代码模式的 exec（模型目录被后端盖过时才有）不出任何条目，原来的办法看不到。<br>**现在的办法**：驱动按采样边界推断（`UnseenToolDetector`，`b88ff27`）。一轮里一次采样既没有文字、也没有调 Dot 的工具，后面又采样了一次，就当它用了看不见的自带工具。<br>**会误报**：比如模型调了一个不存在的工具，Codex 回"不支持"后重新采样，和真的 exec 分不出来。<br>**会漏报**：同一次采样里先说话再调 exec；中间夹着插话或重试；上游不给用量；调用之后的请求失败了。<br>**文字还没跟上**：spec 2.16 已经改了。还没改的有三处：<br>- `server/src/http/dot-brain.ts` 里的说明；<br>- spec 3.2、3.3（`project_doc_max_bytes=0` 只去掉项目里的 `AGENTS.md`）；<br>- core 的通知文字。<br>A 收尾在改（待补） |
| Codex 的全局 `AGENTS.md`（3.2；A-LOCK-2） | 没提 | Codex 每一轮都会读 `<CODEX_HOME>/AGENTS.md`（和 `AGENTS.override.md`），塞给 Dot。0.169.0 没有开关关掉它。你选了"提醒并让 Dot 忽略"，A 收尾在做（待补） |
| 外部程序的 OpenAPI（11.1） | OpenAPI 加 `bearerAuth` 安全方案，每个路由标档位 | 没加。OpenAPI 里只有网页会话的 cookie 一种认证 |
| `/mcp` 的响应头（5.8） | 照 API 的 CSP | 给的是网页的 CSP（`PAGE_CSP`）：认 API 路径时只认 `/api` 开头的 |
| 标题计数（8.4） | 待处理请求数 + "需要注意的"未读通知数，没列哪些算 | 只是告诉你一声、不用你做什么的通知不算（`notifier.ts` 的 `INFORMATIONAL_KINDS`）：<br>- 重启摘要、驱动版本；<br>- 预算恢复、Agent 更新、你的资料改了；<br>- 令牌被领取、任务单结束。<br>网页审查认为任务单结束这类也该算（待补） |

**已知缺口（都不影响主流程，下一次改时再看）：**

- **只用 Agent 自己报的花费时，开头那个累计值只在内存里。**
  - 这种花费按每轮的累计差值算，一轮开始时的累计值只记在内存里。
  - OpenDots 在一轮中途重启，这一轮的花费就不记。
  - CLI 崩溃时没有最后一次报告，也记不到。
- **没有删除 Dot 的命令。**
  - 所以"Dot 删除时撤掉它的定时任务"（`scheduled-task.ts` 的 `onDotDeleted`）从来不会被调到。
  - 场景 147 的这一半也没写。
- **场景 143 的一部分只在 core 里测了。** 管理档令牌直接建定时任务、触发时带"经外部程序"（`via_client`）这一段，只在 `core/test/m5-c-schedule.test.ts` 里测。
- **没有老会话的场景。** 老会话用工具集第 4 版，没有 `schedule_request`，spec 场景 147 要求测，但没有场景。
- **配对码只在当前标签页的内存里。** 刷新或关掉页面就没了，要重新生成。
- **令牌页的命令是占位符。** 在 `c8ce9b8` 上，给 Claude Code、Codex 的命令里还是 `<node>`、`<opendots-mcp.mjs>`、`<配置目录>` 这样的占位符。这是网页审查的高第 9 条（待补）。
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
- **一种 Agent 的花费来源报不上来。** 登录方式不明的 Codex Agent，花费来源报不成 `unknown_auth`。
  - 原因：Agent 驱动的事件里没有花费来源。
  - 场景 159 里这一条还标着 `test.fails`。
  - A 收尾在补（待补）。
- **场景还没齐。** 下面这些归 G 块（待补）：
  - 138 只有 Dot 那一半（在场景 139 里），打断 Agent 那一半只在 core 里测了；
  - 141 只有 core 的测试；
  - 128、152、155、156、157 还没有。
- **D-278 还有一处待你确认。** 快捷键里新加的动作有哪些，以及它们默认不设键，`decisions.md` 里还标着"待你确认"。这是里程碑 4 之后的决定，不属于这次的 D-279～D-313。

**老场景跟着改的：**

- **场景 57**（`9e690b0`）：到上限的通知改成 `budget_reached`。C 块改了通知，漏改了这个老场景。
- **场景 21**（`5c92ab5`）：S 块起，Dot 的开头内容变成约 11000 token，原来第一段就超了。改成按实际长度重新定两段的长度。
- **C 块合并前**（`dafbfd5`）：按 spec 改的断言：
  - Agent 的花费算进 Dot；
  - 暂停带周期；
  - 到上限发 `budget_reached`。

  涉及 s63、s67、m2-d-info、m2-info-daily-cap、dot/daily-cost、store/day-cost。
- **S 块**：改了 s61、s87、s104（见"迁移"）。也改了里程碑 3 的验收脚本：
  - Dot 的 `model` 现在可以为空（外部大脑没有 API 模型），写法跟着改。
  - 它的空跑测试不再要求小窗口正好是 60k，改成不小于 60k、而且是 1 万的整数倍。原因是工具集第 5 版的提示词变长了，自动选的窗口跟着变。

## 真实验收

还没做，需要你同意后才调用真模型（Codex、DeepSeek；Claude 还缺 Anthropic 的密钥）。
