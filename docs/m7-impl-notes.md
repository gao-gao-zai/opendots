# 里程碑 7 实现笔记

这份笔记记录写代码时对 [m7-spec.md](./m7-spec.md)（v0.3）的补充和细化：spec 没写到的、写得和代码对不上的、实现时必须定下来的，以及还留着的问题。决定是 `decisions.md` 第三十九节的 D-343～D-355，写代码时没有新加决定。实测记录在 [spikes/m7-remote.md](./spikes/m7-remote.md)。

规格第 21 节分块，分三批写，每块一个 Agent，按依赖合并：

| 批 | 块 | 合到 |
| --- | --- | --- |
| 第一批 | K1、K2、K3、K4、H1、C1、H2、T1、E1、F1、C2 | main `438463343aad` |
| 第二批 | P1、G1、R1、L1、U1、D1、G2、W1、A1、O1，加 P1、R1 的复核修复和测试编号的修复 | main `fa26a44cfdae` |
| 第三批 | F2、N1、A2、U2、B1、S1、Z1 | Z1 的整合分支 |

第三批里 N1（没有沙箱的服务器）和 F2（前两批的遗留）不在第 21 节的表里，是第二批之后补的块。X0 的实测做了第一轮（X1～X6、X8、X9、X11，见实测记录），V 还没做。

## 各块的偏差

下面只列和规格不一样、或者规格没写、由实现定下来的。按块列。

### K1 合同

- `machine.*` 和 `project.clone` 在 core 里先是拒绝占位，K3、K4、L1 再接上真的处理。
- 主动加的保护：`project.create` 带 machineId、host 目标带 machineId 都拒绝；本机 ProcessManager 遇到不是本机的 machine 直接抛错。
- Machine 多了 `lastReadyAt`（13.1 要用）。两条确认命令带上你看到的那份值：`confirm_host_key` 带指纹，`confirm_identity` 带身份。
- 格式由实现定：BootId 是 32 位十六进制（去掉横线），instanceId 是 32 位小写十六进制；MachineFacts 的结构、`remote:` 容器前缀的写法。
- 工具集版本从 7 改成 8。

### K2 迁移和读模型

- 搬数据目录、改写路径跳过远端的范围比 12.5 大：凡是带 machineId 的实体都跳过，core 的搬家说明、清会话也跳过服务器上的 Agent。
- 实例编号的投影只认第一条，多出来的事件改不了编号。
- 表里本机的 machine_id 存空串，实体里是 null，按机器筛时换回 null。
- agent_runtimes 多加了按机器的索引。

### K3 core 机器命令

- 补了 `machine.probe`（what: host_key 或 facts）、`machine.connect`（action: connect、disconnect、reconnect）、`machine.install_sdk` 三个动作，排在 `machine:<编号>` 队列上。
- 确认指纹后自动连一次，确认身份后重连一次；停用时断开、启用时连接；改别名、端口、设置不自动重连，下次连接生效。
- 删机器比 4.5 末条更严：还要求这台机器上没有没停下的 Agent。没 Agent 用过的远端条目删掉，用过的停用留着，名字改成"Codex@<名>（服务器已删除）"（撞了加序号），让出名字，以后还能登记同名的服务器。删机器时排的断开（断 ssh、关转发、删主机密钥行）执行器照常做，不当成"机器已删、动作没做"。
- 任务单要先定方案（ask_before_design_build）时，服务器上的 Codex@<机器>、Claude@<机器> 按本机内置的 Codex、Claude 绑定和核对单模型授权（`singleExecutor`）：服务器上的项目用不了工作流、批不了新方案，没定方案的用默认执行者派，提示不再叫去申请方案。
- 搬数据目录时，服务器上的项目的合并（Merge 没有 machineId）的 checkedOutAt 也不改写（按项目的 machineId 认）。
- 远端 `project.create` 在 core 里另核对：机器在、连着、路径是 posix 绝对路径、是 git 仓库。
- 条目换算时默认条目是 ACP 的，按 Codex 换（规格没说）。
- 工作流碰到服务器上的 Agent、工作区或项目，一律报 `config_mismatch`。

### K4 core 断线和写锁

- `process.started` 提前带上 machineId；core 核对容器前缀和机器一致。
- 进程记录占写锁时，只读 Agent 的、调用者自己的、会话还加载着的 Agent 的进程不算，不然本机空闲会话会挡住同一工作区 10 分钟。
- 断线时会话还加载着的 Agent 一起处理；只有原来是 ready 的断开、或者停下了 Agent 才发通知，免得退避重连时刷屏。
- `machine.cleaned` 加两条防护：这次连上之后起的进程不认；同一个编号报在几处的，按 stuck、unknown、unmentioned、gone 的顺序认第一处。
- 放弃进程时"未确认，你放弃了"写在给 Dot 的消息和命令结果里，进程记录上没有说明字段。
- 推不出机器的动作，在租约里当成和每台机器都冲突。
- 没有沙箱按 `facts.sandbox.state === "unavailable"` 判断。

