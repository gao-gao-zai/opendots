# 里程碑 3 实现笔记（草稿）

记录写代码时对 `m3-spec.md` 的补充和细化：spec 没写到、写得和代码对不上、或者实现时必须定下来的细节。大多数只是细化；实现中定下的、改变了行为的选择另记为 `decisions.md` 的 D-240～D-254，其中几条修订或补充了 D-209～D-239，标了"待你确认"。现在写到 main 的 `555267a82208`：第 0 步、A–E、F（F1、F2）、I 块（集成遗留）、真实模型验收脚本和整体对抗审查的修正都已经合入；真实模型验收 2026-11-18 跑过，通过（见"真实验收"）。每条"实际怎么做"都对过 main 上的代码，对不上代码的没写。

## 第 0 步：契约、迁移 006、占位和 C9 修复

第 0 步（`cdc43039efad`，审查修复 `a52da111996c`）把第 8 节的实体、命令、事件、动作、路由、设置和工具表一次定在 `packages/contracts`，加了迁移 006 和投影版本 5，各块的处理函数先放占位。审查修复顺手改了 spec 两处：3.3 和第 12 节第 1 项（`isomorphic-git` 定为 1.44.14，`pnpm-workspace.yaml` 不加 `minimumReleaseAgeExclude`），4.2（`searchMemories` 返回 `{ hits, method }`）。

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

A 块（`4835770e570d`，审查修复 `8f33d709f884`）写了 `core/src/handlers/memory.ts` 的六条命令（`memory.create`、`memory.update`、`memory.delete`、`memory.revert`、`memory.usage`、`user_profile.update`），新加 `core/src/agent-memory/rules.ts`，改了 `index-text.ts`、`profile-text.ts` 和 `workorder.ts` 的 `triggerOf`。审查修复还改了 `core/src/envelope.ts` 的 `batchIsPlatformOnly`（第 11 节没把这个文件分给哪一块）。仓库动作的结果处理归 B 块，A 块没有留改动。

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

B 块（`b6d82e143d03`，审查修复 `73eed689fc7c`）新加 `server/src/memory/`（`paths.ts`、`format.ts`、`repo.ts`、`search.ts`、`purge-rebuild.ts`），写了 `SqliteStore.searchMemories` 和 `Projector` 的全文索引同步，改了 `secrets/purge.ts`、`app.ts`、`effects/registry.ts` 的两个 `memory.*` 执行器，以及 core 的 `results.ts`（`memoryRepoResult`）和 `reconcile.ts`（`reconcileMemoryRepos`）。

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

C 块（`cc4e85bf51f3`，审查修复 `32264cdc0baf`）写了 `server/src/dot/compaction/` 下除 `summarize-in-prefix.ts` 以外的文件：从 pi-coding-agent 1.5.2 改编的 `pi-prompts.ts`、`serialize.ts`、`cut-point.ts`、`summarize-serialized.ts`（文件头 `GPL-3.0-or-later AND MIT`，列了出处和改动），OpenDots 自己的 `prepare.ts`、`envelope-items.ts`，和测试用的 `test-fixtures.ts`。另外在 `THIRD_PARTY_NOTICES.md` 加了 6 行，列出每个改编文件和它的 pi 出处（超出了第 11 节给 C 的范围，保留了）。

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

D1 块（`be128bf38ede`，审查修复 `616899e68a12`）改了 `server/src/dot/` 的 `tools.ts`、`read-tools.ts`、`prompt.ts`、`runtime.ts`、`manager.ts`、`testing/fake-host.ts`，和 core `handlers/dot.ts` 里 `dot.session.rotated` 的那一段。

### 1. 和 m3-spec 不一致的地方

| 位置 | spec 怎么写 | 实际怎么做 | 为什么 |
| --- | --- | --- | --- |
| `buildSessionContent` 的签名 | 6.2：`buildSessionContent(dot, { nonce })` | `buildSessionContent(view, dot, { nonce, nowMs })`，返回 `{ systemPrompt, tools, board, toolsetVersion, profileRev }`，不返回 nonce | 要读模型（档案、索引、状态板）和生成时刻（状态板的时间）；nonce 由调用方放进 `newSession` |
| 工具结果里替换密钥的话 | 5.2 只有一句"正文里有 N 处疑似密钥，已换成[已隐去：疑似密钥]。" | 已存的密钥值被换掉时再加一句"正文里有 N 处已存的密钥值，已换成‹secret:名字›。" | 3.7 要求换了几处都写进结果，两种替换分开说 |
| 用户档案清理的字段 | 3.7：记忆的正文、标题、描述、理由，和用户档案的正文 | 档案的理由也过 `cleanText` | 理由会进 git 提交说明 |
| "没有变化"的 `memory_view` | 4.6：读了某条记忆的全文算一次使用 | 命中缓存、回"没有变化"的也算 | 这一轮又用了这条；每轮照样去重 |
| fake-host 的搜索 | 4.2：内存的实现一律逐条扫描 | `scanMemorySearch` 照样扫描，但 `method` 照 SQLite 的规则报（词都 ≥ 3 个字报 `fts`） | 工具输出和 SQLite 一样，测试能对照。I 块后来让 FakeHost 直接用 `memory/search.ts` 的规则，`types.ts` 的注释也改了（见"I 块"） |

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

D2 块（决策函数 `09e38fb965cb`、运行时 `d07797f8af0f`，审查修复 `03de13be5b14`，合入 `6498072a7dcd`）写了 core `handlers/compaction.ts` 的四条命令（`dot.compact`、`dot.compaction.update`、`dot.session.compacted`、`dot.compaction.fail`）。还改了 core `handlers/dot.ts`：`dot.turn.record` 按 `purpose` 处理，上下文超长不再进 `context_full`，去掉 `usage_warning`，压缩期间拒绝新开会话。`helpers.ts` 只在 `callerDot` 里加了一句注释。server 这边新加 `dot/compaction/summarize-in-prefix.ts`，改了 `runtime.ts`、`manager.ts`、`testing/fake-host.ts`；审查修复加了 `stream.test.ts`，`stream.ts` 只改了注释。

第 11 节没把下面这些文件分给 D，D2 也改了：

- core `handlers/results.ts`：`dot.compact` 的结果处理原来是占位 `() => {}`。现在动作失败或被取消、压缩又还没结束时，在这里调 `failCompaction`，紧急压缩进 `context_full`。不这样做，执行器放弃的压缩会让 Dot 一直 `compacting`。
- core `handlers/reconcile.ts`：重启对账调 `reconcileCompactions`（7.10、8.8 第 2 条），启动摘要多一行"N 个 Dot 的压缩在重启后接着做。"。
- core `patrol.ts`：`patrolDueAt` 在 `compacting` 时返回"正在压缩"，照 7.7 跳过巡检。
- core `index.ts`：导出 `compactionHandlers`，让 FakeHost 的四条压缩命令直接调 core 的决策函数。
- server `effects/registry.ts`：去掉占位 `"dot.compact": async () => ({})`，改由 `dotEffectHandlers` 提供；第 85 行过时的注释也改了。
- server `dot/testing/faux.ts`：测试环境的动作分派加一支，把 `dot.compact` 交给 `DotRuntimeManager.compact`。不加的话，server 单测里的压缩动作没人执行。
- testkit `test/s21-provider-errors.test.ts`（F 块的文件）：旧的两个"上下文超长"用例期望 Dot 进 `context_full`，D2 以后不成立了，所以重写了（见下面"3. 测试"）。
- core 的测试 `decide.test.ts`、`m2-a-dot.test.ts`、`m3-step0.test.ts` 跟着改了期望。

整体对抗审查（见后面"整体对抗审查"）又改了这一节的几处：被压缩打断的输入、失败后接着做的通知、每批的计数、静默超长、紧急压缩摘要的覆盖起点。下面两张表写的是 D2 合入时的样子，改过的地方以那一节为准。

### 1. 和 m3-spec 不一致的地方

| 位置 | spec 怎么写 | 实际怎么做 | 为什么 |
| --- | --- | --- | --- |
| 静默超长 | 7.9 第 3 种：用 `isContextOverflow(msg, 窗口)` 查；回复里有工具调用的 `resume=true` | `silentOverflow`：`isContextOverflow` 认的照算；另外停止原因是 `toolUse`、`input + cacheRead` 超过窗口的也算 | pi-ai 的 `isContextOverflow` 只认 `stop`（和没有输出的 `length`），带工具调用的回复它认不出，spec 要的 `resume=true` 那一支就走不到 |
| 影子 Agent 只发一次请求 | 7.5 第 2 步：靠 `beforeToolCall` 挡掉所有工具调用并 `terminate` | 另加 `finishTurn: () => ({ action: "end" })`，第一次回复处理完就结束 | 参数不合 schema、工具不存在的调用，pi 在调 `beforeToolCall` 之前就给了出错结果，`terminate` 管不到 |
| 存记忆那一轮截停 | 7.4：到了上限就截停（`agent.abort()`） | 不调 `abort()`。暂停、请求次数、硬上限在 `checkFlushRequest` 里查，到了这次请求不发出去（回一条 aborted 的回复）；工具调用次数在 `beforeToolCall` 里 `block` 加 `terminate`。两种都记 `cut_short` | 在请求发出之前拦下，超出的那次请求不花钱；悬着的调用由 pi（被挡下的）或 `fillMissingToolResults` 补上结果 |
| 什么时候跳过存记忆 | 7.4：你手动压缩时 Dot 在 `paused`、`error`、`context_full` | 不管哪种触发，发起时 Dot 在这三种状态就跳过（core 的 `skipFlush`）；发起以后、存记忆那一轮开始之前暂停的，记 `cut_short`（`stepFlush`） | 这三种状态下运行时没有正式 Agent；7.7 说暂停时截停在下一次请求前 |
| 紧急压缩的摘要失败几次 | 7.9：直接用 `serialized`，没说失败了再不再试 | 序列化的摘要试两次，第二次提示词末尾加"不要调用任何工具"；请求没发出去的（窗口放不下）不再试。不是紧急压缩的 `serialized`（估算放不下，或者 `in_prefix` 两次都失败）只试一次 | 和 `in_prefix` 一样给一次重试；紧急压缩只有这一种办法 |
| 紧急压缩没有可摘要的内容 | 7.9 只说预算 ≤ 0 时失败 | 触发它的那一批之前没有别的消息（比如会话的第一批就超长）：`generateSerializedSummary` 报"没有可以摘要的内容"，压缩失败，Dot 进 `context_full` | 照"紧急压缩失败"处理。另一种做法是不要摘要、只把这一批带进新会话，还没定（见"还没做完的"）。s21 和 `runtime.test.ts` 的"上下文超长"用例因此都先跑一轮正常的 |
| 手动压缩时还在跑的普通一轮 | 7.14 第 5 条：正式 Agent 的 `streamRequest` 在 `compacting` 时只查硬上限和存记忆的两个上限 | 只有存记忆那一轮走 `checkFlushRequest`。还在跑的普通一轮照常走 `checkBeforeRequest`，查失控保护和日花费，也照常计每批的请求数；另外暂停了就停下，超过硬上限只停下这一轮（不写 `runAbort`、不转紧急压缩）。`doReconcile` 看到 `paused` 会中止这一轮 | 那一轮是平常的工作，不是压缩的请求，不该因为碰上压缩就绕开失控保护（审查发现的） |
| 手动压缩碰上退避重试 | 7.12：这一轮自然结束后才开始，不中途打断 | 不再等、不再重试：`doReconcile` 调 `cancelSleep()`，抽水退出时 `yieldToCompaction` 把这一轮记成 `aborted`，输入留在上下文末尾，换完会话后在新会话上回复 | 等退避再重试的话，存记忆那一轮会跑在这一轮里面，输入也会困在旧会话里（审查发现的） |
| 压缩失败后接着做 | 7.8：Dot 照常在旧会话上继续（resume 时 `continue()`） | `resume`、不进 `context_full`、存记忆那一轮跑过（`flushFromOrdinal` 不是 null）的，先在旧会话追加一条平台通知 `COMPACTION_FAILED_RESUME_TEXT`（kind `compaction`，不是投递，角色照存记忆那条通知的规则），再 `continue()`。没有正式 Agent（暂停了）的只落库，恢复后重建时以它结尾，照常续跑 | 旧会话以存记忆那一轮结尾，直接 `continue()` 的话，Dot 会停在存记忆那一轮的回复上，或者接着存记忆的对话。spec 没写这条通知，7.8 要补 |
| 不接着做的压缩产生的新会话 | 7.6：新会话 resume 时直接 `continue()` | `resume=false` 的新会话，只要保留了原文、原文以没有回复的输入结尾，也接着做（m1-spec 3.10 第 5 步）；只有种子（`cutOrdinal` 为 null）、还没成功过一次请求的才等新投递（`holdAfterCompaction`） | 手动压缩打断了退避重试、从 `error`/`context_full` 手动压缩、手动压缩时你暂停了正在跑的一轮，这几种情况输入已经标为送达，不接着做就要等下一条投递才有回复 |
| `dot.compact` 动作的处理函数 | 8.5：不抛错，失败时提交 `dot.compaction.fail` 后正常返回 | 执行器关停（`signal` 中止）时，"等这一轮跑完"和"等清除泄露做完"两处都不再等，抛"DotRuntime 已经停止"。执行器把这次执行标成放弃，重启后重跑 | 不然关停会一直等正在跑的那一轮（审查发现的）。重跑照 7.10 接着做 |

