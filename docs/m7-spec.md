# OpenDots 里程碑 7 细化设计：在 SSH 服务器上做项目

v0.1（草稿），2026-11-29。在 [m1-spec.md](./m1-spec.md) 到 [m6-spec.md](./m6-spec.md)、[projectless-agent-design.md](./projectless-agent-design.md) 和 main `02c6701` 之上，只写增量。调研在 [research/remote-ssh-and-cloud-agents.md](./research/remote-ssh-and-cloud-agents.md)（D-342），那份是按"断线继续跑"写的；这一版按你定的"断线就停"收窄，"继续跑"相关的东西（补发、去重、挂起请求、重启接回、常驻服务、接管别人的连接）全部不做，放进第 22 节的后续计划。

第 19 节是建议新增的决定（D-343 起），第 20 节是要你拍板的问题，都附推荐。你确认之前，正文按推荐写，改动已有决定的地方标"（待你确认，D-3xx）"。标"待实测"的，结论以第 16 节的实测为准，实测推翻了就改这里。

修订记录：

- v0.1（2026-11-29）：初稿。事实来源：D-342 的调研、按代码逐处核对的改动清单（交接 `m7-ssh-code-map-2026-11-29.json`，按"断线就停"删掉了"继续跑"那部分）、你 2026-11-29 定的 16 条要求。写进正文的代码位置都在 main `02c6701` 上核对过。

代码位置的写法：S = `packages/server/src`，K = `packages/core/src`，C = `packages/contracts/src`，W = `packages/web/src`，H = 新包 `packages/remote-helper/src`。其他包写全名。

---

## 1. 范围

### 1.1 要做的

一句话：OpenDots 照旧装在你电脑上，你登记一台能用 SSH 密钥登录的 Linux 服务器，就能把服务器上的项目交给 Agent 做。代码、环境、算力都在服务器上，Dot、事件库、记忆、密钥都留在本机。

1. **登记机器**：在网页上填 ssh 别名，核对主机指纹，确认"这台服务器只有你一个人用"。
2. **连接**：每台机器一条 ssh 连接。连上时把一个临时助手传过去跑起来，助手随连接活、随连接死，服务器上不装 OpenDots、不留常驻进程。
3. **登记项目**：两种来源。服务器上已有的 git 仓库，填路径登记；或者让 OpenDots 在服务器上 clone（用服务器自己的 git 凭据）。
4. **派活**：Codex、Claude 两种执行器在服务器上跑，用服务器上装的程序和服务器上的登录。worktree、检查点、项目检查、合并都在服务器上做。
5. **Dot 读文件**：Dot 的 `workspace_read`、`doc_diff` 经助手读服务器上的工作区。
6. **服务器上的电脑任务**：`executionKind: host` 的任务可以指定一台机器，权限和审批照本机的电脑任务。
7. **断线就停**：断线时助手杀掉它起的所有进程后退出；本机把这台机器上的 Agent 标成"连接断了，停了"，告诉 Dot，不自动重派。写锁等重连后确认进程都没了再放。
8. **检测缺什么**：Node、git、codex、claude、bubblewrap 缺了或版本不够，网页给出在服务器上要跑的命令。
9. **代理**：机器设置里填了代理就用，没填就用服务器自己环境里的。
10. **两边的电脑**：你的电脑是 Linux 或 Windows，两边都要验收；服务器只支持 Linux。

### 1.2 不做的，以及临时怎么处理

| 不做的功能 | 属于哪一步 | 怎么处理 |
| --- | --- | --- |
| 断线后 Agent 继续跑、重连接回、补发输出、审批跨断线保留 | 后续计划（第 22 节），前提是服务器上装了 OpenDots | 断线就停，重连后由 Dot 决定要不要接着做 |
| 在服务器上装 OpenDots、常驻服务、开机自启 | 同上 | 只传临时助手，随连接退出 |
| ACP 执行器（dsh 等）在服务器上跑 | 后续 | 远端只有 Codex、Claude 两种条目；选 ACP 条目派到远端项目直接拒绝 |
| 厂商云端 Agent（Codex 云任务、Claude 云会话） | 照 D-342 继续搁置 | 不动 |
| 多用户服务器 | 后续（要按来源隔离，类似 D-334 的问题） | 登记时要你确认只有你一个人用；网页写明为什么 |
| 随包带 Node 传到服务器 | 后续 | 服务器上要你自己装 Node，网页给命令 |
| 服务器是 macOS、Windows | 后续 | 登记时探测到不是 Linux 就拒绝 |
| Dot 的大脑跑在服务器上 | 不做 | Dot 只能用本机条目，远端条目选不了 |
| 信息搜集的本地读取模式读服务器上的项目 | 后续（第 20 节第 3 题） | core 拒绝，提示改用 Dot 的 `workspace_read` |
| 工作流（D-341 设计→实现）用在服务器项目上 | 待你定（第 20 节第 4 题） | 推荐第一版拒绝 |
| 网页直接打开服务器上的终端、编辑器 | 不做 | 网页只给要你自己 ssh 上去跑的命令 |
| 把服务器项目搬到本机、或反过来 | 不做 | 项目的机器登记后不能改 |
| ssh 密码登录、带口令的密钥、交互式两步验证 | 不做 | 只用 `BatchMode=yes`，要密钥登录、不问口令（用 ssh-agent 也行） |
| 共享你 `~/.ssh/config` 里的 ControlMaster 连接 | 不做 | 显式 `ControlPath=none`，每台机器自己一条连接 |

---

## 2. 用起来的样子

### 2.1 登记机器

1. 设置 → 机器 → 添加。填：名字（比如 `gpu1`）、ssh 别名（`~/.ssh/config` 里的 Host，或者 `user@host`）、端口（可选）。
2. 勾选"这台服务器只有我一个人用"。不勾不能添加。旁边写明原因：同一台服务器上的其他用户能连到助手在 127.0.0.1 上开的端口、看到进程列表；多用户以后再做。
3. 点"添加"后，OpenDots 用一个不登录的 ssh 去拿主机指纹（2.2）。

OpenDots 自己不读你的 `~/.ssh`。别名、跳板机、密钥都由 ssh 程序按你的配置去解析。

### 2.2 主机指纹

1. 网页显示拿到的指纹（`SHA256:...`，每种密钥一行）。
2. 下面给一条命令，让你在服务器上自己核对：`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`。
3. 你点"指纹对得上"，指纹才存进 OpenDots 自己的 `known_hosts`（`<数据目录>/remote/known_hosts`），以后每次连接都 `StrictHostKeyChecking=yes`。
4. 以后指纹变了：连接被拒，机器显示"主机指纹变了"，给出新旧指纹，要你重新确认；确认之前不会连。

### 2.3 第一次连接和检测

1. 指纹确认后自动连一次。先跑探测（3.5），网页显示检测结果表：

| 项 | 要求 | 结果举例 |
| --- | --- | --- |
| 系统 | Linux x64 或 arm64 | Ubuntu 24.04 x64，glibc |
| Node | ≥ 22（待实测，第 20 节第 6 题） | 没找到 → 给安装命令 |
| git | ≥ 2.38 | 2.34 → 给升级命令 |
| codex | 照本机的版本要求 | 已装 0.x，已登录 / 没登录 |
| claude | ≥ 2.1.261（m4-spec 5.10），或者用 SDK 自带的 | 没装 → 给安装命令，或者点"让服务器装 SDK"时连自带的一起装 |
| Claude Agent SDK | 服务器自己从 npm 装的 0.3.326（8.2） | 没装 → 点"让服务器装 SDK" |
| 沙箱 | `codex sandbox` 探测通过 | 没过 → 这台机器的 Codex 只能完全访问（8.3） |
| 进程隔离 | systemd 用户 scope / 委派 cgroup / 进程组 | 进程组 → 黄色提示 |
| 代理 | 机器设置里的，或服务器环境里的 | 用服务器的 `HTTPS_PROXY=...`（打码） |

2. 缺的每一项后面给一条在服务器上要跑的命令，你复制过去自己跑。OpenDots 不替你 sudo、不替你装系统软件。
3. 程序找不到但你确实装了（比如 nvm 装的 Node 不在非交互 shell 的 PATH 里）：机器设置里可以直接填绝对路径。
4. 登录：codex、claude 怎么登录由你在服务器上管，OpenDots 只检测能不能用。推荐用 CC Switch 统一管理（文档只写这一句和链接，具体做法以它自己的文档为准）。

### 2.4 登记项目

项目 → 新建，多了"在哪台机器上"：

- **本机**：和现在一样。
- **服务器上已有的目录**：选机器，填服务器上的绝对路径。助手在服务器上 `realpath`、确认是 git 仓库、读默认分支，规范化后的路径才拿去判重。机器没连上时不能登记。
- **在服务器上 clone**：选机器，填仓库地址和目标目录（第 10 节）。clone 用服务器自己的 git 凭据，进度显示在网页上，完成后自动登记成项目。

### 2.5 派活

和本机一样：你或 Dot 在服务器项目上建工作区、派 Agent。不同的地方：

- 执行器条目自动换成这台机器的（8.1）：Dot 没指定条目，或者指定的是本机内置条目（Codex、Claude），就按种类换成"Codex@gpu1""Claude@gpu1"；指定了别的本机条目，拒绝并列出这台机器上能用的。
- Agent 列表、详情页显示"在 gpu1 上"。
- 机器没连上时，Agent 排队，原因写"等机器 gpu1 连上"。

### 2.6 断线时你看到什么

1. 网页顶部横幅："和服务器 gpu1 的连接断了（原因）。上面的 3 个 Agent 已停下。"
2. 每个 Agent 状态变成"失败"，原因写："和服务器 gpu1 的连接断了，Agent 已停下。服务器上的进程要等重新连上后才能确认已清掉，这之前工作区的写锁不放。"
3. 管这些 Agent 的 Dot 收到同样内容的消息（照进程意外退出的投递，4.6）。Dot 不会自动重派。
4. 机器页显示"有 N 个进程没确认清掉"，和一个按钮"放弃这台机器上的进程"（4.5）。
5. 有系统通知（M6 托盘的气泡，或网页通知），分类是"机器连接"。

### 2.7 重连后

1. OpenDots 在后台按退避自动重连（4.7）。也可以在机器页点"连接"。
2. 新助手先清掉上一次留下的进程，逐个确认没了，报回本机。
3. 本机把这些进程记成已退出，写锁放开。
4. 每个 Dot 收到一条："已重新连上服务器 gpu1，确认 Agent X、Y 的进程都已清掉，写锁已放开。要不要接着做由你决定：给它发消息，就会在原来的会话上接着跑。"
5. 确认不了的（比如进程杀不掉）留着，机器页照旧显示，写锁照旧不放。

### 2.8 OpenDots 重启、关机

- 关闭时：连着的机器先让助手结束所有进程，最多等 10 秒，然后断开。断开本身也会让助手清掉剩下的。
- 崩溃或被强杀：ssh 子进程随之退出，服务器那头读到 EOF，助手清掉进程。
- 重启后：本机照现在的重启对账处理本机 Agent。服务器上的 Agent 照样标成已中断；它们的进程记录不在启动时确认（不等网络），等这台机器连上、助手报回后再确认，确认之前写锁不放。

---

## 3. 架构

### 3.1 什么在哪跑

| 东西 | 在哪 |
| --- | --- |
| Dot（API、Codex、Claude 三种大脑）、事件库、读模型、记忆、密钥、模型代理 `/p/`、网页 | 本机，不变 |
| 连接管理（每台机器一个 ssh 子进程） | 本机，新 |
| 临时助手 | 服务器，随连接 |
| `codex app-server`、`claude-runner` 加 claude CLI | 服务器，由助手起 |
| 平台 git、项目检查、初始化命令、clone、Claude SDK 安装 | 服务器，由助手起 |
| 汇报 MCP 服务 | 本机；服务器上只有助手开的转发端口（第 5 节） |
| Dot 读工作区、电脑任务的环境视图 | 在服务器上读，结果回本机 |
| 大块内容（检查的完整输出、超长条目输出、汇报全文） | 本机 `outputs/`、`reports/`（D-129、D-145 不变） |

### 3.2 本机：连接管理和按机器分派

新目录 `S/remote/`：

| 文件 | 干什么 |
| --- | --- |
| `S/remote/ssh.ts` | 拼 ssh 命令行（14.1），校验别名，ssh 的环境变量白名单 |
| `S/remote/bootstrap.ts` | 探测脚本、安装脚本、`run.sh` 的固定文字；扫 stdout 找握手行 |
| `S/remote/connection.ts` | `MachineConnection`：一台机器一条；连接、握手、心跳、断开、退避重连，发 `machine.link` |
| `S/remote/mux.ts` | 本机这一端的帧编解码和多路复用（协议定义在 H，两边共用） |
| `S/remote/backend.ts` | `RemoteBackend`：实现 `ProcessManager`，`spawn` 经助手 |
| `S/remote/exec.ts` | `RemoteExec`：实现 git 的 `Exec` 接口，经助手 |
| `S/remote/host.ts` | 远端的 `Host`（3.3 的端口） |
| `S/remote/registry.ts` | `machines.get(id)`：拿连接、拿这台机器的 Git、驱动、沙箱上下文 |
| `S/remote/errors.ts` | `MachineUnavailableError`（执行器认它，4.8） |