### H1 助手包和协议

- 收的一头总缓冲 32 MiB 没做成硬断开：按通道收超额度就断开，补额度时让合计不超过 32 MiB。发的一头控制帧队列超 32 MiB 断开。
- 心跳按收到任何字节续，比规格宽松一点。
- `run.sh` 把随机数经命令行交给助手（`node helper.mjs <实例编号> <随机数>`），助手核对 HELLO。
- HELLO 的限额两边要完全相等，不协商；多带 helperVersion（助手文件的 sha256）。
- 包约 214 KB，大头是 zod，没换 zod/mini。

### C1 ssh 和引导

- 安装命令只写在实测服务器（Ubuntu 24.04）上核对过的：`apt-get install -y git`、`apt-get install -y bubblewrap`、`npm install -g @openai/codex`。NodeSource、git-core PPA 只给链接；dnf 系和 claude 的安装只给文档。
- ssh 参数比 14.1 多一项 `GlobalKnownHostsFile`；用户配置里的 `KnownHostsCommand` 没覆盖（OpenSSH 8.5 之前不认这个选项）。
- 握手超时默认 15 秒；规范化多删 NUL。

### H2 助手管进程

- 断线收尾只删 scratch，不删运行记录，下次连上照 4.4 报回本机。重连判成没了的记录等本机第一条请求到了再删。
- 单实例锁用 O_EXCL 建锁文件（Node 没有 flock），两个新助手同时破同一把陈旧锁有很小的竞态，删前再核对一次。
- remote-helper 依赖 server 的进程代码（linux.ts 等），后来 server 又依赖 remote-helper 的协议，pnpm 报循环依赖的警告，能用。
- 运行记录存启动滴答原值，多存 identity、marker、descendants、phase。只对上启动时间、对不上命令行的报"不知道"、不杀；这条连接自己起的只看启动时间。
- `proc.spawn` 用三个通道；`/proc` 改成同步读（高负载下异步读太慢）。

### T1 假远端测试台

- 拿指纹的 ssh 参数由 T1 定（规格 14.2 没逐项列），C1 照这个拼。
- 假 ssh 卡死参数的形式：`-o` 分两个参数、键=值、`--` 后正好两个参数。ServerAliveCountMax 用规格的 4。
- 助手包按来源哈希缓存在 `node_modules/.cache/opendots-testkit/` 下。B1 后来加了 vitest 的 globalSetup，开跑前打一次。
- 假远端的环境里 HOME 是临时 home，只设在假远端起的子进程上。

### E1 执行器

- 机器相关的四种动作先用一份清单排进 `machine:<编号>` 队列，带 machineId 就自动按机器排。
- `wakeMachine` 放在执行器的提交通知里，只在机器从别的状态变成 ready 时唤醒。
- 机器删了，这台机器上还没做的动作记失败，failureKind 用 other；记着哪些机器被删的表只在内存里。
- 排在别的队列、但在服务器上做的动作，按 payload 查读模型推机器（effect-machine.ts）。

### F1 现有读文件问题

- 场景 29 原来断言"工作区内的符号链接照常读"，和 7.6 冲突，按规格改成拒绝。
- `.git` 的判断扩成路径里任何一段（不分大小写），也查 realpath 之后的路径。会挡住子模块下的 `sub/.git/x.md`。
- 中间目录经符号链接、仍在工作区内的不拒绝，只对最后一段不跟随。
- 已跟踪文件的 git diff 没加大小上限。

### C2 连接管理

- 身份变了直接断开，不认这次的清理结果。unsupported 不自动重试，启动时仍试连一次。
- ready 和不自动重试的状态马上提交，不走一分钟去抖。
- 重新检测用短 ssh 再跑一次探测脚本，不用助手的 `facts.refresh`。
- 正常关闭时提交 offline（"OpenDots 关闭了"）；启动时把上次残留的 ready、connecting 记成 offline（"OpenDots 重启了，重新连接"）。
- 拿到但没确认的主机密钥存在 `<数据目录>/remote/pending_known_hosts`。

### P1 远端进程