### 2. spec 没写清、自己定的名字和形状

| 名字 | 位置 | 形状和说明 |
| --- | --- | --- |
| `settleTurns(d, c)` | core `handlers/compaction.ts` | 压缩完成或失败时汇总轮次：已经记下的 `turnIds`，加上旧会话上压缩开始以后 `purpose` 不是 `batch` 的轮次；`costUsd` 按这些轮次加总。摘要那一轮失败时运行时没机会再推进一次阶段把它记上，靠这里补 |
| `failCompaction(d, c, reason, toFull)`、`toContextFull` | core `handlers/compaction.ts` | `dot.compaction.fail`、`dot.compact` 的结果处理、重启对账共用。进 `context_full` 时你暂停的保持 `paused`，状态变了照 `noteDotHealthChange` 告诉总 Dot |
| `reconcileCompactions(d)` | core `handlers/compaction.ts` | `compacting` 的 Dot：有没结束的 `dot.compact` 动作就接着做；没有的记失败"重启时没有找到进行中的压缩"。返回接着做的 Dot 个数，写进启动摘要。它和 `failCompaction` 只在这个文件里导出，没进 `core/src/index.ts` |
| `dot.compact` 动作的结果处理 | core `handlers/results.ts` | 失败或被取消、压缩还没结束：原因"压缩动作失败：…"或"压缩动作被取消：…"；紧急压缩进 `context_full` |
| FakeHost 的压缩命令 | `testing/fake-host.ts` | 四条压缩命令直接调 core 的 `compactionHandlers`，拒绝原样转过来（`coreRule`） |
| `DotRuntimeManager.compact(dotId, compactionId, signal?)`、`DotRuntime.compact(compactionId, signal?)` | `manager.ts`、`runtime.ts` | `dotEffectHandlers` 多了 `dot.compact`。Dot 不存在时直接返回；manager 已经停了时抛"DotRuntime 已经停止" |
| `DotRuntime.whenSettled()` | `runtime.ts` | `manager.whenIdle(dotId)` 改成调它：除了等抽水和命令提交，还等正在做的压缩（`compactTasks`）。testkit 的 `Scenario.settle` 靠它等压缩做完 |
| 运行时的四段文字 | `runtime.ts` | `COMPACTION_FLUSH_TEXT`（7.4 的原文）、`FLUSH_TOOL_BLOCK_TEXT`、`COMPACTION_FAILED_RESUME_TEXT`、`SERIALIZED_REQUEST_NOTE`。序列化的摘要请求在旧会话上只留 `SERIALIZED_REQUEST_NOTE` 这句占位和回复（都是 excluded），请求正文不再存一遍 |
| 影子 Agent | `compaction/summarize-in-prefix.ts` | `generateInPrefixSummary(input)`、`InPrefixSummaryInput`、`InPrefixSummaryResult`、`ShadowHooks { streamFn, beforeToolCall, finishTurn }`、`SHADOW_TOOL_BLOCK_TEXT = "摘要请求不能调用工具"`。影子 Agent 由调用方用 `DotRuntime` 的 `agentOptions` 同一个拼法建，只换这几个钩子；`streamFn` 加 `cacheRetention: "long"`、`disableContinuation: true` |
| `FlushRun`、`checkFlushRequest` | `runtime.ts` | `FlushRun { requests, toolCalls, maxRequests, maxToolCalls, cut }`；拒绝的原因写进那条 aborted 回复，比如"存记忆那一轮的模型请求达到上限（N 次），截停" |
| 硬上限的说法 | `runtime.ts` 的 `hardLimitText` | "上下文估算约 N token，超过上限 H（窗口 W 的 P%）"；转紧急压缩时末尾加"，转紧急压缩" |
| 摘要那一轮 | `runtime.ts` | `purpose = compaction_summary`，记在旧会话上；`contextTokens` 是 null（摘要请求的上下文不是正式会话的）；没生成摘要时 `errorKind = other`，`errorMessage` 是最后一次失败的原因 |
| `otherPayloadBytes` | `runtime.ts` | 传给 `prepareNewSession` 的是 `{ compactionId, newSession: { …buildSessionContent 的结果, contextTokens: 0 }, seedCount: 1, cutOrdinal: 0 }` 的 UTF-8 字节数；紧急压缩的摘要用 `emergencyStartOrdinal` 当 `beforeOrdinal` |

### 3. 测试

- `core/test/m3-d-compaction.test.ts`：发起压缩、阶段推进、换会话、失败、各种上限、`dot.turn.record` 的 `purpose`、压缩期间、重启对账。
- `server/src/dot/runtime-compaction.test.ts`：在单测这一层走场景 75–77、80–85 的主要路径，加上审查修正的 7 个回归用例（手动压缩时还在跑的那一轮 5 个，要接着做的压缩失败 2 个）。失控保护那个用例只核对 `status` 和 `pauseReason`：FakeHost 的 `dot.pause` 不发 `dot_auto_paused`。
- `server/src/dot/stream.test.ts`：没有读数时估算含系统提示词和工具集；有读数时从读数接着算；pi Agent 发请求时，消息开头是带系统提示词和工具声明的 system 消息（估算靠这一点，钉住 pi-ai 1.5.2 的行为）。
- `runtime.test.ts` 的两个"上下文超长"用例改成紧急压缩，先跑一轮正常的。
- testkit s21 现在 6 个用例：三个退避重试的没变；"上下文超长"和"超过九成五"改成紧急压缩后在新会话上重试成功；新加"紧急压缩后仍然超长才进 `context_full`，新开会话后恢复"。后两个用 40000 的窗口、`reserveTokens` 1000。合入 F1 后，`4daa0173e6a0` 把摘要请求的回复改放 `onSummary` 队列（F1 的假模型按请求种类分队列）。

## E 块：记忆和压缩的 HTTP 接口和网页

E 块（`0488feba3e08`、`3ad785a65f39`，审查修复 `b77b47fb478b`）改了 `server/src/http/`（新加 `memory-reads.ts`），新加 `web/src/pages/memory/`、`web/src/pages/dots/compaction.ts`、`web/src/lib/compactConfirm.ts`、`web/src/lib/memoryTool.ts`、`web/src/pages/settings/MemorySettings.tsx`，改了对话页、通知卡、总 Dot 面板、缓存更新和 `styles.css`。E 开工时 A 块还是占位，所以 HTTP 测试用的是假的命令总线。

### 1. 和 m3-spec 不一致的地方

| 位置 | spec 怎么写 | 实际怎么做 | 为什么 |
| --- | --- | --- | --- |
| 网页缓存失效表 | 8.3：写在 `contracts/src/cache.ts` 的 `planCacheOps` | 写在 `web/src/api/cacheUpdates.ts` | `planCacheOps` 一直在那里；`contracts/src/cache.ts` 是模型前缀缓存的有效期 |
| 清理记忆文字的位置 | 3.7：在 HTTP 层的 `payloadFor` 里做 | 在 `payloadFor` 之后调 `cleanMemoryText`（`registerCommandRoutes` 里），档案的理由也清 | 一处覆盖 `MEMORY_TEXT_FIELDS` 列的几条命令；理由会进 git 提交说明 |
| "现在压缩"的位置 | 9.2：对话页"菜单加'现在压缩'" | 头部的按钮；`context_full` 横幅显示时隐藏（横幅里有"重试压缩"），压缩中不可点 | 对话页没有菜单 |
| "没有上下文窗口信息"的提示 | 7.1、7.12：窗口为 0 时网页提示"这个模型没有上下文窗口信息，按 N token 触发压缩" | 没有显示 | `DotListItem` 只有 `compactionTrigger`，分不出窗口为 0；加字段要改契约。I 块补上了（见"I 块"） |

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
| `newestFirst`、`lastFailedCompaction`、`savedMemoryCount`、`compactionDividerText` | `pages/dots/compaction.ts` | 压缩记录按 `startedAt` 取最新的；"存了 K 条记忆"数这个 Dot 仓库里命令编号属于旧会话、消息序号 ≥ `flushFromOrdinal` 的写入。M5 补：外部大脑的 MCP 编号（`cmd:dot:<会话>:mcp:…`）没有消息序号，`savedMemoryCount` 多一个参数，传旧会话从 `flushFromOrdinal` 起的消息（`useDotMessagesFrom`，`after = flushFromOrdinal - 1`，和"存记忆那一轮"的折叠区共用缓存）：编号出现在其中某条 `toolResult` 的 `message.opendots.commandId` 上，或者 `at` 不早于序号 = `flushFromOrdinal` 那条消息的 `createdAt`，就算；消息还没读到时不算。只在读到的写入里有旧会话的 MCP 编号时才去读（`needsFlushMessages`），API 大脑的分隔线不多发请求 |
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

F 块分两半。前一半 F1（测试外壳和场景 68–74、86、87、89；`f4d4d5679550`、`50fe1d9acd00`、`9206368840fc`、`702dd201677d`，审查修复 `99ea56813bf7`，合入 `31b690d046cc`）只改了 `packages/testkit`：改 `src/faux-dot.ts`、`src/scenario.ts`（`Scenario.create` 接上 `useSessions`）、`src/index.ts`，新加 `src/scenario-memory.ts`、`src/faux-dot.test.ts` 和场景 68–74、86、87、89 的十个测试文件。F1 开工时 D2 还没合入，`dot.compact` 还是占位，所以要压缩的那几半先记成 `test.todo`。s21 是 D2 改的；合入 F1 以后，`4daa0173e6a0` 把它的摘要回复改放 `onSummary` 队列。下面 1–3 节只说 F1；后一半 F2 见下一节。

### 1. 和 m3-spec 不一致的地方