按机器分派的地方，一律收必填的机器参数，没有默认值：

| 现在 | 改成 | 位置 |
| --- | --- | --- |
| 全进程一个 `new Git(...)` | `gitFor(machineId)` | S/app.ts:516 |
| `selectBackend` 只看本机平台 | 本机后端不变；`SpawnSpec.machine` 是远端就走 `RemoteBackend` | S/process/manager.ts:67-82 |
| 一份 Codex 驱动 | `driverFor(runtimeId, machineId)` | S/app.ts 约 589，S/agents/supervisor.ts:282-283 |
| 一份拒绝读取清单 | `denyReadFor(machineId)` | S/app.ts:746-749，S/agents/supervisor.ts 约 306 |
| MCP 地址一个 | `mcp.urlFor(target)` | S/mcp/report-server.ts:107，supervisor.ts 约 310 |
| `workspaceReadFor`、`docDiffFor`、`probeProjectDir` 用本机 git | 按 `machineOf(ws)` 分派，失败就拒绝 | S/runtime/workspace-io.ts:18-53 |
| 动作共用一个 git、一个 paths、`sandbox()` | `gitFor(m)`、`machinePaths(m)`、`sandbox(m)` | S/effects/registry.ts:79-299 |

`machineOf(ws)`：工作区 → 项目 → `machineId`。项目找不到、机器记录不在，都抛错，绝不回落本机。

### 3.3 Host 端口（防止悄悄在本机路径上操作）

新目录 `S/host/`：

- `S/host/api.ts`：`Host = { platform, pathApi, exec, fs, dirs }`。`fs` 只有平台要用的几个操作（`realpath`、`statBatch`、`mkdirp`、`removeManaged`、`writeManaged`、`readDoc` 等），远端的每个对应助手的一个操作（3.6 的表）。
- `S/host/local.ts`：本机实现，包现有代码。
- `S/remote/host.ts`：远端实现，经助手。

`S/git/`、`S/workspace/`、`S/runtime/stale-locks.ts` 里处理工作区的代码改成收 `Host`，路径用 `host.pathApi`（远端是 `path.posix`）。本机代码路径行为不变。防漏测试见 12.4。

### 3.4 服务器上的文件布局

全部放在 `~/.opendots-remote/` 下（第 20 节第 14 题），目录 0700：

```
~/.opendots-remote/
  run.sh                          主连接的固定入口（3.5）
  bin/<助手版本>/helper.mjs        助手（按内容哈希命名，留最近两版）
  bin/<助手版本>/claude-runner.mjs
  claude-sdk/<SDK 版本>/           服务器上 npm 装的 SDK（8.2）
  clients/<实例编号>/
    node                          指向你选的 node 的符号链接
    instance.json                 实例编号、机器身份、第一次连上的时间（4.4 核对用）
    helper.lock  helper.pid       单实例锁（4.4）
    runs/<进程编号>.json           运行记录（4.2）
    worktrees/<项目编号>/<工作区编号>/
    host-work/<短哈希>/env-N/{work,output,tmp}
    tmp/agents/<名字>/  tmp/runs/<作业>/
    empty-hooks/                  平台 git 的 core.hooksPath
```

- **实例编号**：本机随机生成，存在 `platform_state` 里，搬数据目录不变。开发版和正式版是两个实例，互不清理。
- 删机器时不删服务器上的 `clients/<实例编号>/`（第 20 节第 9 题），网页写出路径和手动删的命令。

### 3.5 临时助手怎么传过去、用什么跑

**用什么跑：** 服务器上的 Node。助手和 claude-runner 都是 Node 程序，打成单文件 `.mjs`。

- 找 Node 的顺序：机器设置里填的路径 → 非交互 shell 的 PATH → `$SHELL -lc` 的 PATH → `$SHELL -ic` 的 PATH（10 秒超时，stdin 接 `/dev/null`）→ 几个常见目录（`~/.nvm/versions/node/*/bin`、`~/.local/bin`、`/usr/local/bin`）。哪种 shell 能找到，待实测（X4）。
- 最低版本 22（待实测 X2，第 20 节第 6 题）。
- **没有 Node：** 不能连。机器页显示"服务器上没有 Node 22 以上"，给安装命令（发行版自带的通常太旧，给 nvm 或 NodeSource 的做法，具体文字 C1 块按当时的官方文档写、实测时核对）。第一版不把本机的 Node 传过去（1.2）。

**两种 ssh 连接，远端命令都是固定的字符串，参数全经 stdin（待你确认，D-344）：**

1. **探测、安装连接**（短命）：远端命令 `sh -s`。stdin 是 OpenDots 内置的一段 POSIX sh 脚本。
   - 探测：收集事实（系统、架构、libc、uid、home、`$SHELL`、boot id、`/etc/machine-id` 的哈希、各程序的路径和版本、bubblewrap、systemd 用户实例、cgroup v2、磁盘余量、代理变量名），以 `OPENDOTS-PROBE/1 <随机数>` 开头的一行 JSON 输出。
   - 安装：只在 `bin/<助手版本>/` 不存在时跑。脚本里用 base64 的 here-doc 带上 `helper.mjs`、`claude-runner.mjs`、`run.sh`，`base64 -d` 写临时文件，`sha256sum` 核对，`mv` 换位置。`clients/<实例编号>/node` 链接每次探测都按选中的 Node 重建（`ln -sfn`）。here-doc 带 2～3 MB 行不行，待实测（X1）。
2. **主连接**（长命）：远端命令 `sh .opendots-remote/run.sh`（sshd 在 home 下启动，待实测 X1）。
   - `run.sh` 用 `IFS= read -r` 读 stdin 的第一行 `OPENDOTS-START/1 <实例编号> <助手版本> <随机数>`，三个字段都用 `case` 核对只含十六进制，然后 `exec clients/<实例编号>/node bin/<助手版本>/helper.mjs`。`read` 从管道逐字节读，不会多吃后面的帧（待实测 X1，dash 和 bash）。
   - 助手先输出一行 `OPENDOTS-HELPER/1 <随机数>`，之后 stdout 全是帧。本机只在前 64 KiB 里找这一行，前面的输出（shell 启动文件打印的东西）记日志后丢掉。
   - 握手（`HELLO`）由本机先发：实例编号、协议版本、限额、机器设置（代理、路径）。助手回：boot id、身份（machine-id 哈希、uid）、进程隔离方式、转发端口、上次留下的进程的清理结果（4.4）。

**传过去的东西：** 打包版直接用 `app/remote-helper.mjs` 和 `app/claude-runner.mjs`（S/runtime/layout.ts:118 一起加）。开发版由 `pnpm -F @opendots/remote-helper build` 打出单文件，testkit 的全局准备阶段打一次。上传前扫一遍，确认没混进 Claude Agent SDK（照 M6 的模块清单扫描）。

**助手的代码从哪来：** H 是新包。进程隔离直接复用 `S/process/linux.ts`、`cgroup.ts`、`pgroup.ts`、`proctable.ts`，读文件复用 `S/workspace/read.ts` 和 `S/info/local/fsguard.ts` 的做法，经 server 包的 `exports` 子路径引用、一起打进单文件，不复制代码。

### 3.6 协议

一条 ssh 的 stdin/stdout 上多路复用。

**帧：** `[u32 长度][u8 类型][u32 通道][内容]`，大端。

| 类型 | 通道 | 内容 | 方向 |
| --- | --- | --- | --- |
| `HELLO` | 0 | JSON | 两边各一次 |
| `REQ` | 0 | JSON `{id, op, params}` | 只有本机发 |
| `RES` | 0 | JSON `{id, ok, result}` 或 `{id, ok:false, error:{code, message}}` | 助手回 |
| `EVT` | 0 | JSON `{event, ...}`（进程退出、clone 进度等） | 助手发 |
| `OPEN` | 新通道 | JSON `{kind:"ingress"}` | 助手发（第 5 节） |
| `DATA` | ≥1 | 字节 | 两边 |
| `WIN` | ≥1 | u32，追加的额度 | 两边 |
| `END` | ≥1 | 空，半关闭 | 两边 |
| `RST` | ≥1 | JSON `{reason}` | 两边 |
| `PING` / `PONG` | 0 | 8 字节 | 本机发 `PING` |

- **请求编号：** 本机在每条连接上从 1 递增分配。助手的 `RES` 必须对上一个没回的编号，对不上按协议错误断开。助手从不发 `REQ`。
- **通道编号：** 本机分配奇数（进程的 stdin/stdout/stderr，在 `proc.spawn` 的参数里给），助手分配偶数（转发进来的连接）。
- **流量控制：** 每个通道初始额度 256 KiB，发的字节不能超过对方给的额度。助手只在有额度时读子进程的 stdout，所以本机读得慢，子进程会被管道背压拖慢，不会撑爆内存。
- **上限：** 一帧的 `DATA` ≤ 64 KiB；控制 JSON ≤ 1 MiB；进程通道 ≤ 256 个，转发通道 ≤ 32 个；一条连接的总缓冲 ≤ 32 MiB。超了就按协议错误断开，日志记"服务器发来的数据超限"。
- **校验：** 两边对每条 JSON 用 zod 校验（schema 放在 H，server 引用）。助手是不可信的一方：本机对它的每条回复、事件都校验。
- **心跳：** 本机每 15 秒发 `PING`，45 秒没有 `PONG` 就杀 ssh、记断线。ssh 另设 `ServerAliveInterval=15`、`ServerAliveCountMax=4`。助手 90 秒没收到任何帧就当断线处理（4.3）。数字待实测（X1）。

**助手的操作（`REQ.op`）：**

| op | 用途 | 说明 |
| --- | --- | --- |
| `proc.spawn` / `proc.terminate` / `proc.forget` / `proc.list` | 受管进程 | 第 4 节 |
| `git.run` | 平台 git | 只能跑探测到的 git；参数是数组，不经 shell；带时限、`maxStdout`（8 MiB）、要不要收 `index.lock` 证据 |
| `fs.statBatch` / `fs.realpath` / `fs.list` | 只读 | 批量 lstat，免得一个文件一次往返；`fs.list` 只列一层名字（最多 1000 个），给拒绝读取清单现列 sqlite 用（8.4） |
| `fs.mkdirp` / `fs.removeManaged` / `fs.writeManaged` | 写 | 只许在 `clients/<实例编号>/` 下面；先 `realpath` 再核对 |
| `ws.read` / `ws.docDiff` | Dot 读文件 | 第 7 节 |
| `ws.copyIgnored` / `ws.removeWorktreeDir` / `ws.unlockIndex` | worktree | 第 6 节 |
| `ws.probeProject` | 登记项目 | `realpath`、是不是目录、`rev-parse`、默认分支 |
| `hostEnv.prepare` / `validate` / `clean` / `view` | 电脑任务 | 第 11 节 |
| `project.clone` | clone | 第 10 节，进度走 `EVT` |
| `sandbox.probe` | 沙箱探测 | 8.3 |
| `claude.installSdk` | 装 SDK | 8.2，进度走 `EVT` |
| `facts.refresh` | 重新探测 | |
| `cancel` | 取消一个还没回的请求 | |

---

## 4. 进程

### 4.1 远端进程树怎么管

助手在服务器上照本机 Linux 的选法起进程（复用 S/process/linux.ts 的选择逻辑）：

| 顺序 | 方式 | 条件 | 杀整棵树 |
| --- | --- | --- | --- |
| 1 | `systemd-run --user --scope` | 用户的 systemd 实例在（`loginctl enable-linger` 不要求，连着就有） | 停 scope |
| 2 | 委派给用户的 cgroup v2 子树 | 有 cgroup v2 且有写权限 | `cgroup.kill` |
| 3 | `setsid` + 进程组 | 都没有时 | `kill -KILL -<pgid>` |
| root 登录 | 用系统的 systemd | uid 0 | 停 scope |

- **实例键**：本机用 `instanceKey(dataDir)`（S/process/backend.ts:114，linux.ts:153 用它）。助手里换成用实例编号算，scope 名、cgroup 名都带它，两个实例（开发版、正式版）互不误杀。
- **走到第 3 种**：机器页、检测表给黄色提示"进程组方式：沙箱里的子进程可能逃出进程组，断线时不一定杀得干净"。
- 服务器上哪种能用、`systemd-run --user` 在非登录 ssh 会话里能不能用，待实测（X5）。

### 4.2 运行记录

每起一个进程，助手在 `clients/<实例编号>/runs/<进程编号>.json` 写一份记录，`fsync` 后才回 `proc.spawn` 成功。

| 字段 | 说明 |
| --- | --- |
| `processId` | 本机的进程记录编号 |
| `container` | scope 名、cgroup 路径或 pgid |
| `pid`、`startTime`、`cmdlineHash` | 核对身份用，防 pid 复用 |
| `bootId` | 起进程时的 boot id |
| `kind` | `agent` / `check` / `platform` / `clone` / `probe` |

