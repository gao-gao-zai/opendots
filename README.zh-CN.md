# OpenDots

[English](README.md) | 简体中文 | [贡献指南](CONTRIBUTING.md) | [安全报告](SECURITY.md)

**[下载 v0.1.0-rc.1](https://github.com/gao-gao-zai/opendots/releases/tag/v0.1.0-rc.1)** · 提供 Windows x64 安装版和便携版、Linux x64 运行包、源码及校验清单。本预发布版未签名，尚未完成 Windows 实机验收。

**本分支为 [v0.3.0 开发版](docs/v0.3.0/README.md)。** 上方下载仍指向旧版。可以直接提问、核对计划再批准，或在活动页查看进度、添加本地关注、保存可复用经验。参见[内部试用手册](docs/v0.3.0/13-evaluation-guide.md)、[本人私聊与浏览器入口](docs/v0.2.0/08-private-access.md)和[单独授权的配置代改](docs/agent-guide/README.md)。建议使用独立数据目录。升级前请停服并备份完整数据目录，回退前另存新库，隔离恢复升级前的备份，核对新增工作和费用后再恢复执行。旧程序无法打开已经迁移的数据库。

OpenDots 是一个开源的、本地优先的多智能体编排工具。长期存在、各自带记忆的 **Dot** 管理实际执行任务的 **Agent**。Agent 使用你自己的账号和 API 密钥，可以跑在 Codex、Claude Code、DeepSeek Harness 和其他 ACP 驱动上，也可以使用内置轻量助手。

OpenDots 借鉴了 OpenAI 的 dots，将调度、记忆和密钥保存在本机。Dot 可以调用已配置的模型接口，也可以跑在 Codex 或 Claude 上。它的记忆是带版本历史的 Markdown 文件，可以直接打开、修改。SSH 预览功能可以在你自己的 Linux 服务器上运行 Agent。

> Windows x64 可运行安装程序或解压便携 ZIP。Linux x64 解压后运行 `./opendots`。配对浏览器后配置模型和 Agent 运行时。网页界面和 Windows 托盘为中文。[安装说明](#平台和安装) · [验收现状](#现状)

在主控网页直接给 Dot 发消息，普通问题会使用这个 Dot 已选的 API、Codex 或 Claude，消耗相应用量。默认只发送本条问题。需要带上文或文件节选时，先选「附加资料或上下文」。要求办事时会先展示计划或请你补充信息，聊天本身没有执行工具。已授权的工作可随时要求停写。

## 它是怎么工作的

```
你
├─ 总 Dot ──任务单──▶ 专业 Dot（负责某个仓库或模块）
│                      └─ Agent（Codex / Claude Code / ACP / 内置轻量助手）
└─ 也可以直接和专业 Dot 对话，或者直接操作任何 Agent
```

Dot 只负责管理：拆任务、派 Agent、跟进、验收交回来的结果、决定记住什么。它从不自己改文件、不执行命令，也不读源码。它只读项目结构和文档，要了解代码时就派一个 Agent 去读。每个 Dot 只有一个连续的对话，只看 Agent 交回的浓缩汇报，所以 token 消耗很少。派 Agent 是"派完就走"，你随时可以插话。

编排是这个项目的重中之重。派出去的每个 Agent 都记录在一个事件溯源的任务系统里：服务重启后状态不丢；被中断的 Agent 会话可以恢复，由 Dot 决定是否续跑；同一件事不会被派两次；Agent 卡住或兜圈子，会被看门狗和巡检发现。

项目 Agent 在 git worktree 里干活。平台代为提交，在沙箱里运行项目检查，核对改动范围，检查通过后合并。审批卡片会说明所选驱动能实际约束哪些权限。

Codex 也支持不绑定项目或工作区的**电脑任务**。平台分配专用工作目录，默认只读、关闭外部联网，不初始化 Git、不跑项目检查或提交。工作文件保留到你显式清理。详见[无项目 Agent 设计](docs/projectless-agent-design.md)。

## 功能

**Dot**

- 一个总 Dot，给专业 Dot 下任务单。层级（你 → 总 Dot → 专业 Dot → Agent）由每个 Dot 拿到的工具强制执行。专业 Dot 只有你能建。
- 任务单：生命周期和 A2A 一致，带一份计划；Dot 之间的消息；只追加的状态板。
- 两种"大脑"：直接调模型接口（用 pi 的 `pi-ai` 和 `pi-agent-core`；pi-ai 模型目录里的供应商都能配，也可以填自定义地址），或者跑在 Codex（App Server）或 Claude（经 `claude-runner`）上。
- 两次压缩之间，Dot 的上下文只追加、不改写，前缀缓存一直有效。
- 默认简洁回复；三种大脑共用平台 Skills，内置模型选择和“Claude 调查设计、Codex 实现”。模型资料区分用户偏好、官方说明和社区观察；跨模型分工先由你批准，设计文档、咨询次数和执行阶段可追踪。详见[使用与限制](docs/dot-skills-implementation.md)。

**Agent**

- Codex、Claude Code（经 `claude-runner` 和 Claude Agent SDK）、DeepSeek Harness，以及从 ACP 注册表添加、或填一条本地命令接入的其他 ACP 智能体。
- 内置轻量助手用你配置的模型运行本机 Agent，提供搜索、批量编辑和补丁工具。默认停用，可在设置里启用并配置模型。预览轻量助手的电脑任务还需为 OpenDots 进程设置 `OPENDOTS_BUILTIN_HOST_PREVIEW=1`，重启并重新检测运行时。Linux 须通过 bubblewrap 探测，Windows 须通过 MXC 隔离和结果写回探测，MXC 电脑任务的工具以离线方式运行。
- Antigravity 为本机项目 Agent 预览，默认停用。自行安装 `agy` CLI 后，在设置里启用。OAuth 使用 CLI 原生登录。API 密钥模式须经过 OpenDots 本机代理。
- 所有智能体共用一套权限档位（只读、每步审批、工作区可写、完全访问），映射到各家自己的沙箱和审批设置。审批卡片写明这一档在这个智能体上实际能约束到什么程度。
- 内置的只读信息搜集 Agent：联网搜索（Brave、Tavily、SearXNG、DeepSeek）、抓网页（有 SSRF 防护）、只读读取允许的本地文件、调用远程 MCP 工具。
- 对照测过的版本检测各智能体的版本。

**记忆**

- 每个 Dot 有私有记忆：每条一个 Markdown 文件，在一个 git 仓库里做版本管理（isomorphic-git），用 SQLite FTS5 做全文检索。你可以在网页上改、撤销。
- Dot 会读的用户档案。
- 直接调模型接口的 Dot 会压缩上下文：先存记忆，再生成摘要，然后换一个新会话接着做；另有紧急压缩。

**可靠性和控制**

- SQLite 上的事件溯源（命令先记下来再执行）、去重、重启后对账、看门狗、模型巡检和停滞检测。
- 平台跟踪 Agent 拉起的命令，停止时按进程树清理。本机 Linux 在可用时用 cgroup 隔离进程，Windows 使用 Job 对象。
- 每一笔花费标来源；可选的每个 Dot 的日、月上限，平台总上限，任务单预算。
- 定时任务（Dot 申请、你批准）、浏览器通知、全局暂停。
- 加密的密钥库，可选口令模式；在网页上搬数据目录。

**界面和接口**

- 网页界面（React）。服务只监听 `127.0.0.1`，每个浏览器都要先配对。
- REST + SSE API，OpenAPI 描述在 `/api/v1/openapi.json`。
- MCP 接口（`/mcp`）和一个小程序 `opendots-mcp`，让你终端里的 Claude Code、Codex 能查看和操作 OpenDots。用外部程序令牌访问，分三档权限。
- 开发版的 Dot 对话顶栏显示当前账户的剩余额度。点开顶栏额度或前往「设置 → 额度」，可查看各平台余额、订阅窗口、重置和采样时间。主控可单次刷新，或开启每 10 分钟一次的后台查询。外部客户端用只读工具 `opendots_quotas` 查看同一份快照。详见[平台额度说明](docs/v0.2.0/platform-quotas.md)。
- Windows 上有托盘图标和登录时自启。

## 现状

早期里程碑的验收记录如下。每次验收覆盖特定版本和场景。

| 里程碑 | 做了什么 | 用真模型或在真机上验过的 |
| --- | --- | --- |
| 1 | 单个专业 Dot：直接调模型接口，派 Codex Agent；任务单和计划、worktree、在沙箱里跑项目检查、看门狗、收件箱、核心 API 和网页 | 场景 1 用真的 Codex Agent 端到端跑通 |
| 2 | 总 Dot、Dot 之间的任务单和消息、状态板、巡检和停滞检测、内置信息搜集 Agent、你直接新建 Agent | 真实模型验收通过（Dot 用 DeepSeek，Agent 用 Codex） |
| 3 | 记忆、压缩和用户档案 | 真实模型验收通过（DeepSeek） |
| 4 | 通用 ACP、DeepSeek Harness、Claude 独立进程、统一权限档位、版本检测 | DeepSeek Harness 通过；Claude Agent 没有用真模型跑过 |
| 5 | Dot 跑在 Codex 或 Claude 上、外部程序令牌和 MCP、花费和预算、定时任务、通知、口令模式、搬数据目录 | 花费、密钥库、搬数据目录通过；跑在 Codex 或 Claude 上的 Dot 没有用真模型跑过 |
| 6 | 打包（Windows 安装程序和压缩包、Linux tar.gz，都附带 Node）、Windows 托盘、登录时自启、全局暂停 | Linux 包在 Linux 上做过冒烟，Windows 包在 Wine 下做过冒烟。早期 Windows 11 真机检查覆盖安装、托盘和退出 |

近期检查使用了不同的候选包和环境。

- **Windows x64**。较早的 Windows 11 测试用真实 Codex 模型和模拟 Dot 跑通了本机项目任务。较早的安装包在 Windows 11 非交互会话中通过了安装、跨版本升级和卸载检查，覆盖数据与配置保留、登录自启注册。后续用便携包在无模型调用的情况下检查了项目任务和非 Git 电脑任务的三档 MXC 权限。最终安装包的完整验收、交互式登录自启和通知区域操作待验证。
- **Linux x64 和 SSH**。打包检查覆盖 Linux 包。SSH 使用 Linux 回环 SSH 服务和测试替身检查了项目登记、文档和差异读取、重连等场景。从 Linux 和 Windows 客户端连接独立 Linux 服务器的端到端验收待完成，包括真实模型和实际远端沙箱。
- **运行时**。Codex 电脑任务在 Linux 和 Windows 上用原生 CLI 配合合成模型检查过。Antigravity 调研覆盖离线假模型和原生 OAuth 握手。Codex 电脑任务、Codex Dot、Claude Agent 和 Dot、Antigravity 的真实模型验收待完成。
- **模型接口**方面，直接调模型接口的 Dot 曾用 DeepSeek 完成真实模型验收。其他可配置供应商尚无同等验证覆盖。
- **平台覆盖**以 Windows 11 x64 为主。Windows 10 尚无发布验证记录。macOS 没有发布包，也尚无发布验证记录。
- 界面只有中文，安装包没有代码签名。

## 平台和安装

| 平台 | 下载 | 说明 |
| --- | --- | --- |
| Windows x64 | [安装程序](https://github.com/gao-gao-zai/opendots/releases/download/v0.1.0-rc.1/OpenDots-0.1.0-rc.1-setup-win-x64.exe) 或[便携 ZIP](https://github.com/gao-gao-zai/opendots/releases/download/v0.1.0-rc.1/OpenDots-0.1.0-rc.1-win-x64.zip) | 按当前用户安装，带托盘和可选登录时自启。安装程序要求 Windows 10 或更新版本，托盘使用 .NET Framework 4.8 |
| Linux x64 | [opendots-0.1.0-rc.1-linux-x64.tar.gz](https://github.com/gao-gao-zai/opendots/releases/download/v0.1.0-rc.1/opendots-0.1.0-rc.1-linux-x64.tar.gz) | 在终端里跑。下方有用 systemd 用户单元登录时自启的示例 |

Windows 和 Linux 包都附带 Node.js 26.13.1。发布页还提供[对应源码](https://github.com/gao-gao-zai/opendots/releases/download/v0.1.0-rc.1/opendots-0.1.0-rc.1-source.tar.gz)和[校验清单 SHA256SUMS.txt](https://github.com/gao-gao-zai/opendots/releases/download/v0.1.0-rc.1/SHA256SUMS.txt)。安装或解压前，将下载文件的 SHA-256 与清单同名项核对。以安装程序和 Linux 包为例，PowerShell 使用 `Get-FileHash -Algorithm SHA256 .\OpenDots-0.1.0-rc.1-setup-win-x64.exe`，Linux 使用 `sha256sum opendots-0.1.0-rc.1-linux-x64.tar.gz`。

### 需要什么

- **git** 2.38 以上。
- **Codex CLI**，使用 Codex Agent 和 Codex Dot 时请装好并登录。项目检查也在其沙箱里跑。App Server 协议类型和回放样本以 **0.169.0** 为基线。版本提示表示当前版本与基线不同，请核对运行时检测结果和审批卡上的权限。
  - **Codex 电脑任务**的“仅工作目录可写”只对[已核验的组合](packages/adapter-codex/src/config.ts)开放。Linux 支持 `0.171.0-alpha.13`、`0.172.0-alpha.2`，Windows 需使用普通用户、MXC 沙箱和 `0.171.0-alpha.13`。基线版本 `0.169.0` 未开放该权限。上述权限检查使用了合成模型。
- **模型的 API 密钥**，给直接调模型接口的 Dot 用。密钥存在 OpenDots 的密钥库里。
- **Claude（可选）。** 使用 Claude 始终需要安装 Claude Agent SDK。第一次启用时，设置页会提示安装；你确认后，OpenDots 用附带的 npm 下载到你的数据目录（版本锁定为测过的 0.3.326）。条目默认用 SDK 自带的 `claude` 程序。如果你已经装了 `claude` 2.1.261 以上，可以在条目里填它的可执行文件路径，配合 SDK 使用。认证以 Anthropic API 密钥为主；订阅登录是可选项，由你自己在自己的终端里登录。
- **DeepSeek Harness（可选）。** 内置一个条目，默认停用。启用时 OpenDots 从 npm 装到数据目录，也可以用你 `PATH` 里已有的 `dsh`。要一个 DeepSeek 的 API 密钥。

### Windows

1. 以当前用户运行 `OpenDots-0.1.0-rc.1-setup-win-x64.exe`。它会安装到 `%LOCALAPPDATA%\Programs\OpenDots`。
   - 安装包未签名。SmartScreen 可能提示风险，智能应用控制可能根据系统策略阻止安装。
2. 托盘图标起来后，会在浏览器里打开配对页，然后弹出一个 6 位数字。和浏览器上显示的一样，就点"是我"。
3. 升级前备份[数据目录和配置目录](#数据和设置)，再运行新版本的安装程序覆盖安装。卸载会保留数据和配置，卸载程序最后一页会显示两个目录的位置。

压缩包版不用安装：解压到任意位置，双击 `OpenDots.exe`。压缩包版默认不开登录时自启，可以在托盘菜单或网页设置里打开。压缩包版和安装版共用一个数据目录，同一时刻只能跑一份。

Windows 的「codex 程序」留空即可自动查找。OpenDots 依次检查 `PATH` 中的原生程序、独立安装版、常见的 npm 全局安装目录，以及托盘为当前用户找到的 Codex 桌面版。不会运行 `codex.cmd`。更新 CLI 后点「重新检测」，如果刚安装或更新了桌面版，请退出并重新启动 OpenDots 托盘。自定义安装可填写 `codex.exe` 的完整路径，手填路径失效时不会自动切换到其他安装。

### Linux

```bash
version=0.1.0-rc.1  # 与下载包上的版本号一致
tar -xzf "opendots-$version-linux-x64.tar.gz"
cd "opendots-$version-linux-x64"
./opendots
```

终端里会打印一次性的配对链接（5 分钟内有效，只能用一次），用浏览器打开即可。输入 `p` 回车生成新的链接，Ctrl-C 退出。

#### 用 systemd 登录时自启

下面的用户单元只是示例，还没在真机上测过。保存为 `~/.config/systemd/user/opendots.service`，按你的安装位置修改 `ExecStart`、`WorkingDirectory` 和 `PATH`。启动脚本要写绝对路径，`PATH` 里要写 Codex 和 git 所在的绝对目录，因为用户服务不会加载 shell 里的 PATH 设置。例如，程序是 `/opt/codex/bin/codex`，就把 `/opt/codex/bin` 放进 `PATH`。也可以在网页设置里填写 Codex 的完整可执行文件路径。

```ini
[Unit]
Description=OpenDots

[Service]
Type=simple
WorkingDirectory=%h/apps/opendots-0.1.0-rc.1-linux-x64
ExecStart="%h/apps/opendots-0.1.0-rc.1-linux-x64/opendots"
Environment="PATH=/opt/codex/bin:/usr/local/bin:/usr/bin:/bin"
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

保存后，在你自己的终端运行以下命令，为当前用户启用自启。

```bash
systemctl --user daemon-reload
systemctl --user enable --now opendots.service
journalctl --user -u opendots
```

还没配对过浏览器时，服务会把配对链接打印到标准输出。用 `journalctl --user -u opendots` 能看到这些输出。每个链接 5 分钟内有效，只能用一次。

### 数据和设置

- 数据目录：`~/.opendots`（Windows 上是 `%USERPROFILE%\.opendots`）。设 `OPENDOTS_DATA_DIR` 换位置，也可以在网页上搬。事件、任务单这类数据存在 SQLite 里，记忆存成 Markdown 文件。
- 密钥库的主密钥不在数据目录里，放在系统的配置目录：Windows 上是 `%APPDATA%\OpenDots`，Linux 上是 `$XDG_CONFIG_HOME/opendots`（默认 `~/.config/opendots`）。
- 端口：7787，设 `OPENDOTS_PORT` 可以改。

## 快速开始

1. 装好 git 和 Codex CLI，登录 Codex。
2. 照上面装好 OpenDots（或者[从源码运行](#开发)），配对浏览器。
3. 在设置页加一个模型供应商和它的 API 密钥给 Dot 用，确认 Codex 检测到了。
4. 加一个项目（本机的一个 git 仓库），给它建一个专业 Dot：名字、职责、用哪个模型。
5. 告诉这个 Dot 你要做什么。它会规划，派 Codex Agent 到 worktree 里干活，跟进，再向你汇报。审批和提问出现在收件箱里。

电脑任务可以直接在**新建 Agent → 电脑任务**中创建，无需项目。想交给 Dot 管理，可以使用**电脑助手**专业 Dot 模板。它优先选用可用且工具核对通过的 Codex 大脑，沿用现有默认模型，不必另配 API 密钥。已有专业 Dot 则在设置里开启**允许电脑任务**（`allowHostAgents`），新开会话以使用当前工具集。本机电脑任务至少需要第 6 版工具集，Skills 至少需要第 7 版，远程电脑任务需要第 8 版。

## 在 SSH 服务器上做项目（预览）

打包时会附带远程助手。预览功能已用 Linux 回环 SSH 服务和测试替身检查。从 Linux 和 Windows 客户端连接独立 Linux 服务器的完整验收待完成。见[验收现状](#现状)。

OpenDots 装在你的电脑上。登记一台可以用 SSH 密钥登录的 Linux 服务器后，项目代码、运行环境和 Agent 可以在服务器上，Dot、事件库、记忆和 OpenDots 密钥留在本机。每次连接都会发送一个临时助手，断开时助手会结束自己启动的进程并退出。选用的运行时依赖装在服务器上。

### 要什么

- 服务器是 Linux x64 或 arm64，只有你一个人用。
- 本机的 `ssh` 能用密钥登录，不问口令（用 ssh-agent 也行）。不支持密码、带口令的密钥和交互式两步验证。Linux 上用 `PATH` 里的 `ssh`，Windows 上用系统自带的 `%SystemRoot%\System32\OpenSSH\ssh.exe`；装在别处的（比如 `C:\Program Files\OpenSSH`），在 设置 → 机器 的"本机的 ssh 程序"里填它的绝对路径。
- 服务器上要有 Node 22 以上、git 2.38 以上。用 Codex 要装好 codex 并登录；用 Claude 要有 Claude Agent SDK（机器页可以让服务器自己装）。
- 使用从包含 SSH 预览功能的代码版本构建的包，也可从源码运行并单独构建远程助手：
  - 从源码跑（见"开发"）：先跑一次 `pnpm -F @opendots/remote-helper build`，构建每次连接时传到服务器上的助手（`dist/` 不在仓库里，不构建的话每次连接都报"找不到要传到服务器上的助手"）。从源码跑时没有打包好的 `claude-runner.mjs`，传不过去，**Claude@服务器 用不了**（助手回 `runner_mismatch`），只能用 Codex@服务器。
  - 构建包时会附带远程助手和试用 Claude@服务器 所需的 `claude-runner.mjs`。参见[出包](#出包)。

### 登记机器

1. 设置 → 机器 → 添加机器。填三项：
   - 名字：小写字母、数字和 `-`，登记后不能改。服务器上的外部智能体叫"Codex@名字""Claude@名字"。
   - ssh 别名：`~/.ssh/config` 里的 Host，或者 `user@host`。
   - 端口：可以不填，用 ssh 自己的。
2. 勾选"这台服务器只有我一个人用"，不勾不能添加。原因是同一台服务器上的其他用户能连到助手在 127.0.0.1 上开的端口，也能看到进程列表。
3. 点"添加"后，OpenDots 用一个不登录的 ssh 去拿主机指纹。

OpenDots 不读你的 `~/.ssh`。别名、跳板机和密钥都由 `ssh` 按你的配置解析。

### 确认主机指纹

网页列出拿到的指纹，每种密钥一行。在服务器上跑这条命令，逐行核对：

```bash
for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$f"; done
```

都对得上再点"指纹对得上"。指纹存进 OpenDots 自己的 `known_hosts`（`<数据目录>/remote/known_hosts`），以后每次连接都严格核对。

- 指纹变了：连接被拒，机器页给出新旧指纹。你重新确认之前不会再连。
- 服务器的身份（machine-id 的哈希、uid）变了：比如服务器重装了，或者别名指到了别的机器。也要你确认，确认之前不派活、不放写锁。

### 检测表

指纹确认后自动连一次并检测。机器页的检测表每一行：

| 行 | 要求 | 不满足时 |
| --- | --- | --- |
| 系统 | Linux x64 或 arm64 | 不能连 |
| Node | 22 以上 | 不能连。装了却找不到（比如 nvm 装的），在机器设置里填 node 的绝对路径 |
| git | 2.38 以上 | 给安装或升级的说明；版本不够时不能登记项目 |
| codex | App Server 协议基线 0.169.0 | 没装就用不了 Codex@这台机器。与基线不同的版本会给提示 |
| Codex 和 Claude 登录 | 在服务器上自行管理凭据 | 只读检测可能显示状态未知。登录提示不阻止 SSH 连接 |
| claude | 2.1.261 以上，或者用 SDK 自带的 | 可以不装，用 SDK 自带的：没装、装了测过版本的 SDK 时这一行算满足，SDK 也没装时是黄色提示 |
| Claude Agent SDK | 服务器自己从 npm 装的 0.3.326 | 点"让服务器装 SDK" |
| bubblewrap | 有（Codex 的沙箱要用） | 黄色提示，沙箱那行通常也过不了 |
| 沙箱 | `codex sandbox` 探测通过 | 这台机器上的 Codex 只能完全访问，每次派活都要你批准写明风险的卡片；项目检查不跑。探测完之前不派 Codex，探测出错会自动再试 |
| 进程隔离 | systemd 用户 scope、系统 systemd 的 scope（root 登录）、委派的 cgroup 或进程组 | 只能用进程组时黄色提示：逃出进程组的进程靠环境变量标记和后代记录兜底 |
| 代理 | 机器设置里的，或服务器环境里的 | 只是说明用哪个。服务器环境里的代理值不回本机 |

缺的每一项后面给一条在服务器上要跑的命令（带复制按钮）。没在真服务器上核对过的命令不给，只给文档链接。改了服务器上的东西，点"重新检测"。

### 服务器上要装的

OpenDots 不替你 sudo，不替你装系统软件。下面的命令你自己在服务器上跑。

| 装什么 | 命令 |
| --- | --- |
| git | Debian、Ubuntu：`sudo apt-get install -y git`。发行版的 git 低于 2.38 时，Ubuntu 可以用 [git-core 的 PPA](https://launchpad.net/~git-core/+archive/ubuntu/ppa) |
| bubblewrap | Debian、Ubuntu：`sudo apt-get install -y bubblewrap` |
| Node 22 以上 | 发行版自带的通常太旧。用 [NodeSource](https://github.com/nodesource/distributions) 的软件源，或者没有 sudo 时用 [nvm](https://github.com/nvm-sh/nvm) 装在自己的 home 下，具体命令照它们的文档。装好后在机器设置里填 node 的绝对路径 |
| codex | `npm install -g @openai/codex`。npm 的全局目录要有写权限（root，或者用 nvm 装的 Node）。装好后在服务器上登录 codex |
| claude（可选） | 照[官方文档](https://code.claude.com/docs/en/setup)装。也可以不装，用 SDK 自带的 |
| Claude Agent SDK | 机器页点"让服务器装 SDK"。服务器用它自己的 npm 装到 `~/.opendots-remote/claude-sdk/` 下，走这台机器的代理。SDK 受 Anthropic 的商业条款约束，OpenDots 不分发它 |

Fedora、RHEL 一类和别的发行版，除了 codex 那条，网页只给文档链接。

### 登录和接口

服务器上 Codex、Claude 的登录和接口由你自己在服务器上配，OpenDots 只检测能不能用，不从本机带凭据过去。推荐用 [CC Switch](https://github.com/farion1231/cc-switch) 统一管理。

Codex 的配置要用到某个环境变量时（比如 `config.toml` 里 `env_key` 指的变量），在机器设置的"要继承的环境变量"里填它的名字。值由服务器上的助手从你的登录环境里取，不回本机。

### 登记项目

项目 → 新建，选"在哪台机器上"：

- 服务器上已有的目录：填服务器上的绝对路径，要是 git 仓库。机器要连着。
- 在服务器上 clone：填仓库地址和目标目录。clone 用服务器自己的 git 凭据，进度显示在网页上，完成后自动登记。

之后建工作区、派 Agent 和本机一样。Agent 列表写"在 名字 上"；机器没连上时，Agent 排队等它连上。

### 断线会怎样

断线就停，不会在服务器上接着跑：

- 在跑和收尾中的 Agent 变成"失败"，原因写"和服务器的连接断了"。空闲的 Agent 状态不变，会话随连接断了，下次给它发消息时重开。
- 管这些 Agent 的 Dot 收到消息。Dot 不会自动重派。
- 服务器那头的助手发现断开，杀掉它起的所有进程后退出。
- 本机确认不了进程已经没了，所以工作区的写锁先不放。机器页显示"有 N 个进程没确认清掉"。
- 网页顶部有横幅，也有系统通知，分类是"机器连接"。

重连：OpenDots 在后台按退避自动重连，也可以在机器页点"连接"。新助手先清掉上一次留下的进程，逐个确认没了，写锁放开，Dot 收到"已清掉"的消息。要不要接着做由 Dot 决定，给 Agent 发消息就在原来的会话上接着跑。

OpenDots 正常关闭时，先让助手结束进程，最多等 10 秒。崩溃或被强杀时 ssh 连接断开，服务器那头照样清进程；重启后等这台机器连上、确认清掉再放写锁。

### 放弃这台机器上的进程

写锁一直不放、又等不到确认时用：

- 服务器很久连不上（比如下线了、重装了）。
- 连着，但上次清理报了杀不掉或者不知道的进程。

规则：

- 只有你在网页上能点。Dot 和外部程序令牌都不能。
- 连不上时，放弃这台机器上所有还记着在跑的进程。连着时，只放弃上次清理没确认的那些，当前连接起的进程不碰。
- 点之前会写明数量、类别和风险：这些进程可能还在跑、还在改工作区，放弃后写锁放开，新的 Agent 可能和它们同时写同一个工作区。能连上服务器的话，先自己用 `ps` 看一眼。
- 服务器那头的运行记录不动，下次连上照样清。

删机器前，这台机器上不能有没确认的进程，先等清掉或者放弃。删机器不删服务器上的文件，网页会给出要手动删的目录和命令。

## 开发

需要 Node 24.15 以上（开发用的是 Node 26）、pnpm（版本见 `package.json` 的 `packageManager`）、git 2.38 以上，以及 Codex CLI。

```bash
git clone https://github.com/gao-gao-zai/opendots.git
cd opendots
pnpm install --frozen-lockfile
pnpm build:web   # 先构建网页
pnpm -F @opendots/remote-helper build   # 要连 SSH 服务器时：构建传到服务器上的助手（从源码跑时 Claude@服务器 用不了，见上面"要什么"）
pnpm dev         # 从源码启动服务（node packages/server/src/main.ts）
```

检查：

```bash
pnpm typecheck                     # 所有包，加上 scripts/package
pnpm lint                          # oxlint
pnpm test                          # vitest：单测和场景测试（网页以外的全部）
pnpm --filter @opendots/web test   # 网页的测试
```

有些测试用真的 `codex sandbox`（不调模型），所以要装好 Codex CLI。测试用临时的主目录，不碰你真的主目录。真实模型的验收脚本（`packages/testkit/e2e/real-*.ts`）会调收费的模型接口，不在 `pnpm test` 里，只有设了对应的环境变量才会跑。

### 出包

```bash
pnpm package:linux     # opendots-<版本>-linux-x64.tar.gz
pnpm package:windows --toolchain-env /path/to/env.sh   # 在 Linux 上出 Windows 压缩包和安装程序
pnpm package:all --toolchain-env /path/to/env.sh       # 在 Linux 上出两个平台的包
pnpm package --target win-x64 --toolchain-env /path/to/env.sh --no-inno   # 只出 Windows 压缩包
```

产物在 `release/<版本>/`。工作区有未提交的改动时拒绝构建，除非带 `--dirty`。构建时下载官方的 Node 压缩包，按 `scripts/package/node.json` 里钉的哈希校验。

在 Linux 上出包要 Node、pnpm、git、`unzip`、`zip`、GNU `tar`、`xz` 和 `gzip`。出 Windows 包另外要：

- **Mono**（`mcs`、`mono`、`monodis`，带 4.8 的参考程序集），用来编 `OpenDots.exe`、`odjob.exe` 和 `od-sandbox.exe`。
- **Wine** 和 **Inno Setup 7.1.1**，用来生成安装程序。Inno 装在 64 位 Wine 前缀的 `C:\Inno7`。默认使用工具链环境提供的前缀，可用 `--wineprefix` 或 `OPENDOTS_WINEPREFIX` 覆盖。只出压缩包可用 `--no-inno`。安装前运行 `node scripts/package/verify-issig.ts <def02.ispublickey> <安装程序.exe> <安装程序.exe.issig>` 验签。

这些工具在哪，用一个把它们放进 `PATH` 的 sh 文件告诉构建脚本：用 `--toolchain-env <文件>` 或环境变量 `OPENDOTS_TOOLCHAIN_ENV` 指定。样例见 [`scripts/package/windows/toolchain-env.example.sh`](scripts/package/windows/toolchain-env.example.sh)。

在 Windows 上也可以用 [`scripts/package/build-windows.ps1`](scripts/package/build-windows.ps1) 出包。它用 .NET Framework 自带的 C# 编译器（不要 mono、wine）和本机装的 Inno Setup 7。在仓库根目录用 Windows PowerShell 5.1 跑：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\package\build-windows.ps1
```

已验证的交叉构建路径在 Linux 上运行。Windows 原生出包有独立入口。工具依赖、锁定的 MXC SDK 文件和架构核对见 [Windows 工具链说明](scripts/package/windows/README.md)。

`pnpm smoke:package` 不联网出包（用之前 `pnpm package` 缓存下来的 Node 压缩包），再对包跑冒烟，不调任何模型。选项写在 `packages/testkit/e2e/package-smoke.ts` 开头。

### 代码在哪里

| 位置 | 内容 |
| --- | --- |
| `packages/contracts` | 共用的 schema（zod）：实体、命令、事件、HTTP 路由、外部智能体接口 |
| `packages/core` | 纯决策函数、调度、内存读模型 |
| `packages/server` | 后台服务：事件存储、执行器、进程管理器、git 和工作区、Dot 运行时、信息搜集、MCP、HTTP 和 SSE |
| `packages/adapter-codex` | Codex App Server 适配器，附带从 Codex 0.169.0 生成的协议类型 |
| `packages/adapter-acp` | 通用 ACP 适配器（DeepSeek Harness 和其他 ACP 智能体） |
| `packages/adapter-antigravity` | 本机 Antigravity Agent 的 ACP 适配器 |
| `packages/builtin-toolhost` | 内置轻量助手的本机执行和文件工具 |
| `packages/adapter-claude` | Claude 适配器，跑在服务进程里 |
| `packages/claude-runner` | Claude 独立进程，运行时才加载 Claude Agent SDK（MIT） |
| `packages/web` | 网页界面（React、Vite） |
| `packages/testkit` | 假 Codex、假模型、场景测试、验收和冒烟脚本 |
| `native/windows/tray` | Windows 托盘程序（C#，.NET Framework 4.8） |
| `scripts/package` | 打包脚本 |
| `spikes` | 技术验证的一次性代码 |

## 文档

需要 Agent 修改平台设置时，从 [opendots-config 技能](skills/opendots-config/SKILL.md) 按需查阅[配置手册](docs/agent-guide/README.md)。安装包中的 `app/skills/opendots-config/` 包含技能和配套文档，可整目录交给外部 Agent。Agent 可以直接起草 JSON，由本人在主控核对并批准。

设计文档和实现记录主要是中文。

| 文件 | 内容 |
| --- | --- |
| [v0.3.0 设计稿](docs/v0.3.0/README.md) | 待评审的产品需求、技术架构、开发计划、交互设计与验收标准 |
| [`docs/design.md`](docs/design.md) | 总设计：OpenDots 做什么、为什么这么做。事实来源 |
| [`docs/decisions.md`](docs/decisions.md) | 决策记录（D-01 起）：每一条决定、来由，以及后来有没有被修订 |
| `docs/m1-spec.md` … `docs/m7-spec.md` | 各里程碑的细化设计：接口、状态机、命令和事件、表结构、API、测试计划 |
| `docs/m1-impl-notes.md` … `docs/m5-impl-notes.md`、`docs/m7-impl-notes.md` | 实现记录：和 spec 不一致的地方、审查的修复、真实模型验收的结果、已知缺口 |
| [`docs/handoff.md`](docs/handoff.md) | 交接文档：现状、怎么跑、开发流程 |
| [`docs/spikes/`](docs/spikes) | 技术验证的结论（pi-agent-core、Codex App Server、Windows、Claude Agent SDK、ACP、Node SEA），以及里程碑开工前的核对 |
| [`docs/research/`](docs/research) | T3 Code 源码的调研笔记 |

## 安全说明

OpenDots 为单用户设计，以你的身份运行。文件、联网和命令权限以运行时状态和审批卡片显示为准。系统沙箱能力随驱动和平台而异。缺少系统沙箱时，部分驱动依赖工具规则和逐条审批。完全访问可能让 Agent 读到本机文件和凭据。

经模型接口代理运行时，Agent 拿到的是本机短期令牌，上游 API 密钥留在 OpenDots 里。直接调用上游的 ACP 配置可能把真实密钥交给驱动。Antigravity 的 API 密钥模式必须经过本机代理，OAuth 使用 CLI 原生登录。以你的身份运行的其他程序也能用你的权限访问本机服务。参见[威胁模型](docs/design.md#104-威胁模型)和[私密漏洞报告方式](SECURITY.md)。

## 许可证

Copyright (C) 2026 gao-gao-zai

- OpenDots 整体以 GNU General Public License v3.0 或更高版本（GPL-3.0-or-later）发布，见 [`LICENSE`](LICENSE)。
- [`packages/claude-runner`](packages/claude-runner) 以 MIT 许可证发布，见它自己的 [`LICENSE`](packages/claude-runner/LICENSE)。
- `packages/adapter-codex/gen/0.169.0` 是从 OpenAI Codex 0.169.0 生成的协议类型，适用 Apache-2.0。
- 从 pi-coding-agent 改编的几个文件适用 GPL-3.0-or-later AND MIT。
- 第三方声明见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。
- Claude Agent SDK 是 Anthropic 的闭源组件，不在本仓库里，也不在安装包里，由你在运行时自己安装，适用 Anthropic 的条款。

安装包里另有 `licenses/` 目录，放着许可证全文和所有随包组件的第三方声明。

## 致谢

用长期存在、带记忆的 Dot 去管理干活的 Agent，这个思路来自 OpenAI 的 dots。OpenDots 保留了这个思路，去掉了和一家厂商绑定的部分，比如每个 Dot 一台云电脑、你看不到的记忆。直接调模型接口的 Dot 建立在 pi 的 [`pi-ai` 和 `pi-agent-core`](https://github.com/earendil-works/pi) 之上，压缩的代码改编自 pi-coding-agent。适配器接口、事件溯源和去重、回放测试的做法，参考了 [T3 Code](https://github.com/pingdotgg/t3code) 的源码。

OpenDots 与 OpenAI、Anthropic 没有关联。Codex、Claude 等名称是各自所有者的商标。