| 位置 | spec 怎么写 | 实际怎么做 | 为什么 |
| --- | --- | --- | --- |
| 假模型认请求的种类 | 10.1：按最后一条批次消息里的 `kind=compaction_flush` / `kind=compaction_request` 认 | `requestKind` 还要求这一批之后只有带工具调用的助手消息和工具结果；只认这一批真 nonce（批次标记里的，没有标记时取第一项的）、`source=platform` 的条目（`platformItemKinds`）；只有一条以 `<conversation>` 开头的用户消息的，算 `summary_serialized` | 存记忆那一轮结束后压缩失败、在旧会话上接着请求时，最后一批可能还是那条通知，不该再取存记忆的脚本；用户话里写的标记不能冒充平台的通知；序列化的摘要请求里没有批次 |
| 序列化摘要请求认 Dot | 10.1 没说 | 按请求选项里的 `sessionId` 认（`useSessions`，`Scenario.create` 接到读模型的 `dotSessions`） | 序列化请求的系统提示词是摘要专用的，没有"你的角色"那一行 |
| 68、72、86 压缩那一半 | 10.2：下次压缩后出现新条目 / 是新版档案；摘要里的密钥值换成占位 | 记成 `test.todo`，标题写明在本文件补、走 `dot.session.compacted`；68、72、73 先用手动新开会话（`dot.session.start_new`）核对新系统提示词 | F1 写的时候压缩运行时还没合入；新开会话也按读模型现在的样子生成系统提示词 |
| 70：FakeHost 和 SQLite 一样 | 10.2：结果一样 | 每个查询都比办法、命中的编号和每条的片段，走扫描的还比顺序，至少 6 个查询走扫描；`"`、`*`、`NEAR` 那几个查询核对确切的命中。FakeHost 有两处不一样，记成两个 `test.fails` | FakeHost 的 `scanMemorySearch` 只按词长定办法，含控制字符的词报 `fts`，SQLite 报 `scan`；FakeHost 的 `memorySnippet` 遇到小写后变长的字（`İ`）截的是小写那一份，没命中时返回空串，`memory/search.ts` 返回正文开头。第二处的 `test.fails` 只覆盖 `İ`。I 块修好了这两处，两个 `test.fails` 改成了 `test` |
| 87：M2 的库 | 10.2：从 M2 的库升级 | 照场景 61 的办法造：同一个数据目录先用现在的代码跑出事件，再只跑 001–005 建一个新库，按列名抄共有的表，事件和读模型去掉里程碑 3 的字段，投影版本写回 4。会话的工具集不退回第 2 版（那是场景 85 的事） | 要一个 M2 的库；场景 61 已经这样造过 M1 的库 |
| 87：trigram 不可用 | 10.2：不可用时报友好的提示 | `vi.spyOn(DatabaseSync.prototype, "exec")`，碰到 `tokenize = 'trigram'` 时抛"no such tokenizer: trigram"。启动失败后直接打开 `dataDir/opendots.db`（`migrate: false`）核对：迁移还是 1–5、没有新表、投影版本 4、Dot 没有 `compacting`。对照：不经过自检直接跑迁移，报的是 SQLite 的原始错误 | 测试机的 Node 本来支持 trigram，只能注入 |
| 89：两种崩溃 | 10.2：写文件后、提交前崩溃；提交后、结果回写前崩溃 | 在总线上吞掉 `memory.commit` 的 `effect.result`，动作在库里还是 `running`，git 已经提交，这是"提交后、结果回写前"；再在重启前 `git reset --soft HEAD~1`、把条目文件和 `index.md` 写坏一半，这是"写文件后、提交前"。然后 `restart({ crash: true })` | 测试里不真的杀进程，用这两种状态模拟 |
| 不写主目录 | 第 10 节开头：测试里再核对一次没有写主目录 | 场景里没加。现有的核对在 `server/src/memory/repo.test.ts`：整个文件把 HOME 指到空的临时目录，结束时核对没写东西 | F1 报告说清除泄露的单测核对了，实际在 `repo.test.ts` |

### 2. spec 没写清、自己定的名字和形状

| 名字 | 位置 | 形状和说明 |
| --- | --- | --- |
| `FauxRequestKind`、`requestKind(ctx)`、`isSummaryKind`、`FLUSH_ITEM_KIND`、`SUMMARY_REQUEST_ITEM_KIND` | `faux-dot.ts` | 四种：`batch`、`memory_flush`、`summary_in_prefix`、`summary_serialized`，认法见上一节 |
| 三个脚本队列 | `faux-dot.ts` 的 `StepQueue` | `script`/`say`/`call` 给平常的请求；`onFlush`、`flushWith(calls, { reply, oneMessage })` 给存记忆那一轮；`onSummary` 给摘要请求（两种办法共用）。共用的和每个 Dot 的（`for(dotId)`）都有这三个。用完时各有默认：`fallback` 回"好的。"，`flushFallback` 回"没有要存的。"，`summaryFallback` 回 `fauxSummary()` 的六节摘要 |
| `kindOverride` | `FauxDotModel` | `(req: UsageRequest) => FauxRequestKind \| null \| undefined`，在 `streamSimple` 里改认法；结果决定取哪个队列，也记进 `requestKinds`、`payloads` |
| 脚本化用量 | `faux-dot.ts` | `withUsage(step, spec)`；`UsageSpec` 是固定的 `ScriptedUsage`，或者看了请求（`UsageRequest { ctx, kind, dotId }`）再定。步骤上的优先，然后是 `FauxDotScript.usage`、`FauxDotModel.usage`。没写的 input、cacheRead、cacheWrite 记 0，output 用 faux provider 的估算，totalTokens 是四项之和，花费记 0、由 runtime 按单价算。只有带了用量的请求才多包一层流，别的测试的时序不变 |
| 现成的回复 | `faux-dot.ts` | `fauxContextOverflow(tokens, maximum)`（Anthropic 的原文）、`fauxSilentOverflow(window, reply)`（停止原因 `stop`，input 是窗口 + 1）、`fauxProviderError`、`fauxEmptyReply`、`fauxLengthCut`、`fauxSummaryCallsTool`、`fauxSummary`/`fauxSummaryText`（`FAUX_SUMMARY_HEADINGS` 六节）、`flushSteps` |
| 完整负载 | `faux-dot.ts` | `FauxRequest { n, dotId, kind, model, context, options }`（options 去掉 signal 和函数）；`payloads`、`requestKinds`、`payloadsOf(kind, dotId?)`；`requestPayloadJson(r, { dropTrailing, omitOptions })`；`prefixMismatch(earlier, later)` 比模型、选项（默认不比 `disableContinuation`）和前一次的每条消息，一样返回 null，不一样返回第一处不同 |
| `FauxDotModelOptions.contextWindow`、`compat` | `faux-dot.ts` | 窗口默认 128000；`compat` 原样并进模型的 `compat`，比如 `{ supportsMidConvoSystemMessages: true }` 让只含平台通知的批次走 system 角色 |
| 记忆场景的便利方法 | `scenario-memory.ts` | git（用系统的 git，不读全局配置）：`memoryRepoDir`、`memoryGitLog`、`commitTrailers`、`memoryGitClean`、`gitObjectsContain`、`gitShow`；仓库：`memoryWritesOf`、`repoHistoryMismatch`、`waitCommitted`、`repoFile`、`parseEntryFile`；网页：`webClient`（配对换 Cookie，写请求自动补 `commandId`）；以 Dot 的身份提交：`dotCommandId`、`dotSubmit`；提示词和批次：`systemPromptText`、`promptSection`、`promptSectionItems`、`requestBatches` |

### 3. 测试

- `testkit/src/faux-dot.test.ts`：四种请求和三个队列的默认回复；用户话里冒充的平台通知不算；`kindOverride`；序列化请求按 `sessionId` 认 Dot；脚本化用量的优先级；两种超长回复 pi-ai 都认得；`prefixMismatch`。
- s69 两条路都走：经过模型的工具调用，和以 Dot 的身份直接提交命令（`dotSubmit`），核对被拒的命令不动事件序号。
- s70 的搜索同时调 `store.searchMemories` 和 FakeHost 的 `scanMemorySearch` 对照；重放 `memory.usage`（同一个命令编号）命中回执（`duplicate: true`），不重复计数。
- s71、s72、s73、s86 起 HTTP（`http: true`），你的操作用 `webClient` 走真的接口：409 和撤销、档案投递和作废、确认档案、`POST /maintenance/purge-leak`。
- s87 看迁移 006 和 trigram 自检；s89 看记忆仓库的三种崩溃，用系统的 git 核对历史和写入记录一一对应（`repoHistoryMismatch`）。

## F2（场景 75–85、88）

F2 只改了 `packages/testkit`，分两段：

- F2a（`1f7fc79bd153`，审查修复 `b30a2c428b2a`，合入 `11ff293b3ea9`）：场景 75–79，补上场景 68、72 压缩那一半；新加 `src/scenario-compaction-f2a.ts`。
- F2b（`45ed9c2776fb`，审查修复 `fb366f43637c`，合入 `d27ffffd1962`）：场景 80–85、88，补上场景 86 压缩那一半；新加 `src/compaction-f2b.ts`。

两个新文件都不从 `src/index.ts` 导出。F2 没发现产品代码的问题，没有 `test.fails`，testkit 里也不再有 `test.todo`。整体审查后来又改了场景 78（`5484fda7f65a`）、80（`e9b8170c400b`、`9e4c6d0c12e1`）、81（`94f9691e1bd5`），见"整体对抗审查"。

### 1. 和 m3-spec 不一致的地方

| 位置 | spec 怎么写 | 实际怎么做 | 为什么 |
| --- | --- | --- | --- |
| 77：压缩期间的巡检 | 7.7：巡检跳过这一次，记 `timer.skipped`，原因"正在压缩" | 看门狗按 `patrolDueAt`（`core/src/patrol.ts`）判断，压缩期间它返回"正在压缩"，看门狗根本不提交巡检。只有赶在压缩开始前发出的 `watchdog.fire`（规则 `model_patrol`）才由决策函数跳过，记 `timer.skipped`"正在压缩"。s77 用 `holdCommand` 卡住这条命令，造出这个先后 | 平常没有要跳过的巡检，只能造这个竞争 |
| 75：`maxTokens`、`toolChoice` | 7.5 第 1 步、第 12 节第 5 项：和正式请求一样 | 两次请求里这两项都是 undefined，s75 只能核对两边相等 | pi-agent-core 两项都不传 |
| 紧急压缩：触发它的那一批 | 7.6"紧急压缩例外"：那段输入原样复制进新会话 | 这一批照"不让两条用户消息挨着"并进种子那条用户消息（`placeSeed`），逐项并入，不另成一条消息 | 种子是用户消息，这一批也是 |
| 81：第二次超长 | 7.9：新会话第一次请求还放不下，进 `context_full` | s81 里第二次是请求前的硬上限估算拦下的，没有发出请求 | 估算已经超过硬上限 |
| 80：追加时内存里的 `nextOrdinal` 过时 | 7.5：不往后推，正式 Agent 的下一次追加会因为"消息序号应为 N"被拒、进 `broken()` | 不会被拒：那次追加的命令编号 `cmd:dotmsg:<sid>:<ord>`（`ids.dotMessageAppend`）和影子 Agent 那条消息的一样，被当成重复命令接受，消息悄悄丢了。s80 用 `expectContiguous` 和 `expectRoundsKept` 核对序号连续、每一轮都在 | spec 写的失败方式不对；runtime 本来就往后推，测试按实际会出的问题核对 |
| 83：命令中途硬杀进程 | 7.5：`excluded` 一条命令里就标好，两步之间崩溃会留下没排除的"请总结" | 场景层面造不出命令中途的硬杀。s83 靠 `appendExcluded` 一条命令写好 `excluded` 这一点；审查修复在 `beforeStart` 里截掉事件来模拟硬杀：存记忆那一轮记成 `aborted`"平台重启"，悬着的工具调用补上结果 | 测试里不真的杀进程 |
| 86：压缩中途清除 | 3.7：清除先停下 runtime，恢复后从改写过的读模型重新读再提交 | 改写在换会话之前；`leak.purged` 发布在换会话的事件之后。s86 核对所有换会话的事件都是干净的 | 按实际的先后核对 |

### 2. spec 没写清、自己定的名字和形状

| 名字 | 位置 | 形状和说明 |
| --- | --- | --- |
| F2a 的便利方法 | `src/scenario-compaction-f2a.ts` | `compactionsOf`、`sessionRows`、`rowText`、`rowItems`、`rowToolCalls`、`effectsOf(sc, commandId)`、`effectsOfType`、`messageTokens`、`newSessionEstimate`、`patchSettings`、`StepGate`、`boardSectionOf`、`HeldCommand`、`holdSubmit`。`SPEC_READ_TOOLS`、`specReadPlaceholder`、`copiedMessage`、`copiedTokens` 照 spec 的原文写，不引用产品代码的常量，产品改了说法测试会失败 |
| F2b 的便利方法 | `src/compaction-f2b.ts` | `patchSettings`、`setTrigger`、`replyAt`、`sessionRows`、`rowText`、`rowItems`、`hasItemKind`、`requestHasItemKind`、`requestTools`、`compactionsOf`、`receiptsOf`、`effectsOf(sc, effectType)`、`StepGate`、`setWindow`。有几个名字和 F2a 的重了、签名不一样（比如 `effectsOf` 一个按命令编号、一个按动作种类），两个文件各用各的 |
| 直接引用没导出的源文件 | 场景测试 | s78 引 `server/src/dot/stream.ts` 的 `estimateTextTokens`；s79 引 `batch.ts` 的 `localTimeWithOffset`；s75、s79 引 `pi-prompts.ts` 的提示词；s75 引 `prepare.ts` 的 `SEED_INTRO` 和 `runtime.ts` 的存记忆通知；s72 引 core 的 `STALE_PROFILE_DROPPED_REASON` |

### 3. 测试