删记录只有两种时候：

1. 本机已经把这个进程记成退出（`process.exited` 落库），然后发 `proc.forget`。
2. 助手自己确认整棵树没了（4.3、4.4），并且把结果报回了本机。

本机这一端的远端进程记录 `container` 写成 `remote:<机器编号>:<boot id>:<助手里的容器>`（12.4 第 2 条）。

### 4.3 助手断线处理

触发条件，任一个：

- stdin 读到 EOF（ssh 断了、本机进程没了）。
- 90 秒没收到任何帧。
- 收到 SIGHUP 或 SIGTERM。

助手照这个顺序做：

1. 关掉转发端口的监听（第 5 节），不再收新连接。
2. 对每份运行记录杀整棵树（停 scope / `cgroup.kill` / `kill -KILL -<pgid>`）。
3. 最多等 10 秒，逐个确认没了。
4. 确认没了的删记录；没确认的留着。
5. 放开 `helper.lock`，退出。

助手自己被 SIGKILL 时什么都来不及做，记录全留着，下次连上时清（4.4）。stdin EOF 能不能及时读到（sshd 有没有把 EOF 传过去），待实测（X3）。

### 4.4 重连：单实例锁和清理上一次留下的

1. 新助手先拿 `helper.lock`（`flock`）。
   - 拿不到：读 `helper.pid`，核对它的 cmdline 确实是这个实例的助手，发 SIGTERM，等 15 秒，再 SIGKILL，然后再拿锁。
   - 核对对不上（pid 被别的进程用了）：直接删 `helper.pid` 重拿。
2. 拿到锁后，逐份看 `runs/` 里的记录：

| 情况 | 结论 |
| --- | --- |
| `bootId` 和现在不一样（服务器重启过） | 没了 |
| pid 在、`startTime` 和 `cmdlineHash` 都对得上 | 还在 → 杀整棵树，等 10 秒，再看 |
| 容器（scope / cgroup）还在 | 还在 → 停掉，再看 |
| pid 不在、容器也不在，并且身份（machine-id 哈希、uid）、`clients/<实例编号>/instance.json` 都对得上 | 没了 |
| 其他 | 不知道，不当没了 |
| 杀了还在 | 杀不掉 |

3. 结果放在 `HELLO` 的回复里：`{gone: [processId...], stuck: [processId...], unknown: [processId...]}`。确认没了的删记录。
4. 本机只认这台机器上、本机库里状态还是 `running` 的进程记录编号；别的编号记日志后丢掉（助手不可信）。
5. 本机提交 `machine.cleaned{machineId, gone, stuck}`，然后对每个 `gone` 提交 `process.exited`：
   - `terminateReason` 是 `machine_lost`；OpenDots 重启后才连上的，用 `restart_cleanup`（和本机重启对账一样）。
   - 写锁放开；推迟的检查点提交（4.6）这时才跑；`stopping` 的 Agent 走到 `stopped`。
6. 每个受影响 Agent 的 Dot 收到一条消息（2.7 第 4 条那段话）。`stuck`、`unknown` 的照旧留着，写锁照旧不放，机器页显示数量。

### 4.5 放弃进程

机器连不上，或者有杀不掉的，写锁一直不放。网页机器页给按钮"放弃这台机器上的进程"：

- 只有你在网页上能点（`machine.abandon_processes`，D-293 那种只许用户的命令）。Dot、管理员令牌都不能。
- 点之前二次确认，写明风险："服务器上这些进程可能还在跑，还在改工作区。放弃后写锁放开，新的 Agent 可能和它们同时写同一个工作区。"
- 点了之后：这台机器所有 `running` 的进程记录记成退出，`terminateReason` 是 `machine_lost`，说明写"未确认，你放弃了"。服务器那头的运行记录不动，下次连上照 4.4 清；那时清到的编号本机已不是 `running`，丢掉。

删机器要求这台机器上没有 `running` 的进程记录；有就提示先等清掉或者放弃。

### 4.6 断线时本机做什么

连接管理发现断线（ssh 退出、心跳超时、协议错误）后：

1. 提交 `machine.link{machineId, state:"offline", reason, lostProcessIds}`。`lostProcessIds` 是这台机器上本机库里 `running` 的进程记录。
2. core 对这些进程所属的、还在 `running`/`waiting`/`starting` 的 Agent，照 `onUnexpectedExit`（K/handlers/lifecycle.ts:720）处理，原因换成"和服务器 gpu1 的连接断了，Agent 已停下。服务器上的进程要等重新连上后才能确认已清掉，这之前工作区的写锁不放。"
   - 回合记失败，释放挂着的请求，Agent 记失败，`deliverToAgentDot(..., "agent_error", ...)` 告诉 Dot。和进程意外退出完全一样的路径，Dot 已经会处理。
   - `finishing`、`stopping` 的照现有分支走；`stopping` 的要等 4.4 确认后才到 `stopped`。
3. **进程记录不改**，照旧 `running`。这就是写锁不放的原因。
4. **新规则：进程记录占写锁。** 现在 `writeLockFree`（K/handlers/helpers.ts:135）、`workspaceWriteLockHeld`（helpers.ts:143）只看 Agent 状态。加一条：工作区有任何 `running` 的进程记录，写锁就算被占着。本机也适用（本机重启后没确认清掉的进程记录本来就该挡住新写入者，K/handlers/reconcile.ts 的注释已经这么说）。待你确认，D-345（扩展 D-138、D-151）。
5. **检查点提交推迟。** 平台 worktree 的 `checkpoint.commit` 在 `onUnexpectedExit` 里会排队。远端的这个动作在工作区还有没确认的进程记录时，抛 `MachineUnavailableError`（4.8），等 4.4 确认后再跑。不能在别的进程可能还在写的时候拍检查点。
6. 远端的 `ManagedChild.exited`（C/driver.ts:242-251 那组接口）在断线时就结束，带 `lost: true`，驱动和监工能马上收尾；但库里的 `process.exited` 照上面说的，确认后才提交。
7. 调度：`K/schedule.ts:104` 那条"Agent 没加载会话、但有进程在跑 → `host_write_lock`"，对远端换成新排队原因 `machine_unavailable`，网页写"等机器 gpu1 连上"。

不自动重派。Dot 收到消息后自己决定。

### 4.7 退避重连

- 断线后自动重连，间隔 5 秒、15 秒、1 分钟，之后每 5 分钟一次。
- 机器页有"连接"按钮，点了马上试，重置退避。
- 指纹不对、认证失败（ssh 退出码 255 且 stderr 是认证错误）不自动重试，机器页显示原因，等你处理。
- `machine.link` 去抖：状态没变不提交；一分钟内来回切的只记最后一次，避免刷事件。

### 4.8 机器连不上时动作怎么办

`MachineUnavailableError`（S/remote/errors.ts）：

- 执行器（S/executor/executor.ts:292-303 那段重排逻辑）认它：重排，**不算尝试次数**（不会因为断线太久被记失败），`availableAt` 设远一点（10 分钟）。
- 机器连上（`machine.link` 变 `ready`）时调 `executor.wakeMachine(machineId)`，把这台机器的动作的 `availableAt` 提到现在。
- 动作的队列键：现在很多动作用 `"system"`，远端的改成 `machine:<机器编号>`，一台机器卡住不挡别的。
- 机器删了，或者你放弃了它的进程：这台机器上还没做的动作记失败，说明写原因。

### 4.9 写锁什么时候放

| 情况 | 进程记录 | 写锁 |
| --- | --- | --- |
| Agent 正常结束、停止 | 助手报退出，本机照现在提交 `process.exited` | 放 |
| 断线 | 不动 | 不放 |
| 重连，确认清掉 | `machine.cleaned` 后提交 `process.exited` | 放 |
| 重连，杀不掉、不知道 | 不动 | 不放 |
| 你点了放弃 | 记成退出（未确认） | 放 |
| OpenDots 正常关闭 | 助手杀掉、最多等 10 秒，确认的报回、本机提交 | 确认的放，没确认的等下次 |
| OpenDots 崩溃、重启 | 不动，等这台机器连上 | 连上确认后放 |

### 4.10 OpenDots 关闭和重启

- **启动时的清理**：`cleanupLeftovers`（S/app.ts:1116，S/process/manager.ts:268）只处理本机记录。远端记录（`container` 以 `remote:` 开头）跳过，本机后端的 `cleanupRecord`（linux.ts:338、windows.ts:243、pgroup.ts:109）收到远端记录直接抛错（12.4 第 3 条）。
- **重启对账**：`runtime.reconcile` 只把 `cleanedProcessIds` 记成退出（S/app.ts:1278，K/handlers/reconcile.ts）。远端进程不在里面，记录照旧 `running`，写锁照旧不放；Agent 照现在的对账记成已中断。
- **陈旧锁**：`handleStaleLocksOnStart`（S/app.ts:1133）只处理本机项目；远端项目的在这台机器 4.4 确认后跑（6.4）。
- **正常关闭**：`quiesce` 里对每个进程 `terminate(p.id, "restart_cleanup")`（S/app.ts:1389）。远端的经助手杀，然后本机给每条连接发关闭，等最多 10 秒，再关 ssh。

---

## 5. 连回本机（汇报 MCP）

服务器上的 Agent 要调汇报 MCP（`report_progress`、`finish` 等）。只转发这一个路径回本机。

### 5.1 服务器那头

- 助手在 `127.0.0.1` 上开一个随机端口（避开浏览器的禁用端口，用 `isFetchBadPort`，S/proxy/ports.ts:11），端口在 `HELLO` 回复里报给本机。
- 每来一条 TCP 连接，助手发 `OPEN{kind:"ingress"}` 开一个偶数通道，之后两边照通道转字节。
- 转发通道 ≤ 32 个，超了直接关新连接。
- 断线时先关监听（4.3 第 1 步）。

### 5.2 本机这头

- 每台机器一个**不监听**的 `http.Server`。通道来了包成一个双工流，`server.emit("connection", duplex)` 交给它解析 HTTP。
- 只放行请求目标正好是 `/mcp` 或 `/mcp?...` 的请求，交给 `report.handleIngress(req, res, {machineId, remotePort})`。别的一律 404。
- 不挂 `/p/`、不挂 `/dot-mcp`、不碰主 HTTP 端口。不装 `upgrade`、`connect` 的监听。
- 现在 `#handle`（S/mcp/report-server.ts:202）先查挂载再查 `/mcp`。`handleIngress` 不走挂载表，直接走 `/mcp` 的处理。

### 5.3 校验

| 项 | 规则 |
| --- | --- |
| Host | 必须是 `127.0.0.1:<remotePort>` 或 `localhost:<remotePort>`，`remotePort` 是这台机器的转发端口。本机不改写 Host |
| Origin | 带了就拒（和现在 #hostAllowed 那段一样，report-server.ts:198、206） |
| 令牌 | `issueToken`（report-server.ts:159）的绑定多一个 `machineId`。远端令牌只在它那台机器的转发上认；本机监听收到远端令牌拒绝；反过来也拒 |
| 代次 | 照现在：一代进程一个令牌，新的一代作废旧的。只在内存里，不持久化（断线就停，不用接回） |

### 5.4 地址

- `mcp.urlFor(target)`：本机目标给 `http://127.0.0.1:<本机端口>/mcp`；远端目标给 `http://127.0.0.1:<remotePort>/mcp`。
- 远端 Agent 的环境里 `NO_PROXY`、`no_proxy` 强制带 `127.0.0.1,localhost,::1`（第 9 节），免得服务器的代理把 127.0.0.1 也代走。Codex、Claude 的 HTTP 客户端认不认 `NO_PROXY`、发的 Host 是不是带端口，待实测（X7）。
- 主密钥没解锁前（M6 的启动第 6 步）不连任何机器，也就没有转发。

### 5.5 测试

路径矩阵：转发上 `/mcp` 通；`/p/...`、`/dot-mcp`、`/`、`/mcp/../p/`、`//mcp`、绝对 URL 形式的目标、`CONNECT`、`Upgrade: websocket` 全拒；本机令牌在转发上拒；远端令牌在本机监听上拒；别的机器的令牌拒。

---

## 6. git、worktree 和检查

### 6.1 远端的 git

- `Host` 端口（3.3）加 `gitFor(machineId)`。远端的 `Git` 的 `exec`（S/git/exec.ts 的 `Exec` 接口）换成 `RemoteExec`，经 `git.run`。
- `binary` 是探测到的 git 绝对路径；`hooksDir` 是服务器上的 `clients/<实例编号>/empty-hooks/`（`hardeningArgs`，S/git/git.ts:123）。
- `minimalGitEnv`（S/git/git.ts:104）现在用 `process.platform` 和本机 `path`。改成 `minimalGitEnv(env, cwd, pathApi, platform)`，远端传 `path.posix`、`"linux"`，`env` 是服务器的事实（3.5 的探测结果，不是本机的 `process.env`）。
- git < 2.38：登记项目时拒绝（第 20 节第 5 题），给升级命令。
- 文件系统操作：`S/git/locks.ts`（`stampOf`、`findIndexLock`、`gitDirOf`）、`S/git/checkpoint.ts`（`lstat`）、`S/workspace/copy.ts` 现在直接用 `node:fs`，改成走 `host.fs`。检查点里的 lstat 用 `fs.statBatch`，一批一次往返。