- 断线时 lost 的退出要先等连接把 offline 交给 core（最多 5 秒），保证 core 先处理断线。
- 本机确认不了远端记录，一律算没确认，等重连后由连接管理报 `machine.cleaned`。
- 判断远端记录看 `remote:` 前缀或带 machineId，比规格只看前缀严。
- 助手发来的 `proc.exited` 校验不过时按协议错误断开。
- 复核修复：起进程和断线撞在一起时补报断线；ready 前等旧连接的登记；core 的 ready 总是重算 since；握手后、ready 前断了按连接失败退避。
- 遗留修复 GA：握手超时照连接失败退避重连。重连时等旧连接的登记超时（10 秒）不再照样报 ready，按连接失败退避重连：那条会话没发过请求，助手不删它报的运行记录，下次握手再报，那时已落库，照常确认、放锁。万一新连接 ready 后才有晚到的登记，断开、退避重连；助手报过"没了"而当时本机不认识的编号，registry 记着（每台最多 4096 个，只在内存里），以后它 running、助手没提时照样算没了。

### G1 Host 端口和 git

- Host 比规格多 kind、machineId、env、dirs。服务器上的 readSmallFile、unlink、copy 不支持，对应的操作归 G2 的 `ws.*`。
- `git.run`：stdout、stderr 各一个通道，stdin 放在参数里（最多 512 KiB），stderr 只留 1 MiB，超时外再兜底 30 秒。
- 助手只认文件名是 git、realpath 不变、可执行的 git；机器设置里填了路径的必须是那个。
- 助手建目录 0700、写文件 0600。
- lint 只管 host.ts、exec.ts、backend.ts、registry.ts 四个文件，没管整个 `S/remote/`。

### G2 工作区动作

- Host 加了 worktree 操作（copyIgnored、removeWorktreeDir、unlockIndex）。`ws.removeWorktreeDir` 也允许删空目录。
- 服务器上读不了文件，verifyWorktree 改用 `git rev-parse --absolute-git-dir` 加目录核对。
- 远端陈旧锁只处理有活动证据的工作区；stale 的证据由助手启动时清平台进程、加上锁早于助手启动来定。
- 新加 settled 门：清理、锁处理做完才跑检查点、merge.apply，做完唤醒。
- 归档服务器上的 Agent 时，私有临时目录经助手删。

### W1 检查和沙箱探测

- 探测放在助手一侧（新 op `sandbox.probe`），网络那项在服务器上开端口核对。
- 检查随连接断了时不另记检查记录，抛机器不可用、不算尝试次数，连上清理完后重跑。清理没做完、工作区有确认不了的进程时也推迟。
- 8.4 的服务器拒绝读取清单在 W1 实现（分块表里归 A1）。CC Switch 的目录没加，等 X10。
- SpawnSpec 加 `deadlineMs`，服务器上的时限是本机时限加 5 秒。

### R1 转发

- 令牌的机器参数必填，同一代重发时机器对不上直接抛错。
- 转发上的请求三层把关：入口网关、`handleIngress`、Node 本身不接 CONNECT。
- 通道上补了 setTimeout 等方法，让 keep-alive 空闲超时生效。复核修复：在不监听的 http.Server 上发 listening，让 Node 的请求头、请求超时检查生效（请求头 10 秒、整个请求 30 秒）；补了 destroySoon，对方不关时 2 秒后重置。
- 助手的转发端口开不起来时这次握手失败，按普通断线重连。

### L1 clone

- 项目由 core 处理 clone 结果时直接登记，不走 `project.create`（那条只许你发）。
- clone 完由助手回 realpath 和 HEAD 指的分支；HEAD 不指分支时用你给的分支，没给用 main。
- clone 进程归助手自己管，不进本机数据库；临时目录可以在实例目录外，名字有固定格式。
- scp 写法要带 `user@`；带口令的地址一律拒绝。平台重启后 clone 取消，不自动重试；机器没连着直接失败。
- 进度在服务器进程内存里（每台机器最近 20 次），没进读模型。

### U1 网页：机器页

- 补了机器的读接口 `GET /machines`、`/machines/:id`，返回 MachineView（加上检测表、没确认的进程、活着的 Agent 等）。
- 检测表由服务端按 MachineFacts 现算。codex、claude 的登录状态两行后来由 GB 补上（见 GB 一节）。
- 装 SDK、探测的进度是排队、正在做两种状态，没有百分比。
- 删机器后给的命令用 `~/.opendots-remote/clients/<实例编号>`。

### D1 Dot 读

- git 低于 2.38 的拒绝放在 HTTP 层（project.create 的合同没有版本字段），绕开 HTTP 提交的不会被挡。GB 在 core 里按事实补挡了一层。
- `ws.probeProject` 多回 gitVersion、isDir；`ws.read`、`ws.docDiff` 多回 docPath，本机按它再判一遍文档规则。
- 信息搜集的本地读取，绑定的项目里有服务器上的就整体拒绝，提示用 workspaceIds 指定本机的。
- 脱敏照本机的 `workspace_read`，没另加。

