# 里程碑 1 实现笔记

记录写代码时对 `m1-spec.md` 的补充和细化。这些都没有推翻已有的决定，只是 spec 没写到、实现时必须定下来的细节。改动 spec 本身的，会在这里注明；涉及决定的，另在 `decisions.md` 追加条目。

## 1. 契约的补充（`packages/contracts`）

| 位置 | 补充 | 为什么 |
| --- | --- | --- |
| 命令 `project.create` | 加 `isGitRepo`、`defaultBranch`，由 server 在提交前探测（`git rev-parse`） | 决策函数是纯函数，不能自己跑 git |
| 命令 `process.started` | 进程管理器启动进程后提交，登记 `processes` 表 | spec 5.7 有表，没写由哪条命令写入 |
| 命令 `system.status` | 探测结果（Codex 版本、登录、Windows 沙箱）写进读模型 | 网页和 `capabilities` 工具都要读 |
| 动作 `system.probe` | 重新探测外部智能体 | 同上 |
| 事件 `dot_session.updated` | 会话的 `lastContextTokens` 变化 | 用量提醒要用（3.8） |
| `Agent.queuedAt` | 进入 `queued` 的时间，先来先启动（D-150） | 排队顺序要有依据 |
| `Agent.usage` | 最近一次上下文用量（4.3 `usage.updated`） | 网页显示 |
| `AgentFinishing.drainForced` | 看门狗"等命令结束超时"后为 true，第 1 步不再等 | 5.6 规则落到状态上 |
| `AgentTurn.answerRequestIds` | 附在这一轮前面的答案（D-155），这一轮开始后转为 `resolved` | 4.9 "送出后请求转为 resolved" |
| `CheckRun.tree` | 检查开始时工作区干净的话，HEAD 的文件树 | 6.6 第 2 步"和检查通过的提交文件树相同时跳过" |
| `Merge.checkedOutAt` | 目标分支签出在哪个目录（`merge.prepare` 的结果） | 6.6 第 3 步应用前核对那个工作区的写锁 |
| `EffectResults` | 每种动作的结果格式（zod），决策函数和执行器共用 | spec 只写了动作，没写结果 |
| `EffectFailure` | 失败时的分类：`config_mismatch`、`spawn_failed`、`no_session`、`auth`、`git`、`timeout`、`other` | 决策函数按分类给 Dot 写说明 |
| `routes.ts` | 7.2 的每条写接口对应哪条命令、哪些字段由 server 固定（比如 `by: "user"`） | 网页、HTTP 层、OpenAPI 共用一份 |
| `Agent.queuedFrom` | 因为"有存着的消息"而进入 `queued` 之前的状态 | 重启清空待发列表后（5.8 第 3 步），排队的理由没了，要退回原来的状态，不能凭空开新一轮 |
| `workspaces.path` | 不唯一，只建索引 | 项目目录本身是一个工作区，你又批准把同一个目录当工作区时直接复用；清理掉的 worktree 目录也可能被新的工作区重新用到 |
| `merge.apply` 的 `dirty` 结果 | `message` 以 `target_busy:` 开头表示目标分支所在的工作区有可写的 Agent（写锁被占），以 `target_locked:` 开头表示残留的 `index.lock`；其余是真的有未提交改动 | 结果枚举里没有"忙"，不为这一个值改契约；决策函数按前缀分别处理 |
| 命令 `secret.purge_leak` | `values` 恒为空：泄露的值只在 HTTP 层用来改写，命令里只记密钥名和改写的条数 | 不然泄露的值会再被写进事件 |
| `merge.apply` 的 `dirty` 结果（补充） | `platform_lock:` 前缀表示平台上次在你的目录里快进时被中断（留下了平台的锁，或者 HEAD 没变、工作目录却不干净），`message` 附上 `git status --short` 和 `git diff --stat HEAD`（约 4000 字符）；决策函数据此发 `platform_lock_file` 通知、合并转为 `blocked`。`target_locked:` 只指不能证明是平台的锁（D-174） | 同上，不为它改结果枚举 |
| `CommandConfig.runOn` | 检查命令的三个开关 `afterReport`、`readOnlyAgents`、`beforeMerge`；初始化命令为 null。存在 `payload_json` 里，迁移 `002_command_config_run_on.sql` 给已有行补默认值，重放旧事件时 `projectionOf` 补同样的值（D-172） | 6.4 的"在哪些情况下跑" |
| `SystemStatus.codex.models` | `model/list` 的结果，`capabilities` 工具和网页都读；`system.status` 可以带 `versionMessage`，只用来发 `driver_version` 通知，不进读模型 | Dot 要知道 Codex 能用哪些模型 |
| `PlatformProcessManager.cleanupPlatformContainer()`（`server/src/process/api.ts`，后端层叫 `cleanupPlatform()`） | 返回 `boolean`：能确认平台的 git 都已结束时为 true（systemd、cgroup、Windows Job），进程组方式为 false（D-174） | 重启删锁要有依据 |
| `effect.result` | 决策函数按 `EffectResults` 校验成功结果，格式不对的按失败处理，备注里写明哪个字段不对 | 防止执行器的结果缺字段时决策函数读到 `undefined` 出错 |

