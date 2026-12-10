# 内置轻量助手：剩余工作交接

> 2026-12-06 续开发更新：受管宿主、运行时、会话、建议卡片与发布集成已实现，最新验证及剩余验收见 [续开发与离线验收](./builtin-agent-validation.md)。下文保留为本次续开发前的历史交接，不再代表当前工作区状态。

更新：2026-12-06。面向接手开发的会话或同事；本次仅整理文档，没有继续实现功能或重跑代码测试。

## 1. 接手结论

**工具执行基础已经完成并提交，内置轻量助手尚不能派发。** 下一步先接平台受管进程与私有协议客户端，再补运行时、模型会话、平台工具和界面，最后完成发布集成与验收。不要把单文件宿主和 bwrap 的通过记录当作完整助手验收。

先读这三份文件，不必重读全部历史：

1. [已确认决定](./decisions.md)第四十节 D-356～D-363，行为以这里为准。
2. [规格](./builtin-agent-spec.md)第 4～9 节，包含工具、权限、会话、平台工具与本机范围。
3. [实现记录](./builtin-agent-implementation.md)，包含工具宿主接口约束、已有验证和已知限制。

本交接的开发拆分是执行建议；不会新增或改写已确认决定。与 builtin 无关的 M6/M7 验收另见第 7 节。

## 2. Git 与工作区

| 项目 | 本次核对状态 |
| --- | --- |
| 当前分支 | `codex/builtin-toolhost` |
| 当前工作区 | `/root/.codex/worktrees/builtin-toolhost/opendots`，本会话已关联这个路径 |
| 本交接前 HEAD | `283111f`，工作区干净；交接文档由后续单独提交保存 |
| 主线基点 | main `f2bae9a`；本地 main 比本地 `origin/main` 领先 119 笔，未拉取远端，不能据此判断远端最新状态 |
| 设计提交 | `7682532`、`443b558`，已在当前分支，不要再次 cherry-pick |
| 代码提交 | `bf00105`：工具宿主、测试、独立构建及 lockfile |
| 实现记录提交 | `283111f`：实现范围、验证证据及后续计划 |

主线工作区 `<workspace>/projects/opendots` 有用户原有的两份未提交文档：`docs/handoff.md`、`docs/m7-impl-notes.md`。原设计工作区 `<workspace>/projects/opendots/.claude/worktrees/epic-shtern-f835b6` 的 `docs/builtin-agent-spec.md` 也有未提交修改。这三份均保留原样；原设计文档末尾的待议内容不能当作已确认决定。

此前迁移留下的 `<workspace>/projects/opendots/.claude/worktrees/codex-builtin-toolhost` 是旧副本，不能继续在里面开发。其原 `.git` 已可逆改名为 `.git.worktree-backup-20261206`，完整代码仍保留；当前 Git 登记指向上表的新工作区。

接手先在当前工作区运行 `git status --short --branch`、`git log -5 --oneline`。沿用当前分支即可；需要并行时从它创建 `codex/` 分支和独立 worktree，按模块分配文件，集成者统一处理契约、迁移和接线。提交按功能拆分，只暂存本任务修改。不要对 main 或其他工作区执行 reset/clean、覆盖原文档，或顺手合入全部设计分支。合并、推送和发布另行安排。

## 3. 已完成的基础与代码入口

| 入口 | 已有内容 |
| --- | --- |
| `packages/builtin-toolhost/src/protocol.ts`、`config.ts` | 协议版本 1、初始化配置、环境白名单、工具参数与批准判断；平台命令上限默认 600 秒，单次 run 默认最多 120 秒 |
| `src/host.ts`、`main.ts`（同包） | NDJSON JSON-RPC；initialize/tool.call/tool.cancel/shutdown；一次初始化、一次活跃工具调用；EOF、信号和关闭清理 |
| `src/files*.ts`（同包） | read/list/grep/write/edit，路径清单、原子写、唯一替换、限额；Worker 正则截止与取消 |
| `src/commands.ts`（同包） | 私有输出、头尾截断、超时、取消、常规后代清理；Windows 复用 odjob，缺少时明确失败 |
| `src/sandbox.ts`（同包） | buildSandboxLaunch/probeSandboxLaunch/revalidateSandboxLaunch/spawnSandboxLaunch；bwrap 候选、实际探测、路径重校验、额外遮盖 FD |
| `scripts/build-lib.ts`、`scripts/build.ts`（同包） | 单文件构建、source map 来源限制、Node 外部依赖检查与通用产物审计 |
| `packages/builtin-toolhost/test/` | 文件、命令、协议、清理失败、启动计划、独立产物及真实 bwrap 集成测试 |