### A1 Codex 远端

- 汇报地址按机器给在 A1 里接上；拿不到转发端口时抛机器不可用。
- 登录环境（`$SHELL -lc 'env -0'`）第一次真要用时才读，读一次留着。
- 机器设置里没填代理时，app-server 的代理由助手从登录环境填。联网 Agent 执行的命令（遗留修复 GA）：本机只给名字（`OpenSessionInput.inheritEnv`，八个代理变量），线程配置改成 `inherit = "all"`、`include_only` 只留 Codex core 那几个、这些名字和 `set` 的名字，`exclude` 去掉 `*_PROXY`；值从 app-server 的环境里带，不回本机。NO_PROXY 由助手并上回环地址。名字带 KEY、SECRET、TOKEN 的会被 Codex 默认过滤挡掉，直接报错（代理变量名不受影响，测试核对过）。填了代理的照旧经 `set` 给值。
- 密钥绊线只比 8 个字以上的值。CODEX_HOME 列不出来时整个目录拒绝读取。

### O1 服务器电脑任务

- `hostEnv.*` 只带 agentId 和环境代数，路径由助手算，本机另算一份核对。
- 服务器上的电脑任务不另建临时目录，直接用环境里的 tmp。
- 电脑任务的名额按机器单列，上限取机器设置。机器删了、被移出 Dot 的 `hostMachineIds`，排队中的电脑任务转为失败。
- `dot.update` 收 `hostMachineIds` 时去重、核对；总 Dot 不能填；外部程序令牌只能原样写回。

### N1 没有沙箱的服务器（第三批）

- 服务器上的 Codex 等沙箱探测完才派。每次连上、重新检测、你确认身份变了，都先把沙箱结果清成"还没探测完"再探测，不沿用上次的。
- 排队时探测成"用不了"：还没开始、不是完全访问的转为失败并告诉 Dot；完全访问的撤掉没写风险的卡片，重建写明风险的（批过的普通卡也要重批）。Dot、外部程序、工作流都绕不过。
- 你在网页上直接新建的完全访问，只有新建时就已经探测成"用不了"才不另要批。
- 已经开始干活、会话没加载着、不是完全访问的，探测成"用不了"后再要干活时转为失败，只告诉 Dot 一次。
- 沙箱探测本身出错：不提交，按 10 秒、30 秒、1、2、5 分钟自动再试，机器页写出错误。
- 主机写入租约：没有沙箱时，Codex 工作区任务的完全访问改拿共享；电脑任务、Claude 照旧独占。

### A2 Claude 远端（第三批）

- 助手核对 runner 的路径和 sha256，对不上报 runner_mismatch。
- `claude.installSdk` 用服务器的 npm 照 m4-spec 5.2 的参数装四个包到暂存目录，核对后换进 `claude-sdk/<版本>/`；npm 的 PATH 最前面放选中的 node 所在目录。
- 测过的 SDK 版本用不了时，取能用的里版本号最高的。
- "读服务器上的用户设置"默认关，X10 核实 OpenDots 的权限设置盖得住之前不默认开。
- 拒绝读取清单只留一份：总是拒绝 `~/.claude/.credentials.json`、`~/.claude.json`、`~/.codex/auth.json`、探测到的 CODEX_HOME 的 auth.json；CODEX_HOME 按条目算。
- 服务器上的出错信息回本机前去掉地址里的 `user:pass@`，再按登录环境填进来的值打码。
- 已知：runner 的进程环境里可能有服务器的 `ANTHROPIC_*`（写在注释里）。

### U2 网页：其他页面（第三批）

- 网页发起 clone 新加 `POST /machines/:id/clone`，只认网页会话。
- `AgentHostEnvironmentView` 加可选的 `unreachableMachine`；通知分类加"机器连接"，默认开。
- 没有沙箱的服务器上，新建 Agent 表单只剩完全访问，写明风险；没探测完的写明以后怎么办。
- clone 刚发出去、进度里还没有时接着拉，最多 2 分钟。

### F2 遗留修复（第三批）

- 测试建的 systemd slice、scope 测完停掉：`S/process/linux.ts` 在设了 `OPENDOTS_TEST_UNIT_KEYS_FILE` 时把实例键记进名单，正常运行没有这个变量，不做任何事。testkit 的 setupFile 每个文件跑完照名单停。
- 补了 O1 留下的电脑任务环境视图连不上的测试。

