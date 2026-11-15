# Windows 上的开工前验证（D-148）

验证日期：2026-11-15。对应 m1-spec 第 11 节标"开工前"的四项：平台代为提交、停掉进程树、Codex 的 Windows 沙箱、`node:sqlite`。另外用一组读源码的 Agent 对照 Codex 0.169.0 的源码（`codex-rs/windows-sandbox-rs`、`mxc-sandbox`、`sandboxing`、`core/src/windows_sandbox*.rs`、`shell-command/src/shell_detect.rs` 等），每条结论都有一个反方 Agent 复核过。

## 环境

| 项 | 值 |
| --- | --- |
| 系统 | Windows 11，版本 10.0.26200.9974，中文界面 |
| Node | 24.22.3（另测了 26.13） |
| Codex | 0.169.0（npm 包 `@openai/codex` 里的 `codex-win32-x64`），附带 `codex-command-runner.exe`、`codex-windows-sandbox-setup.exe` |
| git | 2.55.0.windows.3 |
| PowerShell | 系统自带的 Windows PowerShell 5.1；另装了微软商店版 PowerShell 7.7（MSIX 打包，`WindowsApps\pwsh.exe`） |
| 本机代理 | 有，监听本机的一个端口 |

约束：所有东西放在单独的临时目录 `%USERPROFILE%\opendots-winspike` 里；不改你的 `~/.codex/config.toml` 和登录；不调模型；不复制 `auth.json`；需要管理员权限的初始化（`windowsSandbox/setupStart` 的 elevated 模式）没有执行，用的是你之前已经初始化好的沙箱账户。验证完删除临时目录。

不调模型能做的测试，全部通过 app-server 的 `command/exec`（带 `sandboxPolicy`）、`thread/shellCommand`、`windowsSandbox/readiness`，以及 `codex sandbox -P <配置>` 完成。

## 结论一览

| 验证项 | 结论 | 对设计的影响 |
| --- | --- | --- |
| 平台代为提交（D-136） | ✅ 通过 | 无 |
| 停掉进程树（D-138） | ✅ 沙箱里的命令可靠；⚠️ 不在沙箱里时，商店版 PowerShell 会跳出 Job | Job 要由一个原生小程序来建；结束时多扫一遍进程树（D-168） |
| `thread/resume`（杀掉进程之后） | ✅ 通过 | 无 |
| Codex 的 Windows 沙箱 | ⚠️ 三种实现差别很大，只有 `mxc` 和 `elevated` 能用 | 显式指定实现，不用 `unelevated`（D-164）；自己做就绪检查（D-165）；全平台一份拒绝读取列表（D-166） |
| `inherit = "core"` | ✅ 清楚了保留哪些变量；会去掉几个常用的系统变量 | 用 `set` 补上非机密的系统变量（D-167） |
| `node:sqlite` | ✅ 通过 | 建议 `synchronous=FULL`（D-169） |

## 1. `node:sqlite`

脚本见 `spikes/windows/sqlite-test.mjs`，在 Node 24.22.3 和 26.13 上各跑一次。

- SQLite 3.54.1（Node 24.22.3）/ 3.54.0（Node 26.13），编译选项含 `ENABLE_FTS5`、`ENABLE_FTS3`、`ENABLE_MATH_FUNCTIONS`、`THREADSAFE=1`、`DEFAULT_WAL_SYNCHRONOUS=2`。
- WAL、`STRICT`、`CHECK`、`RETURNING`、`json_extract` 都正常。`STRICT` 表对能无损转换的值（往 TEXT 列写整数 5）照常接受，这是 SQLite 的规定行为。
- 编译时关闭了"双引号当字符串"（DQS=0）：SQL 里的字符串常量必须用单引号，双引号只表示标识符。
- 路径里有中文和空格没问题。
- 性能（每条命令一个事务，事务里 5 条语句，模拟"写事件 + 更新快照 + 写回执"）：
  - `synchronous=NORMAL`：每秒 4515–5208 条命令；
  - `synchronous=FULL`：每秒 1040–1272 条命令；
  - 10 万行批量写入 1.75–2.85 秒。
- 写的同时另开连接读：读到的是写之前的快照，提交后才看到新数据。
- 事务进行到一半时强杀进程：已提交的 500 行都在，未提交的一行都没有，`integrity_check` 为 ok。
- 全文检索：`unicode61` 分词器搜不到中文词；`trigram` 能搜 3 个字及以上的中文，2 个字的要退回 `LIKE`。design.md 第 520 行已经是这么写的。