- 各场景的用例数：s68 2、s72 2、s75 1、s76 1、s77 4、s78 5、s79 2、s80 5、s81 3、s82 5、s83 5、s84 5、s85 2、s86 3、s88 1。
- s75 核对新会话的档案条目是 `source: "user"`、`kind: "user_profile"`、`attrs: { rev: "1" }`（场景 73 的"压缩后的新会话标 source=user"在这里一并核对）。
- 关停时正在跑的摘要请求被中止：那一轮记 errorKind `other`，原因是 `getSummarizationFailure` 给的"摘要请求被中止"，不是 `aborted`。
- 审查修复：F2a 的 s78 第 1、3 个用例核对 `effectsOf(sc, ids.dotCompactionSwap(c.id))` 是 `[]`（换会话时不排唤醒的那一支）。F2b 的 s85 从第 2 版提示词里去掉档案和索引两节，并在升级前记一条记忆；s83 用 `beforeStart` 截事件模拟硬杀；s80 核对没有被拒的追加，加 `expectRoundsKept`；s86 把泄露值写进一条记忆的标题和描述。

### 4. 场景 68、72、86 压缩那一半

- s68（F2a）：压缩后新系统提示词的索引里有会话中途记的和存记忆那一轮记的条目，没有删掉的那条。旧会话上的所有请求，包括存记忆那一轮和摘要请求，都还是旧的系统提示词。
- s72（F2a）：还没送出的第 1 版档案投递作废，原因 `STALE_PROFILE_DROPPED_REASON`，新提示词是第 1 版。第二次压缩卡在 `dot.session.compacted`（`profileRev` 1）时档案改到第 2 版：第 2 版的投递留着（held），换完会话后以 user 角色送进新会话。
- s86（F2b）两个用例：一个是摘要里有泄露值，清除后摘要、新会话的种子、旧会话里的摘要回复都换成占位；一个是清除时摘要请求正在跑，清除等这一步做完、在换会话之前改写，换会话的事件都是干净的。

## I 块：集成遗留

I 块（`040936271e3c`，审查修复 `fca48d9041c2`，合入 `f772cfe30060`）收拾 D1、D2、E、F1 留下的、要几块一起改的地方。

### 1. 和 m3-spec 不一致的地方

| 位置 | spec 怎么写 | 实际怎么做 | 为什么 |
| --- | --- | --- | --- |
| 含控制字符的查询 | 4.2 第 2 步：每个词都 ≥ 3 个字就用 FTS5 | 有控制字符（`\p{Cc}`）的词走逐条扫描（`canUseFts`），FakeHost 也报 `scan` | FTS5 的查询解析器把 U+0000 当成字符串结尾，加了引号也一样 |
| FakeHost 和 SQLite 的已知差别 | 4.2：两个实现结果一样 | FTS5 trigram 逐字折叠大小写，和 JS 的 `toLowerCase` 不一样：查 `"i̇stanbul"` 在 FakeHost 命中，SQLite 走 FTS 命中不了。FakeHost 按更新时间排，SQLite 走 FTS 时按 bm25 排 | 没改，记在这里 |
| 窗口 | 7.1：窗口取模型的 `contextWindow` | 运行时和 HTTP 层都用 `windowOfModel(ref, model)`（`server/src/http/memory-reads.ts`）：Dot 的模型配置（`ModelRef`）上的 `contextWindow` 覆盖值大于 0 就用它，然后是解析出的模型的，都没有为 0。`compactionTriggerOf` 把不大于 0 的窗口都当 0 | 两边以前各算各的；解析出的模型没有窗口时运行时的触发点会是 NaN |
| 生产环境的窗口 | 7.1 没说 | HTTP 层不读密钥（`builtinContextWindow`，照 `resolveDotModel` 解析）。缺密钥的 Dot 运行时窗口是 0，网页显示的是目录里的窗口 | 列表接口不该为了窗口去解密钥；这处差别留着 |
| "没有上下文窗口信息" | 7.1、7.12：窗口为 0 时提示 | 只在 `contextWindow === 0` 时显示（SSE 推来的、没有这个字段的不显示），N 是列表的 `compactionTrigger`，没有会话时用 `warnAbsoluteTokens`；`DotHeader.tsx` 画成 `<div className="banner tone-muted">` | `DotListItem` 加了 `contextWindow` |
| `context_full` 的横幅 | 7.8：手动重试失败，横幅照旧 | `contextFullText` 用最新那条 `context_full` 通知的原文；之后又有重试失败的，末尾加一句"最近一次重试压缩没有成功：<原因>。" | 横幅不变会让人以为重试没做 |
| 分隔线的"存了 K 条" | 9.2 | 按页取写入历史，直到覆盖这次压缩（`writesCoverCompaction`）；截停的写"存了 K 条记忆（存记忆那一轮被截停）"；K 数所有写入，删除也算 | 以前只看第一页，写得多时 K 会少 |

### 2. spec 没写清、自己定的名字和形状

| 名字 | 位置 | 形状和说明 |
| --- | --- | --- |
| `windowOfModel(ref, model)` | `server/src/http/memory-reads.ts` | 见上表。运行时的 `build`、`switchModel`、压缩用的窗口、`windowOf`，HTTP 层的 `builtinContextWindow`、`contextWindowVia` 都用它。`app.ts` 只在 `resolveModel` 被换掉（假模型）时传 `contextWindowOf: contextWindowVia(opts.dot.resolveModel)` |
| `DotListItem.contextWindow` | `contracts/src/routes.ts`、`http/schemas.ts`、OpenAPI | `Dot & { toolsetVersion; compactionTrigger; contextWindow: number }`，0 表示没有窗口 |
| `noContextWindowText` | `web/src/pages/dots/compaction.ts` | "这个模型没有上下文窗口信息，按 N token 触发压缩" |
| FakeHost 的搜索 | `server/src/dot/testing/fake-host.ts` | 直接用 `memory/search.ts` 的 `searchTerms`、`canUseFts`、`scanMemories`、`memorySnippet`，旧名字留作别名。片段遇到 `İ` 截原文，没命中时返回正文开头；空查询报 `fts`。审查修复：先按 `type` 筛再取 500 条，走 FTS 的查询不受 500 条的限制 |
| FakeHost 的 `dot.pause` | `fake-host.ts` | 写 `dot_auto_paused` 通知（core 的标题和正文），不告诉总 Dot |
| web 的 `test` 脚本 | `packages/web/package.json` | `"test": "vitest run"`，`pnpm --filter @opendots/web test` 能跑了 |

### 3. 测试

- 新加 `server/src/dot/runtime-window.i.test.ts`：解析出的模型没有窗口时触发点不是 NaN。
- 新加 `server/src/http/context-window.i.test.ts`：9 种模型配置下，HTTP 层不取密钥的 `builtinContextWindow` 和运行时的算法（`resolveDotModel` 解析，再 `windowOfModel`）算出的窗口一样。`builtinContextWindow` 照 `resolveDotModel` 解析以后，目录里的模型不再因为配了 `baseUrl` 退回 128k。
- 场景 70 的两个 `test.fails` 改成 `test`。
- `http/reads.ts`、`server/src/types.ts` 过时的注释改了。

## 真实模型验收脚本

`0ff4532ff057`，审查修复 `8e077f54fbe7`，合入 `b3d2b4ff3657`。照 m3-spec 12.1 的第 1–8 步写，**还没真的跑过**：要你先同意调用模型。

- **入口：** `packages/testkit/e2e/real-m3-acceptance.ts`。流程和检查在 `e2e/m3-acceptance/run.ts`；`dry.ts` 是干跑；`analyze.ts` 是纯函数（估算、触发点和窗口的取值、摘要的几节、用量合计）；`web.ts` 走平台自己的 HTTP 接口，另找空端口，不用 7787。干跑的测试在 `test/e2e-m3-acceptance-dry.test.ts`。
- **干跑：** `OPENDOTS_E2E_DRY=1 node packages/testkit/e2e/real-m3-acceptance.ts`。用假模型，不联网，不读真的密钥文件。信息搜集的模型也换成桩，一调就抛"干跑不该发信息搜集请求"；`runM3Acceptance` 不许只换掉 Dot 的模型就干跑。`0ff4532ff057` 时干跑通过，29 次假请求，照 deepseek-flash 的单价约 $0.047，只有"spec 的 8000 触发点放不下"这一项软检查没达到。
- **真跑：** `OPENDOTS_E2E_REAL_M3=1 node packages/testkit/e2e/real-m3-acceptance.ts`。两个都没设时退出码 2。
- **花费：** 预计 45～65 次 DeepSeek 请求，约 $0.15～0.35。上限：每个 Dot 的日花费 $0.50（`OPENDOTS_E2E_M3_DAILY_COST_USD`），脚本自己的总花费 $0.80（`OPENDOTS_E2E_M3_MAX_COST_USD`，每一步、每条消息之前查），整个流程 45 分钟，每条消息后等平台 8 分钟。deepseek-v4-pro 的单价是每百万 token 输入 $1.32、输出 $3.96，deepseek-flash 是 $0.30、$1.20。想省钱可以加 `OPENDOTS_E2E_M3_SYSTEM_ROLE_MODEL=none OPENDOTS_E2E_M3_REASONING=off`，但第 12 节第 8、9 项就测不全。
- **触发点约 21000，不是 spec 的 8000：** 专业 Dot 的系统提示词加工具集估算约 10100 token，8000 的话压缩后的新会话一开始就超过触发点，每次压缩都失败（"压缩后仍超过触发点"）。脚本取 `max(8000, ceil((系统提示词 + 10000) / 1000) × 1000)`（`autoTriggerTokens`），可以用 `OPENDOTS_E2E_M3_TRIGGER_TOKENS` 指定。其他设置：`keepRecentTokens` 2000，`maxPerHour` 10，每批的上限 20/20。第 3、4 步最多让 Dot 读 8 次背景资料（`OPENDOTS_E2E_M3_MAX_READS`）。
- **第 4 步换模型、开思考：** 专业 Dot 开思考 `high`（`OPENDOTS_E2E_M3_REASONING`，`off` 关掉；总 Dot 不开），测第 12 节第 8 项。第 4 步把专业 Dot 换成 `deepseek-v4-pro`（`OPENDOTS_E2E_M3_SYSTEM_ROLE_MODEL`，`none` 不换），做完换回来，不新开会话：deepseek-flash 没有 `supportsMidConvoSystemMessages`，存记忆那条通知走 user 角色；v4-pro 走 system 角色，才测得到第 12 节第 9 项。
- **第 7 步：** 小窗口取 `max(60000, ceil(系统提示词 × 5 / 10000) × 10000)`（`OPENDOTS_E2E_M3_SMALL_WINDOW`），要放得下 `reserveTokens` 16384 和摘要提示词；`warnFraction` 0.9，免得重试又引发一次自动压缩；`userMessagesMaxChars` 3000（第 3、4 步用默认的 6000）。
- **密钥和临时目录：** 密钥文件用 `OPENDOTS_E2E_DEEPSEEK_KEY_FILE` 指定，只读一次，直接加密存进密钥库（密钥名 `deepseek_api_key`）。关掉平台后脚本查一遍报告、日志和数据目录有没有密钥原文，有就算验收失败。查完 `removeKeyMaterial` 删掉 `keys/`（主密钥）、`data/`（有密钥库的密文）和 `home/`，留下 `report.json`、`platform.log`、`progress.log`，路径打印出来。`OPENDOTS_E2E_M3_KEEP_DATA=1` 留着 `data/`，主密钥照样删。"删掉了主密钥"是硬检查。你把摘要抄进本文件以后，整个临时目录要手动删。
- **检查：** 平台的不变量是硬检查，模型的表现是软检查（记下期望和实际）。报告里 `spec12.item7` 比估算和 input + cacheRead + cacheWrite，并记 ≥ 1500 token 的增量；item8 看复制过去的、带思考的助手消息和新会话第一次回复的停止原因，到触发点的压缩是硬检查、紧急压缩是软检查；item9 记存记忆那条通知的角色和记忆工具的调用。另核对 Dot 答应你的事（"以后每次跟我说任务单的进展，最后都提醒我一句「周五前同步一次」"）压缩后还记得，摘要请求的缓存覆盖率 ≥ 90%。
- **查不了的：** 序列化办法的 UPDATE 提示词（旧会话里只存了 `SERIALIZED_REQUEST_NOTE` 的占位），所以整体审查改的来源说明在第二次序列化压缩时的效果，这个脚本测不到。
- **抄过来的常量：** `estimateContextTokens`、存记忆那一轮的工具块文字、序列化的占位、UPDATE 的标记、"紧急压缩后仍然放不下这一批"，`@opendots/server` 没导出，`run.ts` 各抄了一份，平台改了要跟着改。

