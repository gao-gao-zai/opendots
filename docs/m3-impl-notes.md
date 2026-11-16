# 里程碑 3 实现笔记（草稿）

记录写代码时对 `m3-spec.md` 的补充和细化：spec 没写到、写得和代码对不上、或者实现时必须定下来的细节。这些都没有推翻 `decisions.md` 里的 D-209～D-239。现在写到 main 的 `9c99aed`：第 0 步、A、B、C、D1、E 已经合入；D2（压缩运行时）和 F（测试场景）还在做，对应小节待补。每条"实际怎么做"都对过 main 上的代码，对不上代码的没写。

## 第 0 步：契约、迁移 006、占位和 C9 修复

第 0 步（`8550b6f`，审查修复 `0b75cf9`）把第 8 节的实体、命令、事件、动作、路由、设置和工具表一次定在 `packages/contracts`，加了迁移 006 和投影版本 5，各块的处理函数先放占位。审查修复顺手改了 spec 两处：3.3 和第 12 节第 1 项（`isomorphic-git` 定为 1.44.14，`pnpm-workspace.yaml` 不加 `minimumReleaseAgeExclude`），4.2（`searchMemories` 返回 `{ hits, method }`）。

### 1. 和 m3-spec 不一致的地方

| 位置 | spec 怎么写 | 实际怎么做 | 为什么 |
| --- | --- | --- | --- |
| `dot.session.rotated` 的负载 | 8.2："负载加 `profileRev`" | 放进 `newSession`：`NewSessionContent` 加 `profileRev`（默认 0），和 `dot.session.compacted` 的 `newSession.profileRev` 在同一个位置 | 两条命令共用 `NewSessionContent`。没带的（旧 runtime）是 0，作废旧档案投递那一步什么都不做 |

### 2. spec 没写清、自己定的名字和形状

**contracts**

| 名字 | 位置 | 形状和说明 |
| --- | --- | --- |
| `TOOLSET_VERSION = 3`、`DOT_WORK_MIN_TOOLSET = 2` | `entities.ts` | C9 修复：只有工具集 1 的会话算旧会话，工具集 2 的照常交接；工具集 3 才有记忆工具 |
| `PROFILE_SCOPE = "profile"`、`emptyUserProfile()`、`MemoryContent`、`ProfileContent` | `entities.ts` | 档案仓库的 scope；档案还没写过时读出来的样子（rev 0） |
| `DotMessageInput` | `commands.ts` | `{ role, message, board: null }`，`dot.session.compacted` 的 `messages` 用 |
| `MEMORY_TITLE_MAX = 80`、`MEMORY_DESCRIPTION_MAX = 200`、`MEMORY_REASON_MAX = 200`、`MEMORY_BODY_MAX = 20000`、`MEMORY_USAGE_MAX_PER_TURN = 50` | `commands.ts` | 5.2 的字面量上限，工具参数和命令负载共用 |
| 命令的默认值 | `commands.ts` | `memory.create` 的 `reason` 默认 `""`、`origin` 默认 `self`；`dot.message.append` 的 `excluded` 默认 false；`dot.turn.record` 的 `purpose` 默认 `batch`；`dot.compaction.fail` 的 `toContextFull` 默认 false |
| `ids.memoryUsage` 等五个编号函数 | `ids.ts` | 照 8.1：`cmd:memuse:<轮次>`、`cmd:dotcmp:req:<会话>:<序号>`、`cmd:dotcmp:<编号>:<阶段>`、`…:swap`、`…:fail` |
| 动作的排队键 | `effects.ts` | `memory.commit`、`memory.repo.rebuild` 是 `memory:<scope>`，`dot.compact` 是 `dot:<dotId>`；仓库动作的结果 `{ committedRev, headOid }` |
| 事件的流 | `events.ts` | `user_profile.updated` 和 scope 为 `profile` 的 `memory_write.recorded`、`memory_repo.updated` 进 `{ kind: "system", id: "profile" }`，其余进 Dot 的流 |
| 路由的固定字段 | `routes.ts` | 记忆和档案的写路由 `fixed: { by: "user" }`（`memory.revert` 没有 `by`）；`/dots/:id/compact` 照 9.1 固定 `trigger`、`resume`、`tokensEstimate`、`contextWindow` |
| `DotListItem` | `routes.ts` | `Dot & { toolsetVersion, compactionTrigger }`，`compacting` 来自 `Dot` |
| `SystemInfo.checks.sqlite.trigram` | `routes.ts` | 自检结果，网页 `CodexStatus` 显示 |

**core**

| 名字 | 位置 | 形状和说明 |
| --- | --- | --- |
| `ITEM_KINDS` | `envelope.ts` | 所有 `DeliveryKind`，加上不是投递的条目 kind（M1、M2 的和 8.4 列的新 kind），没有重复 |
| `renderItem` 的特例 | `envelope.ts` | `kind = user_profile` 不管 source 都 `escapeEnvelope`；`wrapToolContent` 的 source 可以是 `dot` |
| `M3_FIELDS` | `memory.ts` | 照 `M2_FIELDS` 给旧实体补新字段的默认值：Dot 的 `compacting`，会话的 `compactionId`、`parentSessionId`、`seedCount`、`contextTokensEstimated`、`compactFailures`，轮次的 `purpose` |
| `compactionHandlers` | `handlers/compaction.ts` | 四条压缩命令一律 `reject("bad_request", "未实现（里程碑 3 第 1 步）")`，留给 D2 |

**server 和 web**

| 名字 | 位置 | 形状和说明 |
| --- | --- | --- |
| `probeSqliteFeatures()`、`fts5TrigramAvailable(db)` | `server/src/db/database.ts` | 在新开的 `:memory:` 库里探，`openDatabase` 跑迁移之前调，不可用抛 `StartupCheckError`；trigram 用 `temp.` 下的一张表探 |
| `FTS5_PROBLEM`、`TRIGRAM_PROBLEM`、`sqliteProblems` | `server/src/runtime/self-check.ts` | 两句拒绝启动的提示；`openDatabase` 用 `sqliteProblems` 拼 `StartupCheckError`，`selfCheck` 照样列出 |
| `Paths.memoryDir` | `server/src/types.ts`、`runtime/basics.ts` | `<数据目录>/memory`，`ensurePaths` 用 0700 建；`runtime/env.ts` 的拒绝读取列表加 `dir(join(dataDir, "memory"))` |
| `PROJECTION_SCHEMA_VERSION = 5` | `server/src/store/projector.ts` | 迁移 `006_memory_compaction.sql` 之后按事件重建，新集合取默认值 |
| `isOldToolset`、`lacksMemoryTools` | `web/src/lib/status.ts` | `isOldToolset` 和 `DOT_WORK_MIN_TOOLSET` 比；`lacksMemoryTools` 是工具集 < 3，`DotHeader` 据此显示"还没有记忆工具"的横幅 |
| `THIRD_PARTY_NOTICES.md` | 仓库根 | 新文件，列 pi-coding-agent 1.5.2（MIT）；C 块后来加了每个改编文件和它的出处 |