**建议：** 用 `synchronous=FULL`。`NORMAL` 在断电时可能丢掉最后几次提交，而这些提交对应的动作（启动进程、提交 git）可能已经执行了，重启后对账会对不上。`FULL` 每秒一千多条命令，对单用户的平台绰绰有余。

## 2. 平台代为提交（D-136）

在一个 git 仓库 `ws1` 和它的 worktree `ws2/wt1` 里，用 `codex sandbox -P :workspace` 和 `command/exec`（`workspaceWrite`）分别在三种沙箱实现下测试：

- 沙箱里写 `.git` 目录：拒绝访问；`git commit` 失败（`index.lock` Permission denied）。
- worktree 里的 `.git` 文件同样写不了。
- 沙箱外，平台以你的账户执行 `git add`、`git commit`：正常。
- Codex 在 `.git` 上为沙箱的 SID 加了拒绝写入的 ACE（`W,D,Rc,DC`），在工作区上为一个能力 SID 加了修改权限（`(OI)(CI)(M)`）。这些 ACE 在命令结束后仍然保留，不影响你自己的账户。

源码里的一个补充：工作区里还没有 `.git` 时，Agent 可以自己建一个（包括 hooks 和 config），之后平台的 git 会执行它们。m1-spec 的流程是先建 worktree 再启动 Agent，不会出现这种情况；6.7 的 git 加固也会关掉 hooks。

## 3. 停掉进程树（D-138）

Node 没有 Job 对象的接口，所以写了一个 C# 小程序 `jobrun`（源码 `spikes/windows/jobrun.cs`，用系统自带的 PowerShell 5.1 编译：`Add-Type -Path jobrun.cs -OutputAssembly jobrun.exe -OutputType ConsoleApplication`，不需要另装 .NET SDK）：

- `jobrun <Job 名> <命令...>`：建一个命名 Job，设 `KILL_ON_JOB_CLOSE`；用 `CREATE_SUSPENDED` 启动子进程，放进 Job 后再恢复运行，然后等它结束，返回它的退出码。
- `jobrun --list <名字>` 列出 Job 里的进程号；`jobrun --terminate <名字>` 结束整个 Job。
- 环境变量 `JOB_DESKTOP_POLICY=2` 时，用 `PROC_THREAD_ATTRIBUTE_DESKTOP_APP_POLICY`（`0x20012`）设 `PROCESS_CREATION_DESKTOP_APP_BREAKAWAY_DISABLE_PROCESS_TREE`。

### 3.1 沙箱里的命令

app-server 跑在 `jobrun` 里，用 `command/exec` 执行 `node long.cjs`（它再启动一个孙进程，并写下自己和孙进程的进程号），三种沙箱实现都测了：

- 所有进程都在我们的 Job 里：`codex.exe`、`codex-command-runner.exe`（elevated）、`conhost.exe`、node、孙进程。elevated 下孙进程以 `CodexSandboxOffline` 账户运行，照样在 Job 里。
- 结束 Job 后，一个都不剩。不需要给 Job 设 `BREAKAWAY_OK`。
- 源码核对：Codex 自己的 Job 设了 `KILL_ON_JOB_CLOSE | BREAKAWAY_OK`，通过 `PROC_THREAD_ATTRIBUTE_JOB_LIST` 在创建时挂上；它没有用 `CREATE_BREAKAWAY_FROM_JOB`。Windows 8 起支持嵌套 Job，外层 Job 结束时内层的进程一起结束。外层 Job **不能**设 UI 限制（`JobObjectBasicUIRestrictions`），否则 Codex 和 MXC 挂内层 Job 会失败，所有沙箱命令都会拒绝运行。

### 3.2 `thread/resume`

新建一个专用 `CODEX_HOME`（没有登录），`thread/start` → `thread/shellCommand` → 结束 Job → 起一个新的 app-server → `thread/resume`：成功，之后再执行 `thread/shellCommand` 也正常。源码复核：被强杀后恢复是支持的；如果旧进程还没完全退出，可能遇到"有别的写入者"的冲突，退避重试几秒即可。所以重启前要等旧进程的句柄真正结束。

### 3.3 商店版 PowerShell 会跳出 Job