### 6.2 worktree 放哪

- 本机照旧。远端放 `~/.opendots-remote/clients/<实例编号>/worktrees/<项目编号>/<工作区编号>/`（补充 D-132，待你确认，D-351）。
- 建：`git worktree add` 经 `git.run`，路径由本机算好（`path.posix`），助手核对在 `clients/<实例编号>/worktrees/` 下面。
- 删：`ws.removeWorktreeDir`，只许删这个目录下面的、并且确实是这个项目的 worktree（`git worktree list` 里有，或者 `.git` 文件指回这个项目）。
- 复制被忽略的文件（`copyIgnoredFiles`，S/workspace/copy.ts:45）：`ws.copyIgnored{projectRoot, worktreePath, patterns}`，在服务器上做，不经本机。

### 6.3 陈旧锁（D-174）

- 判断规则不变：有 `index.lock` 时，看有没有平台 git 或 Agent 进程可能还拿着它。
- 远端的证据在服务器上：助手跑 `git.run` 时自己记 `index.lock` 的 stamp，清理时按 D-174 的规则在服务器上判断（`ws.unlockIndex`）。本机只发请求、收结果。
- 时间用服务器的时间，不拿本机时间和服务器文件的 mtime 比。

### 6.4 启动时的陈旧锁

`handleStaleLocksOnStart`（S/app.ts:1133）照旧处理本机项目。远端项目的在这台机器每次连上、4.4 的清理确认之后跑。

### 6.5 合并

- `merge-tree`、`commit-tree`、`update-ref` 照现在的顺序，全经 `git.run`。冲突检查是 O(N²) 次调用时，远端每次多一个往返；多慢待实测（X11），慢就把一批 `merge-tree` 合成一个请求。
- `merge.apply` 找持有者（S/effects/registry.ts:279-281）现在按 `{path: m.checkedOutAt}` 找工作区，不带项目。改成同时按 `projectId` 找（不同机器的路径可能一样）。
- 合并要求工作区和项目在同一台机器上（建工作区时就保证了）。

### 6.6 项目检查和初始化

- 照现在：`runSandboxed`（S/workspace/sandbox.ts:233）用 `processes.spawn` 跑 `codex sandbox ...`。远端的 `SpawnSpec.machine` 填这台机器，`codexBinary`、`codexHome`、`hostEnv` 用这台机器的事实和机器设置。
- 私有临时目录（D-170）：远端是 `clients/<实例编号>/tmp/runs/<作业>/`，`ensureDir`、`removeDir` 走 `host.fs`。
- 时限：本机计时照旧；另外把 `deadlineMs` 带给助手，助手到点自己杀，本机计时器丢了也不会跑过头。
- 输出：stdout、stderr 经通道流回本机，写本机 `outputs/checks/<runId>/`（D-145 不变）。
- 断线：`child.exited` 带 `lost: true`，这次检查记"连接断了，没跑完"，不算失败。重连确认后，等着检查结果的合并、工作区就绪重新排一次检查。
- 没有沙箱（8.3）：走现有的 `NO_SANDBOX_NOTE`、`NO_SANDBOX_INIT_MESSAGE`（S/workspace/checks.ts:76、78）那条路，合并要你点"跳过检查"（`mergeChecksSkippedNoSandbox`，K/handlers/workspace.ts:140）。文字里的"本机没有装 Codex"改成按机器写："服务器 gpu1 上 Codex 的沙箱用不了"。

---

## 7. Dot 读服务器上的文件

### 7.1 分派

- `workspaceReadFor`、`docDiffFor`（S/runtime/workspace-io.ts:18、26）按 `machineOf(ws)` 分派。本机照旧；远端发 `ws.read`、`ws.docDiff`。找不到机器就抛错，不回落本机。
- `probeProjectDir`（workspace-io.ts:38，S/http/commands.ts:187-188 用它）远端发 `ws.probeProject`。

### 7.2 助手这头

- 读文件用 `O_NOFOLLOW`，读前读后核对 dev、ino，`nlink > 1` 的拒绝（照 S/workspace/read.ts、S/info/local/fsguard.ts 的做法）。
- 路径必须在工作区里面（`realpath` 后核对）；`.git` 下面的拒绝。
- 一次回复 ≤ 1 MiB；超了截断，标"截断了"。

### 7.3 本机这头

- 回复先过 zod。再按本机的规则复查一遍：文档范围（D-99、D-107）、大小、编码。
- 脱敏（照现在的 Dot 读工具），结果按外部内容包起来（服务器上的文件和本机文件一样当不可信）。
- 一次读 30 秒超时。
- 机器连不上：回"机器 gpu1 现在连不上，读不了。"不缓存这个结果（D-140 的缓存只缓存成功的）。
- 顺手修两处现有的问题（本机远端一起）：
  - `doc_diff` 永远只回前 3 万字，末尾那句"用 offset=N 接着读"指向不存在的参数（S/dot/read-tools.ts:743-750，S/runtime/workspace-io.ts:32）。改成把 cursor 解出的偏移传进去，助手只回这一页和下一页的偏移，偏移统一按码点数。
  - 读文档跟随符号链接、不查 `nlink`、未跟踪文件不限大小（S/workspace/read.ts:205-216、309-334）。改成 7.2 的做法，本机也用。
- `headCommit`（S/app.ts:782-788）出错时返回 null，远端漏改会让 `startCommit` 悄悄变空、`doc_diff` 直接拒绝。改成收工作区、按机器取 Git；机器连不上时抛 `MachineUnavailableError`，不当成"没有 HEAD"。

### 7.4 `readTextFile`

`readTextFile`（S/app.ts:797）现在能读任意路径。收窄成只读本机数据目录下的 `outputs/`、`reports/`、`info/`。驱动给的 `outputFile` 字段（远端的可能是服务器路径）丢掉，不拿来读。

### 7.5 不做的

- 网页上不新增看服务器文件、看 diff 的页面（第 20 节第 17 题）。
- 信息搜集的本地读取模式（K/handlers/info.ts:228 `localScope`）碰到服务器上的工作区或项目，core 拒绝："服务器上的项目不能用本地读取，改用 Dot 的 workspace_read"。

---

## 8. 两种执行器在服务器上跑

### 8.1 条目

- 每台机器连上并探测过后，自动建两个条目：`rt:codex@<机器编号>`（"Codex@gpu1"）、`rt:claude@<机器编号>`（"Claude@gpu1"）。`source` 是新值 `machine`。用户不能手动加远端条目，也不能删这两个（机器删了一起删）。
- 账号自动分开：`accountIdFor`（C/ids.ts）对 `rt:<x>` 给 `acc:<x>`，所以是 `acc:codex@mch_...`、`acc:claude@mch_...`。服务器上的登录和本机的不是一个账号，限额、花费分开记。
- `AgentRuntime` 加 `machineId`（本机条目为 null）和 `remote`：

| 字段 | 说明 |
| --- | --- |
| `remote.executable` | 服务器上 codex 或 claude 的绝对路径（posix）；为空用探测到的 |
| `remote.configDir` | Codex 是 `CODEX_HOME`，为空用服务器默认（`~/.codex`）；Claude 是 `CLAUDE_CONFIG_DIR`，为空用 `~/.claude` |
| `remote.readUserSettings` | 只有 Claude 有，见 8.2 |

- 远端条目的 `modelApi`、`launch`（包括 `secretEnv`）、`claude` 一律为 null，不能设。没有 API 密钥模式，`Agent.stateDir` 为 null。ACP 没有远端条目。
- **名字**：现在条目名全局唯一（m4-spec 8.1，`runtimeByName`，K/handlers/runtime-records.ts:75-100）。改成"同一台机器上唯一"，本机算一台（第 20 节第 1 题，待你确认，D-347）。Dot 在 `agent_spawn` 里写名字时，按工作区所在的机器找。
- **默认换算**（2.5）：派到远端工作区时，没指定条目或指定的是本机内置的 `rt:codex`、`rt:claude`，换成这台机器的同种条目；指定了别的本机条目拒绝，列出这台机器能用的名字。
- **驱动**：`driverFor(runtimeId, machineId)`（S/runtimes/registry.ts:26）从条目推出机器，断言等于工作区的机器，不等就 `config_mismatch`。`supervisor.ts:283` 的 `a.runtimeId || CODEX_RUNTIME_ID` 回落只给本机；远端 Agent 的 `runtimeId` 必须有值。
- **Dot 的大脑**只能用本机条目：`checkExternalBrain`（K/handlers/dot.ts:96）加一条，远端条目拒绝。
- **探测**：条目的检测（版本、登录、模型列表）经助手跑（`proc.spawn`，`kind:"probe"`）。现在 Claude 的 `probeSpawn` 不经进程管理器，远端没有这条路，一律经助手。机器连不上时保留上次的结果，标"上次检测：时间"。
- **能力**：Codex 的电脑任务能力按平台算（adapter-codex/src/probe.ts:217-219），远端按 `linux` 和服务器上的版本算。Claude 不支持电脑任务（adapter-claude/src/versions.ts:34），远端照旧。

### 8.2 Claude

**进程：** 服务器上 `node claude-runner.mjs --sdk <SDK 入口>`，runner 再起 claude CLI。

- **runner**：MIT 许可的 `claude-runner.mjs`，随助手一起传过去（3.5）。
- **SDK**：不从本机传，也不随 OpenDots 分发（补充 D-39、D-115，待你确认，D-346）。机器页点"让服务器装 SDK"后，助手在服务器上用服务器自己的 npm 装：
  - 装到 `~/.opendots-remote/claude-sdk/<版本>/`，版本照 m4-spec 5.2 锁的 0.3.326；
  - `npm install --ignore-scripts --no-audit --no-fund @anthropic-ai/claude-agent-sdk@<版本>`；服务器上的 claude ≥ 2.1.261 时加 `--omit=optional`（不装 SDK 自带的 CLI）；
  - 用 `flock` 防两个实例同时装；装完核对入口文件在、`package.json` 的版本对，才改名到正式位置；
  - 走第 9 节的代理；进度经 `EVT` 显示在网页上。
  - 服务器上的 npm 能不能装、`--omit=optional` 后 SDK 找不找得到服务器上的 claude，待实测（X10）。
- **claude CLI**：`remote.executable` → 探测到的 → SDK 自带的。版本要求照 m4-spec 5.10。

**环境：**

- runner 自己的环境照 `runnerProcessEnv`（adapter-claude/src/launch.ts:70 左右）去掉 `ANTHROPIC_*`、`*_API_KEY`、`CLAUDE_CONFIG_DIR`。
- Claude 进程的环境（经 `session.open` 的 env）：照 `externalAgentEnv`（S/runtime/env.ts）的白名单从零拼，用服务器的事实；**另外**带上服务器登录环境里的 `ANTHROPIC_*`、`CLAUDE_CODE_*`（你在服务器上用环境变量配的接口，OpenDots 不碰内容，只原样转交；本机的这些变量一个都不带）。
- `CLAUDE_CONFIG_DIR`：`remote.configDir` 有值就设，为空不设（claude 用 `~/.claude`）。现在 `claudeConfigDir`（launch.ts:101 起）订阅登录没配置目录就抛错，远端换一条分支。
- `HOME` 是服务器的 home。

**用户设置：** 现在 runner 写死 `settingSources: []`（claude-runner/src/options.ts:144、245、275），不读 `~/.claude/settings.json`。服务器上的接口如果是写在 settings.json 里的（CC Switch 这类工具可能这么做，待实测 X10），Claude 就连不上。

- 推荐：远端 Claude 条目加开关"读服务器上的用户设置"，默认开（第 20 节第 7 题）。开了就 `settingSources: ["user"]`。
- 开了以后你在服务器上配的 hooks、MCP 服务、权限设置也会生效。OpenDots 给的 `permissionMode`、工具限制是不是盖得住 settings.json 里的，待实测（X10）；盖不住就默认关，网页写明。

**花费：** SDK 的结果带 `total_cost_usd` 就记 `agent_reported`；没有就记 `unknown_auth`（"未知"）。不经 `/p/`，没有 `proxy_estimate`（待你确认，D-355）。

### 8.3 服务器上的 Codex 沙箱

- 每台机器连上后跑一次沙箱探测（`sandbox.probe`），照 D-165 的做法（S/workspace/sandbox-probe.ts）：
  - 工作区可写的档位能写一个临时工作区；
  - `.git` 下面写不了；
  - 拒绝读取清单里放一个诱饵文件，读不到；
  - 断网档位连不上外网；
  - 用服务器上的 codex 和 node 跑。
