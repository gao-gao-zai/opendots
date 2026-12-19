# 轻量助手续开发与离线验收

此文记录 2026-12-06 开发阶段的验证。轻量助手后来已集成到 [v0.1.0-rc.1](https://github.com/gao-gao-zai/opendots/releases/tag/v0.1.0-rc.1)，默认停用。电脑任务需单独启用预览并通过沙箱探测，详见[当前说明](../README.zh-CN.md#功能)和[后续集成验证](./integration-20261219.md)。

## 当前实现

依据 [规格](./builtin-agent-spec.md) 和 [决定](./decisions.md) D-356～D-363，已接通受管工具宿主、运行时、平台内模型会话、状态与建议工具、网页和正式发布入口。

| 部分 | 实现 |
| --- | --- |
| 受管宿主 | `server/src/builtin/{client,host-manager,env,sandbox,approvals}.ts`：私有 JSON-RPC、平台进程登记、代际批准、保护目录与凭据拒读、启动探测、取消及整代进程树退出确认。 |
| 运行时 | `rt:builtin`、契约、迁移 016、事件投影、探测与派发；默认停用，模型未配置不能启用；服务器运行按 `config_mismatch` 拒绝。 |
| 会话 | 平台内 pi-agent-core/pi-ai，固定文件/命令工具、直接汇报、流式输出、插话、停止、measured 花费；上下文 85% 提醒、满额收尾。每次派活默认 60 次模型请求、30 分钟，两个独立上限。 |
| 恢复 | 消息与结果持久化，工具执行前先落盘调用记录，未知结果不重放。`builtin-config.json` 保存原模型、密钥引用及限额，恢复不套用修改后的条目；快照缺失/损坏明确失败，不保存明文密钥。 |
| 平台工具 | `opendots_status` 输出白名单自检、运行时/沙箱摘要及仓库已核实的安装提示。`opendots_suggest` 最多三条待处理，仅用户可以处理。 |
| 建议界面 | 动作仅重新检测、打开运行时、打开设置并预填显示名，预填需显式保存。密钥、权限、费用和机器登记仅说明。审批显示实际沙箱状态；无系统沙箱时不给“本会话都允许”。 |
| 正式包 | 六入口中独立包含 `builtin-toolhost.mjs`，接入定位、缺文件检查、哈希、许可及来源审计；宿主只允许 Node 内置依赖，不混入供应商 SDK 和平台凭据模块。 |

空闲关闭复用现有 Agent 调度及 supervisor；清理失败保持写锁、租约与占用到进程树确认退出。电脑任务能力仍关闭，等待目标系统验收；没有启用用户的真实运行时。

本轮独立审查还修复了保护目录冲突时拒读项被删除、轮次记账失败后无法结束、执行前持久化失败仍可能发 RPC、恢复会话套用新配置等问题。新增请求类型影响的前端穷尽分支、排序、数据库 CHECK 顺序和旧迁移/条目列表测试已同步修正。

## 整仓回归收尾（2026-12-06）

所有重测试、类型检查和 lint 均在远端构建机执行，直接调用已安装的 Node CLI，测试主目录保持隔离，**没有调用真实模型**。

本轮按实际失败区分产品问题和测试夹具问题，修复了三处产品逻辑：

| 问题 | 修复与验证 |
| --- | --- |
| Git for Windows 的 worktree 列表使用 `/`，与原生路径比较不一致 | 在 `listWorktrees` 按执行主机的 `pathApi` 规范化路径；新增 Windows 本地与远程 POSIX 主机回归，搬家和合并场景均保留真实 Git 操作。 |
| Windows 无法原子替换只读的泄露文件 | 替换前临时允许目标写入，成功后保留原权限；失败恢复原权限，部分写入或改名失败均清理临时文件。新增 ENOSPC、rename 失败和重试回归。 |
| Windows 搬家时相对目录链接被 junction 转成相对 cwd 的绝对路径 | 相对目标使用目录 symlink，绝对目标仍使用 junction；实际读取、目标路径和搬家校验均验证。 |

测试夹具同步修复：原生路径和换行、平台配置目录、Windows 必要环境和 PATHEXT、实际 app-server 启动参数、迁移 016 列表，以及 Windows 的 `outside_profile` 精确警告确认。POSIX 权限位、FIFO、`/proc`、Unix socket 和真实 Linux 沙箱的断言按实际平台条件执行，通用业务断言保留。

`Scenario` 在 Windows 注入明确的假沙箱运行时，默认拒绝项目检查；只有显式启用 `mockWindowsCommands` 的编排测试才使用无隔离命令替身，重启后保持设置。产品默认运行时仍使用真实实现。这些测试不作为系统沙箱隔离验收。

子进程清理方面，FakeAcp 关闭第二代会话后等待真实退出，保留退出码、会话恢复和无存活进程断言；Scenario 在确认进程退出后异步删除目录并对 Windows 句柄释放做有限重试，最终失败仍抛错；共享根目录的搬家夹具先停止所有服务再删除目录。崩溃清理用例额外断言临时根目录已删除。

| 最终检查 | 结果 | 日志 run-id |
| --- | --- | --- |
| 根配置完整回归：`node node_modules/vitest/vitest.mjs run --maxWorkers=4`（另加 default/JSON 输出） | 652 文件通过、31 文件跳过；6038 项通过、0 失败、351 跳过，退出 0，840.43 秒；未附加排除项 | `bt-20261206-234256-dd0b53` |
| 网页独立配置：`node node_modules/vitest/vitest.mjs run --root packages/web --maxWorkers=2` | 65 文件、850 通过、0 失败、0 跳过，退出 0 | `bt-package-20261206-232057-9debf8` |
| TypeScript：逐包和 `scripts/package` 执行 `node node_modules/typescript/bin/tsc --noEmit -p <目录>` | 11 个包及发布脚本均通过 | `builtin-final-20261206-234203-60cc7b` |
| lint：`node node_modules/oxlint/bin/oxlint packages scripts` | 0 错误、106 警告，退出 0 | 同上 |

最终根回归另加 `--reporter=default --reporter=json --outputFile=release/validation/regression-final.json` 保留可读日志与结构化结果。回传 JSON 的 `success=true`、`numPassedTests=6038`、`numFailedTests=0`、`numPendingTests=351` 与控制台一致。根配置与网页合计 **6888 项通过、0 失败、351 跳过**；跳过项没有计入通过，仍受原有平台或外部工具条件限制。

根配置按仓库原有设置覆盖所有非网页包的 `src`/`test` 和发布脚本；网页按自己的配置单独全量执行。第一次完整复测 `bt-20261206-224317-58a5f2` 为 639 文件通过、12 文件失败、31 文件跳过，6011 项通过、17 项失败、358 项跳过，其中另有一个测试文件初始化失败。修复并定向验证后，第二次完整回归 `bt-20261206-230018-e5cc43` 为 650 文件通过、1 文件失败、31 文件跳过，6034 项通过、1 项失败、351 项跳过；唯一失败发生在场景初始化的 `git add -A`，尚未进入 Agent 逻辑。该文件及故障用例在并发负载下重复运行均通过，不能据此代替最终完整复测。

继续检查发现 Windows 测试清理器保留已退出进程的旧 PID，并可能按裸 PID 杀死后来复用该编号的其他进程。这是可独立确认的夹具缺陷；现有日志不足以证明它就是上述 Git 失败的唯一原因。现已改为进程退出即移除登记、收尾复用生产 Job 与创建时间校验，不再以旧 PID 的存活状态决定终止或等待。新增两项回归用真实无关 Node 进程验证正常退出、崩溃遗留的旧记录都不会误杀它，与原有崩溃清理和归档清理一起共 3 文件、7 项通过（`bt-20261206-231941-43990d`，退出 0）。独立审查未发现阻塞问题。场景建仓失败同时增加 cwd、PID、退出状态和信号诊断，保留原始错误且不自动重试。

第三次完整回归 `bt-20261206-232057-d6a7b6` 为 651 文件通过、1 失败、31 跳过，6036 项通过、1 失败、351 跳过，退出 1。只剩 s15 收尾恢复的一项失败：测试在重启后的工作完成后，仅以 `kill(pid, 0)` 断言旧 PID 必须不存在，未核对创建时间。Windows 复用该 PID 后就会误报。该文件原样定向为 9 项通过、1 项 Linux 专属跳过（`bt-package-20261206-232230-554e8d`）。新增批量 `scenarioProcessesAlive`：Windows 持有进程查询句柄，以 `GetProcessTimes` 精确比较与 odjob 相同的创建时间，再用 `WaitForSingleObject` 确认实际存活，查询失败抛错；Linux 保留 `/proc` 身份检查。s15、崩溃清理、搬家场景迁移后，4 文件、17 项通过、1 项既有 Linux 专属跳过（`bt-package-20261206-233742-ccec42`，退出 0），包括同一真实活 PID 的正确时间为 true、旧时间为 false、终止后为 false 的回归。

同源核对进一步修正 s15 的排队/对账、s09 停止、s11 工具重放和 s30 待发消息场景的受管进程断言：既避免 PID 复用误报，也消除缺少 `/proc` 时直接返回 false 的 Windows 空转断言。Linux 专属完整进程树检查继续保留；未知创建时间的独立假子进程父进程监视用例保持原验证。

补充定向检查：s15 排队/对账为 2 文件、15 项通过、1 项既有 Linux 专属跳过（`bt-20261206-234049-166c77`）；s09/s11/s30 为 3 文件、12 项通过、1 项既有 Linux 专属跳过（`bt-package-20261206-234105-b0909f`），均退出 0。冻结源码后重新执行上表第四次完整回归。

最后一批定向日志：`bt-package-20261206-225636-65d5c5`（s115/s156，4 项）、`bt-package-20261206-225811-cf1614`（s154/全局准备/demo，11 项）、`builtin-final-20261206-225841-f05b66`（FakeAcp/FakeTray/s108/m6-b，9 项）、`bt-20261206-225917-7d9c22`（进程清理/共享目录/安装记录，8 项），均退出 0。

最终完整日志及上述补充定向日志已回传到 `release/validation/20261206-regression/`。最终根回归文件为 `bt-20261206-234256-dd0b53.log` 和 `bt-20261206-234256-dd0b53.json`；远端原始日志统一位于 `<build-root>\logs\<run-id>.log`。修改仍留在当前工作区，未提交、合并、推送或发布。

## 前一轮功能验证（同日 17 时）

所有重测试、类型检查、lint、构建均在 SSH Windows 构建机。槽位为 `<build-root>\{bt,builtin-final,bt-package}\src`，日志目录为 `<build-root>\logs`。测试 HOME 隔离，模型均注入模拟流，**没有调用真实模型**。

| 检查 | 结果 | 日志 run-id |
| --- | --- | --- |
| `vitest run packages/server/src/builtin --maxWorkers=4` | 6 文件，29 通过；含真实受管宿主、模拟模型端到端、审批、恢复、限额及故障回归 | `builtin-final-20261206-172016-bea245` |
| `vitest run packages/core packages/contracts packages/server/src/db --maxWorkers=4` | 109 文件，1542 通过 | `bt-20261206-172220-1045b3` |
| 网页独立配置全量测试 | 65 文件，850 通过 | `bt-20261206-172242-9bd67f` |
| `read-tools`、HTTP runtimes、场景 61/104、测试配置守卫 | 5 文件，29 通过，含旧库升级及旧事件续跑 | `bt-20261206-172312-a85e65` |
| 发布相关与 Layout 定向测试 | 74 通过，1 个 POSIX 专用项跳过 | `bt-package-20261206-171812-f797dd` |
| Windows 真 PowerShell + odjob 进程树 | 5 通过，覆盖输出/退出码、超时、主动取消、正常退出时后台后代清理、关闭时清理；父/脱离后代 PID 均确认不存在 | `bt-package-20261206-172726-bd7506` |
| TypeScript | 11 个 package 及发布脚本检查通过；网页补分支后复测通过 | 网页 `bt-20261206-172252-1424ba`；发布脚本 `builtin-final-20261206-172141-9a9b74`；其余为同日远端逐包执行 |
| 整仓 oxlint | 最终 0 错误、105 警告，退出 0 | `bt-package-20261206-172915-416016`；此前检查为 104 警告 |
| 新 Windows 测试的 TypeScript | 远端 `tsc --noEmit -p packages/builtin-toolhost` 退出 0 | run-id `bt-package-20261206-172841-5dea86`；tsc 无输出，Tee 未生成实际日志文件 |
| Windows zip 和包内宿主冒烟 | 六入口来源审计零发现、83 个 npm 包许可齐全、16 项迁移；包内 Node/宿主/odjob 完成 initialize/write/run/native Node --version/shutdown，PATHEXT 回归通过 | 最终构建 `bt-package-20261206-172953-6d407c`，最终冒烟 `bt-package-20261206-173049-273d46` |

旧广域诊断 `bt-20261206-171327-cb21eb` 曾记录 236 项失败及 7 个未处理错误，它使用较早源码和不同范围，不是当前回归结论。后续逐项排查和完整复测见上节，不将历史数字与新结果相减，也不将跳过记为通过。

远端 pnpm 可执行文件曾无输出挂起，随后直接调用已安装的 Node CLI。过长的远端命令曾失败，已拆分。依赖缓存复用，未在本机回退执行重测试。

新增 Windows 真进程用例首轮因测试夹具遗漏 `PATHEXT` 而无法运行原生命令，补齐后通过。生产环境 `buildBuiltinEnv` 及工具宿主白名单原本已保留它，独立复核确认完整传递；未通过放宽产品权限解决测试失败。

前一轮 Windows 测试包：`release/0.1.0-dirty/OpenDots-0.1.0-dirty-win-x64.zip`，以 dirty 标记构建，未生成 Inno 安装器、未发布。SHA-256：`6d7ba8394da4f203db844df96fd98d06be9fd7e8abc3922ec0e36ef3fef0efa8`。`release/0.1.0-dirty/validation/` 留存包清单、来源审计与许可文件。本机回传包的 SHA-256 与远端一致。该包未包含 22～23 时的回归修复，不能作为最新源码的二进制验收结果。

## 验收边界

1. 用户明确要求暂不调用真实模型，本轮只完成模拟模型验证，供应商实际兼容性待另行授权。
2. 最终代码仍需 Linux bwrap 的各档位/联网组合、取消及占用释放实机验收；旧工具宿主的 Linux 验证记录在 [实现记录](./builtin-agent-implementation.md)，不能替代本轮完整链路验收。
3. macOS 尚未真机验收。Windows 回归中的平台/外部工具条件跳过不代表相应系统已实测；前一轮 Windows zip 不代表本轮源码或 Inno 安装器验收。
4. 验收后再决定开放本机电脑任务、合并及发布；服务器能力保持下一阶段范围。

主线工作区的用户原有文档和 `.build-test.json` 保留原样；没有修改真实数据库、凭据或发布安装包。