这是这次唯一没通过的一点。

- `jobrun` 直接启动商店版 `pwsh.exe`，pwsh 本身在 Job 里，但它启动的子进程（`ping`）不在 Job 里，结束 Job 后还活着。系统自带的 `powershell.exe`、`cmd.exe` 没有这个问题。原因是 MSIX 打包的应用默认让子进程脱离"桌面应用运行环境"。
- `JOB_DESKTOP_POLICY=2` 能修好直接启动的情况：pwsh 的子进程留在 Job 里，一起结束。
- 但经过 Codex 启动时，即使根进程设了这个策略，**pwsh 本身就不在 Job 里**（它的父进程 `codex.exe` 在 Job 里）。`thread/shellCommand` 和"完全访问"下的 `command/exec` 都是这样。把 `WindowsApps` 从 PATH 里去掉也没用，`thread/shellCommand` 照样用商店版 pwsh。
- 沙箱里的命令不受影响：Codex 0.169 的 `fallback_powershell_shell_for_windows_sandbox` 在沙箱里会避开商店版 PowerShell，改用非打包的 pwsh 或 `powershell.exe`。直接在沙箱里执行商店版 `pwsh.exe` 三种实现都会失败（unelevated：`CreateProcessAsUserW failed: 5`；mxc：明确提示打包应用不能在沙箱容器里运行；elevated：`CreateProcessAsUserW failed: 2`）。
- 在 Job 里用 `command/exec` 显式执行 `powershell.exe`（完全访问）：在 Job 里，能结束。

**影响：** 只影响不在沙箱里的命令，也就是"完全访问"的 Agent，以及 OpenDots 不会用到的 `thread/shellCommand`。这类 Agent 启动的 PowerShell 在结束 Job 时会漏掉。

**补救（D-168）：** 结束 Job 之前，先按父进程号把进程树扫一遍：从 Job 里的进程出发，找出所有不在 Job 里的后代（用创建时间核对，防止进程号被复用后认错），先结束它们，再结束 Job。漏掉的 pwsh 的父进程是还在 Job 里的 `codex.exe`，所以能扫到。这一步要在实现进程管理器时再验证一次。

## 4. Codex 的 Windows 沙箱

### 4.1 三种实现

用 `-c windows.sandbox="<实现>"` 选择；不设时**没有沙箱**。`features.prefer_mxc`（开发中，默认关）打开、而且 MXC 可用时，会悄悄把 `elevated` 换成 `mxc`。

| | unelevated | elevated | mxc |
| --- | --- | --- | --- |
| 原理 | 受限令牌，同一个用户 | 单独的本地账户 `CodexSandboxOffline` / `Online`，经 `codex-command-runner.exe` 启动 | 微软的 Execution Containers（PSEC 接口） |
| 需要初始化 | 不需要 | 一次管理员授权（UAC），建账户、用户组、防火墙规则 | 不需要 |
| 拒绝读取 | ❌ 带拒绝条目的配置一律拒绝运行："Restricted read-only access requires the elevated Windows sandbox backend" | ✅ 目录和单个文件都行 | ✅ 目录和单个文件都行 |
| 不带拒绝条目时读工作区外 | 能读 | 按授权 | 按授权 |
| 断网 | ❌ 只是把代理变量设成 `127.0.0.1:9`；直连 HTTPS 返回 200，本机代理也连得上 | ⚠️ 直连被拒（EACCES），但初始化时记下的本机代理端口仍然连得上 | ✅ DNS 都解析不了，本机代理也连不上 |
| 联网 | 正常 | 正常 | 正常 |
| 速度 | 快 | 慢：`codex sandbox` 每次约 3.3 秒，`command/exec` 一条简单命令约 8.8 秒；某个目录第一次用时可能卡很久 | 快：约 0.47 秒 |
| 留下的痕迹 | `.git` 和工作区上的 ACE | 在工作区和授权的根目录上加 `CodexSandboxUsers` 的读取 ACE，在拒绝的路径上加拒绝读取 ACE，都会一直保留 | 没看到持久的 ACL 改动 |

几处细节：