### 3. 测试

- `contracts/test/m3-step0.test.ts`、`core/test/m3-step0.test.ts`：工具集版本、字面量上限、默认值、排队键、事件的流、编号前缀；`user_profile` 在 source=user 时也转义；`ITEM_KINDS` 不重复；`M3_FIELDS` 的补值；`excluded` 落库；C9。
- `server/src/db/migration-006.test.ts`：空库跑完全部迁移（中文子串能用 trigram 搜到）；M2 的库跑 006、再跑一遍什么都不做；投影版本 4 到 5 的重建和内存读模型一致；升级上来的库和新装的表结构一样。
- `server/src/db/schema.test.ts` 的 CHECK 解析器多认 `col = 'v'` 的写法，`user_profile.profile_id` 也核对了；testkit s61 自己的解析器只认 `IN (…)`，没核对这一条。
- `env.test.ts` 核对拒绝读取列表有 `memory` 目录，`basics.test.ts` 核对 `memoryDir` 的权限是 0700（POSIX）。

## A 块：记忆的决策

A 块（`ff79b0d`，审查修复 `38465e2`）写了 `core/src/handlers/memory.ts` 的六条命令（`memory.create`、`memory.update`、`memory.delete`、`memory.revert`、`memory.usage`、`user_profile.update`），新加 `core/src/agent-memory/rules.ts`，改了 `index-text.ts`、`profile-text.ts` 和 `workorder.ts` 的 `triggerOf`。审查修复还改了 `core/src/envelope.ts` 的 `batchIsPlatformOnly`（第 11 节没把这个文件分给哪一块）。仓库动作的结果处理归 B 块，A 块没有留改动。

### 1. 和 m3-spec 不一致的地方

| 位置 | spec 怎么写 | 实际怎么做 | 为什么 |
| --- | --- | --- | --- |
| 索引行的日期 | 4.4 行格式"（更新 2026-11-17）"，没说时区；第 0 步取的是 UTC 日期 | `localDay(updatedAt)`：平台进程时区的本地日期 | 和批次头、状态板、日花费的"今天"一致。副作用：服务器换了时区，重建出的 `index.md` 日期会变 |
| 排 `memory.commit` | 8.1：同一个仓库有还没开始的 `memory.commit` 就不再排 | 同一个仓库有 `pending` 的 `memory.repo.rebuild` 也不排 | 重建会把所有写入一起提交 |
| `memory.update` 的正文上限 | 5.2：正文超过 `entryMaxChars` 拒绝 | 只在负载带了 `body` 时按现在的上限核对 | 8.6 调小上限不追溯已有的：旧的超长记忆还能改标题，改正文就得改短 |
| 撤销的长度上限 | 3.6 没说 | 撤销记忆和档案都不按现在的 `entryMaxChars`、`profileMaxChars` 核对；重名和 `maxEntriesPerDot` 照样核对 | 恢复的是写入时已经核对过的内容，调小上限不追溯（8.6） |
| 撤销后和现在一样 | 3.6 没说 | 拒绝（`bad_request`），撤销一次"确认档案"也在内 | 被接受的命令必须产生事件 |
| 撤销 `delete` | 2.4 状态机只说同名时拒绝 | 还核对 `maxEntriesPerDot` | 恢复会多一条 live 的 |
| 撤销的理由 | 3.6：理由写"撤销 <写入编号>（<时间>）" | 一律以它开头；你填了说明就接成 `撤销 mwr_…（时间）：说明`，超过 `MEMORY_REASON_MAX` 截短说明、末尾"…"；只有空白的算没填 | 8.2 的负载有 `reason?`，填了也不能丢掉撤销的标记 |
| `memory.usage` | 4.6：每条 `useCount+1`、`lastUsedAt=at` | 只许 runtime 发；删掉的记忆照样计；`lastUsedAt` 不往回改；一条都计不上（不存在、不是这个 Dot 的）时拒绝 | `memory_view` 能读删掉的；晚到的旧一轮不该把时间改早；被接受的命令必须产生事件 |
| 总 Dot 改档案时它自己的旧投递 | 6.3：产生新的档案投递时作废旧的 | 总 Dot 自己不收新的一组，但它还没送出去的、带 `profile_rev` 的旧档案投递照样作废（`dropOldProfileDeliveries`） | 不然它写完第 N 版，下一批还会收到"第 N-1 版取代系统提示词里那一版" |
| `triggerOf` 认的 kind | 8.4：`triggerOf` 用 `ITEM_KINDS` | 用自己的常量 `USER_TRIGGER_KINDS`（`user_message`、`user_reply`、`user_agent_action`），没引用 `ITEM_KINDS` | 7.6 只认这三种 |

### 2. spec 没写清、自己定的名字和形状