该包不包含模型循环、凭据读取、平台状态工具或运行时注册。只把包加到 workspace 不会启用 `rt:builtin`。`RuntimeKind` 目前仍只有 codex/claude/acp；已有实体的 `source: "builtin"` 表示条目来源，不能误认为新执行器种类已经存在。

## 4. 剩余开发工作与验收

### P0-A：平台受管启动与私有协议客户端（建议第一项）

先看 `packages/server/src/agents/supervisor.ts`、`packages/server/src/process/`、`packages/server/src/runtime/env.ts`、`deny-read-extra.ts`、`tmp.ts` 和 `layout.ts`。建议将新平台侧代码集中在 `packages/server/src/builtin/`，避免把模型或平台依赖加入工具宿主包。

- 为每个 Agent 的一代会话登记并启动工具宿主，`ownerKind=agent`；复用现有进程管理、临时目录、写锁、主机租约和并发占用。正常结束、停止、冷恢复和启动中失败都要有确定的收尾路径。
- 建立私有 JSON-RPC 客户端：版本协商、请求编号、逐行限额、结果/错误关联、取消、断线、关闭及初始化失败。正常客户端等待 initialize 成功后才发送工具调用。
- 由平台计算实际 root/tmp/output、白名单环境、平台保护路径和凭据拒读清单；保留 Agent 自己的私有 tmp 例外。已存在的控制 socket 也要纳入保护，不能因类型特殊忽略。
- 调用 bwrap 计划与探测 API，使用经过探测的实际能力决定派活批准。失败走明确的无系统沙箱策略，不能静默放宽后继续使用旧批准。启动时保留遮盖 FD；核对它与现有进程管理器启动接口如何组合，不能另起一个不登记的正式宿主。
- 平台生成 initialize 和外层 approved；模型只能提供工具参数。批准绑定当前 Agent、本代会话、本次动作和实际命令/目录/权限，变更后不能套用旧批准；重复响应、过期卡片和重启后批准均要拒绝。
- `cleanup_failed` 或进程异常退出后保留写锁、租约和占用账目，直到进程管理器确认整代宿主及后代退出。不能仅凭连接关闭或根进程 exit 释放占用。

**验收：** 假客户端/短命令覆盖正常调用、启动失败、取消、EOF、异常断线、清理失败和重启；实际受管宿主能回收后代，失败时占用不提前释放。先做不涉及模型的端到端路径。

### P0-B：运行时契约、迁移与派发接线

入口：`packages/contracts/src/enums.ts`、`ids.ts`、`entities.ts`、`capabilities.ts`、`driver.ts`；`packages/core/src/handlers/runtime.ts`、`runtime-records.ts`、`host-write.ts`；`packages/server/src/runtimes/registry.ts`、`effects/runtimes.ts`、`app.ts` 和 `db/migrations/`。

- 增加 `kind="builtin"`、内置条目 `rt:builtin`、显示名“轻量助手”、能力与配置。沿用现有 runtimeId/accountId、条目检测及配置快照约定。
- 更新数据库 CHECK、读模型及必要的事件兼容。当前 SQL 迁移最高为 015；合并前重新核对迁移编号，不修改已经发布的旧迁移。需要改变投影时按现有重建方式处理，不直接改真实数据库。
- 注册驱动；专业 Dot 和网页仍走原有派发通道，总 Dot 不直接调用，旧工具集不为此升级。
- 本机首版仅允许 `machineId=null`，服务器项目和服务器电脑任务按 `config_mismatch` 拒绝，不回退本机执行。电脑任务能力在本机验收前保持关闭。

**验收：** 新旧数据库、事件重放、停用与配置变更、旧会话恢复、条目选择、远端误配、主机租约及写锁场景通过；旧运行时行为不退化。

