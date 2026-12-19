# OpenDots 里程碑 6 细化设计

v1.0，2026-11-21。v0.2 你已确认（第 14 节第 1～17 题全部按推荐，记为 D-316～D-332）；v0.4 按 0 核对（[m6-checks.md](./spikes/m6-checks.md)）改，新加的第 18 题你已确认按 (a)（D-333）。在 [m1-spec.md](./m1-spec.md) 到 [m5-spec.md](./m5-spec.md) 和已经写完的里程碑 5 代码（main `a264681948c6`）之上，只写增量。第 14 节列了要你拍板的问题，每题附推荐；你确认之前，正文按推荐写，改动已有决定的地方标"（已确认，见第 14 节第 k 题）"。

修订记录：

- v0.1（2026-11-20）：初稿。事实来源是六路调研（两路读代码，四路查资料）；写进正文的代码位置都在 main `a264681948c6` 上重新核对过。
- v0.2（2026-11-20）：按一轮对抗审查（16 条）修订，每条都对着代码和外部资料核过，接受 15 条（其中 2 条只接受一部分），拒绝 1 条。改了：升级、卸载时不杀你终端里的 `opendots-mcp`，`node.exe` 被占着就改名让路（7.2、7.4，第 14 节第 16 题）；托盘不再把带码的配对链接交给浏览器，改成在托盘里核对数字（5.6，第 17 题）；全局暂停改成一个决策函数一次提交，照实写 Codex、dsh 的打断停不下命令，信息搜集也停（4.7，第 6 题）；注销、关机按被强杀写，不再说会收到 SIGHUP（4.5、5.2）；托盘必须在后台线程不停读两路输出，协议两边都用不带 BOM 的 UTF-8（5.3）；`state.phase` 不再直接用关口，免得开机、关闭时显示"正在搬数据目录"（4.8）；控制通道在定数据目录之前就建好，补全 `fatal` 的种类（4.5）；托盘和 odjob 分开编（GUI 和控制台子系统），补全 libuv 不弹窗的条件（3.3、4.4）；Inno 6 和 7 交给你选（第 5 题）；许可证清单加上 Inno；SDK 不进包的扫描改按模块清单；`opendots-mcp.mjs` 的入口改成无条件运行；删掉压缩包版留下的坏自启项（6.4、6.5）；B 块改成高风险，预计时间相应加长（第 12 节）。没改：强杀 node 后"整棵树结束"的说法，生产里的子进程都经进程管理器起，审查举的直接 spawn 是测试用的默认实现（5.2 只把范围写准）。
- v0.3（2026-11-20）：你确认了第 14 节全部 17 题（按推荐），记为 D-316～D-332（第 k 题对应 D-(315+k)）。正文里的"待你确认"改成"已确认"，内容没改。
- v0.4（2026-11-21）：按 0 核对（[m6-checks.md](./spikes/m6-checks.md) 的 F1～F13）改，没改任何已确认的决定。改了：体积按实测（2.1）；Node 验签用分离签名（3.2 第 2 步）；tsdown 的配法、外部模块、产物扫描的 `.ts` 规则按实测收窄，`opendots-mcp` 的入口写清怎么拆（3.2 第 3 步，13 第 3 条）；网页的许可证清单用 JSON、不留在 `app/web/`（3.2 第 4、6 步）；mcs 一律带 `-sdk:4.8`，Inno 用 7.1.1、装之前验 `.issig`（3.2 第 5 步、3.3）；runner 入口的实测后果（4.2）；`windowsHide` 的现状和扫描白名单、libuv 行号钉到 v1.52.1（4.4、5.2）；Codex 的检测现在不经进程管理器，B 块接上（5.2）；控制通道只用三路标准句柄（5.3）；版权注释会被去掉、`THIRD_PARTY_NOTICES.txt` 是唯一来源，SDK 的特征串（9.1、9.2）；打包后的场景 1 干跑写清接法，接假 Codex 的做法列成第 18 题（11.2 第 7 步，待你确认）；C 块拆成 C1～C3、D 块拆成 D1、D2，场景 168 归 B（第 12 节）；第 15.1 节标上核对结果。代码位置照旧按 main `a264681948c6`（和 m6-checks 同一份代码）；S 骨架合并以后有的文件行号变了，比如 S/app.ts 的 :549 现在是 :557，:1106 现在是 :1116。
- v0.5（2026-11-21）：实现中集成者补的空缺，没改任何已确认的决定。
  - 第 4.7 节第 6 点补三句，C2 实现时定的：令牌的操作算"你"；暂停期间开新会话，Dot 照旧暂停；`dot.retry` 照常执行。
  - 控制通道补托盘菜单"登录时启动"要用的 `autostart.set`、`autostart.status`，和交接 `first-run.json` 用的 `hello.firstRun`（第 5.3 节的表、第 6.3 节、第 6.4 节）：原来菜单的显示和点击、安装程序勾选框的值，都没有消息能传。
- v0.6（2026-11-21）：D2 块对抗审查和 W 块的文字检查后集成者补的空缺，没改任何已确认的决定。
  - 10.2：暂停横幅补回第 14 节第 6 题原有的"可能还在改文件"；常规页按钮旁写全后果；没有配对的页面补换浏览器的走法。
  - 6.1 和不变量 8 的"`--autostart` 启动时不改 Run 键"写清是"程序不自动改"：你在这次运行里自己点开关照做。原文照字面读，连你点菜单都不该写，可 6.3 没说这时菜单变灰，而自启又是最常见的启动方式。
  - 6.2：`targetExists` 查不了的路径（网络共享、网络盘）按"在"报。原来报"不在"，服务会判成 `moved` 自动改写或删掉另一份还在的拷贝的自启。
  - 6.4：服务收到 `hello.firstRun` 就在早期控制通道上处理，不等自检；fatal 退出前先等它做完。原来没装 git 的第一次启动，托盘点"退出"以后勾选框的值就丢了。
  - 5.7：托盘每次起服务前从注册表补上最新的 PATH，装完 Git 点"重试"才找得到。
  - 5.8：通知的标题、正文去掉控制字符。正文以 U+0000 开头时，气泡会被系统当成"收掉"。
  - 7.2：第一次安装时另一份 OpenDots 在跑，先问你要不要退出它。
