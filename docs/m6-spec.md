# OpenDots 里程碑 6 细化设计

v0.3，2026-11-20。v0.2 你已确认（第 14 节全部按推荐，记为 D-316～D-332）。在 [m1-spec.md](./m1-spec.md) 到 [m5-spec.md](./m5-spec.md) 和已经写完的里程碑 5 代码（main `d919dfb`）之上，只写增量。第 14 节列了要你拍板的问题，每题附推荐；你确认之前，正文按推荐写，改动已有决定的地方标"（已确认，见第 14 节第 k 题）"。

修订记录：

- v0.1（2026-11-20）：初稿。事实来源是六路调研（两路读代码，四路查资料）；写进正文的代码位置都在 main `d919dfb` 上重新核对过。
- v0.2（2026-11-20）：按一轮对抗审查（16 条）修订，每条都对着代码和外部资料核过，接受 15 条（其中 2 条只接受一部分），拒绝 1 条。改了：升级、卸载时不杀你终端里的 `opendots-mcp`，`node.exe` 被占着就改名让路（7.2、7.4，第 14 节第 16 题）；托盘不再把带码的配对链接交给浏览器，改成在托盘里核对数字（5.6，第 17 题）；全局暂停改成一个决策函数一次提交，照实写 Codex、dsh 的打断停不下命令，信息搜集也停（4.7，第 6 题）；注销、关机按被强杀写，不再说会收到 SIGHUP（4.5、5.2）；托盘必须在后台线程不停读两路输出，协议两边都用不带 BOM 的 UTF-8（5.3）；`state.phase` 不再直接用关口，免得开机、关闭时显示"正在搬数据目录"（4.8）；控制通道在定数据目录之前就建好，补全 `fatal` 的种类（4.5）；托盘和 odjob 分开编（GUI 和控制台子系统），补全 libuv 不弹窗的条件（3.3、4.4）；Inno 6 和 7 交给你选（第 5 题）；许可证清单加上 Inno；SDK 不进包的扫描改按模块清单；`opendots-mcp.mjs` 的入口改成无条件运行；删掉压缩包版留下的坏自启项（6.4、6.5）；B 块改成高风险，预计时间相应加长（第 12 节）。没改：强杀 node 后"整棵树结束"的说法，生产里的子进程都经进程管理器起，审查举的直接 spawn 是测试用的默认实现（5.2 只把范围写准）。
- v0.3（2026-11-20）：你确认了第 14 节全部 17 题（按推荐），记为 D-316～D-332（第 k 题对应 D-(315+k)）。正文里的"待你确认"改成"已确认"，内容没改。

[design.md](./design.md) 讲"做什么、为什么"，前五份 spec 讲前五个里程碑怎么做，本文讲第 6 步（D-315）在它们上面加什么。冲突时以 design.md 为准。代码位置的约定：S = `packages/server/src`，W = `packages/web/src`，C = `packages/contracts/src`。外部事实的核对日期都是 2026-11-20，带"未核实"的列进第 15 节。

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
8. **SEA 技术验证**：只在本机 Linux 上验证，结论写进 `docs/spikes/m6-sea.md`，不进产品（D-115，第 14 节第 15 题）。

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
- **体积（估计）：** Node 解压后 112.9MB（2398 个文件），服务不压缩约 10～15MB（压缩后试打是 4.23MB），网页 856KB。安装包用 LZMA 压，预计 45～55MB。

### 2.2 压缩包版