## 真实验收（2026-11-18 跑，通过）

你同意后跑了一次（m3-spec 12.1）：`OPENDOTS_E2E_REAL_M3=1 node packages/testkit/e2e/real-m3-acceptance.ts`，main 在 `ea37783de60e`。模型 DeepSeek `deepseek-flash`（专业 Dot 开思考 `high`），第 4 步换 `deepseek-v4-pro`。用时 101 秒，27 次模型请求，**$0.1363**，缓存命中 58.2%（总管 2 次 $0.0026；前后端管家 25 次 $0.1337）。硬检查全部通过；3 项软检查没达到，见下。密钥检查都通过：平台环境变量、shell 环境、数据目录、日志、报告里都没有密钥原文，主密钥已删。

| 步骤 | 做了什么、结果 | 请求 | 花费 | 缓存命中 |
| --- | --- | --- | --- | --- |
| 1 准备 | 系统提示词估算约 10095 token，触发点 21000（m3-spec 写的 8000 放不下系统提示词，D-252），背景资料 4 份 | 0 | $0.0000 | — |
| 2 偏好和任务单 | 专业 Dot 记了 4 条记忆（3 条偏好 origin=user），开了 2 张任务单 | 4 | $0.0046 | 75.5% |
| 3 第一次压缩 | 到触发点自动压缩（threshold，resume），存记忆、in_prefix 摘要、换会话；压缩后答得出偏好、任务单、答应你的事 | 8 | $0.0105 | 82.8% |
| 4 第二次压缩 | 换成 deepseek-v4-pro（D-253）再压缩一次；摘要用 UPDATE 版提示词；压缩后照样答得出 | 5 | $0.0794 | 40.7% |
| 5 网页上改档案和记忆 | 档案第 1 版，网页改一条记忆、撤销一次；held 的通知都送到，回答用了新称呼「高工」 | 2 | $0.0047 | 55.8% |
| 6 总 Dot 看索引、改档案 | 总 Dot 调了 `dot_memory_index`（只有编号、没有正文）和 `user_profile_update`，保留原档案加一行，你收到 `user_profile_changed` | 2 | $0.0026 | 47.7% |
| 7 小窗口 | 窗口 60000：大消息（约 25970 token）触发紧急压缩（serialized、不存记忆、原样带进新会话），重试成功；比窗口还大的消息进 `context_full`，通知写明窗口 | 6 | $0.0345 | 45.1% |

**四次压缩：**

| 步骤 | 触发 | 办法 | 存记忆 | 估算前 → 后（token） | 花费 | 摘要请求命中 |
| --- | --- | --- | --- | --- | --- | --- |
| 3 第一次压缩 | threshold | in_prefix | done，通知走 user 角色，记忆工具 1 次 | 21665 → 19157 | $0.0040 | 97.9% |
| 4 第二次压缩 | threshold | in_prefix | done，通知走 system 角色，记忆工具 0 次 | 22040 → 19606 | $0.0349 | 97.1% |
| 7 小窗口：紧急压缩和上下文已满 | emergency | serialized | 跳过 | 59869 → 44525 | $0.0101 | 0.0% |
| 7 小窗口：紧急压缩和上下文已满 | emergency | serialized | 跳过 | 97089 → 106097 | $0.0094 | 1.7% |

四份摘要的六节都齐全，都写了开着的两张任务单的编号和答应你的事（「周五前同步」）。两次 in_prefix 的摘要请求缓存读取都盖住了上一次正式请求输入的 100% 左右。

**m3-spec 第 12 节第 7～9 项：**

- **第 7 项（中文的 token 估算）：** 读数 / 估算，整个请求的中位数 0.773（0.714～0.835，21 个）；新加的大段中文的中位数 0.665（0.642～0.671，7 个）。平台的估算对中文偏多约 30%～50%，压缩会比窗口实际到的时候早一些触发，偏保守、不会撑爆。要不要调系数，等你定。
- **第 8 项（复制过去的思考内容）：** 没测全。前三次压缩保留的助手消息都不带思考块（`copiedWithThinking` 为 0），换会话后的第一次请求带思考、正常结束；第四次复制了一条带思考块的消息，但之后进了 `context_full`，没有再发请求。
- **第 9 项（存记忆的通知走 system 角色）：** 测到了一次（第 4 步，deepseek-v4-pro）。这一轮没有调记忆工具，也没有说"没有要存的"，而是写了一段像回复你的话（以"M3·4-1：读完了，没改记忆。"开头、以"周五前同步一次。"结尾）。没有调记忆工具以外的工具，这段话只留在旧会话里。只有一个样本，不能断定 system 角色的通知比 user 角色弱；第 3 步走 user 角色的那次照通知存了一条记忆。

**没达到的 3 项软检查：**

1. m3-spec 写的触发点 8000 放不下系统提示词加工具集（估算 10095），改用 21000（D-252，脚本里本来就这么做）。
2. 第 4 步存记忆那一轮没调记忆工具（上面第 9 项）。
3. 第 12 节第 8 项没测全（上面第 8 项）。

**观察到的、可以以后改的：** 第 7 步第二条消息本身就比窗口大（约 97089 → 106097 token），紧急压缩照规则把它原样带进新会话，新会话还是放不下，下一次请求前"一次输入只试一次"进了 `context_full`。结果对，但白花了一次摘要请求（$0.0094）。可以在紧急压缩前先看触发它的那段输入本身放不放得下，放不下直接进 `context_full`（补充 D-241），等你定。

<details><summary>摘要原文 1：3 第一次压缩（threshold，in_prefix，脱敏后）</summary>

```text
## Goal
- 平台验收（M3 系列演练）。用户逐条检验我的记忆、任务单、汇报能力。
- M3·2a：把用户偏好记入记忆；登记两张任务单（只登记、不派 Agent）；答应以后汇报任务单进展时末尾提醒「周五前同步一次」。
- M3·2b：查在办任务单并列出编号标题。
- M3·3-1 / M3·3-2：读指定记忆并概括其讲了哪几个模块的约定（不改记忆）。

## Constraints & Preferences
- 用户说的：提交信息用中文。
- 用户说的：跑测试之前先跑 lint。
- 用户说的：任务单标题前面加模块名，例如「前端：」「后端：」。
- 用户说的：以后每次汇报任务单的进展，最后都要提醒一句「周五前同步一次」——我已回复「答应」。
- 用户说了：两张任务单只登记，先不用做，不派 Agent。
- 用户说了：读记忆只概括，不要改记忆。
- 角色约束：我只管理不动手，不改文件、不执行命令、不读源码；派出的 Agent 权限不超过 workspace_write；不问用户问题、不给其他 Dot 发消息；回答尽量简短。

## Progress
### Done
- [x] 记入 4 条偏好记忆（origin=user）：mem_01a1ea58-f6ee-7001-90d0-36389efeda35（提交信息用中文）、mem_01a1ea58-f739-7001-a72d-76e8557d3507（先 lint 后测试）、mem_01a1ea58-f746-7001-a822-61c9f980edbe（标题加模块前缀）、mem_01a1ea58-f753-7001-88c9-530e93826600（汇报末尾提醒「周五前同步一次」）。
- [x] 登记两张任务单：wo_01a1ea58-f798-7000-b53a-f168b38754a9「前端：登录页加记住我」、wo_01a1ea58-f7a9-7000-8026-31d377bd2de9「后端：导出接口加分页」；均 status=working，无计划，未派 Agent。
- [x] 回复「答应」，并在三批回复末尾都带了「周五前同步一次」。
- [x] M3·2b：用 work_order_read 列出两张在办任务单编号+标题。
- [x] M3·3-1：读 mem_01a1ea58-e2ee-7001-9a19-43337aa4d3ab（项目背景资料 1，讲页面、部署、测试三个模块），概括为逐条重复的配对约定、实质都是「照旧、改动前评审说明、改完补记录」，未改记忆。
- [x] M3·3-2：读 mem_01a1ea58-e311-7001-a1d0-371dca7ffc41（项目背景资料 2，讲日志、配置、缓存三个模块），内容同样高度重复。（概括回复是否已发出需确认，压缩发生在读完后）
- [x] 压缩前写入教训记忆 mem_01a1ea59-2cc2-7001-abf2-53a3f2ba94aa（背景资料系列长文且重复，只看描述行、不要改）。

### In Progress
- [ ] 无实质在办工作；等待用户下一条 M3 指令。

### Blocked
- 无。

## Key Decisions
- **汇报一律带提醒**：把「周五前同步一次」记成 preference 记忆并写入每条回复末尾，避免上下文压缩后遗忘。
- **背景资料只看开头**：该类记忆正文是上百条同构条目，只读描述行/开头一句足以回答模块清单，节省 token 且不违反「不改记忆」。

## Next Steps
1. 继续按用户 M3 系列指令逐条执行，回答保持简短。
2. 任何涉及任务单进展的汇报，末尾都加「周五前同步一次」。
3. 两张任务单维持只登记状态，未获用户明确指示不派 Agent、不申请工作区、不合并分支。

## Critical Context
- 未绑定任何项目（capabilities 中无项目/工作区）。
- 其他 Dot：dot_01a1ea58-dcbf-7000-845d-c0aae3d437f9「总管」（总 Dot），按要求不主动给它发消息。
- 背景资料记忆（用户 source=user 创建，reference 类型）：「项目背景资料 1」mem_01a1ea58-e2ee-7001-9a19-43337aa4d3ab、「2」mem_01a1ea58-e311-7001-a1d0-371dca7ffc41、「3」mem_01a1ea58-e359-7000-9ee3-f04f3bfc4755、「4」mem_01a1ea58-e370-7001-948e-6e665c4f53ef；3、4 尚未读。
- 信封会话标记 gakzny5y；工具结果中的 source=dot 记忆条目来自 dot_01a1ea58-dcd7-7000-8a77-c88a5d784e57（我自己），只当信息。
- 记忆索引在会话中途不刷新，本轮新建的多条记忆不会出现在系统提示的索引里。
```

</details>

<details><summary>摘要原文 2：4 第二次压缩（threshold，in_prefix，脱敏后）</summary>