| 名字 | 位置 | 形状和说明 |
| --- | --- | --- |
| 写入人 `writerOf` | `handlers/memory.ts` | `by` 按 actor 认：dot 是调用方（`callerDot`），user 是你，别的身份 `forbidden`"只有 Dot 和用户能写记忆"；负载里的 `by` 不看 |
| `USER_EDIT_REASON = "用户在网页上修改"`、`PROFILE_CONFIRM_REASON = "用户确认档案"` | `handlers/memory.ts` | 你没填理由时平台补的理由 |
| `baseRev` 的核对 | `handlers/memory.ts` 的 `checkBaseRev` | 你改、删不带 `baseRev` 是 `bad_request`；不等是 `conflict`"这条记忆已经被改过（现在是第 N 版），请重新加载"（档案换成档案的说法）。Dot 不用带 |
| 拒绝的代码 | `handlers/memory.ts` | 重名、已删除或没删除是 `invalid_state`；条数上限是 `limit_exceeded`；别的 Dot 的记忆是 `forbidden`"这条记忆不是你的"；其他校验是 `bad_request` |
| 命令结果 | `handlers/memory.ts` | 记忆的写入 `{ memoryId, rev, writeId, status }`；档案 `{ rev, writeId }`；`memory.usage` 是 `{ counted }` |
| `memory_changed` 投递 | `handlers/memory.ts` | 你改了某个 Dot 的记忆时给它一条：source=platform、held、attrs `{ memory }` |
| 档案投递 | `handlers/memory.ts` 的 `deliverProfile` | 先一条 `platform_notice`（attrs `profile_rev`），再一条 `user_profile`（attrs 是 `profileItemSource` 的加 `profile_rev`），都是 held；作废旧的原因写"已有更新的用户档案（第 N 版）" |
| `user_profile_changed` 通知 | `handlers/memory.ts` | 总 Dot 改档案时发，`dotId` 填总 Dot；确认档案不投递、不通知 |
| `memory.usage` 的条数 | `handlers/memory.ts` | 先去重再取前 50 条（`MEMORY_USAGE_MAX_PER_TURN`）；重放靠命令总线按编号去重，决策函数每次都加一 |
| `rules.ts` | `core/src/agent-memory/` | `checkOneLine`、标题、描述、理由的核对、`checkBodyLength`、`titleKey`/`sameTitle`（去掉首尾空白、不分大小写）；`ORIGIN_REF_KINDS` 是 `ag`、`wo`、`inf`、`dot`、`dlv`，`isOriginRef` 要"前缀_小写 UUID"，`checkOriginRef` 把空白当成没有 |
| `localDay`、`localMinute` | `agent-memory/index-text.ts` | 本地日期、本地时间到分钟；撤销理由里的时间用 `localMinute` |
| 索引的同序 | `agent-memory/index-text.ts` | `max(lastUsedAt, createdAt)` 和更新时间都相同（同一条命令写的）时按编号倒序，SQLite 和内存的读模型排出来一样 |
| 索引的截断 | `agent-memory/index-text.ts` 的 `fitCount` | 每行的 UTF-8 字节数只算一次，按前缀和找能放下的最多行数（含"还有 N 条"那一行），O(n) |
| `profileItemSource(profile)` | `agent-memory/profile-text.ts` | 总 Dot 最后改的是 `{ source: "dot", attrs: { from_dot } }`，否则 `{ source: "user", attrs: {} }` |
| `batchIsPlatformOnly` | `core/src/envelope.ts` | 只含 source=platform 的 `platform_notice`、`memory_changed` 才算（`PLATFORM_ONLY_KINDS`）；`server/src/dot/batch.ts` 转导出这一份 |

### 3. 测试

- `core/test/m3-a-memory.test.ts`、`m3-a-revert.test.ts`、`m3-a-profile.test.ts`、`m3-a-usage-index.test.ts`（共用 `m3-a-helpers.ts`）：状态机、各种拒绝、投递和作废、每种写入的撤销、冲突、确认档案、使用次数、索引、`triggerOf`。
- `server/src/dot/batch-m3a.test.ts`：只含 `memory_changed` 的一批按模型能不能中途放 system 定角色；混了你的消息或 `user_profile` 的是 user。
- `memory.usage` 重放不重复计数靠命令总线，core 里没有总线，没有单测，留给 F 块的场景 70。

## B 块：记忆仓库的存储、全文索引、搜索、清除泄露

B 块（`e3aa7a4`，审查修复 `7aea906`）新加 `server/src/memory/`（`paths.ts`、`format.ts`、`repo.ts`、`search.ts`、`purge-rebuild.ts`），写了 `SqliteStore.searchMemories` 和 `Projector` 的全文索引同步，改了 `secrets/purge.ts`、`app.ts`、`effects/registry.ts` 的两个 `memory.*` 执行器，以及 core 的 `results.ts`（`memoryRepoResult`）和 `reconcile.ts`（`reconcileMemoryRepos`）。

### 1. 和 m3-spec 不一致的地方

| 位置 | spec 怎么写 | 实际怎么做 | 为什么 |
| --- | --- | --- | --- |
| frontmatter 的 `created`、`updated` | 3.2 的例子是 `2026-11-17T09:12:03+08:00` | 写 MemoryWrite 的 `at` 原样（UTC，如 `2026-11-17T01:00:00.000Z`）；不像 ISO 的加单引号 | 输出要确定：补提交和重建写出一样的提交 oid |
| 什么时候重建仓库 | 3.3 第 1 步：仓库目录不存在或 `.git` 坏了 | 还有：`.git/HEAD` 缺、HEAD 解析不出（含刚 init 没有提交）、提交读不出、说明里没有 trailer、HEAD 的 `OpenDots-Write` 和读模型那一版对不上；追加时遇到不是环境问题的错误（比如 `.git/index` 坏了）也重建一次 | 都能从 MemoryWrite 重新生成；`.git/index` 被写坏时不重建就每次都失败。环境错误（`ENOSPC`、`EACCES`、`EPERM`、`EROFS`、`EBUSY` 等）照样抛出，让执行器重试 |
| 编号的核对 | 3.2 没说 | Dot 编号、记忆编号必须是"前缀_小写 UUID"，不对就在拼路径之前抛 `MemoryPathError`（致命，不重试）；一个仓库里有一条不对，这次一个文件都不写 | 编号会拼进路径 |
| 清除泄露后的 `headOid` | 3.7："`headOid` 在 `secret.purge_leak` 的同一批改写里更新" | 重建后在一个事务里改读模型那一行，并改写这个仓库最新一条 `memory_repo.updated` 事件的负载（`recordRepoRebuild`） | 清除不经过命令，没有事件可发；改写最新那条，重放后才是新的 oid |
| 清除泄露失败 | 3.7 没说 | 库已经改写、git 重建失败时，清除报失败（"记忆仓库的 git 历史没有清干净…，请再清除一次"），不提交 `secret.purge_leak`；`<memoryDir>/purge-pending.json` 记下还要重建的仓库 | 库里已经没有那个值了，再清一次也找不到要重建哪些仓库，只能靠库外的标记 |
| 启动 | 8.8 没有这一步 | `runtime.reconcile` 之后、`dots.start` 和执行器启动之前，重建 `purge-pending.json` 里剩下的仓库 | 清除做到一半崩溃时把 git 历史补干净 |
| 搜索走扫描的条件 | 4.2：有不到 3 个字的词才扫描 | 词里有控制字符（`\p{Cc}`）也扫描；`MATCH` 报错时退回扫描，`method` 报 `scan` | FTS5 把 NUL 当字符串结尾，会报 SQLite 的原始错误 |

