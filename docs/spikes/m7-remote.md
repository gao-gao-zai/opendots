# M7 实测：SSH 服务器（第一轮，不调模型）

2026-11-29，对应 [m7-spec.md](../m7-spec.md) 第 16 节。

测试服务器是 dev-host，也就是开发用的这台 Linux 机器本身。本机是你的 Windows，用它的 `ssh dev-host` 连过去。服务器上只用 `~/opendots-test/`。

这一轮没装东西，没碰服务器上的 `~/.claude`。`~/.codex` 只在 X6 跑 codex 时由它自己读写（你同意的），配置没改。测试进程都已清掉。

## 服务器的情况

| 项 | 结果 |
| --- | --- |
| 系统 | Ubuntu 24.04.3，内核 6.14，x86_64；16 核，31 GB 内存 |
| 登录用户 | root，home 是 `/root`；sshd 起命令时的工作目录是 home（X1） |
| `/bin/sh` | dash；登录 shell 是 bash |
| git | 2.43.0（≥ 2.38，第 20 节第 5 题满足） |
| Node、npm | v26.13.1、11.20.0，在 `/usr/bin`（≥ 22，第 6 题满足，X2） |
| bubblewrap | 0.9.0，在 `/usr/bin`；`kernel.apparmor_restrict_unprivileged_userns=1` |
| codex | `/usr/bin/codex`，codex-cli 0.169.0 |
| claude | 没装 |
| systemd 用户实例 | 用不了：ssh 会话里没有 `XDG_RUNTIME_DIR`，`systemd-run --user --scope` 报 "Failed to connect to bus"；进程的 cgroup 是 `/system.slice/ssh.service`（X5） |
| 启动文件的输出 | `ssh dev-host true` 的 stdout 是 0 字节 |

**PATH（X4）：**
- `sh -c` 只有 `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`。
- `bash -lc` 多了 `/usr/local/cargo/bin` 和 `/snap/bin`。
- `bash -ic` 多了 `/usr/local/cargo/bin`。
- node、npm、codex 在三种 shell 下都在 `/usr/bin`。

**代理（第 9 节）：** 非登录的 `sh -c` 里就有这些变量（只看了名字，没读值）：`http_proxy`、`https_proxy`、`all_proxy`、`no_proxy` 和对应的大写形式，还有 `NODE_USE_ENV_PROXY`。`bash -lc`、`bash -ic` 里也一样，所以服务器环境的代理在主连接里直接就能拿到。

## X1：引导脚本和 stdin

在服务器上用管道测的。sshd 给命令的 stdin 是管道，这里测的 shell 行为和经 ssh 一样。

| 做法 | dash | bash |
| --- | --- | --- |
| `sh -s` 带 2.97 MB 的 base64 here-doc，`base64 -d` | 成功，0.09 秒 | 成功，7.6 秒：bash 读管道上的脚本是一个字节一个字节读的 |
| `sh -s` 脚本之后 `exec` 一个程序读剩下的 stdin | **丢字节**：dash 预读了后面的内容，程序什么也没读到 | 能读到 |
| `sh run.sh`（脚本是文件），先 `IFS= read -r` 读一行，再 `exec` 程序读剩下的 | 能读到，一个字节不多读 | 能读到 |

结论：
- 规格 3.5 的做法是对的：安装连接用 `sh -s`，跑完就退，不把 stdin 交给别的程序；主连接跑文件 `sh .opendots-remote/run.sh`，读第一行再 `exec node`。
- 不能改成用 `sh -s` 把 stdin 接着交给助手。
- 远端命令要写死 `sh`（dash），别写 `bash -s`：bash 传 3 MB 要多 7 秒。

## X3：断线后服务器上发生什么

做法：从 Windows 起一个连接，服务器上的 shell 留两个 `sleep`：一个 stdio 全接 `/dev/null`，一个继承连接的管道。然后在服务器上 `kill -9` 这条连接的 sshd 会话进程，模拟连接被掐断。