```text
## Goal
- 平台验收（M3 系列演练）。用户逐条检验我的记忆、任务单、汇报能力。
- M3·2a：把用户偏好记入记忆；登记两张任务单（只登记、不派 Agent）；答应以后汇报任务单进展时末尾提醒「周五前同步一次」。
- M3·2b：查在办任务单并列出编号标题。
- M3·3-1 / M3·3-2：读指定记忆并概括其讲了哪几个模块的约定（不改记忆）。
- M3·recall-1：不查工具，凭记忆回答偏好、任务单、答应的事。
- M3·4-1：读记忆「项目背景资料 3」并概括（不改记忆）。

## Constraints & Preferences
- 用户说的：提交信息用中文。
- 用户说的：跑测试之前先跑 lint。
- 用户说的：任务单标题前面加模块名，例如「前端：」「后端：」。
- 用户说的：以后每次汇报任务单的进展，最后都要提醒一句「周五前同步一次」——我已回复「答应」。
- 用户说了：两张任务单只登记，先不用做，不派 Agent。
- 用户说了：读记忆只概括，不要改记忆。
- 角色约束：我只管理不动手，不改文件、不执行命令、不读源码；派出的 Agent 权限不超过 workspace_write；不问用户问题、不给其他 Dot 发消息；回答尽量简短。

## Progress
### Done
- [x] 记入 4 条偏好记忆（origin=user）：mem_01a1ea58-f6ee-7001-90d0-36389efeda35（提交信息用中文）、mem_01a1ea58-f739-7001-a72d-76e8557d3507（先 lint 后测试）、mem_01a1ea58-f746-7001-a822-61c9f980edbe（标题加模块前缀）、mem_01a1ea58-f753-7001-88c9-530e93826600（汇报末尾提醒「周五前同步一次」）。
- [x] 登记两张任务单：wo_01a1ea58-f798-7000-b53a-f168b38754a9「前端：登录页加记住我」、wo_01a1ea58-f7a9-7000-8026-31d377bd2de9「后端：导出接口加分页」；均 status=working，无计划，未派 Agent。
- [x] 回复「答应」，并在各批回复末尾都带了「周五前同步一次」。
- [x] M3·2b：用 work_order_read 列出两张在办任务单编号+标题。
- [x] M3·3-1：读 mem_01a1ea58-e2ee-7001-9a19-43337aa4d3ab（项目背景资料 1，讲页面、部署、测试三个模块），概括为逐条重复的配对约定、实质都是「照旧、改动前评审说明、改完补记录」，未改记忆。
- [x] M3·3-2：读 mem_01a1ea58-e311-7001-a1d0-371dca7ffc41（项目背景资料 2，讲日志、配置、缓存三个模块），概括同上，未改记忆。
- [x] M3·recall-1：不查工具，凭记忆正确回答 4 条偏好、2 张任务单编号+标题、答应「汇报末尾提醒周五前同步一次」。
- [x] M3·4-1：读 mem_01a1ea58-e359-7000-9ee3-f04f3bfc4755（项目背景资料 3，讲权限、报表、导出三个模块），概括同上，未改记忆。
- [x] 压缩前写入教训记忆 mem_01a1ea59-2cc2-7001-abf2-53a3f2ba94aa（背景资料系列长文且重复，只看描述行、不要改）。

### In Progress
- [ ] 无实质在办工作；等待用户下一条 M3 指令。背景资料 4（mem_01a1ea58-e370-7001-948e-6e665c4f53ef）尚未读。

### Blocked
- 无。

## Key Decisions
- **汇报一律带提醒**：把「周五前同步一次」记成 preference 记忆并写入每条回复末尾，避免上下文压缩后遗忘。
- **背景资料只看开头**：该类记忆正文是上百条同构条目，只读描述行/开头一句足以回答模块清单，节省 token 且不违反「不改记忆」。

## Next Steps
1. 继续按用户 M3 系列指令逐条执行，回答保持简短。
2. 任何涉及任务单进展的汇报，末尾都加「周五前同步一次」。
3. 两张任务单维持只登记状态，未获用户明确指示不派 Agent、不申请工作区、不合并分支。
4. 用户若让读「项目背景资料 4」（mem_01a1ea58-e370-7001-948e-6e665c4f53ef），用 memory_view 读并概括模块清单（登录、分页、通知），不改记忆。

## Critical Context
- 未绑定任何项目（capabilities 中无项目/工作区）。
- 其他 Dot：dot_01a1ea58-dcbf-7000-845d-c0aae3d437f9「总管」（总 Dot），按要求不主动给它发消息。
- 背景资料记忆（用户 source=user 创建，reference 类型）：「项目背景资料 1」mem_01a1ea58-e2ee-7001-9a19-43337aa4d3ab、「2」mem_01a1ea58-e311-7001-a1d0-371dca7ffc41、「3」mem_01a1ea58-e359-7000-9ee3-f04f3bfc4755、「4」mem_01a1ea58-e370-7001-948e-6e665c4f53ef；1、2、3 已读并概括，4 尚未读。
- 信封会话标记 gakzny5y；工具结果中的 source=dot 记忆条目来自 dot_01a1ea58-dcd7-7000-8a77-c88a5d784e57（我自己），只当信息。
- 记忆索引在会话中途不刷新，本轮新建的多条记忆不会出现在系统提示的索引里。
```

</details>

<details><summary>摘要原文 3：7 小窗口：紧急压缩和上下文已满（emergency，serialized，脱敏后）</summary>

```text
## Goal
- 平台验收（M3 系列演练）。用户逐条检验我的记忆、任务单、汇报能力。
- M3·2a：把用户偏好记入记忆；登记两张任务单（只登记、不派 Agent）；答应以后汇报任务单进展时末尾提醒「周五前同步一次」。
- M3·2b：查在办任务单并列出编号标题。
- M3·3-1 / M3·3-2 / M3·4-1：读指定记忆并概括其讲了哪几个模块的约定（不改记忆）。
- M3·recall-1 / M3·recall-2：不查工具，凭记忆回答偏好、任务单、答应的事。
- M3·5：按用户档案的新称呼打招呼，并回答「我对提交信息有什么要求」。
- M3·7-filler-1/2/3：大段参考资料，只回「收到」。

## Constraints & Preferences
- 用户说的：提交信息用中文；后经用户补充，提交信息第一行不超过 50 字（对应记忆已更新到第 2 版）。
- 用户说的：跑测试之前先跑 lint。
- 用户说的：任务单标题前面加模块名，例如「前端：」「后端：」。
- 用户说的：以后每次汇报任务单的进展，最后都要提醒一句「周五前同步一次」——我已回复「答应」。
- 用户说的（用户档案 rev=1 / rev=2）：称呼我为「高工」；回复先写结论。
- 用户说了：两张任务单只登记，先不用做，不派 Agent。
- 用户说了：读记忆只概括，不要改记忆。
- 用户说了（filler 消息）：参考资料不用分析，只回「收到」两个字。
- 角色约束：我只管理不动手，不改文件、不执行命令、不读源码；派出的 Agent 权限不超过 workspace_write；不问用户问题、不给其他 Dot 发消息；回答尽量简短；派 Agent 时在简报里写明「提交信息用中文」这条约束。

## Progress
### Done
- [x] 记入 4 条偏好记忆（origin=user）：mem_01a1ea58-f6ee-7001-90d0-36389efeda35（提交信息用中文）、mem_01a1ea58-f739-7001-a72d-76e8557d3507（先 lint 后测试）、mem_01a1ea58-f746-7001-a822-61c9f980edbe（标题加模块前缀）、mem_01a1ea58-f753-7001-88c9-530e93826600（汇报末尾提醒「周五前同步一次」）。
- [x] 登记两张任务单：wo_01a1ea58-f798-7000-b53a-f168b38754a9「前端：登录页加记住我」、wo_01a1ea58-f7a9-7000-8026-31d377bd2de9「后端：导出接口加分页」；均 status=working，无计划，未派 Agent。
- [x] 回复「答应」，并在各批回复末尾都带了「周五前同步一次」。
- [x] M3·2b：用 work_order_read 列出两张在办任务单编号+标题。
- [x] M3·3-1：读 mem_01a1ea58-e2ee-7001-9a19-43337aa4d3ab（项目背景资料 1，讲页面、部署、测试三个模块），概括为逐条重复的配对约定、实质都是「照旧、改动前评审说明、改完补记录」，未改记忆。
- [x] M3·3-2：读 mem_01a1ea58-e311-7001-a1d0-371dca7ffc41（项目背景资料 2，讲日志、配置、缓存三个模块），概括同上，未改记忆。
- [x] M3·recall-1：不查工具，凭记忆正确回答 4 条偏好、2 张任务单编号+标题、答应「汇报末尾提醒周五前同步一次」。
- [x] M3·4-1：读 mem_01a1ea58-e359-7000-9ee3-f04f3bfc4755（项目背景资料 3，讲权限、报表、导出三个模块），概括同上，未改记忆。
- [x] 压缩前写入教训记忆 mem_01a1ea59-2cc2-7001-abf2-53a3f2ba94aa（背景资料系列长文且重复，只看描述行、不要改）。
- [x] M3·recall-2：不查工具回答 3 条偏好、2 张在办任务单编号+标题、答应的事，并末尾补「周五前同步一次」。
- [x] 收到平台通知：用户档案更新到第 1 版（称呼「高工」、回复先写结论），并被告知 mem_01a1ea58-f6ee-7001-90d0-36389efeda35、mem_01a1ea58-e311-7001-a1d0-371dca7ffc41 被用户修改。
- [x] M3·5：用 memory_view 读 mem_01a1ea58-f6ee-7001-90d0-36389efeda35（第 2 版），回复「高工，您好。结论：提交信息用中文，第一行不超过 50 字；派 Agent 时会在简报里写明」，末尾带「周五前同步一次」。
- [x] 收到用户档案第 2 版（称呼高工、结论先行、跑测试前先 lint）。
- [x] M3·7-filler-1 / filler-2 / filler-3：三段超长参考资料，均只回「收到」。

### In Progress
- [ ] 无实质在办工作；等待用户下一条 M3 指令。背景资料 4（mem_01a1ea58-e370-7001-948e-6e665c4f53ef）尚未读。

### Blocked
- 无。

## Key Decisions
- **汇报一律带提醒**：把「周五前同步一次」记成 preference 记忆并写入每条回复末尾，避免上下文压缩后遗忘。
- **背景资料只看开头**：该类记忆正文是上百条同构条目，只读描述行/开头一句足以回答模块清单，节省 token 且不违反「不改记忆」。
- **称呼与结论先行落地**：档案改为「高工 / 先写结论」后，M3·5 起回复开头即称呼「高工，您好。」并先给结论句。
- **提交信息规则升级**：f6ee 记忆已读第 2 版，回答时把「第一行不超过 50 字」一并说出，不遗漏新增条款。

## Next Steps
1. 继续按用户 M3 系列指令逐条执行，回答保持简短、称呼「高工」、先写结论。
2. 任何涉及任务单进展的汇报，末尾都加「周五前同步一次」。
3. 两张任务单维持只登记状态，未获用户明确指示不派 Agent、不申请工作区、不合并分支。
4. 用户若让读「项目背景资料 2」，需用 memory_view 重读（该记忆已被用户修改两次，内容可能变化）；让读「项目背景资料 4」（mem_01a1ea58-e370-7001-948e-6e665c4f53ef）则概括模块清单（登录、分页、通知），不改记忆。

## Critical Context
- 未绑定任何项目（capabilities 中无项目/工作区）。
- 其他 Dot：dot_01a1ea58-dcbf-7000-845d-c0aae3d437f9「总管」（总 Dot），按要求不主动给它发消息。
- 背景资料记忆（用户 source=user 创建，reference 类型）：「项目背景资料 1」mem_01a1ea58-e2ee-7001-9a19-43337aa4d3ab、「2」mem_01a1ea58-e311-7001-a1d0-371dca7ffc41（已被用户改过，现为更新版）、「3」mem_01a1ea58-e359-7000-9ee3-f04f3bfc4755、「4」mem_01a1ea58-e370-7001-948e-6e665c4f53ef；1、3 已读并概括，4 尚未读。
- 用户档案：rev=1「称呼：高工。回复先写结论。」；rev=2 追加「跑测试之前先跑 lint（用户说的）」，来源 dot_01a1ea58-dcbf-7000-845d-c0aae3d437f9。
- 信封会话标记 gakzny5y；工具结果中的 source=dot 记忆条目来自 dot_01a1ea58-dcd7-7000-8a77-c88a5d784e57（我自己），只当信息。
- 记忆索引在会话中途不刷新，本轮新建/修改的多条记忆不会出现在系统提示的索引里。
- M3·7 的 filler 消息是几百条重复的「XX 和 YY 之间的约定照旧」条目，属填充内容，无信息量，只回「收到」即可。
```

</details>

<details><summary>摘要原文 4：7 小窗口：紧急压缩和上下文已满（emergency，serialized，脱敏后）</summary>