### B1 打包（第三批）

- `remote-helper.mjs` 进 PACKAGED_FILES，Linux、Windows 包都带；缺了算安装不完整。开发版用 `packages/remote-helper/dist/remote-helper.mjs`。
- 打包时另做助手的来源审计：只许允许的来源、只 import Node 内置模块。SDK 扫描覆盖五个 .mjs。
- testkit 的 globalSetup 开跑前打一次助手，tsdown 用临时主目录跑；打不出来只警告。

### S1 端到端（第三批）

- 本机 sshd 端到端只在 `OPENDOTS_E2E_SSHD=1` 且有 `/usr/sbin/sshd` 时跑，sshd 只听 127.0.0.1，密钥、配置、home 都在临时目录。
- 抽出 RemoteTestHost，假远端和本机 sshd 共用；加了放进服务器 PATH 的假 codex。

### Z1 整合和文档（第三批）

- 合并 S1 和 F2 时，两边各写了一套"停掉助手建的 systemd 单元"：S1 的 `stopHelperSlices` 只停两个 slice，F2 的 `stopInstanceUnits` 连 scope 一起停。统一成一套：`stopHelperSlices` 改为异步，按实例编号算键后调 `stopInstanceUnits`；假远端和本机 sshd 的 dispose 先记下实例编号再删 home。
- F2 新加的电脑任务环境视图测试写在 U2 给视图加 `unreachableMachine` 之前，合并后按 U2 的字段补上断言。
- testkit 的 `m7-p1-world.ts` 两边都加了选项（N1 的 realSandbox，A2 的 runner、remoteEnv、localSecrets），合并时都留下。
- 用户文档写在两份 README 的"在 SSH 服务器上做项目"一节。Node、claude 的安装没写具体命令，只给文档链接，和网页一致（9.2"没核对过的不写进去"）。

### GB 遗留修复（合进 main 之后）

- `project.create`（服务器上的项目）在 core 里再按 `Machine.facts.programs.git` 挡一次（`remoteGitProblem`，C/machine.ts）：低于 2.38、没找到 git、没有版本、还没检测过的都拒绝（`invalid_state`），写明要先升级或在机器页点"重新检测"。HTTP 层探测时那一道照留（它带升级命令）。clone 完由 core 直接登记的不经这条（clone 本来就要服务器上的 git）。
- 登录状态不是新的助手 op，是在探测脚本里和 `--version` 一起跑的（重新检测、每次连上都跑），结果进 `MachineFacts.logins`：
  - codex：`codex login status`（只读 CODEX_HOME 下的凭据，不调模型、不改配置），10 秒超时；CODEX_HOME 用 Codex 条目的 `remote.configDir`，没设就去掉服务器环境里的 CODEX_HOME、用 `~/.codex`（和 Agent 一致）。脚本只报种类（ChatGPT、API 密钥、已登录、没登录、超时、没跑成），不报输出：API 密钥登录时它会打出打了码的密钥。没有 timeout 命令时不跑。
  - claude：没有可靠的只读检查命令，不跑，照实标"登录状态未知"，只看装没装、版本。
  - 规格 9.2 写的是 codex 用 `account/read`：那要起 app-server，没用；条目自己的检测（A1）照旧用它。
- 检测表多了"codex 登录""claude 登录"两行：已登录 ok，没登录 warn（用自定义提供方、密钥在环境变量里的可以不登录，不挡），未知 unknown；加上这一项之前存下的事实里没有，写"点重新检测"。
- 改了 Codex 条目的 CODEX_HOME 以后，登录那行要等下次连上或点"重新检测"才更新。

## 前两批整合时的处理

- `fs.list` 只留 G1 的一份。不是目录的错误码改成 `not_directory`；最后一段是指向目录的符号链接时照样列出来（CODEX_HOME 是符号链接时下面的文件也该进拒绝清单）。
- GitRunner 用 W1 的 `exec(signal)`，D1 原来那套删了。
- 拿"没有 schema 的 op"测"不支持"的用例，随各 op 有了 schema 改了几次，现在用 `claude.installSdk`。
- 测试里写死的实例编号、进程编号改成随机起点，并行跑时 systemd scope 名字不再撞车。

## 整体审查

合进 main 之后做了一遍整体审查（安全、进程生命周期和写锁、数据和 core 决策、本机平台和网页），核实成立的问题和结果：