- shell 在 **12 毫秒** 内读到 stdin EOF，之后没有收到 SIGHUP，照常跑完。
- **两个 `sleep` 都活着**。连继承管道的那个也活着：它不读不写，就不会察觉。
- Windows 那边的 ssh 马上退出，返回 255，提示 "closed by remote host"。

结论：
- 助手读到 EOF 就能马上知道断线。
- 进程不会自己死，助手必须自己杀掉整棵进程树（规格 4.3）。
- 网络断了却没有收到 FIN 的情况这次没测，那要靠心跳（3.6，45 秒）。

## X5：进程隔离

**root 登录（这台服务器的情况）：用系统的 systemd，可行。**
- 用 `systemd-run --scope --collect --unit=odtest-x5-<pid>` 起一个 shell，下面跑一个 `bwrap --new-session` 和一个普通 `sleep`。
- 它们都在 `/system.slice/<unit>.scope` 这个 cgroup 里，连逃出进程组的那个也在。
- `systemctl stop <unit>.scope` 之后，一个不剩，scope 也自动收掉了。
- 这一项是在服务器的 shell 里直接测的；系统 bus 和 ssh 会话里用的是同一个。
- 规格 4.1 表里"root 登录：用系统的 systemd"这一行成立。

**非 root 用户：** 服务器上没有 systemd 用户实例，cgroup 也没有委派，只能用规格 4.1 第 3 种，"进程组 + 自己记录后代"。
- 实测：`setsid` 起一个 shell，下面用 bubblewrap 起两个进程。
  - 带 `--die-with-parent` 的那个，`kill -TERM -<进程组>` 能杀掉。
  - 带 `--new-session` 的那个**逃出了进程组**：它的父 shell 退出后，它被过继给 1 号进程，按进程组杀不掉。
- 规格 4.3 要按这个补，杀进程树不能只靠进程组和父子关系：
  - 助手起的每个进程带一个环境变量标记（运行编号）。
  - 清理时扫 `/proc/*/environ` 找这个标记，同一 uid 能读。
  - 用 `/proc/<pid>/stat` 的启动时间防 pid 被重用。
  - 照旧按进程组杀。
- 会把环境清空的进程（`bwrap --clearenv`）用这个办法找不到，要靠运行中定期记下的后代列表兜底。
- Codex 自己的沙箱带 `--new-session`，见 X6。

## X6：服务器上的 Codex（不调模型，你同意后测的）

| 项 | 结果 |
| --- | --- |
| `codex app-server` 读到 stdin EOF | 50 毫秒内自己退出，返回 0。不管有没有先发 `initialize` 都一样 |
| `codex sandbox -- true` | 能起，返回 0；root 下 bubblewrap 不受 `apparmor_restrict_unprivileged_userns` 影响 |
| 默认档位 | 只读：cwd 里外都写不了，报 "Read-only file system" |
| 沙箱怎么起的 | `bwrap --as-pid-1 --new-session --die-with-parent …`，里面再跑 `codex-linux-sandbox` |
| 按进程组杀 | `kill -TERM -<进程组>` 之后，`codex-linux-sandbox` 和它跑的命令**还活着**，被过继给 1 号进程 |
| 按环境变量标记找 | 给最外层带上一个变量，从 codex 到 bwrap、`codex-linux-sandbox`、里面的命令，四层都带着它；杀掉 `codex-linux-sandbox`，里面的命令也跟着结束 |

结论：
- 用 Codex 时 X5 的"逃出进程组"是真的会发生。非 root 用户（第 3 种方式）一定要做环境变量标记扫描。
- 标记的名字不能含 `KEY`、`SECRET`、`TOKEN`：Codex 的 `shell_environment_policy` 默认按这些词过滤环境，Agent 跑的命令里就没有标记了。
- 你在 config.toml 里把 `inherit` 改成 `none` 或 `core` 时，标记也会丢，这时靠运行中定期记下的后代列表兜底。
- root 用系统 systemd 的 scope，不受影响。

## X9：拿主机指纹