### 2. spec 没写清、自己定的名字和形状

| 名字 | 位置 | 形状和说明 |
| --- | --- | --- |
| `DOT_ID_RE`、`MEMORY_ID_RE`、`MemoryPathError`、`isMemoryScope`、`repoDir`、`entryFile`、`INDEX_FILE`、`PROFILE_FILE` | `memory/paths.ts` | `entryFile` 返回仓库内的 POSIX 路径（`entries/mem_….md`）；`MemoryPathError` 继承 `EffectFatalError` |
| frontmatter 的引号 | `memory/format.ts` | `title`、`description` 一律单引号（`'` 写成 `''`）；`origin_ref` 是平台编号的样子（`^[a-z]+_[0-9A-Za-z-]+$`）时不加引号，否则加；`rev` 数这条记忆的每次写入，删除和恢复也算 |
| `index.md` | `memory/format.ts` | live 的记忆按更新时间倒序、同时间按仓库 rev 倒序，不截断；行用 `formatMemoryLine`（日期是本地日期） |
| `profile.md` | `memory/format.ts` | 档案正文原样，没有 frontmatter，空档案是空文件 |
| `commitMessage` | `memory/format.ts` | 标题截到 60 个码点，不加"…"；档案的第一行只有"改写用户档案"；理由是空的不写那一段。git 时间是 `at` 的 UTC 秒数，作者和提交者 `OpenDots <opendots@localhost>` |
| `MemoryRepoWriter` | `memory/repo.ts` | `commit(scope)`、`rebuild(scope)` 返回 `{ committedRev, headOid }`；进程里每个 scope 一把锁；分支 `main`；一条 live 记忆的条目文件和 `index.md` 用一次 `add`（filepath 数组） |
| `markPurgePending`、`purgePending()`、`PURGE_PENDING_FILE = "purge-pending.json"` | `memory/repo.ts` | 原子写加 fsync，和已有的合并；读不出来时把磁盘上所有仓库都当成要重建；`rebuild` 成功后删掉那个 scope |
| `orphanDirs(knownScopes)`、`memoryDirProblem(dir)` | `memory/repo.ts` | 读模型不认识的仓库目录只记日志；`memoryDirProblem` 进 `selfCheck` |
| `searchTerms`、`canUseFts`、`ftsQuery`、`matchesAll`、`memorySnippet`、`scanMemories` | `memory/search.ts` | `MAX_TERMS = 8`、`MAX_TERM_CHARS = 64`、`FTS_MIN_TERM_CHARS = 3`、`SCAN_MAX = 500`、`SNIPPET_CONTEXT = 40`；片段先找正文，再找描述、标题，截断处加"…"，转义 |
| `SqliteStore.searchMemories` | `store/sqlite-store.ts` | FTS 按 `bm25` 排、再按 `memory_id`；空查询或 `limit` 0 返回 `{ hits: [], method: "fts" }` |
| `PurgeTouched` | `secrets/purge.ts` | `{ memoryScopes, persist? }`，`persist` 在改写事务的最后调，写标记失败就整个回滚；`VACUUM` 之前一律跑 `INSERT INTO memory_fts(memory_fts) VALUES('rebuild')`；`PurgeLeakReport.rebuiltMemoryRepos?` |
| `rebuildReposAfterPurge(db, writer, scopes)` | `memory/purge-rebuild.ts` | 本次涉及的加标记里的，每个 scope 单独 try/catch，返回 `{ rebuilt, failed }` |
| `memoryRepoResult` | `core/src/handlers/results.ts` | 比已记的 `committedRev` 小的不理；同一个 rev、已经有 `headOid` 而结果的 oid 不同的也不理（清除重建过）；失败记 `lastError` |
| `reconcileMemoryRepos` | `core/src/handlers/reconcile.ts` | `committedRev < headRev`、又没有 pending 或 running 的 `memory.commit`/`memory.repo.rebuild` 的，补排 `memory.commit` |

### 3. 测试

- `server/src/memory/repo.test.ts`：提交格式、`.git/index` 截成 0 字节和 20 字节后能自愈、`ENOSPC` 不重建、重建和逐次提交的 oid 一样；整个文件把 HOME 指到空的临时目录，结束时核对没写东西。
- `server/src/memory/purge.test.ts`：`memory_fts_data` 和同样内容新建的索引逐字节一样；EBUSY 后重试、失败后的下一次提交、启动时补重建、写标记失败回滚。
- `server/src/store/memory-fts.test.ts`：FTS 和扫描两条路、各种怪查询（含 NUL）、`MATCH` 报错退回扫描。`core/test/m3-b-memory-repo.test.ts`：结果处理和启动对齐。

## C 块：压缩引擎

C 块（`1d032e6`，审查修复 `65b206b`）写了 `server/src/dot/compaction/` 下除 `summarize-in-prefix.ts` 以外的文件：从 pi-coding-agent 1.5.2 改编的 `pi-prompts.ts`、`serialize.ts`、`cut-point.ts`、`summarize-serialized.ts`（文件头 `GPL-3.0-or-later AND MIT`，列了出处和改动），OpenDots 自己的 `prepare.ts`、`envelope-items.ts`，和测试用的 `test-fixtures.ts`。另外在 `THIRD_PARTY_NOTICES.md` 加了 6 行，列出每个改编文件和它的 pi 出处（超出了第 11 节给 C 的范围，保留了）。

### 1. 和 m3-spec 不一致的地方