- 结果存进机器的 `facts.sandbox`：`ok` / `unavailable{reason}`。
- **没过**（没有 bubblewrap、内核不支持之类，第 16 节 X6）：
  - 这台机器的 Codex 条目只给"完全访问"档位，另两档在派活时拒绝；
  - 每次派活都要你批准（`spawn_approval`，D-135），不管 Dot 的最高权限怎么设、有没有别的自动批准，卡上写明："服务器 gpu1 上 Codex 的沙箱用不了（原因）。这个 Agent 会用完全访问在服务器上跑，能读写你账号在服务器上能碰的所有文件。"
  - 项目检查、初始化走 6.6 的"没有沙箱"那条路。
  - 待你确认，D-349（扩展 D-165）。
- 你在服务器上装好 bubblewrap 后点"重新检测"，过了就恢复正常档位。

### 8.4 环境、拒绝读取、临时目录按机器算

现在这三样都按本机算（S/runtime/env.ts、S/runtime/tmp.ts）。远端换成按服务器的事实算，只用 `path.posix`，不碰本机的 `existsSync`、`join`：

**拒绝读取**（`remoteDenyReadEntries(facts)`，待你确认，D-350 修订 D-166）：

| 条目 | 来源 |
| --- | --- |
| `~/.ssh`、`~/.aws`、`~/.azure`、`~/.config/gcloud`、`~/.config/gh`、`~/.gnupg`、`~/.docker/config.json`、`~/.kube/config`、`~/.netrc`、`~/.git-credentials`、`~/.npmrc`、`~/.pypirc` | 照本机清单（env.ts:145 起），换成服务器的 home |
| `~/.claude/.credentials.json`，`remote.configDir` 里的 `.credentials.json` | Claude 登录凭据 |
| `CODEX_HOME/auth.json`、`sessions/`、`archived_sessions/` | 照本机 |
| `CODEX_HOME` 下的 sqlite 文件 | 每次算清单时用 `fs.list` 现列（照 D-312） |
| `~/.opendots-remote/clients/*/runs/`、`helper.*`、`instance.json` | 助手自己的文件 |
| `~/.opendots-remote/clients/<别的实例>/` | 别的实例的 worktree |

- 本机的数据目录、主密钥、记忆、`outputs/` 这些在服务器上不存在，不列。
- Windows 那几条（`%APPDATA%` 等）不列。

**临时目录：** 照 D-170，工作区可写的 Agent 用 `clients/<实例编号>/tmp/agents/<12 位哈希>/`。本机是 Windows 时 `agentTmpDir`（S/runtime/tmp.ts:17）返回 null 的那个例外，对远端不适用（看服务器平台，不看本机平台）。

**环境变量：**

- 只用服务器的事实（探测时拿到的 `PATH`、`HOME`、`USER`、`SHELL`、`LANG` 等），不拿本机 `process.env` 的任何值。
- `LANG` 服务器没有时用 `C.UTF-8`。
- 代理照第 9 节。
- **绊线**：拼好的环境和参数里，出现本机密钥库（vault）里任何一个密钥的值，直接拒绝启动，日志记"远端启动参数里混进了本机密钥"（只记名字）。

---

## 9. 代理和检测

### 9.1 代理

- 机器设置里可以填 `HTTPS_PROXY`、`HTTP_PROXY`、`ALL_PROXY`、`NO_PROXY`。只能在网页上改。
  - 带用户名密码的代理地址（`http://user:pass@...`）拒绝，提示"在服务器的环境里配"（第 20 节第 12 题）。机器设置不进密钥库。
- 填了就用机器设置的；没填就用服务器登录环境里的（探测时读到的）。
- `NO_PROXY`、`no_proxy` 一律并上 `127.0.0.1,localhost,::1`（`withLoopbackNoProxy`，S/runtime/env.ts）。
- 用在：Codex 的 app-server、Claude 进程、`npm install`（8.2）、`git clone`（第 10 节）、联网的初始化命令。
- 断网档位的 Agent 和检查照现在不给代理变量（D-162 第 4 点）。
- 待你确认，D-348（补充 D-162 第 4 点）。

### 9.2 检测缺什么

- 探测脚本（3.5）收集事实，本机对照要求生成检测表（2.3）。
- 每一项缺了，给一条服务器上要跑的命令。命令文字放在 `S/remote/install-hints.ts`，按发行版（看 `/etc/os-release` 的 `ID`、`ID_LIKE`）给 apt、dnf 的写法，别的发行版只给官方文档链接。
- 具体命令由 C1 块按当时各项目的官方文档写，实测（X1、X2、X12）时在你的服务器上核对一遍。没核对过的不写进去。
- 程序路径找不到时，机器设置里可以填：`node`、`git`、`codex`、`claude` 的绝对路径。
- 登录状态：codex 照现在用 `account/read` 判断（adapter-codex/src/cost-source.ts 那套），claude 照现在的检测。只显示"能用 / 不能用（原因）"，不教你怎么登录。
- CC Switch：网页和文档只写一句"推荐用 CC Switch 统一管理服务器上 Codex、Claude 的登录和接口"加链接。

---

## 10. 在服务器上 clone

### 10.1 入口

- 只在网页上能发：`project.clone{machineId, url, targetPath, branch?, name?}`，放进 `USER_ONLY_COMMANDS`（K/decide.ts:22）。Dot、外部程序令牌都不能（待你确认，D-354）。
- 机器要连着；`targetPath` 是服务器上的绝对路径，父目录要存在，目标本身不能存在（或者是空目录）。

### 10.2 地址校验

| 允许 | 不允许 |
| --- | --- |
| `https://...` | `http://`（提示改用 https；内网仓库以后再说） |
| `ssh://...` | `file://`、`ext::`、`fd::`、别的 `<协议>::` |
| `user@host:path`（scp 写法） | 以 `-` 开头的；带控制字符、空白的 |

- `git clone` 加 `-c protocol.allow=never -c protocol.https.allow=always -c protocol.ssh.allow=always`，地址前加 `--`。
- `GIT_TERMINAL_PROMPT=0`；不设 `GIT_SSH_COMMAND`，ssh 地址用服务器默认的 ssh、你在服务器上的密钥和 `~/.ssh/config`。服务器上的 ssh 第一次连 git 主机要确认指纹的，会失败，提示你先在服务器上手动连一次（不替你接受指纹）。
- 用服务器自己的 git 凭据（credential helper、ssh 密钥）。本机的凭据一个都不带过去。
- 走第 9 节的代理。
- 不加 `--recurse-submodules`。要子模块的你自己在初始化命令里配。

### 10.3 过程

1. 助手跑 clone，`--progress` 的输出经 `EVT` 发回，网页显示进度。clone 的进程照 4.2 记运行记录（`kind:"clone"`）。
2. 成功：本机跑 `ws.probeProject`（拿 `realpath`、默认分支），然后照 2.4 提交 `project.create`。
3. 失败（退出码非 0）：目标目录是这一次建的就删掉；不是就留着。网页显示 stderr 的末尾（打码后）。
4. 断线：clone 进程照 4.3 被杀。目标目录留着，网页写"clone 没完成，服务器上的 `<路径>` 可能是半截的，要你自己删"。不自动重试。

---

## 11. 服务器上的电脑任务

### 11.1 怎么指定

- 新的 `AgentTargetV8`：`{kind:"host", machineId?: string}`。不给 `machineId` 就是本机，和现在一样（待你确认，D-353）。
- 工具集升到 V8（`TOOLSET_VERSION` 8，C/entities.ts:268；V1–V7 冻结，C/tools.ts:524-538 那份 V7 不动），只有 `agent_spawn` 的 `target` 换成 `AgentTargetV8`。老会话还是 V7，看不到 `machineId`。
- `Agent` 加 `machineId`：工作区任务从工作区推出来（冗余存一份，方便调度）；电脑任务就是 target 里给的。
- Dot 加 `hostMachineIds: string[]`（默认空）：这个 Dot 能在哪几台服务器上派电脑任务。和现在的 `allowHostAgents`（C/entities.ts:182）并列，只能在网页上改（待你确认，第 20 节第 16 题）。

### 11.2 规则照本机的电脑任务

- 只有 Codex（D-340）。Claude 照现在不支持（adapter-claude/src/versions.ts:34）。
- 能力看服务器上 Codex 的版本和平台（8.1 末条）；服务器的沙箱没过（8.3），只有完全访问，每次要你批准。
- 工作文件放 `clients/<实例编号>/host-work/<短哈希>/env-N/{work,output,tmp}`。`hostEnvironmentPaths`（S/agents/host-environment.ts:20）改成收 `pathApi` 和根目录；`prepare`、`validate`、`clean`、`inspect` 的远端版本是助手的 `hostEnv.*`（3.6），在服务器上做同样的 lstat 逐层核对。
- 网页的"电脑任务环境"视图（S/http/reads.ts:344 `/agents/:id/host-environment`）远端经 `hostEnv.view`，连不上就显示"机器 gpu1 现在连不上"。
- 写锁、并发按机器算：
  - 电脑任务的写租约（K/host-write.ts，`agentHoldsHostWriteLease` 31、`hostWriteBlockers` 77）现在是全局一份，改成每台机器一份（本机算一台）。
  - `maxConcurrentHostAgents`（C/settings.ts:62）改成每台机器各算；远端的上限在机器设置里，默认 1（第 20 节第 10 题）。
  - 全局的 Agent 并发上限（`freeSlots`，K/handlers/helpers.ts:130）不变，本机和服务器上的一起算。
- 给 Agent 的说明（`developerInstructionsFor`，S/agents/supervisor.ts:54 附近）里写的 node 路径现在是本机的 `process.execPath`，远端换成服务器上的 node。
- 审批卡写明在哪台服务器上："这个电脑任务会在服务器 gpu1 上以你的账号运行"。

### 11.3 不做的

- 电脑任务的输出文件（`output/`）不自动拷回本机。Dot 用 `workspace_read` 照电脑任务现有的规则读（第 7 节的远端分派同样适用）。

---

## 12. 合同和数据

### 12.1 Machine 实体

```ts
Machine = {
  id: string;                 // mch_<uuidv7>
  name: string;               // 唯一，[a-z0-9-]{1,32}
  sshAlias: string;           // ~/.ssh/config 的 Host 或 user@host；不能以 - 开头，不含空白、控制字符、%
  port: number | null;
  singleUserAck: true;        // 登记时必须是 true
  hostKeys: string[];         // 你确认过的指纹（known_hosts 行存在本机文件里，这里只存指纹）
  pendingHostKeys: string[] | null; // 拿到了还没确认的
  enabled: boolean;
  link: { state: "unknown" | "connecting" | "ready" | "offline" | "host_key_changed" | "auth_failed" | "unsupported"; reason: string | null; since: Iso };
  facts: MachineFacts | null; // 最近一次探测：系统、架构、uid、home、boot id、程序路径和版本、沙箱、隔离方式、代理变量名
  identity: { machineIdHash: string; uid: number } | null;
  settings: {
    paths: { node?: string; git?: string; codex?: string; claude?: string };
    proxy: { https?: string; http?: string; all?: string; noProxy?: string };
    maxConcurrentHostAgents: number; // 默认 1
  };
  createdAt: Iso; updatedAt: Iso;
}
```

- `sshAlias` 里的 `%` 拒绝（ssh 会当 token 展开）；14.1 的 `%%` 转义只用在 OpenDots 自己拼的路径上。
- 服务器上的路径一律 posix 绝对路径校验（新的 `posixAbsPath()`），不用现在按本机平台判断的 `absPath()`。本机是 Windows 时 `absPath()` 会拒掉 `/home/...`。

### 12.2 命令、事件、动作

| 命令 | 谁能发 | 干什么 |
| --- | --- | --- |
| `machine.create` / `machine.update` / `machine.delete` | 只有你（D-293） | 登记、改设置、删 |
| `machine.confirm_host_key` | 只有你 | 把 `pendingHostKeys` 转成 `hostKeys` |
| `machine.connect` / `machine.disconnect` | 只有你 | 手动连接、断开 |
| `machine.abandon_processes` | 只有你 | 4.5 |
| `machine.install_claude_sdk` / `machine.refresh` | 只有你 | 8.2、重新探测 |
| `project.clone` | 只有你 | 第 10 节 |
| `machine.host_key_result` / `machine.link` / `machine.facts` / `machine.cleaned` | 平台内部 | 连接管理报结果 |

- 全部放进 `USER_ONLY_COMMANDS`（K/decide.ts:22），不进 `CLIENT_COMMAND_SCOPE`（C/routes.ts:458 起），所以管理员令牌也发不了（待你确认，D-352）。
- 事件：`machine.updated`、`machine.deleted`。
- 动作：`machine.probe`、`machine.connect`、`machine.install_sdk`、`project.clone`，队列键 `machine:<机器编号>`（4.8）。
- `project.create` 加 `machineId`（默认 null = 本机）。管理员令牌能不能发带 `machineId` 的，第 20 节第 2 题（推荐能）。

### 12.3 别的实体加的字段