### P0-C：平台内模型会话、恢复、限额与汇报

实现 `AgentDriver`/`AgentSession`，参考 `packages/contracts/src/driver.ts` 和现有 supervisor；模型调用留在平台内，用 pi-agent-core/pi-ai，不依赖 pi-coding-agent。先用假模型与假工具客户端开发。

- 固定工具定义，六个文件/命令工具经私有客户端执行；状态、建议和汇报工具由平台直接实现，真密钥不进入工具宿主。
- 持久化消息、工具结果、用量和必要的会话状态；恢复保留原配置，pending 批准作废，不重放未知结果的写入或命令。空闲 10 分钟关闭工具宿主，消息保留。
- 插话在本轮工具结束后进入模型；停止必须取消模型与活跃工具，并等待进程清理。上下文不做压缩；85% 提醒汇报，用满停止并生成阶段汇报。
- **默认每次派活最多 60 次模型请求、总时长 30 分钟，是两个独立上限，不是每 30 分钟补充 60 次的速率限制。** 条目可调整；超限停止并汇报。费用按 pi-ai 用量记 `measured`，计入现有 Dot 日/月/总上限。
- 复用 `packages/server/src/mcp/report-server.ts` 的提交汇报工具约定，由平台直接实现，不开 HTTP MCP；不增加网页工具、子 Agent、MCP 客户端或 Skill。

**验收：** 假模型走通派发→文件修改→单次批准→命令→汇报；覆盖插话、停止、冷恢复、批准失效、未知结果不重放、请求/时间/上下文/费用上限和准确用量记账。

### P1-D：平台状态、建议卡片与网页

- `opendots_status` 仅返回整理后的版本、自检、运行时检测/装法、当前档位及沙箱状态；不含密钥、令牌、用户消息或其他 Dot 内容。本机装法提示单独维护，只写核对过的命令。
- `opendots_suggest` 复用现有收件箱建议机制，最多 3 条待处理。按钮仅允许重新检测条目、打开设置并预填、打开运行时页；用户点击才动作。密钥、服务器登记、权限和费用上限只给说明。
- 在现有运行时与派活界面展示“轻量助手”，说明适用轻量任务；命令批准卡显示完整命令、目录、档位和实际沙箱状态。没有系统沙箱时明确读写/联网能力，不给“本会话都允许”；完全访问沿用派活批准，不改成逐命令批准。
- 复用现有 HTTP/SSE、卡片过期、前端状态和表单校验；不把内部协议参数放进产品流程。

**验收：** 卡片上限、动作白名单、用户点击、过期/重启状态、设置预填不自动保存、沙箱回退文案和批准范围均有对应后端与网页测试。

### P1-E：正式发布集成

入口：`packages/server/src/runtime/layout.ts`、`scripts/package/build.ts`、`scripts/package/tsdown.config.ts`、`packages/testkit/e2e/package-smoke.ts` 及其子目录。

- 把 builtin-toolhost 纳入正式发布入口、资源定位、完整性检查、source map 扫描和必要的许可清单；使用发布包自带 Node，Windows 配套 odjob。
- 检查 server 打包后的 sandbox 模块引用；不可依赖源码 `.ts` 路径或把 provider SDK、平台凭据代码打进宿主。现有 `packages/builtin-toolhost/dist/` 只是独立构建输出，不代表发布脚本已经集成。

**验收：** 安装包在没有仓库源码与 node_modules 的目录可运行，缺入口时报安装不完整；Linux/Windows 包冒烟、哈希与来源审计通过。

### P1-F：本机验收与收尾

- Linux：实际受管宿主测试四档读写、联网开关、保护目录/秘密/控制 socket、bwrap 可用及不可用路径、取消/超时/异常退出和占用释放。
- Windows：真 PowerShell+odjob，覆盖正常退出、取消、超时、后台与脱离后代、清理失败和批准卡；不能用 Linux 的参数测试替代。macOS 尚未真机验证，同样单列限制。
- 整批集成后跑仓库要求的类型、lint、后端/场景、网页测试与构建；按风险做独立审查，只修有证据的问题。记录真实执行命令、通过/跳过/失败和环境，不把历史结果写成新结果。
- 真实模型验收按规格先取得用户单独授权；目前没有调用模型的授权。验收通过后再默认开放本机电脑任务；服务器能力留到第二步。