- v0.7（2026-11-21）：F 块（安装程序）对抗审查后集成者补的空缺，没改任何已确认的决定。审查在 wine 里复现了：装进本来有东西的目录后，升级会递归删掉你自己的 `app\`、`source\`、`licenses\`；拷文件中途失败后旧版缺了 `app\server.mjs`；`--quit` 会让另一份 OpenDots 不经确认就退出。
  - 7.1：安装目录只给 OpenDots 用。非空的别人的目录、压缩包版的目录都拒绝；已经装过一份时换目录也拒绝。是不是升级只用一个判断。
  - 5.4：托盘加 `--quit --only-self` 和 `--after-cancel`。
  - 7.2：`--quit` 只让本安装目录的托盘退出（5.4 的 `--only-self`）；往下装之前先试独占打开 `OpenDots.exe`、`odjob.exe`；不结束别的会话的进程；只有我们要写、要删的位置上的进程才挡路；旧文件改到拷完以后按清单删；取消或者没装完时照实告诉你，文件完整就把旧版拉起来；列进程没有总时限，记成已知缺口。
  - 7.4：卸载照实写成 `[Code]` 的 `usUninstall`，不是 `[UninstallRun]`；最后一页只列已知会留下的文件，写出搬过的数据目录的实际位置；Run 的值删掉了才删 `StartupApproved` 的同名值。
  - 不变量 9 补一句：只碰确实是 OpenDots 的安装目录。
- v0.8（2026-11-21）：按整体审查补的空缺，没改任何已确认的决定。审查分 4 路（服务进程、Windows 进程、配对和会话、许可证和打包），14 条里成立 11 条、驳回 3 条。11 条里 3 条是实现的错，改代码就行，不涉及 spec：进程扫描脚本的逗号优先级、网页依赖缺原文只写占位、只有 NOTICE 的包也算自带。剩下的改了：
  - 2.3：Linux 启动脚本先解析符号链接，再找附带的 Node。原来经 `~/.local/bin` 里的链接跑会报 127。
  - 3.2 第 3 步、不变量 3：`.ts` 的规则不再要求 `./` 前缀；开发版 layout 里的几个文件名列进白名单。
  - 4.5：启动期间来的关闭请求（`shutdown`、stdin 结束、SIGHUP）会打断启动，不再等第 6 步做完。
  - 5.2：这一代已经跑起来过的服务以退出码 1 退出（比如被任务管理器结束），文字改成"后台服务意外退出"。
  - 5.4：带 `--only-self` 时，打不开提权运行的托盘的信号，退出码是 4。
  - 5.8、不变量 11：吊销、过期的网页会话会断开它开着的事件流，托盘的通知不会因此一直被压着。
  - 9.1：只有 NOTICE、没有 LICENSE 的包算缺原文；网页依赖缺原文时也去找补的原文。
  - 9.3：`SOURCE.txt` 写出 Windows 包要的工具链参数，并说明重新构建出来的 commit 会不同。
  - 11.2：第 6 步加上经符号链接跑启动脚本；安装版也做静态检查；检查有跳过的项时可以让它失败。
  - 3.2 第 8 步：在 wine 里跑 ISCC 的三条前提。其中 `ShowDotFiles` 是实跑查出来的真缺陷：原来的安装程序里，`node\` 少了 `.` 开头的 4 个文件。
- v0.9（2026-11-21）：你定了四件事。
  - 第 18 题按 (a)，记为 D-333：推荐由 (b) 改成 (a)，因为 G1 的冒烟已经实测，打包后的服务能起 Codex、派出 Agent。
  - P1 照实写进文档，以后再加固，记为 D-334：5.6，以及 m1-spec 7.4、design 10.1 和 10.4。
  - `confirm_move` 时托盘也自动打开一次浏览器，记为 D-335：5.6。
  - 搬数据目录时不复制 npm 缓存，记为 D-336：4.6，以及 m5-spec 10.4。
  - 另外，11.5 补上整体审查以后要在 Windows 上看的几项。
- v1.0（2026-11-21）：把 Windows 验收（V）里修好的写进来，没改任何已确认的决定。四组修复都已合进 main：odjob（`03d5cecd34a8`）、检查命令和 claude-runner（`0ddb23d53452`）、安装程序（`c81df1a54ecd`）、托盘（`2c60c289ed79`）。
  - 3.2 第 5 步、3.3、4.9、5.1、5.2：开发版现编 odjob、`build-windows.ps1` 里的 `odjob.exe` 改用 .NET Framework 自带的 `csc.exe`（V 修复），不再用 PowerShell 的 `Add-Type`（路径里有 `[`、`]` 时报错）；`OpenDots.exe` 早就直接用 csc，v0.9 写错了，这次一并改正。
  - 3.3、9.3：出 Windows 包的工具链环境不再有默认位置，必须给 `--toolchain-env <文件>` 或设 `OPENDOTS_TOOLCHAIN_ENV`。
  - 5.2：托盘到 `WM_ENDSESSION`（wParam 为 TRUE）才发 `shutdown {reason: "session_end"}`，注销被取消时照常运行。
  - 5.4：第二个实例转"打开"之前、托盘每次打开浏览器之前交出前台权限。5.6：按住 Shift 复制时剪贴板被占着，再试两次，都不成就告诉你。5.7："已停下"的窗口置顶；服务的环境按名字不分大小写只留一份。
  - 5.3：记一条已知缺口，平台公用的 Job 名可能被抢先建。
  - 6.4、7.1、7.2：以管理员身份运行的安装程序不装；写不进去的安装目录在目录页拦下；`[Run]` 写明 `runasoriginaluser`。11.2：wine 冒烟每次装都带 `/ODALLOWELEVATED`。
  - 11.3 补托盘 wine 冒烟的场景列表，含新加的 S、T。11.5 第 12 步补 V 修复以后只能在真 Windows 上验的几项。15.2 的 W2、W9 跟着改。
  - 检查命令的 PowerShell 参数、Windows 上另拒绝读取的几个目录、就绪检查里的 `.ps1`、`odjob kill` 的根进程参数、claude-runner 只认 `claude.exe`，分别写进 m1-spec 4.4、4.5、6.4，m1-impl-notes，m4-spec 2.2，以及 D-134、D-165、D-167、D-168、D-175、D-318、D-320、D-329 后面的"V 验收修复"。

[design.md](./design.md) 讲"做什么、为什么"，前五份 spec 讲前五个里程碑怎么做，本文讲第 6 步（D-315）在它们上面加什么。冲突时以 design.md 为准。代码位置的约定：S = `packages/server/src`，W = `packages/web/src`，C = `packages/contracts/src`。外部事实的核对日期都是 2026-11-20（0 核对是 2026-11-21），带"未核实"的列进第 15 节。

---

## 1. 范围

### 1.1 里程碑 6 要做的

照 design.md 第 12 节、第 14 节第 6 步和 handoff 3.10：

1. **打包**（第 2、3 节）：后台服务用 tsdown 打成单个 JS 文件（m1-spec 9.2），另有 info worker、claude-runner、opendots-mcp 三个入口；网页静态文件、12 个迁移文件、官方 Node 运行时原样附带；odjob 预编译（D-168 第 1 点）。出 Windows 的安装程序和压缩包（D-115）。
2. **服务这边为打包要改的**（第 4 节）：按打包后的目录找资源和子进程入口；一条给托盘用的控制通道（状态、配对核对、暂停、正常关闭）；全局暂停。
3. **托盘和启动器**（第 5 节）：一个 Windows 小程序 `OpenDots.exe`，它是后台服务的父进程，显示状态，能打开网页、配对新的浏览器、暂停、退出（D-84、m1-spec 7.4）。
4. **登录时自动启动**（第 6 节）：当前用户的普通进程，不做成系统服务（D-84）。
5. **安装、升级、卸载**（第 7 节）：按当前用户安装，不要管理员权限；程序在跑时能覆盖升级；数据目录不动。
6. **许可证和对应源码**（第 9 节）。
7. **API 和网页**（第 10 节），场景测试从 160 号起（第 11 节）。
8. **SEA 技术验证**：只在本机 Linux 上验证，结论写进 `docs/spikes/m6-sea.md`，不进产品（D-115，第 14 节第 15 题）。0 核对已做完（F9）：D-115 不变，不用 SEA。另外实测到两条：不带 VFS 时 `import()` 加载不了文件系统上的模块（`ERR_UNKNOWN_BUILTIN_MODULE`），runner 加载不了 SDK；带 VFS 时 Worker 加载不了 VFS 里的文件；`--version`、`-e` 也照样跑内嵌的主脚本。

Windows 先行。Linux 只出一个附带 Node 的压缩包，macOS 不做（已确认，见第 14 节第 1 题）。

### 1.2 不做的，以及临时怎么处理

| 不做的功能 | 属于哪一步 | 里程碑 6 里怎么处理 |
| --- | --- | --- |
| 自动更新 | 以后（到时再看 Velopack） | 下载新的安装包覆盖安装（第 7.2 节）。网页不查新版本，不联网 |
| winget、scoop | 以后（D-115） | 不做 |
| Windows on ARM | 以后 | 只出 x64。官方有 win-arm64 的 Node，但没有机器测 |
| 随包带 git、Codex | 不做 | 照旧用你装的。自检发现 git 低于 2.38 或没装时，托盘弹窗说明并给下载地址（第 5.7 节） |
| 便携模式（数据放在解压目录里） | 不做 | 数据目录照旧是 `%USERPROFILE%\.opendots`，压缩包版和安装版共用 |
| 在网页上改端口；端口被占时自动换端口 | 以后 | 端口照旧默认 7787，只认 `OPENDOTS_PORT`。被占时托盘写明"端口 7787 被别的程序占用"和改法。不自动换：`opendots-mcp` 的默认地址写死 7787（S/cli/mcp-shim.ts:11-18），换了你终端里的 Claude、Codex 就连不上 |
| 在网页里填 npm 的镜像和代理 | 以后 | 附带的 npm 照旧读你的 `.npmrc` 和 `HTTPS_PROXY`。装包的日志里打出实际用的 registry（第 4.6 节） |
| 原生 toast 通知（WinRT） | 以后 | 要注册 AUMID、开始菜单快捷方式和 COM 激活。第一版用托盘气泡（第 5.8 节，已确认，见第 14 节第 7 题） |
| 在本机记住口令（DPAPI、钥匙串） | 不做 | 违背 D-78，也抵消了口令模式的用处。口令模式下开机后是锁着的（第 6.6 节） |
| 卸载时删除你的数据 | 不做 | 卸载的最后一页列出数据目录和配置目录的位置（第 7.4 节，已确认，见第 14 节第 10 题） |
| 代码签名 | 见第 8 节 | 第一版不签名（已确认，见第 14 节第 11 题） |

**两处文档出入：** D-315 的理由里写"原本排在 m1-spec 第 10 节第 4 步"，m1-spec 第 10 节里打包是第 5 项（m1-spec.md:1330）；m1-spec 第 11 节的"打包分发"一项（m1-spec.md:1356）一直没做。不影响范围，本里程碑做完时一起改掉。

---

## 2. 产物

### 2.1 安装后的目录

默认装在 `%LOCALAPPDATA%\Programs\OpenDots`（Inno 的 `{autopf}` 在 `PrivilegesRequired=lowest` 时就指这里，[文档](https://jrsoftware.org/ishelp/topic_admininstallmode.htm)）。路径不带版本号：自启项、你加进 Claude 和 Codex 的 `opendots-mcp` 命令都指向它，升级后不用改（Electron 的教训，[文档](https://www.electronjs.org/docs/latest/api/app)）。

```
OpenDots\
├─ OpenDots.exe            托盘和启动器（C#，GUI 子系统，带版本信息和图标）
├─ odjob.exe               进程管理器用的 Job 小程序，预编译（D-168）
├─ node\                   官方 node-v26.13.1-win-x64.zip 解开后原样放（node.exe、node_modules\npm、LICENSE 等）
├─ app\
│  ├─ server.mjs           后台服务（tsdown 打的单个文件）和 server.mjs.map
│  ├─ info-worker.mjs      信息搜集的 worker（S/info/runner.ts:42 原来指 ./worker.ts）
│  ├─ claude-runner.mjs    Claude 独立进程，只含 MIT 代码
│  ├─ opendots-mcp.mjs     给你终端里的 Claude、Codex 用的小程序（S/cli/shim-location.ts:18 已经按这个名字找；入口无条件运行，第 3.2 节第 3 步）
│  ├─ migrations\*.sql     12 个迁移文件
│  ├─ web\                 网页静态文件（vite 的产物）
│  └─ build.json           {version, commit, builtAt, node, platform, arch, channel}
├─ licenses\               COPYING（GPL-3.0）、THIRD_PARTY_NOTICES.txt、claude-runner 的 LICENSE、SOURCE.txt
├─ source\                 对应源码 opendots-<版本>-source.tar.gz（第 9.3 节，已确认，见第 14 节第 12 题）
└─ unins000.exe、unins000.dat   Inno 的卸载程序
```

- **Node 目录必须保持官方布局：** 找 npm 是按 `process.execPath` 旁边的 `node_modules\npm\bin\npm-cli.js`（S/effects/runtimes.ts:108-112）；找不到时退回 `npm.cmd`，而进程管理器在 Windows 上拒绝直接起 .cmd（S/process/resolve.ts:42、66）。所以 node 目录整个原样放，构建脚本不删里面的文件。
- **`channel`：** `installer`、`zip`、`tar`、`dev` 四种。网页按它显示安装方式，自启按它决定默认值（第 6.4 节）。
- **体积：** Node 解压后 112.9MB（2398 个条目，其中文件 1938 个，G1 实测）。四个 .mjs 实测共 10.5MB（`server.mjs` 9.1MB、`info-worker.mjs` 1.2MB、`claude-runner.mjs` 117KB、`opendots-mcp.mjs` 15KB），`.map` 另 18.5MB，带 `.map` 时 `app/` 约 29MB。网页实测 1.13MB（5 个文件）。安装包用 LZMA 压，预计 45～55MB（未实测）。

### 2.2 压缩包版

- `OpenDots-<版本>-win-x64.zip`，顶层目录 `OpenDots-<版本>-win-x64\`，里面和 2.1 一样，没有 `unins000.*`。
- 不写注册表，不建快捷方式。双击 `OpenDots.exe` 启动。自启默认关，在托盘菜单或网页上开（第 6.4 节）。
- 数据目录和安装版共用：同一时刻只能跑一份（实例锁，S/runtime/instance-lock.ts），第二份的托盘会说明（第 5.4 节）。

### 2.3 Linux 压缩包（已确认，见第 14 节第 1 题）

- `opendots-<版本>-linux-x64.tar.gz`：`node/`（官方 linux-x64 的 tar.xz 解开）、`app/`（同上）、`licenses/`、`source/`，加一个启动脚本 `opendots`（`d=$(dirname "$(readlink -f "$0")")`，再 `exec "$d/node/bin/node" "$d/app/server.mjs" "$@"`）。先解析符号链接（v0.8 补）：链接到 `~/.local/bin` 里再跑，`$0` 是链接本身，原来的写法会去链接所在的目录找 node，报 127。`readlink -f` 是 GNU coreutils 的，Linux x64 上都有。
- 没有托盘，照旧在终端里跑（输入 p 回车给配对链接，S/main.ts:164-170）。
- 主要用途是在这台 Linux 开发机上对打好的包跑冒烟和干跑（第 11.2 节）。自启只在文档里给 systemd 用户单元的写法：以你自己的身份运行，读得到 `~/.codex`，不违背 D-84 的理由；但拿不到 shell 里设的 PATH（[ArchWiki](https://wiki.archlinux.org/title/Systemd/User)），单元里要写 codex、git 的绝对路径。

---

## 3. 打包流程

### 3.1 放在哪

- 构建脚本放 `scripts/package/`（m1-spec 9.1 早就留了 `scripts/` 给打包），用 TypeScript 写，`node scripts/package/build.ts` 直接跑（类型擦除）。根 `package.json` 加 `"package": "node scripts/package/build.ts"`。
- 托盘的 C# 源码放 `native/windows/tray/`；odjob 的源码照旧在 S/process/odjob-source.ts 里，构建时写成文件再编译，保证预编译的和现编的是同一份源码。
- tsdown 的配置放 `scripts/package/tsdown.config.ts`；tsdown 0.23.7 进根目录的 devDependencies，锁版本。
- 产物输出到 `release/<版本>/`（.gitignore 第 9 行已经忽略）。临时目录用 `release/.stage/`。注意 .gitignore 还忽略了 `build/` 和 `*.exe`，源码目录不要叫这两个名字。

### 3.2 步骤

`pnpm package --target win-x64`（另有 `linux-x64`；`--all` 两个都出）：

1. **检查：** 工作区干净（有未提交的改动时拒绝，除非带 `--dirty`，产物名加 `-dirty`），记下 commit。`pnpm install --frozen-lockfile`。
2. **下载 Node 并校验：** 版本和每个文件的 SHA-256 钉在 `scripts/package/node.json`（`{version: "26.13.1", files: {"win-x64.zip": "<sha256>", "linux-x64.tar.xz": "<sha256>"}}`，0 核对已写好，多记的 `signer` 字段可留可删）。下载到 `release/.cache/`，哈希不对就停。组装时去掉压缩包的顶层目录（`node-v26.13.1-win-x64/`），里面原样放进 `node/`。
   - **钉的时候**（换 Node 版本时）由 `scripts/package/pin-node.ts` 验签，再把哈希写进 `node.json`（[做法](https://github.com/nodejs/node#verifying-binaries)）。keyring 用 [release-keys](https://github.com/nodejs/release-keys) 的 `gpg/pubring.kbx`，放临时目录，不建 `~/.gnupg`。验法二选一：
     - `gpgv --keyring <临时 keyring> SHASUMS256.txt.sig SHASUMS256.txt`（分离签名）；
     - 或者 `gpgv --keyring <临时 keyring> --output - SHASUMS256.txt.asc`，**从输出里**取哈希。
   - 不能只跑 `gpgv SHASUMS256.txt.asc` 再读旁边的 `SHASUMS256.txt`：`.asc` 是明文签名，验的是它里面嵌的那份文本，旁边的文件没验，gpgv 照样报 Good signature，只多一句 `WARNING: not a detached signature; file 'SHASUMS256.txt' was NOT verified!`（F5）。
   - v26.13.1 已经这样验过：签名人 Antoine du Hamel（5BE8A3F6C8A5C01D106C0AD820B1A390B168D356），两个文件的哈希和 `SHASUMS256.txt` 一致（F5）。平时构建不联网验签，只比哈希。
3. **打服务：** tsdown，四个入口各自单独构建（配置写成数组）：rolldown 多入口时会切出共享块，设 `codeSplitting:false` 实测直接报错"multiple inputs are not supported"。草稿 `scripts/package/tsdown.config.ts` 已经照下面配好、打通（F1），四个一起打 2.5～4 秒。
   - `server.mjs` ← S/main.ts；`info-worker.mjs` ← S/info/worker.ts；`claude-runner.mjs` ← `packages/claude-runner/src/main.ts`；`opendots-mcp.mjs` ← `S/cli/mcp-shim-main.ts`（新，只有一行：无条件调 `runShim(processIo())`）。
   - 配置里的入口一律写绝对路径（按配置文件的位置算，`new URL("../../…", import.meta.url)`）：写相对路径时 tsdown 报 `[UNRESOLVED_ENTRY] Cannot resolve entry module packages/server/src/info/worker.ts`（F1）。
   - **为什么 `opendots-mcp` 要单独一个入口：** S/cli/mcp-shim.ts:462 用 `fileURLToPath(import.meta.url) === process.argv[1]` 判断自己是不是主模块。`import.meta.url` 是解析过链接的真实路径，`argv[1]` 只是 `path.resolve` 过。你手打的命令经过 subst 盘符、目录联接时两边对不上，小程序就什么也不做、以退出码 0 退出，你终端里的 Claude 只看到 MCP 起不来。0 核对经目录符号链接跑 `node <链接>/cli/mcp-shim.ts`，果然什么都不打印、退出码 0（F13）。
   - **怎么拆（F13）：** 只加一个新入口不够。照现在的源码打包，`mcp-shim.ts` 自己的判断也被打进来（产物 `opendots-mcp.mjs:394`），直接跑（不经链接）时它也成立，`runShim` 跑两遍：不带参数时用法打印两遍；桥接模式下就是两个桥读同一个 stdin、往同一个 stdout 写，你终端里的 Claude、Codex 收到乱的、重复的响应。所以：
     - 删掉 `mcp-shim.ts` 末尾的判断（:462-466），导出 `processIo()`（:447-460），`runShim` 照旧导出给测试用；
     - 新的 `S/cli/mcp-shim-main.ts` 只做 `runShim(processIo())`，开发时跑 `node packages/server/src/cli/mcp-shim-main.ts`；
     - S/cli/shim-location.ts:33 开发时的候选从 `./mcp-shim.ts` 改成 `./mcp-shim-main.ts`，网页令牌页和 `pair` 打印的命令跟着变；
     - 0 核对的临时入口 `scripts/package/entries/opendots-mcp.ts` 删掉，`tsdown.config.ts` 改指 `mcp-shim-main.ts`。
     - 不改的话，下面"入口文件里出现 `=== process.argv[1]`"的扫描会让构建失败。这条扫描是对的，留着。
   - 依赖全部打进去：tsdown 默认不打 dependencies（[文档](https://tsdown.dev/options/dependencies)），用 `deps.alwaysBundle`。留作外部的只有 Node 内置模块和四个可选原生模块（`deps.neverBundle`：ws 的 `bufferutil`、`utf-8-validate`，linkedom 的 `canvas`，proxy-agent-negotiate 的 `kerberos`，都在 try 里）。内置模块不全带 `node:` 前缀：有的依赖写 `fs`、`fs/promises`、`path`，`server.mjs` 顶部就有。要是用 tsdown 的 `deps.onlyImport` 做白名单，内置模块本来就放行（F1）。
   - 可选原生模块缺了不报错（F1、F2）：`server.mjs` 里 `bufferutil`、`utf-8-validate` 在 `try` 里经 `__require`（`createRequire(import.meta.url)`）加载，`info-worker.mjs` 里 `canvas` 缺了走 `canvas_shim`；`kerberos` 没出现（`proxy-agent-negotiate` 没被打进去）。
   - 不压缩：Oxc 的压缩器文档自称 alpha（[文档](https://tsdown.dev/options/minification)），出了问题看调用栈也方便。带 `.map`。
   - 动态 import（S/app.ts:1106 的 `pi-ai/compat`、S/runtime/models.ts:17）内联进同一个文件，不切块：每个入口单独一份配置，`outputOptions.codeSplitting: false`（F1 已核实，打出来是 `Promise.resolve().then(() => (init_compat(), compat_exports))`）。每个产物一个 `.mjs` 加一个 `.map`，没有别的块。
   - 打完扫一遍产物，下面任何一条命中就构建失败（第 13 节第 3 条）：
     - 出现 `import.meta.main`；
     - `packages/` 来源的模块（按 `.map` 定位）里出现 `new URL("./` 或者指向 `.ts` 的模块路径。B 块改完 layout 以后这里一处都不该有；
       - v0.8 补：查的是所有以 `.ts` 结尾的字符串字面量（排除 `.d.ts`），不要求 `./`、`../` 前缀。`new URL("worker.ts", import.meta.url)`、`join(import.meta.dirname, "worker.ts")` 这类写法都要报。
       - 唯一的白名单是开发版的 layout：`runtime/layout.ts` 里的 `"layout.ts"`、`"worker.ts"`、`"main.ts"`、`"mcp-shim-main.ts"`，按"来源文件加字面量"定死。打包版有 `build.json`，走不到这几行（4.1）。
     - 四个入口文件里出现 `=== process.argv[1]` 这类"是不是主模块"的判断。
     - `.ts` 的规则不能对整个产物查（F1）：`server.mjs` 里有 pi-ai 按变量加载的 10 处 `importOAuthModule("./anthropic.ts")`、`importNodeOnlyApi("./bedrock-converse-stream.ts")`（走不到，4.3），还有 4 处内联进来的 package.json 里的 `"types": "./build/…/index.d.ts"`，都会误报。只查 `packages/` 来源的模块；做不到按来源查时，退一步只查 `new URL("./….ts"` 和 `import("./….ts")` 两种写法，pi-ai 的 `dist/auth/oauth/load.js`、`dist/api/bedrock-converse-stream.lazy.js` 列白名单。pi-ai 自己的 `new URL(变量, import.meta.url)` 不会命中 `new URL("./`。
4. **构建网页：** `pnpm build:web`，开 vite 的 `build.license` 收集网页依赖的许可证（默认关，vite index.d.ts:2862-2866）。用 JSON：`build.license: { fileName: ".vite/license.json" }`，每项 `{name, version, identifier, text}`，合并进 `THIRD_PARTY_NOTICES.txt` 省事（改 vite.config.ts 或在构建脚本里编程调用 vite 的 `build()` 都行，F4）。清单只列打进网页的 npm 包（现在 6 个，都是 MIT），不列工作区包。它写在网页输出目录里，读完就挪走：`app/web/` 里不留 `.vite/`，不然静态服务会把它原样给出去（F2 实测 `GET /.vite/license.md` 回 200）。拷到 `app/web/`。
5. **编译小程序：** `OpenDots.exe` 和 `odjob.exe`，目标 .NET Framework 4.x（Windows 10/11 自带 4.8），系统自带的 csc 只支持 C# 5，源码按 C# 5 写。两个的子系统不一样：`OpenDots.exe` 是 GUI（不然一启动就弹控制台），`odjob.exe` 是控制台程序，和开发版现编的一致（S/process/windows.ts 的 `ODJOB_CSC_FLAGS` 里是 `/target:exe`；它继承 node 的隐藏控制台、用 stderr 握手，都靠这个）。编完读 PE 头的 Subsystem 字段断言：`OpenDots.exe` 是 2（GUI），`odjob.exe` 是 3（控制台），不对就失败。在 Linux 上用 mono 的 `mcs` 编，两个 exe 一律带 `-sdk:4.8`，理由和命令见第 3.3 节。
6. **组装：** 按 2.1 拷文件，写 `build.json`，拷 `migrations/*.sql`（S/db/migrate.ts:9 按目录读）。`app/web/` 里没有 `.vite/`（第 4 步）。生成许可证文件和对应源码包（第 9 节）。
7. **自检：** 组装好的目录里每个 `layout` 路径都存在（第 4.1 节），`node app/server.mjs --version` 能跑（只在构建机的平台上跑得了，Windows 包在 Linux 上只做静态检查）。
8. **出包：** zip（Windows）、tar.gz（Linux），用 Node 自己写或调系统的 `zip`、`tar`，文件时间统一成 commit 时间，便于比对。Windows 再跑 Inno 出 `OpenDots-<版本>-setup-win-x64.exe`。最后写 `SHA256SUMS.txt`。
   - 在 wine 里跑 ISCC 的三条前提（v0.8 补，G 块实跑查出来的）：
     - **编之前在所用的前缀里设 `HKCU\Software\Wine` 的 `ShowDotFiles=Y`。** wine 默认把 `.` 开头的文件报成隐藏文件，ISCC 的通配符会跳过隐藏文件。不设的话，装好的 `node\` 比官方压缩包少 4 个文件（`npm/.npmrc`、node-gyp 的两份 `.release-please-manifest.json`、`qrcode-terminal/.travis.yml`），违反 2.1 的"原样放"。构建脚本每次编之前都设一遍，设不上就停下；重复设没有影响。压缩包版不受影响；在 Windows 上用本机 ISCC 也不受影响，那里 `.` 开头不等于隐藏。
     - **环境里去掉 TMPDIR。** 本机 apt 装的 wine 9.0，只要环境里有 TMPDIR（空值也算）就会 `free(): invalid pointer` 然后 abort。testkit 的隔离环境和 CI 都会设 TMPDIR。
     - **没有 X 时，前缀里 `HKCU\Software\Wine\Drivers` 的 `Graphics` 设成 `null`。** 不然静默安装会报 "Invalid window handle"，退出码 1。这一条只影响在 wine 里跑安装程序（11.2 的安装版检查），编译不受影响。

### 3.3 在 Linux 开发机上能不能全做

| 步骤 | 在这台 Linux 上 | 备注 |
| --- | --- | --- |
| 下载校验 Node、tsdown、网页、组装、zip、tar.gz | 能 | 不用装新东西（tsdown 进 devDependencies） |
| 编译 `OpenDots.exe`、`odjob.exe` | 能（F6 已核实）：apt 的 `mono-devel` 6.8.0.105。`OpenDots.exe` 用 `mcs -sdk:4.8 -target:winexe -r:System.Windows.Forms.dll -r:System.Drawing.dll`，`odjob.exe` 用 `mcs -sdk:4.8 -target:exe` | PE 头：`OpenDots.exe` 是 PE32、子系统 2，`odjob.exe` 是 PE32、子系统 3，machine 都是 0x14c（AnyCPU，64 位 Windows 上按 64 位跑）。引用表（`monodis --assemblyref`）：托盘只有 mscorlib、System、System.Windows.Forms、System.Drawing（都是 4.0.0.0），odjob 只有 mscorlib，没带进 mono 自己的程序集。在 Windows 的 .NET Framework 4.8 上跑不跑得通照旧要 W4 |
| 跑 Inno Setup 出安装程序 | 能（F8 已核实）：apt 的 `wine`、`wine64` 9.0（只有 64 位，没装 `wine32:i386`）加 Inno Setup 7.1.1（x64 版安装程序，装进 wine 前缀） | 照第 5 题用 7.1.1。只有 64 位的 wine 9.0 就能编，32 位和 64 位的安装程序都编得出来（2.8 秒、4.8 秒；带 `/DX64` 时 `SetupArchitecture=x64`，产物是 PE32+）。6.7.4 的编译器是 32 位的，本机的 64 位 wine 跑不了，要装 `wine32:i386`；0 核对只在 docker 里（Debian 12 加 32 位的 wine 8.0）编成过。所以不用 6.7.4，也不用 `amake/innosetup` 镜像（里面是 6.7.1） |
| 在 Windows 上编 | 能：`scripts/package/build-windows.ps1` 用 .NET Framework 4 自带的 `csc.exe` 编两个 exe：`odjob.exe` 用 `/target:exe`，参数和开发版现编 odjob 的一样（S/process/windows.ts 的 `ODJOB_CSC_FLAGS`，单测对照）；`OpenDots.exe` 照 `native/windows/tray/build.sh` 的三步，用 `/target:winexe`；再跑本机装的 Inno。v1.0 改：`odjob.exe` 改用 csc（V 修复），原来用 PowerShell 的 `Add-Type`，路径里有 `[`、`]` 时 `-OutputAssembly` 直接报错；`OpenDots.exe` 早就直接用 csc，v0.9 写错了，这次一并改正；脚本里找仓库目录也改用 `-LiteralPath` | 退路，不变。也是以后上 GitHub Actions（windows-latest）的做法 |

**mcs 为什么一律带 `-sdk:4.8`：** mcs 默认对照的是 mono 自己的 4.5 程序集，比 .NET Framework 4.8 多出一些接口。默认编出来的 exe 在 Windows 的 .NET Framework 4.8 上一跑到那一行就报 `MissingMethodException`，Linux 上的 mono 测试测不出来。偏偏第 5.3 节点名不能用的 `StandardInputEncoding` 就是一个。带 `-sdk:4.8` 时对照 `/usr/lib/mono/4.8-api` 的参考程序集，编不过。0 核对的对照（F6）：

| 样品 | 默认 | `-sdk:4.8` |
| --- | --- | --- |
| `p.StandardInputEncoding = …`（.NET Framework 4.8 没有，.NET Core 2.1 起才有） | **编得过** | CS1061，编不过 |
| `Environment.TickCount64` | CS0117 | CS0117 |
| C# 6 的插值字符串、`?.`、`nameof` | 编得过 | 编得过 |

- 构建脚本、D1、D2 开发时都带 `-sdk:4.8`。
- 表里第 3 行：mcs 默认接受 C# 6，"源码按 C# 5 写"（3.2 第 5 步，Windows 上 .NET Framework 自带的 csc 只认 C# 5）它查不出来。加 `-langversion:5` 让它查（mcs 有这个取值，未在本机试）。
- 同一份源码编两次哈希不一样：mcs 每次写新的 MVID 和时间戳（F6）。这一版不要求可重复构建，3.2 第 8 步的"便于比对"对两个 exe 不成立；要做的话 A 块编完把这两处清零。

**装 Inno 之前验签：** 构建机装 Inno 之前，用下载页给的 `.issig` 和官方公钥 `def02.ispublickey` 验安装程序的大小、SHA-256 和 ECDSA P-256 签名，做法照 issrc 的 `ISSigFunc.pas`。0 核对这样验过 6.7.4（官网和 GitHub 上的两份公钥一样）；7.1.1 只比对了 GitHub release 接口给的 digest（`8a5a6711…b3f0`），`.issig` 没下载、没验签：这台机器上已经装进 wine 前缀的这份要补验，以后的构建机装之前照上面验（F8）。0 核对的验签脚本在工具链目录的 `scripts/issig-verify.py`，没进仓库；A 块把验签的做法写进构建说明。

推荐：在这台机器上装 mono 和 wine 加 Inno，全流程在 Linux 上出包，再拿到你的 Windows 上验收；装之前先问你（已确认，见第 14 节第 4 题）。0 核对已经照这样装好（放在一个单独的工具链目录里，m6-checks 第二部分）。

**工具链环境（v1.0 改）：** 构建脚本不假定工具链在哪。出 Windows 包必须给 `--toolchain-env <文件>`，或者设 `OPENDOTS_TOOLCHAIN_ENV`，没有默认位置。这个 sh 文件把 mcs、monodis、wine 放进 PATH，给 mono、wine 一个单独的 HOME 和 wine 前缀，不碰你真的家目录。样例是 `scripts/package/windows/toolchain-env.example.sh`。`check-windows.ts` 跑 monodis 时也一样。

### 3.4 版本号

- 唯一来源是 S/app.ts:98 的 `VERSION`（现在是 `"0.1.0"`）。构建脚本读它，写进 `build.json`、`OpenDots.exe` 的版本资源（`AssemblyVersion`、`AssemblyInformationalVersion` 带 commit）、Inno 的 `AppVersion`、产物文件名。
- 服务启动时读 `build.json`（打包后才有）补上 commit，`GET /system` 返回（第 10.1 节）。
- 版本号由你在发版前手动改，构建脚本不自动加一。

---

## 4. 服务这边要改的

### 4.1 打包后怎么找资源：`runtime/layout.ts`

新加一个模块，集中回答"这些东西在哪"，所有原来按 `import.meta.url` 拼路径的地方改成问它。打成单文件后，每个模块的 `import.meta.url` 都是 `server.mjs`，原来的相对路径就错了。

- **判断是不是打包版：** `server.mjs` 旁边有 `build.json`（`app/build.json`）。不看环境变量，免得开发时误判。
- **返回：**

| 名字 | 打包后 | 开发时（照现在） | 原来在哪 |
| --- | --- | --- | --- |
| `webDir` | `app/web` | `packages/web/dist` | S/main.ts:108，写死 `../../web/dist`，打包后指到安装目录外面，首页 404（F2） |
| `migrationsDir` | `app/migrations` | `S/db/migrations` | S/db/migrate.ts:9。打包后 `import.meta.url` 是 `app/server.mjs`，`app/migrations/` 碰巧就在旁边，照现在的写法也对（F2：12 条迁移都跑了）；改成问 layout 是为了不靠巧合 |
| `infoWorker` | `app/info-worker.mjs` | `S/info/worker.ts` | S/info/runner.ts:42，打包后报 `MODULE_NOT_FOUND …/app/worker.ts`（F2） |
| `claudeRunnerEntry` | `app/claude-runner.mjs` | `packages/claude-runner/src/main.ts` | `packages/claude-runner/src/index.ts:17` 的 `CLAUDE_RUNNER_ENTRY`，经 adapter-claude/src/index.ts:60-64 的 `claudeRunnerEntry()`、S/app.ts:592、S/runtimes/claude-dot.ts:202 传给子进程，打包后报 `Cannot find module '…/app/main.ts'`（F2）。`bindings.claudeRunnerEntry()` 和 claude-dot 的默认值都改成取 layout |
| `mcpShim` | `app/opendots-mcp.mjs` | `S/cli/mcp-shim-main.ts`（3.2 第 3 步） | S/cli/shim-location.ts:32-34 已经先找 `./opendots-mcp.mjs`（打包后找得对，F2），改成用 layout 的结果，不再自己猜 |
| `odjobExe` | `<安装目录>/odjob.exe`（存在时） | `null`（照旧在数据目录里现编） | S/process/windows.ts:22 的 `odjobPath` 已经有，但 S/app.ts:474 建进程管理器时没传 `windows` 选项（S/process/manager.ts:73），要接上 |
| `nodeExe` | `process.execPath`（`node/node.exe`） | 同左 | 不变 |
| `installDir`、`channel`、`build` | 从 `build.json` 读 | `null`、`dev` | 新的 |

- `createOpenDots` 的选项里本来就有 `staticDir`，main.ts 改成传 `layout.webDir`。迁移、worker、runner 的路径都做成可注入的参数，默认取 layout，测试照旧能换。
- **打包版缺了任何一项就拒绝启动**（退出码 1，原因写明"安装不完整：缺 <文件>，请重新安装"），不打印"先运行 pnpm build:web"。开发版照旧：没构建网页时打印提示（S/main.ts:161）。
- 0 核对按上表给打包后的 `server.mjs` 打了 4 行临时补丁（runner 入口、删 `import.meta.main`、worker、网页目录，m6-checks F2），首页、资源、worker、关闭都正常。B 块照上表改源码，补丁不进仓库。

### 4.2 claude-runner 的入口（高危，必须改）

- `packages/claude-runner/src/index.ts:20` 有 `if (import.meta.main) await import("./main.ts")`。打出来是 `server.mjs:217483` 的 `if (import.meta.main) await Promise.resolve().then(() => (init_main(), main_exports));`：打进服务以后，服务一启动 runner 也跑起来，接管 console（`packages/claude-runner/src/main.ts:11-14`）和 stdin（:50-52）。
- **0 核对实测的后果（F2 第 5 条）：**
  - 服务启动的几行（`OpenDots 0.1.0 已启动…`、配对链接）本该在 stdout，全跑到了 stderr；
  - stdin 被当成 runner 的 JSON-RPC：写一行 `{"jsonrpc":"2.0","id":1,"method":"ping"}`，stdout 回 `没有这个方法：ping` 的错误；
  - **关掉 stdin，服务立刻以退出码 0 退出**，不走正常关闭，日志里没有"正在关闭"（runner 的 `stdinClosed()` 调 `process.exit`）。
  - 托盘的控制通道就是 stdin/stdout：不删这一行，`--control-stdio` 根本用不了，托盘一关 stdin 服务就不收尾地退出。
- 改法：删掉这一行。runner 的入口一直是 `main.ts`（index.ts:17 的 `CLAUDE_RUNNER_ENTRY` 指的就是它），没有人用 `node index.ts` 跑。服务只引用 runner 的 `protocol.ts` 和入口常量，入口常量改由 layout 给。
- runner 单独打成 `claude-runner.mjs`，只含 runner 自己的 MIT 代码（它只引用 `node:` 和相对路径；F1：`.map` 的 13 个源文件都在 `packages/claude-runner/src/`），旁边放它的 LICENSE。加载 SDK 的 `import(pathToFileURL(...))` 是按变量的（runner.ts:63），打包器不碰它，SDK 照旧在 `<数据目录>/claude-sdk/` 里，由附带的 npm 装（D-39、D-83、D-115）。F2 单独跑 `claude-runner.mjs --sdk <假 SDK>`，协议正常，加载 SDK 那条路通。

### 4.3 info worker、迁移、Bedrock

- **info worker：** `new Worker(layout.infoWorker, { execArgv: [] })`。linkedom、readability、turndown 只有 worker 用，打进 `info-worker.mjs`，主包里没有它们（F1：`info-worker.mjs` 里 16 个包，主包里都没有）。tsdown 和 rolldown 不会自动打 worker（[tsdown#491](https://github.com/rolldown/tsdown/issues/491)），所以单独作为入口。单独跑 `info-worker.mjs` 转一段 HTML，结果正常（F2）。S/info/local/regex.ts:81 的 eval worker 用的是内联代码，不受影响。
- **迁移：** 照旧按文件名顺序读目录，目录由 layout 给。构建脚本核对拷过去的文件和源码目录一字不差。
- **pi-ai 按变量加载的两处**（`dist/auth/oauth/load.js:20`、`dist/api/bedrock-converse-stream.lazy.js:20`）：OpenDots 没有用 OAuth，供应商里也没有 Bedrock（contracts、server、web 里搜不到 bedrock），打包后走不到。冒烟测试断言它们不会被加载；以后加 Bedrock 要先调 `registerLazyBedrockProvider()`。

### 4.4 不弹控制台窗口

- 托盘用 `CreateProcess` 加 `CREATE_NO_WINDOW` 启动 node（.NET 里是 `UseShellExecute=false`、`CreateNoWindow=true`）。node 拿到一个看不见的控制台，它再起的 git、codex、odjob 都继承这个控制台，不会闪窗。
- 服务起子进程现在的写法保持不变：都是管道，不用 `inherit`，Windows 上不用 `detached`，直接调 `child_process` 的地方都带 `windowsHide: true`（F11 逐个看过，Windows 上会走到的都带了：S/process/windows.ts:89、:162，S/git/exec.ts:36，S/workspace/process.ts:68、:104，`packages/claude-runner/src/install-info.ts:93`，三个适配器的 probe）。`detached` 对应 `DETACHED_PROCESS`，子进程会有自己的控制台窗口（Node 文档 child_process.md:928-931）；libuv 只在设了 `windowsHide`、而且三路 stdio 都不是 `inherit` 时才加 `CREATE_NO_WINDOW`（[v1.52.1 process.c#L1034-L1049](https://github.com/libuv/libuv/blob/v1.52.1/src/win/process.c#L1034-L1049)，Node v26.13.1 自带的 libuv 就是 1.52.1）。没设 `windowsHide` 时子进程继承 node 的隐藏控制台，也不闪窗，但不再靠这个。
- 加一个单测扫 S、各适配器和 claude-runner 的源码（不含测试文件）：出现 `stdio: "inherit"`、win32 上的 `detached: true`、直接调 `node:child_process` 的 `spawn`、`execFile` 却没带 `windowsHide: true` 的，就失败（第 13 节第 4 条）。放行的（F11）：
  - 只在 POSIX 上走的，按文件放行：S/process/linux.ts（:136 的四路 pipe、:385 的 `systemctl`）、S/process/proctable.ts（:89 的 `/bin/ps`，darwin）、S/process/pgroup.ts（:99-106 没带 `windowsHide`，:105 是字面的 `detached: true`；只在 darwin 和其他 POSIX 用，win32 走 windows 后端，S/process/manager.ts:72-78）。
  - `S/git/test-helpers.ts:38` 的 `execFileSync("git", …)` 没带 `windowsHide`：它在 `src/` 里，但只被 5 个 `*.test.ts` import。要么改名挪进测试目录，要么按"只被测试 import"放行。
  - 注入进来的 `spawn` 变量（比如 adapter-acp/src/probe.ts:293、:341）不算。
- 不用 `wscript`、`powershell -WindowStyle Hidden` 这类土办法：前者 VBScript 已弃用，后者自己会先闪一下。

### 4.5 控制通道（给托盘用）

托盘启动服务时带参数 `--control-stdio`。带了这个参数：

- **最先建好：** 数据目录在 S/main.ts 的模块顶层就定了（main.ts:53-62 的 `resolveStartupDataDir`），它的 `log` 回调是 `console.log`，失败时 `console.error` 加 `process.exit(1)`，都在 `main()` 之前。所以控制通道放进一个最先 import 的小模块 `S/control/early.ts`：它自己看 `process.argv` 里有没有 `--control-stdio`，有就先把 console 改走 stderr、建好协议的写出，立刻发服务的 `hello`，然后 main.ts 才往下定数据目录。`VERSION` 从 S/app.ts:98 挪到一个不引用别的模块的 `S/version.ts`（app.ts 照旧导出），`early.ts` 只引用它。
- **stdout 只走协议：** 每行一个 JSON（第 5.3 节）。原来打到终端的 console 输出全部改走 stderr（照 runner 的做法，`packages/claude-runner/src/main.ts:11-14`）。托盘一直读 stderr，留最后 200 行在内存里，出错时给你看；文件日志照旧（`<数据目录>/logs/`，S/runtime/file-logger.ts）。托盘没了时写 stdout 会报 EPIPE，服务吞掉这个错误，照 EOF 关闭。
- **配对不发链接：** 托盘要配对时，服务只经协议给一个不带码的 `/pair` 地址，再经协议请托盘核对（第 5.6 节）；配对码不打到 stderr，不写进日志（m1-spec 7.4 第 4 点）。启动时没有有效会话也不再自动打印，改成托盘要的时候给。
- **stdin 读协议：** 不再判断 TTY。stdin 读到结束（EOF）就当成收到关闭请求：托盘被杀、崩了，服务也正常关掉，不留孤儿进程。
- **退出前说一声：** 已知的启动失败先发 `fatal {code, message}` 再退出，正常退出先发 `bye {reason}`。`code` 有这些：

| `code` | 原因 | 现在在哪 |
| --- | --- | --- |
| `data_dir` | 指针指的目录不在、有 `MOVED-TO.json` 或 `RELOCATING.json`、搬家没做完（`DataDirStartupError`） | main.ts 顶层 |
| `key_placement` | 搬家时新位置已经有一把不一样的主密钥（`KeyPlacementConflict`，S/runtime/data-dir/keys.ts:10） | main.ts 顶层 |
| `instance_locked` | 已经有一个 OpenDots 在用这个数据目录 | `startupFailure()`，main.ts:38-44 |
| `self_check` | 自检没过（git 没装、低于 2.38 等） | 同上 |
| `master_key` | 主密钥冲突或不见了 | 同上 |
| `vault_state`、`vault_key_mismatch` | 密钥库的状态不对、主密钥编号对不上 | 同上 |
| `port_in_use` | 端口被占（`EADDRINUSE`） | 现在不在白名单里，会打出调用栈（app.ts 的 `startHttp`）；加进去 |
| `install_incomplete` | 打包版缺文件（第 4.1 节） | 新的 |
| `bad_env` | `OPENDOTS_PORT` 不是有效的端口（退出码 2） | main.ts 的 `portFromEnv` |

  `startupFailure()` 改成返回 `{code, message}`。端口被占加进白名单以后，终端里也改成只打印原因、不打调用栈，退出码照旧 1，这是不变量 12 唯一的例外。
- 不带这个参数时（开发、Linux 压缩包、你在终端里跑）行为完全不变。
- **启动期间要关（v0.8 补）：** 启动期间来的关闭请求（`shutdown`、stdin 结束、SIGHUP）会打断启动，不等第 6 步做完。第 1～4 步（开库、迁移、起 HTTP）不打断，做完再看有没有要关；第 6 步在下一个检查点停下。每一轮建服务之前也看一眼。打断以后不发 `state {phase: "open"}`，也不再起新的检测子进程。
  - C1 实现时定的几点：
    - 被打断时不写"OpenDots 已启动"，不打印地址，也不给配对链接；只记一条"启动途中要关闭"，`state` 报 `stopping`。
    - 关闭请求要是在建服务之前就到了，服务根本不建，托盘看到的是 `hello` 之后直接 `bye`，中间没有 `state`。托盘任何时候收到 `bye` 都照常处理。
    - 打断时第 6 步刚好也失败了，按正常关闭处理，不报 `fatal`。

**信号、注销和关机：**

- Windows 上 SIGTERM 收不到，`process.kill()` 一律强杀（[Node 文档](https://nodejs.org/api/process.html)）。
- 关控制台窗口时 Node 收到 SIGHUP，约 10 秒后被强杀。托盘起的 node 没有控制台窗口（`CREATE_NO_WINDOW`），碰不到这种情况；只有你在终端里跑、关掉终端窗口时才有用。
- **注销、关机时 node 什么通知也收不到：** libuv 只把 `CTRL_CLOSE_EVENT` 转成 SIGHUP，`CTRL_LOGOFF_EVENT`、`CTRL_SHUTDOWN_EVENT` 直接交回系统默认处理，也就是马上退出（[signal.c:116-139](https://github.com/libuv/libuv/blob/v1.x/src/win/signal.c)，注释说这两个只发给系统服务）。所以注销、关机等同于被强杀：事件库是 `synchronous=FULL`（D-169），已提交的事件不丢，下次启动按崩溃恢复对账。托盘在注销时尽力发关闭请求，不保证那时 node 还在（第 5.2 节）。要让服务自己收到注销通知，得有一个隐藏窗口收 `WM_QUERYENDSESSION`，或者调 `SetConsoleCtrlHandler`，都要原生插件，这一版不做。

所以：

- 在 S/main.ts:103-104 的 SIGINT、SIGTERM 之外加 `SIGHUP` → 正常关闭（只关一次，第二次不强退）。它只管关终端窗口，不是注销的路径。
- 托盘只经控制通道要求关闭，从不发信号。

### 4.6 日志

- 启动时多记一行：`layout`（安装目录、channel、Node 版本、架构、commit）。
- 用附带的 npm 装包（dsh、Claude SDK）时，先跑一次 `npm config get registry`（带同样的环境），把结果和是否设了代理记进日志和安装进度里，方便查镜像、代理不生效的问题。npm 缓存改到 `<数据目录>/npm-cache`（`--cache`），不再用 `%LocalAppData%\npm-cache`。搬数据目录时不复制它（v0.9 补，D-336，m5-spec 10.4）。
- 托盘自己的日志不放数据目录：数据目录由服务解析（指针文件、环境变量），托盘不知道。写 `%LOCALAPPDATA%\OpenDots\tray.log`，只记进程起停、退出码、重启次数，最多 1 MB，滚动一份。

### 4.7 全局暂停（已确认，见第 14 节第 6 题）

现在没有全局暂停：只有一次一个 Dot 的 `dot.pause`、`dot.resume`（C/commands.ts:199-219），定时任务的 `schedule.pause`（C/commands.ts:689），Agent 只能 `agent.interrupt` 或 `agent.stop`（C/commands.ts:450-451）；并发上限必须大于 0（C/settings.ts:61），不能设成 0 来暂停；`quiesce()` 之后回不到 open（S/runtime/gate.ts:55-59）。托盘的"暂停"新加两个命令。

- **`platform.pause {}`：** 一个决策函数（core 的 `handlers/platform.ts`），一次提交产生全部事件。不拆成一串 `dot.pause`、`agent.interrupt`：那样中途崩溃会留下一半 Dot 暂停了、标记却没设上；而且你的 `agent.interrupt` 会给 Dot 写一条"你中断了 Agent…"（core/handlers/agent.ts:514-520 的 `userActedOnAgent`），`dot.pause` 遇到不是 `user` 的原因会给每个 Dot 发一条"已自动暂停"（core/handlers/dot.ts 的 `AUTO_PAUSE_TEXT`）。
  1. 每个没暂停的 Dot 设成暂停、原因 `platform`（`DotPauseReason` 加 `platform`，C/enums.ts:10-19），不发逐个 Dot 的通知。已经因别的原因暂停的不动。
  2. 每个正在跑一轮的 Agent 走平台的打断：照花费上限的写法（core/handlers/budget.ts:173 的 `interruptMeteredAgent`：记 `interruptRequested`、产生 `agent.interrupt` 效果），但不看计量和 `budget.interruptMetered`，所有 Agent 都打断；不写"你中断了"。这一轮停下，会话留着；汇报照常投给 Dot，Dot 暂停着，等继续以后再处理。
  3. 正在跑的信息搜集任务停下：和你点停止同一条路（core/handlers/info.ts 的 `stopTask`），停下的原因加一种 `platform`（"平台暂停了所有工作"），Dot 继续以后收到"被停下"和已有的部分结果。排队的本来就不启动：core/schedule.ts 的 `startInfoTasks` 跳过暂停着的 Dot。
  4. 读模型记 `platform.paused = {since, by}`，事件 `platform.paused`。放进 `platform_state` 表的新一行 `paused`（迁移 012 已经有这张表，存键值），不用新迁移。
  5. 暂停期间：排队的 Agent 不启动；平台不给 Agent 发待发列表里的消息、不开新的一轮（你在网页上直接对 Agent 的操作照常）；定时任务到点照常投递，Dot 暂停着，消息排队。挡点放在 core/schedule.ts 里（和花费上限的 `costBlocker` 同一处，排队原因加 `platform_paused`），不放在效果执行器：在决策函数里挡，重放结果一样。
  6. 不挡的：你在网页上的操作（发消息、批准、新建）、正在跑的项目检查和合并（跑完为止）、看门狗的提问过期和审批提醒。停滞检测对暂停的 Dot 本来就不报。（v0.5，C2 实现时集成者定的）外部程序令牌做的操作和网页上的一样算"你"，照常执行：D-293 只是不让令牌提交暂停、继续本身。暂停期间你给一个因 `platform` 暂停的 Dot 开新会话，Dot 照旧暂停着，原因还是 `platform`，继续时一起恢复。`dot.retry` 照常执行。
- **照实写，暂停停不下什么：** Codex 和 dsh 的打断只结束这一轮（能力 `turns.interruptStopsCommands` 是 `false`，m4-spec 6.2），已经在跑的命令会跑完，可能还在改文件（D-122）；Claude 的打断会停下命令。横幅、托盘提示和设置页都照这个写（第 10.2 节）。要真正停下，可以对这些 Agent 结束进程树，代价是这一轮丢了、命令跑到一半（已确认，见第 14 节第 6 题）。
- **`platform.resume {}`：** 同样一个决策函数一次提交。只恢复原因是 `platform` 的 Dot；你单独暂停的、因花费上限暂停的保持原样。清掉标记，排队的 Agent 按先来先到启动，被打断的 Agent 不自动续跑（等 Dot 处理汇报时决定），停下的信息搜集不重跑。
- **重启：** 标记在读模型里，重启后照旧是暂停。托盘图标显示暂停。
- **谁能做：** 网页会话和托盘。外部程序令牌不能（它会停掉所有人的活，和 D-293 里"只能网页做的事"同一类）。托盘发来的记 actor `user`、`via: "tray"`。
- **锁定时：** 命令照常回 423，托盘菜单里"暂停"置灰。

### 4.8 服务状态怎么让托盘知道

服务经 `state` 告诉托盘这些：

| 字段 | 取值和来源 |
| --- | --- |
| `phase` | `starting`、`confirm_move`、`locked`、`open`、`moving`、`stopping`，对照见下表 |
| `paused` | 第 4.7 节的标记 |
| `url` | `http://127.0.0.1:<端口>/`（端口 0 时是实际端口） |
| `pending` | 待你处理的请求数，口径同网页侧栏 |
| `runningAgents` | 正在跑的 Agent 数（第 5.7 节退出前的提醒用） |
| `dataDir`、`version` | 同 `GET /system` |

`phase` 不直接用关口（`gate()`）：关口在启动阶段没有挡着的原因时、`quiesce()` 以后、`stop()` 以后一律是 `maintenance`（S/runtime/gate.ts:8-9、:25-29）。照 v0.1 那样把 `maintenance` 当成"搬家中"，每次开机（HTTP 起来到对账、恢复 Dot 做完，可能超过 15 秒）和每次关闭，托盘都会显示"正在搬数据目录"。改成用 `GateController.phase()` 加两个标记推出来：

| `GateController.phase()` | 挡着的原因 | 标记 | `state.phase` |
| --- | --- | --- | --- |
| 还没建服务、HTTP 没起 | — | — | `starting` |
| `starting` | 没有 | — | `starting`（正在启动：开库、对账、恢复 Dot） |
| `starting` | `confirm_move` | — | `confirm_move` |
| `starting` | `locked`（没有 `confirm_move`） | — | `locked` |
| `open` | — | — | `open` |
| `quiesced`、`stopped` | — | 有搬家标记，没有关闭标记 | `moving` |
| `quiesced`、`stopped` | — | 其余 | `stopping` |

- **搬家标记：** S/runtime/data-dir/service.ts 在调 `quiesce()`（service.ts:528）之前设，经 `createOpenDots` 返回的对象读。搬家完成、搬家失败原地重启时，新一轮建好就清掉，从 `starting` 开始。
- **关闭标记：** 收到 `shutdown`、stdin 读到 EOF、你在网页上选了退出以后设。

服务在这些字段变了的时候发 `state`（合并 500 毫秒内的变化）。"没在跑""崩了"由托盘看子进程自己判断，不靠服务说。同进程重启（搬家、搬家失败原地重启，S/runtime/service-loop.ts）时控制通道在 main.ts 里，不跟着服务重建，只是重发 `state`。

### 4.9 首次启动和换了安装位置

- odjob 优先用安装目录里预编译的（4.1），不再在第一次启动时现编；现编只留给开发版（v1.0 起用 .NET Framework 自带的 `csc.exe`，参数数组直接传，工作目录是 `<数据目录>\bin`，命令行里只有十六进制的文件名，数据目录的路径带空格、引号、`[`、`]` 都不进命令行）。正式包只用预编译的，理由见第 8 节（智能应用控制会拦现编出来的没签名的 exe）。
- **`opendots-mcp` 的位置变了：** 服务在 `<配置目录>/install.json` 记上次的 `nodeExe` 和 `mcpShim`。这次不一样、而且有生效的外部程序令牌时，收件箱发一条通知"OpenDots 的安装位置变了，加进 Claude、Codex 的 opendots-mcp 命令要重新复制"，链到令牌页。从开发版换到安装版、从压缩包换到安装版都会碰到。

---

## 5. 启动器和托盘（已确认，见第 14 节第 2、3 题）

### 5.1 用什么做

一个 C# WinForms 程序 `OpenDots.exe`，目标 .NET Framework 4.8（Windows 10/11 自带），零依赖，预计几十 KB（0 核对的最小样品 13.8 KB，F6）。理由：

- 和 odjob 同一套编译方式：Linux 上用 mono 的 `mcs`，Windows 上用 .NET Framework 自带的 `csc.exe`（3.3；v1.0 改正：原来写的是 `Add-Type`，托盘实际早就用 csc）。
- 别的候选：systray2 实际已没人维护（最新 2.1.4 是 2022-05，底层 Go 程序 2021-09 起没有提交）；fyne.io/systray 维护着，但要引入 Go 工具链；Rust tray-icon 要整套 Rust 工具链；Electron、Tauri 太重，需要的只是一个图标加菜单。
- 判断逻辑尽量放在 Node 这边（打开网页给哪个地址、自启是什么状态、通知弹不弹），托盘只负责画图标、菜单、气泡、看住子进程、读写两个注册表值。这样大部分逻辑能在 vitest 里用假托盘测（第 11.3 节）。
- C# 里只有看守进程那一段（5.2）有点状态，写在一个不引用 WinForms 的类 `TrayCore` 里，能装 mono 就在 Linux 上测（第 11.3 节）。

### 5.2 进程关系

```
OpenDots.exe（托盘，GUI，没有控制台）
 └─ node\node.exe app\server.mjs --control-stdio（看不见的控制台，三路管道）
     ├─ odjob.exe → codex app-server、git、项目检查……（D-168 的 Job）
     ├─ node claude-runner.mjs（Claude 独立进程）
     └─ worker 线程（信息搜集）
```

这是 Ollama、SyncTrayzor、Open WebUI Desktop 的共同做法：托盘是父进程兼看门狗，退出先软后硬、带超时，崩溃后限频重启（[Ollama](https://github.com/ollama/ollama/tree/main/app)、[SyncTrayzor](https://github.com/GermanCoding/SyncTrayzor)、[Open WebUI Desktop](https://github.com/open-webui/desktop)）。

| 情况 | 怎么办 |
| --- | --- |
| 服务以退出码 0 退出（你在网页上选了退出、确认搬家时选"不是"，S/main.ts:142-148） | 托盘跟着退出 |
| 这一代收到过 phase 不是 `starting` 的 `state`（HTTP 起来过，包括等你解锁的 `locked`），没发 `fatal`、也没说 `bye`，以退出码 1 或 2 退出（v0.8 补：典型是你在任务管理器里结束了 node，`TerminateProcess` 给的退出码是 1） | 和下一行一样不重启，按钮照旧。文字不写"启动失败"：标题"OpenDots 后台服务意外退出"，说明"后台服务在运行中以退出码 N 退出，可能是在任务管理器里被结束了。"，后面接 stderr 的最后几行；托盘提示"OpenDots：后台服务意外退出"。每一代重新算，重启和"重试"以后的那一代不继承 |
| 退出码 1、2（启动失败，第 4.5 节 `fatal` 的那几种），或收到了 `fatal` | 不重启。图标变红，弹窗写原因（`fatal.message`，没有时用 stderr 的最后几行），按钮"查看日志""重试""退出" |
| 退出码 70（崩溃，S/runtime/crash-log.ts）或别的 | 2 秒后重启；10 分钟内第 4 次崩溃就不再重启，图标变红，提示"OpenDots 反复崩溃，已停下"，可以手动"重新启动"。和 SyncTrayzor 的"1 分钟内满 4 次就停"一个思路，窗口放宽到 10 分钟：一次启动要开库、对账，可能超过 15 秒 |
| 托盘崩了、被任务管理器结束 | 服务的 stdin 读到 EOF，正常关闭（4.5）。不自动拉起托盘：下次登录或你双击时再起 |
| 服务卡住，关闭请求 30 秒内没退出 | 托盘结束 node 进程（`TerminateProcess`）。node 的子进程在 libuv 建的 Job 里（KILL_ON_JOB_CLOSE），odjob 跟着结束，它持有的 Job 关掉，它管的整棵树结束（S/process/windows.ts:4-5）。这只对经进程管理器起的进程成立：libuv 的 Job 设了 `SILENT_BREAKAWAY_OK`，node 直接起的进程的后代不在里面（[v1.52.1 process.c#L77-L96](https://github.com/libuv/libuv/blob/v1.52.1/src/win/process.c#L77-L96)）。经进程管理器的：Codex 会话、Claude runner、Claude 和 ACP 的检测、平台 git、npm（S/app.ts:478、:598、:606、:901）。**Codex 的检测现在不经进程管理器**（F11）：`codex --version`、`codex login status`、检测用的 `codex app-server` 是服务直接起的，不登记、不进 odjob 的 Job；强杀 node 时这个直接子进程在 libuv 的 Job 里会跟着死，它的后代（npm 装的 Codex 再起的原生 `codex.exe`）会留下来，直到发现 stdin 断了。每步 20 秒超时，影响小。B 块把它接上（见下），接上以后直接起的只剩 `odjob kill` 这类短命的，和开发版现编 odjob 时的 `csc.exe`。下次启动按崩溃恢复对账 |
| 注销、关机 | 等同于被强杀（第 4.5 节）：node 收不到任何通知。托盘照微软的规矩分两步（v1.0 改）：收到 `WM_QUERYENDSESSION` 只答"可以"、记日志，什么都不停，因为注销还可能被取消；收到 `WM_ENDSESSION`、wParam 为 TRUE 时才尽力发 `shutdown {reason: "session_end"}`，从这时起最多等 4 秒就放手，不保证那时 node 还在；wParam 为 FALSE（被别的程序挡住、你在"这些应用阻止注销"里点了取消）照常运行，只记一行"照常运行"。原来在 `WM_QUERYENDSESSION` 就发关闭，注销一取消，托盘还在、服务已经停了。事件库是 `synchronous=FULL`（D-169），被强杀也不丢已提交的事件，下次启动对账。W2 实测时按"被强杀"去核对 |

**Codex 的检测也经进程管理器（B 块）：** 这一条照上表"都经进程管理器"的意思把实现补齐，不是新决定。

- 现在：S/app.ts:549-560 建 Codex 驱动时没传 `probe`。驱动的 `probe()`（adapter-codex/src/driver.ts:145-153）调 `probeCodex({…, ...deps.probe})`，`spawn` 落到默认的 `defaultProbeSpawn`（adapter-codex/src/probe.ts:39-40，直接 `nodeSpawn`；默认值在 probe.ts:169-175）。
- 改法：B 块在 S/app.ts 建 Codex 驱动的地方传 `probe: { spawn: managedProbeSpawn(processes, CODEX_RUNTIME_ID, paths.tmpDir) }`（S/runtimes/probe-spawn.ts；`CODEX_RUNTIME_ID` 是 C/ids.ts:83 的 `"rt:codex"`）。和 Claude、ACP 的检测（S/app.ts:598、:606）是同一个函数：登记成 `owner_kind=runtime` 的进程，放进它自己的容器，平台崩溃后重启时按记录清理，结束时整棵树一起结束。Codex 的 `ProbeSpawn` 不带 `cwd`，和 Claude 的一样落到 `fallbackCwd`。
- B 块加一条单测：生产配置下 Codex 的检测经进程管理器（假的进程管理器记到 `--version`、`login status`、`app-server` 三次），adapter-codex 自己的默认值不动（测试照旧用它）。

### 5.3 托盘和服务之间的协议

匿名管道上的 JSON 行，不带 BOM 的 UTF-8，每行不超过 64 KB，每条带 `t`（类型）。第一条是双方的 `hello`，带协议版本 `v: 1`；版本不一致时托盘提示"托盘和服务的版本不一致，请重新安装"，不继续。不认识的类型忽略。

| 方向 | 类型 | 内容 |
| --- | --- | --- |
| 托盘 → 服务 | `hello` | `{v, trayVersion, exePath, launchedBy: "autostart" \| "user" \| "install", firstRun?: {autostart}}`。`firstRun` 见第 6.4 节（v0.5 补） |
| | `open` | 你点了"打开 OpenDots"；服务回 `open.url` |
| | `pairing` | 你点了"配对新的浏览器"；服务回 `pairing` |
| | `pair.answer` | `{requestId, ok}`：你在核对窗口里点了"是我"或"不是"（第 5.6 节） |
| | `pause`、`resume` | 第 4.7 节；服务回 `ack {of, ok, message}` |
| | `shutdown` | `{reason: "user" \| "upgrade" \| "session_end"}` |
| | `autostart.facts` | 回 `autostart.query`，原样报注册表里的东西（第 6.2 节） |
| | `autostart.done` | `{ok, error}` |
| | `autostart.set` | `{on}`：你在托盘菜单里勾或取消"登录时启动"（第 6.3 节，v0.5 补） |
| 服务 → 托盘 | `hello` | `{v, version, pid, node}` |
| | `state` | 第 4.8 节 |
| | `open.url`、`pairing` | `{url}`，见第 5.6 节。控制模式下 `url` 里不带配对码 |
| | `pair.confirm` | `{requestId, code}`：请你核对浏览器上显示的数字（第 5.6 节） |
| | `notify` | `{id, title, body}`，见第 5.8 节 |
| | `autostart.query`、`autostart.apply` | 第 6.2 节 |
| | `autostart.status` | `{status}`：服务每次算出状态后推给托盘，托盘只用它显示菜单上的勾（第 6.3 节，v0.5 补） |
| | `fatal`、`bye` | 第 4.5 节 |

**托盘这边的实现约束：**

- **两路输出不停地读：** Windows 上 Node 写管道是同步的（POSIX 上是异步的），收的一方不读，管道写满后 node 整个事件循环就卡住（Node 文档 process.md 的"A note on process I/O"）。服务看起来卡死，然后被 5.2 的 30 秒超时强杀。所以托盘用两个后台线程不停读 stdout、stderr（stderr 只留最后 200 行的环形缓冲），任何对话框、菜单都不挡读。读线程把协议消息投给 UI 线程用 `BeginInvoke`，不用 `Invoke`：UI 线程开着模态框（比如退出前的确认）时，`Invoke` 会让读线程跟着停下。写 stdin 也放一个后台线程和队列，UI 线程不直接写。Linux 上的假托盘测不出这一条，靠 D 块的对抗审查和 Windows 验收（第 11.5 节第 4 步）。
- **编码：** .NET Framework 4.8 的 `ProcessStartInfo` 没有 `StandardInputEncoding`（.NET Core 2.1 起才有），`StandardInput` 默认用 `Console.InputEncoding`，中文 Windows 上是 GBK 一类的代码页；`StandardOutputEncoding`、`StandardErrorEncoding` 不设时也一样（[dotnet/runtime#22051](https://github.com/dotnet/runtime/issues/22051)）。`exePath` 里的中文用户名、`fatal.message`、`notify` 的中文都会乱码。所以：`StandardOutputEncoding`、`StandardErrorEncoding` 设成 `new UTF8Encoding(false)`；stdin 用 `new StreamWriter(StandardInput.BaseStream, new UTF8Encoding(false)) { NewLine = "\n", AutoFlush = true }`。用带 BOM 的编码对象（`Encoding.UTF8`，或者控制台代码页是 65001 时的 `Console.InputEncoding`）往管道写，第一行前面会多出 3 个字节，JSON 就解析失败；服务读协议时也容忍并去掉行首的 U+FEFF。F6 在 wine 下实跑过：用带 BOM 的编码对象，子进程收到的第一个字符是 U+FEFF；不带 BOM 时是 `{`。mono 默认就是 UTF-8，Linux 上的 `TrayCore` 测试测不出来，靠第 11.1 节的单测（服务这边）和 W10（托盘这边）。另外，mcs 不带 `-sdk:4.8` 时 `StandardInputEncoding` 也编得过，到 Windows 上才报 `MissingMethodException`，所以一律带（第 3.3 节）。

**安全：本机别的程序能不能冒充。**

- 管道是匿名的，只有托盘和它起的 node 有句柄，没有名字可连、不开端口，本机别的程序找不到它。
- **Agent 拿不到管道：** node 起子进程时如果把自己继承来的 stdin、stdout 句柄也传下去，Agent 就能读到协议、替你回配对核对的"是我"、发"暂停""退出"。这一条是 m1-spec 7.4 第 4 点"Agent 拿不到会话"的前提（Agent 能替你核对配对，就能拿到会话），在 Linux 上用 `/proc/<pid>/fd` 自动测，在 Windows 上实测（第 13 节第 2 条）。
  - Node 启动时调 `uv_disable_stdio_inheritance()`（[node.cc#L889-L893](https://github.com/nodejs/node/blob/v26.13.1/src/node.cc#L889-L893)，`node` 可执行文件一定会调）。Linux 上它给 0～15 号和之后连续打开的描述符设 `FD_CLOEXEC`（[unix/core.c#L800-L809](https://github.com/libuv/libuv/blob/v1.52.1/src/unix/core.c#L800-L809)）；Windows 上把三个标准句柄和 CRT 继承表（`STARTUPINFO.lpReserved2`）里的句柄都去掉 `HANDLE_FLAG_INHERIT`（[win/process-stdio.c#L68-L95](https://github.com/libuv/libuv/blob/v1.52.1/src/win/process-stdio.c#L68-L95)）。服务自己起子进程都用新建的管道（4.4）。
  - Linux 上已核实（F10）：打包后的服务经进程管理器起的假 `codex app-server`，`/proc/$$/fd` 里只有新的 0～2 和进程管理器自己的第四路，没有服务的那三个。Windows 上只读了源码，W3 照旧实机核对。
  - **控制通道只用标准输入输出，不另开句柄。** libuv 在 Windows 上起子进程时 `bInheritHandles` 是 TRUE（[win/process.c#L1067-L1076](https://github.com/libuv/libuv/blob/v1.52.1/src/win/process.c#L1067-L1076)），所有仍可继承的句柄都会进子进程。托盘把三路管道作为 `hStdInput`、`hStdOutput`、`hStdError` 传给 node（.NET 的 `Process.Start` 加 `RedirectStandard*` 就是这样），上面那一步能把它们清掉；再加一个靠句柄继承传的第四个句柄（不是标准句柄、也不在 CRT 表里），node 不会清它的继承标志，会漏给每个子进程。
- 单实例用的命名对象（5.4）同一用户的程序都能碰到，最多能让 OpenDots 打开一次网页或退出。以你的身份运行的恶意程序本来就防不住（design 10.2 局限），这里不多加防护。
- **已知缺口（V 验收时找到，低）：平台公用的 Job 名可能被抢先建。** 平台的 git 共用一个 Job，名字是 `Local\opendots-<数据目录路径的 sha256 前 8 位>-platform`（S/process/windows.ts 的 `jobName`），算得出来；`odjob run --shared` 遇到同名对象（`ERROR_ALREADY_EXISTS`）直接接着用，不核对是谁建的。`Local\` 按登录会话分、不按用户分，elevated 沙箱里以 `CodexSandboxOffline` 运行的命令和你在同一个会话里，被提示注入以后可以趁两次平台 git 之间先建一个同名对象并一直占着：
  - 建的是别的类型（比如一个互斥量），或者 Job 的 DACL 不放行你：平台所有的 git 都起不来（odjob 报错 6 或 5，服务报 `spawn_failed`），直到那个进程退出；重启时清理平台 Job 也失败，残留的锁不删。
  - 建的是放行你的 Job：平台的 git 会被放进它的 Job，它能随时结束正在提交的 git。
  - 受管进程的 Job 名里有随机的 UUIDv7，不受影响。以你身份运行的 Agent（Claude、dsh、完全访问的 Codex）本来就有全部权限，抢名字对它们不算提权。所以只在 elevated 下有意义，后果是拒绝服务，记为低。两个前提没在真机上核对：会话的 `BaseNamedObjects` 让不让沙箱账户建对象，沙箱命令的令牌能不能建（推断能）。
  - 这一版不改。以后的改法：平台 Job 名加一个随机串，存在数据目录里（沙箱账户读不到；不能只放内存，重启时 `cleanupPlatform` 要用上一次的名字确认崩溃前的 git 都结束了）；odjob 建 Job 时显式给只放行你和 SYSTEM 的 DACL；`--shared` 遇到已有的对象先核对所有者，不是你就报错，写明"平台 Job 名被别的账户或别的对象占用"，不只报 `spawn_failed`。真机验收加一条：以 `CodexSandboxOffline` 运行的命令先建同名互斥量，平台的 git 报清楚的错。

### 5.4 单实例

- 托盘启动时建 `Local\OpenDots.Tray` 的 Mutex（每个登录会话一个，不分安装位置）。已经有了：给命名事件 `Local\OpenDots.Tray.Open` 发信号，第一个托盘收到后照"打开 OpenDots"处理，第二个直接退出。双击开始菜单的图标、压缩包版和安装版同时点，都是这条路（Jellyfin 用 Mutex，[Program.cs:33-38](https://github.com/jellyfin/jellyfin-server-windows)）。
- **前台权限（v1.0 补）：** 第二个实例发信号之前先调 `AllowSetForegroundWindow(ASFW_ANY)`，把自己的前台权限交出去：它是你双击时由资源管理器起的，有权限；常驻的托盘早就起来了，没有，它打开的浏览器只会闪任务栏按钮，到不了前面。交给任何进程（`ASFW_ANY`），因为真正要用的是托盘之后经 `ShellExecute` 起的浏览器。常驻托盘每次 `ShellExecute` 之前也调一次（你刚点了图标或菜单时托盘有权限，没有权限时这一下无害地失败）。tray.log 第二个实例那一行写"前台权限交出去了"或"没交成"。
- `--quit`：给 `Local\OpenDots.Tray.Quit` 发信号，等托盘进程退出（`--wait <秒>`，默认 60），退出码 0 表示已经退了。安装程序升级、卸载时用（第 7.2 节）。
- `--quit --only-self`（v0.7 补）：单实例不分安装位置，光用 `--quit` 会让另一份（压缩包版）正在跑的 OpenDots 不经确认就退出，Agent 也被打断。带上 `--only-self` 时先找出同一会话里正在跑的托盘，比较它的程序路径（完整路径，不分大小写）。是本 exe 才发信号，退出码照旧；是另一份就不发，退出码 3；读不到路径（比如提权运行的托盘）也不发，退出码 4。安装程序、卸载程序一律带 `--only-self`。
  - 退出码（D2 实现时定的）：

    | 看到的 | 发不发 | 退出码 |
    |---|---|---|
    | 有一个正在跑的托盘是本 exe | 发，照常等它退 | 0 已退，1 超时或打不开 |
    | 都读得到路径，没有一个是本 exe | 不发 | 3 |
    | 有读不到路径的（提权运行的托盘），又没有确定是本 exe 的；或者读不到自己的路径 | 不发 | 4 |
    | 打不开 Quit 事件（没有权限，可能是提权运行的托盘，`UnauthorizedAccessException`；v0.8 补，这时不再往下列进程、读路径） | 不发 | 4 |
    | 一个托盘进程都找不到，单实例的互斥量还在 | 不发 | 4 |
    | 一个托盘进程都找不到，互斥量也没了（托盘刚好退了） | 不发 | 0 |
    | 单给 `--only-self`、不带 `--quit` | 不起托盘 | 2 |

  - 不带 `--only-self` 时打不开 Quit 事件，照旧退出码 1；Quit 事件的名字被别的类型的对象占着，带不带都是 1。
  - 照实写两个漏洞：托盘要是用 8.3 短路径启动的，读到的路径可能是短名，会被当成另一份，报 3（Run 值和快捷方式都用长路径，按理碰不到）。另一份在跑时，本 exe 恰好有个刚起来、马上要退出的第二实例，这时会发信号，退出的是另一份。读不到路径的情况在 mono、wine 上造不出来，在 Windows 上实测（第 11.5 节）。
  - 7.2 第 0 步不带 `--only-self`：那一步是问过你、你选了"是"，本来就要让另一份退出。
- `--after-cancel`（v0.7 补）：安装程序取消以后把旧版重新拉起来时用（7.2 第 6 步）。`launchedBy` 是 `install`，不自动打开浏览器，不弹本地气泡，别的和手动启动一样。
- 托盘之外的实例（你在终端里跑的开发版）占着数据目录时，服务以"已经有一个 OpenDots 在用：进程 N"退出（S/main.ts:40），托盘照 5.2 第二行弹窗。

### 5.5 菜单、图标、提示

左键单击、双击：打开 OpenDots。右键菜单：

| 菜单项 | 什么时候能点 |
| --- | --- |
| 打开 OpenDots（锁定时显示成"解锁 OpenDots…"） | 服务在跑 |
| 配对新的浏览器 | 服务在跑。打开配对页（不带码），在弹出的核对窗口里点"是我"（第 5.6 节）；按住 Shift 点是复制配对页的地址 |
| 暂停所有工作 / 继续 | `state.phase` 是 `open`（第 4.8 节） |
| 登录时启动（勾选） | 安装版和压缩包版；状态同网页（第 6.3 节） |
| 打开日志文件夹 | 总是（服务没起来时打开托盘自己的日志目录） |
| 重新启动 OpenDots | 服务停了、或反复崩溃停下以后 |
| 关于 OpenDots（版本、commit、安装位置） | 总是 |
| 退出 OpenDots | 总是 |

| 状态 | 图标 | 提示文字（≤63 个字符，.NET Framework 的 `NotifyIcon.Text` 上限，第 15.2 节 W5） |
| --- | --- | --- |
| 启动中（`starting`） | 灰色 | OpenDots：正在启动 |
| 运行（`open`） | 正常 | OpenDots：运行中（有待处理时加"，3 件待你处理"） |
| 有待你处理 | 正常加红点 | 同上 |
| 暂停 | 正常加暂停角标 | OpenDots：已暂停 |
| 锁定（`locked`） | 正常加锁 | OpenDots：已锁定，点开解锁 |
| 等你确认搬家（`confirm_move`） | 正常加问号 | OpenDots：等你确认数据目录 |
| 搬家中（`moving`） | 灰色 | OpenDots：正在搬数据目录 |
| 正在退出（`stopping`） | 灰色 | OpenDots：正在退出 |
| 停了、出错 | 红叉 | OpenDots：已停止 / 启动失败 |

图标按 16、20、24、32 像素各画一份，跟随系统的深浅色。Win11 上新图标默认收在"^"溢出区里，没有公开接口能提出来：第一次启动弹一个气泡"OpenDots 在任务栏右下角的 ^ 里"。

### 5.6 打开网页和配对（已确认，见第 14 节第 9、17 题）

- 托盘不知道你的浏览器里有没有会话 Cookie，由服务判断：你点"打开"时，服务没有任何有效网页会话（`webSessions.activeCount`，S/main.ts:163 现在就是这样判断"第一次"的），回配对页；有，回普通地址。托盘用系统默认浏览器打开（`ShellExecute`）。
- 换一个浏览器时，普通地址会显示"没有配对"。这一页的文字改成"在任务栏的 OpenDots 图标上点右键，选'配对新的浏览器'"（第 10.2 节）。
- **配对码不交给浏览器（已确认，见第 14 节第 17 题）。** v0.1 让托盘用 `ShellExecute` 打开带码的配对链接，这不行：链接成了浏览器进程的命令行参数，同一用户的程序不用特权就读得到。以你身份运行的 Agent（Claude、dsh、完全访问的 Codex，Windows 上它们大多不在独立用户的沙箱里）轮询进程列表，就能抢在浏览器前面用掉这个一次性的码，拿到一个 30 天的网页会话。网页会话能做所有审批（D-293），等于 Agent 能自己批准自己。终端打印不进任何进程的命令行，v0.1 说"和打印在终端里一样"是错的。按住 Shift 复制时还会进剪贴板历史，开了云剪贴板还会同步出去。改成在托盘里核对：
  1. 你点"打开""配对新的浏览器"（或者手动启动时托盘自动"打开"）时，服务开一个 2 分钟的配对窗口，回不带码的 `http://127.0.0.1:<端口>/pair`，托盘用 `ShellExecute` 打开。
  2. 配对页向服务申请（`POST /pair/requests`，Host、Origin 照常校验），服务回一个 6 位数字和一个只给这个页面用的等待凭证（HttpOnly、SameSite=Strict 的临时 Cookie）。页面显示"请在任务栏弹出的 OpenDots 窗口里核对：482 913"。
  3. 服务经控制通道发 `pair.confirm {requestId, code}`。托盘弹一个置顶的小窗"浏览器上显示的是 482 913 吗？"，按钮"是我""不是"。你点"是我"，托盘回 `pair.answer {requestId, ok: true}`，服务把这次申请标成通过；配对页轮询（`GET /pair/requests/:id`，带等待凭证）时拿到会话 Cookie，跳到首页。
  4. 窗口外来的申请直接拒绝，不弹窗。同一个窗口里来了第二个申请，两个都作废，托盘提示"同时有两个配对申请，都已作废。不是你开的话，可能有程序在冒充，请重新配对"。核对窗口 2 分钟没回答也作废。限频照领取令牌的做法（D-294：所有申请合计一分钟失败超过 10 次就拒绝）。
  5. 配对完成后托盘弹一次气泡"刚有一个浏览器完成了配对"，点开是网页上的会话列表（m5-spec 5.11，能吊销）。
  - 配对页是服务自己出的一个小页面，和现在的 `GET /pair` 在同一处（S/http/app.ts:81），不靠网页的构建产物；关口的规则照旧（`maintenance` 时回 503，`locked`、`confirm_move` 时照常配对）。
  - 6 位数字只经控制通道到托盘；浏览器的命令行、剪贴板里只有不带秘密的地址，按住 Shift 复制的也是它。
  - **按住 Shift 复制（v1.0 补）：** 复制成功弹本地气泡"已复制配对页的地址 / 粘贴到要配对的浏览器的地址栏里打开。"剪贴板是独占的，被别的程序占着（远程桌面的剪贴板同步、远程控制软件、剪贴板工具）时放不进去：隔 400 毫秒再试，最多再试 2 次；都不成就弹托盘自己的置顶窗口"没能复制配对页的地址"，说明剪贴板被占着、剪贴板里还是原来的内容、可以再按住 Shift 点一次，附上不带码的地址。原来只记日志，你看不出没复制上。气泡在勿扰模式下看不到，所以失败一定弹窗。
  - **照实写：** 6 位数字本身不是秘密，它显示在页面上，用来让你分清"是不是我这个浏览器发的申请"。以你身份运行、会模拟点击的程序还是能替你点"是我"（同一个桌面、同一个完整性级别），这一条只防读命令行、读剪贴板这种偷看，防不住这种程序（design 10.2 的局限）。
  - 终端里跑（不带 `--control-stdio`）照旧打印带码的链接（S/http/auth.ts:37-58 的 PairingManager，5 分钟有效，只能用一次，新的出来旧的作废），不变量 12 不变。
- 手动启动（不是 `--autostart`）时，服务进入 `open`、`locked` 或 `confirm_move`（v0.9 补，D-335：确认搬家只能在网页上答）后托盘自动"打开"一次，只开一次，确认搬家以后进入 `open` 不再开第二次。`--autostart` 时不打开浏览器。
- **照实写（D-334）：浏览器的 Cookie 不按端口隔离（RFC 6265 第 8.5 节）。** 以你身份运行的程序（包括完全访问的 Agent）可以在 127.0.0.1 的另一个端口起一个服务，再让你的浏览器打开它（`start http://127.0.0.1:<端口>/`）。浏览器会把 127.0.0.1 上 OpenDots 的会话 Cookie 一起带过去：从外部程序打开的导航没有发起方，`SameSite=Strict` 也照带。那个程序就能拿到一个完整的网页会话，能做所有审批，等于自己批准自己。核对式配对的等待凭证也能这样拿到。另外，能写数据目录的程序可以直接往库里塞一条网页会话。所以网页会话只防你浏览的别的网站，不防本机以你身份运行、会起服务或写数据目录的程序。以后的加固方向是再加一个按来源（含端口）隔离的秘密，比如存进 sessionStorage、每个请求用请求头带上；这一版不做。

### 5.7 退出和启动失败

- **退出：** 托盘发 `shutdown {reason: "user"}`，图标变灰"正在退出"。服务照正常关闭的做法停下 Agent、写完事件（`stop()`），发 `bye` 后退出。30 秒没退出按 5.2 强制结束。
- **退出前提醒：** 有正在跑的 Agent 时先问"有 N 个 Agent 正在跑，退出会停下它们，下次启动接着跑。退出吗？"，服务在 `state` 里带 `runningAgents` 供托盘判断。注销、升级时不问。
- **自检没过：** 典型是没装 git 或低于 2.38（S/runtime/self-check.ts:4）。弹窗写"OpenDots 需要 Git for Windows 2.38 以上"，带下载地址 `https://git-scm.com/download/win`，按钮"重试""退出"。
- **"已停下"的窗口置顶（v1.0 补）：** 启动失败、后台服务意外退出、反复崩溃停下、版本不一致这几种窗口都置顶，和核对窗口一样。它们多半是后台出的事，托盘这时没有前台权限，不置顶就压在你正在用的窗口后面。
- **装完再重试（v0.6 补）：** 托盘的环境变量是它启动时那一份，node 照样继承，所以装完 Git 点"重试"，PATH 里还是没有 git。托盘每次起服务前，只读地打开系统（`HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment`）和你（`HKCU\Environment`）的 `Path`，展开以后把当前 PATH 里没有的项追加到后面（不分大小写、不看末尾的 `\`），当前的项和顺序不动；读不了或者超长就照原样起，记 tray.log。效果和新开一个终端一样。
- **服务的环境由托盘自己建（v1.0 补）：** Windows 的环境块允许两项名字只差大小写（`Path` 和 `PATH`、`TMP` 和 `tmp`），从 Cygwin、MSYS 一类的 shell、自己拼环境的脚本起托盘时会有。.NET Framework 4.8 的 `ProcessStartInfo.EnvironmentVariables` 碰到这种环境直接抛 `ArgumentException`，原来服务就永远起不来。现在托盘自己重建服务的环境：名字不分大小写，每组只留一项，留值等于托盘自己读到的那一项（`Environment.GetEnvironmentVariable` 的结果，上面补 PATH 用的也是它）；几项都一样或都对不上时留名字按序数排前的。tray.log 只记名字，比如"PATH、Path 留 Path"，不记值。重建也失败时不碰环境，服务照原样继承托盘的，这次不补 PATH。

### 5.8 系统通知（已确认，见第 14 节第 7 题）

D-301 说"不开网页也能收到的通知，等托盘程序订阅同一条事件流再做"。推荐这一版就做，用托盘气泡：

- **谁判断：** 服务。网页通知器里的分类函数（W/lib/notifier.ts 的 `candidateOf`、`shownOf` 和用到的文字）搬到 contracts 的纯函数里，网页和服务共用一份，分类开关照旧用 `settings.notify`（C/settings.ts:260），所有地方一致。
- **什么时候发给托盘：** 事件提交以后（不是回放）、分类开关开着、而且此刻没有任何网页会话的事件流连着（S/http/sse.ts 按认证方式数在线连接）。网页会话被吊销、过期以后，它开着的事件流 1 秒内断开，不再算连着（v0.8 补：原来不断，托盘会一直以为网页在看，直到重启都不弹）。网页开着时由网页弹，托盘不弹，不会弹两次。连着但标签页被浏览器休眠了的情况分不出来，这时两边都可能不弹，照实写。
- **内容：** 同网页（标题"种类 · Dot 名"，正文一行 ≤120 字；开了"只显示种类"就不带正文）。控制字符（U+0000～U+001F、U+007F～U+009F）换成空格（v0.6 补）：contracts 的共用函数里去一次，托盘的气泡再去一次。正文以 U+0000 开头时，系统收到的是空正文，等于"收掉气泡"。点气泡照"打开 OpenDots"处理，跳到对应页面（服务在 `open.url` 里带上路径）。
- **限制，照实写：** 同一时刻只显示一条，新的顶掉旧的；Win10 上会留在通知中心，Win11 上超时后不进通知中心；没有按钮；你开了"专注"就不显示（[通知区域](https://learn.microsoft.com/en-us/windows/win32/shell/notification-area)）。服务 10 秒内最多发 1 条，多的合成"还有 N 条，打开 OpenDots 查看"。
- 锁定时（口令模式开机后）只发一条"OpenDots 已锁定：点这里解锁"（第 6.6 节）。

---

## 6. 登录时自动启动

### 6.1 机制

- 写 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`，值名 `OpenDots`，值 `"<安装目录>\OpenDots.exe" --autostart`（路径必须加引号）。不用管理员权限，任务管理器的"启动应用"里显示 OpenDots 和版本信息里的发布者，你能在那里关掉（[微软](https://learn.microsoft.com/en-us/windows/win32/setupapi/run-and-runonce-registry-keys)）。
- 不用启动文件夹的快捷方式（建 .lnk 要 COM，托盘里写更麻烦，效果一样）；不用任务计划程序（任务管理器里看不到，默认只在接交流电时启动、跑满 3 天就停，[Syncthing 文档](https://github.com/syncthing/docs/blob/f02059067d50cc30e29fc83f1c0e3636da29ed3b/users/autostart.rst#L100-L127)）；不做系统服务（D-84）。
- 指向托盘，不指向 node.exe：指向 node 的话任务管理器里显示成 Node.js，还会弹控制台窗口。
- 微软文档：命令行不超过 260 个字符，超了就拒绝写，并说明原因；从 Run 键启动的程序"should not write to the key during its execution"，所以 `--autostart` 启动时程序不自动改 Run 键（6.4 的 `first-run.json`、6.5 的 `moved` 改指向都不做）；你在这次运行里自己在网页或托盘上点开关，照做（v0.6 写清）；系统不保证多快执行。
- 注册表由托盘的 C# 写（`Microsoft.Win32.Registry`），不用 Node 拼 `reg.exe` 的参数。托盘只做四个固定动作，写的只有这两个值，不接受任意的键名（只读的另有深浅色主题和 5.7 的 PATH，v0.6 写清）。

### 6.2 状态由谁判断

托盘原样报事实，服务判断（纯函数 `autostartStatus(facts)`，S/runtime/autostart.ts，表驱动单测）：

- 服务发 `autostart.query`，托盘回 `autostart.facts {runValue, approved, selfCommand, targetExists}`：Run 里 `OpenDots` 的原文（没有为 null）、`StartupApproved\Run` 里同名值的十六进制（没有为 null）、按自己位置拼出的命令、Run 里那个 exe 在不在。
- `targetExists` 只在确定不在时报 `false`，也就是本地盘符路径、文件不存在。查不了的一律报 `true`，宁可判成 `other_copy` 什么都不动、给你按钮（v0.6 补）：网络共享（`\\server\...`、`\\?\UNC\...`）、`\\.\...`、网络盘，不该为一个注册表值去连网络，也不能在界面线程上卡住。`\\?\C:\...` 去掉前缀按本地路径查。
- 判断的细处（v0.6 按 E 块补）：Run 里是同一个 exe、参数不一样的（没有 `--autostart`、多了参数），算 `other_copy` 并说明，点"改成这一份"改正；Run 的值看不懂的当成指向别的 exe；值里的环境变量不展开。`StartupApproved` 认不出的值（不是 02、06、03 开头，又不全是 0）按 `disabled_by_you` 算并写明：程序从不自己写它，认不出时给你"重新打开"，比当成开着稳妥。
- 托盘读注册表出错时不回 `autostart.facts`，服务等 2 秒超时后当 `unsupported`，原因只在 tray.log 里。读不了 HKCU 的 Run 几乎不会发生，照实写。
- `StartupApproved\Run` 的值是 12 字节：第一个 DWORD 是 02 或 06 表示启用，03 表示被你在任务管理器里关了，后 8 字节是关掉的时间；Run 里有、这里没有的算启用（[windowsir](http://windowsir.blogspot.com/2022/07/startupapprovedrun-pt-ii.html)）。全 0 也算启用（Electron 的认法，[browser_win.cc](https://github.com/electron/electron/blob/46980d7cb59add473650deabf13e0326ee2d2070/shell/browser/browser_win.cc#L226-L247)）。

| 状态 | 条件 | 网页和托盘显示 |
| --- | --- | --- |
| `on` | Run 的值等于 `selfCommand`（路径不分大小写比），没被关 | 开 |
| `off` | Run 里没有 | 关 |
| `disabled_by_you` | 是自己，但 `StartupApproved` 不是启用 | "你在任务管理器里关掉了"，给"重新打开"按钮 |
| `other_copy` | 指向别的 exe，那个 exe 还在 | "自启指向另一份 OpenDots：<路径>"，给"改成这一份"按钮 |
| `moved` | 指向别的 exe，那个 exe 已经不在 | 托盘按 6.5 自动改写 |
| `unsupported` | 开发版、Linux，或没有托盘连着 | "这种运行方式不支持在这里设置" |

- 服务发 `autostart.apply {action}`，四种动作：`enable`（写 Run，删掉 `StartupApproved` 的同名值）、`disable`（Run 和 `StartupApproved` 的值一起删）、`reenable`（只在 `disabled_by_you` 时，`StartupApproved` 写回 `02` 加 11 个 0 字节）、`repoint`（Run 改成 `selfCommand`，不碰 `StartupApproved`，所以你在任务管理器里的开关状态保留）。
- **你关掉的，程序自己永远不改回去：** 只有你在网页或托盘上点了"重新打开"才写（Ollama 也是这个态度，[app_windows.go](https://github.com/ollama/ollama/blob/73ee71ddcc088451457845b22d03c349b7c4dd6b/app/cmd/app/app_windows.go#L229-L273)）。Electron 在 `enabled:true` 时直接删掉这个值，等于覆盖你的选择，我们不这样做。
- 状态不在库里另存一份，每次都以注册表为准。

### 6.3 网页设置里的开关

"常规"页加一节"启动和托盘"（第 10.2 节）：状态、开关、上面表里的说明和按钮。托盘菜单的"登录时启动"是同一个开关。服务经控制通道转给托盘，没有托盘连着时显示 `unsupported`。

托盘菜单这一边（v0.5 补，原来第 5.3 节的表里没有对应的消息）：
- **显示：** 服务每次算出状态后发 `autostart.status {status}`，托盘按最后一条显示。`on` 打勾；`off`、`disabled_by_you`、`other_copy`、`moved` 不打勾，其中 `disabled_by_you`、`other_copy` 的菜单文字后面加简短说明；`unsupported`、还没收到、服务没在跑时变灰。托盘自己不判断状态。
- **点击：** 托盘发 `autostart.set {on}`，`on` 是你想要的结果，不是"切换"。服务按当前状态选动作（E 块），重复发也安全：
  - `on: true`：`off` → `enable`，`disabled_by_you` → `reenable`，`other_copy`、`moved` → `repoint`，`on` → 不动。
  - `on: false`：`on` → `disable`，其余都不动。别的那一份的值不删；`disabled_by_you` 本来就是关着的，你在任务管理器里的选择不动。
- 做完以后再查一次，推新的 `autostart.status`。

### 6.4 默认值（已确认，见第 14 节第 8 题）

- **安装版：** 安装程序有一个勾选框"登录时启动 OpenDots"，默认勾上（D-84 写的就是登录时自启）。只在第一次安装时出现，升级时不出现、不改你的设置。
- 勾选框不由安装程序直接写注册表，改成在 `{app}\first-run.json` 里记 `{autostart: true | false}`，托盘第一次启动时照它处理，然后删掉这个文件。理由：以管理员身份运行安装程序时，HKCU 可能写进管理员自己的配置（[Inno 论坛](https://groups.google.com/g/innosetup/c/k5vbQ6PRi3g)）；托盘以你的身份跑。v1.0 写准：后一句不是自然成立的，靠的是以管理员身份运行的安装程序不装（7.1），所以 `[Run]` 拉起的托盘是你的身份。
  - `autostart: true`：照 6.2 的 `enable` 写。v0.6 按 E 块写细：`off` 用 `enable`；`other_copy`、`moved` 用 `repoint`，不用 `enable`（`enable` 会删掉 `StartupApproved`，等于替你打开你在任务管理器里关掉的那一项）；`on`、`disabled_by_you` 不动。
  - `autostart: false`：Run 里没有、或者指向另一份还在的 OpenDots（`other_copy`），不动；指向一个已经不存在的 exe（`moved`，多半是你删掉的压缩包版留下的），照 `disable` 删掉这个坏掉的值，不按 6.5 改指向这一份。你在安装时没勾，就不替你打开。Run 已经指向这一份（`on`）的，照 `disable` 关掉（v0.6 按 E 块补）。
  - **怎么交接（v0.5 补）：**
    - **托盘：** 不是 `--autostart` 启动时，读 exe 同目录下的 `first-run.json`，读完先删。删不掉、内容不对时记 tray.log，这次不带，宁可不设，也不能每次启动都重放。删掉以后，把值放进每一代服务的 `hello.firstRun`，直到收到这一代服务的第一条 `autostart.status` 为止，第一代服务刚起来就崩了也不会丢。
    - **服务（E 块）：** 收到带 `firstRun` 的 hello，先 query，再照上面两条选动作、apply，然后推 `autostart.status`。这时不走 6.5 的 `moved` 改指向。`--autostart` 启动时托盘不读这个文件，留给下一次非自启的启动。
    - **什么时候处理（v0.6 补）：** 收到 hello 就在早期控制通道上做（S/main.ts 里 `earlyControl` 那一段在自检、开库之前就挂好了），不等自检、数据目录、开库。服务要以 fatal 退出时（自检没过、数据目录有问题、实例锁被占），先等它推完 `autostart.status`，最多等 3 秒。这样没装 git 的第一次启动，你点"退出"去装 Git，勾选框的值也已经设好了。剩下会丢的只有：服务还没处理完托盘就退了（启动那一两秒里注销、点退出），照实写。
- **压缩包版：** 默认关。

### 6.5 免安装版挪了位置

托盘不是以 `--autostart` 启动时（`--autostart` 时不写 Run 键，6.1）查一次状态：

- `on`、`off`、`disabled_by_you`：不动。
- `moved`：当作你把解压目录挪了位置，`repoint` 到这一份，网页和托盘提示一次"自启已改成指向 <新路径>"（v0.6：网页的提示是收件箱里的一条通知，要开了库才能提交，所以这一步等进入 `open` 才做；锁着时只查、不改）。挪走以后的第一次登录不会自启，没法补救，网页上写明。安装版第一次启动时先照 `first-run.json` 处理（6.4），不走这一条。
- `other_copy`：两份并存，不动，网页显示"自启指向另一份"和按钮。
- 只认值名 `OpenDots`。Run 里另有你自己建的指向 OpenDots 的值，不管。
- **删掉压缩包版：** 压缩包版没有卸载程序，你删掉解压目录后，Run 里的 `OpenDots` 值还在，指向一个不存在的 exe，任务管理器的"启动应用"里一直留着一条坏掉的项。照实处理：网页"启动和托盘"一节在压缩包版里写明"删掉这个文件夹之前，先在这里或托盘菜单里关掉'登录时启动'"；忘了关的话，在任务管理器里关掉那一项，或者装上安装版（6.4 会删掉它，或者你勾了自启就改成指向安装版），或者再起任何一份压缩包版（照上面的 `moved` 改指向它）。不另加"移除这一份"的菜单项：关掉"登录时启动"就是这个动作。

### 6.6 口令模式下开机

- 照 m5-spec 9.9：服务先起来、处于锁定，HTTP 是起着的，Dot、Agent、定时任务都没起。
- 托盘图标显示锁，登录后发一条气泡"OpenDots 已锁定：点这里解锁"（只发一次）。点气泡或菜单的"解锁 OpenDots…"：浏览器没有会话时给配对页（5.6），配对后就是解锁页。
- 网页和安装程序的勾选框旁边写明："口令模式下，开机后不解锁，Dot、Agent 和定时任务都不会跑。"
- 不做"在本机记住口令"（1.2）。

---

## 7. 安装、升级、卸载

### 7.1 安装程序（已确认，见第 14 节第 5 题）

推荐 Inno Setup，许可是自有的宽松条款（[license](https://jrsoftware.org/files/is/license.txt)）。版本：官方下载页现在推荐 Inno Setup 7（7.1.1，2026-10-28），它加了扩展长度路径的支持，去掉了 MAX_PATH 的限制；6.7.4 同一天发布，还在维护（[下载页](https://jrsoftware.org/isdl.php)）。7.1.1 在只有 64 位的 wine 下能编（F8），照第 5 题用 7.1.1（第 3.3 节）。VS Code 的用户版、Ollama 都用 Inno（[code.iss](https://github.com/microsoft/vscode/blob/main/build/win32/code.iss)、[ollama.iss](https://github.com/ollama/ollama/blob/main/app/ollama.iss)），Ollama 的形态（后台加托盘加自启）和 OpenDots 最像，脚本结构照它写。不选：WiX（Linux 上跑不了，二进制有 OSMF EULA）、MSIX（不签名装不上；AppData 写入被重定向，codex、git、npm 在 AppData 新建的东西你自己的终端看不到）、Squirrel（2020 年起停更）。NSIS 是退路：makensis 能在 Linux 上原生跑，但关进程、HKCU 卸载项都要自己写。

脚本 `scripts/package/windows/opendots.iss`：

- `PrivilegesRequired=lowest`，不设 `PrivilegesRequiredOverridesAllowed`；`DefaultDirName={autopf}\OpenDots`；`AppId` 固定一个 GUID；卸载项写 HKCU（`<AppId>_is1`）。
- 开始菜单建 `OpenDots` 快捷方式；"桌面图标"是可选任务，默认不勾。
- `[Run]`：`{app}\OpenDots.exe --after-install`，`postinstall nowait runasoriginaluser`，不加 `skipifsilent`，静默升级后也会拉起托盘（[文档](https://jrsoftware.org/ishelp/topic_runsection.htm)）。`runasoriginaluser` 本来就是 `postinstall` 的默认，v1.0 写明；安装程序是你自己提权启动的时候它降不了权，所以有下面"以管理员身份运行的不装"。`--after-install` 照手动启动处理（5.6 自动打开一次网页），升级时（安装程序判断已有旧版）改带 `--after-upgrade`，只弹气泡"已升级到 <版本>"，不开浏览器。
- 安装路径里有中文、空格都要能用（第 11.5 节第 1 步用"张 三"这样的用户名测）。
- **以管理员身份运行的不装（v1.0 补）：** `PrivilegesRequired=lowest` 只是不主动要权限。你右键"以管理员身份运行"、在管理员终端里跑、或者在 UAC 框里输入了另一个管理员账户的密码时，安装程序本身就是提权的，`[Run]` 的 `runasoriginaluser` 和 `ExecAsOriginalUser` 都降不了权：装完拉起的托盘、它起的服务、Claude Code、Codex 都会带着管理员令牌跑；输入别的账户的密码时还会装进那个账户。
  - `InitializeSetup` 一开头读这个进程令牌的 `TokenElevationType`，只拦 Full（2），这时还什么都没读、没改。Default（1，关了 UAC 或者标准用户）、Limited（3，管理员账户直接双击）、读不出来（0）照常装。不按 `IsAdmin` 判断：关了 UAC 的机器上它总是真。
  - 拦下时写日志；有界面时弹框"安装程序是以管理员身份运行的，没有安装。请直接双击运行安装程序，不要选'以管理员身份运行'，也不要在管理员终端里运行。……"，然后以退出码 1 结束（静默安装不弹框，退出码也是 1）。
  - 命令行带 `/ODALLOWELEVATED` 时跳过这项检查，只给 wine 冒烟用：wine 里所有进程的令牌都是 Full（11.2）。照实写：这个开关谁都能在命令行上传，等于公开的绕过。
  - 卸载程序没加同样的检查：以管理员身份卸载不拉起托盘，影响小。以 SYSTEM 身份运行时令牌是 Default，不拦。
- **安装目录要写得进去（v1.0 补）：** 目录定下来、前面的检查都过了以后，用这个进程的令牌实测一次，不按路径前缀判断：目录存在就在里面试，不存在就在最近一个存在的上级目录里试；建一个 `opendots-write-probe-<时间>-<n>` 目录（不以 `node` 开头，不会被当成上次卸载的残留），在里面写一个文件，马上删掉。往上找不到存在的目录（比如盘不存在）就放行，交给 Inno 自己报错。
  - 所有种类都查，升级也查：不查的话升级会先在给 `node.exe` 改名那一步失败，提示成"被别的程序占着"，原因不对。这一步在退出托盘、列进程之前。
  - 写不进去时的提示分两种。第一次安装："OpenDots 按当前用户安装，当前用户写不进 <实际试的目录>（Program Files 这类位置要管理员权限）。请换一个目录，比如 <`{autopf}\OpenDots` 展开后的路径>。"升级："OpenDots 装在 <目录>，当前用户写不进这个目录（可能是以前以管理员身份装的）。请先在 设置→应用 里卸载那一份，再重新运行安装程序。"
  - 有界面时在目录页弹出提示、停在目录页；静默安装在 `PrepareToInstall` 失败，退出码 7。
- **安装目录只给 OpenDots 用（v0.7 补）：** 升级时安装程序要删旧文件、结束从安装目录启动的进程，所以必须先确认这个目录确实是 OpenDots 的。
  - 算"是 OpenDots 的"只有两种：一是 HKCU 卸载项的 `Inno Setup: App Path` 规范化后不分大小写等于 `{app}`，并且 `{app}\OpenDots.exe` 在；二是 `{app}\OpenDots.exe` 和 `{app}\app\build.json` 都在，并且 `channel` 是 `installer`。光有 `app\server.mjs` 不算。
  - 卸载时你选了"跳过"留下的残留目录也算：里面只剩 `node\node.exe`、`node\node.exe.old-*` 和空目录。这时照 7.2 第 2～5 步列进程、改名、点名 MCP 桥。
  - 第一次安装选的目录已存在、非空、又不是上面几种：拒绝，请你换一个（比如在后面加上 `\OpenDots`）。压缩包版的目录（`channel` 是 `zip`）也拒绝。有界面时在目录页拒绝，静默安装时在 `PrepareToInstall` 返回原因。
  - 已经装在 A、这次 `/DIR` 给了 B：拒绝，请你先卸载那一份。不拒绝的话，卸载项改指向 B，A 成了没人登记、卸不掉的目录。卸载项还在、但 A 里已经没有 `OpenDots.exe` 时，按第一次安装处理。
  - 是不是升级只用一个判断：卸载项的 App Path 等于 `{app}`，并且那里的 `OpenDots.exe` 在。目录定下来以后再算。7.2 第 0 步、自启勾选框、`first-run.json`、`--after-install` 还是 `--after-upgrade` 都按它。
- 桌面图标：只在升级、并且上一次勾了"桌面图标"时，才删 `{autodesktop}\OpenDots.lnk`。第一次安装不碰你桌面上已有的同名快捷方式。

### 7.2 程序在跑时覆盖升级

- 关掉 Inno 的 Restart Manager（`CloseApplications=no`）：它对控制台程序发 CTRL_C，对窗口程序发 WM_CLOSE，后台的 node 没有窗口，靠不住（[微软](https://learn.microsoft.com/en-us/windows/win32/rstmgr/guidelines-for-applications)）。Ollama 也关掉了它（ollama.iss:52-53）。
- `PrepareToInstall` 里：
  0. **第一次安装时另一份在跑（v0.6 补；v0.7：升级时 `--only-self` 返回 3 也走这一步）：** `{app}\OpenDots.exe` 还不存在，但会话里已经有托盘（`CheckForMutexes('Local\OpenDots.Tray')`，单实例不分安装位置，5.4）。不处理的话，`--after-install` 会被单实例转给那一份，安装版不启动，`first-run.json` 留到你下次手动启动它。问你"另一份 OpenDots 正在运行。装好以后要先退出它，这一份才会启动。现在退出它吗？"：选"是"，取出新的 `OpenDots.exe` 到 `{tmp}` 跑 `--quit --wait 60`；选"否"或者静默安装（`WizardSilent`，不论带不带 `/SUPPRESSMSGBOXES`），不动另一份，照常装完，告诉你这一份要等那一份退出以后再启动。
  1. `{app}\OpenDots.exe` 存在时跑 `OpenDots.exe --quit --only-self --wait 60`（5.4）。托盘照"注销"以外的正常退出走（`shutdown {reason: "upgrade"}`，不弹"有 Agent 在跑"的确认）。`--quit` 只管托盘和它起的服务。退出前先记下托盘原来在不在跑，取消时要用。
  2. 列出还在跑、从 `{app}` 下启动的进程，带上命令行（`Get-CimInstance Win32_Process`，同一用户的进程读得到）。按可执行文件的路径找，不按映像名：按 `node.exe` 名字杀会杀掉你别的 Node 程序。路径按前缀比（`.StartsWith(<app>\, OrdinalIgnoreCase)`），不用 `-like`：`-like` 会把路径里的 `[`、`]` 当成通配符。脚本用 `-EncodedCommand`（UTF-16LE 的 Base64）传，测试用的 TS 版在 `scripts/package/windows/scan-script.ts`；路径里的 `'` 按 PowerShell 的规则写成两个，不直接拼进命令字符串。只结束同一会话里的进程：别的会话或账户的（几个账户共用一个手选的安装目录时会碰到）不结束，照第 5 步请你去那边退出。原来这里还举了"你又以管理员身份运行安装程序，提权的 PowerShell 读得到、也杀得掉"的情况，v1.0 起走不到：以管理员身份运行的安装程序在 `InitializeSetup` 就不装了（7.1）。
  3. 分两类处理：
     - **你终端里的 MCP 桥：** 命令行里带 `opendots-mcp.mjs` 的 `{app}\node\node.exe`。你加进 Claude Code、Codex 的 `opendots-mcp` 命令就是它（10.2 的令牌页拼的），只要终端里的 Claude、Codex 开着就一直在跑，升级时经常碰到。不杀：杀了你那边只看到 MCP 断了，不知道原因（已确认，见第 14 节第 16 题）。
     - **其余的**（没退干净的服务、odjob、runner）：`Stop-Process -Force`，再等 5 秒。
  4. **给 MCP 桥让路：** 桥占着的只有 `{app}\node\node.exe`（脚本 `opendots-mcp.mjs` 启动时读完就关了）。把它改名成 `node\node.exe.old-<时间>`：Windows 允许给正在跑的 exe 改名，不允许覆盖、删除。新版照常写进去；正在跑的桥继续用旧文件，你下次开 Claude、Codex 时用新的。托盘每次启动时试着删掉 `node\*.old-*`，删不掉（桥还开着）就下次再删。旧的桥连新的服务没问题：它只是把 JSON-RPC 原样转给 `/mcp`，令牌文件的格式有版本号（S/cli/mcp-shim.ts 的 `TOKEN_FILE_VERSION`），格式变了的那一版要在发版说明里写"请重开终端里的 Claude、Codex"。能不能改名在 Windows 上实测（第 15.2 节 W9）。
  5. 改名也失败、或者还有别的占着的文件：安装界面点名"终端里的 Claude Code、Codex 开着 OpenDots 的 MCP 桥（N 个），请关掉它们后点重试"（不是桥的照实列出路径），按钮"重试""取消"。不强杀桥，不装一半。
     - 挡路的只有两种（v0.7 补）：OpenDots 自己的程序；程序文件落在安装程序要写、要删的位置上的（`{app}\OpenDots.exe`、`odjob.exe`、`unins*.exe`，`{app}\node\`、`app\`、`licenses\`、`source\` 下）。别的只写日志。
     - 往下装之前，无条件试着独占打开 `{app}\OpenDots.exe`、`{app}\odjob.exe`，打不开也走这一步，点名"OpenDots 还在运行（可能是以管理员身份运行的），请从托盘菜单退出后点重试"。原因：`--quit` 没退成，列进程又可能看不到它（提权运行的托盘读不到路径、PowerShell 被拦）。原来这种情况照样往下装，覆盖 `OpenDots.exe` 失败，旧版也坏了。
  6. **取消或者装不成（v0.7 补）：** 在这一步取消或失败时，文件还没动。托盘原来在跑，就以你的身份重新拉起 `{app}\OpenDots.exe --after-cancel`（5.4 补的参数：照手动启动，但不开浏览器、不弹气泡；`--after-upgrade` 会弹"已升级到 <版本>"，这时并没有升级）。提示照实写"没有装新版，OpenDots 会重新打开"，不写"旧版原样留着"：`--quit` 已经让它退出了。F 实现时定的两点：会话里还有托盘在跑（比如 `--quit` 超时）就不拉；第 0 步问过你、让另一份退出的，没装成也不拉它，安装程序不知道它在哪。
- **旧文件拷完以后再删（v0.7 补）：** 编安装包时生成新版的文件清单；拷完（`ssPostInstall`）再删 `{app}\app`、`licenses`、`source`、`node\node_modules` 里不在清单上的旧文件，遍历时跳过 junction 这类重解析点。不在拷文件之前整目录删：Inno 回滚不恢复删掉的旧文件，中途取消或失败（磁盘满、文件被占着）会留下没有 `app\server.mjs` 的旧版。Inno 也不备份被覆盖的文件，所以拷到一半失败时旧版仍然可能不完整：这时照实告诉你"这次没装完，OpenDots 现在可能不完整，请重新运行安装程序"（静默安装只写日志），不拉起托盘。
- 静默安装的对话框：第 0 步只要是静默安装就当作"否"。"重试/取消"沿用 Inno 的规矩：只带 `/VERYSILENT`、不带 `/SUPPRESSMSGBOXES` 时照样弹，无人值守的部署要两个都带。
- **已知缺口：** 列进程的 PowerShell 没有总时限（Inno 的 `ExecAndCaptureOutput` 只能等它结束）。脚本里会阻塞的地方大多有上限（`Get-CimInstance -OperationTimeoutSec`、等进程退出的 5 秒），PowerShell 本身被杀毒软件挂起、WMI 卡在连接阶段时，安装界面会停在"准备安装"。没复现过，这一版不改。
- 数据目录 `%USERPROFILE%\.opendots`、配置目录 `%APPDATA%\OpenDots` 不在安装目录里，覆盖安装不碰。
- 升级后第一次启动：服务照常跑迁移（S/db/migrate.ts），和开发版升级一样。附带的 Node 版本变了不影响数据目录里装的 Claude SDK、dsh（纯 JS）。odjob 的预编译版本跟着换。

### 7.3 首次启动

1. 安装程序拉起托盘（`--after-install`），托盘读 `first-run.json` 设好自启（6.4）。
2. 托盘起服务。服务定数据目录（S/runtime/data-dir/startup.ts）、自检、开库、起 HTTP。
3. 没有网页会话，托盘打开配对页，你在核对窗口里点"是我"（5.6）。
4. 你在网页上照常配置供应商、Codex 等。git 没装时卡在第 2 步，托盘弹窗（5.7）。

从开发版换到安装版：数据目录相同，直接接着用；`opendots-mcp` 的命令按 4.9 提醒你重新复制。

### 7.4 卸载（已确认，见第 14 节第 10 题）

- 卸载程序的 `[Code]`（`CurUninstallStepChanged(usUninstall)`，删文件之前）先跑 `OpenDots.exe --quit --only-self --wait 60`，再照 7.2 第 2、3 步：没退干净的服务进程结束掉，MCP 桥不杀。v0.7 照实改：原来写的是 `[UninstallRun]`，实现时改在 `[Code]` 里做，才能看退出码、列进程、弹"重试""跳过"。`--only-self` 返回 3（正在跑的是另一份）时不动它，照常卸载。返回 4（认不出，比如提权运行的托盘）时也照常卸载，不做 7.2 第 5 步的独占打开检查（F 实现时定的）：你要的就是卸载，删不掉的 `OpenDots.exe` 列在最后一页，请你关掉以后手动删。
- MCP 桥还开着时，`{app}\node\node.exe` 删不掉（改名也只是换个名字留在原地；按用户安装没有权限登记"重启后删除"）。卸载程序列出来，请你关掉终端里的 Claude Code、Codex 后点"重试"；你选"跳过"就留下这几个文件，最后一页写明位置，关掉桥以后手动删（已确认，见第 14 节第 16 题）。
- 删：安装目录（Inno 自动）、开始菜单和桌面的快捷方式（Inno 自动）、Run 的 `OpenDots` 值和 `StartupApproved\Run` 的同名值（`[Code]` 里删，只在 Run 的值指向本安装目录时删，指向另一份的不动；v0.7：Run 的值删掉了才删 `StartupApproved` 的同名值，不然任务管理器里你关掉的那一项会变回"已启用"，删不掉 Run 时写进最后一页）、托盘自己的日志 `%LOCALAPPDATA%\OpenDots\tray.log`。
- 最后一页列"没删掉的文件"时，只查已知会留下的几样：`node\node.exe`、`node\node.exe.old-*`、`OpenDots.exe`、`odjob.exe`、`first-run.json`。不递归整个安装目录（v0.7 补）：安装目录里要是有别的文件，原来会把它们，甚至数据目录、主密钥，都列成"请手动删"。有别的文件时只写一句"安装目录里还有不是 OpenDots 装的文件，没有动"。
- 留：数据目录（事件、记忆、worktree、Claude SDK、编译缓存）、配置目录（主密钥、令牌文件、`data-dir.json`）。卸载的最后一页写明这两个位置，"要彻底删除，手动删掉这两个目录；删掉主密钥后已保存的密钥再也解不开"。数据目录搬过时，读出 `data-dir.json` 的 `dataDir`，写成"实际的数据目录：<路径>"，只显示，不删（v0.7 补）；读不出来时提醒你删配置目录之前先记下它。同一页还写明：你加进 Claude Code、Codex 的 `opendots-mcp` 要自己去掉（`claude mcp remove --scope user opendots`、`codex mcp remove opendots`，S/cli/mcp-shim.ts:186-189 打印的就是这两条），不然它们每次启动都会报 MCP 起不来。
- 不提供"同时删除数据"的勾选框：数据里有记忆和密钥，而且数据目录可能被搬过（指针文件）、可能是环境变量指定的，卸载程序里算对它不值得冒删错的风险。
- 不撤 Codex 沙箱在工作区上加的 ACL（D-164 的 elevated 留下的），照实写在文档里。

---

## 8. 代码签名和 SmartScreen（已确认，见第 14 节第 11 题）

**不签名的后果：**

- 从网上下载的安装包、压缩包里的 `OpenDots.exe`，双击时 SmartScreen 弹蓝框"Windows 已保护你的电脑"，要点"更多信息"再点"仍要运行"。每个新版本的信誉从零攒；企业策略可以禁止继续。
- Win11 的智能应用控制开着时，没签名又没信誉的可执行文件直接拦，没有"仍要运行"（[微软](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation)）。`odjob.exe` 由 node 用 `CreateProcess` 起，不经 SmartScreen，但智能应用控制照样管（推断，未实测，第 15.2 节 W8）。现编的 odjob 同样没签名，所以正式包不靠现编（4.9）。
- `node.exe` 带 OpenJS Foundation 的签名，不受影响。
- 没签名的 NSIS 安装包常被 Defender 的 `!ml` 启发式误报（[例](https://github.com/lbjlaq/Antigravity-Manager/issues/3380)），Inno 有没有同样的问题未知；误报了到 [wdsi](https://www.microsoft.com/en-us/wdsi/filesubmission) 申诉。

**选项和代价：**

| 选项 | 代价 | 限制 |
| --- | --- | --- |
| 不签名 | 0 | 上面那些 |
| [SignPath Foundation](https://signpath.org/terms.html) | 免费 | OSI 许可证、不含专有组件、已经发布过、每次发版手动批准、主页写明"Code signing policy"、成员开 MFA、要提供卸载；证书发给 SignPath Foundation，你看到的发布者是它；用 GitHub Actions 时签名之前的 job 都要跑在 GitHub 托管的 runner 上；会审知名度，新项目可能被拒，社区说批准要 1 周到 2 个月 |
| [Certum 开源证书](https://shop.certum.eu/open-source-code-signing-on-simplysign.html) | 云端版约 49 欧/年（搜索摘要里的价格，未逐字核实） | 发给个人；证书最长 460 天（2026-03-01 起，[CA/B](https://cabforum.org/working-groups/code-signing/requirements/)）；同样要攒信誉 |
| Azure Artifact Signing | 约 9.99 美元/月 | 个人只限美国和加拿大（[微软](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/code-signing-options)），用不了 |

**推荐：** 第一版不签名，安装说明里写清怎么过 SmartScreen、智能应用控制开着时装不上；同时去申请 SignPath（它要求"已经发布过"，正好）；被拒再考虑 Certum。要签的有：安装包、卸载程序（Inno 的 `SignedUninstaller`）、`OpenDots.exe`、`odjob.exe`。SignPath 每次要手动批准，没法在编译过程里调用，签名时分两轮：先签里面的 exe 和卸载程序，打好安装包再签安装包。在 Linux 上签用 [jsign](https://ebourg.github.io/jsign/)。这一版只在构建脚本里留好"签名"这一步的位置，不接任何签名服务。

---

## 9. 许可证和对应源码

### 9.1 随包的许可证文件

`licenses/` 里：

- `COPYING`：OpenDots 的 GPL-3.0 全文。
- `THIRD_PARTY_NOTICES.txt`：构建脚本生成。来源：
  - 打进 `server.mjs`、`info-worker.mjs`、`opendots-mcp.mjs` 的包（F1 实测 83 个"包名@版本"，77 个包名）：按打包器的模块清单找到每个包的目录，取 LICENSE、NOTICE 原文。许可证分布：MIT 50、BSD-2 13、Apache-2.0 12（都没有 NOTICE）、ISC 4、BSD-3 2、Unlicense 1、MIT AND Zlib 1。
  - npm 包里没带 LICENSE 文件的 8 个（pi-agent-core、pi-ai、pi-schema、pi-telemetry 1.5.2，clean-git-ref 2.0.1，data-uri-to-buffer 4.0.1，diff3 0.0.3，standardwebhooks 1.1.1）：从源码仓库取原文，放进 `scripts/package/licenses/<包名>@<版本>.txt` 提交进仓库。打进去的包缺许可证原文，构建失败。
  - 网页依赖：vite 的 `build.license` 产物（3.2 第 4 步，JSON）。vite 只收 license、licence、copying 开头的文件，找不到时那一项没有原文。这时也去 `scripts/package/licenses/` 找补的原文，找不到就构建失败（v0.8 补）。网页依赖的 NOTICE vite 也不收：现在 6 个网页依赖都是 MIT，包里都没有 NOTICE；以后加 Apache-2.0 的网页依赖时要另外补上。
  - "自带许可证"要求至少有一个 license、licence 或 copying 开头的文件；NOTICE、THIRD_PARTY_NOTICES 只算附带。只有 NOTICE 的包算缺原文，照上一条去找补的（v0.8 补）。
  - 现有的 `THIRD_PARTY_NOTICES.md`（pi-coding-agent 1.5.2）照抄的代码声明。
  - **Inno Setup（只在 Windows 安装版里）：** 安装程序的外壳和留在安装目录里的 `unins000.exe` 都是 Inno 的二进制，随产品分发，按下面"进产物的都列"的规则要列，放 Inno 的版权行和许可全文（[license.txt](https://jrsoftware.org/files/is/license.txt)）。它的许可本身只要求二进制里原有的版权声明不删（第 2 条），致谢"感谢但不强制"（第 3 条）。压缩包版没有 Inno 的东西，不列。
  - `OpenDots.exe`、`odjob.exe` 是 OpenDots 自己的代码，GPL-3.0。mono 编的 exe 里只有我们的 IL 和对 .NET Framework 程序集的引用：F6 看过引用表，托盘只引用 mscorlib、System、System.Windows.Forms、System.Drawing，odjob 只引用 mscorlib，没带进 mono 自己的程序集，不用列 mono。
- `claude-runner.LICENSE`：runner 的 MIT 声明（`packages/claude-runner/LICENSE`），同时也放在 `app/claude-runner.mjs` 旁边。
- Node 的 LICENSE 在 `node\LICENSE` 原样保留（159KB，含 OpenSSL、ICU、V8、npm 等），`THIRD_PARTY_NOTICES.txt` 开头注明它的位置。
- **产物里的版权注释靠不住，`THIRD_PARTY_NOTICES.txt` 是唯一来源（F3）：** rolldown 不压缩也只留三类注释：legal 注释（含 `@license`、`@preserve`，或以 `/*!`、`//!` 开头）、注解（`@__PURE__` 等）、JSDoc（`/** … */`）；普通的 `/* … */` 和 `//` 注释一律去掉。很多包的版权头是普通注释：依赖源文件里带版权注释的，`server.mjs` 92 段去掉了 61 段，`info-worker.mjs` 7 段去掉了 3 段。比如 `@mozilla/readability` 的 Apache-2.0 文件头（`Copyright (c) 2010 Arc90 Inc`）在 `info-worker.mjs` 里一处都没有。所以每个包的 LICENSE、NOTICE 一律按模块清单取原文，不指望产物里留着。
- 我们自己源文件开头的 `// SPDX-License-Identifier: …` 也被去掉了。四个产物开头用 tsdown 的 `banner` 写自己的许可证声明，用 legal 注释的形式（`/*! … */`）才留得住：`claude-runner.mjs` 写 MIT，另外三个写 GPL-3.0-or-later。草稿 `scripts/package/tsdown.config.ts` 已经这样配。
- `@hono/zod-openapi`（S 的 package.json:18）声明了但没用到：它没被 import，摇树摇掉了，没进任何产物（F1），按模块清单生成时本来就不会进清单。从依赖里删掉只是整洁，不影响清单。
- 构建时用到、不进产物的（tsdown、vite、lightningcss 的 MPL-2.0 等）不列。进产物的都列，包括安装程序和卸载程序本身。

### 9.2 Claude Agent SDK 照旧不打包

- 包里没有 SDK、没有 `claude` CLI。第一次启用 Claude 时，由附带的 npm 装到 `<数据目录>/claude-sdk/<版本>/`（D-39、D-83、D-115、handoff 第 4 节）。
- **怎么查：** 不按包名字符串查。服务和 runner 自己的代码里本来就有 `@anthropic-ai/claude-agent-sdk` 这个字符串（npm 安装的参数、找 SDK 的路径：S/runtimes/claude-install.ts:37、:52，adapter-claude/src/versions.ts:18，claude-runner/src/install-info.ts:8，后者会打进 `claude-runner.mjs`），按字面查会一直失败，最后只会被放宽成什么也不查。改成两条：
  1. 按打包器的模块清单（或 `.map` 的 `sources`）断言四个产物里没有一个模块来自 `node_modules/@anthropic-ai/claude-agent-sdk/`（也不来自它的平台包 `claude-agent-sdk-<平台>-<架构>`）。
  2. 再查特征串，产物里出现就失败。用两条（F12）：`Query closed before response received`（`sdk.mjs` 里是 `function rI(){return Error("Query closed before response received")}`）和 `CLAUDE_AGENT_SDK_VERSION`（导出名，和 `process.env.CLAUDE_AGENT_SDK_VERSION="0.3.326"`）。钉住的 0.3.326（adapter-claude/src/versions.ts:11 的 `CLAUDE_TESTED_SDK_VERSION`）的 `sdk.mjs` 里各有，同包的 `core.mjs` 里也各有 1 次，SDK 的别的入口被打进来也查得到；我们的四个产物和 `packages/**/*.ts` 里都没有。
     - 特征串必须是代码里的字面量或标识符，不能取注释：SDK 被打进来时注释会被去掉（9.1），`Anthropic PBC`、`Version: 0.3.326` 这种只在注释里的查不到。
     - 换 SDK 版本（versions.ts）时，重新确认这两个串还在。
  - 11.1 有一个反例测试：临时让一个入口 import SDK，构建必须失败（第 13 节第 6 条）。现在没有任何 package.json 声明这个依赖，第 1 条平时一定过，它防的是以后有人加进来。
- `@anthropic-ai/sdk`（0.129.0，MIT）是另一个包，pi-ai 用它直接调 Anthropic 的接口，照常打进去，上面的规则不能误伤它。

### 9.3 GPL 对应源码（已确认，见第 14 节第 12 题）

打包后的 JS 不管压不压缩都是目标代码，GPLv3 第 1 节说对应源码包括构建脚本，第 6 节要求随目标代码提供对应源码，或者在同一个地方提供同等的获取方式（[GPLv3](https://www.gnu.org/licenses/gpl-3.0.txt)）。现在仓库没有 git remote，还没有公开的发布地点。推荐：

- 构建脚本用 `git archive <commit>` 导出 `opendots-<版本>-source.tar.gz`，保留源码、`pnpm-lock.yaml`、`scripts/package/`、托盘源码和文档。`.gitattributes` 用 `export-ignore` 排除私有交接文档和原始探针日志。构建和 CI 均核对实际归档，出现敏感文件、命中凭据规则或遗漏其他受版本管理的文件时停止。通过后，同一份源码包放进各平台的 `source/` 和发布目录 `release/<版本>/`。
- `licenses/SOURCE.txt` 写明：版本、commit、源码包在哪、怎么构建（`pnpm install --frozen-lockfile && pnpm package --target win-x64`）、附带的 Node 是官方原版（给出下载地址和哈希）。
  - v0.8 补：Windows 包要的工具链参数写出来：`--toolchain-env`，给一个把 mcs、monodis、wine 放进 PATH 的 sh 文件；安装程序另要 `--wineprefix` 或 `--inno-license`。再指向 `scripts/package/build.ts` 文件头的说明。v1.0：`--toolchain-env` 没有默认位置，不给就要设 `OPENDOTS_TOOLCHAIN_ENV`，样例在 `scripts/package/windows/toolchain-env.example.sh`（3.3）。
  - 还写明：从源码包重新构建时，`build.json` 里的 commit 会和原包不同。
- 有了公开仓库以后再改成"源码在同一个发布页"。

---

## 10. API 和网页

### 10.1 API

| 接口 | 说明 |
| --- | --- |
| `GET /api/v1/system` 加 `install` | `{channel, installDir, appDir, nodePath, nodeVersion, arch, commit, builtAt}`，开发版 `channel: "dev"`、路径为 null。现在只有 version、platform、dataDir 和自检（C/routes.ts:291-325） |
| `GET /api/v1/system` 加 `tray` | `{connected, trayVersion}`：有没有托盘经控制通道连着 |
| `GET /api/v1/system` 加 `paused` | 第 4.7 节的标记 `{since} \| null` |
| `POST /api/v1/commands` 的 `platform.pause`、`platform.resume` | 第 4.7 节。只有网页会话能提交，令牌回 403 |
| `GET /api/v1/autostart` | `{status, command, otherPath, limitNote}`。服务经控制通道问托盘，2 秒没回就回 `unsupported` 加原因 |
| `POST /api/v1/autostart {action: "enable" \| "disable" \| "reenable" \| "repoint"}` | 第 6.2 节。只给网页会话，Origin 校验照旧。不进事件库（它是系统状态，不是 OpenDots 的数据），日志记一行 |
| `GET /pair`（不带码）、`POST /pair/requests`、`GET /pair/requests/:id` | 第 5.6 节的核对式配对，只在控制模式下、托盘开的 2 分钟窗口里有效。不在 `/api` 下，不要会话；Host、Origin 照常校验；`GET /pair?code=` 照旧给终端打印的链接用 |

- 关口：`/autostart` 不用密钥，`locked`、`confirm_move` 时也能用，`maintenance` 时回 503。`platform.*` 是命令，照关口的规则挡（m5-spec 10.8）。
- 没有加不认证的健康检查：托盘看进程和控制通道，用不着。

### 10.2 网页

- **常规页**（W/pages/settings/GeneralSettings.tsx）：
  - "启动和托盘"一节：自启的状态和开关（第 6.2、6.3 节的表）；口令模式下的说明（6.6）；压缩包版写明"删掉这个文件夹之前，先关掉'登录时启动'"（6.5）；没有托盘时写"在终端里运行时，托盘和自启不可用"。
  - 系统信息（W/pages/settings/SystemInfoSection.tsx）加安装方式、安装位置、Node 版本、架构、commit。
- **暂停横幅：** 全局暂停时每页顶上一条"已暂停：Dot 不处理消息，排队的 Agent 和信息搜集不启动。Codex、dsh 已经在跑的命令会跑完，可能还在改文件。"，带"继续"按钮（第 4.7 节；"可能还在改文件"是第 14 节第 6 题原有的，v0.6 补回）。设置页的"常规"里也有"暂停所有工作"按钮，和托盘是同一个命令；按钮旁写点下去的全部后果（正在跑的 Agent 这一轮被打断、信息搜集停下、继续以后不自己接着跑），并写明要马上停下命令就到 Agent 页点"停止"（v0.6 按网页的文字检查补）。
- **没有配对的页面：** 文字改成"在任务栏右下角的 OpenDots 图标上点右键，选'配对新的浏览器'。在终端里运行的，输入 p 回车。"v0.6 按网页的文字检查补：托盘那一项用默认浏览器打开，这个浏览器不是默认的就按住 Shift 点、复制地址粘贴过来；终端的写明用这个浏览器打开打印出来的链接。
- **令牌页：** `opendots-mcp` 的命令照旧按 `mcpShim` 拼（W/pages/settings/tokens.ts:86-95），安装版拼出来是 `& "<安装目录>\node\node.exe" "<安装目录>\app\opendots-mcp.mjs"`；路径不带版本号，升级后不用改（升级时开着的桥不会被杀，7.2）。4.9 的通知链到这里。
- **通知设置**（NotifySettings.tsx）：把"关掉网页就收不到"改成"关掉网页后由托盘弹出气泡（只在 Windows 的安装版和压缩包版里）"，跟着第 14 节第 7 题。

---

## 11. 测试

### 11.1 单测

- `layout`：打包版、开发版、缺文件三种；Windows 和 POSIX 路径。
- 控制通道：协议的编码解码、超长行、不认识的类型、版本不一致；stdout 上只出协议行（把 console 换掉以后再 `console.log` 一次，断言进了 stderr）；`hello` 里带中文和空格的 `exePath`、行首带 U+FEFF 的第一行都能解析（5.3）；`early.ts` 在定数据目录之前就把 console 改走了 stderr（4.5）。
- `startupFailure()`：第 4.5 节表里的每种错误都映射到对的 `code`，`EADDRINUSE` 是 `port_in_use`，不认识的错误返回 null。
- `state.phase`：第 4.8 节的对照表逐行；关口的 `starting` 没有挡着的原因时是 `starting`，不是 `moving`。
- `autostartStatus`：第 6.2 节的表逐行，加路径大小写、引号、260 字符上限、`StartupApproved` 的 02、06、03、全 0、长度不对；`first-run.json` 是 `false` 而状态是 `moved` 时选 `disable`（6.4）。
- `platform.pause`、`platform.resume` 的决策函数：一次提交产生全部事件；已经暂停的 Dot 不动；不给 Dot 写"你中断了"、不发逐个 Dot 的"已自动暂停"；正在跑的信息搜集停下、原因是 `platform`；只恢复 `platform` 原因的；重放幂等；暂停时 `dot.resume` 照常能单独恢复一个 Dot；`schedule()` 在暂停时不启动排队的 Agent。
- 配对核对（5.6）：窗口外的申请拒绝；同一个窗口里两个申请都作废；2 分钟没回答作废；`open.url`、`pairing` 里不带码；限频。
- 通知分类函数搬到 contracts 后，网页原来的单测照旧通过（W/lib/notifier 的测试改成测共用的那份）。
- 源码扫描：没有 `stdio: "inherit"`、Windows 上没有 `detached: true`、直接调 `child_process` 的都带 `windowsHide: true`（4.4）。
- 构建脚本：`node.json` 的哈希校验；许可证缺失时失败，Windows 安装版的清单里有 Inno 的声明（9.1）；产物扫描的几条规则（3.2 第 3 步、9.2），加一个反例：临时让一个入口 import Claude Agent SDK，构建必须失败；入口里有 `=== process.argv[1]` 时失败；两个 exe 的 PE 子系统不对时失败（3.2 第 5 步）。

### 11.2 在 Linux 上对打好的包跑冒烟和干跑

`pnpm package --target linux-x64` 出包后，`packages/testkit/e2e/package-smoke.ts` 把 tar.gz 解到临时目录，用 testkit 的隔离环境（临时 HOME、TMPDIR、git 不读真的全局配置，30752f5a2aa7 的守卫）跑：

1. `node/bin/node app/server.mjs --control-stdio`，端口 0。假托盘（11.3）收到 `hello`、`state {phase: "open"}`。
2. 假托盘点"配对新的浏览器"，对配对页走一遍申请、核对、拿会话 Cookie（5.6）。`GET /api/v1/system` 的 `install.channel` 是 `tar`、自检全过、迁移 12 个都跑了。
3. 网页首页和一个资源文件能取到（静态目录对）。
4. 信息搜集：对 testkit 的假网页（fake-web）跑一次 `fetch_url`，走 `info-worker.mjs`。
5. Claude：用 testkit 的假 SDK 起一次 runner 探测（`claude-runner.mjs --sdk <假 SDK>`），断言服务进程自己没有接管 console（4.2 的回归）。
6. `opendots-mcp.mjs`：领一个令牌，调一次只读工具；再经一个指向安装目录的符号链接跑一次，照样能用（入口不做"是不是主模块"的判断，3.2 第 3 步）。不带参数直接跑、经链接跑，用法都只打印一遍、退出码 2（F13 的回归：照现在的源码打包，直接跑会打印两遍）。再经符号链接跑一次启动脚本 `opendots --version`（v0.8 补，2.3）。
7. 场景 1 的干跑（已确认按退路 (a)，D-333，见第 14 节第 18 题）：只跑到"派 Agent"，见下面的"退路"。"检查点提交 → 交回"由 11.5 第 9 步用真 Codex 跑。下面 (b) 的写法留着，以后做发版回归时用。原来的目标是走完"交代一件事 → 派 Agent → 检查点提交 → 交回"。
   - **假模型的接法（F7 已核实，不用改服务）：** 冒烟脚本直接 import testkit 的 `FakeResponses`（`packages/testkit/src/fake-responses.ts`，只用 Node 内置模块），起在 127.0.0.1。Dot 的模型用 pi-ai 内置的 `openai/gpt-5`（api 是 `openai-responses`），模型配置的 `baseUrl` 指到 `http://127.0.0.1:<端口>/v1`；服务的环境变量给 `OPENAI_API_KEY=sk-fake-…`：模型和供应商都没填密钥名时，pi-ai 自己读供应商的环境变量（S/runtime/models.ts）。
   - 步骤：经配对拿会话 Cookie；`PATCH /settings {patch: {codex: {binary: <假 codex>}}}`；`POST /projects`（临时 git 仓库）；`POST /dots {model: {provider: "openai", modelId: "gpt-5", baseUrl: <假服务>}, projectIds: [...]}`；`POST /dots/:id/messages`。假服务按请求里 `function_call_output` 的个数依次回 `work_order_open` → `workspace_request` → `agent_spawn` → 一句话。
   - **假 Codex：** testkit 的 `fake-codex`（`packages/testkit/src/fake-codex.ts`）接不进来：它是进程内的 `AgentDriver`，经 `createOpenDots` 的 `createDrivers` 选项注入，不是可执行文件；打包后的服务只能经 `settings.codex.binary` 换 Codex。按 (b) 写：testkit 新写一个独立的假 `codex app-server`，stdio 上的 JSON-RPC，照 `packages/adapter-codex/test/fixtures/*.ndjson` 的帧回放；`--version`、`login status` 照检测要的回；收到 `turn/start` 时改工作区里的文件、调 `submit_report`。`settings.codex.binary` 指到它的启动脚本。归 G 块，估计半天到一天。
   - 断言：任务单、工作区（worktree，`ready`）、Agent 记录；检查点提交进了工作区的分支；Dot 收到交回的汇报；假模型只收到 `POST /v1/responses`。
   - 退路（第 18 题的 (a)）：只跑到"派 Agent"，断言任务单、工作区、Agent 记录、假 codex 被以 `app-server` 起过。0 核对就是这样跑的：5 个模型请求，Agent 派出后因为假 codex 退出而 `failed`；在 `unshare -rn` 的断网命名空间里重跑结果一样，整个过程不用外网。
     - G1 实现时补的两点：假 codex 除了 `--version`，还要对 `login status` 回退出码 0 和"Logged in using an API key"，不然检测结果是 `needs_auth`。设好 `settings.codex.binary` 以后，要先等 `rt:codex` 重新检测成 `ready` 再给 Dot 发消息，不然还是 `not_installed`。这两种状态都会被 core 的 `unusableReason` 挡住，派不出 Agent。0 核对那次派得出去，是碰巧赶在检测完之前。
     - 工作区有两个：项目根目录本身（`project_root`），和 Dot 要的 worktree。Dot 调 `workspace_request` 时没带 `workOrderId`，所以任务单和工作区的关联落在 Agent 上：Agent 同时挂着 `workspaceId` 和 `workOrderId`。
8. `pause`、`resume`、`shutdown`，退出码 0；再起一次，关掉 stdin，正常退出；`kill -9` 后再起，能对账。
9. 全程断言：配对码不出现在 stderr、`logs/`、`open.url`、`pairing` 里，也不出现在任何子进程的命令行（`/proc/<pid>/cmdline`）里；Agent 子进程的 `/proc/<pid>/fd` 里没有控制通道的管道（13 第 2 条）；stdout 上每一行都是协议；没有任何东西写到临时 HOME 以外。

这些不调模型、不联网，进合并点的测试（单独一个命令，不进 vitest 的默认集合，因为要先出包）。Windows 包在 Linux 上只做静态检查：目录、文件、`build.json`、许可证、产物扫描。

安装版的静态检查（v0.8 补）：

- 在 wine 里静默装好以后，对安装目录照样查（`check-windows.ts --installed <目录>`）：`channel` 是 `installer`，声明里有 Inno 那一节、内容是 Inno 的 license.txt 原文，`unins000.exe`（PE、子系统 2）和 `unins000.dat` 都在，`node\` 和官方压缩包逐个文件一致。安装版允许多出 `first-run.json` 和 `node\node.exe.old-*`，压缩包版一个多余的文件都不许有。
- 要出安装程序、要 wine，慢（一次约 15 分钟），所以是可选的一步：`pnpm smoke:package --installer`，发版前跑。它把工具链的 wine 前缀复制一份来用，出包和安装都在副本里做，跑完结束这个前缀的 wineserver 并删掉副本。
- `--strict`：检查里有跳过的项时退出码不为 0，冒烟带上它。跳过的项包括没装 monodis、没有 Node 缓存、没有 `SHA256SUMS`、Linux 包的 commit 对不上。没给的可选参数（`--linux-tarball`、`--inno-license`）不算跳过。
- 安装程序的 wine 冒烟（`scripts/package/windows/tests/smoke-wine.sh`，v1.0 补）：wine 里所有进程的令牌都是提权的（`TokenElevationTypeFull`），所以每次装都带 `/ODALLOWELEVATED`（7.1）。第 1 步另有两种：一次不带它、也不带 `/SUPPRESSMSGBOXES`，断言退出码 1、没卡在对话框上、没装任何文件、没写卸载项；`/DIR=Z:\proc\…` 模拟写不进去的目录（wine 不管 ACL，Linux 的 `/proc` 里建不了目录），断言退出码 7、提示和建议的目录对、没走到列进程。Default、Limited 两种令牌和按 ACL 写不进去的目录 wine 里造不出来，留给 11.5。

### 11.3 没有显示器时怎么测托盘逻辑

- **假托盘：** `packages/testkit/src/fake-tray.ts`，Node 写的，照托盘的做法起服务（三路管道、`--control-stdio`），能发每一种消息、断言收到的消息、模拟托盘被杀（关掉 stdin）。服务这边的逻辑都靠它测（场景 160 起）。
- **C# 的 `TrayCore`：** 看守进程的状态机（第 5.2 节的表：退出码怎么办、10 分钟 4 次、30 秒超时）写成不引用 WinForms 的类，输入是"子进程退出了、过了多久、收到了什么消息"，输出是"重启、停下、弹什么"。装了 mono 就在 Linux 上用一个小的测试程序跑表驱动的用例（mono 已装好；0 核对的样品 `TrayCoreTests.exe` 16 个用例、92 步在 mono 上全过，覆盖 2 秒重启、10 分钟第 4 次停下的边界、30 秒强制结束、注销等 4 秒等，F6）。D1 照这个写。
- **托盘的 wine 冒烟：** `native/windows/tray/tests/smoke-wine.sh` 先编出 `OpenDots.exe` 和假服务，再在 wine 里实跑托盘，每个场景一个安装目录（路径带中文和空格）。场景：
  - A 手动启动（自动打开、第二个实例、`--quit`）；B 崩溃 70 后 2 秒重启（`--autostart`）；C `fatal` 的中文；D 卡住 30 秒强杀；E 10 分钟内第 4 次崩溃停下；F 版本不一致；G 服务自己以 0 退出；H 坏行和超长行；I 核对式配对的窗口；J 注销（`wineboot --end-session`）；
  - K 没有托盘时 `--quit`；L 真的注册表（autostart 的四个动作）；M `first-run.json` 和只弹一次的"在 ^ 里"；N 气泡；O 起服务前补 `HKCU\Environment` 里新加的 Path（5.7）；P `--quit --only-self`；Q `--after-cancel`；R 提权托盘的 Quit 事件打不开（`--only-self` 报 4，不带报 1）；
  - v1.0 补两个：**S** 注销被取消（`tests/SessionPoke.cs` 发 `WM_QUERYENDSESSION`，再发 wParam 为 FALSE 的 `WM_ENDSESSION`：托盘、服务照常在，5.2）；**T** 环境块里有只差大小写的两项（`tests/EnvDupLaunch.cs` 这样起托盘：服务照常起、每组只拿到一份，5.7）。
  - C、E、F、I 还查弹窗的初始焦点在哪个按钮上。
- 图标、菜单、气泡、注册表只在 Windows 上人工看。

### 11.4 场景（160 号起）

160. 托盘"打开"：没有会话时回不带码的配对页地址，申请、`pair.confirm`、`pair.answer {ok: true}` 后页面拿到会话 Cookie，再"打开"回普通地址；回"不是"、超时、窗口外的申请、同一个窗口里两个申请都拿不到会话；配对完成后托盘收到一条"刚有一个浏览器完成了配对"的 `notify`。
161. 全局暂停：一条命令一次提交；Dot 以 `platform` 暂停，没有逐个 Dot 的通知；正在跑的 Agent 被打断、会话留着，Dot 的上下文里没有"你中断了"；正在跑的信息搜集停下，排队的信息搜集和 Agent 不启动；暂停期间到点的定时任务消息排队；继续以后只恢复 `platform` 的，你单独暂停的不动；暂停中重启，照旧暂停；重启后不会只暂停了一半（暂停的提交之前崩溃，一个都没暂停；之后崩溃，全都暂停）。
162. 关闭：`shutdown` 正常退出（退出码 0、`bye`、子进程都结束）；关掉 stdin 同样；关闭途中再来一次不强退。
163. 口令模式启动：`state {phase: "locked"}`，只发一条"已锁定"通知；解锁后 `open`；锁定时 `pause` 回 `ack {ok: false}`。
164. 控制模式下搬数据目录：`moving` → 同进程重启（`starting`）→ `open`，端口不变，控制通道不断。正常启动、正常关闭的全过程里从不出现 `moving`。
165. 通知转发：没有网页事件流时转给托盘；有网页连着不转；回放不转；10 秒内多条合成一条；`kindOnly` 不带正文。
166. 已知的启动失败（实例锁被占、自检没过、端口被占、指针指的目录不在、有 `MOVED-TO.json`）：stdout 第一行是 `hello`，接着是 `fatal`（`code` 照第 4.5 节的表），再以退出码 1 退出；`message` 是给人看的话；stdout 上没有别的东西。
167. 自启：假托盘报不同的事实，`GET /autostart` 的状态对；`POST` 发出的 `autostart.apply` 对；`disabled_by_you` 时 `enable` 不改 `StartupApproved`，只有 `reenable` 才改；`--autostart` 启动时不发 `repoint`。
168. 安装位置变了：`install.json` 记的和这次不同、有生效令牌时发一条通知，没有令牌不发，同一个位置不重复发。

每个场景都有一条"重启以后"的断言，照 handoff 5.1 的自查清单。

### 11.5 Windows 上的人工验收

要你的 Windows 机器。往系统里装程序、写自启项之前先问你。按顺序：

1. 用 Linux 上出的安装包装一遍（中文用户名或带空格的路径各试一次，没有这样的账户就新建一个临时账户，先问你）。SmartScreen 的提示照实记下。中文用户名下看托盘的"关于"、启动失败弹窗里的中文和路径不乱码（5.3 的编码）。
2. 不弹控制台窗口：启动、派 Agent、跑项目检查、git 操作时都没有黑窗口闪过。
3. 托盘：各状态的图标和提示、菜单每一项、单实例（再双击一次）、气泡（关掉网页后让一个 Dot 提问）。开机、关闭的过程中托盘从不显示"正在搬数据目录"。配对：核对窗口的数字和浏览器上的一样；用 Process Explorer 看浏览器进程的命令行里没有配对码。
4. 退出：有 Agent 在跑时退出，Agent 停下、下次启动接着跑；退出确认框开着 1 分钟，期间在网页上派 Agent、刷新几次，服务不卡（5.3 的读线程）；任务管理器结束托盘，node 也退出，没有残留的 codex、git、claude、odjob 进程。
5. 登录时自启：注销再登录，自动起来；看日志确认注销时服务是被强杀的、下次启动对账正常（W2）；任务管理器里关掉，网页显示"你关掉了"，再登录不起；网页上"重新打开"。压缩包版挪个位置再启动，自启改指过去。
6. 口令模式：开机后锁定，气泡，解锁。
7. 升级：在跑的时候装一个版本号加一的包，托盘自动退出、升级、重新起来，数据还在，自启状态不变。再做一次，这次先在终端里开着接了 `opendots-mcp` 的 Claude Code：升级成功，Claude 那边的 MCP 不断，`node\node.exe.old-*` 在你关掉 Claude 以后的下一次托盘启动时删掉（7.2）。安装到带 `[`、`'` 的目录里再升级一次（路径匹配）。
8. 卸载：自启项、快捷方式都没了，数据目录和配置目录都在，最后一页写了去掉 `opendots-mcp` 的命令。终端里开着 MCP 桥时卸载，卸载程序点名请你关掉。
   - v0.7 补几项：
     - 压缩包版在跑时卸载安装版，压缩包版不退出（`--only-self` 返回 3）。
     - 以管理员身份运行托盘后再升级：`--only-self` 返回 4，安装程序独占打开 `OpenDots.exe` 失败，提示"可能是以管理员身份运行的"，不往下装。
     - 在"重试/取消"点取消：OpenDots 重新起来，不开浏览器，不弹"已升级"。
     - 选一个非空的目录：被拒绝。
     - 数据目录搬过时，卸载最后一页写出实际位置。
9. 场景 1：用真的 Codex 和最便宜的模型跑一遍（m1-spec 第 10 节第 4 步）。**会调模型，照例先问你。**
10. 第 15.2 节列的几项。
11. v0.8、v0.9 补，整体审查以后要在 Windows 上看的：
    - 升级时留着一个没退干净的托盘或 odjob：被结束，不当成挡路（进程扫描脚本的修复，只在 Linux 的 pwsh 里用假的进程表跑过）；`{app}` 下的外来 exe 挡路。
    - 任务管理器里结束后台 node：托盘写"后台服务意外退出"，不写"启动失败"。
    - 装好的 `node\` 里有 `.` 开头的文件（比如 `node_modules\npm\.npmrc`）。
    - 搬过数据目录、服务停在 `confirm_move` 时双击启动：浏览器自动打开。
    - 在网页上吊销正开着的这个浏览器的会话：页面停下，托盘气泡又能弹（5.8）。
12. v1.0 补，V 验收修复以后要在 Windows 上看的（Linux 上只跑过单测和 wine 冒烟）：
    - odjob（3.3、4.9、5.3）：
      - 派一个 Codex Agent，在设置页检测一次 Codex（`codex --version`）：子进程一退出 odjob 就退，不再空等 60 秒。在网页上停掉 Agent：`odjob kill` 很快返回 `killed`、退出码 0，服务日志里没有 "counting the process id list instead" 那行。
      - 跳出 Job 的后代：完全访问的 Codex Agent 用商店版 pwsh 跑 `ping -t localhost`，在任务管理器里结束 `codex.exe`，pwsh 和 ping 都被结束。再正常关一个 ACP Agent，没有残留。
      - 顺带核对两个没实测的前提（Process Explorer 看）：根进程退出了、句柄还开着时，按进程号打得开、取得到创建时间；商店版 pwsh 的父进程是 `codex.exe`。
      - 开发版：数据目录的路径里带 `[1]` 和空格，第一次起受管进程时 csc 能编出 odjob；csc 认 `/utf8output`、`/codepage:65001`。
      - 在带 `[`、`]` 的仓库路径下跑 `build-windows.ps1`，能编出 `odjob.exe`。后面的 `& $resGenExe`、`Invoke-Checked $peCheckExe` 这次没改，在这种路径下也看一眼。
      - elevated 沙箱模式下，让一个以 `CodexSandboxOffline` 身份运行的命令试着创建名叫 `Local\opendots-<K>-platform` 的互斥量（K 是数据目录路径的 sha256 前 8 位，S/process/windows.ts 的 `jobName`），占着时让平台跑一次 git：记下建没建成、平台的 git 报什么错。做完让那个命令退出。这只是确认 5.3"平台 Job 名可能被抢先建"那条已知缺口的前提，这一版不修。
    - 项目检查、沙箱、Claude（m1-spec 4.4、6.4，m4-spec 2.2）：
      - elevated 和 mxc 两种实现下，检查命令写 `npm --version`、`npx --version` 能跑；检查命令里再起的 PowerShell 也认 `PSExecutionPolicyPreference`。
      - 组策略把执行策略设成 Restricted 或 AllSigned 的机器上（没有这样的机器就跳过）：就绪检查出提醒，写的策略名对；命令前面那句 try/catch 接得住被拦时的异常，命令不中断。
      - 中文 Windows（代码页 936）上，PowerShell 和 .NET 的中文报错在检查结果里能读；git 等常用工具的中文输出没有因此变乱。
      - Agent 读不到 gcloud、gh 的真实配置目录；`_netrc`、`.netrc` 在 curl 和 git 下照 m1-spec 4.4 说的那样。以前用 elevated 跑过的机器上可能有一个 OpenDots 建的空 `%USERPROFILE%\.netrc`，你有 `_netrc` 的话删掉它。
      - Claude：原生安装器装在 `%USERPROFILE%\.local\bin\claude.exe` 时，条目不填路径也找得到；只有 npm 的 `claude.cmd` 时，设置页显示新的说明；只给 PATH、HOME 这几个变量时 `claude.exe --version` 能跑。
    - 安装程序（7.1）：
      - 右键"以管理员身份运行"：弹框说不装，退出。在管理员终端里跑 `/SILENT`：退出码 1。标准用户在 UAC 框里输管理员密码（over-the-shoulder）：同样被拦下。
      - 管理员账户直接双击、标准用户、关了 UAC 的机器：照常装。装完在任务管理器"详细信息"里加上"已提升"列，`OpenDots.exe`、`node.exe` 都是"否"。看一下装完拉起的托盘（`runasoriginaluser`）、升级后 `ExecAsOriginalUser` 拉起的托盘是谁的身份。
      - 不提权运行，带 `/DIR="C:\Program Files\OpenDots"`：有界面时弹出提示、停在目录页；`/SILENT` 时退出码 7；安装日志里有"写入测试：在 C:\Program Files 里建不了目录"。
      - 在管理员终端里带 `/ODALLOWELEVATED` 运行，`/DIR="C:\Program Files\OpenDots"`：写入测试通过（安装日志写"写入测试：C:\Program Files 写得进去"），探测用的 `opendots-write-probe-…` 目录已经删掉。这样装上的是提权身份，看完卸掉。
    - 托盘（5.2、5.4、5.6、5.7）：下面用到的 `SessionPoke.exe`、`EnvDupLaunch.exe` 是测试工具，不在安装包和压缩包里，只在 Linux 打包机上由 `native/windows/tray/tests/smoke-wine.sh` 编出来（在 `release/.stage/tray/`）。从打包机拷过去，或者在 Windows 上用 csc 编 `native/windows/tray/tests/` 下对应的 `.cs`（`SessionPoke.cs` 用 `/target:exe`，`EnvDupLaunch.cs` 用 `/target:winexe`）。
      - 注销被取消：开一个有没保存内容的记事本，点注销，在"这些应用阻止注销"的界面点取消：托盘和服务都在，Agent 没停（也可以用 `release/.stage/tray/SessionPoke.exe <输出文件>` 模拟）。再正常注销一次：`tray.log` 先写"答应，先不停服务"，再写"开始退出（session_end）"，最后是"服务已退出"或"在 4 秒内没退出"。
      - 前台：浏览器被挡住或最小化时，分别从资源管理器、桌面快捷方式、开始菜单再双击 OpenDots：浏览器来到前面，不只是任务栏闪。`tray.log` 里第二个实例那行写的是"前台权限交出去了"还是"没交成"。左键单击托盘图标也试一次。
      - 浏览器在前台时 `taskkill /F /IM node.exe`："后台服务意外退出"的窗口出在浏览器上面。
      - 在 cmd 里跑 `release/.stage/tray/EnvDupLaunch.exe "<OpenDots.exe 的完整路径>" --autostart`：服务照常起，`tray.log` 里有"建服务的环境时报错……自己按不分大小写重建"和"PATH、Path 留 Path"这样的行。
      - 开着远程桌面（或别的长时间占着剪贴板的程序），按住 Shift 点"配对新的浏览器"：先再试，最后弹"没能复制"。正常时弹"已复制"的气泡（开着勿扰看不到是预期的）。

没做到的写进交接文档。

---

## 12. 分块、风险等级、文件归属

照 handoff 5.1（D-255）。先做"0 核对"，再搭骨架，然后 A、B、C1、C2、D1 五块并行，C3、D2 分别接在 C1、D1 后面，第二波 E、F、W 三块，最后冒烟和 Windows 验收。0 核对和 S 骨架已经做完。

| 块 | 内容 | 主要文件 | 风险 | 审查 |
| --- | --- | --- | --- | --- |
| 0 核对 | 第 15.1 节的本机核对，不调模型：tsdown 四个入口能打、动态 import 内联、打出来的服务在 Linux 上跑通现有的冒烟；vite `build.license`；Node zip 的内容；SEA 验证（结论写 `docs/spikes/m6-sea.md`）。装 mono、wine 之前先问你。结论写 `docs/spikes/m6-checks.md`，改了设计的告诉你 | `docs/spikes/m6-*.md`、`scripts/package/` 的草稿 | 低 | 集成者读结论 |
| S 骨架 | contracts：控制通道协议的类型（`C/control.ts`，含 `pair.confirm`、`pair.answer`）、`SystemInfo` 加 `install`、`tray`、`paused`，`/autostart` 和 `/pair/requests` 的路由类型，`platform.pause`、`platform.resume` 命令和事件，`DotPauseReason` 加 `platform`（core/handlers/dot.ts 的 `AUTO_PAUSE_TEXT` 跟着补一项），Agent 的排队原因加 `platform_paused`；读模型的暂停标记（`platform_state` 的新一行，不用新迁移）；core 里 `handlers/platform.ts` 的占位并加进 `index.ts`；`runtime/layout.ts` 的接口和开发版实现；`VERSION` 挪到 `S/version.ts`；`S/control/early.ts` 的占位，main.ts 第一个 import 它 | `packages/contracts/**`、`server/src/db/**`、`server/src/store/projector.ts`、`core/src/handlers/{index,dot}.ts`、`server/src/runtime/layout.ts`、`server/src/version.ts` | 高（契约、读模型） | 并到整体审查；集成者看 diff |
| A 构建脚本 | 第 3、9 节：`scripts/package/**`（Node 的钉版和校验、tsdown 配置、组装、许可证清单（含 Inno）、源码包、zip、tar.gz、产物扫描（含 SDK 的模块清单和特征串、入口判断、PE 子系统）、`build-windows.ps1`）；根 `package.json` 的脚本和 tsdown 依赖 | `scripts/package/**`、根 `package.json`、`pnpm-lock.yaml` | 中（下载校验是供应链，按高一级查哈希那一段） | 自查；哈希校验那一段集成者逐行看 |
| B 服务端适配 | 第 4.1～4.4、4.6、4.9 节：各处改用 layout；claude-runner 入口（删 `import.meta.main`）；`opendots-mcp` 的打包入口 `S/cli/mcp-shim-main.ts` 和 `mcp-shim.ts` 的拆法（3.2 第 3 步）；worker、迁移、网页目录；接上 `odjobPath`；Codex 的检测接上 `managedProbeSpawn`（5.2）；`build.json` 和 `install`；npm 的缓存和日志；安装位置变了的通知和 `install.json`（4.9），场景 168；源码扫描的单测（含 `windowsHide`，4.4 的放行规则） | `server/src/{main.ts 里找资源的部分,app.ts,db/migrate.ts,info/runner.ts,cli/shim-location.ts,cli/mcp-shim.ts,cli/mcp-shim-main.ts,runtimes/claude-dot.ts,effects/runtimes.ts}`、`packages/claude-runner/src/index.ts`、`packages/adapter-claude/src/**`（只改入口常量）、`testkit/test/s168-*` | 高：4.2 的 runner 入口会让服务进程接管 console 和 stdin，接 `odjobPath`、Codex 的检测是进程管理（D-255：一块里有一处高风险，整块按高查） | 一个对抗审查，对照不变量 3、4 和 11.2 第 5、6 步 |
| C1 控制通道 | 第 4.5、4.8 节，第 5.3 节的服务这一边：`early.ts`、`--control-stdio`、console 改走 stderr、生命周期（`hello`、`shutdown`、EOF 关闭、SIGHUP、`bye`）、`fatal` 的各种 `code`（`startupFailure()` 返回 `{code, message}`、`port_in_use`）、`state` 和 phase 对照、搬家标记、托盘 `pause`、`resume` 的 `ack`（提交 `platform.pause`、`platform.resume`，actor `user`、`via: "tray"`；决策函数归 C2）、`GET /system` 的 `tray`；假托盘；场景 162、163（"只发一条已锁定通知"那一句除外）、164、166 | `server/src/main.ts`、`server/src/control/**`、`server/src/runtime/data-dir/service.ts`（搬家标记）、`testkit/src/fake-tray.ts`、`testkit/test/s{162,163,164,166}-*` | 高（启动、关闭、同进程重启时的控制通道） | 一个对抗审查（对照第 4.5 节、4.8 节的表和不变量 5、12、14） |
| C2 全局暂停 | 第 4.7 节：`platform.pause`、`platform.resume` 的决策函数，core/schedule.ts 的挡点（排队原因 `platform_paused`），信息搜集的停下（原因 `platform`），要不要告诉总 Dot（S 骨架在 workorder-health.ts 留了注释）；场景 161。只动 core：命令、事件、路由（令牌回 403）、读模型的标记 S 骨架已经有了 | `core/src/handlers/{platform,info,workorder-health}.ts`、`core/src/schedule.ts`、`testkit/test/s161-*` | 高（一次提交、重放、重启后不会只暂停一半） | 一个对抗审查（对照第 4.7 节和不变量 10） |
| C3 配对、通知、自启转发 | 第 5.6、5.8 节，第 6.3 节的服务这一边：核对式配对（配对页、`POST /pair/requests`、`GET /pair/requests/:id`、2 分钟窗口、`pairing`、`pair.confirm`、`pair.answer`、限频）、`open.url`（有没有会话、点气泡跳的路径）；通知分类搬到 contracts，托盘通知转发（数事件流的在线连接、10 秒合并、锁定时只发一条"已锁定"）；`/autostart` 路由的服务端转发（`autostart.query`、`autostart.apply`，2 秒没回就 `unsupported`）；场景 160、165，和场景 163 里"只发一条已锁定通知"那一句 | `server/src/control/**`（C1 合并后接着加）、`server/src/http/{app,auth,sse,autostart}.ts`、`contracts/src/notify.ts`（新）、`web/src/lib/notifier.ts`（只改成引用 contracts 那份）、`testkit/test/s{160,165}-*` | 高（配对的安全） | 一个对抗审查（对照第 5.6 节和不变量 1、11） |
| D1 托盘主体 | 第 5 节的托盘这一边：进程看护（5.2 的表，`TrayCore`）、协议和读写线程、编码（5.3）、单实例（5.4）、菜单、图标、提示（5.5）、打开和配对核对窗口（5.6）、退出和启动失败（5.7）；托盘日志（4.6）；启动参数 `--autostart`、`--after-install`、`--after-upgrade`、`--quit --wait`（v0.7 加 `--only-self` 和 `--after-cancel`）；启动时清 `node\*.old-*`（7.2）；版本资源、清单文件；mono 上的 `TrayCore` 测试 | `native/windows/tray/**` | 高（进程、重启） | 一个对抗审查（对照第 5.2 节的表、5.3 的实现约束和第 13 节）；Windows 上人工验收 |
| D2 气泡和自启 | 第 5.8 节的托盘这一边：显示 `notify`，点气泡照"打开"处理；第一次启动的"在 ^ 里"（5.5）、`--after-upgrade` 的"已升级"也走这里。第 6.1、6.2、6.5 节的托盘这一边：回 `autostart.facts`，`autostart.apply` 的四个固定动作（只碰 `Run` 和 `StartupApproved\Run` 下名为 `OpenDots` 的值），`--autostart` 启动时不写 Run 键；读、删 `first-run.json`（6.4） | `native/windows/tray/**`（D1 合并后接着加） | 高（写注册表，不变量 8） | 一个对抗审查（对照第 6.2 节的表和不变量 8）；Windows 上人工验收 |
| E 自启 | 第 6 节：`autostartStatus` 和动作选择（含 `first-run.json`）、服务这边的 `hello.firstRun`、`autostart.set`、`autostart.status`（6.3、6.4，v0.5 补）、单测、场景 167 | `server/src/runtime/autostart.ts`、`testkit/test/s167-*` | 中 | 自查 |
| F 安装程序 | 第 7 节：`opendots.iss`、`PrepareToInstall`（列进程、分两类、给 MCP 桥改名让路）、卸载的 `[Code]`、`first-run.json`、`--after-install`、`--after-upgrade`；托盘启动时清 `node\*.old-*` 的那几行归 D1 | `scripts/package/windows/**` | 中；结束进程、改名、删注册表那一段按高查 | 自查；那一段由整体审查里看进程的那位对照不变量 9 逐行看；Windows 上人工验收 |
| W 网页 | 第 10.2 节 | `packages/web/**` | 低 | 测试和构建；照 5.1 先让一个独立的 agent 对照你的原话检查一遍文字 |
| G 冒烟 | 第 11.2 节的 `package-smoke.ts`；11.2 第 7 步按退路 (a)（D-333，不写假 `codex app-server`）；整套 testkit | `packages/testkit/e2e/package-smoke.ts` | 低 | 测试 |
| V 验收 | 第 11.5 节，要你的 Windows 机器 | 交接文档 | — | 你 |

- **顺序：** 0 → S → A、B、C1、C2、D1 并行；C3 在 C1 合并后开始，D2 在 D1 合并后开始 → 逐块合并 → E、F、W 并行（E 依赖 C3 的 `/autostart` 转发和 D2 的注册表动作；F 依赖 D1 的 `--quit --wait` 和 D2 读 `first-run.json`）→ G → 整套 testkit → V。
- **文件冲突：**
  - `server/src/main.ts` 归 C1；B 只改"找网页目录"那一行（S 已经改成调 `layout.webDir()`），B 实现 layout。
  - `app.ts` 归 B（接 `odjobPath`、注入路径、Codex 检测的 `managedProbeSpawn`）。C1 的控制通道不进 `app.ts`，只用 `createOpenDots` 返回的对象。搬家标记由 C1 在 `runtime/data-dir/service.ts` 里设，S 已经在 app.ts 留好 `moving()`，C1 只改读它的那一行（app.ts 里的 `TODO(C 块)`）。
  - `GET /system` 是在 app.ts 里拼的，没有单独的 `http/system.ts`：`install` 归 B；`tray` 归 C1，C1 经 `createOpenDots` 的一个选项把控制通道的状态传进去，app.ts 里只加读它的一行，合并时集成者对着 B 的改动看。
  - `server/src/control/**` 由 C1 先建，C3 在 C1 合并后往里加配对、通知、自启的消息；`native/windows/tray/**` 由 D1 先建，D2 在 D1 合并后往里加。前后两块不同时改。
  - core 只有 C2 改，C1、C3 不碰 core；`core/src/handlers/index.ts` 只有 S 改（已改完）。
  - `web/src/lib/notifier.ts`：C3 只把分类函数改成引用 contracts 那份，W 在 C3 合并后才开始。
- **整体审查：** 两个审查者，一个看进程和重启（5.2 的表、EOF、注销按被强杀、搬家时的控制通道、phase 对照、暂停一次提交和重启、升级时的关进程和 MCP 桥改名），一个看安全和许可（核对式配对、配对码不进命令行和剪贴板、Agent 拿不到管道、注册表只碰两个值、哈希校验、许可证清单、SDK 不进包），对照第 13 节。

**预计时间：** Linux 上的实现到出包、过冒烟，15～24 小时。v0.1 估 12～20 小时，这一版加了核对式配对（服务、配对页、托盘窗口三处）、MCP 桥的改名让路、`early.ts` 和 `fatal` 的种类、暂停的信息搜集，B 块多一次对抗审查。里程碑 5 实际用了约 27 小时，比估计多很多；这次 C# 和 Inno 的工具链在 Linux 上只跑通了编译（F6、F8），编出来的东西在 Windows 上能不能用还没验证，所以给宽一点。v0.4 把 C、D 拆成五块（对抗审查从 3 个变成 6 个），预计时间不改。Windows 验收要你在场 3～5 小时（比 v0.1 多了注销、开着 MCP 桥升级、确认框开着 1 分钟这几项），发现问题回来改再验一轮的话再加 4～8 小时。开工前照 5.1 第 8 条再报一次额度。

**最大的风险：** Windows 上才看得到的行为（不弹窗、管道句柄不被 Agent 继承、注销时被强杀后的对账、托盘读管道不卡、协议的中文编码、正在跑的 `node.exe` 能不能改名、注册表和任务管理器的联动、SmartScreen 和智能应用控制）在 Linux 上一样也测不了；mono 编的 exe 和 wine 编的安装程序在 Linux 上编得出来（F6、F8），在 Windows 上能不能用也还没验证（W4）。每发现一个问题都要经你的 Windows 机器往返一次。缓解：0 核对已经把工具链跑通，D1 尽早出一个最小的托盘给你试（只有图标、打开网页、配对核对、退出），不等全做完。

---

## 13. 不变量（整体审查对照用）

1. **配对码只走控制通道和终端。** 控制模式下托盘交给浏览器的地址不带码，配对要你在托盘里核对；配对码、核对用的数字不出现在任何进程的命令行、剪贴板、日志、stderr、事件、错误信息、崩溃日志里。终端（TTY）里照旧打印带码的链接。照实写：它防的是读命令行、读剪贴板这种偷看，防不住以你身份运行、会模拟点击的程序（第 5.6 节）。Linux 冒烟查 `/proc/<pid>/cmdline`，Windows 上用 Process Explorer 看。
2. **Agent 拿不到控制通道。** 服务起子进程一律用新建的管道，继承来的 stdin、stdout 不可继承；Linux 上用 `/proc/<pid>/fd` 自动测，Windows 上实测。
3. **打包版里每个子进程入口都是打好的 `.mjs`，无条件运行。** 产物里没有 `import.meta.main`；来自 `packages/` 的模块里没有指向 `.ts` 的路径（pi-ai 按变量加载、走不到的两处列白名单；开发版 layout 的几个文件名也是白名单，v0.8 补；第 3.2 节第 3 步）；入口不做"是不是主模块"的判断，直接跑和经链接跑都只跑一遍；服务进程不会跑起 runner 的 `main`；layout 缺任何一项就拒绝启动。
4. **不弹控制台窗口。** 托盘以 `CREATE_NO_WINDOW` 起 node；服务起子进程不用 `inherit`，Windows 上不用 `detached`，直接调 `child_process` 的都带 `windowsHide: true`；托盘是 GUI 子系统，odjob 是控制台子系统。
5. **退出先软后硬。** 托盘只经控制通道要求关闭，从不发信号；30 秒后才强制结束；stdin 读到 EOF 必定开始正常关闭；关闭只开始一次。注销、关机不在这条里：那时 node 收不到通知，按被强杀算，靠 `synchronous=FULL` 和下次启动的对账。
6. **Claude Agent SDK 不进包。** 产物的模块清单里没有来自 `@anthropic-ai/claude-agent-sdk` 的模块，也没有它的特征串（不按包名字符串查，第 9.2 节）；只由附带的 npm 装到数据目录（D-39、D-83、D-115）。
7. **打进包的东西都有来源和许可证。** Node 按钉住的哈希校验；打进去的每个包、安装程序和卸载程序本身（Inno）都有许可证原文，缺了构建失败；包里或同一个发布地点有对应源码和构建脚本。
8. **你关掉的自启不改回去。** 程序只在你点"重新打开"时写 `StartupApproved`；`--autostart` 启动时程序不自动写 Run 键（你自己点开关照做）；注册表只写 `Run` 和 `StartupApproved\Run` 下名为 `OpenDots` 的两个值（只读的另有深浅色主题和 5.7 的 PATH）。
9. **升级、卸载不碰你的数据，不打断你的终端。** 只碰确实是 OpenDots 的安装目录，安装目录只给 OpenDots 用（7.1，v0.7 补）；不让另一份 OpenDots 不经确认就退出；数据目录和配置目录不在安装目录里；安装程序和卸载程序不删、不改它们；只结束从安装目录启动、没退干净的服务进程（按路径前缀比，不按映像名、不用通配符）；不杀你终端里 Claude、Codex 开着的 `opendots-mcp`。
10. **全局暂停可撤销、可重启、不会只做一半。** `platform.pause`、`platform.resume` 各是一个决策函数一次提交；`platform.resume` 只恢复因 `platform` 暂停的 Dot；暂停标记在读模型里，重启后不丢；暂停期间平台不自己开始新的 Agent 一轮、不启动信息搜集；暂停停不下的（Codex、dsh 正在跑的命令）照实写在横幅上。
11. **通知不弹两次。** 有网页事件流连着时托盘不弹（吊销、过期的网页会话的流会被断开，不算连着，v0.8 补）；回放不弹；分类和开关只有一份（contracts）。
12. **没托盘时一切照旧。** 不带 `--control-stdio` 时，终端里的行为、退出码、配对链接的打印和现在完全一样。唯一的例外：端口被占改成只打印原因、不打调用栈（第 4.5 节）。
13. **托盘不让服务卡住。** 托盘在后台线程不停读 stdout、stderr，对话框不挡读，读线程投给 UI 线程用 `BeginInvoke`；协议两边都是不带 BOM 的 UTF-8，服务容忍行首的 U+FEFF（第 5.3 节）。
14. **托盘显示的状态和服务的真实阶段一致。** `state.phase` 按第 4.8 节的对照表推出来，正常启动、关闭的过程中从不出现 `moving`。

---

## 14. 要你拍板的问题

每题附推荐。第 1～17 题你已按推荐确认（2026-11-20），第 k 题记为 D-(315+k)；第 18 题（v0.4 新加）你已确认按 (a)（2026-11-21，D-333）。

1. **各平台做到哪一步**：Windows 做完整的（安装程序、压缩包、托盘、自启）。Linux 只出一个附带 Node 的 tar.gz 加启动脚本，没有托盘，自启只在文档里给 systemd 用户单元的写法；它主要用来在这台开发机上对打好的包跑冒烟。macOS 不做：没有 Mac 测，而 SMAppService 要求整个 .app 至少 ad-hoc 签名。另一个做法是 Linux 也做 XDG autostart 的开关，但没有托盘，起来了你也看不到。推荐：如上（第 1.1、2.3 节）。
2. **托盘用什么做**：C# WinForms，目标 .NET Framework 4.8（Win10/11 自带），零依赖，和 odjob 同一套编译方式（托盘编成 GUI 子系统，odjob 照旧是控制台程序）；判断逻辑放 Node，托盘只画图标、菜单、气泡、看住子进程、写两个注册表值。另外的候选：fyne systray（Go，维护着，但要引入 Go 工具链）、Rust tray-icon、Electron、Tauri（太重）、systray2（没人维护了）。推荐：C#（第 5.1 节）。
3. **进程关系和通信**：托盘是父进程兼看门狗，用看不见的控制台起 node；两者经 stdin/stdout 上的 JSON 行通信（不带 BOM 的 UTF-8，托盘在后台线程不停读），不开端口、不用命名管道；node 读到 stdin 结束就正常关闭；崩溃 2 秒后重启，10 分钟内第 4 次就停；退出先发关闭请求，30 秒后强制结束。注销、关机时 node 收不到任何通知，按被强杀算，靠事件库的 `synchronous=FULL` 和下次启动的对账；托盘尽力发关闭请求，不保证。另一个做法是服务和托盘分开跑、托盘经 HTTP 查状态（Jellyfin 的做法），但 Windows 上没有能让服务正常关闭的信号，而且 HTTP 上没法安全地和托盘核对配对。推荐：如上（第 4.5、5.2、5.3 节）。
4. **在哪编 C# 和安装程序**：在这台 Linux 开发机上装 mono（编两个 exe）和 wine 加 Inno（打安装程序，版本见第 5 题），全流程在 Linux 上出包；装之前先问你；不行就在你的 Windows 上跑 `build-windows.ps1`。另一个做法是一开始就只在 Windows 上编，但每次改托盘都要你的机器。推荐：先试 Linux（第 3.3 节）。
5. **安装程序**：Inno Setup，按当前用户装到 `%LOCALAPPDATA%\Programs\OpenDots`，不要管理员权限，关掉 Restart Manager，升级前用 `OpenDots.exe --quit` 让托盘自己退出，再按路径前缀结束没退干净的服务进程（不碰终端里的 `opendots-mcp`，第 16 题）。版本有两个选项：7.1.1 是上游现在推荐的，支持扩展长度路径（去掉了 MAX_PATH 限制），但在 wine 下能不能编没验证；6.7.4 和它同一天发布、还在维护，`amake/innosetup` 镜像里有 6.7.1。默认安装位置下最长的路径约 150 个字符加用户名的长度（附带的 npm 里最长的相对路径 86 个字符），一般碰不到 260，用户名很长、或者你选了很深的目录时才会。推荐：F8 两个都试，7.1.1 在 wine 下能编就用 7，不能就用 6.7.4。不选 WiX、MSIX、Squirrel；NSIS 是退路（第 7.1、7.2 节）。
6. **托盘的"暂停"是什么意思**：新加 `platform.pause`，一个决策函数一次提交：每个没暂停的 Dot 以新原因 `platform` 暂停（不逐个发"已自动暂停"），正在跑的 Agent 走平台的打断（不给 Dot 写"你中断了"），正在跑的信息搜集停下，排队的 Agent 和信息搜集不启动，平台不给 Agent 开新的一轮；你的网页操作、正在跑的检查和合并照常；继续时只恢复 `platform` 原因的 Dot；重启后照旧暂停。照实写：Codex、dsh 的打断只结束这一轮，已经在跑的命令会跑完、可能还在改文件（D-122），横幅写明。另外的做法：(a) 对打断停不下命令的 Agent（Codex、dsh）直接结束进程树，真正停下，代价是这一轮丢了、命令停在一半，工作区可能留着半截的改动；(b) 不打断正在跑的 Agent、只是不开始新的活，但那样点了"暂停"以后还在花钱、还在改文件，不像暂停。推荐：如上，打断加照实写，和花费上限的打断一致（D-297）（第 4.7 节）。
7. **托盘要不要顺带做系统通知**：做，用托盘气泡；只在没有网页事件流连着时弹，分类开关和网页共用 `settings.notify`，分类函数搬到 contracts 共用；10 秒最多一条。不做 WinRT toast（要注册 AUMID、快捷方式、COM 激活）。限制照实写：同时只有一条、Win11 上不进通知中心、没有按钮。这修订 D-301 的"只做网页里的"。推荐：做（第 5.8 节）。
8. **自启的默认值**：安装版的勾选框默认勾上（D-84），只在第一次安装时出现，由托盘第一次启动时照 `first-run.json` 写；你没勾、而 Run 里留着一个指向已经不存在的 exe 的值（删掉的压缩包版留下的），就删掉它，不改指向安装版；压缩包版默认关，网页写明删文件夹之前先关自启。被你在任务管理器里关掉的照实显示，程序永远不自己改回去。推荐：如上（第 6.4、6.5 节）。
9. **打开网页和配对**：点"打开"时，服务没有任何有效网页会话就给配对页，有就给普通地址；另有"配对新的浏览器"菜单（按住 Shift 是复制配对页的地址）。配对页怎么和托盘核对见第 17 题。另一个做法是每次"打开"都走配对，省掉判断，但每点一次就多一个 30 天的会话。推荐：如上（第 5.6 节）。
10. **卸载时删不删数据**：不删，也不提供"同时删除数据"的勾选框；最后一页写明数据目录和配置目录在哪、怎么手动删。Ollama 会问、而且默认勾着删除；OpenDots 的数据里有记忆和密钥，数据目录还可能被搬过或由环境变量指定，卸载程序里算错了代价太大。推荐：不删（第 7.4 节）。
11. **代码签名**：第一版不签名，安装说明写清 SmartScreen 怎么过、智能应用控制开着时装不上；同时申请 SignPath Foundation（免费，发布者显示为它，每次发版手动批准，可能被拒，批准要 1 周到 2 个月）；被拒再考虑 Certum（约 49 欧/年，发给个人）。构建脚本只留好签名这一步的位置。推荐：如上（第 8 节）。
12. **GPL 对应源码怎么给**：现在没有公开仓库，所以每个包里带一份 `git archive` 出的源码包（含锁文件和构建脚本），同时和二进制放在一起发布；`licenses/SOURCE.txt` 写明 commit 和构建方法。有了公开仓库再改成"同一个发布页提供"。推荐：随包带（第 9.3 节）。
13. **附带哪个 Node**：26.13.1（26.x 在 2026-10-28 进入 Active LTS，2029-04-30 EOL），只出 x64；版本和哈希钉在构建脚本里，换版本时才用 gpg 验签。不出 arm64：没有机器测。推荐：如上（第 3.2 节）。
14. **Windows 上 npm 装的 codex**：npm 装的 Codex 在 Windows 上是 `codex.cmd`，进程管理器拒绝直接起 .cmd（S/process/resolve.ts:66），没设 `settings.codex.binary` 时就找不到（代码推断，未在 Windows 实测）。这影响"装上就用"，但不是打包本身的事。推荐：这一版只在 Codex 探测失败、PATH 里找到的是 `codex.cmd` 时，在设置页提示"请填 codex.exe 的路径"并给出 npm 包里原生 exe 的常见位置（第 15.2 节 W7 先在你的机器上看清布局）；自动解析 .cmd 以后再说。
15. **SEA**：只在这台 Linux 上做技术验证（`node --build-sea`、`mainFormat:"module"`、`useVfs`），结论写 `docs/spikes/m6-sea.md`，不进产品。已知的结论：SEA 仍是 Stability 1.1；`spawn(process.execPath, [脚本])` 跑的还是内嵌的主脚本，claude-runner 和 opendots-mcp 只能由主脚本按参数分派；注入后官方签名失效。推荐：如上（D-115 不变）。
16. **升级、卸载时你终端里的 `opendots-mcp` 怎么办**（v0.2 新加）：你加进 Claude Code、Codex 的 `opendots-mcp` 就是 `{app}\node\node.exe` 跑 `opendots-mcp.mjs`，终端里的 Claude、Codex 开着它就一直在跑，升级时 `node.exe` 被占着。v0.1 会按路径把它强杀，你那边只看到 MCP 断了。推荐：不杀；`node.exe` 被占着就改名成 `node.exe.old-<时间>` 再装新的（Windows 允许给正在跑的 exe 改名），正在跑的桥继续用旧文件，下次开 Claude、Codex 时用新的，托盘启动时清掉旧文件；改名也不行时，安装界面点名请你关掉，给"重试"，不强杀、不装一半。卸载时也不杀，列出来请你关掉，或者跳过、留下这几个文件并写明位置；最后一页给出去掉 `opendots-mcp` 的两条命令。另外的做法：(a) 一律停下来请你关掉终端里的 Claude、Codex（每次升级都要关）；(b) 照 v0.1 强杀；(c) 给桥单独放一份不带版本号的 `node.exe`（附带的 Node 换版本时照样被占）。改名在 Windows 上能不能做，W9 实测；不行就退到 (a)。推荐：改名让路（第 7.2、7.4 节）。
17. **托盘怎么把配对交给浏览器**（v0.2 新加）：v0.1 让托盘打开带码的配对链接，可链接会出现在浏览器进程的命令行里，同一用户的程序不用特权就读得到。以你身份运行的 Agent（Claude、dsh、完全访问的 Codex）能抢先用掉这个码，拿到一个 30 天的网页会话，而网页会话能做所有审批（D-293），等于 Agent 自己批准自己；按住 Shift 复制时还会进剪贴板历史。v0.1 说"和打印在终端里一样"是错的：终端打印不进命令行。推荐：托盘只打开不带码的 `/pair`，页面显示 6 位数字，托盘弹窗请你核对后点"是我"，配对的结果只经控制通道；只在你点了托盘以后 2 分钟内接受申请，同时来两个就都作废；配对完成后托盘弹一次"刚有一个浏览器完成了配对"，链到网页会话列表（能吊销）。照实写：会模拟点击的程序还是能替你点"是我"，这一条只防偷看。这修订 m1-spec 7.4 第 1 点的"配对链接只显示在终端和托盘里"：托盘模式下不再有链接，终端里照旧打印。另一个做法：照 v0.1 给带码的链接，只加配对完成的提醒，复制时设 `ExcludeClipboardContentFromMonitorProcessing`、`CanIncludeInClipboardHistory=0` 不进剪贴板历史；抢码的空子照样在，不变量 1 要改成"配对链接会出现在浏览器进程的命令行里"。推荐：核对式（第 5.6 节）。
18. **打包后的场景 1 干跑怎么接假 Codex**（v0.4 新加；你已确认按 (a)，2026-11-21，D-333。推荐由 (b) 改成 (a)，因为 G1 的冒烟已经实测，打包后的服务能起 Codex、派出 Agent，剩下的交给 11.5 第 9 步）：第 11.2 节第 7 步原来写"假 Codex 用 testkit 的 fake-codex，`settings.codex.binary` 指过去"，做不到：`fake-codex` 是进程内的 `AgentDriver`，经 `createOpenDots` 的 `createDrivers` 选项注入，不是可执行文件；testkit 里也没有说 app-server 协议的独立假程序。假模型已经接得进去（F7：`openai/gpt-5` 加 `baseUrl` 指 FakeResponses 加 `OPENAI_API_KEY`，不用改服务），0 核对跑到了"派 Agent"。三个做法：(a) 只跑到"派 Agent"：断言任务单、工作区、Agent 记录、假 codex 被以 `app-server` 起过；不用新代码，但"检查点提交 → 交回"在打包后的服务上没人测，要等 Windows 上用真 Codex 的第 11.5 节第 9 步。(b) testkit 新写一个独立的假 `codex app-server`：stdio 上的 JSON-RPC，照 `packages/adapter-codex/test/fixtures/*.ndjson` 的帧回放，收到 `turn/start` 时改文件、调 `submit_report`；`settings.codex.binary` 指过去，走完整个场景 1；新工作，估计半天到一天，归 G 块。(c) 真的 codex 加 FakeResponses，在 `unshare -rn` 的断网命名空间里跑（m5-checks 的做法）：不用新写假程序，但要跑真的 codex，照规矩每次先问你，构建机上也得装着 codex。推荐：(b)；时间不够就退到 (a)（第 11.2 节）。

---

## 15. 待验证的事实

### 15.1 在这台 Linux 机器上，不调模型就能核对的（"0 核对"块）

0 核对已做完（2026-11-21），F1～F13 都已核实，结论和证据见 [docs/spikes/m6-checks.md](./spikes/m6-checks.md)（F9 另见 [m6-sea.md](./spikes/m6-sea.md)），要改 spec 的地方已经落进正文（v0.4）。"结果"一列写结论和没做完的部分。

| 号 | 事实 | 怎么验 | 影响哪节 | 结果 |
| --- | --- | --- | --- | --- |
| F1 | tsdown 0.23.7 能把 `server.mjs` 打成一个文件：动态 import（S/app.ts:1106、S/runtime/models.ts:17）内联、不切块；`node:sqlite` 等原样留作外部 | 试打，看产物是不是一个文件，跑现有的冒烟 | 2.1、3.2、9.1、13 第 3 条 | 已核实，见 docs/spikes/m6-checks.md。每入口一份配置加 `codeSplitting:false`；外部的是 Node 内置模块（有的不带 `node:` 前缀）和四个可选原生模块；`.ts` 的扫描规则要收窄 |
| F2 | 打包后的服务在 Linux 上跑通：迁移、网页、worker、runner、小程序都找得到；可选原生模块缺了不报错 | 第 11.2 节的冒烟先手工跑一遍 | 3.2 第 4、6 步、4.1～4.3 | 已核实，见 docs/spikes/m6-checks.md。坏了 4 处（网页、worker、runner 入口、`import.meta.main`），迁移碰巧对，`.vite/` 会被静态服务给出去；打临时补丁后全部正常。没做完：没在打包的目录里跑 Claude 条目的检测（要装 SDK、配条目），runner 只单独用假 SDK 试过 |
| F3 | rolldown 打包、不压缩时会不会去掉依赖文件头的许可证注释 | 打完 grep 几个已知的版权行 | 9.1 | 已核实，见 docs/spikes/m6-checks.md。会去掉普通注释里的版权头，只留 legal 注释、注解和 JSDoc |
| F4 | vite 8.3.8 的 `build.license` 产物的格式和位置 | 构建一次 | 2.1、3.2、9.1 | 已核实，见 docs/spikes/m6-checks.md。输出目录里的 `.vite/license.md`，可以改成 JSON |
| F5 | Node 26.13.1 的 win-x64.zip 里有 LICENSE（调研时解开看过，159KB）、npm 的布局和 `defaultNpmCommand` 拼的路径一致 | 解开对照 S/effects/runtimes.ts:110 | 2.1、3.2 第 2 步 | 已核实，见 docs/spikes/m6-checks.md。哈希和签名对，布局对得上，`node.json` 已写。没做完：release-keys 有没有只含在任 key 的 keyring（`gpg-only-active-keys/`）没看，用的是全量的 `gpg/pubring.kbx` |
| F6 | mono 的 `mcs` 能编托盘（`-target:winexe`，引用 `System.Windows.Forms`）和 odjob（`-target:exe`），PE 子系统分别是 2 和 3；exe 的引用表里只有 .NET Framework 的程序集，没有带进 mono 自己的东西；`TrayCore` 的测试在 mono 上能跑（装 mono 之前先问你） | 装好后编一次，用 `monodis --assemblyref` 看引用 | 3.2、3.3、5.1、5.3、9.1、11.3 | 已核实，见 docs/spikes/m6-checks.md 第二部分。都成立，但必须带 `-sdk:4.8`；样品 `TrayCore` 测试 16 个用例全过；wine 下实跑过托盘。没做完：改了 `CrashLimit`、`RestartDelayMs` 的两份变异体测试抓不抓得住，没留下结果；在 Windows 的 .NET Framework 4.8 上跑是 W4 |
| F7 | 打包后的服务能不能从外面接假模型（fake-responses 当 OpenAI 兼容的供应商）跑场景 1 的干跑 | 试 | 11.2、第 14 节第 18 题 | 已核实，见 docs/spikes/m6-checks.md。假模型能接（`openai/gpt-5` 加 `baseUrl` 加 `OPENAI_API_KEY`），断网也一样。没做完：只跑到"派 Agent"，"检查点提交 → 交回"没跑，缺独立的假 app-server（第 18 题） |
| F8 | wine 加 Inno 能编出安装程序，6.7.4 和 7.1.1 都试（装之前先问你） | 编一个最小的 .iss | 3.3、7.1、第 14 节第 5 题 | 已核实，见 docs/spikes/m6-checks.md 第二部分。7.1.1 在只有 64 位的 wine 9.0 上能编，用它；6.7.4 要 32 位 wine，只在 docker 里编成过。没做完：编出来的安装程序装上以后注册表写到哪里没留下结果，留到 W 系列（W9）；7.1.1 的 `.issig` 没验签 |
| F9 | SEA 的几条（第 14 节第 15 题） | `node --build-sea` | 1.1 | 已核实，见 docs/spikes/m6-checks.md 和 m6-sea.md。D-115 不变，不用 SEA。没做完：交叉生成的 Windows SEA 没在 Windows 上跑；`useVfs` 下的网页静态服务、`useSnapshot`、`useCodeCache` 没试；签名失效只按文档写（这台机器没有 `osslsigncode`） |
| F10 | 服务起的子进程（Codex 的假程序、runner）拿不到控制通道的管道 | `/proc/<pid>/fd` | 4.4、5.2、5.3、13 第 2 条 | 已核实，见 docs/spikes/m6-checks.md。Linux 上实测成立，Windows 上按源码对三路标准句柄成立，所以控制通道只用三路标准句柄。没做完：Windows 部分只读了源码，W3 的实机核对照旧 |
| F11 | 每个直接调 `child_process` 的地方都带 `windowsHide`、不 `inherit`、Windows 上不 `detached`（adapter-claude/src/probe.ts:41 和 adapter-acp/src/probe.ts:45 的 `detached: group` 在 win32 上是 false；生产里探测走 `managedProbeSpawn`，S/app.ts:598、:606） | 读代码，加单测 | 4.4、5.2 | 已核实，见 docs/spikes/m6-checks.md。成立，但 Codex 的检测不经进程管理器（5.2，B 块接上）；`S/git/test-helpers.ts` 在 `src/` 里、没带 `windowsHide`，只有测试用（4.4 的放行规则） |
| F12 | Claude Agent SDK 的 `sdk.mjs` 里挑一个它独有、我们的代码里不会出现的特征串 | 在临时目录装一份钉住的版本，挑完写进构建脚本 | 9.2 | 已核实，见 docs/spikes/m6-checks.md。`Query closed before response received`、`CLAUDE_AGENT_SDK_VERSION`。没做完：只看了 `sdk.mjs`、`core.mjs`，SDK 的平台包（`claude-agent-sdk-<平台>-<架构>`）没取、没挑它的特征（按模块清单那条已经能挡住）；还没写进构建脚本，归 A 块 |
| F13 | 打包后的 `opendots-mcp.mjs` 经符号链接跑也能用；改动前的写法经符号链接跑会什么都不做、以 0 退出（证明这条改动有必要） | 两种都跑一次 | 3.2、4.1、11.2 | 已核实，见 docs/spikes/m6-checks.md。两条都成立；另外发现照现在的源码打包、直接跑时同一件事做两遍，`mcp-shim.ts` 末尾的判断要删（3.2 第 3 步） |

### 15.2 要你的 Windows 机器、要你同意的

| 号 | 事实 | 怎么验 | 影响哪节 |
| --- | --- | --- | --- |
| W1 | 托盘用 `CreateNoWindow` 起 node 后，派 Agent、跑检查、git、odjob 现编都不闪窗 | 第 11.5 节第 2 步 | 4.4 |
| W2 | 注销、关机时的实际顺序：预期 node 收不到任何通知、被直接结束（第 4.5 节）；托盘收到 `WM_ENDSESSION`（wParam 为 TRUE）时 node 还在不在，4 秒内能关多少；被强杀后下次启动对账正常；注销被取消时什么都没停（v1.0 补，第 11.5 节第 12 步） | 注销一次，看服务和托盘的日志 | 4.5、5.2 |
| W3 | Node 启动时把继承来的 stdio 句柄设成不可继承（`uv_disable_stdio_inheritance`），Agent 进程里没有托盘管道的句柄（Linux 上实测、Windows 上按源码已核实，F10；这里是实机核对） | Process Explorer 看 Agent 进程的句柄；或在 Agent 里试写那个句柄值 | 5.3、13 第 2 条 |
| W4 | mono 编的 `OpenDots.exe`、`odjob.exe`（带 `-sdk:4.8`，F6）在 .NET Framework 4.8 上正常（WinForms、Job 对象），托盘不弹控制台、odjob 的握手照旧 | 装一遍 | 3.3 |
| W5 | .NET Framework 4.8 上 `NotifyIcon.Text` 的长度上限（63 还是 127）、气泡在 Win10、Win11 上的样子、点击事件 | 看 | 5.5、5.8 |
| W6 | Run 键加 `StartupApproved` 和任务管理器"启动应用"的联动：显示的名字和发布者、关掉后的字节、`reenable` 以后任务管理器显示启用 | 手动开关几次 | 6.1、6.2 |
| W7 | npm 装的 Codex 在 Windows 上的布局（`codex.cmd`、原生 `codex.exe` 在哪） | 看你机器上的 | 第 14 节第 14 题 |
| W8 | 智能应用控制开着时，没签名的 `OpenDots.exe`、`odjob.exe` 会不会被拦（由 node 用 `CreateProcess` 起的那个也算） | 你的机器开着才验得了；关着就照文档写 | 8 |
| W9 | Inno 的 `PrepareToInstall` 按路径前缀找进程（目录名带 `[`、`'` 也对）、分出 MCP 桥不杀、正在跑的 `node.exe` 能改名、`--quit` 的等待、升级后 `postinstall nowait` 拉起托盘、托盘清掉 `node.exe.old-*`、卸载删掉两个注册表值；装上以后卸载项写在 HKCU（`<AppId>_is1`），HKLM 下没有（F8 在 wine 里没留下结果，留到这里） | 第 11.5 节第 7、8 步；以管理员身份运行被拦下、写不进去的目录在目录页拦下（v1.0 补）是第 12 步 | 7.1、7.2、7.4、第 14 节第 16 题 |
| W10 | 中文、带空格的用户名下：安装、npm 装 Claude SDK（`--ignore-scripts`）、Run 值、`opendots-mcp` 命令都能用；协议上的中文（`hello` 的 `exePath`、`fatal.message`、`notify`）不乱码；用小写盘符的路径手打一次 `opendots-mcp pair` 也能用 | 临时账户（先问你） | 3.2、5.3、6.1、7.1 |
| W11 | Win11 上新图标收在"^"里，第一次启动的气泡能看到 | 看 | 5.5 |
| W12 | 场景 1 用真 Codex 和最便宜的模型跑通（**调模型，先问你**） | 第 11.5 节第 9 步 | handoff 3.10 验收 |
| W13 | 托盘的退出确认框开着 1 分钟，期间派 Agent、刷新网页，服务不卡；任务管理器结束托盘后没有残留的 codex、git、claude、odjob | 第 11.5 节第 4 步 | 5.2、5.3 |
| W14 | 核对式配对：浏览器进程的命令行里没有配对码；核对窗口置顶、数字和页面一样；两个申请都作废 | 第 11.5 节第 3 步，Process Explorer 看命令行 | 5.6、第 14 节第 17 题 |