| 实体 | 加什么 |
| --- | --- |
| `Project` | `machineId: string \| null`，登记后不能改 |
| `Workspace` | `machineId`（冗余，从项目来） |
| `Agent` | `machineId`（11.1） |
| `AgentRuntime` | `machineId`、`remote`（8.1）；`source` 加 `machine` |
| `ManagedProcess` | `machineId`；`container` 远端是 `remote:...`（4.2） |
| `Dot` | `hostMachineIds`（11.1） |
| `InfoScope` | 不加；本地读取模式碰到远端拒绝（7.5） |

枚举：

- `TerminateReason`（C/enums.ts:351）加 `machine_lost`。
- `queuedReason`（C/entities.ts:568-569）加 `machine_unavailable`。
- `NotificationKind`（C/enums.ts:188）加 `machine_link`、`machine_cleaned`。
- `RuntimeSource`（C/enums.ts:133）加 `machine`。
- `CLIENT_FORBIDDEN_SETTING_PATHS`（C/settings.ts:378）加 `remote.*`（以后放全局远端设置，比如 ssh 程序路径）。

**`SpawnSpec.machine` 必填：** `SpawnSpec`（C/driver.ts:242-251）加 `machine: {kind:"local"} | {kind:"remote", machineId: string}`，没有默认值。所有调用点（驱动、检查、平台 git、探测）都要显式写。类型检查就能找出漏改的。

### 12.4 防漏（不让远端的东西悄悄在本机执行）

1. **类型上必填**：`SpawnSpec.machine`、`gitFor(machineId)`、`machineOf(ws)`、`probeProject(machineId, ...)`、`Host` 参数，都没有默认值。
2. **容器前缀**：远端进程记录的 `container` 是 `remote:<机器编号>:<boot id>:<内层>`。
3. **本机后端拒绝远端记录**：`linux.ts`、`windows.ts`、`pgroup.ts` 的 `cleanupRecord`、`terminate` 看到 `remote:` 前缀直接抛错；`RemoteBackend` 看到不是 `remote:` 的也抛错。
4. **绊线测试**（15.1）：假远端测试里，本机的 `node:fs`、`node:child_process` 一碰到服务器路径（测试用的临时 home 前缀）就抛错；`S/git/`、`S/workspace/` 静态检查不许直接 import `node:fs`、`node:child_process`（只许经 `Host`）；Windows 模拟（`pathApi = win32`、`platform = "win32"`）下再跑一遍远端用例，确认远端路径没被本机的 `path` 处理过。

### 12.5 迁移和读模型

**迁移 015**（S/db/migrations/015_machines.sql）：

- 新表 `machines(machine_id PRIMARY KEY, name UNIQUE, updated_at, payload_json)`。
- `projects` 重建：现在 `root_path TEXT NOT NULL UNIQUE`（001_init.sql:53），改成加 `machine_id TEXT NOT NULL DEFAULT ''`（空串 = 本机），`UNIQUE(machine_id, root_path)`。
- `workspaces`、`agents`、`processes` 加 `machine_id TEXT NOT NULL DEFAULT ''` 和索引。
- `agent_runtimes`：现在 `agent_runtimes_by_name` 是全局唯一（007_agent_runtimes.sql:25），改成 `UNIQUE(machine_id, name)`。

**读模型：** `PROJECTION_SCHEMA_VERSION` 10 → 11（S/store/projector.ts:30），重放一遍。老事件经 `upcastEntity` 补 `machineId: null`、`hostMachineIds: []`。

**判重：** `project.create` 现在只按 `rootPath` 判重（K/handlers/project.ts:143），改成按 `(machineId, rootPath)`。`request.ts:97` 按路径找工作区的地方同样加机器。

**搬数据目录：** `relocate`（S/runtime/data-dir/relocate.ts:176-193、service.ts:540）只改本机 worktree 的路径，远端的工作区（`machineId` 不为 null）跳过，不碰。

---

## 13. 网页

### 13.1 设置 → 机器（新标签页）

`W/pages/settings/MachinesSettings.tsx`，`SettingsPage.tsx:34` 的 `TABS` 里放在"项目"前面。

- **列表**：名字、ssh 别名、状态（已连接 / 连接中 / 连不上（原因）/ 主机指纹变了 / 认证失败 / 不支持）、上次连上的时间、"有 N 个进程没确认清掉"。
- **添加**：2.1 的表单；"只有我一个人用"的勾选和说明。
- **指纹**：2.2 的确认卡，新旧指纹对照。
- **检测表**：2.3 的表；每项缺了给命令（带复制按钮）；"重新检测"按钮。
- **机器设置**：程序路径、代理（9.1）、电脑任务并发上限。
- **按钮**：连接、断开、让服务器装 SDK（带进度）、放弃这台机器上的进程（4.5，二次确认）、删除（有进程没确认时不能点，写原因）。
- 删除后显示服务器上要手动删的目录和命令（第 20 节第 9 题）。

### 13.2 别的页面

| 页面 | 改什么 |
| --- | --- |
| 项目（`ProjectsSettings.tsx`） | 新建表单三种来源（2.4）；列表显示"在 gpu1 上"；clone 的进度条 |
| 执行器（`RuntimesSettings.tsx`、`RuntimeCard.tsx`） | 按机器分组：本机一组，每台机器一组；远端条目只显示 `remote` 的三项设置，不显示模型接口、密钥 |
| Agent 表单（`W/pages/agents/AgentForm.tsx`） | 电脑任务多一个"在哪台机器上"的选择（只列这个 Dot 的 `hostMachineIds` 里的）；工作区任务的条目下拉只列这台机器的 |
| Agent 列表和详情 | 显示"在 gpu1 上"；`machine_unavailable` 的排队原因；断线停下的原因 |
| 电脑任务环境（`HostEnvironment.tsx`） | 远端的经助手读，连不上时提示 |
| Dot 设置（`DotsSettings.tsx`） | `hostMachineIds` 多选，和"允许电脑任务"放一起 |
| 顶部横幅 | 有机器连不上并且上面有 Agent 停下时显示（2.6） |
| 审批卡 | 远端的派活、电脑任务写明在哪台服务器上；没有沙箱的写风险（8.3） |
| 通知设置 | 新分类"机器连接" |

不新增看服务器文件、diff 的页面（7.5）。

---

## 14. 安全

### 14.1 ssh 命令行

固定这样拼（`S/remote/ssh.ts`），参数是数组，不经 shell：

```
<ssh 绝对路径> -T -e none
  -o BatchMode=yes
  -o StrictHostKeyChecking=yes
  -o UserKnownHostsFile=<数据目录>/remote/known_hosts
  -o HostKeyAlias=<机器编号>
  -o UpdateHostKeys=no
  -o ForwardAgent=no -o ForwardX11=no -o ClearAllForwardings=yes
  -o PermitLocalCommand=no
  -o ControlMaster=no -o ControlPath=none
  -o RemoteCommand=none -o RequestTTY=no
  -o ServerAliveInterval=15 -o ServerAliveCountMax=4
  -o ConnectTimeout=20 -o LogLevel=ERROR
  [-p <端口>] -- <ssh 别名> <固定的远端命令>
```

- 固定的远端命令只有三个：`sh -s`（探测、安装）、`sh .opendots-remote/run.sh`（主连接）、拿指纹时的 `exit`。参数全经 stdin。
- `-o` 写在命令行上，优先于你 `~/.ssh/config` 里的同名项（ssh 取第一次出现的值）。`ProxyJump`、`IdentityFile`、`User` 这些照你的配置。
- `HostKeyAlias=<机器编号>`：known_hosts 里按机器编号记，别名、端口、跳板机变了不影响核对。
- `UserKnownHostsFile` 的路径里 `%` 转义成 `%%`（ssh 会展开 `%` 记号）；路径带空格时加双引号。Windows 上的写法待实测（X8）。
- **ssh 程序**：Linux 用 PATH 里的 `ssh`，解析成绝对路径后记下；Windows 用 `%SystemRoot%\System32\OpenSSH\ssh.exe`。网页上可以改（第 20 节第 15 题）。Windows 上 `windowsHide: true`，不 `detached`。
- **ssh 的环境变量**：白名单，只有 `PATH`、`HOME`、`USER`、`LOGNAME`、`SSH_AUTH_SOCK`、`LANG`，Windows 上加 `SystemRoot`、`USERPROFILE`、`HOMEDRIVE`、`HOMEPATH`、`APPDATA`、`LOCALAPPDATA`、`ProgramData`。OpenDots 自己的变量、密钥一个都不带。
- **stderr**：只留最后 64 KiB，记日志前打码。

### 14.2 拿主机指纹

1. 用一个临时的 known_hosts 文件，`StrictHostKeyChecking=accept-new`、`PreferredAuthentications=none`、`BatchMode=yes`，远端命令 `exit`。认证一定失败，但服务器的主机密钥已经写进临时文件（待实测 X9，包括走跳板机时）。
2. 本机用 `ssh-keygen -lf <临时文件>` 算指纹，显示给你。
3. 你确认后把这几行改成 `HostKeyAlias` 的名字写进正式的 known_hosts，删临时文件。
4. 第 1 步不行时退回 `ssh-keyscan`（不认 `~/.ssh/config` 的跳板机，网页写明）。

### 14.3 谁能干什么

| 动作 | 你（网页） | 管理员令牌 | Dot |
| --- | --- | --- | --- |
| 登记、改、删机器，确认指纹，放弃进程，装 SDK | 能 | 不能 | 不能 |
| clone | 能 | 不能 | 不能 |
| 在已登记的机器上登记已有目录的项目 | 能 | 第 20 节第 2 题（推荐能） | 照现在的项目权限 |
| 在服务器项目上建工作区、派 Agent | 能 | 照现在 | 照现在 |
| 在服务器上派电脑任务 | 能 | 照现在 | 只在 `hostMachineIds` 里的机器上 |

### 14.4 信任边界

- **服务器是不可信的一方。** 助手、Agent 都在服务器上，可能被服务器上的东西改。本机对助手发来的每条东西都校验（3.6），不信它报的路径、编号、长度。
- **不往服务器送的：** 本机的模型接口密钥、API 令牌、主密钥、`/p/` 的代理令牌、Dot 的对话、记忆。汇报令牌是唯一送过去的凭据，一代进程一个，只在那台机器的转发上认（5.3）。
- **ssh 密钥不离开你的电脑：** `ForwardAgent=no`。服务器上的 git 凭据是服务器自己的。
- **单用户前提：** 同一台服务器上的别的用户能看到进程列表、能连 127.0.0.1 上的转发端口。转发端口要汇报令牌才能用，但令牌在 Agent 进程的环境和参数里，`/proc` 能看到。所以只支持你一个人用的服务器（待你确认，D-352）。
- **同一个账号下的 Agent 能干什么：** 沙箱里的 Agent 受拒绝读取清单限制（8.4）。完全访问的 Agent、没有沙箱的机器上的 Agent，能读写你账号在服务器上能碰的所有东西，包括 `~/.opendots-remote/` 下面别的工作区和运行记录。它最多能：让助手杀错进程（助手按 4.4 的身份核对挡掉大部分）、伪造汇报（只能伪造自己的，令牌按 Agent 分）。它碰不到本机。

---

## 15. 测试

自动测试一律不连真服务器（你的要求第 4 条）。真服务器只用在实测（第 16 节）和验收（第 17 节）。

### 15.1 假远端测试台（testkit）

`packages/testkit/src/fake-remote.ts`：

- **假 ssh**：一个小程序，收和真 ssh 一样的参数，核对参数是 14.1 那一套（多一个少一个都失败），然后在临时 home（`odr-remote-<随机数>`）里用 `sh -c` 跑那条固定的远端命令。这样 `sh -s` 的探测、安装脚本和 `run.sh` 都是真跑的。
- **助手**：真的 `helper.mjs`（testkit 全局准备时打一次包，3.5），跑在本机 Node 上。
- **假 codex、假 claude-runner**：用现有的 `fake-codex.ts`、`fake-claude-runner.ts`，放进临时 home 的 PATH 里。
- **故障注入**：假 ssh 和助手之间夹一层，能丢字节、卡住不动、半关、改帧、发超限的帧、让助手被 SIGKILL。
- **绊线**（12.4 第 4 条）：
  - 用 `--import` 钩子包住本机的 `node:fs`、`node:child_process`，参数里出现临时 home 前缀就抛错（助手进程不挂这个钩子）。
  - 静态检查：`S/git/`、`S/workspace/` 不许直接 import `node:fs`、`node:child_process`（加进现有的 lint 规则）。
  - Windows 模拟：本机侧 `pathApi = win32`、`platform = "win32"` 再跑一遍远端用例。
- **主要用例**：