**完成标准：** 网页与专业 Dot 均能派发本机 builtin Agent，批准、实际权限、恢复、费用、汇报和退出账目一致，发布包可运行，目标系统验收记录齐全，再评估合并主线。

## 5. 可并行安排

先确定平台客户端接口、批准/代际语义和新增契约。之后可以分三路：受管宿主与沙箱接线、假模型会话与持久化、状态/建议及网页。共享的契约、迁移、`app.ts`、registry 和发布接线由集成者统一修改，避免同时改同一文件。

每路只跑自己的定向测试、类型和 lint；整批集成后跑一次所需完整回归。下一次开工建议先交付 P0-A 的“受管宿主→initialize→read/run→cancel/shutdown→占用确认”链路，再接真实模型循环。

## 6. 已有验证与复现方法

截至代码 `bf00105`：新包 100 项加仓库测试配置守卫 2 项，共 102 项通过。实际过程是先全量 101 项，最后修整清理错误优先级并新增 bwrap 内宿主测试后，受影响 27 项复测全部通过；没有宣称最后一次跑了全量 102 项。类型、lint、构建审计通过，独立审查提出的问题已修复，详见实现记录。

本机 `/usr/bin/bwrap` 在获准的执行环境下通过合成读写、秘密遮盖、PID 命名空间及断网探测，并实际运行独立宿主验证命令。实测组合是工作区可写且关闭网络；其他组合和 Windows/macOS 尚需上节验收。无系统沙箱的文件检查仍是尽力而为，恶意清空环境并快速脱离的后代仍需外层系统容器保证归属。

从当前工作区根目录复现已有检查，每条命令单独运行：

```bash
node node_modules/vitest/vitest.mjs run packages/builtin-toolhost packages/testkit/test/vitest-package-config.test.ts
node node_modules/typescript/bin/tsc --noEmit -p packages/builtin-toolhost
node node_modules/oxlint/bin/oxlint packages/builtin-toolhost
node packages/builtin-toolhost/scripts/build.ts
git diff --check
```

这些命令只针对已有工具基础。默认 Vitest 配置会隔离 HOME；不要改成访问真实主目录。此宿主已有依赖可复用，无需为了文档或复测重新安装；此前 `pnpm exec` 触发过包管理器自动下载，避免无必要的联网安装。需要安装时按当前环境和仓库约定处理。

已知环境差异：外层执行沙箱可能让 Node 子进程管道无输出、回环监听 EPERM；同一最小脚本在获准执行时正常。先区分环境限制与代码失败，必要时申请符合权限规则的测试执行；不要修改产品来掩盖限制。bwrap 测试在不可用时可能跳过，必须查看原因，跳过不能记为实测通过。

## 7. 与本任务独立的主线剩余事项

本次只读核对了主线工作区的未提交交接补记，没有把这些原文档改动复制或提交到本分支：

- M6 的 Windows 真机验收及公开发布前事项仍按 [M6 规格](./m6-spec.md)第 11.5 节和 [公开发布计划](./public-release-plan.md)推进；工具宿主测试不替代它们。
- M7 的代码与后续沙箱修复已在 main；X13/X14 的 `codex sandbox` 层和本机 sshd 测试有历史通过记录，真实模型、app-server 及 Windows/Linux 实机验收尚未收尾。按 [M7 规格](./m7-spec.md)第 17 节和 [实现笔记](./m7-impl-notes.md)继续，包含 X10/凭据位置、X11/延迟、X13/X14 的 app-server 及电脑任务、代理和登录检测等核对项。
- 主线 `docs/handoff.md` 的未提交补记仍写“轻量助手尚未实现”，它描述的是主线当时状态；本分支已完成工具基础。将来合并时要有选择地对齐状态，不能覆盖用户尚未提交的补记，也不能提前标记整个 builtin 已完成。

接手后重新确认所选工作区、主线版本和用户未提交内容；本节是 2026-12-06 的核对记录，不是远端实时状态。