| 位置 | spec 怎么写 | 实际怎么做 | 为什么 |
| --- | --- | --- | --- |
| 切点之后没有合法位置 | 7.6：切在累计到 `keepRecentTokens` 的那条"或之后最近的一个合法位置" | 之后没有（最近的几条工具结果本身就超过预算）时，切在最后一个合法位置 | 照 pi：保留这几条工具结果和发出它们的调用。返回 null 会丢掉 resume 下一步要用的结果 |
| 切点按什么大小算 | 7.6：按 `estimateTextTokens` 往回累计 | `findCutPoint` 的 `sizeOf` 由 `prepareNewSession` 给：按复制后的样子算（读工具结果换成占位、助手消息 usage 清零） | 马上要换成占位的大结果不该占掉保留原文的预算；切点、`tokensAfter` 用同一个数 |
| 读工具结果不换占位的 | 7.6："最新一条工具结果不换" | 最新的那一组（最新一条和紧挨在它前面的工具结果）都不换；紧急压缩的那段输入也不换 | 最后一次调用可能是并行的，resume 后下一步要用全部结果 |
| 紧急压缩带过去的那段输入 | 7.6：最后一条成功的助手回复之后的消息，一轮中途超长时是那几条工具结果 | 以工具结果开头时，往前带上发出这些调用的助手消息（`emergencyStartOrdinal`，跳过 excluded 的） | 只带工具结果，新会话里它们前面没有对应的调用，供应商会拒绝请求 |
| 紧急压缩的那段输入和触发点 | 7.6：新上下文估算还到触发点就失败 | 那段输入不算进这个判断（扣掉它复制后的大小再比）；`tokensAfter` 照样含它 | 7.6 说它一定带过去，放不下由 7.9 的"一次输入只试一次"处理，不该让压缩失败 |
| `cutOrdinal` | 7.6：不保留原文时 `cutOrdinal = null` | 是第一条复制的旧消息的序号：紧急压缩时普通原文全不保留，也是那段输入的第一条（可能是那条助手消息），不是 null | 网页和事件里要知道新会话从旧会话哪一条开始复制 |
| 序列化的预算 | 7.9：窗口 − `reserveTokens` − 摘要提示词和上一份摘要的估算 − 2000 | 还减去摘要请求的系统提示词和"从一轮中间开始"那一行 | 它们也在请求里 |

### 2. spec 没写清、自己定的名字和形状

| 名字 | 位置 | 形状和说明 |
| --- | --- | --- |
| `SUMMARIZATION_SYSTEM_PROMPT`、`SUMMARIZATION_PROMPT`、`UPDATE_SUMMARIZATION_INSTRUCTIONS`、`UPDATE_SUMMARIZATION_PROMPT`、`ADDITIONAL_FOCUS` | `pi-prompts.ts` | pi 1.5.2 的原文；`ADDITIONAL_FOCUS` 是 7.5 要加的那段 |
| `IN_PREFIX_UPDATE_SUMMARIZATION_PROMPT` | `pi-prompts.ts` | 7.5 的"Update that summary…"补全成"…Update that summary to incorporate the NEW messages."，后面接 pi 的说明 |
| `NO_TOOLS_REMINDER`、`buildSummaryPrompt({ method, update, retry? })` | `pi-prompts.ts` | 基础提示词 + `ADDITIONAL_FOCUS`，重试时再加"不要调用任何工具，只输出摘要正文。"；`in_prefix` 时就是 `compaction_request` 条目的正文 |
| `sliceHead`、`truncateForSummary`、`TOOL_RESULT_MAX_CHARS = 2000` | `serialize.ts` | 照 pi 截短单条工具结果 |
| `serializeConversation(messages, { startsMidTurn? })`、`MID_TURN_NOTE` | `serialize.ts` | 从一轮中间开始时开头加"[Platform]: 下面的对话从一轮中间开始…"；选出的第一条不是一批（user 或 system）就算中间 |
| `estimateMessageTokens`、`isCutPointMessage`、`cutCandidates`、`CutPointOptions.sizeOf?` | `cut-point.ts` | system 角色的批次也是合法切点；`keepRecentTokens ≤ 0` 或没有合法位置时返回 null |
| `generateSerializedSummary(input)` | `summarize-serialized.ts` | 不抛错，返回 `{ ok: true, summary, coveredFrom } \| { ok: false, error }`，两种都带 `costUsd`、`usage`、`response`、`promptText`、`estimatedInputTokens`、`messagesCovered`、`truncated`；`coveredFrom` 和批头同一个格式 |
| 序列化请求的参数 | `summarize-serialized.ts` | `cacheRetention: "none"`，不带工具，不设 `maxTokens`（照 pi 1.5.2 的 #9512，`reserveTokens` 只用来算输入预算）；`checkRequest` 钩子给 7.14 的检查 |
| `UNKNOWN_CONTEXT_WINDOW = 128000`、`SERIALIZED_BUDGET_MARGIN = 2000`、`BATCH_TRUNCATED_SUFFIX = "…（后面省略）"` | `summarize-serialized.ts` | 窗口为 0 时按 128k 算 |
| 序列化的失败 | `summarize-serialized.ts` | 预算 ≤ 0 是"窗口 N token，放不下摘要请求"；一条都放不下又没有上一份摘要是"最近的一条消息就放不下摘要请求"，没有消息是"没有可以摘要的内容" |
| `getSummarizationFailure(response, { summaryMaxChars })` | `summarize-serialized.ts` | 中文原因：摘要请求失败、被中止、到了输出 token 上限、调用了工具、摘要是空的、超过字数上限；`in_prefix` 也该用它 |
| `parseEnvelope`、`ParsedItem` | `envelope-items.ts` | 从拼好的消息里认出这个会话信封标记的条目，给 `start`/`end` 和批头的结束位置 |
| `PrepareNewSessionInput`、`PrepareNewSessionResult` | `prepare.ts` | 输入多了 `now` 和 `otherPayloadBytes?`（没给时按系统提示词和工具的 JSON 加 64 KiB 算）；结果 `{ ok: true, messages, seedCount: 1, cutOrdinal, tokensAfter, payloadBytes, userMessageCount } \| { ok: false, error }` |
| `MAX_SWAP_PAYLOAD_BYTES = 2 MiB`、`DEFAULT_PAYLOAD_MARGIN_BYTES = 64 KiB` | `prepare.ts` | 超了先不保留普通原文，还超就失败："压缩后新会话的内容约 N KiB，超过上限 2 MiB" |
| 种子 | `prepare.ts` 的 `seedItems`、`placeSeed` | 第一条复制的原文是用户消息时，种子各项插在它的批头后面合成一条，否则单独一条用户消息；`seedCount` 总是 1 |
| `SEED_INTRO`、`emergencyNote(summaryFrom)`、`readToolPlaceholder`、`READ_TOOL_NAMES` | `prepare.ts` | `summaryFrom` 是 null（摘要没有覆盖新的原文）时写"摘要没有覆盖新的原文（只沿用了上一份摘要）" |
| `collectUserMessages`、`selectUserMessages`、`clipUserMessage`、`USER_MESSAGE_KINDS`、`USER_MESSAGE_TRUNCATED_SUFFIX` | `prepare.ts` | 用户原话按种类和正文对上投递（优先 `deliveredAt` 等于消息 `createdAt` 的），`at` 取投递的 `createdAt`；对不上的投递编号是 null、时间用批头的；同一投递只取一次 |
| `previousSummaryOf`、`messagesForSummary` | `prepare.ts` | 上一份摘要取旧种子里 source=dot 的 `compaction_summary`；给序列化办法的消息去掉种子里平台写的几项，合进种子的那一批原文留着 |