## 2. 决策函数的细化（`packages/core`）

- **排队和启动全部在 `schedule` 里做**（5.1）：每条命令之后，按 `queuedAt` 先来先启动 `queued` 的 Agent；`idle`、`completed`、`interrupted`、`failed`、`stopped` 且有存着的消息或待送答案的，也在这里开新一轮，开不了就转为 `queued`（意图 `send`）。阻塞原因按这个顺序判断：等你批准派活 → 工作区没 ready → 账号受限 → 并发名额 → 写锁。
- **插话**：`running` 且进程在的 Agent，把 `steer` 方式的消息和待送答案合成一个 `agent.steer`，执行时间推迟合并窗口。同一轮里每条消息只插一次（按已经产生过的 `agent.steer` 动作判断），插话没赶上（`no_active_turn`、`not_steerable`、失败）的消息改为 `queue`，答案留在"待送答案"里，收尾后开新一轮时附上。
- **任务简报从没送到过**（第一次启动就失败）的 Agent，再开新一轮时把简报放在最前面，这一轮记为 `brief`。
- **额度续跑的意图**保留到这一轮真正开始（`turn.updated`），重启时处在 `starting` 的还能按 5.8 退回 `queued` 续跑。
- **合并**：同一个"项目 + 目标分支"一次只处理一个；目标分支在准备之后动过（`stale`、`head_moved`），回到第 1 步，最多 3 次。没有批准过的检查命令时，不跑合并检查。合并检查用的临时工作区由 `merge.check` 动作自己建、自己删，不登记成工作区实体（spec 2.3 里 `merge_temp` 的状态流转在这一个动作内部完成）。
- **冲突预检**：有检查点提交、且项目里有两个以上活动的 worktree 分支时触发；已经排着一个的不重复排。提醒投给在相关分支上有 Agent 的 Dot，找不到的投给绑定了这个项目的所有 Dot。
- **请求的提醒次数**（`reminders`）同时当看门狗的"对象版本"用：每提醒一次加一，同一次只提醒一回。
- **重启对账**里，处在 `live` 且已经回答、还没送到的提问，改为 `message`，保持 `answered`，下次开新一轮时附上（D-155）。