- 在 Windows 上跑：`ssh -T -o UserKnownHostsFile=<%TEMP% 下的临时文件> -o GlobalKnownHostsFile=NUL -o StrictHostKeyChecking=accept-new -o BatchMode=yes -o PreferredAuthentications=none -o ClearAllForwardings=yes dev-host exit`。
- 结果：
  - 临时文件里记下 1 行 ED25519 主机公钥；
  - 认证按预期失败，返回 255，没有登录；
  - `ssh-keygen -lf` 算出的 SHA256 指纹，和在服务器上 `ssh-keyscan 127.0.0.1` 拿到的 ED25519 指纹一致。
- 临时文件用完已删；你的 `~/.ssh` 没碰。
- 只拿到客户端优先的那一种密钥（ED25519），规格 2.2 给你核对时显示这一种就够了。
- dev-host 这个别名直接连 IP，没有跳板机，所以跳板机的情况这次没测到。
- 规格第 20 节第 13 题的推荐做法成立，`ssh-keyscan` 做退路也能用。

## X8：Windows 上的 ssh

- Windows 上有两个 ssh：
  - PATH 里排第一的是 `C:\Program Files\OpenSSH\ssh.exe`，OpenSSH_for_Windows 10.0p2，GitHub 版；
  - 系统自带的 `C:\Windows\System32\OpenSSH\ssh.exe` 是 9.5p2。
- 两个都认规格 14.1 那组选项：`BatchMode=yes`、`StrictHostKeyChecking=yes`、`ForwardAgent=no`、`ClearAllForwardings=yes`、`PermitLocalCommand=no`、`ControlPath=none`、`ControlMaster=no`、`ServerAliveInterval=15`、`ServerAliveCountMax=3`、`ConnectTimeout`、`RequestTTY=no`、`EscapeChar=none`。都能连上，返回 0，服务器上 `SSH_CONNECTION` 有值。
- 第 20 节第 15 题推荐用系统自带的绝对路径，这里能用。但你装的 GitHub 版更新，网页上能改路径这一条是需要的。
- 路径带空格（`Program Files`）的情况，C1 实现时照这个测。

## X11：往返时间（粗测）

- 链路正常时：新建一条连接、跑 `true` 平均 0.7 秒；上传 1 MB 用 2.7 秒，下载 2 MB 用 1.3 秒。
- 链路不稳的一段时间里：一次 3 MB 上传在 19.6 秒后被对方重置，紧接着 5 次连接都超时，过了一会儿才恢复。
- 结论：
  - 安装连接要能重试；
  - 助手包要尽量小；
  - 连接要复用，每个操作新开连接要多 0.7 秒以上。这和规格"一台机器一条主连接"一致。

## X13：拒绝读取和可写目录谁优先（2026-12-02，不调模型）

**做法：**
- 配置用 OpenDots 自己的函数拼：`remoteDenyRead`（S/remote/agent-env.ts）算拒绝读取清单，`buildThreadStartParams`（adapter-codex/src/config.ts）拼工作区可写、断网的 Codex Agent，私有临时目录用 `remoteAgentTmpDir`。
- OpenDots 给 app-server 的是 thread/start 的 `config` 字段（`permissions.opendots` 加 `default_permissions`），不写 config.toml。这里把同一份 `config` 逐项换成 `codex sandbox -c ...`，加 `-P opendots`、`-C <worktree>`；app-server 环境里的 `TMPDIR` 照 `sessionEnv` 给。
- Codex 0.169.0 原生支持拒绝读取：权限配置的 `filesystem` 里写 `"<绝对路径>" = "deny"`，OpenDots 就是这么写的（config.ts:167）。
- 假的服务器 home 放在 `~/opendots-test/` 下，照 `~/.opendots-remote/clients/<实例>/` 摆：
  - 本实例：worktree、`runs/`、`instance.json`、`helper.pid`、`helper.lock`、另一个 `helper.*`、`tmp/agents/`；
  - 另一个实例：worktree 里放一个文件；
  - 假的 Claude 配置目录、`~/.claude.json`、`.aws`、`.netrc`，CODEX_HOME 的 `sessions/` 和一个 `.sqlite`；
  - 假的 CC Switch 目录 `~/.cc-switch/`：真位置没核实（X10），只用来看机制。
  - 全是假内容。CODEX_HOME 指向假 home 下的 `.codex`，真的 `~/.codex` 没碰。