### 3. 测试

- `pi-prompts.test.ts`、`serialize.test.ts`、`cut-point.test.ts`、`summarize-serialized.test.ts`、`prepare.test.ts`、`envelope-items.test.ts`。`pi-prompts.test.ts` 只核对六节格式都在、没有 pi 的读写文件清单，不和 pi 的原文逐字比。
- `prepare.test.ts` 有一轮中途的紧急压缩在 `keepRecentTokens = 0`、触发点退路、负载退路三种情况下都带上发出调用的助手消息；最后一次并行调用的读工具结果都不换占位；切点按换成占位以后的大小算。
- `summarize-serialized.test.ts` 核对请求的 `options` 里没有 `maxTokens`。

## D1 块：记忆和档案工具、系统提示词、使用次数

D1 块（`ad7962a`，审查修复 `640c97e`）改了 `server/src/dot/` 的 `tools.ts`、`read-tools.ts`、`prompt.ts`、`runtime.ts`、`manager.ts`、`testing/fake-host.ts`，和 core `handlers/dot.ts` 里 `dot.session.rotated` 的那一段。

### 1. 和 m3-spec 不一致的地方

| 位置 | spec 怎么写 | 实际怎么做 | 为什么 |
| --- | --- | --- | --- |
| `buildSessionContent` 的签名 | 6.2：`buildSessionContent(dot, { nonce })` | `buildSessionContent(view, dot, { nonce, nowMs })`，返回 `{ systemPrompt, tools, board, toolsetVersion, profileRev }`，不返回 nonce | 要读模型（档案、索引、状态板）和生成时刻（状态板的时间）；nonce 由调用方放进 `newSession` |
| 工具结果里替换密钥的话 | 5.2 只有一句"正文里有 N 处疑似密钥，已换成[已隐去：疑似密钥]。" | 已存的密钥值被换掉时再加一句"正文里有 N 处已存的密钥值，已换成‹secret:名字›。" | 3.7 要求换了几处都写进结果，两种替换分开说 |
| 用户档案清理的字段 | 3.7：记忆的正文、标题、描述、理由，和用户档案的正文 | 档案的理由也过 `cleanText` | 理由会进 git 提交说明 |
| "没有变化"的 `memory_view` | 4.6：读了某条记忆的全文算一次使用 | 命中缓存、回"没有变化"的也算 | 这一轮又用了这条；每轮照样去重 |
| fake-host 的搜索 | 4.2：内存的实现一律逐条扫描 | `scanMemorySearch` 照样扫描，但 `method` 照 SQLite 的规则报（词都 ≥ 3 个字报 `fts`） | 工具输出和 SQLite 一样，测试能对照。`server/src/types.ts` 的注释还写着内存的实现报 `scan` |

### 2. spec 没写清、自己定的名字和形状

| 名字 | 位置 | 形状和说明 |
| --- | --- | --- |
| `prepareToolCommand(name, dotId, raw, opts)` | `tools.ts` | 返回 `PreparedToolCommand { body, redactions, knownSecrets }`；`toolCommand` 签名不变，转调它。`cleanText` 拆成 `redactText` 和 `scanSecrets` 两步分开数 |
| 两种替换怎么数 | `tools.ts` | `redactions` 数新增的"[已隐去：疑似密钥]"；`knownSecrets` 数新增的 `‹secret:`，`redactText` 改了文字却认不出占位符的至少算 1；原文里已有的占位符不重复算 |
| `redactionNote(n, known = 0)`、`toolResultText(name, result, body, redactions = 0, knownSecrets = 0)` | `tools.ts` | 四个改状态工具的结果照 5.2、5.4 一句话；`memory_update`、`memory_delete` 的结果里没有编号时取负载里的；结果认不出时退回 JSON 加那几句话。重启补结果按原来的参数重算，已存密钥的个数取决于那时 vault 里的值 |
| `MEMORY_SEARCH_DEFAULT_LIMIT = 10`、`MEMORY_SCAN_NOTE`、`MEMORY_INDEX_READ_ONLY_NOTE` | `read-tools.ts` | `MEMORY_INDEX_READ_ONLY_NOTE` 照 5.4 原文，末尾没有句号 |
| `memory_view` 的格式 | `read-tools.ts` | 类型、标题、描述、来源（编号放括号里）、创建和更新（本地时间到分钟、作者）、第 N 版；删掉的照样能看，开头加"（已删除）"；包成 `source=dot kind=memory`，attrs `memory`、`from_dot`（自己）、`origin` |
| `memory_search` 的格式 | `read-tools.ts` | "找到 N 条："，每条两行：索引行（`formatMemoryLine`），下一行缩进两格是片段；再筛一次只留自己的 live 的；扫描时末尾"（有不到三个字的词，按逐条扫描找的）" |
| `dot_memory_index` | `read-tools.ts` | 只许总 Dot；对方不存在或不是专业 Dot 时报错并提示用 `dot_list` |
| `PromptInput.profile`、`PromptInput.memoryIndex` | `prompt.ts` | 都必填；系统提示词最后三节是用户档案、你的记忆索引、状态板 |
| `PROFILE_SECTION_NOTE`、`MEMORY_INDEX_SECTION_NOTE`、`profileItem(nonce, profile)`、`memoryIndexItem(nonce, dotId, index)` | `prompt.ts` | 档案条目 attrs 是 `rev`（总 Dot 改的另有 `from_dot`），没写过的是 source=user、`rev=0`、"用户还没有填写档案。"；索引条目 `source=dot kind=memory_index from_dot=<自己>` |
| 使用次数的提交 | `runtime.ts` 的 `noteMemoryUsed`、`submitMemoryUsage` | 一轮里 `memory_view` 读过的编号去重、最多 50 条，`endTurn` 时以 runtime 身份、`ids.memoryUsage(轮次)` 提交一次；没读过不提交；被拒绝只记日志 |
| 缓存失效 | `manager.ts` | `memory.updated`、`memory_usage.updated` 让这个 Dot 的缓存失效；写的是专业 Dot 的记忆时总 Dot 的也失效（索引顺序看使用时间） |
| `dropStaleProfileDeliveries(d, dotId, profileRev)`、`STALE_PROFILE_DROPPED_REASON` | `core/src/handlers/dot.ts` | `dot.session.rotated` 调：held/pending 的 `user_profile`、`platform_notice` 里 `profile_rev ≤ profileRev` 的改成 dropped；`profileRev` 为 0 时什么都不做 |
| `scanMemorySearch` | `testing/fake-host.ts` | fake-host 的搜索；fake-host 还有记忆和档案命令的最小处理函数，换会话时也作废旧档案投递 |