- **停止**（4.5）：停止时取消这个 Agent 排着的动作，但**检查点提交照做**（包括进程意外退出后排着的那一次），改动要留在提交里；还没开始的项目检查直接把检查记录改为 `cancelled`（正在跑的由执行器以"已取消"提交结果）。只有在排队等工作区的 Agent 被停止、又没有别的 Agent 在等时，才一并取消工作区初始化；被取消的初始化结束时，如果又有 Agent 在等，就重新初始化。
- **请求和进程代次**：Agent 不再等（轮次结束、进程退出、停止）时，已经回答、但回复没送到的提问也改为 `message`，下次开新一轮时附上，和重启对账一致。"还有没有阻塞式请求在等"只算当前进程这一代的请求。
- **额度**：没有自动续跑时间的受限 Agent，账号受限到期时，如果存着消息或答案，转为 `idle`，由 `schedule` 按存着的消息开新一轮。
- **Dot 的身份**：以 `dot` 身份提交的 `agent.message.send`、`agent.stop`、`request.respond` 必须写 `from`/`by: "dot"`，并且一律核对会话（3.8），不能借 `user` 的身份绕过。
- **插话合并**：同一轮里还在等合并窗口的 `agent.steer`，新产生的插话用同一个执行时间，执行器把它们合成一次发出（4.4）。

## 3. 服务的组装（`packages/server`）

- **入口**：`createOpenDots(options)`（`src/app.ts`）把所有模块接起来，`main.ts` 和场景测试都用它。数据目录取 `OPENDOTS_DATA_DIR`（默认 `~/.opendots`，D-129），端口取 `OPENDOTS_PORT`，默认 **7787**（spec 没定端口）。
- **启动顺序**照 5.8：拿单实例锁（在 `createOpenDots` 里、打开数据库之前）→ 搬主密钥、核对主密钥 → 自检（Node、FTS5、git）→ 结束残留进程、清理平台容器 → `runtime.reconcile` → 起 MCP 汇报服务（Agent 启动前要有地址）→ 恢复各个 Dot → 接上活动跟踪 → 执行器先处理上次留下的 `running` 动作 → 后台发起 Codex 探测 → 执行器开始认领 → 定时器、看门狗 → HTTP。探测在所有平台上都在执行器开始认领之前发起；Windows 上同时回到"待定"，用沙箱的动作要等它选完（D-175）。
- **关闭**：正常关闭时不再认领动作，结束所有登记在案的子进程（不然 Codex 会在没人管的情况下接着跑），等总线空了再关数据库。`stop({ crash: true })` 模拟崩溃：什么结果都不提交、子进程不管，直接断开，供重启测试用。
- **配对链接**（7.4）：只打印在终端里，不写日志。还没有有效的网页会话时启动就打印一个；终端里输入 `p` 回车再生成一个。spec 写的是"首次启动时"，这里按"没有有效会话"判断，效果相同，数据目录换了也能用。
- **拒绝读取的路径**（4.4、D-134）：spec 写"OpenDots 数据目录"，但平台建的 worktree 就在数据目录里，整个拒绝的话 Agent 读不了自己的工作区。实际拒绝的是数据目录里除了 `worktrees/` 以外的部分：数据库文件和它的 `-wal`、`-shm`，主密钥文件，`outputs/`、`reports/`、`logs/`；再加上 `~/.ssh`、`~/.codex/auth.json`（或 `CODEX_HOME` 下的），以及 `~/.aws`、`~/.azure`、`~/.config/gcloud`、`~/.config/gh`、`~/.docker/config.json`、`~/.kube/config`、`~/.netrc`、`~/.git-credentials`、`~/.npmrc`、`~/.pypirc`、`~/.gnupg`、`~/.claude/.credentials.json`、`~/.config/opendots`。不存在的路径照样写进配置，`codex sandbox` 实测不受影响（Windows 的 elevated 例外：用它之前先把不存在的文件建成空文件，D-175）。主密钥这部分后来改成：旧位置 `<数据目录>/master.key` 只在还存在时列入，`~/.config/opendots` 这类 OpenDots 专用配置目录在主密钥放在里面或目录已存在时才列入（D-171）。V 验收修复（m6-spec v1.0）：Windows 上另列 `%APPDATA%\gcloud`、`%APPDATA%\GitHub CLI`、`%APPDATA%\gnupg`（没有 `APPDATA` 时按 `<主目录>\AppData\Roaming` 算），以及 `CLOUDSDK_CONFIG`、`GH_CONFIG_DIR`、`XDG_CONFIG_HOME\gh`、`GNUPGHOME` 指的目录（只认绝对路径，变量名不分大小写，加在默认位置之外，上面 Linux 的那几条照列）；`~\_netrc` 和 `~\.netrc` 只在存在时列入，所以也不会被建成空文件：curl（git 的 HTTP 也走它）先找到空的 `.netrc` 就不再读 `_netrc`。Linux 上 `~/.netrc` 照旧，不存在也列。以前用 elevated 跑过的机器上可能留着一个这样建出来的空 `.netrc`，没有自动删。
- **app-server 的环境变量**：只从平台自己的环境里挑白名单（`codexHostEnv`），加上代理变量。Agent 执行的命令：Windows 上每个 Agent 都用 `set` 补上 D-167 第 1 点那六个系统变量，联网的再加代理变量（4.4、D-162 第 4 点）。V 验收修复（m6-spec v1.0）：Windows 上另 `set` 一个 `PSExecutionPolicyPreference=Bypass`（`windowsCoreExtras`，项目检查也带），宿主上有同名变量也用 Bypass 盖过，命令里再起的 PowerShell 和 npm 的 `.ps1` 包装脚本才不被执行策略拦下。它不是安全边界，组策略（MachinePolicy、UserPolicy）照样优先。
- **密钥加密**：照 D-114 用 `@noble/ciphers` 的 XChaCha20-Poly1305，随机数 24 字节。早期开发版本用过 AES-256-GCM（12 字节随机数），那种数据解不开，要重新写入密钥（M1 还没有发布过，没有做迁移）。
- **另存成文件的内容也脱敏**（D-134 第 4 点）：超长命令输出、超长汇报全文、检查和初始化的完整输出，写盘前把已知密钥值换成占位符（检查输出写完后整份过一遍，免得密钥被拆在两块输出之间）。清除泄露内容时打开 `secure_delete`，改完把 WAL 并回主文件并截断，再 `VACUUM`，不让旧的页面映像留在 WAL 或空闲页里（D-134 第 5 点）。
- **关闭时收掉本实例的空容器**：正常关闭的最后，所有进程都结束之后，Linux 上把本实例自己的容器收掉（systemd 方案停掉 `opendots-<实例>.slice`，自建 cgroup 方案删掉实例目录）；里面还有进程就不动，下次启动时重新建。spec 没写容器的生命周期；不收的话每个数据目录都在 systemd 里留一个 slice。场景测试每个用例一个数据目录，攒到两千多个之后 `systemd-run` 明显变慢，整套测试大面积超时，这就是起因。
- **编号**：UUIDv7 同一毫秒内用递增计数填 `rand_a`，保证按生成顺序有序（2.1 写了"按时间有序"，没写同一毫秒内怎么办）。