- elevated 的拒绝读取状态记在 `CODEX_HOME/.sandbox/deny_read_acl_state.json`，只记最近一次的拒绝列表。源码复核：用户组的 SID 是整台机器共用的，换一个拒绝列表启动，会撤掉上一组的 ACE，直到下一次启动时再加回来；实测还见过旧的目录拒绝条目没撤干净。所以**同一个 `CODEX_HOME` 下所有配置的拒绝列表必须完全一样**，包括项目检查用的 `codex sandbox -P`。
- 拒绝的路径如果是一个还不存在的文件，elevated 会建一个同名的**目录**。所以主密钥文件这类路径要先建好文件。
- elevated 的初始化会重置那两个固定名字的账户的密码。几个 `CODEX_HOME` 各自初始化，会互相让对方存的密码失效，然后反复弹 UAC。所以 OpenDots 和你自己的 Codex 要共用一个 `CODEX_HOME`，或者用 mxc。
- elevated 下 `os.userInfo()` 会抛 ENOMEM（沙箱账户没有完整的用户资料），要用 `USERNAME` 环境变量。
- 三种实现下，沙箱里用 Schannel 的 HTTPS（`curl.exe`、配置成 schannel 的 git）都失败：`SEC_E_NO_CREDENTIALS`。Node 自带的 OpenSSL 正常。初始化命令（比如 `pnpm install`）不受影响，但用 Windows 证书库的工具会受影响。
- MXC 在这台机器（26200）上可用，而且支持原生的拒绝路径。源码里没有写最低系统版本；网上的资料说 MXC 面向 Windows 11 24H2（26100）及以上，有的版本会报 `0x80070020`。所以要按 D-165 做实际探测，不能按版本号判断。

### 4.2 `windowsSandbox/readiness` 和 `setupStart`

- 结果按 `CODEX_HOME` 算：你的 `~/.codex` 三种实现都报 `ready`；一个新建的 `CODEX_HOME` 报 `notConfigured`。
- 源码：unelevated 的 `ready` 没有意义；elevated 的 `ready` 只表示两个 JSON 文件存在、版本号是 5。Codex 升级改了版本号就会变成 `updateRequired`。
- `setupStart` 是异步的：立即返回，完成时发 `windowsSandbox/setupCompleted`。elevated 会等 UAC，没有超时；unelevated 不需要交互。它会改 `CODEX_HOME/config.toml`。
- 没就绪时：在新的 `CODEX_HOME` 里用 workspace-write 调 `thread/start`，**响应里的沙箱悄悄变成了 `readOnly`**（你的 `~/.codex` 里返回的是 `workspaceWrite`）。D-162 要求核对响应里的沙箱，这一条很关键。
- `command/exec` 在没就绪的 `CODEX_HOME` 里带 workspaceWrite 仍然能执行，实际用的什么沙箱看不出来。源码：`windows.sandbox` 没设时，`command/exec` 根本不进沙箱。

### 4.3 `inherit = "core"` 在 Windows 上保留的变量

实测（`set` 输出）和源码（`protocol/src/shell_environment.rs` 的 `WINDOWS_CORE_ENV_VARS`）一致，名字不分大小写：

- **保留：** `APPDATA`、`COMSPEC`、`HOMEDRIVE`、`HOMEPATH`、`LOCALAPPDATA`、`PATH`、`PATHEXT`、`PROGRAMDATA`、`PROGRAMFILES`、`PROGRAMFILES(X86)`、`PROGRAMW6432`、`SYSTEMDRIVE`、`SYSTEMROOT`、`TEMP`、`TMP`、`USERDOMAIN`、`USERNAME`、`USERPROFILE`、`WINDIR`。没有 `PATHEXT` 时补上 `.COM;.EXE;.BAT;.CMD`。
- **Codex 自己加的：** `GIT_*_PROXY`、`GIT_SSH_COMMAND`、`PAGER=cat`、`LESS`、`NPM_CONFIG_OFFLINE`、`PIP_*`、`CARGO_NET_OFFLINE`、`NO_PROXY`、`SBX_NONET_ACTIVE`、`ALL_PROXY`（断网时），以及 `CODEX_PERMISSION_PROFILE`、`GIT_CONFIG_*`（safe.directory）。联网时代理变量被去掉，需要的话用 `set` 补。
- **被去掉、可能影响工具的：** `OS`、`NUMBER_OF_PROCESSORS`、`COMPUTERNAME`、`PROCESSOR_ARCHITECTURE` 等 `PROCESSOR_*`、`PSModulePath`、`PUBLIC`、`ALLUSERSPROFILE`。node-gyp、Python、MSBuild、PowerShell 模块可能用到这些。
- 默认策略（不设 `inherit = "core"`）会把 `FOO_API_KEY`、`MY_TOKEN` 这类变量传进去，所以 `core` 必须设。
- 源码补充：过滤的输入是 app-server 进程自己的环境，启动时它还会读 `CODEX_HOME/.env`（不以 `CODEX_` 开头的键都设进环境），并在 PATH 前面加一个放 `apply_patch.bat` 的目录。OpenDots 启动 app-server 时要给一个干净的环境，并且知道 `.env` 的存在。
- `command/exec` 不用线程级的 `shell_environment_policy`，要在启动 app-server 时用 `-c` 传。`codex sandbox` 同样要用 `-c` 传。

