# OpenDots 交接文档

**公开预发布版**　[v0.1.0-rc.1](https://github.com/gao-gao-zai/opendots/releases/tag/v0.1.0-rc.1) 已发布，构建提交为 `3b9187a`。下载和当前验收范围见[中文版 README](../README.zh-CN.md#现状)。本版已核对源码归档和 Windows 便携包静态内容，Linux 包已通过离线冒烟。最终安装程序、升级、登录自启和托盘交互仍待 Windows 实机验收。

内置轻量助手与 Antigravity 已集成，默认停用。轻量助手的电脑任务和 SSH 远程项目仍属预览。App Server 协议基线和电脑任务写入权限分别验证，详见[安装要求](../README.zh-CN.md#平台和安装)。开发检查和 CI 覆盖见[贡献指南](../CONTRIBUTING.md#offline-coverage-and-skips)。

## 历史交接记录

以下各日期的分支、版本号、测试数字和待办反映当时的开发状态。2026-12-19 的[集成验证记录](./integration-20261219.md)使用了预发布前的构建。

**2026-12-05 交接补记（文档核对，未重新跑测试或调用模型）：** M7 的代码和后续沙箱、测试隔离修复已合入 main（本次核对为 `afd8e0378ffd`），X13、X14 的 `codex sandbox` 层已测；真实模型、app-server 及 Windows/Linux 实机验收仍未收尾，详见第 3.11 节。内置“轻量助手”的规格已确认，但只在独立分支，尚未实现，详见第 3.11.1 节。下面的旧日期和测试数字保留为历史记录；该日状态以当时补记为准。

2026-11-22 续接更新。里程碑 6 的代码已完成，目前在 Windows 真机验收阶段。公开前检查的收尾分支已合入 main（`e4f958ce694c`），中英文 README 的安装、安全和验收状态说明已补齐（`e0267e9452f8`）。下一步继续 m6-spec 11.5 的真机验收，再按 D-338、D-339 处理公开前历史与发布。下文各里程碑的旧测试数字保留为当时的记录。

同日实现 [Dot Skills 与模型协作](dot-skills-implementation.md)（D-341）：三种大脑默认简洁，V7 平台 Skill 与完整会话快照，17 张有来源的模型资料，用户专属协作批准卡，以及 Claude 调查设计、Codex 实现/咨询/验收的持久工作流。数据库迁移 014、投影版本 10；旧任务默认保留原策略。首版协作限 ready Git worktree，未知结果不自动重放，美元预算只是 Agent 已报费用软上限。设置变更在新会话采用 Skill；已有 Dot 需主动启用协作策略。本轮仅离线假驱动与回环服务验证，不部署、不改真实模型认证配置。

本轮 Skills/协作验证：全仓类型、lint 与 Web 构建通过；网页 780 项通过；后端全套 5,243 项中 22 项既有跳过，7 个旧夹具更新后的 94 项复验全过，其余 5,188 项首轮通过。新增核心 24 项及假双模型完整协作链通过；不等于真实双模型质量或成本收益验收。详见实现说明末尾的完整记录。

同日按用户要求补查 [模型社区反馈与协作实践](research/model-community-notes-2026-11-22.md)：阅读用户原帖/追评和Aider architect/editor实践，覆盖6.1/6.2、Claude5.5、Gemini4、DeepSeek4.1，分别记录能力体验、协议/服务/缓存问题与反例。Bug跟踪器样本不当社区共识，旧榜单不用于新型号排名；未访问受限的Reddit/HN内容，未调用真实模型或改配置。

同日补齐 [Claude、Gemini、DeepSeek 具体型号研究](research/model-routing-notes-2026-11-22.md)：官方 SDK/变更记录/Notebook 与社区模型目录分级引用，列出具体 ID、输入输出价、缓存/长提示/促销/峰谷条件，并区分选型建议和本地实测。未核实的官方价格页面和 DeepSeek 新型号明确标注，不据此修改模型默认配置，未调用真实模型。

同日按用户需求形成 [Dot Skills、模型选择与设计—实现协作草案](dot-skills-and-model-routing-design.md)：默认简洁回复、平台统一 Skill、带来源的模型资料及用户偏好、Claude 项目调查设计→Codex 实现→按额度咨询。费用申请、阶段和产物需平台持久状态支持；普通 ask_user 不充当审批。仅设计，尚未实现、测试或部署，未调用真实模型。

同日按用户要求整理 [公开仓库与发布计划](public-release-plan.md)：沿用 D-337～D-339，先闭合 Windows 门槛、备份并清理全历史，再从新历史重建，最终新建公开库；推荐同名私有库改名留档并迁移旧下载链接，尚未执行公开或历史改写。[Codex 会话可见性调研](spikes/codex-thread-visibility.md) 记录独立用户目录及实验性持久隐藏分支两条路线，尚未改变用户配置或迁移现有线程。

同日修复对话 Markdown：原逐行解析会拆开空行列表并压平嵌套，改用标准 GFM 解析并生成 React 元素，补齐列表层级、标题、代码块、引用、任务项和表格；保留任务引用与流式输出，原始 HTML 仍是文字。网页 770 项、类型检查与 lint 通过，Chromium 浅色桌面/深色窄屏验证无水平溢出。新增解析依赖的许可证随打包清单收集；`65e7d47fce5e` 完整 Windows 安装程序与增量包已校验，用户电脑增量更新后新前端加载正常，数据库版本仍为 13、备份及完整性校验通过，held 暂存消息保留。

同日按用户确认实现 [无项目 Agent](projectless-agent-design.md)（D-340）：新建 Agent 可选“电脑任务”，不需要项目或 Git；新增“电脑助手”专业 Dot 模板、用户开启的派发范围、第 6 版工具集、持久工作目录及显式清理。主机写入协调覆盖项目/电脑任务与平台业务文件效果，完全访问取得独占后运行；进程树退出未确认时不释放占用。数据库迁移 013、投影版本 9。Linux 与 Windows 的原生 Codex 以合成凭据和本机假模型验证了新建、冷恢复、目录权限及 C 盘查询；未调用真实模型。实际支持范围与原生批准行为变化见设计文档第 9 节。

本轮电脑任务最终回归：后端/场景 568 文件、5,101 项通过，5 文件及 22 项按既有条件跳过；网页 60 文件、760 项通过；全仓类型检查与 lint 通过，保留原有 96 条警告。原生 Codex 验证仅使用临时主目录、合成凭据和本机假模型。安装产物与部署校验记录随私有下载分支保存。

同日补充 Codex 大脑的 Dot 回答流式显示：可见文字增量接入全局 SSE，页面用内存快照显示临时回答；刷新、断线重连取得当前完整快照，正式消息按稳定标识/序号替换临时回答。暂停、进程退出及正常关闭会保存已收到的部分文字并清理预览，模拟崩溃仍不写库。只流式展示回答正文，原有完整消息、用量和工具记录路径保留；未调用真实模型。实现细节及验证见 `m5-impl-notes.md`。

同日修正登录态内置 MCP 隔离：Dot 的线程和专用 app-server 均关闭 Apps 功能，防止 Codex 自动注入 `codex_apps`，其余 MCP 状态自检保留。215 项相关测试通过，并用精确 Codex 0.171.0-alpha.13 在断网合成登录环境验证新建、冷恢复、摘要及本机假模型的 MCP 调用。可复用脚本和范围见 `m5-impl-notes.md`。

同日继续修正 Codex 0.171.0-alpha.13 的 `wake_on_agent_messages` 配置拒绝：Dot 线程强制关闭该原生邮箱唤醒开关，保留未知特性拒绝和实际工具核对；相关 49 项测试通过，真实 Codex 在断网、假模型环境下验证工具集合不变且 MCP 可调用。

同日修正 Windows 的 Codex Dot 工具核对：原先权限配置中的 `/` 被 Windows Codex 拒绝解析，已改为跨平台特殊路径 `:root`，47 项相关测试通过，并以真正的 Codex 在断网环境验证线程配置加载。用户更新安装包后的 Windows 核对与权限行为仍待复验，见 `m5-impl-notes.md`。

本轮云环境检查使用 Node 26.13.1、pnpm 12.21.0、Codex CLI 0.172.0-alpha.2。类型检查、lint 和 Web 构建通过，lint 有 96 条警告。单元套件复验 4,348 项通过、22 项跳过，网页 739 项通过。场景套件第二轮全量 636 项通过、1 项启动竞态失败，修复后对应文件 4 项定向复测通过。测试命令由孤儿进程回收器包裹运行，配置文件哈希前后一致。检查中修正了测试的程序路径、只读目录清理、子进程枚举、关闭管道及启动同步问题。Windows 真机复验继续按第 3.10 节推进，Linux 自启示例也等待真机验证。

交接日期：2026-11-15，2026-11-17 更新（里程碑 2 完成，真实模型验收通过；里程碑 3 完成，2026-11-18 真实模型验收通过；里程碑 4 完成，2026-11-18 合入 main，DeepSeek Harness 真实验收通过），2026-11-20 更新（里程碑 5 完成：代码合入 main；花费、密钥库、搬家真实验收通过，Codex 大脑和 Claude 大脑没有用真模型验收过；同日定下里程碑 6：打包、托盘和自启，还没开始）。接手方可以是新的会话、别的工具，也可以是另一位开发者。按本文从上往下做即可，不需要看之前的聊天记录。

## 1. 各里程碑当时的进度

里程碑 1 的第一版代码已经写完并提交（见 3.5）：契约、决策函数、事件存储和执行器、Codex 适配器、进程管理器、MCP 汇报服务、DotRuntime、工作区和 git、HTTP 层、网页、服务的组装和命令行入口，以及场景测试。

里程碑 2（design.md 第 14 节第 2 步：总 Dot、任务单、Dot 之间的消息、状态板、巡检和停滞检测、内置信息搜集 Agent、你直接新建 Agent）的代码也已写完并提交，2026-11-17 用真实模型验收通过（见 3.6）。

里程碑 3（第 3 步：记忆和压缩）的代码、场景测试和整体审查的修正都已合入 main（`555267a82208`），2026-11-18 用真实模型验收通过（见 3.7）。

设计阶段的决定写进了文档；main 现有决定到 D-355，轻量助手 D-356～D-363 仅在独立设计分支（见 3.11.1）。以下保留旧阶段的编号说明：D-341（里程碑 5 的是 D-279～D-314：D-279～D-309 是写 spec 时定的，D-310～D-313 是"0 核对"之后的修订，D-314 是 A 块收尾时定的，都已确认；D-315 是 2026-11-20 定的里程碑 6，D-316～D-332 是 m6-spec 第 14 节的 17 题（全部按推荐）；D-278 是快捷键可以自定义，里程碑 4 之后加的；里程碑 4 的是 D-256～D-277，D-276、D-277 是实现时定的；D-255 是开发流程，见 5.1；里程碑 3 的是 D-209～D-254，标了"待你确认"的见 3.7）。其中 D-176～D-207 是里程碑 2 的 32 个问题，按推荐记下，修订或补充已有决定的 18 条标了"**待你确认**"；D-208 是第二轮审查时补的（标题和名字只占一行），也待你确认。写代码时对 spec 的补充和细化记在 `docs/m1-impl-notes.md`～`docs/m5-impl-notes.md`。

里程碑 4（第 4 步：接入更多智能体）的代码也已合入 main（`3aff915f0e63`）：通用 ACP、DeepSeek Harness、Claude 独立进程、四档权限、版本检测，网页用第二版界面。DeepSeek Harness 真实验收通过，Claude 还没有用真模型验收过（见 3.8）。

里程碑 5（第 5 步：Dot 跑在 Codex 或 Claude 上，外部程序令牌和 MCP 适配层，花费和预算，定时任务，系统通知，密钥的口令模式，数据目录搬家）已完成，代码合入 main。2026-11-20 的真实验收：花费、密钥库、搬家用真的跑过并通过；Codex 大脑因为开发环境当时的网络访问不了 ChatGPT 没跑，Claude 大脑因为没有 Anthropic 的密钥没跑，网页和本文都写明"没有用真模型验收过"（见 3.9）。

里程碑 7（SSH 服务器上的项目，"断线就停"，D-343～D-355）的代码已写完，三批共 28 块都整合在一起，还没在真服务器上验收（见 3.11）。

**接下来继续 Windows 真机验收**（m6-spec 11.5，见 3.10）。里程碑 5 留下的见 3.9"还没做的"。补 Codex、Claude 的真实模型验收仍需对应的网络、凭据和单次授权。

项目一开始放在原来的 Windows 项目目录里，现在在一台 Linux 机器上开发，下面的路径都相对仓库根目录。现有文件：

| 文件 | 内容 |
| --- | --- |
| `docs/design.md` | 设计文档草案 v0.9，中文，17 节，**这是事实来源** |
| `docs/decisions.md` | 决策记录，D-01 到 D-355，每条注明来由，以及是否已被取代或修订 |
| `docs/m1-spec.md` | 里程碑 1 细化设计 v0.4：内部接口、状态机、命令和事件、SQLite 表结构、API、工程结构、实现顺序、要验证的事 |
| `docs/m1-impl-notes.md` | 里程碑 1 写代码时对 m1-spec 的补充、和 spec 不一致的地方、还留着的问题 |
| `docs/m2-spec.md` | 里程碑 2 细化设计（草案 v0.2）：只写在里程碑 1 之上的增量；第 12 节是 32 个要你拍板的问题 |
| `docs/m2-impl-notes.md` | 里程碑 2 写代码时对 m2-spec 的补充；末尾"还没做的"是已知的遗留问题 |
| `docs/m3-spec.md` | 里程碑 3 细化设计（v0.1）：记忆和压缩；第 13 节是 31 个要你拍板的问题，实现时改了的地方加了注 |
| `docs/m3-impl-notes.md` | 里程碑 3 写代码时对 m3-spec 的补充、整体审查每一条的改法、验收脚本的说明；末尾"还没做完的"是已知的遗留问题 |
| `docs/m4-spec.md` | 里程碑 4 细化设计（v0.2）：接入更多智能体；第 16 节是 19 个要你拍板的问题，实现时改了的地方加了注 |
| `docs/m4-impl-notes.md` | 里程碑 4 写代码时对 m4-spec 的补充、整体审查 7 条的改法、已知缺口；"真实验收"有 dsh 的结果和 acp 验证第 8 节的答案 |
| `docs/m5-spec.md` | 里程碑 5 细化设计（v0.4）：外部大脑的 Dot、令牌和 MCP、花费和预算、定时任务、通知、口令模式、数据目录搬家；第 14 节分块，第 15 节不变量，第 16 节是 25 个要你拍板的问题，第 17 节是要核对的事实 |
| `docs/m5-impl-notes.md` | 里程碑 5 写代码时对 m5-spec 的补充、各块审查和整体审查的改法、迁移 009～012、偏差和已知缺口 |
| `docs/m6-spec.md` | 里程碑 6 细化设计（v1.0）：打包、托盘、登录时自启；第 11.5 节是真机验收，第 14 节是已确认的选择，第 15 节是待验证的事实 |
| `docs/m7-spec.md` | 里程碑 7 细化设计（v0.3）：在 SSH 服务器上做项目，断线就停；第 17 节是验收，第 21 节是分块 |
| `docs/m7-impl-notes.md` | 里程碑 7 各块和规格不一样的地方、整合时的处理、还留着的问题、要在真服务器上验收的项 |
| `docs/handoff.md` | 本文 |
| `docs/research/t3code-notes.md` | T3 Code 源码调研笔记（提交 `f12527e`），m1-spec 引用的源码位置都在这里 |
| `docs/spikes/` | 技术验证结论：`pi-agent-core.md`、`codex-app-server.md`、`windows.md`、`claude-agent-sdk.md`、`acp.md`；里程碑 5 开工前的本机核对是 `m5-checks.md` |
| `spikes/` | 技术验证的一次性代码和原始日志，每个子目录自带 package.json，可按结论文档里的命令复现 |
| `README.md` | README（英文） |
| `README.zh-CN.md` | README 的中文版，和英文版一起改 |
| `LICENSE` | GPL v3 官方全文（项目按 GPL-3.0-or-later 发布，D-103） |
| `.gitignore` | TS（Node）项目版本 |

接手后先通读 `design.md`，遇到"为什么这么定"的疑问时再查 `decisions.md`；要写代码，再读 `m1-spec.md`。已定下的决定不要自行推翻。确实有新理由要改，先和用户确认；改的时候不删原条目，在原条目的"依据"里注明"已被 D-xx 取代"或"已被 D-xx 修订"，再在末尾追加新条目。

## 2. 一分钟了解设计

- **定位：** 本地优先、单用户、GPL-3.0-or-later 开源的多智能体编排平台，借鉴 OpenAI dots，但砍掉了云电脑。**多 Agent 编排是重中之重，其次是 Dot 的记忆。**
- **层级：** 用户 → 总 Dot → 专业 Dot → Agent，固定三层。规则按执行力度分成"平台强制 / 尽力而为 / 只靠提示词"三类，如实标注（D-147）。Agent 可以有外部智能体自带的子 Agent。
- **Dot：**
  - 只负责管理：不改文件，不执行命令，**不读源码**。只读项目结构信息和按章节读文档；需要了解代码时，派 Agent 去读（里程碑 1 用只读的 Codex Agent，里程碑 2 起用内置信息搜集 Agent）。
  - 每个 Dot 只有一个连续的对话，事件驱动：派 Agent 一律"派完就走"，用户随时可以插话。
  - **两次压缩之间上下文只追加、不改写**，以保护前缀缓存；默认用 1 小时的长缓存（D-143）。
- **Agent：**
  - 跑在外部智能体上：Codex（App Server）、Claude Code（自写的 MIT 许可 TS 独立进程，内部引入官方 SDK，以 API 密钥认证为主）、DeepSeek Harness，以及其他 ACP 智能体。
  - 汇报通过 `submit_report` 提交，以"一轮结束"为准处理（D-137）。平台代为提交和合并（D-136），在沙箱里跑项目检查（D-133），并核对改动有没有超出声明的范围。
- **任务单：** 生命周期对齐 A2A 协议，带一份计划。用户直接交代给 Dot 的事，也登记成任务单。
- **记忆：** 分三层，每条记忆一个 Markdown 文件，用 isomorphic-git 做版本管理。Dot 主动写入，压缩前强制存一次，用 FTS5 做关键词检索。
- **可靠性：** 事件溯源（先写进 SQLite 再执行）、去重、重启后对账、看门狗（里程碑 1）、模型巡检和停滞检测（里程碑 2）、cgroup 或 Job 对象管住进程树、单独处理额度受限。
- **安全：** 威胁模型见 design.md 10.4。真正的边界是 Agent 的沙箱：平台不在沙箱外跑 Agent 写的代码；密钥不流到 Agent；外部内容进 Dot 之前用带随机标记的信封分隔，只有用户的消息算指令。
- **技术栈：** TypeScript 核心（Node 24.15+，安装包附带运行时），普通 TS 加 zod，不用 Effect；模型接口和 Agent 循环直接用 pi 官方的 `pi-ai` 和 `pi-agent-core`；HTTP 用 Hono，实时推送用 SSE，有 OpenAPI 描述；React 网页界面；第一版提供 MCP 适配层，第二版再加 A2A。

## 3. 接下来要做的事

### 3.1 删除旧代码（✅ 已完成）

旧项目的残留（`src/`、`test/`、`config/`、`package.json`、旧 `.gitignore`）已经删掉，`.gitignore` 按 TS 项目重写了。

### 3.2 确认 design.md 第 16 节的待定项（✅ 已完成）

全部采纳推荐，记为 D-102 到 D-107。

### 3.3 技术验证（部分完成）

设计里有几条关键假设是从文档和别人的 issue 推出来的，要先用一次性的小程序验证，结论写成 `docs/spikes/*.md`。验证不通过，就回头修改设计。

| 验证项 | 状态 | 结论或要做什么 |
| --- | --- | --- |
| pi-agent-core 当库用 | ✅ Linux，假模型 | 可以用，但要自己写投递逻辑（D-117），中途消息角色和工具集由 OpenDots 控制（D-118）。见 `docs/spikes/pi-agent-core.md` |
| Codex App Server | ✅ Linux，0.169.0，`gpt-6-luna` | 插话会立刻进入上下文、不杀命令（D-120、D-121）；`turn/interrupt` 停不掉命令（D-122）；类型能用；用量判定见 D-123。见 `docs/spikes/codex-app-server.md` |
| Codex 沙箱的几项行为 | ✅ Linux，`codex sandbox -P :workspace`，不调模型 | `.git` 只读，Agent 提交不了（D-136）；沙箱外的文件能读到、`*_API_KEY` 会传进去（D-134）；默认不能联网（D-139）；命令在独立的会话里（D-138） |
| Windows 上的开工前验证 | ✅ Windows 11 26200，Codex 0.169.0，不调模型 | 平台代为提交、`node:sqlite` 通过；进程树能结束，但沙箱外的商店版 PowerShell 会跳出 Job（D-168）；沙箱只能用 mxc 或 elevated（D-164 到 D-167）；`synchronous=FULL`（D-169）。见 `docs/spikes/windows.md` |
| 打包分发 | ⏳ 未做 | 里程碑 1 实现中在 Windows 上做 |
| 前缀缓存命中率 | ⏳ 未做 | 需要一个模型 API 密钥；作为里程碑 1 的验收条件（D-143、D-160） |
| 第二次审查的接口核对 | ✅ Linux，不调模型 | 按线程设置环境变量策略、按线程注入 MCP 都可行；`thread/resume` 不保留配置（D-162）；Codex 的 MCP 工具默认要审批（D-159）；pi 取走插话和写进上下文之间有空档（D-163）。还要用真实模型确认的几项，列在 m1-spec 第 11 节 |

Claude 独立进程和 ACP 相关的验证放到里程碑 4。

### 3.4 写里程碑 1 的细化设计（✅ 已完成）

`docs/m1-spec.md` v0.4。用户先确认了其中 9 个问题（D-124 到 D-132），第一次设计审查修订了 17 处（D-133 到 D-149），第二次设计审查又定了 14 条（D-150 到 D-163），并改正了约 30 处错漏。第 11 节列了里程碑 1 里还要验证的 15 件事，其中 4 件要在开工前、在 Windows 上做。

### 3.5 正式写代码（第一版已完成）

按 m1-spec 第 10 节的顺序做的：Windows 前置验证 → 骨架和契约 → 六块并行（事件存储、Codex 适配器和进程管理器、DotRuntime、工作区和 git、网页、HTTP 层）→ 决策函数 → 集成。决策函数由上下文全新的审查 Agent 做了对抗审查，找到 15 个问题，都已修好，每个都有回归测试（`packages/core/test/regress`）。9.4 的 32 个场景都写成了场景测试（`packages/testkit/test`），真的数据库、执行器、git、进程管理器、MCP 服务和 DotRuntime，只换掉 Codex 和 Dot 的模型；项目检查和初始化在真的 `codex sandbox` 里跑。场景测试又找到 11 个问题，已修好，见 `docs/m1-impl-notes.md` 第 4 节。之后用真的 Codex 跑了一次场景 1 的端到端验收（经用户同意，会调用模型），全部通过，又找到 1 个问题，已修好；还发现沙箱能写整个 `/tmp`，经用户确认按 D-170 改为只读、各用私有临时目录。

2026-11-16 补齐了盘点出的 10 项缺口：Windows 沙箱接线（就绪检查、选择实现、初始化入口）、单实例锁和启动自检、日志文件和崩溃日志、清除泄露时重建 Dot 的内存、平台留下的 `index.lock`、取消任务单时通知 Dot、计划依赖满足提醒、Dot 看到 Codex 的模型列表、主密钥移出数据目录、检查命令的运行时机。之后的对抗审查确认了 21 个问题，都已修好。取舍写进 D-171 到 D-175，实现细节和还留着的问题见 `docs/m1-impl-notes.md` 第 6 节。全量测试 915 条通过（8 条按平台跳过）。

**怎么跑：**

```bash
pnpm install
pnpm build:web
pnpm dev            # 等于 node packages/server/src/main.ts；数据目录 OPENDOTS_DATA_DIR（默认 ~/.opendots），端口 OPENDOTS_PORT（默认 7787）
pnpm test           # 全部测试；项目检查相关的测试要本机装了 codex（只用 codex sandbox，不调模型）
pnpm typecheck
pnpm lint
```

启动后终端里打印一次性的配对链接，用浏览器打开即可。

**代码在哪里：**

| 包 | 内容 |
| --- | --- |
| `packages/contracts` | 实体、命令、事件、动作和结果、Dot 工具参数、HTTP 路由、外部智能体接口（zod） |
| `packages/core` | 纯决策函数 `decide`、每条命令之后的 `schedule`、内存读模型和 `CoreSim` 测试工具 |
| `packages/adapter-codex` | Codex App Server 适配器（JSON-RPC、线程配置、事件翻译、审批、插话）、0.169.0 的生成类型、回放测试 |
| `packages/server` | 数据库和投影、命令总线、执行器、密钥、进程管理器（Linux cgroup/systemd、Windows Job、macOS 进程组）、git 加固和工作区、沙箱里的检查、MCP 汇报服务、DotRuntime（pi-agent-core）、看门狗、HTTP 和 SSE、组装（`app.ts`）、入口（`main.ts`） |
| `packages/web` | 网页（React），四个页面 |
| `packages/testkit` | 假 Codex、假 Dot 模型、手动时钟、场景测试外壳和第 9.4 节的场景测试 |

**还没做的：**

- 打包分发（第 10 节第 4 步）、系统托盘和开机自启，以及 Windows、macOS 上的实机运行：进程管理器的 Windows 部分（odjob）和 macOS 部分、Windows 沙箱的就绪检查和初始化都只在 Linux 上测过。
- 真实模型的验收：场景 1 用真的 Codex 跑过一次，全部通过，还找到并修好一个问题（`docs/m1-impl-notes.md` 第 4 节）。第 11 节里其余要用真实模型确认的几项（app-server 里拒绝读取是否生效、Dot 用真实模型、前缀缓存命中率等）还没做。这些会调用模型，每次都要先征得用户同意；脚本 `packages/testkit/e2e/real-codex-s01.ts` 可以照着扩展。
- `docs/m1-impl-notes.md` 第 5 节列的几件事等用户确认（第 1 条 `/tmp` 已按 D-170 改掉）；D-171 第 2 点、D-174 第 3 点已由用户确认按现在的做法定。
- Codex 回放测试的录制脚本、网页的自动化测试、界面多语言都还没做。

### 3.6 里程碑 2：总 Dot（✅ 已完成，验收已通过）

范围照 design.md 第 14 节第 2 步，细化设计是 `docs/m2-spec.md`（草案 v0.2）：

- 总 Dot：每个用户最多一个，工具集和专业 Dot 不同，由平台强制。
- 总 Dot 下发的任务单：A2A 的完整生命周期（接受、拒绝、要求补充信息、交回结果、取消、引用原单返工）。
- Dot 之间的消息：`dot_send` 发求助和通知，汇报时原样转交 Agent 的报告。
- 状态板：会话开始放完整版。之后唤醒时，状态板有变化，就在这一批末尾追加"状态更新"，没变化不加。不改写前缀。
- 模型巡检、停滞检测和里程碑 1 没做的几条规则检查。
- 内置信息搜集 Agent：联网搜索和抓取（SSRF 防护、代理）、本地只读读取、远程 MCP；结果带来源，花费计入发起它的 Dot。
- 你不经过 Dot 直接新建 Agent，之后交给某个专业 Dot 接管。
- 对应的命令、事件、迁移 003–005、API、网页（新增任务单、层级图、信息搜集页面），场景测试 40–67。

**过程：**

1. m2-spec 第 12 节的 32 个问题，你说"都按现在的定"，按推荐记为 D-176～D-207（decisions.md 第二十四节）。被修订、补充的原条目和 design.md 的相关段落都加了注，标"待你确认"。
2. 照 m2-spec 第 10 节的顺序写：第 0 步（契约、迁移 003、横切的钩子）→ A–H 八块并行（每块一个实现者、一个对抗审查者，各在独立的 git worktree）→ 两轮集成 → 场景 40–66 → 收尾小项 → 三轮整体对抗审查 → 真实模型验收。
3. 三轮整体审查：
   - 第一轮：决策函数（审查者另跑了 300 个随机种子的不变量检查）和 Dot 运行时没找到问题。确认 5 个，都已修好：信息搜集在主线程上对外部内容的计算没有上限（JSON 网页、MCP 结果、MCP 参数 schema）、回复链层数和待处理建议数没进设置、网页列出没存下的网页，等等。
   - 第二轮：确认 6 个，都已修好：
     - 长期运行后，状态板、日花费检查、引用原单、总 Dot 的查询工具都读全部历史，会越来越慢。为此加了迁移 004（给历史查询加列和索引），投影版本升到 3，升级后第一次启动按事件重建读模型。
     - 总 Dot 写的多行任务单标题，能在 `source=user` 的条目里伪造一段"用户的说明"。现在标题不许换行，平台拼的文字一律折成一行。
     - 设置不合法时不说是哪一项。
   - 第三轮：确认 5 个，都已修好：
     - 远程 MCP 的参数 schema 清理时去掉 `$ref`、`format`、`pattern` 之后，`oneOf`、`not`、`if` 这几处反而收紧，原来合法的参数被拒。现在只改受影响的位置，清理只会放宽。
     - 网页正文和 MCP 的结构化结果截断后，末尾可能留下半截密钥，清理认不出来。现在截断处附近那一段不留。
     - 日花费到了上限时，Dot 排着的信息搜集被挡住，但 Dot 没暂停，也不通知你。现在挡住时一并暂停并通知你（场景 67）。
     - 日花费每次都把信息搜集的整行读出来解析。加了迁移 005，花费单放一列、走覆盖索引，投影版本升到 4。
     - 重启摘要里的 Agent 只写了标题，同名的分不清。现在带上编号。
   - 每个修复都配了测试，审查者核对过撤掉修复后测试会失败。
4. 实现细节、和 spec 不一致的地方、自己定的名字，都记在 `docs/m2-impl-notes.md`。m2-spec、m1-spec 里和代码对不上的几处也按代码改了。
5. 真实模型验收（m2-spec 第 10 节第 3 步），你同意后在 2026-11-17 跑了一次，结论：通过。为此加了一种搜索来源 DeepSeek（Search API），和 Brave、Tavily、SearXNG 并列。
   - 用了什么：Dot 和信息搜集用 DeepSeek 的 `deepseek-flash`，搜索用 DeepSeek 的 Search API，Agent 用本机已登录的 Codex。
   - 流程：你给总 Dot 下指令 → 总 Dot 联网查资料（11 秒，带来源网址）→ 给专业 Dot 下单 → 专业 Dot 派 Codex Agent 写文件、交回汇报 → 任务单完成，结果回到总 Dot。之后再用一张让 Agent 跑 6 分半钟的单触发了一次模型巡检。
   - 缓存命中：两个 Dot 除第一次请求外分别是 93.6%、96.5%，带状态更新的批次也命中。
   - 花费：一次巡检约 0.0004 美元，全程合计约 0.016 美元。
   - 密钥没有出现在环境变量、命令行、日志、数据目录和报告里。
   - 详细数字和怎么重跑见 `docs/m2-impl-notes.md`"真实验收"。

**现状：** 2026-11-17 在 main（`bf09b4f2d6b3`，第三轮的两处修复合并之后）上全部检查通过，每项单独跑：

- `pnpm typecheck`：6 个包都通过。
- `pnpm lint`：0 个错误，18 条警告都是原来就有的。
- `pnpm vitest run --exclude 'packages/testkit/**'`：2032 条通过，8 条跳过。
- 网页（`cd packages/web && pnpm vitest run`）：249 条通过；`pnpm build` 成功。
- `pnpm vitest run packages/testkit`：75 个文件、330 条全部通过，含场景 1–67 和验收脚本的干跑。

合计 2611 条通过。机器负载高时（比如同时跑几套测试），个别场景和计时类的测试会超时，单独重跑能过。

**代码在哪里（新增的部分）：**

| 位置 | 内容 |
| --- | --- |
| `packages/core/src/handlers/workorder*.ts`、`dotmail.ts`、`info.ts` | 任务单、Dot 之间的消息、信息搜集的决策函数 |
| `packages/core/src/board.ts`、`patrol.ts`、`signature.ts`、`envelope.ts`、`cost.ts` | 状态板、巡检和停滞检测、错误签名、信封、日花费 |
| `packages/server/src/info/` | 信息搜集运行器：搜索来源、抓取（`net/` 自己写的 HTTP 客户端，钉 IP、走代理）、网页转 Markdown（worker）、本地读取（`local/`）、远程 MCP（`mcp/`）、任务文件 |
| `packages/server/src/dot/` | 按身份分发的工具集和系统提示词、总 Dot 的查询工具（`read-tools.ts`）、状态板的投递 |
| `packages/web/src/pages/` | 新增任务单、层级图、信息搜集页面，Dot、Agent、收件箱、设置页面的增量 |
| `packages/testkit/src/` | `FauxInfoModel`、`FakeSearchSource`、`FakeWebServer`、`FakeMcpServer`、`sc.info`；场景 40–67 在 `test/s40-*.test.ts`～`s67-*.test.ts` |
| `packages/testkit/e2e/real-m2-acceptance.ts`、`e2e/m2-acceptance/` | 真实模型验收脚本（会花钱，只手动跑，不在 `pnpm test` 里）。干跑：`OPENDOTS_E2E_DRY=1` |

**还没做的：**

- **验收没覆盖到的**（m2-spec 第 11 节）：
  - 第 5、6 项（缓存命中率、巡检的花费）只用 DeepSeek 测了。Anthropic 1 小时缓存下巡检的花费、OpenAI 默认缓存是不是 30 分钟，都没测。
  - 第 7 项（停滞会不会误报）要连续 3 次巡检没有进展，验收只巡检了 1 次。
  - 第 1 项（模型自带的搜索）只读了 pi-ai 的源码，没有真的调模型。
  - 第 13 项（在 Windows 上实跑本地读取）没做。
  - 远程 MCP 没有接真实的 MCP 服务跑过；本地读取（mode=local）没有用真实模型跑过，场景 54 用的是假模型。
- **密钥：** 验收用的 DeepSeek 密钥放在用 `OPENDOTS_E2E_DEEPSEEK_KEY_FILE` 指定的密钥文件里（权限 600，不在仓库里）。
- **decisions.md 里标了"待你确认"的 D-176～D-208 等你确认。** 你改了哪一题，就按 decisions.md 的规矩再记一条，再改代码。
- **已知的遗留问题**：`docs/m2-impl-notes.md` 末尾"还没做的"，都不影响主流程。例如：
  - 远程 MCP 的参数 schema 遇到很宽的 anyOf 时，参数校验在主线程上偏慢；
  - 专业 Dot 读别人的单时，`isCitedOrigin` 仍读它自己全部的任务单。
- **里程碑 1 留下的照旧**：打包分发、Windows 和 macOS 上的实机运行等（见 3.5 末尾）。

### 3.7 里程碑 3：记忆和压缩（已完成，真实模型验收通过）

范围照 design.md 第 14 节第 3 步，细化设计是 `docs/m3-spec.md`（v0.1）：

- 每个 Dot 的私有记忆：五个记忆工具，存成 git 仓库里的文件（isomorphic-git），FTS5 trigram 全文检索，使用次数；你在网页上能改、能撤销。
- 用户档案；总 Dot 的 `dot_memory_index`、`user_profile_update`（从第 2 步推迟过来，D-184）。
- 系统提示词里放档案和记忆索引。
- 直接调 API 的 Dot 的压缩：先存记忆，再生成摘要（默认沿用前缀，不行时照 pi 把对话序列化），最后换一个新会话。还有紧急压缩、"现在压缩"按钮，取消 D-127 的临时办法。
- 迁移 006、读模型重建、清除泄露管到记忆、网页的记忆页和压缩记录，场景测试 68–89。

**过程：**

1. m3-spec 第 13 节的 31 个问题按推荐记为 D-209～D-239（decisions.md 第二十六节）。
2. 照 m3-spec 第 11 节的顺序写：第 0 步（契约、迁移 006）→ A–E 各块（记忆的决策、记忆仓库和搜索、压缩引擎、工具和系统提示词、压缩运行时、HTTP 和网页）→ F（测试外壳和场景 68–89）→ I（几块之间对不上的地方）→ 真实模型验收脚本和它的干跑。每块都有审查和审查修复。
3. 整体对抗审查：A 组确认 7 条（被打断的输入、失败后接着做、日花费补查、重启后丢的状态、每批计数、静默超长），B 组确认 6 条（序列化摘要的冒充、清除的报错、种子截出半截密钥、设置范围），B 组的修正复审又确认 6 条，都已修好、配了测试。之后又修了 4 处（早先失败的存记忆那一轮、只有种子的新会话收到投递、重建时不对存记忆的通知多发请求、读模型版本升到 6），已提交（`555267a82208`）。
4. 实现中改变了行为的选择记为 D-240～D-254（decisions.md 第二十七节）；实现细节、和 spec 不一致的地方、整体审查每一条的改法，记在 `docs/m3-impl-notes.md`；m3-spec 里对应的地方加了"实现时改为"或"实现注"，原文没删。

**现状：** 2026-11-17 在 main（`555267a82208`，整体审查和之后的修正都已合入）上全部检查通过，每项单独跑：

- `pnpm typecheck`：6 个包都通过。
- `pnpm lint`：0 个错误，18 条警告。
- `pnpm vitest run --exclude 'packages/testkit/**'`：2437 条通过。
- 网页 `pnpm --filter @opendots/web test`：296 条通过；`pnpm build:web` 成功。
- `pnpm vitest run packages/testkit`：100 个文件、416 条全部通过，含场景 1–89 和两份验收脚本的干跑。

审查之后的修正（`555267a82208`）加了 5 个运行时单测（`runtime-compaction.test.ts`），已算在上面的数里；读模型版本升到 6 后场景 87 改为对照 `PROJECTION_SCHEMA_VERSION`。

**怎么验证：** 上面五条命令。验收脚本的干跑不花钱、不联网、不读真的密钥：`OPENDOTS_E2E_DRY=1 node packages/testkit/e2e/real-m3-acceptance.ts`。

**代码在哪里（新增的部分）：**

| 位置 | 内容 |
| --- | --- |
| `packages/core/src/handlers/memory.ts`、`compaction.ts`，`core/src/agent-memory/`、`core/src/memory.ts` | 记忆、档案、压缩的决策函数；索引和档案的文字；旧事件补新字段（`M3_FIELDS`） |
| `packages/server/src/memory/` | 记忆仓库（git）、搜索、清除时重建仓库 |
| `packages/server/src/dot/compaction/` | 切点、新会话的内容、序列化、两种摘要、从 pi 复制的提示词 |
| `packages/server/src/dot/runtime.ts` | 压缩的运行时：触发、存记忆那一轮、摘要、换会话、紧急压缩、重启接着做、失败后接着做 |
| `packages/server/src/http/memory-reads.ts` | 记忆和压缩的读接口、触发点和窗口的算法（`windowOfModel`） |
| `packages/server/src/db/migrations/006_memory_compaction.sql` | 迁移 006 |
| `packages/web/src/pages/memory/`、`pages/dots/compaction.ts`、`pages/settings/MemorySettings.tsx` | 记忆页、压缩记录和横幅、"记忆和压缩"设置 |
| `packages/testkit/src/faux-dot.ts`、`scenario-memory.ts`、`scenario-compaction-f2a.ts`、`compaction-f2b.ts` | 假模型认存记忆那一轮和摘要请求；场景 68–89 在 `test/s68-*.test.ts`～`s89-*.test.ts` |
| `packages/testkit/e2e/real-m3-acceptance.ts`、`e2e/m3-acceptance/` | 真实模型验收脚本（会花钱，只手动跑，不在 `pnpm test` 里） |

**等你决定的：**

- **真实模型验收（m3-spec 12.1）：2026-11-18 你同意后跑过，通过。** DeepSeek，27 次请求、$0.1363、101 秒；四次压缩（两次自动 in_prefix、两次紧急 serialized）都完成，硬检查全过，3 项软检查没达到。每一步的花费、命中率、摘要原文和两件等你定的事（中文 token 估算偏多 30%～50% 要不要调；触发紧急压缩的输入本身放不下时要不要直接进 `context_full`）见 `docs/m3-impl-notes.md` 的"真实验收"。临时目录已删。
- **decisions.md 里标了"待你确认"的条目。** 第二十六节 D-209～D-239 里标了的，加上第二十七节的 D-240（被打断的输入照样回答）、D-241（紧急压缩没有可摘要的内容直接进 `context_full`）、D-248（序列化摘要的来源说明和转义）、D-251（设置的取值范围）、D-252（验收触发点约 21000）、D-253（验收换 v4-pro、开思考）。你改了哪一条，就按 decisions.md 的规矩再记一条，再改代码。
- **网页风格。** 设计样稿（未公开）有三个方向的静态样稿：A 进程单调度台、B 主线与支线、C 页边笔录。评审推荐 B，分两步落地。网页代码没改，等你选。
- **Windows 实机。** 里程碑 2 留下的第 11 节第 13 项（Windows 上实跑本地读取）没做；m3-spec 第 12 节第 1、2 项在 Windows 上的部分（一次 git 提交多久、Node 自带的 SQLite 有没有 trigram）也没测。里程碑 1 留下的打包分发、Windows 和 macOS 上的实机运行照旧。

**还没做的：** `docs/m3-impl-notes.md` 末尾"还没做的"，都不影响主流程。例如：

- 被打断的输入还有两种没管：并进种子的输入、`resume=true` 的到触发点压缩。
- 序列化摘要的来源说明没用真实模型验证。
- 总 Dot 面板每个专业 Dot 查一次记忆列表，没有汇总接口。
- `Dot.usageWarned` 字段还在，`faux-dot.ts` 里 `requestKind` 的注释过时了。

**下一个里程碑：** design.md 第 14 节第 4 步"接入更多智能体"（通用 ACP 接入、Claude 独立进程、统一权限映射、版本检测），按 5.1 的开发流程做。

### 3.8 里程碑 4：接入更多智能体（已完成）

范围照 design.md 第 14 节第 4 步，细化设计是 `docs/m4-spec.md`（v0.2）：外部智能体条目（内置 Codex、Claude、DeepSeek Harness，可从 ACP 注册表添加或填本地命令）、通用 ACP 适配器、Claude 独立进程、统一四档权限、版本检测、`agent_spawn` 选条目（工具集第 4 版）、模型接口代理。

**过程和结果：** A–D 四块各 1 个对抗审查，F 块场景 90–107，E 网页（设置页和派 Agent 表单等）经独立的界面检查并改完，整体审查 2 个审查员共 7 条，都修了、每条有测试。细节见 `docs/m4-impl-notes.md`。决定是 D-256～D-277，标了"待你确认"的以 decisions.md 为准。

**现状**（main，2026-11-18）：

- testkit：125 个文件，453 条通过。
- 其他包：2888 条通过，23 条跳过。
- 网页：398 条通过。
- `pnpm lint`：0 个错误。

**代码在哪里：** `packages/adapter-acp`、`adapter-claude`、`claude-runner` 是新包；`server/src/runtimes/`（检测、安装、注册表、模型接口代理）、`server/src/agents/supervisor.ts`；核心在 `core/src/handlers/runtime.ts` 等；迁移 007、008。完整对照表见 m4-impl-notes。

**真实验收：**

- **真实模型验收（m4-spec 12.6）：2026-11-18 你同意后跑过，DeepSeek Harness 通过。**
  - 85 项检查全过：11 次请求，$0.0040，73 秒。
  - 验了汇报、两个权限请求（一个批准、一个拒绝）、开发者指令、中断、重启后恢复、无效密钥的错误文本、代理用量。
  - 平台的 npm 安装这次在这台机器上超时，用的是已经装好的同一版本。
  - 细节和 acp 验证第 8 节的答案见 m4-impl-notes 的"真实验收"。临时目录已删。
- **Claude 没有用真模型验收过：** 没有 Anthropic API 密钥。有了以后照 m4-spec 12.6 补验（`real-m4-acceptance.ts` 现在只验 dsh）。

**等你决定的：**

- **D-276（Enter 发送、Shift+Enter 换行）**待你确认。现在快捷键可以自定义了（D-278，2026-11-19）：Enter 发送只是默认值，不要的话在设置 → 快捷键里把"发送消息"的 Enter 去掉，`ENTER_SENDS` 已经没有了。
- **D-278（快捷键可以自定义）**：新加的动作（聚焦输入框、收起/展开侧栏、跳到各页面）和它们默认不设键，待你确认。
- 其余标了"待你确认"的 D-256～D-277。

**还没做的 / 待清理：**

- 旧样式和重复面板都清完了：`legacy.css` 已删（还在用的两条间距规则搬进 conversation.css、agents-workorders.css，截图前后一致）；抽屉里重复的面板早先已合成一个 `AgentPanel`、一个 `WorkOrderPanel`（`ba46eda27bb2`）。
- 已知缺口（没有列密钥名的接口、服务端没有 Claude 订阅的默认 configDir、安装结果只在内存、没有"检测中"状态、代理直连不看 `HTTPS_PROXY`、`FakeClaudeRunner` 没有打断通知）见 m4-impl-notes"偏差和已知缺口"。

**下一个里程碑：** 见 3.9。

### 3.9 里程碑 5（已完成，Codex、Claude 大脑没有用真模型验收过）

范围照 design.md 第 14 节第 5 步，细化设计是 `docs/m5-spec.md`（v0.4）：

- **外部大脑的 Dot：** Dot 加"大脑"字段，可以直接调模型 API，也可以跑在 Codex（App Server）或 Claude（claude-runner）上。两种外部大脑共用一层运行时：批和插话、对话记录、用量、主动压缩和两层兜底、重启、额度、失控保护。Dot 的工具经本地 MCP 服务发。
- **外部程序令牌和 MCP 适配层：** 网页上建令牌，用配对码领取，三档权限；主端口的 `/mcp`，加小程序 `opendots-mcp`，让你终端里的 Claude Code、Codex 能查看和操作 OpenDots。
- **花费和预算：** 每一笔花费标来源；每个 Dot 的日、月上限，平台总上限；任务单预算。都可以不配。
- **定时任务：** Dot 申请、你批准，你也能直接建；到点给 Dot 投一条消息。
- **系统通知：** 浏览器通知、标签页标题计数、角标。
- **密钥的口令模式：** 网页上切换；口令模式下每次启动先锁定，在网页上解锁。
- **数据目录搬家：** 在网页上把数据目录搬到本机另一个位置。

**过程：**

1. **0 核对：** 开工前在本机断网核对 spec 第 17.1 节的行为，不调模型，结论在 `docs/spikes/m5-checks.md`。改了设计的四处记成 D-310～D-313，你确认后 spec 升到 v0.4。
2. **S 骨架：** 一个 agent 搭好契约、迁移 009～012、投影版本 8、各块的占位。
3. **并行实现：** A（公共层和 Codex）、B（Claude）、C（花费、预算、定时）、D（令牌和 MCP）四块并行，E（密钥库、数据目录）、F（网页）第二波。每块配 1 个对抗审查，修复交回原实现者。
4. **分段：** B 分两段，第二段等 A 合并后接进 app。A 合并后又做了收尾，期间定了 D-314：你在 `CODEX_HOME` 里的用户级 `AGENTS.md`，提醒你、让 Dot 别照着做。
5. **G 跨块场景：** 分两部分。顺带修了 testkit 留下孤儿进程的问题。
6. **整体审查：** 3 个审查者，各配一个核对人，对照 spec 第 15 节的不变量。报了 7 条，去重后 5 条属实（高 1、中 2、低 2），都修了。
7. **网页：** 另外对照 design 和你的原话检查，45 条属实，修复还在做（分支 `m5-f3`）。

实现者常因为用量政策的拒绝中途停下。办法是：
- 留下中间提交，换新的 agent 接着做；
- 后来把活切小，做完一段就提交。

每块审查的条数、高严重度的改法、偏差和已知缺口，见 `docs/m5-impl-notes.md`。

**现状：** 代码全部合入 main（`30752f5a2aa7`，含真实验收后的修复，以及测试和真主目录隔开），2026-11-20 全量：
- 场景：192 个文件，600 条全过，没有 `test.fails`。
- 单测：3702 条通过，23 条跳过。
- 网页：703 条。
- `pnpm typecheck`、`pnpm lint`：0 个错误。

**真实验收（m5-spec 12.5，2026-11-20 你同意后跑的）：**
- **花费、密钥库、搬家：通过。** `real-m5-spend.ts`，$0.0032、8 分钟。dsh 经代理，`message.model` 对上了目录（V46）；Argon2 默认参数下解锁约 0.5 秒；真的 git 搬家 1.1 秒，dsh 在新目录接着做完；`claude` 经小程序连上了 OpenDots（没调模型）。
- **Codex 大脑：没有用真模型验收过**（连不上 ChatGPT），`codex exec` 经小程序调工具那一项也没验证到。脚本 `real-m5-codex-dot.ts` 只干跑过。
- **Claude 大脑：没有用真模型验收过**（没有 Anthropic 的密钥）。
- 验收和干跑中发现、已修的问题（都有测试），细节和没修的缺口见 m5-impl-notes 的"真实验收"：
  - 全新数据目录缺 `tmp`，建不了 Codex Dot；
  - 修了它以后，场景测试在后台跑了真的 `codex`（读你的 `config.toml`，没登录、没调模型，文件没被改），改成默认不起；顺带修了核对 Codex 自带工具时的两个进程泄漏；
  - 窗口覆盖不生效（修完又审查了一次，4 条一起修了）；
  - 同一轮里压缩后反复补发，直到失控暂停；新开一轮的轮次号多算一轮；
  - Codex 的 `web_search_request` 已废弃，改用 `web_search = "disabled"`；
  - 网页没写"没有用真模型验收过"。
- 你的 `~/.codex/config.toml` 没被改；`sessions/` 下多了一个对话记录。
- 之后把测试和真的主目录隔开了（`307443d8d28d`，m5-impl-notes 有细节）：测试进程的 HOME、TMPDIR 是临时目录，场景的平台环境用 `<临时根目录>/home`，git 不读真的全局、系统配置，`Scenario.create` 遇到指到真主目录的 HOME、CODEX_HOME、git 配置直接报错（守卫 `harness-home-isolation.test.ts`）。检查用的 `codex sandbox` 照旧是真的（不调模型），只是主目录换成了临时的。

**代码在哪里：**

| 位置 | 内容 |
| --- | --- |
| `packages/server/src/dot/external/`、`server/src/dot/{external,codex-brain,tool-dispatch,prompt}.ts`、`server/src/mcp/dot-server.ts` | 外部大脑的 Dot 运行时、Codex 大脑的接线、共用的工具执行、Dot 的本地 MCP 服务 |
| `packages/adapter-codex/src/dot-*.ts`、`user-instructions.ts`；`server/src/runtimes/codex-dot-check.ts` | Codex 的 Dot 驱动、线程参数、模型目录、自带工具核对（`dotToolCheck`）、用户级 `AGENTS.md` |
| `packages/claude-runner/src/`（`dot-session.ts`、`oneshot.ts` 等）、`packages/adapter-claude/src/dot.ts`、`server/src/runtimes/claude-dot.ts` | Claude：runner 协议第 2 版、Dot 驱动、起 runner |
| `core/src/{cost,schedule-time,schedule}.ts`、`core/src/handlers/{spend,budget,scheduled-task}.ts`、`server/src/proxy/` | 花费、上限和预算、定时任务、代理记账 |
| `core/src/decide.ts`、`core/src/handlers/api-token.ts`、`server/src/http/{auth,api-tokens,mcp-endpoint}.ts`、`server/src/cli/mcp-shim.ts` | 令牌、权限档位、`/mcp`、小程序 |
| `server/src/secrets/`、`server/src/runtime/{gate,service-loop,master-key}.ts`、`server/src/main.ts` | 密钥库、锁定和解锁、关口、启动循环 |
| `server/src/runtime/data-dir/`、`server/src/store/path-rewrite.ts` | 数据目录搬家、路径改写 |
| `server/src/db/migrations/009`～`012` | 迁移 009～012 |
| `packages/web/src/`（`lib/notifier.ts`、`pages/gate/`、`pages/schedules/`、`pages/settings/`、`pages/dots/`） | 网页：通知、关口页、定时任务、令牌、预算、密钥库、数据目录、大脑设置 |
| `packages/testkit/test/s108-*.test.ts`～`s159-*.test.ts`；`testkit/src/fake-codex.ts`、`fake-claude-runner.ts` | 场景 108～159（另有 114d）；假 Codex、假 runner |

完整的分块对照表见 m5-impl-notes。

**怎么跑测试：** 照 5.1 的命令，每项单独跑。机器负载高时，把 `--maxWorkers` 降到 3：
- `pnpm typecheck`
- `pnpm lint`
- `pnpm vitest run --exclude 'packages/testkit/**' --maxWorkers=3`
- 网页：`pnpm --filter @opendots/web test` 和 `pnpm build:web`
- 场景：`pnpm vitest run packages/testkit --maxWorkers=3`

0 核对的脚本在 `packages/testkit/e2e/m5-checks/`：用真的 Codex、Claude CLI 对着假接口跑，不调模型，要断网环境。

真实验收的脚本是 `packages/testkit/e2e/real-m5-spend.ts`（花费、密钥库、搬家、外部程序令牌）和 `real-m5-codex-dot.ts`（Codex 大脑），流程和检查在 `e2e/m5-acceptance/`。都要设环境变量才会跑真的；`OPENDOTS_E2E_DRY=1` 是干跑：自己进 `unshare -rn` 断网的命名空间，用真的 codex 对着假接口，不调模型，不碰你的 `~/.codex`。

**还没做的：**

- **Codex 大脑没有用真模型验收过：** 2026-11-20 你同意了，但开发环境当时的网络访问不了 ChatGPT 和 OpenAI（直连和经本机代理都超时），你选了标注未验收。网络好了以后先问你，再跑：`OPENDOTS_E2E_REAL_M5_CODEX=1 node packages/testkit/e2e/real-m5-codex-dot.ts`。预计 30～50 分钟、60～100 次请求，走 ChatGPT 订阅额度。外部程序令牌里 `codex exec` 经小程序调工具那一项，也因为同样的原因没验证到，在 `real-m5-spend.ts` 里一起补。
- **Claude：** 还缺 Anthropic 的 API 密钥，Claude 大脑和 Claude Agent 都没有用真模型验收过。有了密钥，照 m5-spec 12.5、m4-spec 12.6 补验。
- **系统通知没在浏览器里实测：** 这台机器只有 Chrome，没有 Firefox，也没装 Playwright。你方便时在自己的浏览器里看一下通知弹不弹。
- **Windows 上的核对（m5-spec 17.3）：** 要你提供机器或同意用虚拟机，不调模型。
  - V42：`crypto.argon2` 默认参数在 Windows 上的耗时和内存。
  - V43：Windows 上的文件和目录操作，包括：改名替换被占用的文件；目录联接的复制；超过 260 个字符的路径；Dot 线程整个拒绝读取根目录的写法等。
- **已知缺口：** 见 m5-impl-notes 的"偏差和已知缺口"。例如：
  - 一次性摘要只在经代理时记花费；
  - 没有删除 Dot 的命令；
  - 任务单的期限在网页上设不了；
  - OpenAPI 没有令牌的认证方案。

**之后：** design.md 第 14 节原定的五步到这里都做完了。下一步是里程碑 6：打包、托盘和自启（见 3.10）。

### 3.10 里程碑 6：打包、托盘和自启（代码完成，真机验收中）

**为什么做：** 五步做完后，第一版还差这几项，才能在 Windows 上装上就用（design.md 第 12 节）。你 2026-11-20 定的（D-315）。

**范围（都是已经定下的）：**
- **分发（D-115）：**
  - Windows 上的安装程序和压缩包，附带官方 Node 运行时、打包好的后台服务和网页静态文件，你不用自己装 Node。
  - 后台服务用 tsdown 打成一个 JS 文件（m1-spec 第 9 节）。
  - 进程管理器在 Windows 上用的 C# 小程序（odjob）打包时预编译（D-168 第 1 点）。
  - Claude Agent SDK 照旧不随包分发：第一次启用 Claude 时，用附带的 npm 装到数据目录里（D-39、D-83）。
  - 打包成单个可执行文件（Node 的 SEA）只做技术验证。
- **托盘（D-84）：** 显示运行状态；能打开网页、暂停、退出；能显示一次性的配对链接（m1-spec 7.4）。
- **登录时自动启动（D-84）：** 作为当前用户的普通进程运行，不做成系统服务。

**细化设计阶段讨论过的问题**，选择已记在 m6-spec 第 14 节和 D-316～D-332。
- Linux 和 macOS 做到哪一步（设计里只写了 Windows 上的安装程序和压缩包）。
- 托盘用什么做（Node 没有托盘接口，要另写一个小程序）。
- 安装程序用什么工具做，要不要代码签名。
- 托盘程序要不要顺带做不开网页也能收到的系统通知（D-301 说等托盘程序）。
- 升级怎么装：覆盖安装时数据目录不动。

**验收：**
- 在 Windows 上实际装一遍：登录后自动起来，托盘能用，再跑通场景 1（m1-spec 第 10 节第 4 步）。
- 要用你的 Windows 机器。往系统里装程序、写自启项之前，先问你。
- 跑场景 1 会调模型，照例先问你。

**当前进度**已到 m6-spec v1.0 第 11.5 节的 Windows 真机验收。找到的问题已经修好，修复后等待真机复验。升级、卸载、登录时自启和 Windows 上的 Agent 流程仍待验证，按验收结果继续修复并更新两份 README。公开前按 D-338、D-339 改写历史、更新提交号、重新打包并做包冒烟。

**待办：** Windows 验收（m6-spec 11.5）做完以后、推送到 GitHub 之前（D-337、D-338），按验收结果更新 `README.md` 和 `README.zh-CN.md` 的"现状"表和"已知的缺口"里 Windows 那一条（现在写的是"找到的问题已经改好，改过以后还没在真机上重新验过"），两份一起改。

### 3.11 里程碑 7：SSH 服务器上的项目（代码完成，等真实使用验收）

OpenDots 照旧装在本机，经 ssh 操作 Linux 服务器上的项目。每台机器一条连接，连上时传一个临时助手，随连接退出；断线时服务器上的进程全停，写锁等重连确认后再放。规格 [m7-spec.md](m7-spec.md) v0.3，决定 D-343～D-355（decisions.md 第三十九节），实测 [spikes/m7-remote.md](spikes/m7-remote.md)，实现补充与待验项见 [m7-impl-notes.md](m7-impl-notes.md)。

**2026-12-05 核对的最后交付状态：**

- 三批代码及整体审查修复已合入 main。后续沙箱修复提交 `5b3f2c7a87c6`、包目录测试隔离修复提交 `afd8e0378ffd` 也已合入；不再是“第三批待合并”。
- X13、X14 的 `codex sandbox` 层于 2026-12-02 测过，包括拒绝读取与可写目录重叠、控制套接字、符号链接和电脑任务目录/断网行为。发现的问题已修复，剩余风险见实测文档；不能据此宣称 app-server、真实模型或 Windows 实机验收已通过。
- 2026-12-02 的会话交付记录报告：单元 5477、网页 847、testkit 754 项通过，本机 sshd 端到端 3 项通过；重新打包、zip 严格检查、Wine 安装冒烟及 Linux 包冒烟通过。Linux 合并运行里的 IPv6 路由检查在隔离网络命名空间复测通过。这些是当时记录，本次只补文档，没有重跑。
- 对应 Windows 安装包当时已复制到 `%USERPROFILE%\Downloads\OpenDots-M7-f2bae9a\OpenDots-0.1.0-setup-win-x64.exe`。旧的 `OpenDots-M7-ac112e7` 包不再作为本轮验收基线；装包成功和真机验收尚未确认。

**接下来要补齐：**

- 安装新 Windows 包；在 dev-host 安装 Claude；给 Linux 开发机配置经 `127.0.0.1` 连接自己的 SSH 密钥。开发机和测试服务器是同一台 dev-host。
- X7：真实 Codex/Claude 经转发连接汇报 `/mcp`，核对 Host 头和 `NO_PROXY`。
- X10：服务器安装 SDK、发现 Claude、用户设置与权限覆盖、认证来源和 CC Switch 实际目录；核实后补拒绝读取清单并复测。
- X12：提供一个可 clone 的仓库地址，验证服务器上的 git 凭据。
- X13、X14：在 app-server 真派活时核对 `thread/start` 返回的沙箱和恢复行为。电脑任务“工作区可写”档需用已核对过的 Codex 版本（0.171.0-alpha.13 或 0.172.0-alpha.2）；当时的 0.169.0 不支持这条路径。
- 按 m7-spec 第 17 节完成 Linux 本机、Windows 本机的真实使用验收，写入 `release/验收记录-m7.md`。涉及真实模型的调用仍按原约定逐次取得授权；本次补文档不代表授权执行。

### 3.11.1 本机轻量助手与 Antigravity

内置运行时已支持本机项目、逐项审批、独立工具宿主、受控写回、批量编辑、差异预览、补丁和隔离搜索。Linux 使用 bubblewrap，Windows 使用 MXC。电脑任务预览需显式启用，实际范围取决于平台探测。详见[规格](./builtin-agent-spec.md)、[工具升级](./builtin-tools-upgrade.md)和[Windows 隔离](./windows-builtin-sandbox.md)。

Antigravity 限本机 Agent，默认停用。OAuth 使用原生登录，API 密钥模式要求 OpenDots 代理。离线验收覆盖派发、审批、汇报、用量及恢复。迁移 018 保留轻量助手配置，旧实验分支数据库需单独核对版本。不要把本机 Agent 的结果外推到 Dot 或远程服务器。

**已确认范围：** 新增 `builtin` 运行时及“轻量助手”条目，不替代只读信息搜集；模型循环留在平台进程，文件与命令工具在受管工具宿主进程；Linux 用 bwrap，缺沙箱时按决定逐条审批；保护 OpenDots 自身目录，配置操作经状态查询和建议卡片；首版只做本机，远程放第二步；默认每次派活最多 60 次模型请求、30 分钟，不做上下文压缩。完整规则以设计分支的规格和决定为准。

命令自动审批及固定查询白名单仍为讨论建议，见规格第 14 节。保持人工审批规则。

### 3.12 后续计划（还没排期）

- **SSH 远程服务器上的项目、厂商云端 Agent**（D-342）：2026-11-28 只做了调研，你定先不做。2026-11-29 改成：SSH 服务器上的项目按"断线就停"在里程碑 7 做（D-343～D-355，规格 [m7-spec.md](m7-spec.md)，进度见 3.11），厂商云端和"断线继续跑"照旧放后续（m7-spec 第 22 节）。结论和动手时第一步要实测的项，见 [research/remote-ssh-and-cloud-agents.md](research/remote-ssh-and-cloud-agents.md)。

## 4. 不可违反的原则

这些是用户明确强调过、或者反复否决过替代方案的。

- **前缀缓存优先：** 两次压缩之间只追加，不改写。用户曾两次以这个理由否决设计：一次是在上下文开头反复重写状态板，一次是把看过的细节替换成占位符。设计任何上下文相关的功能，都要先说明它如何保持前缀不变，以及缓存会不会在两次唤醒之间过期。
- **编排第一，记忆第二。**
- **Dot 和 Agent 必须分清：** Dot 不改文件、不执行命令、不读源码，只读结构信息和文档；审批只能由用户来批；权限只能逐层收紧。
- **不依赖某个平台专有的功能：** 用户否决过用 Windows 凭据管理器存密钥，所以改成了自己加密保存。
- **大多数功能只靠网页界面就能完成，** 不要求用户手动改配置文件。
- **许可证边界：** OpenDots 本身用 GPL-3.0-or-later。可以照抄 MIT 和 Apache-2.0 的代码，但要保留原声明。不照抄 Crush（FSL 许可）。不打包、不分发 Claude Agent SDK，它是 Anthropic 的商业条款。闭源组件只能作为独立进程调用。
- **预算、限额这类设置：** 支持配置，但不强制要求用户配置。
- **如实标注：** 哪些规则是平台强制的、哪些只是尽力或靠提示词，要写清楚，不要统称"由平台强制"（D-147）。

## 5. 和用户协作的方式

- 用中文交流。用户在 Windows 上开发，原来偏好 Go，对比后同意本项目核心用 TypeScript（D-108），熟悉 Codex、Claude Code、DeepSeek Harness、pi、T3 Code。
- 用户说"你去研究一下"时，先调研真实开源项目的做法，带上来源链接汇报，再给建议。用户很看重"别人是怎么做的"。
- 表述要精确，并说明适用条件。例如"Claude 不支持插话"只在走 ACP 时成立，用户当场追问过。版本和功能变化很快，引用前要重新核实；能在本机不花钱验证的，先验证再下结论。
- 要用户拍板的设计问题，用 /grill-me 那种编号问题的形式：每题附上推荐答案，让用户回"yes"就能采纳推荐。用户通常按编号简短回答，并会顺带补充新要求，比如"1.是 2.可以 3.需要额外研究"。
- 用户会挑战设计假设，比如问过"读文档还有必要吗"。回答时要讲清判断标准和取舍，不要一味附和。
- 推荐答案事后发现有错，要主动说出来并改正（比如 D-143 第 4 点）。

### 5.1 开发流程（2026-11-18 定，从里程碑 4 起用，D-255）

用户的要求："可以有较严的步骤，但是要有效率。" 里程碑 3 实际占用了明显的开发时间和订阅额度。之后整个砍掉审查轮次，用户又觉得砍得太狠。所以这套流程只去掉重复的部分，严格的环节都保留。

**里程碑 3 慢在哪：**
- 每块都是"实现 → 1～2 个审查 → 修复 → 复审"，每个 agent 都从头读 spec 和代码。
- 每个 agent 都跑一遍整套 testkit。
- 没复现的"可能有问题"也进了修复，修完又要复审。
- 文档最后由一个 agent 读完全部历史一次补齐，用了 36 分钟、约 27 万 token。

**原则：**

1. **严在证据，不在轮次。** 每条审查意见都要带一个在修之前失败的测试，或者具体的复现步骤；没有的不修，记进"还没做的"。修完以这个测试转绿、相关测试不退为准，不再安排复审。修复的提交里写清哪个测试证明了问题。
2. **审查力度跟着风险走**，分级见下表。
3. **测试分层。** agent 只跑和自己改动相关的单测、场景测试，加类型检查和 lint；整套 testkit 只在一批代码合并后跑一次。
4. **复用上下文。** 审查意见交回原来的实现者修（SendMessage 接着它的上下文），不另开 agent 从头读。
5. **任务包。** 每个 agent 只拿到它要的 spec 小节、文件清单、接口约定、验收命令和"不要碰"的范围，不让它自己通读全部文档。
6. **档位分级。** 实现用默认档；对抗审查用高思考档（不用最高档）；文档汇总、改计数、改注释这类机械活用便宜的模型或低思考档。
7. **失败只重试那一步。** API 报错（529 等）时只重跑失败的 agent，已经做完的 worktree 和结果接着用。
8. **先报预算。** 每个里程碑开工前报预计时间和额度，进度过半时报一次实际用量；明显超出时停下来问用户。

**风险分级：**

| 级别 | 典型内容 | 怎么查 |
| --- | --- | --- |
| 高 | 并发和竞态、重启恢复、持久化和迁移、权限和沙箱、密钥、花钱（预算、失控保护） | 1 个上下文全新的对抗审查（高思考档），意见带失败测试；修完由集成者核对测试，不复审 |
| 中 | 一般业务逻辑、HTTP 接口、决策函数里不涉及上面几类的部分 | 实现者按自查清单逐条过一遍，集成者看 diff；不单开审查 |
| 低 | 网页样式和文案、文档、重命名、注释 | 跑相关测试和构建 |

一块里只要有一处是高风险，整块按高风险查；拿不准时往高一级算。

**一个里程碑怎么走：**

| 阶段 | 谁 | 做什么 | 过关条件 |
| --- | --- | --- | --- |
| 0 细化设计 | 集成者写 spec，1 个 agent 对抗审查 spec | 列出要用户拍板的问题（附推荐答案）；标出每块的风险级别和必须始终成立的约束（不变量清单） | 用户确认 spec |
| 1 骨架 | 1 个 agent，串行 | 契约、迁移、接口占位、测试外壳 | 类型检查、lint、单测；集成者看 diff |
| 2 并行实现 | 3～4 个 agent，各用独立 worktree，文件归属不重叠 | 每块：实现、单测、相关场景测试；按自查清单过一遍；交回时附"和 spec 不一致的地方"笔记（直接作为实现笔记的素材） | 相关测试通过；高风险块过一次对抗审查并修完 |
| 3 合并集成 | 集成者，加 1 个 agent | 逐块合并，每合一块跑类型检查和单测；补跨块的场景测试 | 这一批合完跑一次整套 testkit |
| 4 整体审查 | 2 个审查，按视角分：并发和重启、安全和花费 | 只看本里程碑的 diff，对照不变量清单；意见带失败测试 | 只修一轮；整套测试跑一次 |
| 5 验收和文档 | 集成者，加 1 个便宜档 agent | 用户同意后跑真实模型验收；文档按各块的笔记汇总，不重读全部历史 | 验收通过；提交 |

**自查清单（中风险块用，高风险块的实现者也先过一遍）：**
- 每个新命令、事件有没有幂等和重放的测试？
- 重启后能不能接着做，还是会丢状态、重复做？
- 失败路径：有没有通知用户、有没有把状态留在半截？
- 用户看到的文字：有没有原始编号、有没有按状态写对下一步？
- 和 spec 不一致的地方都记下了吗？

**测试命令：** 定向测试 `pnpm vitest run <相关文件>`；合并点 `pnpm typecheck`、`pnpm lint`、`pnpm vitest run --exclude 'packages/testkit/**' --maxWorkers=6`、网页测试和 `pnpm build:web`、`pnpm vitest run packages/testkit --maxWorkers=6`，每项单独跑。

**里程碑以外的活**（网页样式、单个缺陷修复等）按同样的分级：低风险的不单开审查；用户对结果有主观判断的（比如网页风格），交给用户之前先让一个独立的 agent 对照用户的原话检查一遍，改一轮再交。

**和里程碑 3 比（估计，里程碑 4 做完用实际数字核对）：** 整套 testkit 从每个 agent 都跑，降到整个里程碑约 4～6 次；审查 agent 从每块 1～2 个再加复审，降到高风险块各 1 个，加整体审查 2 个；时间和额度预计省一半左右。对抗审查、回归测试、整体审查、真实模型验收都保留。

## 6. 已核实的关键事实（截至 2026-11-15，用之前请重新核实）

- **pi：**
  - 包名已经改为 `@earendil-works/pi-ai` 和 `@earendil-works/pi-agent-core`（1.5.2），仓库在 `earendil-works/pi`。
  - 插话（steer）要等当前这批工具调用全部结束后才进入上下文；空闲时调用 `steer()` 只入队、不会开始新一轮（实测）。
  - 压缩功能在 pi-coding-agent 里，从包根 import 会把 CLI 和 TUI 一起加载。
  - pi-ai 默认缓存是 `cacheRetention: "short"`；设为 `"long"` 时，Anthropic 上是 1 小时。缓存保温模块 `cache-warming` 只负责计算，不负责定时重发。
  - pi 在 `turn_end` 之后就取走插话，要等监听器跑完才发出 `message_end`。`abort()` 不清插话队列；最后一条是出错的 assistant 消息时，`continue()` 会抛错。
  - `toolCallId` 由模型供应商给出，不保证唯一。
- **Codex（0.169.0）：**
  - `thread/compact/start` 主动压缩，但不能附加自定义要求。
  - 用量通过 `thread/tokenUsage/updated` 上报。压缩后报的是估计值；恢复会话后会推送上次读数。
  - `turn/steer` 会立刻进入上下文，`turn/interrupt` 不杀命令。
  - `workspace-write` 沙箱：`.git` 只读、沙箱外可读、默认断网、环境变量里的密钥会传进去（本机实测）。
  - 审批策略 `untrusted`：官方配置参考写着不再推荐，但 0.169.0 实测照常生效，每条命令（连 ls、echo 也算）都先发审批请求（m5-checks V51）。Codex 上的 Dot 线程就用它，审批一律拒绝（D-311）。`item/tool/requestUserInput` 的参数标为实验性。服务端请求共 10 种。
  - TS 类型用 `codex app-server generate-ts --out <目录>` 生成。
  - `thread/resume` 不带配置时，按线程设置的沙箱、环境变量策略、MCP 服务都不保留（本机实测），每次都要重发。
  - 平台附加的指令用 `developerInstructions`；`baseInstructions` 的含义是替换内置的整段指令。
  - 没有标注的 MCP 工具默认要审批：审批策略为 `never` 时直接拒绝，其他情况发 `mcpServer/elicitation/request`。可以用 `default_tools_approval_mode = "approve"` 免审批（0.169.0 源码）。
  - `account/rateLimits/updated` 每次采样后都会来一条，不代表受限；真正受限看 `codexErrorInfo` 的 `usageLimitExceeded` 和 `rateLimitReachedType`。
  - 拒绝读取用权限配置（`permissions.<名字>.filesystem.<路径> = "deny"`），不能和 `sandbox` 参数同时用，也不能继承 `:danger-full-access`。
  - `turn/steer` 必须带 `expectedTurnId`；关闭线程用 `thread/unsubscribe`；`initialize` 之后要发 `initialized` 通知。
  - `codex sandbox -P :workspace -C <目录> -- <命令>` 可以不调模型、直接在沙箱里跑命令，适合做验证。
- **Claude：**
  - Agent SDK 只有 TS 和 Python 两个版本，TS 版用的是 Anthropic 商业条款。
  - `SDKUserMessage.priority` 设为 `'next'` 时，消息会等当前工具结束再插入；设为 `'now'` 会立即打断。OpenDots 用 `'next'`。
  - 发 `/compact` 主动压缩，完成后会收到 `compact_boundary`。有 PreCompact 和 PostCompact 钩子可用。
  - 旧版 Claude Code 会忽略运行途中送进来的消息。
  - Anthropic 法务页：用 Agent SDK 的开发者应使用 API 密钥认证，不允许代用户通过 Free、Pro、Max、Ultra 计划的凭据转发请求；但允许终端用户用自己的订阅登录未修改的 Claude Code 程序（D-149）。
- **缓存价格：** Anthropic 默认缓存 5 分钟，写入 1.25 倍；1 小时缓存写入 2 倍；读取 0.1 倍。从缓存断点往前最多查 20 个内容块。OpenAI 新模型默认缓存 30 分钟。
- **T3 Code（pingdotgg/t3code，MIT）：** 主要参考对象，笔记见 `docs/research/t3code-notes.md`。
- **ACP：** 用官方的 `@agentclientprotocol/sdk`（Apache-2.0，核对时 2.7.0）。DeepSeek Harness 的 ACP 模式用 `dsh --profile acp` 启动。
- **其他依赖（npm 核对于 2026-11-15）：** MCP 用 `@modelcontextprotocol/sdk`（MIT，1.32.2）；A2A 用 `@a2a-js/sdk`（Apache-2.0，1.3.0）；记忆版本管理用 isomorphic-git（MIT）；加密用 @noble/ciphers（MIT）；HTTP 用 hono 4.13 和 @hono/zod-openapi 1.6；zod 4.6。
- **Node：**
  - `node:sqlite` 从 24.15 起是"候选稳定"（Stability 1.2），接口是同步的；官方构建从 22.16 和 24.0 起默认带 FTS5，但仍建议启动时自检。
  - `crypto.argon2` 从 24.7 起提供；内置 crypto 没有 XChaCha20。
  - 单可执行文件（SEA）在官方文档里仍是 Stability 1.1（开发中），体积 100MB 以上，`--build-sea` 从 25.5 起提供。

`design.md` 第 17 节有完整的参考资料链接。

## 7. 环境备注

- 开发用的 Linux 机器：Node 26.13.1，Codex CLI 0.169.0 已装好，并已用 ChatGPT 账号登录；开发环境要经本机代理访问外网（环境变量里已配好）。
- Windows 相关的验证项要在 Windows 上做；前缀缓存的验证需要一个模型 API 密钥。
- 上一个会话写过一份关于项目和用户偏好的记忆，但没能同步最新进展。不要依赖那份记忆，以本文和两份设计文档为准。

## 8. 讨论过程（供参考）

1. 调研了 OpenAI dots 的功能和原理。
2. 装了 mattpocock 的 grilling 和 grill-me 技能。
3. 调研了 T3 Code：它怎么调用其他智能体，怎么编排多个 Agent。
4. 用 /grill-me 拷问出 OpenDots 的整体设计，产出 v0.1：D-01 到 D-89。
5. 推演"用 OpenDots 的方案来编排 OpenDots 自身的开发"，发现 7 处缺口，产出 v0.2：D-90 到 D-98。
6. 用户质疑 Dot 该不该读代码。调研后定为：不读源码，只读结构信息和文档章节，产出 v0.3：D-99 到 D-101。
7. 删除旧代码，用户确认第 16 节待定项，产出 v0.4：D-102 到 D-107。
8. 对比 Go 和 TypeScript 后，用户决定核心改用 TypeScript，产出 v0.5：D-108 到 D-116。
9. 做了 pi-agent-core 和 Codex App Server 两项技术验证，用户确认据此修订设计，产出 v0.6：D-117 到 D-123。
10. 调研 T3 Code 源码后写了里程碑 1 细化设计，用户确认 9 个问题，产出 design.md v0.7 和 m1-spec v0.2：D-124 到 D-132。
11. 开工前做了一次设计审查（跨文档一致性 29 条、设计问题 18 条，关键结论本机实测或查官方文档核实），用户确认 17 处修订，产出 design.md v0.8 和 m1-spec v0.3：D-133 到 D-149。
12. 第二次设计审查：三个子 Agent 分别按场景推演、查机械一致性、对照源码和生成类型核对外部接口，去重后约 45 处问题。用户确认 12 个设计问题和全部改正，产出 design.md v0.9 和 m1-spec v0.4：D-150 到 D-163。
13. Windows 上的开工前验证、写里程碑 1 的代码和补齐缺口，产出 D-164 到 D-175（见 3.3、3.5）。
14. 写了里程碑 2 的细化设计 m2-spec。用户对 32 个问题说"都按现在的定"，按推荐记为 D-176 到 D-207（待确认），之后写完了里程碑 2 的代码；审查时补了 D-208（待确认）；用户同意后用 DeepSeek 和 Codex 做了真实模型验收，通过（见 3.6）。