## 4. 测试

- `packages/core/src/testing.ts` 的 `CoreSim`：内存读模型 + 固定时钟 + 确定性编号，跑命令序列、模拟执行器的结果和适配器事件。core 的状态机测试和 testkit 的场景测试都用它。
- `packages/core/test/regress/`：对抗审查找到的问题，每个一条回归测试（编号 B1–B15）。
- `packages/testkit`：场景测试（9.4）。`Scenario` 起一个完整的 OpenDots（临时数据目录、真的数据库、总线、执行器、git、进程管理器、MCP 服务、DotRuntime），只换掉 Codex 适配器（`FakeCodex`，进程照样经进程管理器启动、汇报照样走真的 MCP 服务）和 Dot 的模型（pi 的 faux provider）。`settle()` 等总线、执行器、Dot、假 Codex 的脚本都停下来、并且连续两遍没有新事件；时钟默认是手动推进的 `ManualClock`，看门狗、额度定时器、插话合并窗口都只在 `advance()` 时触发，测试里没有 sleep。项目检查用真的 `codex sandbox`（不调模型）。
- **场景覆盖**：9.4 的 32 个场景都有测试（`packages/testkit/test/sNN-*.test.ts`，一个场景可能拆成几个文件）。有两处只覆盖了一部分：
  - 场景 22（不认识的服务端请求）：`FakeCodex` 换掉了整个 Codex 适配器，测试里把真适配器的翻译结果经 `sess.emit` 接进来，没有走真的 app-server 进程。适配器本身的处理由 `packages/adapter-codex` 的回放测试覆盖。
  - 场景 23（恢复会话时的保护）：同样只能检查平台交给适配器的 `OpenSessionInput`，再用适配器的 `buildThreadResumeParams` 算出请求参数来核对，没有看到真的 `thread/resume` 报文。
