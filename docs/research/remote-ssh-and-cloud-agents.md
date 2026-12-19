# 远程服务器（SSH）和厂商云端的项目：调研结论

2026-11-28 调研。代码按 main `738e2696c299`，Codex 按 `rust-v0.169.0`。只是调研，**没排期**，见 D-342。动手前，下面的代码位置和外部事实都要重新核对一遍。

## 1. 问题

OpenDots 装在你自己的电脑上不动，能不能用它去操作两类项目：

- **SSH 远程服务器上的项目**：代码、构建环境都在服务器上。云主机、Codespaces 也属于这一类：Codespaces 用 `gh codespace ssh --config` 生成 ssh 配置，前提是镜像里装了 sshd。
- **厂商云端的项目**：Codex 云任务、Claude Code 云会话。代码在厂商的云 VM 里跑，我们管不到那台机器。

**结论**：两类都能做，但做法完全不同。

- **SSH 服务器**：机器归你，可以在上面装一个助手、由它管进程，做出来能和本机项目差不多。
- **厂商云端**：只能做成一种新的 Agent 类型，派活、等结果、取回改动。

## 2. SSH 远程服务器

### 2.1 用起来的样子

1. 在设置里添加机器，填 `~/.ssh/config` 里的别名。
   - OpenDots 用你自己的 ssh 客户端和 ssh-agent，不存私钥，不问口令（`BatchMode=yes`）。
   - 主机指纹由你确认（`StrictHostKeyChecking=yes`）。
2. 第一次连接时，在服务器上装一个小助手，比如 `~/.opendots-remote/<版本>/`，并检测服务器上的 codex、claude、git 版本。git 要 2.38 以上。
3. 登记项目时，选机器，再填服务器上的路径。
4. Dot 照常派活。

### 2.2 哪些在哪里跑

| 在服务器上 | 留在本机 |
| --- | --- |
| Agent 进程：Codex、Claude runner、ACP | Dot、事件库、记忆、预算 |
| worktree、检查点提交、合并、冲突预检（平台 git） | 密钥库；真 API 密钥不出本机，远端只拿每代进程的短期令牌 |
| 项目检查、工作区初始化 | 网页、审批、收件箱 |
| Dot 读文件、网页看 diff：经助手去读 | |

### 2.3 别人怎么做

下面几家都是在远端装一个助手或服务端，一条 SSH 连接复用，不开网络端口：

- VS Code Remote-SSH：VS Code Server；
- Zed：headless server；
- JetBrains Gateway；
- Claude 桌面版的 SSH 会话：`~/.claude/remote/`，经权限 600 的 Unix socket；
- Codex：`codex app-server daemon`，源码里写着 "for SSH-driven use"，标为实验性；
- T3 Code：`~/.t3/runtime`。

Claude 桌面版和 Codex 在断线以后，远端的任务照样跑。

### 2.4 为什么不能只在命令前加 `ssh`

D-138 的保证是：本机确认整棵进程树都没了，才释放写锁，见 `packages/server/src/process/manager.ts` 的 ensureGone。

只在命令前加 `ssh -T` 的话，有三个问题：
- 本机的 cgroup 或 Job 只管得住 ssh 客户端；
- 不分配 pty 时，结束客户端也不保证远端收到 SIGHUP；
- Linux 包装进程经 fd 3 上报 cgroup，这条通道过不了 ssh（`process/linux.ts`）。

结果是残留进程的老问题原样回来。所以远端的进程树必须由远端的助手来管。

### 2.5 要改的地方

- **进程层**：
  - 现在只有一个按本机平台选定的后端（`process/manager.ts:67-80`），`SpawnSpec` 里也没有机器字段（`contracts/src/driver.ts:242-251`）。
  - 要改成按机器分派。远端的进程树由助手照 odjob 的握手协议来管：远端 systemd scope、委派的 cgroup，或者 setsid 加进程组。
  - 重启后的清理要按机器分开做，机器重新连上时还要补做一次。
- **连回本机**：
  - 汇报用的 MCP 服务和模型接口代理只听本机的 127.0.0.1，见 `mcp/report-server.ts` 和 supervisor 里的代理令牌。
  - 要经助手的连接转回本机，不开反向端口。转发的目标在本机这边固定死，只放行 `/mcp` 和 `/p/<条目>`，不放同一个监听上的 `/dot-mcp`，也绝不接到主 HTTP 端口。