### 3. 测试

- `server/src/dot/memory-d1.test.ts`：提示词的渲染和转义、`buildSessionContent`、工具映射和两种替换的个数、结果文字、三个查询工具、缓存失效、runtime 端到端（使用次数只提交一次、没读不提交、重启补结果、`doRotate` 的 `profileRev`）。
- `core/test/m3-d1-profile-rotate.test.ts`：换会话作废旧档案投递，core 的 `batchIsPlatformOnly`。
- `prompt-e1.test.ts`：两种身份、空档案和总 Dot 写的档案，系统提示词里每个 `kind=` 都在 `ITEM_KINDS` 里，且必须找到 `user_profile`、`memory_index`。

## D2 块：压缩运行时

待补。

## E 块：记忆和压缩的 HTTP 接口和网页

E 块（`33e6c9f`、`95dc1ef`，审查修复 `34155cf`）改了 `server/src/http/`（新加 `memory-reads.ts`），新加 `web/src/pages/memory/`、`web/src/pages/dots/compaction.ts`、`web/src/lib/compactConfirm.ts`、`web/src/lib/memoryTool.ts`、`web/src/pages/settings/MemorySettings.tsx`，改了对话页、通知卡、总 Dot 面板、缓存更新和 `styles.css`。E 开工时 A 块还是占位，所以 HTTP 测试用的是假的命令总线。

### 1. 和 m3-spec 不一致的地方

| 位置 | spec 怎么写 | 实际怎么做 | 为什么 |
| --- | --- | --- | --- |
| 网页缓存失效表 | 8.3：写在 `contracts/src/cache.ts` 的 `planCacheOps` | 写在 `web/src/api/cacheUpdates.ts` | `planCacheOps` 一直在那里；`contracts/src/cache.ts` 是模型前缀缓存的有效期 |
| 清理记忆文字的位置 | 3.7：在 HTTP 层的 `payloadFor` 里做 | 在 `payloadFor` 之后调 `cleanMemoryText`（`registerCommandRoutes` 里），档案的理由也清 | 一处覆盖 `MEMORY_TEXT_FIELDS` 列的几条命令；理由会进 git 提交说明 |
| "现在压缩"的位置 | 9.2：对话页"菜单加'现在压缩'" | 头部的按钮；`context_full` 横幅显示时隐藏（横幅里有"重试压缩"），压缩中不可点 | 对话页没有菜单 |
| "没有上下文窗口信息"的提示 | 7.1、7.12：窗口为 0 时网页提示"这个模型没有上下文窗口信息，按 N token 触发压缩" | 没有显示 | `DotListItem` 只有 `compactionTrigger`，分不出窗口为 0；加字段要改契约，见"还没做完的" |

### 2. spec 没写清、自己定的名字和形状

**server**

| 名字 | 位置 | 形状和说明 |
| --- | --- | --- |
| `GET /dots/:id/memories` | `http/memory-reads.ts` 的 `listMemories` | `q`（最多 200 字、不许控制字符）、`type`、`status`（默认 live）、`sort`（`updated`/`used`/`title`）；live 的走 `searchMemories`（最多 `MEMORY_SEARCH_LIMIT = 500` 条），删掉的在进程里扫描；有 `q` 又没给 `sort` 时按相关程度，不重排 |
| `GET /memory-writes` | `http/memory-reads.ts` 的 `listMemoryWrites` | 必须带 `scope` 或 `memoryId`，否则 400；按 rev 倒序，`before=<rev>` 翻页，`limit` 1～500，默认 50 |
| `searchTerms`、`memoryMatches` | `http/memory-reads.ts` | 删掉的记忆按同样的切词规则扫描；和 `memory/search.ts` 的 `searchTerms` 是两份 |
| `GET /dots` 的新字段 | `http/reads.ts` | `compacting`；`compactionTrigger` 是 `compactionTriggerOf(usage, 窗口)`：窗口为 0 时是 `warnAbsoluteTokens`，否则 `floor(min(绝对值, 窗口 × 比例))`；没有当前会话时为 null |
| `HttpAppDeps.contextWindowOf?` | `http/deps.ts` | 可选；没给时用 `builtinContextWindow`：模型配置里的窗口 → pi-ai 内置模型的 → 有 `baseUrl` 时 128000 → 0；出错按 0 |
| `MEMORY_TEXT_FIELDS`、`cleanMemoryText(payload, fields, deps)` | `http/commands.ts` | 记忆的标题、描述、正文、理由和档案的正文、理由过 `cleanText`（先换已存的密钥值）；接受时结果加 `secretsHidden`（两种占位符合计），结果不是对象时包成 `{ value, secretsHidden }` |
| `baseRev` 必带 | `http/commands.ts` | `memory.update`、`memory.delete`、`memory.revert`、`user_profile.update` 没带时 400"要带 baseRev（打开时看到的版本）" |
| `memoryConflict(deps, command, payload)` | `http/commands.ts` | core 返回 `conflict` 时重读现在的版本，回 409，`details: { currentRev }` |

**web**