- **场景测试找到并修好的问题**：审批提醒只提醒一次（5.6）；停止时没有先 `interrupt()`（4.5 第 2 步）；被结束的检查留下的文件进了停止时的检查点提交（4.5 第 4 步）；检查产物清单从不清理（6.4）；合并树和检查通过的树相同也不跳过检查（6.6 第 2 步）；崩溃后重放的检查点提交丢了提交号（5.5）；平台拼的 source=user 条目里引用的 Agent 原文没转义（3.3）；另存的长输出、汇报全文、检查输出没脱敏，清除泄露后 WAL 里还留着旧字节（D-134）；Windows 上不联网的 Agent 缺 D-167 的系统变量；全新安装第一次启动也发"已重启"通知。
- **真实 Codex 的端到端验收**（第 11 节）：`packages/testkit/e2e/real-codex-s01.ts`，场景 1 用真的 Codex app-server（会调用模型），Dot 仍是 faux 模型按脚本走。不在 `pnpm test` 里，要设 `OPENDOTS_E2E_REAL_CODEX=1` 手动跑；数据目录和项目放在临时目录，报告写在 `<临时目录>/report.json`。2026-11-15 经用户同意跑过一次：Codex 0.169.0，默认模型（`gpt-6.1-sol`），18 项检查全部通过，约 30 秒，4 次模型请求、约 6.9 万输入 token。Agent 第一轮就用 `submit_report` 交了汇报，只加了 `NOTES.md`，检查点提交、范围检查、沙箱里的项目检查、两条投递、任务单完成、归档、关闭后无残留进程都对。Codex 0.169 默认开了"代码模式"：模型用一个 `exec` 工具在 JS 里调 `exec_command`、`apply_patch` 和 MCP 工具，嵌套的每个调用照样各自成为一个条目。
- **端到端验收找到并修好的问题**：项目检查的进程登记在 Agent 名下（`ownerKind: agent`），正常退出被当成 Agent 的 Codex 进程意外退出：`sessionLoaded` 被改成 false、记一条假的"进程退出，没有追问汇报"，之后空闲关闭不会发生，下次发消息还要多换一次代次、多做一次 `thread/resume`。每一轮跑了检查都会这样，假 Codex 的场景测试里没有"跑检查 + 空闲关闭"的组合，所以没发现。现在检查进程挂在检查运行名下、带着 Agent 编号（4.5 的"挂在 Agent 名下，停止 Agent 时一起结束"由 `terminateOwner` 按 Agent 编号做到）；回归测试在场景 26。另外，检查不到 1 秒时投递里写"不到 1 秒"，不再写"0 秒"。
- **外壳的已知限制**（以后补）：没有"卡住某个动作、某条命令、某个 Dot 事件"的钩子，重启测试只能替换实例方法来制造崩溃点；`settle()` 在有动作故意一直跑、或者 Dot 的模型请求被卡住时会一直等，这时用 `waitFor()`；看门狗跑完一次才排下一次，`advance()` 一次推很久只触发一次检查，要按 30 秒一步推进；`restart()` 不转交 `app`、`http` 选项。

## 5. 要你确认的事

真实 Codex 端到端验收时发现的，都还没改：