- **按远端重算**：
  - 拒绝读取的路径：要挡远端的 `~/.ssh`、远端 CODEX_HOME 里的 `auth.json`、远端助手目录；
  - 环境变量：经 stdin 交给助手，不进 argv；
  - 私有目录，以及 Claude、dsh 的状态目录；
  - 程序路径：在远端解析。
- **git 和工作区**：
  - server 里约 61 个正式文件直接用 `node:fs`，其中 `git/`、`workspace/` 下有 10 个。
  - 另外还有 `workflows/artifact*.ts`、`info/local/*`；项目判重按 `rootPath`（`core/handlers/project.ts:143`），要改成按"机器加路径"。
  - 这块最容易漏，漏掉的地方会悄悄在本机路径上操作。
- **契约**：
  - 新增 Machine 实体，Project 加 `machineId`，空值表示本机；
  - 电脑任务（`executionKind: host`）加一个可选的机器。
- **网页**：机器管理、主机指纹、助手的安装和版本。

### 2.6 要先定的设计

- **断线以后 Agent 怎么办**：
  - 继续跑：笔记本合盖、断网都不影响，这是用远程服务器的主要好处。代价是助手要先存着输出，重连后补发，状态机也要能处理"连不上但还在跑"。
  - 断线就停：简单，但长任务一合盖就失败。
  - 建议一开始就按"继续跑"来设计。
- **连接复用**：Windows 自带的 OpenSSH 不支持 ControlMaster，所以助手要做成常驻、一条连接复用到底的程序，不能每起一个进程就开一条 ssh。
- **能借用 Codex 自己的东西吗**：
  - `codex app-server daemon/proxy`；
  - 实验性的 `exec-server`：有远端进程和文件的 JSON-RPC 接口；0.169.0 里远端命令的沙箱已经改在执行端准备（openai/codex#60663）。
  - 能借用的话，Codex 这一路能省一些，但它们都是实验性的，协议还会变。

### 2.7 安全

- **ssh 命令注入**：ssh 会把参数拼成一个字符串交给远端 shell 重新解析。所以：
  - 远端命令只用固定字符串，所有参数经 stdin 的 JSON 传；
  - 校验别名格式，不能以 `-` 开头；
  - 加上 `ForwardAgent=no`、`ClearAllForwardings=yes`、`PermitLocalCommand=no`。
- **谁能登记机器**：别名决定了在沙箱外跑什么程序（比如 ProxyCommand），所以照 D-293 处理，只能你在网页上登记，Dot 和管理档令牌都不能改。
- **远端不可信**：远端对本机来说是不可信的一方。助手的回复要限制大小和格式，它说的"已经杀干净"也不能全信，也不接受远端指定的本机路径。
- **远端条目不许关代理**：真密钥不进远端的环境变量，这是对 D-269 的加强。
- **多用户的服务器**：TCP 回环挡不住同机的别的用户。要么只支持单用户服务器，要么先做 D-334 的按来源隔离。
- **登录**：Codex 用服务器上 CODEX_HOME 里的登录；Claude 的订阅登录也要在服务器上另外做。

### 2.8 规模和风险

- **规模**：至少一个完整里程碑，比 M6 大。实测之后才能估准。
- **最大的风险**：
  - 断线、助手被杀、服务器重启时，远端进程的清理对不对；
  - git 和工作区层的本机 fs 调用漏没漏。

## 3. 厂商云端 Agent

### 3.1 流程

1. Dot 照常建任务单，派一个"云端 Agent"条目。它仍是普通的项目任务，有本机工作区，执行目标还是 `workspace`。
2. OpenDots 调本机的 `codex cloud exec` 或 `claude --cloud` 交任务，把任务号存下来，重启后还能接着查。
3. 定时查状态。
4. 做完以后取回改动，在本机工作区里落成检查点提交：Codex 取 diff，Claude 取它推上去的分支。
5. 之后改动范围检查、项目检查、合并，都照现在的流程在本机做。

### 3.2 两家的差异

| | Codex 云任务（`codex cloud`） | Claude 云会话 |
| --- | --- | --- |
| 起任务 | `exec --env <环境> [--branch] [--attempts 1-4]`，打印的是任务网址；环境号只能从网页上抄 | `claude --cloud "任务"` |
| 追加消息 | 不行 | `claude -p "消息" --cloud <会话>` |
| 查进度 | `status` 没有 JSON 输出，不是 READY 就以 1 退出；`list --json` 一页最多 20 条，用 cursor 翻页 | 待核实 |
| 取消 | 没有取消子命令 | 待核实 |
| 结果 | `diff`、`apply`（统一 diff） | 推分支或建 PR；`--teleport` 拉回本地 |
| 代码从哪来 | GitHub 上已经推过的分支 | GitHub 上的分支；没有远端时打包上传本地仓库，上限 100 MB |
| 登录 | 本机 codex 的 ChatGPT 登录 | 本机 claude 的登录 |
| 状态 | 整个子命令标着实验性 | 官方功能 |