## 5. 对设计的修改

按"不推翻已定的决定"的规则，下面这些写成新的决定 D-164 到 D-169，m1-spec 对应的地方同步修改。哪些是你需要拍板的，在 decisions.md 里标了"待你确认"，先按推荐实现，做成可以配置的。

1. **D-164 Windows 沙箱实现：** OpenDots 显式设 `windows.sandbox`，不用 `unelevated`（它做不到拒绝读取，断网也是假的）。优先 `mxc`（探测通过时），否则 `elevated`。不打开 `features.prefer_mxc`。`setupStart` 只用 `elevated` 模式。
2. **D-165 就绪检查：** 不只看 `windowsSandbox/readiness`。启动时和派第一个 Agent 前，用 `codex sandbox -P <平台的配置>` 跑一条探测命令：能写工作区、写不了 `.git`、读不到拒绝的路径。不通过就不派 Agent，网页上说明原因。
3. **D-166 一份拒绝读取列表：** 所有 Agent 和项目检查共用一个 `CODEX_HOME`、一份完全相同的拒绝列表；拒绝的文件先建好。m1-spec 4.4、4.6 里"退回到专用 `CODEX_HOME`"的后备方案，在 Windows 的 elevated 下不可行，只在 mxc 下可以考虑。
4. **D-167 环境变量：** `inherit = "core"` 之外，用 `set` 补上 `OS`、`NUMBER_OF_PROCESSORS`、`PROCESSOR_ARCHITECTURE`、`PSModulePath`、`ALLUSERSPROFILE`、`PUBLIC`，取值从平台自己的环境里读。`exclude` 里显式加上 `*_PROXY`、`CODEX_*`、`OPENDOTS_*`。启动 app-server 时给一个干净的环境。
5. **D-168 Job 对象：** Windows 上由一个 C# 小程序建 Job（首次运行时用系统自带的 PowerShell 编译，打包时预编译）。根进程设 `DESKTOP_APP_BREAKAWAY_DISABLE_PROCESS_TREE`；Job 不设 `BREAKAWAY_OK` 和 UI 限制；结束时先扫进程树，结束 Job 外的后代，再结束 Job。
6. **D-169 `synchronous=FULL`。**

## 复现

脚本放在 `spikes/windows/`：

- `jobrun.cs`：Job 小程序。
- `sqlite-test.mjs`：`node:sqlite` 的全部测试。

其余一次性脚本（app-server 的最小 JSON-RPC 客户端、`command/exec` 和 `codex sandbox` 的探测、Job 端到端测试）没有收进仓库，做法都写在上面。关键命令：

```powershell
# 三种实现下的探测（probe.cjs 打印环境变量，尝试连外网和本机代理、读 .git 和拒绝的文件、写工作区）
codex sandbox -C ws1 -c 'windows.sandbox="mxc"' -c 'permissions.od={extends=":workspace", filesystem={"C:\\...\\outside"="deny"}, network={enabled=false}}' -P od -- node probe.cjs

# Job 端到端：app-server 在 jobrun 里，command/exec 一个会启动孙进程的命令，然后结束 Job、用 tasklist 核对
jobrun.exe Local\odjob-test codex.exe app-server -c 'windows.sandbox="elevated"'
```

## 清理

验证结束后删除了 `%USERPROFILE%\opendots-winspike`，上面的测试 ACE 随目录一起消失。你的 `~/.codex/.sandbox/deny_read_acl_state.json` 里还记着一条已经不存在的路径（`opendots-winspike\outside\secret.txt`），无害，下次 elevated 启动时会被新的列表覆盖。