1. ~~**Agent 和检查的沙箱都能写整个 `/tmp`**~~ **已按 D-170 改掉**（你确认过）。工作区可写的两个权限配置都加了 `":slash_tmp" = "read"`；每个工作区可写的 Agent 有 `<数据目录>/tmp/agents/<名字>`，每条检查、初始化命令有 `<数据目录>/tmp/runs/<名字>`，作为 `TMPDIR`（`:tmpdir` 仍可写）。名字是编号的 12 位短哈希（D-170 本身没定命名，这是实现时定的）：评审时发现用完整编号的路径有 70 多字节，Chromium、Playwright 在 `$TMPDIR` 下建的套接字会超过 108 字节的上限，检查会无故失败。实现上：
   - Agent：监管器在打开会话前建好目录（权限 0700），适配器把它设成 app-server 进程的 `TMPDIR`（Codex 的 `:tmpdir` 按这个进程的环境算），也通过 `shell_environment_policy.set` 传给命令；打开会话时核对 Codex 回报的 `excludeSlashTmp` 是 `true`，不是就报沙箱不一致。归档时（结束进程那一步）删掉。为此决策函数改成归档时总是发 `process.terminate`（原因"归档"），以前只在会话还在或有进程时发；没有进程时结束进程那一步什么都不做，只删目录（m1-spec 2.3 相应改了一句）。删之前再看一眼：Agent 已经被重新打开、有新会话的不删。平台启动时删掉已归档、找不到的 Agent 的目录，再删掉整个 `tmp/runs/`；命令留下的只读目录先改回可写再删（不跟随符号链接），一项删不掉只记警告，不影响别的。
   - 检查、初始化、合并检查：`codex sandbox` 进程的 `TMPDIR` 设成私有目录，命令跑完（进程树确认结束后）删掉，启动失败也删。
   - 只读、完全访问和 Windows 不变。
   - 验证：`codex sandbox`（单元测试和场景 18）里写 `/tmp` 被拒绝，`$TMPDIR` 和工作区（即使在 `/tmp` 下）照常能写；用真的 app-server 只做 `thread/start`（不开轮次、不调模型，`packages/testkit/e2e/real-codex-slash-tmp-probe.ts`）核对过 `excludeSlashTmp: true` 和 app-server 的 `TMPDIR`。
   - 还留着的：各 Agent 的临时目录互相读得到（以前共用 `/tmp` 也一样）；要拦的话可以把别的 Agent 的目录加进拒绝读取，没做。
2. **Agent 的最后一条回复会作为中间消息投给 Dot**，和汇报一起到。没有汇报的那一轮，"未汇报"里又附了同一条最后消息（D-137），Dot 会在同一批里看到两遍。可以不把这一轮最后那条回复当中间消息投递。
3. **归档时先记 `archived`，同一个事务里才发结束进程的动作**，进程大约 0.2 秒后才退出。m1-spec 第 2 节写的是"进程还在的先关掉"，4.8 写的是收到原因为"归档"的退出时再转为 `archived`。实际影响很小（`archived` 的 Agent 新起的进程会立即被结束），要不要照 spec 改成等进程退出再转？
4. **Codex 0.169 默认允许 Agent 再开子 Agent**（多 Agent v2，提示里说有 4 个并发名额）。这符合 D-09（默认能力）和 D-13（不归 OpenDots 管，权限跟随父 Agent）；但 D-13 要的"只读显示在父 Agent 下面"里程碑 1 没做，子 Agent 的条目在时间线上只显示成通用的"Codex 条目"。确认一下：里程碑 1 先这样，还是要补上显示？
5. **`Agent.lastActivityAt` 从来没写过**，一直是 null。看门狗用的是内存里的活动跟踪和 `updatedAt`，不受影响。要么去掉这个字段，要么照活动时间写进去。