| 类别 | 用例 |
| --- | --- |
| 连接 | 登记、拿指纹、确认、连接；指纹变了拒绝；认证失败不重试；握手行前有垃圾输出；64 KiB 内没有握手行 |
| 协议 | 超限断开；`RES` 编号对不上断开；校验不过断开；流量控制下慢读不丢数据 |
| 断线就停 | 断线时 Agent 失败、Dot 收到消息、写锁不放；助手杀掉进程树；重连后确认、`process.exited`、写锁放、检查点补拍、Dot 收到消息 |
| 清理 | 助手被 SIGKILL 后下次连上清掉；boot id 变了算没了；身份对不上算不知道；杀不掉的留着；放弃进程 |
| 重启 | OpenDots 重启后远端记录不被本机清理碰；连上后确认 |
| 执行器 | Codex、Claude 在假远端上跑一轮；条目换算；名字按机器唯一；远端条目设不了密钥 |
| git | 建 worktree、检查点、合并、陈旧锁、复制被忽略的文件 |
| 检查 | 在假远端跑检查和初始化；没沙箱的路径；断线时记"没跑完" |
| Dot 读 | `workspace_read` 七种操作、`doc_diff` 翻页；符号链接、硬链接被拒；连不上不缓存 |
| 转发 | 5.5 的路径矩阵 |
| clone | 地址校验表；失败清目标；断线留目标 |
| 电脑任务 | 指定机器；写租约按机器；`hostMachineIds` 外的拒绝 |
| 防漏 | 远端记录交给本机后端抛错；本机记录交给远端后端抛错；绊线 |

### 15.2 本机 sshd 端到端（可选）

S1 块：机器上有 `sshd` 时，用临时的主机密钥、临时的用户密钥、只监听 127.0.0.1 的 sshd 起一个，真 ssh 连自己跑几条主要用例（连接、断线就停、重连清理、一轮 Codex）。没有 sshd 时跳过，不算失败。不碰你的 `~/.ssh`（用 `-F` 指定临时的配置文件，`-i` 指定临时密钥）。

### 15.3 只能在真服务器上验的

- 真的 systemd 用户 scope、cgroup 在非登录 ssh 会话里能不能用（X5）。
- 真 codex 的沙箱（bubblewrap）和 app-server（X6、X13）。
- 真 claude、SDK 从 npm 装（X10）。
- Windows 自带 OpenSSH 的行为（X8）。
- 延迟对合并、Dot 读的影响（X11）。

每块合并前照现在跑全套：`pnpm typecheck`、`pnpm lint`、`pnpm test`（完整 testkit）。

---

## 16. 实测清单

规则：**不调任何模型**（codex、claude 只跑 `--version`、登录检测、`codex sandbox` 这类不请求模型的命令）；**碰服务器登录之前先问你**（用哪台、用哪个账号、能不能装 bubblewrap、能不能 `npm install`）。结果写进 `docs/spikes/m7-remote.md`，推翻了正文就改正文。

| 编号 | 测什么 | 影响哪里 |
| --- | --- | --- |
| X1 | `sh -s` 带 2～3 MB 的 here-doc；`run.sh` 的 `IFS= read -r` 在 dash 和 bash 下不多读；sshd 起命令的工作目录是不是 home；shell 启动文件往 stdout 打东西时握手行扫描；心跳数字 | 3.5、3.6 |
| X2 | 服务器上 Node 22、24 跑助手、runner（本机要求 Node ≥ 24.15，助手和 runner 用 tsdown 按 node22 目标打包，复用的 server 代码里有没有 24 才有的 API）；最低版本 | 3.5，第 20 节第 6 题 |
| X3 | ssh 断开（拔网、杀本机 ssh、杀本机 OpenDots）后助手多久读到 EOF；sshd 的 `ClientAlive*` 默认值的影响 | 4.3 |
| X4 | 非交互 shell、`-lc`、`-ic` 各能找到 nvm、`~/.local/bin` 里的程序吗 | 3.5 |
| X5 | 非登录 ssh 会话里 `systemd-run --user --scope` 能不能用；委派 cgroup；进程组方式下 bubblewrap 子进程能不能逃出 | 4.1 |
| X6 | 服务器上 `codex app-server` 在 stdin EOF 时退不退；`codex sandbox` 探测；没有 bubblewrap 时报什么 | 4.3、8.3 |
| X7 | Codex、Claude 连汇报 MCP 时的 Host 头带不带端口；`NO_PROXY` 认不认 | 5.3、5.4 |
| X8 | Windows 自带 OpenSSH：14.1 的每个选项认不认；带空格、`%` 的路径；`windowsHide` 下有没有窗口闪；ssh-agent 服务 | 14.1 |
| X9 | 14.2 的拿指纹做法（包括 ProxyJump）；`ssh-keyscan` 退路 | 14.2 |
| X10 | 服务器 npm 装 SDK（`--ignore-scripts`、`--omit=optional`）；SDK 找服务器的 claude；`settingSources: ["user"]` 下 OpenDots 的权限设置盖不盖得住；CC Switch 写的配置在哪 | 8.2 |
| X11 | 往返延迟：建 worktree、检查点、合并（O(N²) 的 `merge-tree`）、Dot 读各要多久 | 6.5 |
| X12 | 服务器 git 版本；clone 用服务器凭据（https 的 credential helper、ssh 密钥） | 6.1、第 10 节 |
| X13 | 服务器上 Codex 拒绝读取和可写目录的优先顺序（拒绝读取清单里有 `~/.opendots-remote/clients/<别的实例>/`，可写的是这个实例下的 worktree） | 8.4 |
| X14 | 服务器上的电脑任务：工作文件目录、node 路径、完全访问和工作区可写两档 | 第 11 节 |

X0 块（第 21 节）把 X1–X6、X8、X9、X12 先做掉，其余的跟着用到它们的块做。

---

## 17. 验收

用你给的服务器，**Linux 电脑和 Windows 电脑各做一遍**。每条写结果和证据（截图、日志片段、事件编号），记在 `release/验收记录-m7.md`。验收里会真的调模型，跑之前先问你。

1. 登记机器：拿指纹、在服务器上核对、确认；检测表对得上服务器的实际情况。
2. 缺东西：临时把 Node 路径改错 → 检测表报缺、给命令；改回来恢复。
3. 装 SDK：点"让服务器装 SDK"，装完 Claude 条目可用。
4. 登记服务器上已有的项目；在服务器上 clone 一个私有仓库并登记。
5. Codex@服务器：建工作区、派活、跑完、汇报回来、检查点、项目检查、合并。
6. Claude@服务器：同上跑一轮，花费显示为 CLI 报的或"未知"。
7. Dot 用 `workspace_read`、`doc_diff` 读服务器上的文件。
8. 断线：Agent 跑着时断网（或杀本机的 ssh）→ Agent 停下、Dot 收到消息、写锁不放；服务器上 `ps` 看不到 Agent 的进程。
9. 重连：网络恢复 → 自动重连、确认清掉、写锁放开、Dot 收到消息；给 Agent 发消息能接着做。
10. OpenDots 被强杀再启动 → 服务器上的进程没了；连上后确认、写锁放开。
11. 放弃进程：断网状态下点"放弃"→ 写锁放开，提示写明了风险。
12. 服务器上的电脑任务：在 `hostMachineIds` 里的机器上派一个，跑完；不在的被拒。
13. 没有沙箱（如果你的服务器有 bubblewrap，就临时在机器设置里把 codex 换成一个报错的包装脚本）：只能完全访问、每次要批准、检查走"跳过"。
14. 转发只放 `/mcp`：在服务器上用 curl 打转发端口的 `/p/`、`/dot-mcp`，都 404。
15. 代理：机器设置里填一个代理，Codex、clone 走它；清掉后用服务器自己的。

---

## 18. 动到的已有决定

| 决定 | 现在说的 | 这一版怎么动 | 新决定 |
| --- | --- | --- | --- |
| D-05 | 本地优先，Agent 在本机执行 | 补一句：Agent 可以在你登记的、只有你用的 Linux 服务器上执行；OpenDots 本身照旧只在本机 | D-343 |
| D-342 | SSH 服务器先不做 | 改成：SSH 服务器这一版按"断线就停"做；"断线继续跑"和厂商云端 Agent 照旧放后续 | D-343 |
| D-138 | 进程树由 OpenDots 管住，确认没了才算退出 | 扩展到远端：助手管进程树；断线时进程记录不改，写锁不放，重连确认后才放 | D-345 |
| D-151 | 重启对账 | 远端进程不在启动时确认，等连上 | D-345 |
| D-132 | worktree 放数据目录下 | 远端的放 `~/.opendots-remote/clients/<实例编号>/worktrees/` | D-351 |
| D-174 | 平台留下的 `index.lock` 的处理 | 规则不变，远端由助手在服务器上判断，用服务器时间 | D-351 |
| D-269 | 真密钥不交给外部智能体，走 `/p/` | 远端条目不走 `/p/`、不注入密钥，用服务器自己的登录；这是更严，不是例外 | D-346 |
| D-39、D-115 | Claude SDK 第一次启用时用 npm 装到数据目录，不随包分发 | 远端由服务器自己的 npm 装到 `~/.opendots-remote/claude-sdk/`，不从本机传 | D-346 |
| m4-spec 8.1 | 条目名全局唯一 | 同一台机器上唯一 | D-347 |
| D-162 第 4 点 | 代理变量只给联网的 Agent | 加：远端的代理来自机器设置或服务器环境；`NO_PROXY` 一律带本机地址 | D-348 |
| D-165 | 沙箱探测 | 每台机器各探测；没过的只给完全访问、每次批准 | D-349 |
| D-166 | 拒绝读取清单全平台一份 | 每台机器一份，按服务器的事实算 | D-350 |
| D-167、D-170 | 环境变量策略、私有临时目录 | 远端按服务器平台算，不看本机平台 | D-350 |
| D-293 | 令牌三档 | 机器的登记、指纹、放弃进程、clone 都不给任何令牌 | D-352 |
| D-334 | 网页 Cookie 不按端口隔离（单用户前提） | 同样的单用户前提用到服务器上；多用户服务器以后按来源隔离 | D-352 |
| D-340 | 无项目电脑任务 | 可以指定一台服务器 | D-353 |
| D-341 | V7 工具集，冻结 V1～V6 | 升 V8，冻结 V1～V7 | D-353 |
| D-140 | 读的结果缓存 | 远端连不上的结果不缓存（本来就只缓存成功的，写明） | 不用新决定 |
| D-99、D-107 | 文档范围 | 规则不变，执行点在助手，本机再核一次；顺手修 `doc_diff` 翻页 | 不用新决定 |
| D-145 | 大块内容存本机文件 | 不变，远端的输出流回本机写 | 不用新决定 |
| D-135 | 派活审批 | 没有沙箱的机器上每次都要批准 | D-349 |

---

## 19. 建议新增的决定（待你确认）

放进 decisions.md 新的一节"三十九、里程碑 7：SSH 服务器上的项目"。

| 编号 | 决定 | 依据 |
| --- | --- | --- |
| D-343 | **M7 做 SSH 服务器上的项目，断线就停。** OpenDots 照旧只装在本机；你登记只有你用的 Linux 服务器（密钥登录、不问口令），在上面登记项目、派 Codex 和 Claude。连接断了，服务器上的进程全部结束，Agent 记成"连接断了，停了"，Dot 决定要不要接着做。"断线继续跑"要在服务器上装 OpenDots，放后续。修订 D-342、补充 D-05。 | 你 2026-11-29 定的：不需要那么完美，服务器上没装 OpenDots 就只在连着时跑 |
| D-344 | **每台机器一条 ssh 连接，跑一个临时助手。** 远端命令是固定的字符串，参数全经 stdin；助手随连接活、随连接死；它管服务器上的进程、平台 git、读文件，只把 `/mcp` 转发回本机（不转发 `/p/`、`/dot-mcp`、主端口）。ssh 用 `BatchMode=yes`、`StrictHostKeyChecking=yes`、`ForwardAgent=no`、`ClearAllForwardings=yes`、`PermitLocalCommand=no`、`ControlPath=none`。 | 服务器上不装东西、不留常驻进程；一条连接，断线好判断 |
| D-345 | **断线不放写锁。** 断线时远端的进程记录照旧 `running`，工作区写锁不放；重连后助手确认进程没了，本机才记退出、放锁。确认不了的一直挡着，网页给"放弃这台机器上的进程"（只有你能点，写明风险）。工作区有 `running` 的进程记录就算写锁被占（本机也适用）。扩展 D-138、D-151。 | 断线不等于进程没了；不能让两个 Agent 同时写一个工作区 |
| D-346 | **远端条目用服务器上的程序和登录。** 不注入密钥，不走 `/p/`，只有汇报 MCP 回本机。Claude Agent SDK 由服务器自己的 npm 装，不从本机传、不随包分发。花费看 CLI 自己报的。强化 D-269，补充 D-39、D-115。 | 你定的：怎么登录是你的事，能调用就行；推荐 CC Switch |
| D-347 | **执行器条目按机器。** 每台机器自动有 Codex@机器、Claude@机器 两个条目，账号分开；条目名在同一台机器上唯一；派到服务器项目时，本机内置条目自动换成这台机器的。修订 m4-spec 8.1。 | 服务器上的登录和本机的不是一个账号 |
| D-348 | **代理：机器设置优先，没填用服务器环境的。** `NO_PROXY` 一律带 `127.0.0.1,localhost,::1`。机器设置不收带密码的代理地址。补充 D-162 第 4 点。 | 你定的 |
| D-349 | **服务器上 Codex 沙箱用不了时，只给完全访问，每次派活都要你批准。** 卡上写明风险；项目检查走"没有沙箱"的路。扩展 D-165。 | 你定的 |
| D-350 | **拒绝读取、临时目录、环境变量按机器算。** 远端只用服务器的事实和 `path.posix`，不碰本机的文件系统和环境；拼出来的环境里混进本机密钥就拒绝启动。修订 D-166、D-167、D-170。 | 防止本机的东西漏到服务器、服务器的路径在本机执行 |
| D-351 | **服务器上的 worktree 放 `~/.opendots-remote/clients/<实例编号>/worktrees/`。** 陈旧锁照 D-174，由助手在服务器上判断。补充 D-132、D-174。 | 不往你的项目目录里放东西；实例之间不互相清理 |
| D-352 | **机器只能你在网页上登记；只支持单用户服务器。** 登记、改、删、确认指纹、放弃进程、装 SDK、clone，任何令牌和 Dot 都不能做。登记时要你确认服务器只有你一个人用。补充 D-293、D-334。 | 你定的；多用户要按来源隔离，以后做 |
| D-353 | **电脑任务可以指定服务器。** 工具集 V8，`agent_spawn` 的 host 目标加可选的 `machineId`；Dot 只能用 `hostMachineIds` 里的机器；写租约、并发上限按机器。扩展 D-340、D-341。 | 你定的 |
| D-354 | **在服务器上 clone 用服务器自己的 git 凭据，只能你在网页上发。** 地址只收 https、ssh、scp 写法。 | 你定的 |
| D-355 | **远端的花费以 CLI 报的为准，没有就是"未知"。** Claude 用 SDK 报的 `total_cost_usd`；Codex 照现在的判断（第 20 节第 11 题）。 | 你定的 |