- `OpenDots-<版本>-win-x64.zip`，顶层目录 `OpenDots-<版本>-win-x64\`，里面和 2.1 一样，没有 `unins000.*`。
- 不写注册表，不建快捷方式。双击 `OpenDots.exe` 启动。自启默认关，在托盘菜单或网页上开（第 6.4 节）。
- 数据目录和安装版共用：同一时刻只能跑一份（实例锁，S/runtime/instance-lock.ts），第二份的托盘会说明（第 5.4 节）。

### 2.3 Linux 压缩包（已确认，见第 14 节第 1 题）

- `opendots-<版本>-linux-x64.tar.gz`：`node/`（官方 linux-x64 的 tar.xz 解开）、`app/`（同上）、`licenses/`、`source/`，加一个启动脚本 `opendots`（`exec "$(dirname "$0")/node/bin/node" "$(dirname "$0")/app/server.mjs" "$@"`）。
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
2. **下载 Node 并校验：** 版本和每个文件的 SHA-256 钉在 `scripts/package/node.json`（`{version: "26.13.1", files: {"win-x64.zip": "<sha256>", "linux-x64.tar.xz": "<sha256>"}}`）。下载到 `release/.cache/`，哈希不对就停。钉的时候（换 Node 版本时）由 `scripts/package/pin-node.ts` 用 [release-keys](https://github.com/nodejs/release-keys) 的 keyring 跑 `gpgv` 验 `SHASUMS256.txt.asc`，再把哈希写进 `node.json`（[做法](https://github.com/nodejs/node#verifying-binaries)）。v26.13.1 的签名调研时验过，签名人 Antoine du Hamel（5BE8A3F6C8A5C01D106C0AD820B1A390B168D356）。平时构建不联网验签，只比哈希。
3. **打服务：** tsdown，四个入口各自单独构建（配置写成数组）：rolldown 多入口时会切出共享块，设 `codeSplitting:false` 实测直接报错"multiple inputs are not supported"。
   - `server.mjs` ← S/main.ts；`info-worker.mjs` ← S/info/worker.ts；`claude-runner.mjs` ← `packages/claude-runner/src/main.ts`；`opendots-mcp.mjs` ← `S/cli/mcp-shim-main.ts`（新，只有一行：无条件调 `runShim(processIo())`）。
   - **为什么 `opendots-mcp` 要单独一个入口：** S/cli/mcp-shim.ts:462 用 `fileURLToPath(import.meta.url) === process.argv[1]` 判断自己是不是主模块。`import.meta.url` 是解析过链接的真实路径，`argv[1]` 只是 `path.resolve` 过。你手打的命令经过 subst 盘符、目录联接时两边对不上，小程序就什么也不做、以退出码 0 退出，你终端里的 Claude 只看到 MCP 起不来。打包的入口不做这个判断；`mcp-shim.ts` 照旧导出 `runShim` 给测试用，开发时照旧 `node mcp-shim.ts`。
   - 依赖全部打进去：tsdown 默认不打 dependencies（[文档](https://tsdown.dev/options/dependencies)），用 `deps.alwaysBundle`。留作外部的只有 `node:*` 和三个可选原生模块（ws 的 `bufferutil`、`utf-8-validate`，linkedom 的 `canvas`，proxy-agent-negotiate 的 `kerberos`，都在 try 里）。
   - 不压缩：Oxc 的压缩器文档自称 alpha（[文档](https://tsdown.dev/options/minification)），出了问题看调用栈也方便。带 `.map`。
   - 动态 import（S/app.ts:1106 的 `pi-ai/compat`、S/runtime/models.ts:17）要内联进同一个文件，不切块。怎么配未核实，第 15.1 节 F1。
   - 打完扫一遍产物：出现 `import.meta.main`、`new URL("./`（白名单以外的）、`.ts"` 结尾的模块路径，四个入口文件里出现 `=== process.argv[1]` 这类"是不是主模块"的判断，构建失败（第 13 节第 3 条）。
4. **构建网页：** `pnpm build:web`，开 vite 的 `build.license` 收集网页依赖的许可证（默认关，vite index.d.ts:2862）。拷到 `app/web/`。
5. **编译小程序：** `OpenDots.exe` 和 `odjob.exe`，目标 .NET Framework 4.x（Windows 10/11 自带 4.8），系统自带的 csc 只支持 C# 5，源码按 C# 5 写。两个的子系统不一样：`OpenDots.exe` 是 GUI（不然一启动就弹控制台），`odjob.exe` 是控制台程序，和现编的一致（S/process/windows.ts:80 是 `-OutputType ConsoleApplication`；它继承 node 的隐藏控制台、用 stderr 握手，都靠这个）。编完读 PE 头的 Subsystem 字段断言：`OpenDots.exe` 是 2（GUI），`odjob.exe` 是 3（控制台），不对就失败。在哪编见第 3.3 节。
6. **组装：** 按 2.1 拷文件，写 `build.json`，拷 `migrations/*.sql`（S/db/migrate.ts:9 按目录读）。生成许可证文件和对应源码包（第 9 节）。
7. **自检：** 组装好的目录里每个 `layout` 路径都存在（第 4.1 节），`node app/server.mjs --version` 能跑（只在构建机的平台上跑得了，Windows 包在 Linux 上只做静态检查）。
8. **出包：** zip（Windows）、tar.gz（Linux），用 Node 自己写或调系统的 `zip`、`tar`，文件时间统一成 commit 时间，便于比对。Windows 再跑 Inno 出 `OpenDots-<版本>-setup-win-x64.exe`。最后写 `SHA256SUMS.txt`。

### 3.3 在 Linux 开发机上能不能全做

| 步骤 | 在这台 Linux 上 | 备注 |
| --- | --- | --- |
| 下载校验 Node、tsdown、网页、组装、zip、tar.gz | 能 | 不用装新东西（tsdown 进 devDependencies） |
| 编译 `OpenDots.exe`、`odjob.exe` | 要装 mono 的 `mcs`：`OpenDots.exe` 用 `-target:winexe -r:System.Windows.Forms.dll`，`odjob.exe` 用 `-target:exe` | 本机没装 mono，也没装 dotnet。mono 编出来的 exe 在 Windows 的 .NET Framework 4.8 上跑不跑得通、WinForms 引用对不对得上、exe 里有没有带进 mono 自己的东西，未核实（第 15.1 节 F6） |
| 跑 Inno Setup 出安装程序 | 要装 wine 加 Inno（或用 amake/innosetup 的 docker 镜像，里面是 6.7.1） | 用 6.7.4 还是 7.1.1 见第 14 节第 5 题；7 在 wine 下能不能编未核实，F8 两个都试 |
| 在 Windows 上编 | 能：`scripts/package/build-windows.ps1` 用系统 PowerShell 的 `Add-Type`（和现编 odjob 同一条路，S/process/windows.ts:80）编两个 exe：`OpenDots.exe` 用 `-OutputType WindowsApplication`，`odjob.exe` 用 `-OutputType ConsoleApplication`；再跑本机装的 Inno | 退路。也是以后上 GitHub Actions（windows-latest）的做法 |

推荐：在这台机器上装 mono 和 wine 加 Inno，全流程在 Linux 上出包，再拿到你的 Windows 上验收；装之前先问你（已确认，见第 14 节第 4 题）。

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
| `webDir` | `app/web` | `packages/web/dist` | S/main.ts:108，写死 `../../web/dist` |
| `migrationsDir` | `app/migrations` | `S/db/migrations` | S/db/migrate.ts:9 |
| `infoWorker` | `app/info-worker.mjs` | `S/info/worker.ts` | S/info/runner.ts:42 |
| `claudeRunnerEntry` | `app/claude-runner.mjs` | `packages/claude-runner/src/main.ts` | `packages/claude-runner/src/index.ts:17`，经 S/app.ts:592、S/runtimes/claude-dot.ts:201 传给子进程 |
| `mcpShim` | `app/opendots-mcp.mjs` | `S/cli/mcp-shim.ts` | S/cli/shim-location.ts 已经这样找，改成用 layout 的结果，不再自己猜 |
| `odjobExe` | `<安装目录>/odjob.exe`（存在时） | `null`（照旧在数据目录里现编） | S/process/windows.ts:22 的 `odjobPath` 已经有，但 S/app.ts:474 建进程管理器时没传 `windows` 选项（S/process/manager.ts:73），要接上 |
| `nodeExe` | `process.execPath`（`node/node.exe`） | 同左 | 不变 |
| `installDir`、`channel`、`build` | 从 `build.json` 读 | `null`、`dev` | 新的 |

- `createOpenDots` 的选项里本来就有 `staticDir`，main.ts 改成传 `layout.webDir`。迁移、worker、runner 的路径都做成可注入的参数，默认取 layout，测试照旧能换。
- **打包版缺了任何一项就拒绝启动**（退出码 1，原因写明"安装不完整：缺 <文件>，请重新安装"）。开发版照旧：没构建网页时打印提示（S/main.ts:161）。

### 4.2 claude-runner 的入口（高危，必须改）

- `packages/claude-runner/src/index.ts:20` 有 `if (import.meta.main) await import("./main.ts")`。试打出来是 `if (import.meta.main) await …init_main()`：打进服务以后，服务一启动 runner 也跑起来，接管 console（`packages/claude-runner/src/main.ts:11-14`）和 stdin。
- 改法：删掉这一行。runner 的入口一直是 `main.ts`（index.ts:17 的 `CLAUDE_RUNNER_ENTRY` 指的就是它），没有人用 `node index.ts` 跑。服务只引用 runner 的 `protocol.ts` 和入口常量，入口常量改由 layout 给。
- runner 单独打成 `claude-runner.mjs`，只含 runner 自己的 MIT 代码（它只引用 `node:` 和相对路径），旁边放它的 LICENSE。加载 SDK 的 `import(pathToFileURL(...))` 是按变量的（runner.ts:63），打包器不碰它，SDK 照旧在 `<数据目录>/claude-sdk/` 里，由附带的 npm 装（D-39、D-83、D-115）。

### 4.3 info worker、迁移、Bedrock

- **info worker：** `new Worker(layout.infoWorker, { execArgv: [] })`。linkedom、readability、turndown 只有 worker 用，打进 `info-worker.mjs`，主包里没有它们。tsdown 和 rolldown 不会自动打 worker（[tsdown#491](https://github.com/rolldown/tsdown/issues/491)），所以单独作为入口。S/info/local/regex.ts:81 的 eval worker 用的是内联代码，不受影响。
- **迁移：** 照旧按文件名顺序读目录，目录由 layout 给。构建脚本核对拷过去的文件和源码目录一字不差。
- **pi-ai 按变量加载的两处**（`dist/auth/oauth/load.js:20`、`dist/api/bedrock-converse-stream.lazy.js:20`）：OpenDots 没有用 OAuth，供应商里也没有 Bedrock（contracts、server、web 里搜不到 bedrock），打包后走不到。冒烟测试断言它们不会被加载；以后加 Bedrock 要先调 `registerLazyBedrockProvider()`。

### 4.4 不弹控制台窗口

- 托盘用 `CreateProcess` 加 `CREATE_NO_WINDOW` 启动 node（.NET 里是 `UseShellExecute=false`、`CreateNoWindow=true`）。node 拿到一个看不见的控制台，它再起的 git、codex、odjob 都继承这个控制台，不会闪窗。
- 服务起子进程现在的写法保持不变：都是管道，不用 `inherit`，Windows 上不用 `detached`，直接调 `child_process` 的地方都带 `windowsHide: true`（现在都带了：S/process/windows.ts:89、:162，S/git/exec.ts:36，三个适配器的 probe）。`detached` 对应 `DETACHED_PROCESS`，子进程会有自己的控制台窗口（Node 文档 child_process.md:928-931）；libuv 只在设了 `windowsHide`、而且三路 stdio 都不是 `inherit` 时才加 `CREATE_NO_WINDOW`（[process.c:1099-1115](https://github.com/libuv/libuv/blob/v1.x/src/win/process.c)）。没设 `windowsHide` 时子进程继承 node 的隐藏控制台，也不闪窗，但不再靠这个。加一个单测扫 S、各适配器和 claude-runner 的源码（不含测试文件）：出现 `stdio: "inherit"`、win32 上的 `detached: true`、直接调 `node:child_process` 的 `spawn`、`execFile` 却没带 `windowsHide: true` 的，就失败；只在 POSIX 上走的（S/process/linux.ts、proctable.ts）列白名单，注入进来的 `spawn` 变量（比如 adapter-acp/src/probe.ts:293）不算（第 13 节第 4 条）。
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

**信号、注销和关机：**

- Windows 上 SIGTERM 收不到，`process.kill()` 一律强杀（[Node 文档](https://nodejs.org/api/process.html)）。
- 关控制台窗口时 Node 收到 SIGHUP，约 10 秒后被强杀。托盘起的 node 没有控制台窗口（`CREATE_NO_WINDOW`），碰不到这种情况；只有你在终端里跑、关掉终端窗口时才有用。
- **注销、关机时 node 什么通知也收不到：** libuv 只把 `CTRL_CLOSE_EVENT` 转成 SIGHUP，`CTRL_LOGOFF_EVENT`、`CTRL_SHUTDOWN_EVENT` 直接交回系统默认处理，也就是马上退出（[signal.c:116-139](https://github.com/libuv/libuv/blob/v1.x/src/win/signal.c)，注释说这两个只发给系统服务）。所以注销、关机等同于被强杀：事件库是 `synchronous=FULL`（D-169），已提交的事件不丢，下次启动按崩溃恢复对账。托盘在注销时尽力发关闭请求，不保证那时 node 还在（第 5.2 节）。要让服务自己收到注销通知，得有一个隐藏窗口收 `WM_QUERYENDSESSION`，或者调 `SetConsoleCtrlHandler`，都要原生插件，这一版不做。

所以：

- 在 S/main.ts:103-104 的 SIGINT、SIGTERM 之外加 `SIGHUP` → 正常关闭（只关一次，第二次不强退）。它只管关终端窗口，不是注销的路径。
- 托盘只经控制通道要求关闭，从不发信号。

### 4.6 日志

- 启动时多记一行：`layout`（安装目录、channel、Node 版本、架构、commit）。
- 用附带的 npm 装包（dsh、Claude SDK）时，先跑一次 `npm config get registry`（带同样的环境），把结果和是否设了代理记进日志和安装进度里，方便查镜像、代理不生效的问题。npm 缓存改到 `<数据目录>/npm-cache`（`--cache`），不再用 `%LocalAppData%\npm-cache`。
- 托盘自己的日志不放数据目录：数据目录由服务解析（指针文件、环境变量），托盘不知道。写 `%LOCALAPPDATA%\OpenDots\tray.log`，只记进程起停、退出码、重启次数，最多 1 MB，滚动一份。

### 4.7 全局暂停（已确认，见第 14 节第 6 题）

现在没有全局暂停：只有一次一个 Dot 的 `dot.pause`、`dot.resume`（C/commands.ts:199-219），定时任务的 `schedule.pause`（C/commands.ts:689），Agent 只能 `agent.interrupt` 或 `agent.stop`（C/commands.ts:450-451）；并发上限必须大于 0（C/settings.ts:61），不能设成 0 来暂停；`quiesce()` 之后回不到 open（S/runtime/gate.ts:55-59）。托盘的"暂停"新加两个命令。

- **`platform.pause {}`：** 一个决策函数（core 的 `handlers/platform.ts`），一次提交产生全部事件。不拆成一串 `dot.pause`、`agent.interrupt`：那样中途崩溃会留下一半 Dot 暂停了、标记却没设上；而且你的 `agent.interrupt` 会给 Dot 写一条"你中断了 Agent…"（core/handlers/agent.ts:514-520 的 `userActedOnAgent`），`dot.pause` 遇到不是 `user` 的原因会给每个 Dot 发一条"已自动暂停"（core/handlers/dot.ts 的 `AUTO_PAUSE_TEXT`）。
  1. 每个没暂停的 Dot 设成暂停、原因 `platform`（`DotPauseReason` 加 `platform`，C/enums.ts:10-19），不发逐个 Dot 的通知。已经因别的原因暂停的不动。
  2. 每个正在跑一轮的 Agent 走平台的打断：照花费上限的写法（core/handlers/budget.ts:173 的 `interruptMeteredAgent`：记 `interruptRequested`、产生 `agent.interrupt` 效果），但不看计量和 `budget.interruptMetered`，所有 Agent 都打断；不写"你中断了"。这一轮停下，会话留着；汇报照常投给 Dot，Dot 暂停着，等继续以后再处理。
  3. 正在跑的信息搜集任务停下：和你点停止同一条路（core/handlers/info.ts 的 `stopTask`），停下的原因加一种 `platform`（"平台暂停了所有工作"），Dot 继续以后收到"被停下"和已有的部分结果。排队的本来就不启动：core/schedule.ts 的 `startInfoTasks` 跳过暂停着的 Dot。
  4. 读模型记 `platform.paused = {since, by}`，事件 `platform.paused`。放进 `platform_state` 表的新一行 `paused`（迁移 012 已经有这张表，存键值），不用新迁移。
  5. 暂停期间：排队的 Agent 不启动；平台不给 Agent 发待发列表里的消息、不开新的一轮（你在网页上直接对 Agent 的操作照常）；定时任务到点照常投递，Dot 暂停着，消息排队。挡点放在 core/schedule.ts 里（和花费上限的 `costBlocker` 同一处，排队原因加 `platform_paused`），不放在效果执行器：在决策函数里挡，重放结果一样。
  6. 不挡的：你在网页上的操作（发消息、批准、新建）、正在跑的项目检查和合并（跑完为止）、看门狗的提问过期和审批提醒。停滞检测对暂停的 Dot 本来就不报。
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

- odjob 优先用安装目录里预编译的（4.1），不再在第一次启动时用 PowerShell 现编；现编只留给开发版。正式包只用预编译的，理由见第 8 节（智能应用控制会拦现编出来的没签名的 exe）。
- **`opendots-mcp` 的位置变了：** 服务在 `<配置目录>/install.json` 记上次的 `nodeExe` 和 `mcpShim`。这次不一样、而且有生效的外部程序令牌时，收件箱发一条通知"OpenDots 的安装位置变了，加进 Claude、Codex 的 opendots-mcp 命令要重新复制"，链到令牌页。从开发版换到安装版、从压缩包换到安装版都会碰到。

---

## 5. 启动器和托盘（已确认，见第 14 节第 2、3 题）

### 5.1 用什么做

一个 C# WinForms 程序 `OpenDots.exe`，目标 .NET Framework 4.8（Windows 10/11 自带），零依赖，预计几十 KB（未实测）。理由：

- 和 odjob 同一套编译方式（`Add-Type`，S/process/windows.ts:80）。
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
| 退出码 1、2（启动失败，第 4.5 节 `fatal` 的那几种），或收到了 `fatal` | 不重启。图标变红，弹窗写原因（`fatal.message`，没有时用 stderr 的最后几行），按钮"查看日志""重试""退出" |
| 退出码 70（崩溃，S/runtime/crash-log.ts）或别的 | 2 秒后重启；10 分钟内第 4 次崩溃就不再重启，图标变红，提示"OpenDots 反复崩溃，已停下"，可以手动"重新启动"。和 SyncTrayzor 的"1 分钟内满 4 次就停"一个思路，窗口放宽到 10 分钟：一次启动要开库、对账，可能超过 15 秒 |
| 托盘崩了、被任务管理器结束 | 服务的 stdin 读到 EOF，正常关闭（4.5）。不自动拉起托盘：下次登录或你双击时再起 |
| 服务卡住，关闭请求 30 秒内没退出 | 托盘结束 node 进程（`TerminateProcess`）。node 的子进程在 libuv 建的 Job 里（KILL_ON_JOB_CLOSE），odjob 跟着结束，它持有的 Job 关掉，它管的整棵树结束（S/process/windows.ts:4-5）。这只对经进程管理器起的进程成立：libuv 的 Job 设了 `SILENT_BREAKAWAY_OK`，node 直接起的进程的后代不在里面（[process.c:77-96](https://github.com/libuv/libuv/blob/v1.x/src/win/process.c)）。生产里 Codex、Claude runner、检测、平台 git、npm 都经进程管理器（S/app.ts:478、:598、:606、:901）；直接起的只剩 `odjob kill` 这类短命的，和开发版现编 odjob 时的 PowerShell。下次启动按崩溃恢复对账 |
| 注销、关机 | 等同于被强杀（第 4.5 节）：node 收不到任何通知。托盘收到 `SessionEnding`（`WM_QUERYENDSESSION`）时尽力发 `shutdown {reason: "session_end"}`，最多等 4 秒就放手，不保证那时 node 还在。事件库是 `synchronous=FULL`（D-169），被强杀也不丢已提交的事件，下次启动对账。W2 实测时按"被强杀"去核对 |

### 5.3 托盘和服务之间的协议

匿名管道上的 JSON 行，不带 BOM 的 UTF-8，每行不超过 64 KB，每条带 `t`（类型）。第一条是双方的 `hello`，带协议版本 `v: 1`；版本不一致时托盘提示"托盘和服务的版本不一致，请重新安装"，不继续。不认识的类型忽略。

| 方向 | 类型 | 内容 |
| --- | --- | --- |
| 托盘 → 服务 | `hello` | `{v, trayVersion, exePath, launchedBy: "autostart" \| "user" \| "install"}` |
| | `open` | 你点了"打开 OpenDots"；服务回 `open.url` |
| | `pairing` | 你点了"配对新的浏览器"；服务回 `pairing` |
| | `pair.answer` | `{requestId, ok}`：你在核对窗口里点了"是我"或"不是"（第 5.6 节） |
| | `pause`、`resume` | 第 4.7 节；服务回 `ack {of, ok, message}` |
| | `shutdown` | `{reason: "user" \| "upgrade" \| "session_end"}` |
| | `autostart.facts` | 回 `autostart.query`，原样报注册表里的东西（第 6.2 节） |
| | `autostart.done` | `{ok, error}` |
| 服务 → 托盘 | `hello` | `{v, version, pid, node}` |
| | `state` | 第 4.8 节 |
| | `open.url`、`pairing` | `{url}`，见第 5.6 节。控制模式下 `url` 里不带配对码 |
| | `pair.confirm` | `{requestId, code}`：请你核对浏览器上显示的数字（第 5.6 节） |
| | `notify` | `{id, title, body}`，见第 5.8 节 |
| | `autostart.query`、`autostart.apply` | 第 6.2 节 |
| | `fatal`、`bye` | 第 4.5 节 |

**托盘这边的实现约束：**

- **两路输出不停地读：** Windows 上 Node 写管道是同步的（POSIX 上是异步的），收的一方不读，管道写满后 node 整个事件循环就卡住（Node 文档 process.md 的"A note on process I/O"）。服务看起来卡死，然后被 5.2 的 30 秒超时强杀。所以托盘用两个后台线程不停读 stdout、stderr（stderr 只留最后 200 行的环形缓冲），任何对话框、菜单都不挡读。读线程把协议消息投给 UI 线程用 `BeginInvoke`，不用 `Invoke`：UI 线程开着模态框（比如退出前的确认）时，`Invoke` 会让读线程跟着停下。写 stdin 也放一个后台线程和队列，UI 线程不直接写。Linux 上的假托盘测不出这一条，靠 D 块的对抗审查和 Windows 验收（第 11.5 节第 4 步）。
- **编码：** .NET Framework 4.8 的 `ProcessStartInfo` 没有 `StandardInputEncoding`（.NET Core 2.1 起才有），`StandardInput` 默认用 `Console.InputEncoding`，中文 Windows 上是 GBK 一类的代码页；`StandardOutputEncoding`、`StandardErrorEncoding` 不设时也一样（[dotnet/runtime#22051](https://github.com/dotnet/runtime/issues/22051)）。`exePath` 里的中文用户名、`fatal.message`、`notify` 的中文都会乱码。所以：`StandardOutputEncoding`、`StandardErrorEncoding` 设成 `new UTF8Encoding(false)`；stdin 用 `new StreamWriter(StandardInput.BaseStream, new UTF8Encoding(false)) { NewLine = "\n", AutoFlush = true }`。用带 BOM 的编码对象（`Encoding.UTF8`，或者控制台代码页是 65001 时的 `Console.InputEncoding`）往管道写，第一行前面会多出 3 个字节，JSON 就解析失败；服务读协议时也容忍并去掉行首的 U+FEFF。mono 默认就是 UTF-8，Linux 上的 `TrayCore` 测试测不出来，靠第 11.1 节的单测（服务这边）和 W10（托盘这边）。

**安全：本机别的程序能不能冒充。**

- 管道是匿名的，只有托盘和它起的 node 有句柄，没有名字可连、不开端口，本机别的程序找不到它。
- **Agent 拿不到管道：** node 起子进程时如果把自己继承来的 stdin、stdout 句柄也传下去，Agent 就能读到协议、替你回配对核对的"是我"、发"暂停""退出"。Node 启动时调 `uv_disable_stdio_inheritance()` 把继承来的 stdio 设成不可继承（未核实，第 15.2 节 W3）；服务自己起子进程都用新建的管道（4.4）。这一条是 m1-spec 7.4 第 4 点"Agent 拿不到会话"的前提（Agent 能替你核对配对，就能拿到会话），在 Linux 上用 `/proc/<pid>/fd` 自动测，在 Windows 上实测（第 13 节第 2 条）。
- 单实例用的命名对象（5.4）同一用户的程序都能碰到，最多能让 OpenDots 打开一次网页或退出。以你的身份运行的恶意程序本来就防不住（design 10.2 局限），这里不多加防护。

### 5.4 单实例

- 托盘启动时建 `Local\OpenDots.Tray` 的 Mutex（每个登录会话一个，不分安装位置）。已经有了：给命名事件 `Local\OpenDots.Tray.Open` 发信号，第一个托盘收到后照"打开 OpenDots"处理，第二个直接退出。双击开始菜单的图标、压缩包版和安装版同时点，都是这条路（Jellyfin 用 Mutex，[Program.cs:33-38](https://github.com/jellyfin/jellyfin-server-windows)）。
- `--quit`：给 `Local\OpenDots.Tray.Quit` 发信号，等托盘进程退出（`--wait <秒>`，默认 60），退出码 0 表示已经退了。安装程序升级、卸载时用（第 7.2 节）。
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
  - **照实写：** 6 位数字本身不是秘密，它显示在页面上，用来让你分清"是不是我这个浏览器发的申请"。以你身份运行、会模拟点击的程序还是能替你点"是我"（同一个桌面、同一个完整性级别），这一条只防读命令行、读剪贴板这种偷看，防不住这种程序（design 10.2 的局限）。
  - 终端里跑（不带 `--control-stdio`）照旧打印带码的链接（S/http/auth.ts:37-58 的 PairingManager，5 分钟有效，只能用一次，新的出来旧的作废），不变量 12 不变。
- 手动启动（不是 `--autostart`）时，服务进入 `open` 或 `locked` 后托盘自动"打开"一次。`--autostart` 时不打开浏览器。

### 5.7 退出和启动失败

- **退出：** 托盘发 `shutdown {reason: "user"}`，图标变灰"正在退出"。服务照正常关闭的做法停下 Agent、写完事件（`stop()`），发 `bye` 后退出。30 秒没退出按 5.2 强制结束。
- **退出前提醒：** 有正在跑的 Agent 时先问"有 N 个 Agent 正在跑，退出会停下它们，下次启动接着跑。退出吗？"，服务在 `state` 里带 `runningAgents` 供托盘判断。注销、升级时不问。
- **自检没过：** 典型是没装 git 或低于 2.38（S/runtime/self-check.ts:4）。弹窗写"OpenDots 需要 Git for Windows 2.38 以上"，带下载地址 `https://git-scm.com/download/win`，按钮"重试""退出"。

### 5.8 系统通知（已确认，见第 14 节第 7 题）

D-301 说"不开网页也能收到的通知，等托盘程序订阅同一条事件流再做"。推荐这一版就做，用托盘气泡：

- **谁判断：** 服务。网页通知器里的分类函数（W/lib/notifier.ts 的 `candidateOf`、`shownOf` 和用到的文字）搬到 contracts 的纯函数里，网页和服务共用一份，分类开关照旧用 `settings.notify`（C/settings.ts:260），所有地方一致。
- **什么时候发给托盘：** 事件提交以后（不是回放）、分类开关开着、而且此刻没有任何网页会话的事件流连着（S/http/sse.ts 按认证方式数在线连接）。网页开着时由网页弹，托盘不弹，不会弹两次。连着但标签页被浏览器休眠了的情况分不出来，这时两边都可能不弹，照实写。
- **内容：** 同网页（标题"种类 · Dot 名"，正文一行 ≤120 字；开了"只显示种类"就不带正文）。点气泡照"打开 OpenDots"处理，跳到对应页面（服务在 `open.url` 里带上路径）。
- **限制，照实写：** 同一时刻只显示一条，新的顶掉旧的；Win10 上会留在通知中心，Win11 上超时后不进通知中心；没有按钮；你开了"专注"就不显示（[通知区域](https://learn.microsoft.com/en-us/windows/win32/shell/notification-area)）。服务 10 秒内最多发 1 条，多的合成"还有 N 条，打开 OpenDots 查看"。
- 锁定时（口令模式开机后）只发一条"OpenDots 已锁定：点这里解锁"（第 6.6 节）。

---

## 6. 登录时自动启动

### 6.1 机制

- 写 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`，值名 `OpenDots`，值 `"<安装目录>\OpenDots.exe" --autostart`（路径必须加引号）。不用管理员权限，任务管理器的"启动应用"里显示 OpenDots 和版本信息里的发布者，你能在那里关掉（[微软](https://learn.microsoft.com/en-us/windows/win32/setupapi/run-and-runonce-registry-keys)）。
- 不用启动文件夹的快捷方式（建 .lnk 要 COM，托盘里写更麻烦，效果一样）；不用任务计划程序（任务管理器里看不到，默认只在接交流电时启动、跑满 3 天就停，[Syncthing 文档](https://github.com/syncthing/docs/blob/f02059067d50cc30e29fc83f1c0e3636da29ed3b/users/autostart.rst#L100-L127)）；不做系统服务（D-84）。
- 指向托盘，不指向 node.exe：指向 node 的话任务管理器里显示成 Node.js，还会弹控制台窗口。
- 微软文档：命令行不超过 260 个字符，超了就拒绝写，并说明原因；从 Run 键启动的程序"should not write to the key during its execution"，所以 `--autostart` 启动时不改 Run 键（6.5）；系统不保证多快执行。
- 注册表由托盘的 C# 写（`Microsoft.Win32.Registry`），不用 Node 拼 `reg.exe` 的参数。托盘只做四个固定动作，读写的只有这两个值，不接受任意的键名。

### 6.2 状态由谁判断

托盘原样报事实，服务判断（纯函数 `autostartStatus(facts)`，S/runtime/autostart.ts，表驱动单测）：

- 服务发 `autostart.query`，托盘回 `autostart.facts {runValue, approved, selfCommand, targetExists}`：Run 里 `OpenDots` 的原文（没有为 null）、`StartupApproved\Run` 里同名值的十六进制（没有为 null）、按自己位置拼出的命令、Run 里那个 exe 在不在。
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

### 6.4 默认值（已确认，见第 14 节第 8 题）

- **安装版：** 安装程序有一个勾选框"登录时启动 OpenDots"，默认勾上（D-84 写的就是登录时自启）。只在第一次安装时出现，升级时不出现、不改你的设置。
- 勾选框不由安装程序直接写注册表，改成在 `{app}\first-run.json` 里记 `{autostart: true | false}`，托盘第一次启动时照它处理，然后删掉这个文件。理由：以管理员身份运行安装程序时，HKCU 可能写进管理员自己的配置（[Inno 论坛](https://groups.google.com/g/innosetup/c/k5vbQ6PRi3g)）；托盘总是以你的身份跑。
  - `autostart: true`：照 6.2 的 `enable` 写。
  - `autostart: false`：Run 里没有、或者指向另一份还在的 OpenDots（`other_copy`），不动；指向一个已经不存在的 exe（`moved`，多半是你删掉的压缩包版留下的），照 `disable` 删掉这个坏掉的值，不按 6.5 改指向这一份。你在安装时没勾，就不替你打开。
- **压缩包版：** 默认关。

### 6.5 免安装版挪了位置

托盘不是以 `--autostart` 启动时（`--autostart` 时不写 Run 键，6.1）查一次状态：

- `on`、`off`、`disabled_by_you`：不动。
- `moved`：当作你把解压目录挪了位置，`repoint` 到这一份，网页和托盘提示一次"自启已改成指向 <新路径>"。挪走以后的第一次登录不会自启，没法补救，网页上写明。安装版第一次启动时先照 `first-run.json` 处理（6.4），不走这一条。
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

推荐 Inno Setup，许可是自有的宽松条款（[license](https://jrsoftware.org/files/is/license.txt)）。版本：官方下载页现在推荐 Inno Setup 7（7.1.1，2026-10-28），它加了扩展长度路径的支持，去掉了 MAX_PATH 的限制；6.7.4 同一天发布，还在维护（[下载页](https://jrsoftware.org/isdl.php)）。7 在 wine 下能不能编没验证，用哪个见第 14 节第 5 题。VS Code 的用户版、Ollama 都用 Inno（[code.iss](https://github.com/microsoft/vscode/blob/main/build/win32/code.iss)、[ollama.iss](https://github.com/ollama/ollama/blob/main/app/ollama.iss)），Ollama 的形态（后台加托盘加自启）和 OpenDots 最像，脚本结构照它写。不选：WiX（Linux 上跑不了，二进制有 OSMF EULA）、MSIX（不签名装不上；AppData 写入被重定向，codex、git、npm 在 AppData 新建的东西你自己的终端看不到）、Squirrel（2020 年起停更）。NSIS 是退路：makensis 能在 Linux 上原生跑，但关进程、HKCU 卸载项都要自己写。

脚本 `scripts/package/windows/opendots.iss`：

- `PrivilegesRequired=lowest`，不设 `PrivilegesRequiredOverridesAllowed`；`DefaultDirName={autopf}\OpenDots`；`AppId` 固定一个 GUID；卸载项写 HKCU（`<AppId>_is1`）。
- 开始菜单建 `OpenDots` 快捷方式；"桌面图标"是可选任务，默认不勾。
- `[Run]`：`{app}\OpenDots.exe --after-install`，`postinstall nowait`，不加 `skipifsilent`，静默升级后也会拉起托盘（[文档](https://jrsoftware.org/ishelp/topic_runsection.htm)）。`--after-install` 照手动启动处理（5.6 自动打开一次网页），升级时（安装程序判断已有旧版）改带 `--after-upgrade`，只弹气泡"已升级到 <版本>"，不开浏览器。
- 安装路径里有中文、空格都要能用（第 11.5 节第 1 步用"张 三"这样的用户名测）。

### 7.2 程序在跑时覆盖升级

- 关掉 Inno 的 Restart Manager（`CloseApplications=no`）：它对控制台程序发 CTRL_C，对窗口程序发 WM_CLOSE，后台的 node 没有窗口，靠不住（[微软](https://learn.microsoft.com/en-us/windows/win32/rstmgr/guidelines-for-applications)）。Ollama 也关掉了它（ollama.iss:52-53）。
- `PrepareToInstall` 里：
  1. `{app}\OpenDots.exe` 存在时跑 `OpenDots.exe --quit --wait 60`（5.4）。托盘照"注销"以外的正常退出走（`shutdown {reason: "upgrade"}`，不弹"有 Agent 在跑"的确认）。`--quit` 只管托盘和它起的服务。
  2. 列出还在跑、从 `{app}` 下启动的进程，带上命令行（`Get-CimInstance Win32_Process`，同一用户的进程读得到）。按可执行文件的路径找，不按映像名：按 `node.exe` 名字杀会杀掉你别的 Node 程序。路径按前缀比（`.StartsWith(<app>\, OrdinalIgnoreCase)`），不用 `-like`：`-like` 会把路径里的 `[`、`]` 当成通配符。脚本照 S/process/windows.ts:78 的 `compileCommand` 用 `-EncodedCommand` 传，路径里的 `'` 按 PowerShell 的规则写成两个，不直接拼进命令字符串。
  3. 分两类处理：
     - **你终端里的 MCP 桥：** 命令行里带 `opendots-mcp.mjs` 的 `{app}\node\node.exe`。你加进 Claude Code、Codex 的 `opendots-mcp` 命令就是它（10.2 的令牌页拼的），只要终端里的 Claude、Codex 开着就一直在跑，升级时经常碰到。不杀：杀了你那边只看到 MCP 断了，不知道原因（已确认，见第 14 节第 16 题）。
     - **其余的**（没退干净的服务、odjob、runner）：`Stop-Process -Force`，再等 5 秒。
  4. **给 MCP 桥让路：** 桥占着的只有 `{app}\node\node.exe`（脚本 `opendots-mcp.mjs` 启动时读完就关了）。把它改名成 `node\node.exe.old-<时间>`：Windows 允许给正在跑的 exe 改名，不允许覆盖、删除。新版照常写进去；正在跑的桥继续用旧文件，你下次开 Claude、Codex 时用新的。托盘每次启动时试着删掉 `node\*.old-*`，删不掉（桥还开着）就下次再删。旧的桥连新的服务没问题：它只是把 JSON-RPC 原样转给 `/mcp`，令牌文件的格式有版本号（S/cli/mcp-shim.ts 的 `TOKEN_FILE_VERSION`），格式变了的那一版要在发版说明里写"请重开终端里的 Claude、Codex"。能不能改名在 Windows 上实测（第 15.2 节 W9）。
  5. 改名也失败、或者还有别的占着的文件：安装界面点名"终端里的 Claude Code、Codex 开着 OpenDots 的 MCP 桥（N 个），请关掉它们后点重试"（不是桥的照实列出路径），按钮"重试""取消"。不强杀桥，不装一半。
- 数据目录 `%USERPROFILE%\.opendots`、配置目录 `%APPDATA%\OpenDots` 不在安装目录里，覆盖安装不碰。
- 升级后第一次启动：服务照常跑迁移（S/db/migrate.ts），和开发版升级一样。附带的 Node 版本变了不影响数据目录里装的 Claude SDK、dsh（纯 JS）。odjob 的预编译版本跟着换。

### 7.3 首次启动

1. 安装程序拉起托盘（`--after-install`），托盘读 `first-run.json` 设好自启（6.4）。
2. 托盘起服务。服务定数据目录（S/runtime/data-dir/startup.ts）、自检、开库、起 HTTP。
3. 没有网页会话，托盘打开配对页，你在核对窗口里点"是我"（5.6）。
4. 你在网页上照常配置供应商、Codex 等。git 没装时卡在第 2 步，托盘弹窗（5.7）。

从开发版换到安装版：数据目录相同，直接接着用；`opendots-mcp` 的命令按 4.9 提醒你重新复制。

### 7.4 卸载（已确认，见第 14 节第 10 题）

- `[UninstallRun]` 先跑 `OpenDots.exe --quit --wait 60`，再照 7.2 第 2、3 步：没退干净的服务进程结束掉，MCP 桥不杀。
- MCP 桥还开着时，`{app}\node\node.exe` 删不掉（改名也只是换个名字留在原地；按用户安装没有权限登记"重启后删除"）。卸载程序列出来，请你关掉终端里的 Claude Code、Codex 后点"重试"；你选"跳过"就留下这几个文件，最后一页写明位置，关掉桥以后手动删（已确认，见第 14 节第 16 题）。
- 删：安装目录（Inno 自动）、开始菜单和桌面的快捷方式（Inno 自动）、Run 的 `OpenDots` 值和 `StartupApproved\Run` 的同名值（`[Code]` 里删，只在 Run 的值指向本安装目录时删，指向另一份的不动）、托盘自己的日志 `%LOCALAPPDATA%\OpenDots\tray.log`。
- 留：数据目录（事件、记忆、worktree、Claude SDK、编译缓存）、配置目录（主密钥、令牌文件、`data-dir.json`）。卸载的最后一页写明这两个位置，"要彻底删除，手动删掉这两个目录；删掉主密钥后已保存的密钥再也解不开"。同一页还写明：你加进 Claude Code、Codex 的 `opendots-mcp` 要自己去掉（`claude mcp remove --scope user opendots`、`codex mcp remove opendots`，S/cli/mcp-shim.ts:186-189 打印的就是这两条），不然它们每次启动都会报 MCP 起不来。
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
  - 打进 `server.mjs`、`info-worker.mjs`、`opendots-mcp.mjs` 的包（试打是 83 个）：按打包器的模块清单找到每个包的目录，取 LICENSE、NOTICE 原文。许可证分布：MIT 50、BSD-2 13、Apache-2.0 12（都没有 NOTICE）、ISC 4、BSD-3 2、Unlicense 1、MIT AND Zlib 1。
  - npm 包里没带 LICENSE 文件的 8 个（pi-agent-core、pi-ai、pi-schema、pi-telemetry 1.5.2，clean-git-ref 2.0.1，data-uri-to-buffer 4.0.1，diff3 0.0.3，standardwebhooks 1.1.1）：从源码仓库取原文，放进 `scripts/package/licenses/<包名>@<版本>.txt` 提交进仓库。打进去的包缺许可证原文，构建失败。
  - 网页依赖：vite 的 `build.license` 产物（3.2 第 4 步）。
  - 现有的 `THIRD_PARTY_NOTICES.md`（pi-coding-agent 1.5.2）照抄的代码声明。
  - **Inno Setup（只在 Windows 安装版里）：** 安装程序的外壳和留在安装目录里的 `unins000.exe` 都是 Inno 的二进制，随产品分发，按下面"进产物的都列"的规则要列，放 Inno 的版权行和许可全文（[license.txt](https://jrsoftware.org/files/is/license.txt)）。它的许可本身只要求二进制里原有的版权声明不删（第 2 条），致谢"感谢但不强制"（第 3 条）。压缩包版没有 Inno 的东西，不列。
  - `OpenDots.exe`、`odjob.exe` 是 OpenDots 自己的代码，GPL-3.0。mono 编的 exe 里应该只有我们的 IL 和对 .NET Framework 程序集的引用，不带 mono 自己的代码，0 核对时看一眼引用表确认（第 15.1 节 F6）。
- `claude-runner.LICENSE`：runner 的 MIT 声明（`packages/claude-runner/LICENSE`），同时也放在 `app/claude-runner.mjs` 旁边。
- Node 的 LICENSE 在 `node\LICENSE` 原样保留（159KB，含 OpenSSL、ICU、V8、npm 等），`THIRD_PARTY_NOTICES.txt` 开头注明它的位置。
- 不压缩，所以产物里各文件头的版权注释还在；rolldown 会不会去掉某些注释未核实（第 15.1 节 F3），不依赖它，以 `THIRD_PARTY_NOTICES.txt` 为准。
- `@hono/zod-openapi`（S 的 package.json:18）声明了但没用到，打包前从依赖里删掉，免得进清单。
- 构建时用到、不进产物的（tsdown、vite、lightningcss 的 MPL-2.0 等）不列。进产物的都列，包括安装程序和卸载程序本身。

### 9.2 Claude Agent SDK 照旧不打包

- 包里没有 SDK、没有 `claude` CLI。第一次启用 Claude 时，由附带的 npm 装到 `<数据目录>/claude-sdk/<版本>/`（D-39、D-83、D-115、handoff 第 4 节）。
- **怎么查：** 不按包名字符串查。服务和 runner 自己的代码里本来就有 `@anthropic-ai/claude-agent-sdk` 这个字符串（npm 安装的参数、找 SDK 的路径：S/runtimes/claude-install.ts:37、:52，adapter-claude/src/versions.ts:18，claude-runner/src/install-info.ts:8，后者会打进 `claude-runner.mjs`），按字面查会一直失败，最后只会被放宽成什么也不查。改成两条：
  1. 按打包器的模块清单（或 `.map` 的 `sources`）断言四个产物里没有一个模块来自 `node_modules/@anthropic-ai/claude-agent-sdk/`（也不来自它的平台包 `claude-agent-sdk-<平台>-<架构>`）。
  2. 再查一个特征串：0 核对时从钉住版本的 SDK 的 `sdk.mjs` 里挑一段它独有、我们代码里不会出现的标识，写进构建脚本；产物里出现就失败。
  - 11.1 有一个反例测试：临时让一个入口 import SDK，构建必须失败（第 13 节第 6 条）。现在没有任何 package.json 声明这个依赖，第 1 条平时一定过，它防的是以后有人加进来。
- `@anthropic-ai/sdk`（0.129.0，MIT）是另一个包，pi-ai 用它直接调 Anthropic 的接口，照常打进去，上面的规则不能误伤它。

### 9.3 GPL 对应源码（已确认，见第 14 节第 12 题）

打包后的 JS 不管压不压缩都是目标代码，GPLv3 第 1 节说对应源码包括构建脚本，第 6 节要求随目标代码提供对应源码，或者在同一个地方提供同等的获取方式（[GPLv3](https://www.gnu.org/licenses/gpl-3.0.txt)）。现在仓库没有 git remote，还没有公开的发布地点。推荐：

- 构建脚本用 `git archive <commit>` 出 `opendots-<版本>-source.tar.gz`（所有进 git 的文件：源码、`pnpm-lock.yaml`、`scripts/package/`、托盘源码、文档），放进包的 `source/`，同时放在 `release/<版本>/` 和二进制一起发布。几 MB，不在乎这点体积。
- `licenses/SOURCE.txt` 写明：版本、commit、源码包在哪、怎么构建（`pnpm install --frozen-lockfile && pnpm package --target win-x64`）、附带的 Node 是官方原版（给出下载地址和哈希）。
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
- **暂停横幅：** 全局暂停时每页顶上一条"已暂停：Dot 不处理消息，排队的 Agent 和信息搜集不启动。Codex、dsh 已经在跑的命令会跑完。"，带"继续"按钮（第 4.7 节）。设置页的"常规"里也有"暂停所有工作"按钮，和托盘是同一个命令，按钮旁写同样的话。
- **没有配对的页面：** 文字改成"在任务栏右下角的 OpenDots 图标上点右键，选'配对新的浏览器'。在终端里运行的，输入 p 回车。"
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

`pnpm package --target linux-x64` 出包后，`packages/testkit/e2e/package-smoke.ts` 把 tar.gz 解到临时目录，用 testkit 的隔离环境（临时 HOME、TMPDIR、git 不读真的全局配置，1296049 的守卫）跑：

1. `node/bin/node app/server.mjs --control-stdio`，端口 0。假托盘（11.3）收到 `hello`、`state {phase: "open"}`。
2. 假托盘点"配对新的浏览器"，对配对页走一遍申请、核对、拿会话 Cookie（5.6）。`GET /api/v1/system` 的 `install.channel` 是 `tar`、自检全过、迁移 12 个都跑了。
3. 网页首页和一个资源文件能取到（静态目录对）。
4. 信息搜集：对 testkit 的假网页（fake-web）跑一次 `fetch_url`，走 `info-worker.mjs`。
5. Claude：用 testkit 的假 SDK 起一次 runner 探测（`claude-runner.mjs --sdk <假 SDK>`），断言服务进程自己没有接管 console（4.2 的回归）。
6. `opendots-mcp.mjs`：领一个令牌，调一次只读工具；再经一个指向安装目录的符号链接跑一次，照样能用（入口不做"是不是主模块"的判断，3.2 第 3 步）。
7. 场景 1 的干跑：假 Codex（testkit 的 fake-codex，`settings.codex.binary` 指过去）加假模型接口（fake-responses），走"交代一件事 → 派 Agent → 检查点提交 → 交回"。假模型能不能从外面接进打包后的服务，0 核对里确定（第 15.1 节 F7）；接不进就只跑到派 Agent。
8. `pause`、`resume`、`shutdown`，退出码 0；再起一次，关掉 stdin，正常退出；`kill -9` 后再起，能对账。
9. 全程断言：配对码不出现在 stderr、`logs/`、`open.url`、`pairing` 里，也不出现在任何子进程的命令行（`/proc/<pid>/cmdline`）里；Agent 子进程的 `/proc/<pid>/fd` 里没有控制通道的管道（13 第 2 条）；stdout 上每一行都是协议；没有任何东西写到临时 HOME 以外。

这些不调模型、不联网，进合并点的测试（单独一个命令，不进 vitest 的默认集合，因为要先出包）。Windows 包在 Linux 上只做静态检查：目录、文件、`build.json`、许可证、产物扫描。

### 11.3 没有显示器时怎么测托盘逻辑

- **假托盘：** `packages/testkit/src/fake-tray.ts`，Node 写的，照托盘的做法起服务（三路管道、`--control-stdio`），能发每一种消息、断言收到的消息、模拟托盘被杀（关掉 stdin）。服务这边的逻辑都靠它测（场景 160 起）。
- **C# 的 `TrayCore`：** 看守进程的状态机（第 5.2 节的表：退出码怎么办、10 分钟 4 次、30 秒超时）写成不引用 WinForms 的类，输入是"子进程退出了、过了多久、收到了什么消息"，输出是"重启、停下、弹什么"。装了 mono 就在 Linux 上用一个小的测试程序跑表驱动的用例；没装就只在 Windows 上人工验收（第 14 节第 4 题）。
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
9. 场景 1：用真的 Codex 和最便宜的模型跑一遍（m1-spec 第 10 节第 4 步）。**会调模型，照例先问你。**
10. 第 15.2 节列的几项。

没做到的写进交接文档。

---

## 12. 分块、风险等级、文件归属

照 handoff 5.1（D-255）。先做"0 核对"，再搭骨架，然后四块并行，第二波三块，最后冒烟和 Windows 验收。

| 块 | 内容 | 主要文件 | 风险 | 审查 |
| --- | --- | --- | --- | --- |
| 0 核对 | 第 15.1 节的本机核对，不调模型：tsdown 四个入口能打、动态 import 内联、打出来的服务在 Linux 上跑通现有的冒烟；vite `build.license`；Node zip 的内容；SEA 验证（结论写 `docs/spikes/m6-sea.md`）。装 mono、wine 之前先问你。结论写 `docs/spikes/m6-checks.md`，改了设计的告诉你 | `docs/spikes/m6-*.md`、`scripts/package/` 的草稿 | 低 | 集成者读结论 |
| S 骨架 | contracts：控制通道协议的类型（`C/control.ts`，含 `pair.confirm`、`pair.answer`）、`SystemInfo` 加 `install`、`tray`、`paused`，`/autostart` 和 `/pair/requests` 的路由类型，`platform.pause`、`platform.resume` 命令和事件，`DotPauseReason` 加 `platform`（core/handlers/dot.ts 的 `AUTO_PAUSE_TEXT` 跟着补一项），Agent 的排队原因加 `platform_paused`；读模型的暂停标记（`platform_state` 的新一行，不用新迁移）；core 里 `handlers/platform.ts` 的占位并加进 `index.ts`；`runtime/layout.ts` 的接口和开发版实现；`VERSION` 挪到 `S/version.ts`；`S/control/early.ts` 的占位，main.ts 第一个 import 它 | `packages/contracts/**`、`server/src/db/**`、`server/src/store/projector.ts`、`core/src/handlers/{index,dot}.ts`、`server/src/runtime/layout.ts`、`server/src/version.ts` | 高（契约、读模型） | 并到整体审查；集成者看 diff |
| A 构建脚本 | 第 3、9 节：`scripts/package/**`（Node 的钉版和校验、tsdown 配置、组装、许可证清单（含 Inno）、源码包、zip、tar.gz、产物扫描（含 SDK 的模块清单和特征串、入口判断、PE 子系统）、`build-windows.ps1`）；根 `package.json` 的脚本和 tsdown 依赖 | `scripts/package/**`、根 `package.json`、`pnpm-lock.yaml` | 中（下载校验是供应链，按高一级查哈希那一段） | 自查；哈希校验那一段集成者逐行看 |
| B 服务端适配 | 第 4.1～4.4、4.6、4.9 节：各处改用 layout；claude-runner 入口（删 `import.meta.main`）；`opendots-mcp` 的打包入口 `S/cli/mcp-shim-main.ts`；worker、迁移、网页目录；接上 `odjobPath`；`build.json` 和 `install`；npm 的缓存和日志；安装位置变了的通知；源码扫描的单测（含 `windowsHide`） | `server/src/{main.ts 里找资源的部分,app.ts,db/migrate.ts,info/runner.ts,cli/shim-location.ts,cli/mcp-shim-main.ts,effects/runtimes.ts}`、`packages/claude-runner/src/index.ts`、`packages/adapter-claude/src/**`（只改入口常量） | 高：4.2 的 runner 入口会让服务进程接管 console 和 stdin，接 `odjobPath` 是进程管理（D-255：一块里有一处高风险，整块按高查） | 一个对抗审查，对照不变量 3、4 和 11.2 第 5、6 步 |
| C 控制通道和暂停 | 第 4.5、4.7、4.8、5.6、5.8 节：`early.ts`、`--control-stdio`、console 改走 stderr、EOF 关闭、SIGHUP、`fatal` 的各种 `code`、`bye`、核对式配对（配对页、`/pair/requests`、窗口、`pair.confirm`）、`state` 和 phase 对照、`open.url`；`platform.pause`、`resume` 的决策函数，core/schedule.ts 的挡点，信息搜集的停下；通知分类搬到 contracts 和转发；`/autostart` 路由的服务端转发；假托盘；场景 160～166、168 | `server/src/main.ts`、`server/src/control/**`（新）、`core/src/handlers/{platform,info}.ts`、`core/src/schedule.ts`、`server/src/runtime/data-dir/service.ts`（搬家标记）、`server/src/http/{app,sse,system,autostart}.ts`、`contracts/src/notify.ts`（新）、`testkit/src/fake-tray.ts` | 高（重启、并发、配对的安全） | 一个对抗审查 |
| D 托盘 | 第 5 节、第 6.1、6.2 节的注册表动作：`OpenDots.exe` 的 C# 源码、`TrayCore`、读写线程和编码（5.3 的实现约束）、配对核对窗口、图标、版本资源、清单文件；mono 上的 `TrayCore` 测试 | `native/windows/tray/**` | 高（进程、重启） | 一个对抗审查（对照第 5.2 节的表、5.3 的实现约束和第 13 节）；Windows 上人工验收 |
| E 自启 | 第 6 节：`autostartStatus` 和动作选择（含 `first-run.json`）、单测、场景 167 | `server/src/runtime/autostart.ts`、`testkit/test/s167-*` | 中 | 自查 |
| F 安装程序 | 第 7 节：`opendots.iss`、`PrepareToInstall`（列进程、分两类、给 MCP 桥改名让路）、卸载的 `[Code]`、`first-run.json`、`--after-install`、`--after-upgrade`；托盘启动时清 `node\*.old-*` 的那几行归 D | `scripts/package/windows/**` | 中；结束进程、改名、删注册表那一段按高查 | 自查；那一段由整体审查里看进程的那位对照不变量 9 逐行看；Windows 上人工验收 |
| W 网页 | 第 10.2 节 | `packages/web/**` | 低 | 测试和构建；照 5.1 先让一个独立的 agent 对照你的原话检查一遍文字 |
| G 冒烟 | 第 11.2 节的 `package-smoke.ts`；整套 testkit | `packages/testkit/e2e/package-smoke.ts` | 低 | 测试 |
| V 验收 | 第 11.5 节，要你的 Windows 机器 | 交接文档 | — | 你 |

- **顺序：** 0 → S → A、B、C、D 并行 → 逐块合并 → E、F、W 并行（E、F 依赖 C 的转发和 D 的注册表动作）→ G → 整套 testkit → V。
- **文件冲突：** `server/src/main.ts` 归 C；B 只改"找网页目录"那一行，由 S 先把它改成调 `layout.webDir()`，B 实现 layout。`app.ts` 归 B（接 `odjobPath`、注入路径），C 的控制通道不进 `app.ts`，只用 `createOpenDots` 返回的对象；C 要的搬家标记由 C 在 `runtime/data-dir/service.ts` 里设，经返回的对象读，要往 `app.ts` 加的那一个字段由 S 先留好。`core/src/handlers/index.ts` 只有 S 改。
- **整体审查：** 两个审查者，一个看进程和重启（5.2 的表、EOF、注销按被强杀、搬家时的控制通道、phase 对照、暂停一次提交和重启、升级时的关进程和 MCP 桥改名），一个看安全和许可（核对式配对、配对码不进命令行和剪贴板、Agent 拿不到管道、注册表只碰两个值、哈希校验、许可证清单、SDK 不进包），对照第 13 节。

**预计时间：** Linux 上的实现到出包、过冒烟，15～24 小时。v0.1 估 12～20 小时，这一版加了核对式配对（服务、配对页、托盘窗口三处）、MCP 桥的改名让路、`early.ts` 和 `fatal` 的种类、暂停的信息搜集，B 块多一次对抗审查。里程碑 5 实际用了约 27 小时，比估计多很多；这次 C# 和 Inno 的工具链在 Linux 上没验证过，所以给宽一点。Windows 验收要你在场 3～5 小时（比 v0.1 多了注销、开着 MCP 桥升级、确认框开着 1 分钟这几项），发现问题回来改再验一轮的话再加 4～8 小时。开工前照 5.1 第 8 条再报一次额度。

**最大的风险：** Windows 上才看得到的行为（不弹窗、管道句柄不被 Agent 继承、注销时被强杀后的对账、托盘读管道不卡、协议的中文编码、正在跑的 `node.exe` 能不能改名、注册表和任务管理器的联动、SmartScreen 和智能应用控制）在 Linux 上一样也测不了，而 mono 编的 exe 和 wine 跑的 Inno 能不能用也没验证。每发现一个问题都要经你的 Windows 机器往返一次。缓解：0 核对先把工具链跑通，D 块尽早出一个最小的托盘给你试（只有图标、打开网页、配对核对、退出），不等全做完。

---

## 13. 不变量（整体审查对照用）

1. **配对码只走控制通道和终端。** 控制模式下托盘交给浏览器的地址不带码，配对要你在托盘里核对；配对码、核对用的数字不出现在任何进程的命令行、剪贴板、日志、stderr、事件、错误信息、崩溃日志里。终端（TTY）里照旧打印带码的链接。照实写：它防的是读命令行、读剪贴板这种偷看，防不住以你身份运行、会模拟点击的程序（第 5.6 节）。Linux 冒烟查 `/proc/<pid>/cmdline`，Windows 上用 Process Explorer 看。
2. **Agent 拿不到控制通道。** 服务起子进程一律用新建的管道，继承来的 stdin、stdout 不可继承；Linux 上用 `/proc/<pid>/fd` 自动测，Windows 上实测。
3. **打包版里每个子进程入口都是打好的 `.mjs`，无条件运行。** 产物里没有 `import.meta.main`，没有指向 `.ts` 的路径，入口不做"是不是主模块"的判断，服务进程不会跑起 runner 的 `main`；layout 缺任何一项就拒绝启动。
4. **不弹控制台窗口。** 托盘以 `CREATE_NO_WINDOW` 起 node；服务起子进程不用 `inherit`，Windows 上不用 `detached`，直接调 `child_process` 的都带 `windowsHide: true`；托盘是 GUI 子系统，odjob 是控制台子系统。
5. **退出先软后硬。** 托盘只经控制通道要求关闭，从不发信号；30 秒后才强制结束；stdin 读到 EOF 必定开始正常关闭；关闭只开始一次。注销、关机不在这条里：那时 node 收不到通知，按被强杀算，靠 `synchronous=FULL` 和下次启动的对账。
6. **Claude Agent SDK 不进包。** 产物的模块清单里没有来自 `@anthropic-ai/claude-agent-sdk` 的模块，也没有它的特征串（不按包名字符串查，第 9.2 节）；只由附带的 npm 装到数据目录（D-39、D-83、D-115）。
7. **打进包的东西都有来源和许可证。** Node 按钉住的哈希校验；打进去的每个包、安装程序和卸载程序本身（Inno）都有许可证原文，缺了构建失败；包里或同一个发布地点有对应源码和构建脚本。
8. **你关掉的自启不改回去。** 程序只在你点"重新打开"时写 `StartupApproved`；`--autostart` 启动时不写 Run 键；注册表只碰 `Run` 和 `StartupApproved\Run` 下名为 `OpenDots` 的两个值。
9. **升级、卸载不碰你的数据，不打断你的终端。** 数据目录和配置目录不在安装目录里；安装程序和卸载程序不删、不改它们；只结束从安装目录启动、没退干净的服务进程（按路径前缀比，不按映像名、不用通配符）；不杀你终端里 Claude、Codex 开着的 `opendots-mcp`。
10. **全局暂停可撤销、可重启、不会只做一半。** `platform.pause`、`platform.resume` 各是一个决策函数一次提交；`platform.resume` 只恢复因 `platform` 暂停的 Dot；暂停标记在读模型里，重启后不丢；暂停期间平台不自己开始新的 Agent 一轮、不启动信息搜集；暂停停不下的（Codex、dsh 正在跑的命令）照实写在横幅上。
11. **通知不弹两次。** 有网页事件流连着时托盘不弹；回放不弹；分类和开关只有一份（contracts）。
12. **没托盘时一切照旧。** 不带 `--control-stdio` 时，终端里的行为、退出码、配对链接的打印和现在完全一样。唯一的例外：端口被占改成只打印原因、不打调用栈（第 4.5 节）。
13. **托盘不让服务卡住。** 托盘在后台线程不停读 stdout、stderr，对话框不挡读，读线程投给 UI 线程用 `BeginInvoke`；协议两边都是不带 BOM 的 UTF-8，服务容忍行首的 U+FEFF（第 5.3 节）。
14. **托盘显示的状态和服务的真实阶段一致。** `state.phase` 按第 4.8 节的对照表推出来，正常启动、关闭的过程中从不出现 `moving`。

---

## 14. 要你拍板的问题

每题附推荐。你已全部按推荐确认（2026-11-20），第 k 题记为 D-(315+k)。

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

---

## 15. 待验证的事实

### 15.1 在这台 Linux 机器上，不调模型就能核对的（"0 核对"块）

| 号 | 事实 | 怎么验 | 影响哪节 |
| --- | --- | --- | --- |
| F1 | tsdown 0.23.7 能把 `server.mjs` 打成一个文件：动态 import（S/app.ts:1106、S/runtime/models.ts:17）内联、不切块；`node:sqlite` 等原样留作外部 | 试打，看产物是不是一个文件，跑现有的冒烟 | 3.2 |
| F2 | 打包后的服务在 Linux 上跑通：迁移、网页、worker、runner、小程序都找得到；可选原生模块缺了不报错 | 第 11.2 节的冒烟先手工跑一遍 | 4.1～4.3 |
| F3 | rolldown 打包、不压缩时会不会去掉依赖文件头的许可证注释 | 打完 grep 几个已知的版权行 | 9.1 |
| F4 | vite 8.3.8 的 `build.license` 产物的格式和位置 | 构建一次 | 3.2、9.1 |
| F5 | Node 26.13.1 的 win-x64.zip 里有 LICENSE（调研时解开看过，159KB）、npm 的布局和 `defaultNpmCommand` 拼的路径一致 | 解开对照 S/effects/runtimes.ts:110 | 2.1 |
| F6 | mono 的 `mcs` 能编托盘（`-target:winexe`，引用 `System.Windows.Forms`）和 odjob（`-target:exe`），PE 子系统分别是 2 和 3；exe 的引用表里只有 .NET Framework 的程序集，没有带进 mono 自己的东西；`TrayCore` 的测试在 mono 上能跑（装 mono 之前先问你） | 装好后编一次，用 `monodis --assemblyref` 看引用 | 3.2、3.3、9.1、11.3 |
| F7 | 打包后的服务能不能从外面接假模型（fake-responses 当 OpenAI 兼容的供应商）跑场景 1 的干跑 | 试 | 11.2 |
| F8 | wine 加 Inno 能编出安装程序，6.7.4 和 7.1.1 都试（装之前先问你） | 编一个最小的 .iss | 3.3、7.1、第 14 节第 5 题 |
| F9 | SEA 的几条（第 14 节第 15 题） | `node --build-sea` | 1.1 |
| F10 | 服务起的子进程（Codex 的假程序、runner）拿不到控制通道的管道 | `/proc/<pid>/fd` | 5.3、13 第 2 条 |
| F11 | 每个直接调 `child_process` 的地方都带 `windowsHide`、不 `inherit`、Windows 上不 `detached`（adapter-claude/src/probe.ts:41 和 adapter-acp/src/probe.ts:45 的 `detached: group` 在 win32 上是 false；生产里探测走 `managedProbeSpawn`，S/app.ts:598、:606） | 读代码，加单测 | 4.4 |
| F12 | Claude Agent SDK 的 `sdk.mjs` 里挑一个它独有、我们的代码里不会出现的特征串 | 在临时目录装一份钉住的版本，挑完写进构建脚本 | 9.2 |
| F13 | 打包后的 `opendots-mcp.mjs` 经符号链接跑也能用；改动前的写法经符号链接跑会什么都不做、以 0 退出（证明这条改动有必要） | 两种都跑一次 | 3.2 |

### 15.2 要你的 Windows 机器、要你同意的

| 号 | 事实 | 怎么验 | 影响哪节 |
| --- | --- | --- | --- |
| W1 | 托盘用 `CreateNoWindow` 起 node 后，派 Agent、跑检查、git、odjob 现编都不闪窗 | 第 11.5 节第 2 步 | 4.4 |
| W2 | 注销、关机时的实际顺序：预期 node 收不到任何通知、被直接结束（第 4.5 节）；托盘收到 `SessionEnding` 时 node 还在不在，4 秒内能关多少；被强杀后下次启动对账正常 | 注销一次，看服务和托盘的日志 | 4.5、5.2 |
| W3 | Node 启动时把继承来的 stdio 句柄设成不可继承（`uv_disable_stdio_inheritance`），Agent 进程里没有托盘管道的句柄 | Process Explorer 看 Agent 进程的句柄；或在 Agent 里试写那个句柄值 | 5.3、13 第 2 条 |
| W4 | mono 编的 `OpenDots.exe`、`odjob.exe` 在 .NET Framework 4.8 上正常（WinForms、Job 对象），托盘不弹控制台、odjob 的握手照旧 | 装一遍 | 3.3 |
| W5 | .NET Framework 4.8 上 `NotifyIcon.Text` 的长度上限（63 还是 127）、气泡在 Win10、Win11 上的样子、点击事件 | 看 | 5.5、5.8 |
| W6 | Run 键加 `StartupApproved` 和任务管理器"启动应用"的联动：显示的名字和发布者、关掉后的字节、`reenable` 以后任务管理器显示启用 | 手动开关几次 | 6.1、6.2 |
| W7 | npm 装的 Codex 在 Windows 上的布局（`codex.cmd`、原生 `codex.exe` 在哪） | 看你机器上的 | 第 14 节第 14 题 |
| W8 | 智能应用控制开着时，没签名的 `OpenDots.exe`、`odjob.exe` 会不会被拦（由 node 用 `CreateProcess` 起的那个也算） | 你的机器开着才验得了；关着就照文档写 | 8 |
| W9 | Inno 的 `PrepareToInstall` 按路径前缀找进程（目录名带 `[`、`'` 也对）、分出 MCP 桥不杀、正在跑的 `node.exe` 能改名、`--quit` 的等待、升级后 `postinstall nowait` 拉起托盘、托盘清掉 `node.exe.old-*`、卸载删掉两个注册表值 | 第 11.5 节第 7、8 步 | 7.2、7.4、第 14 节第 16 题 |
| W10 | 中文、带空格的用户名下：安装、npm 装 Claude SDK（`--ignore-scripts`）、Run 值、`opendots-mcp` 命令都能用；协议上的中文（`hello` 的 `exePath`、`fatal.message`、`notify`）不乱码；用小写盘符的路径手打一次 `opendots-mcp pair` 也能用 | 临时账户（先问你） | 3.2、5.3、6.1、7.1 |
| W11 | Win11 上新图标收在"^"里，第一次启动的气泡能看到 | 看 | 5.5 |
| W12 | 场景 1 用真 Codex 和最便宜的模型跑通（**调模型，先问你**） | 第 11.5 节第 9 步 | handoff 3.10 验收 |
| W13 | 托盘的退出确认框开着 1 分钟，期间派 Agent、刷新网页，服务不卡；任务管理器结束托盘后没有残留的 codex、git、claude、odjob | 第 11.5 节第 4 步 | 5.2、5.3 |
| W14 | 核对式配对：浏览器进程的命令行里没有配对码；核对窗口置顶、数字和页面一样；两个申请都作废 | 第 11.5 节第 3 步，Process Explorer 看命令行 | 5.6、第 14 节第 17 题 |