之前列给你、还没确认的：D-164 第 3 点（Windows 上优先 mxc）；elevated 沙箱慢、留下持久 ACL、断网时代理端口仍可连；沙箱里 Schannel 的 HTTPS 失败；商店版 PowerShell 跳出 Job 的补救（D-168）；D-169 `synchronous=FULL` 的开销（这些见 `docs/spikes/windows.md`）；拒绝读取路径的细化（第 3 节）；全新安装首次启动不发"已重启"通知、平台引用 Agent 原文时转义（第 4 节）。

## 6. 补齐缺口（2026-11-16）

盘点出的 10 项缺口都补上了，之后做了一轮对抗审查（30 条疑点，确认 21 条，全部修掉并各有回归测试），全量测试 915 条通过。涉及取舍的写进了 `decisions.md` D-171 到 D-175，这里记实现上的细节。

1. **Windows 沙箱接线**（D-164、D-165、D-175）：`runtime/windows-sandbox.ts` 管选择和"待定"，`workspace/sandbox-probe.ts` 是就绪检查（sh 和 PowerShell 两个版本），`adapter-codex/src/windows-setup.ts` 做初始化（`setupStart` 只用 elevated，默认超时 10 分钟，失败不自动重试）和只读 readiness。指定 mxc 或 elevated 时只检查它；auto 先 mxc，不行再 elevated；都不通过时 effective 为 null，不派需要沙箱的 Agent；项目检查的每条命令直接判失败，初始化第一条判失败、其余跳过，合并检查有初始化命令时停在初始化阶段（没有时检查命令每条判失败）。探测进程挂在 `check_run` 名下，编号 `sandbox_probe:<实现>`，临时工作区在 `<数据目录>/tmp/runs/` 下。驱动依赖 `codexBinary`、`codexHome`、`windowsSandbox` 可以传取值函数（`DriverDep<T>`），每次打开会话时取值。V 验收修复（m6-spec v1.0）：PowerShell 版探测另写、另跑一个一行的 `.opendots-probe.ps1`，被执行策略拦下时结果里多一个 `note`（带 `Get-ExecutionPolicy` 读到的策略），不算不通过；`note` 写进 `probeMessage`，指定了实现、auto 选中 mxc、退回 elevated 三种情况都写。
2. **单实例和自检**：`<数据目录>/instance.lock` 用 SQLite 的 `locking_mode=EXCLUSIVE` 加一个不提交的 `BEGIN EXCLUSIVE`，持有者写在 `instance.json`（只用来报错）。持有锁的进程里不能用 fs 打开再关闭这个文件（POSIX 上关闭任意一个描述符会丢掉本进程在它上面的所有锁）。退出码：已知的启动失败（数据目录被占用、自检没通过、主密钥冲突或缺失）为 1，只打印原因；其他启动失败也是 1，打印完整错误；运行中没接住的异常为 70；`OPENDOTS_PORT` 无效为 2。
3. **日志**：`<数据目录>/logs/opendots-YYYY-MM-DD.log`，每行一个 JSON（`time`、`level`、`msg`、`meta`），保留 14 天，同时打到终端。所有模块的 logger 先经过密钥库脱敏，配对码抹掉；脱敏本身出错时，这条日志里的每段文字（`msg` 和 `meta` 里的字符串）都换成"‹脱敏失败，内容已省略›"，所以启动失败的日志要在关掉服务（数据库）之前写。崩溃日志 `logs/crash-<时间>.log` 同步写、脱敏、不自动清理，只存在本地（D-79）。
4. **清除泄露时 Dot 的内存**：改写包在 `DotRuntimeManager.purgeLeak` 里：所有 Dot 先停下（中止运行、等在途命令提交完、丢掉内存上下文和 pi-ai 的会话状态）→ 总线空了 → 改写 → 所有 Dot 按改写后的库重建、续跑。按命令编号去重，同一 Idempotency-Key 的并发重试只中止、改写一次；停下期间的换会话等恢复后再做。不经这条路来的 `leak.purged` 让所有 Dot 重建。私有临时目录和 worktree 不改写（是 Agent 自己的工作文件）。
5. **取消任务单、计划依赖提醒**：见 D-173。提醒总在 Dot 自己调 `plan_update` 之后产生，会进下一批投递，可能多唤醒一次 Dot；嫌成本高的话可以改成写进 `plan_update` 的工具结果里。网页的计划里每步显示它依赖的是哪几步和它们的状态。
6. **Dot 看到 Codex 模型列表**：探测时调 `model/list`，结果进 `SystemStatus.codex.models`，`capabilities` 工具返回。`codex_login_required`（从"不是没登录"变成"没登录"才发）和 `driver_version`（按版本去重，读过的也算）两种通知由 `system.status` 的处理函数发。
7. **主密钥移出数据目录**：见 D-171。`createOpenDots` 的 `masterKeyFile` 是必填项，默认位置只由 `main.ts` 算，测试和其他调用方不会在不知情时写到真实的配置目录；testkit 把它放在 `<临时根目录>/keys/master.key`。`main.ts` 启动时打印主密钥路径。
8. **检查的运行时机**：见 D-172。网页上三个开关是"每次交回汇报后跑""只读 Agent 交回汇报后也跑""合并前跑"，命令列表多一栏"什么时候跑"（初始化命令显示"新建工作区时"）。三个都关等于停用，显示"不自动跑"。
9. **`index.lock`**：见 D-174。`git/locks.ts` 的 `PlatformLockTracker` 只在内存里，记每个目录里正在跑的平台 git 和"中断标记"，每个标记只报告一次。重启时删了哪些锁、留了哪些，只写日志，没进重启摘要。
10. **顺带改正**：并发上限的默认值原来写成了 4（骨架阶段就这样，没有记录），改回 D-61 的 6；补上几个文件缺的 SPDX 文件头（9.3）。
11. **测试**：新场景（m1-spec 9.4 第 33–39 条）s33（Codex 探测和通知）、s34（主密钥位置和迁移）、s35（清除泄露时重建 Dot）、s36（重启时的 `index.lock`）、s37（单实例和启动失败）、s38（取消任务单通知）、s39（计划依赖提醒），以及 `s18-check-run-on`；单元测试覆盖选择、就绪检查、补建文件、锁的认定、主密钥迁移的各种边界。