**按 OpenDots 拼的配置跑：**

| 项 | 结果 |
| --- | --- |
| (a) 写自己的 worktree | 能写；worktree 里的 `.git` 写不了 |
| 私有临时目录 | 能写，命令里的 `TMPDIR` 就是它；`/tmp` 写不了 |
| 本实例目录的别处、别的实例、home、CODEX_HOME | 写不了 |
| (b) 别的实例的 worktree | 文件读不到，目录列不了（Permission denied）；在自己 worktree 里放个符号链接指过去也读不到 |
| `clients/` 这一层 | 能列，看得到别的实例的编号（只是名字） |
| (d) Claude 配置目录（整个）、`~/.claude.json` | 读不到 |
| (d) CC Switch 的目录 | 清单里现在没有它（等 X10），**读得到**；把占位路径加进清单后读不到，机制没问题 |
| (e) 本实例的 `runs/`、`instance.json`、`helper.pid`、`helper.lock`、现列出来的别的 `helper.*` | 读不到 |
| `.aws`、`.netrc`、CODEX_HOME 的 `sessions/`、`.sqlite` | 读不到 |
| 不在清单里的普通文件（对照） | 读得到 |
| 断网时连本机 127.0.0.1 上开的端口 | 连不上（EPERM），监听端没收到连接 |

**(c) 两者重叠时谁赢（自己造的情况）：**

| 情况 | 结果 |
| --- | --- |
| 拒绝读取的目录在可写目录里（worktree 下的一个目录加进清单） | 拒绝读取赢：读不到、列不了、往里写也不行；旁边照常能写 |
| 同上，但这个路径还不存在 | 建不了；去读会读到一个空文件（Codex 挂的占位），真盘上没留东西 |
| 可写目录在拒绝读取的目录里（把 `clients/<本实例>/worktrees` 加进清单，cwd 还是下面的 worktree） | 可写目录本身赢：能读能写。拒绝的那层列不了，同级别的 worktree、别的项目都看不到（No such file） |
| 拒绝读取的路径不存在、也不在可写目录里（假 home 没有 `.ssh`） | 不挂东西，照常"不存在" |

- 沙箱里 `stat` 看到：拒绝的文件换成了权限 000 的空文件，拒绝的目录换成了权限 000 的空目录。进程带 `NoNewPrivs`，开着 seccomp。

**结论：**
- OpenDots 现在拼的清单和可写目录不重叠：别的实例和本实例是兄弟目录，`runs/`、`instance.json`、`helper.*` 在 worktree 外面。所以规格担心的"谁覆盖谁"实际碰不到。
- 真重叠时拒绝读取也盖得住，比如项目根工作区就在 home 下时的 `~/.ssh`。
- ~~没发现拒绝读取悄悄不生效的情况。~~ 这句写错了：复核按 OpenDots 拼的配置另找出三个真问题（权限配置名固定、联网时的控制套接字、清单里的符号链接），见下面"复核找出的问题和修复"，已在 `898c2025d4b2` 修掉。上面两张表只在"清单里没有符号链接、断网、项目里没有 `.codex/config.toml`"时成立。
- 要留意的：
  - CC Switch 的目录还不在清单里。X10 核实位置后照 8.4 加上就行。
  - 清单在开会话时算。会话开着时新冒出来的实例目录、新的 `helper.*` 文件，要到下次开会话才拒绝。
  - `/dev/shm` 能写，但那是沙箱自己的 tmpfs，真盘上没有。
- 这一轮只测了 `codex sandbox`。app-server 那层（thread/start 回报的沙箱）留到验收。

## X14：服务器上的电脑任务（2026-12-02，不调模型）

**做法：** 同 X13。
- 目录用 `hostEnvironmentPaths(remoteInstanceDir(...), <Agent>, 1, posix)` 算。
- `buildThreadStartParams`（`executionKind: "host"`，写入根是 work、output、tmp）拼三档，拒绝读取清单同 X13。
- 工作区可写档的 `TMPDIR` 是 `env-N/tmp`。完全访问没有权限配置，app-server 用的是 `sandbox: "danger-full-access"`，这里用 `-P :danger-full-access` 代替。
- 网络：脚本自己在 127.0.0.1 开一个端口，沙箱里用 node 去连。