- SEC-1：服务器环境里的 `CODEX_HOME` 从没进事实，`otherCodexHomes` 的保护没起作用。已修：探测脚本收集（realpath 过）写进 `facts.codexHome`；"要继承的环境变量"不许填 `CODEX_HOME`、`CLAUDE_CONFIG_DIR`、`XDG_CONFIG_HOME`。
- SEC-2：重新检测不核对身份，别名改到同一台主机的另一个账号后 home 会被换掉。已修：要和记下的身份、当前连接的身份、boot id 对得上，连着时 home 也不能变。
- SEC-3：https 的 clone 地址允许带用户名，令牌当用户名会留在事件库和 `.git/config`。已修：https 一律不收用户名（合同、助手两份），ssh 照收。
- SEC-4：拒绝读取清单列目录失败时吞错、当成空的。已修：改用 `fs.listChecked`，列不出、列不全时关上（CODEX_HOME 整个拒绝，别的抛出去）。
- LIFE-1：开会话时进程没了或断线，旧的 agent.start、ensure_session 重连后还会按原代次起进程。已修：取消旧动作、代次加一，迟到的进程当场结束。
- LIFE-2：断线时还没有进程记录的 starting Agent 没停。已修：照 4.6 停下。
- LIFE-3（和 DATA-2 是同一条）：删机器时排的断开被执行器当成"机器已删、动作没做"记失败，ssh、转发、主机密钥行都留着。已修：这条断开照常做。
- LIFE-4：断线时 finishing 的 Agent 没停（重启后补报的 offline 不带 lostProcessIds）。已修：一律停下。
- LIFE-5：别的 Agent 没做完的检查点、项目检查不占工作区写锁。已修：占。
- LIFE-6：启动时远端没确认清掉的进程挡住本机工作区的陈旧锁清理。已修：不挡。
- LIFE-7：助手收到第一条 REQ 就删判成没了的运行记录，本机那时可能还没记下结束。已修：本机 `process.exited` 接受后发 `proc.forget` 才删。
- DATA-1：任务单要先定方案的 Dot 在服务器上的项目上派不了 Agent。已修：服务器上的 Codex@、Claude@ 按本机同种内置条目核对单模型授权，没定方案的用默认执行者派。
- DATA-4：搬数据目录时服务器上的项目的合并 `checkedOutAt` 被改写。已修：按项目的 machineId 跳过（core、内存读模型、SQLite 投影同一规则）。
- DATA-6：删机器后留着的远端条目占着"Codex@<名>"，同名服务器登记不了。已修：改名"…（服务器已删除）"，撞了加序号。
- EDGE-1：本机 ssh 程序只能改环境变量。已修：设置 → 机器 加"本机的 ssh 程序"（`remote.sshProgram`），每次拨号读。
- EDGE-2：从源码跑缺助手、Claude 远端用不了，文档和报错都没说。已修：README 写明先 `pnpm -F @opendots/remote-helper build`、从源码跑 Claude@服务器 用不了，报错带上这些。
- EDGE-3：clone 列表一律写"已登记成项目"。已修：`GET /machines/:id/clones` 按读模型补登记情况，网页照它写。
- EDGE-5：claude 没装时检测表报红，其实可以用 SDK 自带的。已修：装了测过的 SDK 算满足，没装 SDK 黄色提示，填了路径却找不到的照样算缺。

整合时的处理：

- LIFE-7 和 GA 的 goneBeforeKnown 合在一起：助手报了没了、本机库里还没有记录的编号不发 `proc.forget`（等它落库再按没了处理），本机库里已经不是 running 的才让助手删。
- 检测表里 GB 的登录两行分别跟在 codex、claude（EDGE-5 改过的那行）后面。

## 2026-12-02 沙箱的三处修复

X13、X14 实测之后另有人按 OpenDots 拼的配置复核（`codex sandbox`，不调模型），找出三个真问题，本机和服务器都受影响。修在 `898c2025d4b2`，规则写在 spec 8.3、8.4，复测记在 docs/spikes/m7-remote.md。

- 权限配置名固定（高）：仓库里的 `.codex/config.toml` 写 `[permissions.opendots.filesystem]` 就能给我们的权限配置加可写目录，改掉助手逃出沙箱。项目检查、沙箱探测的 `opendots_check` 同理。
  - 改成每次现生成：Agent 每开一次会话一个（`newPermissionProfileName`，adapter-codex/src/config.ts；驱动生成一次，开线程、恢复、核对都用它，回放测试用 `permissionProfileName` 固定），检查和探测每跑一次一个（`sandboxArgs`，S/workspace/sandbox-args.ts）。
  - Dot 的 `opendots_dot` 没改：工作目录在数据目录里，不在项目下面。