**还留着的**（没做，或者要你决定）：

- Windows 上的这些路径（PowerShell 版探测、mxc 和 elevated 的就绪检查、`setupStart` 加 UAC、补建拒绝读取的文件、单实例锁）都只在 Linux 上用假的 Codex 和函数级测试验证过，没在真的 Windows 上跑过；elevated 断网时会不会拦住连本机随机端口也要确认。
- elevated 的 readiness 挡不住"沙箱账户密码被另一个 `CODEX_HOME` 重置"的情况。
- 清除泄露不覆盖 Codex 那边：运行中的 app-server 线程历史和 `CODEX_HOME/sessions` 里的记录仍有泄露值，后续轮次还会发给模型。要彻底清除，得决定是重开这些 Agent 的线程，还是提示你。
- macOS 和 Linux 进程组方式下，崩溃后 OpenDots worktree 里的残留锁要你手动处理（D-174 第 3 点）。`update-ref` 留下的 ref 锁、`HEAD.lock` 没处理。
- 挪数据目录后主密钥位置会变：库里已有密钥时，启动会以"主密钥缺失"拒绝，要设 `OPENDOTS_MASTER_KEY_FILE` 指回去；库里还没有密钥时会在新位置新建一把，旧的那把留在原处；主密钥真丢了的话，目前没有不删 `secrets` 表就能启动的办法。
- 只读 Agent 的检查和同一工作区的可写 Agent 并发时，结果可能不稳定；检查期间先改、跑完前又改回，核对不出来。
- 审批卡看不到检查命令的超时：`command_config.propose` 没把 `timeoutSec`（还有 `name`）放进请求的 `data`，详情里"名字""超时"两行一直是空的，名字只出现在标题里。