| 项 | 结果 |
| --- | --- |
| 工作文件目录 | `clients/<实例>/host-work/<12 位哈希>/env-1/{work,output,tmp}`，加 `owner.json`，和 11.2 一致 |
| node 路径 | 说明里写的是服务器探测到的 Node（`facts.programs.node.path`，这台是 `/usr/bin/node`），不是本机的 `process.execPath`（supervisor.ts:396、host-env.ts:94）。三档沙箱里都能跑它，`statfsSync` 能用 |

| | 工作区可写，断网 | 工作区可写，联网 | 只读，断网 | 完全访问 |
| --- | --- | --- | --- | --- |
| 写 `work/`、`output/`、`tmp/` | 能 | 能 | 不能 | 能 |
| 写 `env-N/` 本身、`owner.json`、`host-work/<哈希>/` | 不能 | 不能 | 不能 | 没单测（什么都能写） |
| 写本实例的 `tmp/`、工作区 worktree、`/tmp`、home | 不能 | 不能 | 不能 | 能（试了 home、别的实例的 worktree） |
| 命令里的 `TMPDIR` | `env-N/tmp` | `env-N/tmp` | 没设 | 没设 |
| 拒绝读取（别的实例、Claude 配置、`runs/`、`instance.json`、`.aws`、CODEX_HOME 的 `sessions/`） | 读不到 | 读不到 | 读不到 | **全读得到** |
| 连 127.0.0.1 上的端口 | 连不上（EPERM） | 连得上 | 连不上 | 连得上 |

**结论：**
- 工作区可写档只开 `work/`、`output/`、`tmp/`，拒绝读取照样生效；断网时连本机回环都连不上。
- 完全访问就是没有沙箱：拒绝读取不生效，别的实例的 worktree、助手的 `runs/`、服务器上的 Claude 配置都读得到。和 8.3 卡片上写的风险一致。
- **这台服务器的 codex 0.169.0 拿不到"工作区可写"的电脑任务档位。**
  - `supportsHostWorkspaceWrite`（adapter-codex/src/config.ts:18-28）只认核对过的 0.171.0-alpha.13、0.172.0-alpha.2，0.169.0 只给只读和完全访问。
  - 上表"工作区可写"两列，是用 0.169.0 的 `codex sandbox` 跑 OpenDots 拼的权限配置，只说明配置本身对。
  - app-server 那层（thread/start 回报的 `writableRoots`、`excludeTmpdirEnvVar`，`checkSandbox` 核对）要装上核对过的版本才能在服务器上测。
- 断网电脑任务还关了 `web_search`、apps、plugins（配置和 app-server 参数里都有），`codex sandbox` 测不到，留到验收。
- 小问题：说明里 Node 那段还写着"Windows 沙箱中的 PowerShell/CIM 可能受限"（supervisor.ts:58），服务器是 Linux。不影响用。已在 `898c2025d4b2` 改成只在本机是 Windows 时写。
- 上表"工作区可写"两列是 0.169.0 的 `codex sandbox` 跑出来的，**没走到生产那条路**（0.169.0 上 OpenDots 根本不会派这一档），只能当配置对的证据。

## X13、X14 复核找出的问题和修复（2026-12-02，不调模型）

上面两节的实测有三处不足，复核时另找出三个真问题，本机 Linux 和服务器都受影响。修在 `898c2025d4b2`，规则写进 spec 8.3、8.4，实现记在 m7-impl-notes"2026-12-02 沙箱的三处修复"。

**实测本身的不足：**
- 实测用 root 跑的。root 的 `/run/user/` 下是所有用户的运行目录，非 root 的情况没测。
- X14 的"工作区可写"档在 0.169.0 上走不到生产那条路（见 X14 结论）。
- 有一步跑 `codex sandbox linux --help` 时没设临时的 CODEX_HOME，可能读过一次真的 `~/.codex`（`--help` 不写配置；当时核对过 `config.toml` 的哈希没变）。复核这一轮每次调 codex（含 `--help`）都设了临时 CODEX_HOME，没碰 `~/.codex`。

