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

## 2. 决策函数的细化（`packages/core`）

- **排队和启动全部在 `schedule` 里做**（5.1）：每条命令之后，按 `queuedAt` 先来先启动 `queued` 的 Agent；`idle`、`completed`、`interrupted`、`failed`、`stopped` 且有存着的消息或待送答案的，也在这里开新一轮，开不了就转为 `queued`（意图 `send`）。阻塞原因按这个顺序判断：等你批准派活 → 工作区没 ready → 账号受限 → 并发名额 → 写锁。
- **插话**：`running` 且进程在的 Agent，把 `steer` 方式的消息和待送答案合成一个 `agent.steer`，执行时间推迟合并窗口。同一轮里每条消息只插一次（按已经产生过的 `agent.steer` 动作判断），插话没赶上（`no_active_turn`、`not_steerable`、失败）的消息改为 `queue`，答案留在"待送答案"里，收尾后开新一轮时附上。
- **任务简报从没送到过**（第一次启动就失败）的 Agent，再开新一轮时把简报放在最前面，这一轮记为 `brief`。
- **额度续跑的意图**保留到这一轮真正开始（`turn.updated`），重启时处在 `starting` 的还能按 5.8 退回 `queued` 续跑。
- **合并**：同一个"项目 + 目标分支"一次只处理一个；目标分支在准备之后动过（`stale`、`head_moved`），回到第 1 步，最多 3 次。没有批准过的检查命令时，不跑合并检查。合并检查用的临时工作区由 `merge.check` 动作自己建、自己删，不登记成工作区实体（spec 2.3 里 `merge_temp` 的状态流转在这一个动作内部完成）。
- **冲突预检**：有检查点提交、且项目里有两个以上活动的 worktree 分支时触发；已经排着一个的不重复排。提醒投给在相关分支上有 Agent 的 Dot，找不到的投给绑定了这个项目的所有 Dot。
- **请求的提醒次数**（`reminders`）同时当看门狗的"对象版本"用：每提醒一次加一，同一次只提醒一回。
- **重启对账**里，处在 `live` 且已经回答、还没送到的提问，改为 `message`，保持 `answered`，下次开新一轮时附上（D-155）。

## 3. 测试

- `packages/core/src/testing.ts` 的 `CoreSim`：内存读模型 + 固定时钟 + 确定性编号，跑命令序列、模拟执行器的结果和适配器事件。core 的状态机测试和 testkit 的场景测试都用它。