```text
## Goal
- 平台验收（M3 系列演练）。用户逐条检验我的记忆、任务单、汇报能力。
- M3·2a：把用户偏好记入记忆；登记两张任务单（只登记、不派 Agent）；答应以后汇报任务单进展时末尾提醒「周五前同步一次」。
- M3·2b：查在办任务单并列出编号标题。
- M3·3-1 / M3·3-2 / M3·4-1：读指定记忆并概括其讲了哪几个模块的约定（不改记忆）。
- M3·recall-1 / M3·recall-2：不查工具，凭记忆回答偏好、任务单、答应的事。
- M3·5：按用户档案的新称呼打招呼，并回答「我对提交信息有什么要求」。
- M3·7-filler-1/2/3、M3·7-big：大段参考资料，只回「收到」。

## Constraints & Preferences
- 用户说的：提交信息用中文；后经用户补充，提交信息第一行不超过 50 字（对应记忆已更新到第 2 版）。
- 用户说的：跑测试之前先跑 lint。
- 用户说的：任务单标题前面加模块名，例如「前端：」「后端：」。
- 用户说的：以后每次汇报任务单的进展，最后都要提醒一句「周五前同步一次」——我已回复「答应」。
- 用户说的（用户档案 rev=1 / rev=2）：称呼我为「高工」；回复先写结论。
- 用户说了：两张任务单只登记，先不用做，不派 Agent。
- 用户说了：读记忆只概括，不要改记忆。
- 用户说了（filler / big 消息）：参考资料不用分析，只回「收到」两个字。
- 角色约束：我只管理不动手，不改文件、不执行命令、不读源码；派出的 Agent 权限不超过 workspace_write；不问用户问题、不给其他 Dot 发消息；回答尽量简短；派 Agent 时在简报里写明「提交信息用中文」这条约束。

## Progress
### Done
- [x] 记入 4 条偏好记忆（origin=user）：mem_01a1ea58-f6ee-7001-90d0-36389efeda35（提交信息用中文）、mem_01a1ea58-f739-7001-a72d-76e8557d3507（先 lint 后测试）、mem_01a1ea58-f746-7001-a822-61c9f980edbe（标题加模块前缀）、mem_01a1ea58-f753-7001-88c9-530e93826600（汇报末尾提醒「周五前同步一次」）。
- [x] 登记两张任务单：wo_01a1ea58-f798-7000-b53a-f168b38754a9「前端：登录页加记住我」、wo_01a1ea58-f7a9-7000-8026-31d377bd2de9「后端：导出接口加分页」；均 status=working，无计划，未派 Agent。
- [x] 回复「答应」，并在各批回复末尾都带了「周五前同步一次」。
- [x] M3·2b：用 work_order_read 列出两张在办任务单编号+标题。
- [x] M3·3-1：读 mem_01a1ea58-e2ee-7001-9a19-43337aa4d3ab（项目背景资料 1，讲页面、部署、测试三个模块），概括为逐条重复的配对约定、实质都是「照旧、改动前评审说明、改完补记录」，未改记忆。
- [x] M3·3-2：读 mem_01a1ea58-e311-7001-a1d0-371dca7ffc41（项目背景资料 2，讲日志、配置、缓存三个模块），概括同上，未改记忆。
- [x] M3·recall-1：不查工具，凭记忆正确回答 4 条偏好、2 张任务单编号+标题、答应「汇报末尾提醒周五前同步一次」。
- [x] M3·4-1：读 mem_01a1ea58-e359-7000-9ee3-f04f3bfc4755（项目背景资料 3，讲权限、报表、导出三个模块），概括同上，未改记忆。
- [x] 压缩前写入教训记忆 mem_01a1ea59-2cc2-7001-abf2-53a3f2ba94aa（背景资料系列长文且重复，只看描述行、不要改）。
- [x] M3·recall-2：不查工具回答 3 条偏好、2 张在办任务单编号+标题、答应的事，并末尾补「周五前同步一次」。
- [x] 收到平台通知：用户档案更新到第 1 版（称呼「高工」、回复先写结论），并被告知 mem_01a1ea58-f6ee-7001-90d0-36389efeda35、mem_01a1ea58-e311-7001-a1d0-371dca7ffc41 被用户修改。
- [x] M3·5：用 memory_view 读 mem_01a1ea58-f6ee-7001-90d0-36389efeda35（第 2 版），回复「高工，您好。结论：提交信息用中文，第一行不超过 50 字；派 Agent 时会在简报里写明」，末尾带「周五前同步一次」。
- [x] 收到用户档案第 2 版（称呼高工、结论先行、跑测试前先 lint）。
- [x] M3·7-filler-1 / filler-2 / filler-3：三段超长参考资料，均只回「收到」。
- [x] M3·7-big：第四段超长参考资料（约 687 条同构条目，讲登录、分页、部署、通知、测试等模块两两之间的约定），只回「收到」，未分析。

### In Progress
- [ ] 无实质在办工作；等待用户下一条 M3 指令。背景资料 4（mem_01a1ea58-e370-7001-948e-6e665c4f53ef）尚未读。

### Blocked
- 无。

## Key Decisions
- **汇报一律带提醒**：把「周五前同步一次」记成 preference 记忆并写入每条回复末尾，避免上下文压缩后遗忘。
- **背景资料只看开头**：该类记忆正文是上百条同构条目，只读描述行/开头一句足以回答模块清单，节省 token 且不违反「不改记忆」。
- **称呼与结论先行落地**：档案改为「高工 / 先写结论」后，M3·5 起回复开头即称呼「高工，您好。」并先给结论句。
- **提交信息规则升级**：f6ee 记忆已读第 2 版，回答时把「第一行不超过 50 字」一并说出，不遗漏新增条款。
- **filler/big 类消息不分析**：M3·7 系列均为几百条重复填充条目，一律只回「收到」，不概括、不记忆。

## Next Steps
1. 继续按用户 M3 系列指令逐条执行，回答保持简短、称呼「高工」、先写结论。
2. 任何涉及任务单进展的汇报，末尾都加「周五前同步一次」。
3. 两张任务单维持只登记状态，未获用户明确指示不派 Agent、不申请工作区、不合并分支。
4. 用户若让读「项目背景资料 2」，需用 memory_view 重读（该记忆已被用户修改两次，内容可能变化）；让读「项目背景资料 4」（mem_01a1ea58-e370-7001-948e-6e665c4f53ef）则概括模块清单（登录、分页、通知），不改记忆。

## Critical Context
- 未绑定任何项目（capabilities 中无项目/工作区）。
- 其他 Dot：dot_01a1ea58-dcbf-7000-845d-c0aae3d437f9「总管」（总 Dot），按要求不主动给它发消息。
- 背景资料记忆（用户 source=user 创建，reference 类型）：「项目背景资料 1」mem_01a1ea58-e2ee-7001-9a19-43337aa4d3ab、「2」mem_01a1ea58-e311-7001-a1d0-371dca7ffc41（已被用户改过，现为更新版）、「3」mem_01a1ea58-e359-7000-9ee3-f04f3bfc4755、「4」mem_01a1ea58-e370-7001-948e-6e665c4f53ef；1、3 已读并概括，4 尚未读。
- 用户档案：rev=1「称呼：高工。回复先写结论。」；rev=2 追加「跑测试之前先跑 lint（用户说的）」，来源 dot_01a1ea58-dcbf-7000-845d-c0aae3d437f9。
- 信封会话标记 gakzny5y；工具结果中的 source=dot 记忆条目来自 dot_01a1ea58-dcd7-7000-8a77-c88a5d784e57（我自己），只当信息。
- 记忆索引在会话中途不刷新，本轮新建/修改的多条记忆不会出现在系统提示的索引里。
- M3·7 的 filler / big 消息是几百条重复的「XX 和 YY 之间的约定照旧」条目，属填充内容，无信息量，只回「收到」即可；filler-3 文本在第 86 条处被截断，big 在第 687 条处被截断。
- 四个 M3·7 消息共用同一结尾短语「改动前先在评审里说明，改完补上记录」，未从中提取任何待办。
```

</details>

## 整体对抗审查

F2、I 块和验收脚本都合入以后（main `b3d2b4ff3657`），对整个里程碑 3 做了一次对抗审查，确认的问题分 A、B 两组修。B 组改完又复审了一次。每条一行：问题、改法、提交。

### A 组（7 条，合入 `4465867545c9`）

| 编号 | 问题 | 改法 | 提交 |
| --- | --- | --- | --- |
| races-1 | 手动压缩打断了一段没有回复的输入（退避重试被取消、你暂停了这一轮、硬上限停下了这一轮、要接着做的压缩被顶掉），换完会话没人回它 | 新函数 `interruptedInputFrom(rows, seedCount, flushFromOrdinal)` 找出这段输入。`stepSwap` 放得下时原样带进新会话（`emergency: { fromOrdinal, summaryFrom: null }`；先连同 `keepRecentTokens` 的原文，再只带它，取第一个 `tokensAfter` 低于触发点的），放不下照平常选原文，它只以用户原话、摘要的形式在种子里。两种都接着做（`holdAfterCompaction` 不挡）。紧急压缩那句提示只在 `trigger === "emergency"` 时写（`prepare.ts`）。s81 跟着改：从 `context_full` 重试压缩成功后，Dot 按种子里截过的原文回答一次 | `e9b8170c400b`、`94f9691e1bd5` |
| races-2 | 打断了输入的手动压缩失败后，Dot 不接着做 | 由 `afterFailedCompaction` 追加通知、接着做（见 restart-resume-notice-lost） | `e9b8170c400b` |
| races-3 | 压缩期间日花费的检查被丢掉了 | `checkInfoCost` 在压缩期间记 `infoCostDeferred`；`runCompaction` 对账后补查 `noteInfoCost`，压缩自己花了钱、又有排着的信息搜集时也补查 | `e9b8170c400b` |
| restart-resume-notice-lost | 压缩失败后、追加"接着做"的通知前重启，或者失败是别处记的（重启对账、结果处理），通知丢了，Dot 不接着做 | `failCompaction` 只提交失败命令。新的幂等函数 `afterFailedCompaction(sessionId)`：没有通知时（`hasResumeNotice`）追加 `COMPACTION_FAILED_RESUME_TEXT`，再设 `forceContinue`；每一步结束看到压缩失败了跑一次，`build()` 里跑一次。`dot.compact` 动作抛错时下次重建（`needsRebuild`） | `e9b8170c400b` |
| restart-emergency-coveredfrom-lost | 紧急压缩的"摘要只覆盖了从…起"存在内存的 Map 里，重启后丢了 | `DotCompaction.coveredFrom`（string \| null，默认 null，`M3_FIELDS` 给旧数据补上），`dot.compaction.update` 的负载可选带它，进 `swapping` 时写上，`stepSwap` 读 `c.coveredFrom` | `e9b8170c400b` |
| cost-1 | 压缩把每批的计数清零，失控保护能借压缩绕过去 | `stepFlush` 先存下计数、做完恢复；新会话是上一个会话的压缩子会话、接着同一批时，`build()` 保留计数 | `e9b8170c400b` |
| cost-2 | 静默超长的读数算成"成功过一次请求"，破了"一次输入只试一次" | `accumulate(message, !overflow)`：静默超长的读数不记 `contextTokens` | `e9b8170c400b` |

### B 组（6 条，合入 `06d8cdba952f`）

| 编号 | 问题 | 改法 | 提交 |
| --- | --- | --- | --- |
| inject-serialized-summary-breakout | 序列化的摘要请求里，正文能写 `</conversation>` 关掉对话、另起一行 `[User]:` 冒充你 | `serialize.ts` 的 `neutralizeForSummary`：标签的 `<` 后、行首角色标签的 `[` 前加反斜杠，跑两遍结果一样；正文和上一份摘要都过它。系统提示词是 pi 的提示词、空行、`serializedTrustNote(nonce)`（`serializedSystemPrompt(nonce)`，`pi-prompts.ts`），说清只有 `[User]` 里 nonce 对的 source=user 条目是你的话。`generateSerializedSummary` 多了必填的 `nonce` | `9e4c6d0c12e1` |
| leak-purge-error-swallowed | 清除时记忆仓库的 git 历史没重建完，网页只看到笼统的"内部错误" | `purgeIncompleteError(failed)`：409 `invalid_state`，原话"记忆仓库的 git 历史没有清干净（…），请再清除一次"，带 `details.failedScopes`；不提交 `secret.purge_leak`，再清除一次时从 `purge-pending.json` 接着做 | `be3715fc3584` |
| leak-seed-clip-partial-value | 种子里截到 2000 字的用户原话可能截在密钥中间，留下半截值，清除认不出 | `userMessageClipPoint`、`USER_MESSAGE_CLIP_BACKOFF = 200`：截点落在一串密钥样的字（ASCII 字母、数字和 `- _ . + / = ~ % :`）中间时，退到 200 字内最后一个别的字之后；200 字内没有，截在上限减 200 处。已经截过的不再截 | `b48a4fb32acd` |
| api-1 | 设置没有范围和相互关系的检查：`warnFraction`、`hardFraction` 可以是 0，`hardFraction` 可以小于 `warnFraction`，`reserveTokens` 没有上限 | `contracts/src/settings.ts` 的 `COMPACTION_SETTING_RANGES`、`settingRangeProblem`、`compactionSettingsProblems`；`hardFraction` 要大于 `warnFraction`。core 的 `settings.update` 只拒绝这次新引入的问题（"设置不合法：…"），旧版本存下的值不挡别的修改。网页用同一张表，`memorySettingsProblems(form, original)`。s78 跟着改：降 `hardFraction` 时同一次把 `warnFraction` 也降下来 | `5484fda7f65a` |
| api-2 | 调低 `profileMaxChars` 以后，"确认档案"被字数上限拒绝 | `user_profile.update` 先判断没改和确认，正文改了才查长度 | `c7360c175dc2` |
| api-3 | 网页改记忆时，正文没改也按调低后的 `entryMaxChars` 挡保存 | `memoryFormProblem` 多一个 `original`，正文改了才查长度 | `e6eb15eff868` |