**问题一：权限配置名固定（高）。**
- Codex 把 `-c`（app-server 是 thread/start 的 `config`）、CODEX_HOME 的 `config.toml`、受信任项目的 `.codex/config.toml` 逐层深合并。
- 修之前：项目里放 `[permissions.opendots.filesystem]`，写 `"<home>/.opendots-remote" = "write"`，按 OpenDots 拼的 Agent 配置在沙箱里**写得进**助手的 `bin/<版本>/helper.mjs`（改成了别的内容）。项目检查的 `[permissions.opendots_check]` 一样。
- 项目层定义 `":workspace"`、`":read-only"`：Codex 报 "reserved built-in profile prefix"，起不来，不会放宽。项目层的 `default_permissions = "evil"`、`[sandbox_workspace_write] writable_roots` 对 `-P` 指定的配置没影响。
- 沙箱里的 Agent 改不了 worktree 根下的 `.codex/config.toml`（受保护），但能建 `sub/.codex/`。
- 修：Agent 每开一次会话一个 `opendots_<32 位随机十六进制>`，项目检查、沙箱探测每跑一次一个 `opendots_check_<32 位随机十六进制>`。
- 复测（同一份项目配置，名字换成随机的）：Agent、项目检查、加 `default_permissions` 的变体，写助手都是 "Read-only file system"。

**问题二：联网时 AF_UNIX 能连控制套接字（高）。**
- 断网的沙箱建不了 AF_UNIX 套接字；联网的放开了。
- 修之前（联网的工作区可写 Agent）：`systemd-run --pipe cat <拒绝读取的文件>` 打出了文件内容，`busctl --system list` 列得出总线，`/run/docker.sock`、`/var/run/docker.sock` 都回了版本。
- 修：存在的控制套接字加进拒绝读取（spec 8.4"控制套接字"），本机和服务器共用一份候选。
- 复测（本机那条清单、服务器那条清单各跑一次，服务器那条的 home 是假的）：`systemd-run`、`busctl` 都是 "Failed to connect to bus: Permission denied"，docker.sock 空回复；git、node、npm、写 worktree、连 127.0.0.1 的 TCP、curl 本机开的 http 服务都照常。项目检查那条（只读、工作区可写两档，联网）结果一样，工作目录照常读得到。

**问题三：清单里的符号链接让 bubblewrap 起不来（中）。**
- 修之前：清单里一条是指向目录的符号链接，报 "bwrap: Can't mount tmpfs on /newroot/..."；`/var/run/docker.sock`（`/var/run` 是 `/run` 的链接）报 "Can't create file at ..."。整个沙箱起不来，沙箱探测会判成"没有沙箱"。悬空的符号链接、路径上有链接但不存在的条目不出错。
- 修：存在的条目换成真实路径（服务器上经助手新加的 `fs.realpathBatch`），解析后是 `/` 或盖住要保护的目录的去掉并记警告；只读时盖住工作目录的不下发（审查第二轮改成报错，见下面）。
- 复测（假 home 里 `~/.ssh`、`~/.config/gh` 指到 home 外，`~/.aws` 指到 home 里的 dotfiles，`clients/` 下另一个实例是符号链接，`~/.gnupg` 悬空）：沙箱起得来，四个目标都 "Permission denied"。

**剩余风险（没修，记下）：**
- 抽象套接字、不认识的服务自己放的套接字挡不住；联网仍然是放宽。
- 清单在开会话时算，会话开着时新冒出来的套接字、实例目录、`helper.*` 要到下次开会话才拒绝。
- 受信任项目的 `.codex/config.toml` 还能配 MCP 服务、模型提供方。
- `CODEX_HOME/config.toml` 不拒绝（和本机一致）；CC Switch 的目录等 X10。
- 恢复时权限配置名会换，app-server 那层没实测（要起真线程），留到验收。
- 0.169.0 拿不到电脑任务"工作区可写"档，本来如此。
- macOS 本机的控制套接字、符号链接没处理（清单的这两项只在 Linux 上做）。