---

## 20. 要你拍板的问题

| # | 问题 | 推荐 | 不选推荐的后果 |
| --- | --- | --- | --- |
| 1 | 执行器条目是按机器各一份（Codex@gpu1），还是一个条目带"在哪台机器上跑"的参数？ | 按机器各一份，名字按机器唯一；本机内置条目自动换算 | 一个条目跨机器，账号、限额、花费混在一起 |
| 2 | 管理员令牌能不能在已登记的机器上登记项目（已有目录）？ | 能（和本机项目一样是管理档）；clone 不能 | 不能的话外部程序只能管本机项目 |
| 3 | 信息搜集的本地读取模式要不要支持服务器上的项目？ | 后续再做，这一版拒绝 | 要做的话多一个块（2～3 小时） |
| 4 | 工作流（D-341 设计→实现）要不要用在服务器项目上？ | 这一版拒绝 | 要做的话要核对工作流每一步的 git 和文件操作，约多 2～3 小时 |
| 5 | 服务器 git < 2.38 怎么办？ | 拒绝登记项目，给升级命令 | 兼容老版本要绕开 `merge-tree --write-tree` |
| 6 | 服务器 Node 最低版本？ | 22（待实测 X2） | 要求 24 更省事，但很多服务器上没有 |
| 7 | 远端 Claude 默认读不读服务器上的用户设置（`~/.claude/settings.json`）？ | 默认读（待实测 X10，权限盖不住就改成默认不读） | 不读的话，接口配在 settings.json 里的就连不上 |
| 8 | "放弃这台机器上的进程"谁能点？ | 只有你在网页上点，二次确认 | |
| 9 | 删机器时要不要删服务器上的 `clients/<实例编号>/`？ | 不删，网页给路径和命令 | 删的话要连着才能删，断了的机器删不掉 |
| 10 | 并发上限怎么算？ | 全局的 Agent 并发上限不变（本机和服务器一起算）；电脑任务的上限按机器 | 全局上限按机器分，要改调度和设置 |
| 11 | 远端 Codex 的花费？ | 照现在的判断：ChatGPT 登录记"不计费"，自定义提供方记"未知"；API 密钥登录的按令牌数估算不算"CLI 报的"，记"未知"，条目上填了单价才估算 | 照本机一样估算，会用本机的价目表估服务器上的账号 |
| 12 | 代理地址带用户名密码要不要支持？ | 不支持，在服务器环境里配 | 支持的话要进密钥库、要防进日志 |
| 13 | 拿主机指纹的做法？ | 14.2：临时 known_hosts + `accept-new` + 不认证，`ssh-keyscan` 做退路（待实测 X9） | 只用 `ssh-keyscan` 的话走不了跳板机 |
| 14 | 服务器上的目录固定 `~/.opendots-remote` 还是可改？ | 固定 | 可改要多一项设置和校验 |
| 15 | Windows 上用哪个 ssh？ | 系统自带的绝对路径，网页上能改 | 用 PATH 里的，可能拿到 Git for Windows 的 ssh，行为不一样 |
| 16 | Dot 能在哪些服务器上派电脑任务？ | 每个 Dot 一个 `hostMachineIds` 列表，只能你在网页上改 | 全部允许的话，开了电脑任务的 Dot 能在所有服务器上跑 |
| 17 | 要不要在网页上新增看服务器文件、diff 的页面？ | 这一版不做 | 要做的话约多 3～4 小时 |

---

## 21. 实现分块和估时

每块 1～3 小时（一个 Agent），自带测试，能单独合并；合并前跑全套（15.3 末条）。估时是区间，按 M4（约 4.9 万行，约 14 小时）、M5（约 8.4 万行，约 27 小时）的实际速度估。

| 块 | 范围 | 依赖 | 估时（小时） |
| --- | --- | --- | --- |
| X0 实测 | X1–X6、X8、X9、X12（第 16 节），写 `docs/spikes/m7-remote.md`，推翻的地方改正文。碰服务器前先问你 | 无（要你的服务器） | 2–4 |
| K1 合同 | Machine 实体、命令、事件、枚举（12.1–12.3）；`SpawnSpec.machine` 必填；`posixAbsPath()`；`AgentTargetV8`、工具集 V8 | 无 | 2–3 |
| K2 迁移和读模型 | 迁移 015、`PROJECTION_SCHEMA_VERSION` 11、upcast、搬数据目录跳过远端（12.5） | K1 | 1.5–2.5 |
| K3 core 机器命令 | `machine.*` 处理、`USER_ONLY_COMMANDS`、项目按机器判重、`request.ts` 按机器找、条目按机器命名和换算、Dot 大脑拒远端条目 | K1、K2 | 2–3 |
| K4 core 断线和写锁 | `machine.link`/`machine.cleaned` 的处理（4.4、4.6）、进程记录占写锁、`machine_unavailable`、电脑任务写租约和并发按机器、放弃进程 | K3 | 2–3 |
| H1 助手包和协议 | `packages/remote-helper`：帧、多路复用、流量控制、zod schema、`HELLO`、心跳；tsdown 打单文件；SDK 扫描 | 无 | 2–3 |
| H2 助手管进程 | `proc.*`、运行记录、单实例锁、断线清理、重连清理（4.1–4.4）；复用 linux.ts 等 | H1 | 2–3 |
| C1 ssh 和引导 | `ssh.ts` 拼命令行、环境白名单、`bootstrap.ts` 探测/安装脚本、`run.sh`、拿指纹（14.1、14.2、3.5）、`install-hints.ts` | H1 | 2–3 |
| T1 假远端测试台 | 假 ssh、临时 home、故障注入、绊线钩子、Windows 模拟（15.1） | H1 | 2–3 |
| C2 连接管理 | `connection.ts`、`mux.ts`、`registry.ts`：连接、握手、心跳、退避重连、`machine.link` 去抖、关闭时的 10 秒 | C1、T1、K3 | 2–3 |
| E1 执行器 | `MachineUnavailableError`、不算尝试次数、`wakeMachine`、队列键 `machine:<编号>`（4.8） | K1 | 1–1.5 |
| P1 远端进程 | `RemoteBackend`、`ProcessManager` 按 `machine` 分派、容器前缀、本机后端拒远端记录、`lost: true`、启动清理和对账跳过远端（4.10） | C2、H2、K4 | 2–3 |
| G1 Host 端口和 git | `S/host/`、`gitFor`、`RemoteExec`、`minimalGitEnv` 收 pathApi、locks/checkpoint/copy 走 `host.fs`、lint 禁直接 import | C2 | 2.5–3 |
| G2 工作区动作 | effects 按机器接线、worktree 建删、`ws.copyIgnored`、`ws.removeWorktreeDir`、陈旧锁（6.3、6.4）、`merge.apply` 带项目、检查点推迟 | G1、P1、E1 | 2–3 |
| W1 检查和沙箱探测 | 远端的检查和初始化（6.6）、`sandbox.probe`、没沙箱的路径和文字（8.3） | G2 | 2–3 |
| R1 转发 | 助手的转发端口、本机不监听的 `http.Server`、`handleIngress`、令牌绑机器、路径矩阵测试（第 5 节） | C2 | 2–2.5 |
| A1 Codex 远端 | 条目自动建、`driverFor(runtimeId, machineId)`、探测经助手、远端的拒绝读取/临时目录/环境（8.4）、密钥绊线、代理（9.1） | P1、R1、K3 | 2.5–3 |
| A2 Claude 远端 | runner 上传、服务器 npm 装 SDK、`CLAUDE_CONFIG_DIR`、`ANTHROPIC_*` 转交、"读服务器上的用户设置"、花费（8.2） | A1 | 2.5–3 |
| D1 Dot 读 | `workspace-io` 分派、`ws.read`/`ws.docDiff`/`ws.probeProject`、读文件加固、`doc_diff` 翻页、`readTextFile` 收窄、`headCommit`（第 7 节） | G1 | 2–3 |
| L1 clone | `project.clone`、地址校验、进度、失败清理（第 10 节） | C2、K3 | 1.5–2 |
| O1 服务器电脑任务 | `hostEnv.*`、`hostMachineIds`、V8 的 `agent_spawn`、说明里的 node 路径、审批卡文字（第 11 节） | A1、K4 | 2–3 |
| U1 网页：机器页 | 13.1 全部 | K3、C2 | 2–3 |
| U2 网页：其他页面 | 13.2 全部 | U1、A1、O1、L1 | 2–3 |
| S1 端到端 | 本机 sshd 端到端（15.2）；全套 testkit 补漏 | A2、W1、D1 | 1.5–2.5 |
| V 验收 | 第 17 节，Linux 和 Windows 两边；修验收里发现的 | 全部 | 2–4（看你的时间） |

**并行安排（3 条线）：**

| 线 | 顺序 |
| --- | --- |
| 1（core） | K1 → K2 → K3 → K4 → E1 → L1 → O1 |
| 2（助手和连接） | H1 → H2 → C1 → C2 → P1 → A1 → A2 → S1 |
| 3（其余） | X0 → T1 → R1 → G1 → G2 → W1 → D1 → U1 → U2 |

X0 在开头和 K1、H1 同时做（要你在场），H1 合并后线 3 接着做 T1；V 最后。

**合计：**

- 各块加起来 49–73 个 Agent 小时（大约 4.5～6 万行，含测试）。
- 关键路径是线 2（约 16～24 小时），加上 X0 和 V 里等你的时间，**日历时间约 18～26 小时**。
- 比上一版估的 14～24 小时多了 clone（L1）和服务器电脑任务（O1）约 3.5～5 个 Agent 小时，日历时间多 2～3 小时。
- 风险最大的三处：X5（服务器上的进程隔离）、X10（Claude 的设置和 SDK）、X8（Windows 的 ssh）。实测不顺时每处可能多 1～3 小时。

---

## 22. 后续计划

| 内容 | 前提或说明 |
| --- | --- |
| 断线继续跑：服务器上装 OpenDots（或常驻的助手服务），断线时 Agent 接着跑，重连后补发输出、去重、挂起的审批和提问跨断线保留、OpenDots 重启后接回、多个本机实例之间的接管、汇报令牌持久化 | 你在服务器上装 OpenDots；D-342 的调研是按这个写的 |
| ACP 执行器（dsh 等）在服务器上跑 | 照 Codex、Claude 的做法加远端条目 |
| 多用户服务器 | 按来源隔离转发端口、进程、目录（和 D-334 同类的问题） |
| 随包带 Node 传到服务器 | 服务器上没有 Node 时也能用 |
| 信息搜集的本地读取模式读服务器上的项目 | 第 20 节第 3 题 |
| 工作流用在服务器项目上 | 第 20 节第 4 题 |
| 服务器是 macOS 或 Windows | 进程隔离、沙箱、路径都要另做 |
| 厂商云端 Agent | 照 D-342 |
| 网页看服务器上的文件和 diff | 第 20 节第 17 题 |
| 清除泄露时连服务器上的副本一起清（服务器上的会话记录、worktree 里的输出） | 现在的清除泄露只管本机 |
