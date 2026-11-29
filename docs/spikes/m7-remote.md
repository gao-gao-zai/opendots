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

## 顺带看到的

- sshd 日志另有其他客户端的远程转发冲突，与本次验证无关。
- 主连接带 `ClearAllForwardings=yes`，配置里写的转发就不会生效，不受这个影响。

## 还没测的（要你同意或要先装东西）

| 项 | 卡在哪 |
| --- | --- |
| X7 Codex、Claude 连 `/mcp` 时发的 Host 头，认不认 `NO_PROXY` | 要先有转发端口（R1 块）和装好的 claude |
| X10 Claude：服务器 npm 装 SDK、`settingSources` | 服务器上还没装 claude |
| X12 clone 用服务器的 git 凭据 | 要一个能 clone 的仓库地址 |
| X13 拒绝读取和可写目录谁优先、X14 电脑任务两个档位 | 要 OpenDots 拼出来的 Codex 配置（A1、O1 块），实现时在真服务器上补测 |
| Linux 本机连服务器的情况 | 你定经 ssh 连自己（127.0.0.1），要你先给这台机器配一把连自己的密钥 |