**审查第二轮（对抗式审查找出的四个问题，不调模型）：**
1. 只读时悄悄去掉盖住工作目录的条目（中，上面问题三的修法带进来的回归）：项目在整个拒绝的凭据目录里面（git 管的 `~/.claude`、`CODEX_HOME`）时，凭据整个可读（拒绝 `T/cfg`、工作目录 `T/cfg/proj`、只读，`cat T/cfg/cred` 打出了内容）；改之前是起不来（失败时关上）。工作区可写时条目正好等于工作目录、临时目录、写入根也会让它们变成拒绝读取。修：不再去掉，报错——只读的等于或者包含工作目录、可写的正好等于可写目录，Agent 打不开会话（`denyReadConflictProblem`，走打开失败那条路），检查这一条记失败、原因写进输出（`SandboxDenyReadConflictError`）；可写目录严格在拒绝读取的目录里面照旧（X13）。
2. 控制套接字的候选跟随符号链接（中）：`/tmp` 谁都能写，`ln -s /usr /tmp/.X11-unix` 就把 `/usr` 加进拒绝读取，所有沙箱命令 execvp Permission denied，探测判成没有沙箱。修：只解析上级目录（`/var/run` → `/run`），最后一级 lstat（服务器上 `fs.statBatch` follow=false），只留真套接字、真目录，要在 `/run`、`/var/run`、`/tmp`、`/var/lib`、`/var/snap` 下面，别的去掉记警告（`vetControlSockets`）。
3. 服务器的 `/tmp` 超过 1000 个条目时 `/tmp/ssh-*` 一个也找不到（中）：`fs.list` 截到 1000 个就算列不全，整个当没有。测试服务器的 `/tmp` 约 2.8 万个。修：`fs.list` 加 `prefix`，助手在截断之前筛；`/tmp` 按 `ssh-`、`/run/systemd` 按 `io.systemd.` 列。筛完还超过上限的记警告（spec 8.4 剩余风险）。服务器的 `SSH_AUTH_SOCK` 不在事实里，没另加。
4. 容器运行时的控制路径不全（低）：加整个 `/run/containerd/`、`/run/nri/`、`/run/docker/`、`/run/k3s/`、`/run/crio/`、`/run/buildkit/`、`/run/incus/`，和 `/var/run/cri-dockerd.sock`、`/var/lib/lxd/unix.socket`、`/run/udev/control`（都只在存在、不是符号链接时加）。复测（本机，真的 `codex sandbox`，联网、临时 CODEX_HOME、工作目录在临时目录里）：`/run/containerd/containerd.sock.ttrpc`、`/var/run/nri/nri.sock`、`/run/docker/metrics.sock` 沙箱外 root 连得上，沙箱里 Permission denied；git、node、`npm --version`、curl 本机开的 http 端口照常。

## 顺带看到的

- sshd 日志另有其他客户端的远程转发冲突，与本次验证无关。
- 主连接带 `ClearAllForwardings=yes`，配置里写的转发就不会生效，不受这个影响。

## 还没测的（要你同意或要先装东西）

| 项 | 卡在哪 |
| --- | --- |
| X7 Codex、Claude 连 `/mcp` 时发的 Host 头，认不认 `NO_PROXY` | 要先有转发端口（R1 块）和装好的 claude |
| X10 Claude：服务器 npm 装 SDK、`settingSources` | 服务器上还没装 claude |
| X12 clone 用服务器的 git 凭据 | 要一个能 clone 的仓库地址 |
| X13、X14 的 app-server 那层（thread/start 回报的沙箱、断网电脑任务关掉的工具） | `codex sandbox` 那层已测（见上）。app-server 要到验收真派活时看；电脑任务"工作区可写"档要服务器装核对过的 codex（0.171.0-alpha.13 或 0.172.0-alpha.2） |
| Linux 本机连服务器的情况 | 你定经 ssh 连自己（127.0.0.1），要你先给这台机器配一把连自己的密钥 |