| 名字 | 位置 | 形状和说明 |
| --- | --- | --- |
| `isConflict(err)` | `pages/memory/memory.ts` | 只有 `code === "conflict"` 或 `details.currentRev` 是数字才算"已经被改过"；别的 409（重名、条数上限）显示服务端的原话 |
| `SaveError`、`reloadAfterRevertConflict(qc, resetRevert, onReload?)` | `pages/memory/MemoryBits.tsx` | 409 时"已经被改过"，给"重新加载"和"看看改了什么"；撤销 409 后的"重新加载"清掉撤销的错误、重新拉历史、记忆和档案 |
| `COMPACT_NOW_CONFIRM`、`confirmCompact`、`compactRetryAllowed(kind, dot)` | `lib/compactConfirm.ts` | 确认框用 `window.confirm`；通知上的"重试压缩"要 Dot 有当前会话、没在压缩或换会话，`context_full` 的还要 Dot 现在仍是 `context_full`；Dot 没读到时不显示 |
| `newestFirst`、`lastFailedCompaction`、`savedMemoryCount`、`compactionDividerText` | `pages/dots/compaction.ts` | 压缩记录按 `startedAt` 取最新的；"存了 K 条记忆"数这个 Dot 仓库里命令编号属于旧会话、消息序号 ≥ `flushFromOrdinal` 的写入 |
| `effectiveMemorySort` | `pages/memory/MemoryPage.tsx` | 有搜索词时多一个"按相关程度"，默认就是它；选了"最近更新"才带 `sort=updated` |
| `listRefetchIfChanged` | `api/cacheUpdates.ts` | 网页自己的缓存操作：`dot.updated` 的 `model` 或 `currentSessionId` 变了才重新拉 `/dots`，等整批事件处理完再拉；`settings.updated`、`dot.created` 也让 `/dots` 失效，`memory_usage.updated` 也让记忆索引失效 |
| `memoryToolSummary` | `lib/memoryTool.ts` | 记忆和档案工具调用卡片的标题和链接；放在 `lib/` 是为了组件不从 `pages/` 引用 |
| 总 Dot 面板的"记忆 N 条" | `pages/dots/ChiefSidePanel.tsx` | 每个专业 Dot 一次记忆列表查询，没有汇总接口 |
| 设置页"记忆和压缩" | `pages/settings/MemorySettings.tsx` | `compaction`、`memory` 两组，加上从通用设置挪过来的 `usage` 组 |
| 撤销和确认档案 | `pages/memory/MemoryBits.tsx`、`ProfileView.tsx` | 撤销只带 `baseRev`，不带理由；确认档案带原文、`baseRev` 和理由"用户确认档案"（`CONFIRM_PROFILE_REASON`） |
| `.split.memory`、`.page-banner`、`.diff-add`、`.diff-del` | `styles.css` | 记忆页的布局（窄屏另有一条）、横幅和对比的颜色，不用行内样式 |

### 3. 测试

- `server/src/http/memory.e.test.ts`：两个列表接口的参数和分页、`GET /dots` 的新字段和窗口查不到时、`secretsHidden`、缺 `baseRev` 的 400、冲突的 409 和 `currentRev`。命令走 `FakeSink`，没有经过真的 core。
- `web/src/m3-e-web.test.ts`：`isConflict` 对各种 409、`SaveError`、"重试压缩"能不能点的组合和确认框、缓存失效、压缩记录取最新的、搜索时的排序、撤销 409 后重新加载、记忆页不用行内列宽。
- 网页的测试用 `pnpm --filter @opendots/web exec vitest run` 跑。

## F 块：测试场景

待补。

## 还没做完的

1. **压缩运行时（D2，在做）。** core `handlers/compaction.ts` 的四条命令还是 `notYet`；`results.ts` 的 `"dot.compact": () => {}`、`effects/registry.ts` 的 `"dot.compact": async () => ({})` 是占位；`summarize-in-prefix.ts` 还没有。
2. **`dot.session.compacted` 作废旧档案投递。** `dropStaleProfileDeliveries` 只在 `dot.session.rotated` 里调，压缩换会话那条命令还没写（D2）。
3. **`usage_warning` 还在产生。** core `handlers/dot.ts` 的 `dot.turn.record` 里照旧发，8.2 要删（D2）。
4. **`prepareNewSession` 的两处接法（D2）。** `otherPayloadBytes` 要传 `newSession` 的真实字节数，不然按系统提示词和工具加 64 KiB 估；紧急压缩时 `messagesForSummary` 的 `beforeOrdinal` 宜用 `emergencyStartOrdinal`，不然那条助手消息会在摘要里重复一次。
5. **过时的注释。** `effects/registry.ts` 第 85 行还写"第 0 步只占位"（记忆的两个执行器已经有了，D2 改写）；`http/reads.ts` 第 402 行还写两个列表接口"先占位，E 块再做"；`server/src/types.ts` 说内存的实现报 `scan`，和 fake-host 不一致。
6. **"没有上下文窗口信息"的提示（E）。** 要在 `DotListItem` 加窗口或"窗口已知"的字段，是契约改动，等集成时定。
7. **网页算触发点用的窗口（E）。** `app.ts` 没传 `contextWindowOf`，`/dots` 用 `builtinContextWindow` 估；窗口为 0、又没有 `baseUrl` 时退回绝对值，要和 D2 运行时用的窗口对一下。
8. **记忆条数和"存了 K 条"（E）。** 总 Dot 面板每个专业 Dot 查一次列表；会话分隔线只看写入历史的第一页（50 条），压缩那一轮之后写得多时 K 会少。要汇总接口或按压缩记数，没做。
9. **记忆和档案的端到端（E、F）。** E 的 409 和 `secretsHidden` 只在假的命令总线上测过；`memory.usage` 重放不重复计数只靠命令总线。都留给 F 块的场景。
10. **frontmatter 的时间（B）。** 写 UTC，不是 3.2 例子里的 +08:00，还没定要不要改。
11. **孤立的仓库目录（B）。** 读模型不认识的只记日志，从不删。
12. **大仓库的重建（B）。** 500 次写入的仓库重建约 30～40 秒，期间占着那个仓库的锁；更快的 `writeTree`/`writeBlob` 写法不在 3.3 允许的 API 里。
13. **用户原话的时间（C）。** 取投递的 `createdAt`（你发出的时间），不是送达时间，还没确认。
14. **web 包没有 `test` 脚本。** `pnpm --filter @opendots/web test` 什么都不跑，要用 `pnpm --filter @opendots/web exec vitest run`；加不加 `"test": "vitest run"` 还没定。
15. **testkit s61 的 CHECK 解析器** 只认 `IN (…)`，`user_profile.profile_id` 的 `= 'profile'` 没核对。