来源：
- `codex-rs/cloud-tasks/src/cli.rs`（rust-v0.169.0）
- https://code.claude.com/docs/en/claude-code-on-the-web.md

### 3.3 做不到的

- 审批、提问、实时输出、Codex 那边的插话，都没有；
- 拿不到用量，预算只能记成"未知"；
- OpenDots 的沙箱和拒绝读取对它不起作用；
- 代码和任务简报会发到厂商的云上。

所以每次派活都要你批准，按"完全访问加联网"处理。

### 3.4 实现时要避开的

- **短命命令的登记方式**：`codex cloud exec`、`status` 这些跑完就退出的命令，不能用 owner 为 agent 的方式起。否则 `process.exited` 会走到 onUnexpectedExit，这一轮被判失败（`core/src/handlers/lifecycle.ts` 的 onUnexpectedExit）。要用 runtime 的方式起，照 `runtimes/probe-spawn.ts` 的做法。
- **写锁档位**：不能拿 `full_access` 当它的档位，否则 `agentHostWriteMode` 会给独占的写入租约，它跑多久，本机写业务文件的 Agent 就被挡多久（`packages/core/src/host-write.ts`）。审批用的档位和租约用的档位要拆开。
- **工作目录**：cwd 放在私有临时目录里，不放在 worktree 里，因为它会写 error.log。
- **取回的改动按不可信内容处理**：用加固过的 git 参数 apply，关掉 hooks；fetch 外来对象时开 fsckObjects。
- **汇报**：不支持 MCP，退回"按格式写最后一条回复"，再按 D-137 自动追问。

### 3.5 规模和风险

- **规模**：中等。先做 Codex 一家；Claude 能力不同，单独估。
- **风险**：
  - Codex 的 `cloud` 子命令是实验性的，输出格式可能会变，而且不能取消，停不下来还会接着花额度。
  - 用你的 Claude 订阅让程序驱动 `claude --cloud`，条款上行不行要先看清楚（D-149）。

## 4. 不建议的做法

- **用 sshfs、Mutagen 同步文件**：构建和测试要远端的环境；Mutagen 官方也不建议同步 `.git`。
- **在 Windows 版里把项目登记成 `\\wsl.localhost\…` 之类的网络路径**：慢，文件监听也会失效。
- **把网页、或者 `codex app-server` 的 ws 端口直接开到网络上。**
- **本机镜像加推拉分支**：工作量不比 SSH 方案小，还多了两份副本对不齐的问题。
- **每台机器装一个 OpenDots，再把它们连起来**：远端 Dot 会把本机 Dot 转过去的话当成"你说的"（D-293、D-177），等于开了一个绕过审批的口子。要做也得换一种消息来源。

## 5. 碰到的已定决定

- **D-05**："Agent 在本机执行"：要改成"Agent 在你控制的机器上执行，Dot、事件库和密钥留在本机"。云端 Agent 要算一个例外。
- **D-132**：worktree 放在数据目录下：远端项目的 worktree 要放到远端。
- **D-77、D-88**："远程访问以后再做"：要写明远程执行不等于远程访问网页，D-77 不变。
- **D-138、D-151**：清理语义要扩展到远端；断线以后继续跑，要另写一条决定。
- **D-269**：远端条目不许关代理。
- **D-293**：机器只能你在网页上登记。

这些都要你点头才能改。

## 6. 动手时第一步：实测

实测不调模型。要碰远端的 `~/.codex` 之前先问用户。

1. `ssh -T` 不分配 pty 时，结束客户端，远端的 app-server 和它在沙箱里跑的命令会怎样。
2. 助手原型的 run、kill、status：分别试 systemd `--user` scope 加 linger、委派的 cgroup、setsid 加进程组。
3. 经 ssh 的 stdio 跑 `codex app-server`：只做 initialize，不开轮次。
4. `codex app-server daemon/proxy` 和 `exec-server` 能借用多少。
5. 转发后的 Host 校验能不能过，见 report-server、proxy。
6. 每条平台 git 走 ssh 的耗时；Windows OpenSSH 没有连接复用时有多慢。
7. 所用版本的 `codex cloud --help`、`list --json` 的字段，以及有没有取消。

实测结论写进 `docs/spikes/`，然后再写规格。