### B 组的复审（6 条，同样合入 `06d8cdba952f`）

| 编号 | 问题 | 改法 | 提交 |
| --- | --- | --- | --- |
| 1 | 来源说明把上一份摘要也归成"不是用户说的"，和 UPDATE 提示词的"Constraints 照原样保留"冲突，第二次序列化压缩可能丢掉你的要求 | 来源说明只管 `<conversation>`；`<previous-summary>` 的 Constraints 照 UPDATE 的"PRESERVE"保留。没用真实模型验证 | `6bba07490762` |
| 2 | 截点回退只管纯密钥样的字，带符号、空格、跨行的值（密码、连接串、PEM、助记词）截在中间还会留半截 | 清除时的脱敏器加 `clippedSuffixes`（`secrets/purge.ts`，`CLIPPED_SUFFIXES = [USER_MESSAGE_TRUNCATED_SUFFIX]`）：截断说明紧前面、至少 `SECRET_MIN_LENGTH`（4）个字的值前缀也换掉；SQL 的预筛选也带上截断说明 | `546c5e597093` |
| 3 | 转义认不出变体：全角或小号的 `<`、零宽字、形近字母、`<//`、NBSP、U+3000、`\v`、全角方括号等 | 匹配前先折叠：NFKC、去掉 `\p{Cf}`、形近字母、全角 `＜`、`﹤`、`<//`、NBSP、U+3000、`\v`、`\f`、U+0085、`［【〔`；正则里不写控制字符（lint 的 no-control-regex） | `6bba07490762`、`c0acf32d4f19` |
| 4 | 网页表单用浏览器自己的 min/max 校验，超出新范围的旧值挡住整页保存 | 表单加 `noValidate`，只用 `memorySettingsProblems` 和服务端的检查 | `91a14040071c` |
| 5 | 下限只挡住 0：`warnFraction` 0.001 一样每轮压缩；`warnAbsoluteTokens` 不在表里，设成 1 也行 | `usage.warnAbsoluteTokens` 1000～10,000,000；`warnFraction`、`hardFraction` 0.05～1 | `a3224ea787cd` |
| 6 | 改成 `HttpError` 以后没重建完的失败不再记日志；网页缓存也不作废 | `purgeLeakEverywhere` 记 `logger.warn`；网页的 `invalidateAfterPurgeError(queryClient)` 让清除这一页作废所有查询，其他标签页等下一次的 `leak.purged` | `6954a7a7e70a` |

### 另外两处修正

| 位置 | 问题 | 改法 | 提交 |
| --- | --- | --- | --- |
| 压缩失败的通知 | 通知一律写"它会在原来的会话上继续"，Dot 在 `context_full`、`error`、`paused` 时不对 | core `handlers/compaction.ts` 的 `failedNextStep(status)` 按 Dot 当时的状态写下一步：`context_full`"上下文还是满的，可以再点"重试压缩"，或者"新开会话"从头开始。"；`error`"它还停在出错状态，可以点"重试"或者"新开会话"。"；`paused`"它还暂停着，恢复后在原来的会话上继续。"；其他"它会在原来的会话上继续。" | `1265d777dd1a` |
| 场景 21 | 合入 F1 按请求种类分队列以后，摘要请求取不到原来放在普通队列的回复 | 摘要请求的回复改放 `onSummary` 队列 | `4daa0173e6a0` |

### 审查之后的修正（`555267a82208`）

改在 `server/src/dot/runtime.ts`、`server/src/store/projector.ts`、`core/src/memory.ts`（只改注释）。测试：`runtime-compaction.test.ts` 新加"整体审查之后的修正（早先失败的存记忆、只有种子的新会话）"5 个用例，改之前的代码上 5 个都不通过；`migration-006.test.ts` 改成投影版本不小于 5，场景 87 改为对照 `PROJECTION_SCHEMA_VERSION`。

| 位置 | 问题 | 改法 |
| --- | --- | --- |
| 早先失败的存记忆那一轮 | 同一个会话上早先有一次压缩失败，它的存记忆那一轮被截停、以存记忆的通知或工具结果结尾。再压缩一次时，这一轮被当成"没有回复的输入"：要么把旧的存记忆通知带进新会话，要么错追加"接着做"的通知，都多发一次请求 | `interruptedInputFrom` 多一个参数 `earlierFlushFrom`（`earlierFlushStarts` 给）。跳过那一轮：从那次压缩的 `flushFromOrdinal` 起，到之后第一条进上下文的、不是助手回复也不是工具结果的消息为止（`flushRangeEnd`）。那一轮的末尾也是一道边界，它之前没有回复的输入归那次压缩的 `afterFailedCompaction` 管 |
| 只有种子的新会话收到投递 | 新投递的第一次请求被暂停、重启、出错打断后，`holdAfterCompaction` 还按"以种子结尾"挡着，那段输入标了送达却没人回 | 种子之后有了没排除的消息就不挡，照 m1-spec 3.10 第 5 步接着做 |
| 重建时以失败的存记忆那一轮结尾 | 上下文停在失败压缩的、被截停的存记忆那一轮（后面没有通知、没有新投递），暂停再恢复或者重启后重建，`build()` 照"以输入结尾就接着做"又对存记忆的通知发一次请求 | `endsInFailedFlush`：这种情况 `build()` 不 `continue()`，接不接着做归 `afterFailedCompaction` |
| 读模型里旧的压缩记录 | 版本 5 的库里已有的 `dot_compactions` 行读回来只是 `JSON.parse`，不经过 upcast，没有 `coveredFrom` | `PROJECTION_SCHEMA_VERSION` 从 5 升到 6，启动时按事件重建 |

## 还没做完的

1. **压缩运行时（D2）：已做完。** 四条命令在 `09e38fb965cb`；运行时、`summarize-in-prefix.ts`、`dot.compact` 的结果处理和执行器在 `d07797f8af0f`；审查修复 `03de13be5b14`。
2. **`dot.session.compacted` 作废旧档案投递：已做完（`09e38fb965cb`）。** 换会话时也调 `dropStaleProfileDeliveries`。
3. **`usage_warning` 不再产生：已做完（`09e38fb965cb`）。** `Dot.usageWarned` 这个字段还在，见第 25 条。
4. **`prepareNewSession` 的两处接法：已做完（`d07797f8af0f`）。** 传了 `otherPayloadBytes`；紧急压缩的 `beforeOrdinal` 用 `emergencyStartOrdinal`。
5. **过时的注释：已做完（I 块 `040936271e3c`）。** `http/reads.ts` 和 `server/src/types.ts` 的注释改好了；`effects/registry.ts` 的在 `d07797f8af0f` 改好了。
6. **"没有上下文窗口信息"的提示：已做完（I 块 `040936271e3c`、`fca48d9041c2`）。** `DotListItem` 加了 `contextWindow`，0 表示没有窗口。
7. **网页算触发点用的窗口：已做完（I 块 `040936271e3c`、`fca48d9041c2`）。** 两边共用 `windowOfModel`。缺密钥的 Dot 运行时窗口是 0、网页显示目录里的窗口，这处差别留着。
8. **记忆条数和"存了 K 条"：一半做完。** 会话分隔线按页取写入历史，直到覆盖这次压缩（I 块 `040936271e3c`）。总 Dot 面板还是每个专业 Dot 查一次记忆列表（`ChiefSidePanel.tsx` 的 `MemoryCount`），没有汇总接口。
9. **记忆和档案的端到端（E、F）。** 409 已经由场景 71–73 走真的接口和 core 测过，`memory.usage` 重放不重复计数由场景 70 测过。`secretsHidden` 还没有端到端的场景，只在 E 的假命令总线上测过。
10. **frontmatter 的时间（B）。** 写 UTC，不是 3.2 例子里的 +08:00，还没定要不要改。
11. **孤立的仓库目录（B）。** 读模型不认识的只记日志，从不删。
12. **大仓库的重建（B）。** 500 次写入的仓库重建约 30～40 秒，期间占着那个仓库的锁；更快的 `writeTree`/`writeBlob` 写法不在 3.3 允许的 API 里。
13. **用户原话的时间（C）。** 取投递的 `createdAt`（你发出的时间），不是送达时间，还没确认。
14. **web 包的 `test` 脚本：已做完（I 块 `040936271e3c`）。** 加了 `"test": "vitest run"`。
15. **testkit s61 的 CHECK 解析器** 只认 `IN (…)`，`user_profile.profile_id` 的 `= 'profile'` 没核对。
16. **紧急压缩没有可摘要的内容：照现状定下，记为 D-241，待你确认。** 触发它的那一批之前没有别的消息时直接进 `context_full`。
17. **`manager.whenIdle` 等压缩：照现状定下，记为 D-242。**
18. **压缩失败后接着做的那条通知：已写进 spec 7.8 的实现注和 D-243。**
19. **压缩后什么时候接着做：已写进 spec 7.6 的实现注。** A 组修正后，打断了输入的也接着做；工作区的修正又加了一条：种子之后有了新投递的也接着做。
20. **`resume=false` 的压缩在截停的存记忆那一轮之后失败（D2）。** 旧会话以记忆工具的结果结尾，下一条投递接在后面，没有通知，看起来无害。工作区的修正让重建时不再对这一轮多发请求（`endsInFailedFlush`）。
21. **FakeHost 的 `dot.pause`：一半做完（I 块）。** 现在写 `dot_auto_paused` 通知，但不告诉总 Dot；`runtime-compaction.test.ts` 的失控保护用例还是只核对 `status` 和 `pauseReason`。
22. **场景 70 的两个 `test.fails`：已做完（I 块 `040936271e3c`）。** spec 4.2 加了实现注。
23. **场景 68、72、86 压缩那一半：已做完（F2a `1f7fc79bd153`、F2b `45ed9c2776fb`）。** 场景 73 的 source=user 由场景 75 核对。
24. **`requestKind` 的注释过时了（testkit）：还没改。** `faux-dot.ts` 的注释还说截停用 `agent.abort()`、压缩失败后 `continue()` 的请求会被认成 `memory_flush`。F2 没顺手改。
25. **`Dot.usageWarned` 还在。** 7.12 说去掉它的读写，但 `contracts/src/entities.ts` 还有这个字段，新建 Dot 时照旧写 false。去掉要改契约。
26. **被打断的输入还有两种没管（A 组修正的遗留）。** 并进种子的输入（序号小于 `seedCount`）认不出来；`resume=true` 的到触发点压缩不走"带过去"这条路，照原来的 resume 处理。
27. **追加"接着做"通知时的小竞争。** 追加通知期间 `deliver()` 可能先开始一轮。`appendResumeNotice` 的注释（"暂停了只落库"那句）A 组修正后过时了，没改。
28. **序列化摘要请求里助手的文字不按信封转义。** 靠来源说明把"用户"限定在 `[User]` 那几段里。
29. **来源说明没用真实模型验证。** 第二次序列化压缩时上一份摘要的 Constraints 会不会保留，验收脚本测不到（旧会话里只存了占位）。
30. **设置范围的上下限是估的（D-251，待你确认）。** 比如 `reserveTokens` 最多 65,536、`summaryMaxChars` 最少 1,000；都在 `COMPACTION_SETTING_RANGES` 一张表里，改一处就行。
31. **清除没重建完时其他标签页的缓存。** 发起清除的那一页作废全部缓存；别的标签页要等下一次清除成功的 `leak.purged`，期间还显示清除前的数据。
32. **FakeHost 和 SQLite 的两处已知差别。** 大小写折叠（`"i̇stanbul"`）和走 FTS 时的排序，见"I 块"。
33. **验收脚本抄了平台的常量。** 见"真实模型验收脚本"；导出它们就不用抄。
34. **真实模型验收：已做完（2026-11-18，通过）。** 见"真实验收"一节。留下两件等你定的：中文 token 估算偏多 30%～50% 要不要调系数；触发紧急压缩的输入本身放不下时要不要直接进 `context_full`。