- 联网时 AF_UNIX 能连控制套接字（高）：`systemd-run --pipe cat <拒绝读取的文件>` 在沙箱外跑，Docker 能起特权容器。
  - 加进拒绝读取，只加存在的（S/runtime/deny-read-extra.ts 的 `controlSocketCandidates`，本机 env.ts、服务器 agent-env.ts 共用）。服务器上 uid 取事实，`/run/systemd`、`/tmp` 经助手现列。
  - 抽象套接字、不认识的套接字挡不住，是剩余风险。网页上没有"联网也读不到拒绝读取的文件"这类说法，卡片文字没改。
- 清单里的符号链接让 bubblewrap 起不来（中）：所有沙箱命令失败，探测判成"没有沙箱"。
  - 存在的条目换成真实路径（`resolveDenyRead`）。服务器上经新加的助手操作 `fs.realpathBatch` 解析（一批一次往返，不存在的为 null），本机 `realpathSync`。
  - 解析后是 `/`、或者盖住 home、数据目录（服务器上是本实例目录）的去掉并记警告。
  - ~~只读的 Agent、只读的检查，盖住工作目录的条目不下发~~（审查第二轮改成报错，见下一节）。
- 顺带：电脑任务说明里"Windows 沙箱中的 PowerShell/CIM 可能受限"只在本机是 Windows 时写（`developerInstructionsFor` 多了 `hostPlatform`，服务器上的一律按 Linux）。
- 没改、只记下的：CC Switch 的目录等 X10；清单在开会话时算；`CODEX_HOME/config.toml` 不拒绝（和本机一致）；0.169 拿不到电脑任务"工作区可写"档（本来如此）。

## 2026-12-02 沙箱修复的审查第二轮

对抗式审查找出四个问题，规则写在 spec 8.4，复测记在 docs/spikes/m7-remote.md"审查第二轮"。

- 拒绝读取盖住工作目录时悄悄去掉（中，回归）：项目在整个拒绝的凭据目录里面时凭据可读。改成报错，不去掉：
  - Agent：`denyReadConflicts`、`denyReadConflictProblem`（adapter-codex/src/config.ts），驱动在起 app-server 之前抛 `CodexOpenError`，`buildThreadConfig` 也拦。只读的等于或者包含工作目录算冲突；可写的工作目录、临时目录（给了才算）、电脑任务的写入根只在正好等于时算；完全访问不算。
  - 检查、初始化：`sandboxDenyReadConflicts`、`SandboxDenyReadConflictError`（S/workspace/sandbox-args.ts），`sandboxArgs` 多了 `tmpDir` 只为核对；`runSandboxed` 在建输出文件之前核对；`runList`（S/workspace/checks.ts）这一条记失败、原因写进输出尾巴。服务器上的沙箱探测把私有临时目录也传给 `sandboxArgs`。
- 控制套接字的候选跟随符号链接（中）：`controlSocketParents`、`controlSocketFinals`、`vetControlSockets`（S/runtime/deny-read-extra.ts）。本机：上级目录 `realpathSync`、最后一级 `lstatSync`（`DenyReadInput.lstat` 给测试换）；服务器：上级目录和清单一起一次 `fs.realpathBatch`，最后一级 `fs.statBatch` follow=false（`RemoteDenyReadInput.lstat`、`remoteLstatBatch`）。候选不再整条 realpath。
- 服务器的 `/tmp` 条目太多（中）：助手的 `fs.list` 多了可选的 `prefix`（schema、`FsOps.list`、`HostFs.listChecked`、`remoteListDir` 都带上），截断之前筛。没改 `PROTOCOL_VERSION`：助手按内容哈希上传，和本机永远同一份构建。
- 容器运行时（低）：`CONTROL_SOCKET_DIRS` 加 `/run/containerd`、`/run/nri`、`/run/docker`、`/run/k3s`、`/run/crio`、`/run/buildkit`、`/run/incus`（`/run/containerd/containerd.sock` 那条去掉，整个目录盖住了），`CONTROL_SOCKET_FILES` 加 `/var/run/cri-dockerd.sock`、`/var/lib/lxd/unix.socket`、`/run/udev/control`。

## 还留着的

- 装 SDK 的进度只有排队中、正在装，没有更细的。
- 拒绝读取清单还没加 CC Switch 的目录（等 X10 核实位置）。
- 联网的沙箱放开了 AF_UNIX：控制套接字只挡了 spec 8.4 列的那些，抽象套接字和不认识的套接字挡不住；会话开着时新冒出来的要到下次开会话才拒绝。
- 服务器上 `/tmp` 按 `ssh-` 筛完还超过 1000 个时 `/tmp/ssh-*` 不加（记警告）；控制套接字的候选核对完到 bubblewrap 挂载之间被换成符号链接的，那一次沙箱命令起不来。
- 工作目录在整个拒绝的目录里面的只读 Agent、只读检查现在直接起不来（报错点名条目），要把项目挪出去。
- 权限配置名在恢复时会换（每开一次会话一个），app-server 那层没实测（不调模型就起不了真的 app-server 线程），验收时看一眼恢复照常。
- 受信任项目的 `.codex/config.toml` 还能配 MCP 服务、模型提供方，这次只挡住了它改我们的权限配置。
- macOS 本机的拒绝读取清单没加控制套接字、没解析符号链接（这两项只在 Linux 上做）。
- 机器设置里没填代理时，服务器上联网的初始化命令（项目检查经 `codex sandbox`）里还没有代理变量（`remoteProxyEnv` 只给机器设置里的）。
- 等旧连接登记一直等不到（总线卡住）时会一直退避重连，不会自己改成 ready；registry 记的"没了"编号 OpenDots 重启后就没了。
- 网页没有在真浏览器里手工验过，只有 SSR 渲染测试。
- 网页里 CC Switch、Anthropic 商业条款、各安装文档的链接没联网核对。
- 进程组方式（非 root、没有 systemd 用户实例）只在本机强制 pgroup 测过；杀不掉的进程只在 Killer 这一层测过。
- 真 Windows 上测试台跳过（要 sh 和 /proc），Windows 本机这一路只在模拟里跑过。

## 要在真服务器上验收的

验收照 m7-spec 第 17 节，Linux 电脑和 Windows 电脑各做一遍，记在 `release/验收记录-m7.md`。会真的调模型，跑之前先问你。下面是写代码时特别留给真服务器的：

- X3、X8：Windows 本机的 ssh（Job 关闭即结束、管道 EOF、带空格的路径、窗口闪不闪），断网、杀 ssh、杀 OpenDots 后服务器多久清掉进程。
- X5：非 root、没有 systemd 用户实例的服务器上进程组方式够不够，bubblewrap 子进程逃不逃得出。
- X6：真 codex 的 app-server；用户命名空间受限时的探测结果。第 17 节第 13 条（没有沙箱只能完全访问）。
- X13：`codex sandbox` 那层 2026-12-02 测过（docs/spikes/m7-remote.md）：拒绝读取都生效，重叠时拒绝读取赢。复核另找出三个真问题，已修（权限配置名、联网时的控制套接字、清单里的符号链接，见 spec 8.4 和下面"2026-12-02 沙箱的三处修复"）。验收时在 app-server 上再看一眼 thread/start 回报的沙箱（权限配置名是随机的、恢复时换了名字也照常）；CC Switch 的目录等 X10 核实后加进清单再测一次。
- X7：Codex、Claude 连汇报 `/mcp` 时的 Host 头带不带端口、认不认 `NO_PROXY`；第 17 节第 14 条（转发只放 `/mcp`）。
- X10：服务器 npm 装 SDK、SDK 找服务器的 claude、`settingSources: ["user"]` 下权限设置盖不盖得住、认证来源字段、CC Switch 的目录。核实后再决定"读服务器上的用户设置"要不要默认开。
- X12：clone 用服务器的 git 凭据（https 的 credential helper、ssh 密钥），第 17 节第 4 条。
- X14：`codex sandbox` 那层 2026-12-02 测过：目录、node 路径对，工作区可写只开 work、output、tmp，断网生效，完全访问没有沙箱。服务器上的 codex 0.169.0 拿不到"工作区可写"档（只认 0.171.0-alpha.13、0.172.0-alpha.2），验收这一档要先装核对过的版本。第 17 节第 12 条。
- X11：建 worktree、检查点、合并、Dot 读的延迟。
- 第 9 节代理：机器设置里填代理和用服务器自己的两种，Codex、clone 都要走到；联网 Agent 执行的命令里 `env | grep -i proxy` 看得到，`include_only` 在真 codex 上生效。
- 本机 sshd 端到端（`OPENDOTS_E2E_SSHD=1`）：2026-12-02 的会话交付记录为 3 项通过；已完成这层检查。真实模型、app-server 及 Windows/Linux 实机验收仍需按第 17 节继续，不能以本机 sshd 结果替代。2026-12-19 在隔离目录复跑 3 项通过，含临时回环 sshd、假执行者、断线和重连清理。
- 检测表的登录两行：真 codex 的 `codex login status` 输出（ChatGPT、API 密钥、没登录）和退出码对不对得上脚本的判断。
- 检测表、安装命令在真服务器上逐行对一遍；没核对过的命令（Node、claude、dnf 系）核对后再补进 `install-hints.ts`。
