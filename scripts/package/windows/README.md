# 出 Windows 包

Windows 包（`OpenDots-<版本>-win-x64.zip` 和安装程序 `OpenDots-<版本>-setup-win-x64.exe`）有两条路：

- 在 Linux 上出：用 `scripts/package/build.ts`，要 mono、wine 和 Inno Setup，下面第 1 节。
- 在 Windows 上出：用 `scripts/package/build-windows.ps1`，不要 mono、wine，下面第 2 节。

两条路出的东西一样，选项和产物见 `scripts/package/build.ts` 文件开头的说明。Linux 包（`--target linux-x64`）只在 Linux 上出，不用下面这些。

Windows 内置 Agent 另带独立的 `app/windows-mxc-broker.mjs` 和 `app/windows-mxc-sdk/`，SDK 固定为 `@microsoft/mxc-sdk` `1.2.0`。构建从锁文件中的依赖复制 Windows x64 所需的 SDK、Koffi addon、node-pty、semver 和 node-addon-api，保留许可证及微软原始 SBOM；不把 SDK 捆进 server 或 builtin-toolhost。`manifest.json` 覆盖闭包内全部文件的 SHA-256，组装自检和安装静态检查都会核对缺失、篡改及额外文件。`od-sandbox.exe` 协议版本为 2，承担资源与进程树 Job 控制；MXC 的系统隔离另由实际能力探测确认。

`pnpm-workspace.yaml` 同时允许当前平台及 Windows x64 的可选依赖，使 Linux 交叉构建也能取得锁定的 `@koromix/koffi-win32-x64` 原生包；这不会启用依赖安装脚本。缺少 Windows addon 会明确拒绝构建，不会改带 Linux addon。开发态 broker 位于 `packages/server/dist/`，SDK 从仓库 `node_modules` 加载，并生成覆盖真实 pnpm 依赖路径的开发态清单。`@koromix/koffi-win32-x64` 发布包未附单独许可证文件，`scripts/package/licenses/@koromix/koffi-win32-x64@3.5.0.txt` 保留同版本 Koffi 发布包的原始 MIT 许可。

## 1. 在 Linux 上出

### 要装的东西

| 东西 | 做什么用 | 参考装法（Debian、Ubuntu） |
| --- | --- | --- |
| mono：`mcs`、`mono`、`monodis` | 编 `odjob.exe`、内置沙箱 `od-sandbox.exe` 和托盘 `OpenDots.exe`，查它们的引用表 | `apt install mono-devel`（要带 `/usr/lib/mono/4.8-api`） |
| wine，64 位 | 跑 Inno 的编译器 ISCC | `apt install wine wine64`（不用 `wine32:i386`） |
| Inno Setup 7.1.1 | 出安装程序 | 装进一个 64 位 wine 前缀的 `C:\Inno7`，见下面 |
| Xvfb（可选） | 装 Inno 时它的安装程序要一个窗口 | `apt install xvfb` |

托盘的图标、版本信息、清单由仓库里的 `native/windows/tray/tools/ResGen.cs` 现编现跑，不用 mono 自带的 `resgen`。不出安装程序（`--no-inno`）时可以不装 wine 和 Inno。

### 准备工具目录和环境文件

1. 在仓库外面建一个工具目录，比如 `/path/to/opendots-toolchain`。
2. 把 [`toolchain-env.example.sh`](./toolchain-env.example.sh) 复制成 `/path/to/opendots-toolchain/env.sh`，把里面的路径改成你的工具目录。
   - 它把 `HOME`、`XDG_*`、`WINEPREFIX` 都指到工具目录：wine、mono 往主目录写的东西（wine 前缀、菜单项、`~/.mono`）都落在这里，不碰你真的主目录。为什么这样设，文件开头写了。
   - 这个文件只设路径和环境变量。不要往里写密钥。
3. 告诉构建脚本这个文件在哪。下面两种任选一种，**没有默认位置**：
   - 命令行参数：`--toolchain-env /path/to/opendots-toolchain/env.sh`。`build.ts`、`check-windows.ts` 都认。
   - 环境变量：`export OPENDOTS_TOOLCHAIN_ENV=/path/to/opendots-toolchain/env.sh`。`build.ts`、`check-windows.ts`、`pnpm smoke:package` 都认。

两个都没给就出 Windows 包时，`build.ts` 一开始就停下，退出码 2，报：

```
在 Linux 上出 Windows 包（--target win-x64）要 mono、wine 的环境文件：用 --toolchain-env <文件> 或环境变量 OPENDOTS_TOOLCHAIN_ENV 指定，没有默认位置。照 scripts/package/windows/toolchain-env.example.sh 写一份（要装什么见 scripts/package/windows/README.md）
```

`check-windows.ts` 两个都没给时，退回 `PATH` 里的 `monodis`。

### 建 wine 前缀，装 Inno Setup 7.1.1

下面的命令都放在子 shell 里跑，免得你当前 shell 的 `HOME` 被改掉。`unset TMPDIR` 是因为有的 wine 9.0 只要环境里有 `TMPDIR`，一启动就崩（`free(): invalid pointer`），构建脚本跑 wine 前也会去掉它。

1. 建前缀：

   ```sh
   TC=/path/to/opendots-toolchain
   ( unset TMPDIR; . "$TC/env.sh" && wineboot -u )
   ```

2. 下载三样东西，放进工具目录下的 `dl/`。下载页是 <https://jrsoftware.org/isdl.php>：
   - 安装程序：`https://github.com/jrsoftware/issrc/releases/download/is-7_1_1/innosetup-7.1.1-x64.exe`
   - 签名：同一个地址加 `.issig`
   - 公钥：`https://files.jrsoftware.org/is/misc/def02.ispublickey`

   公钥最好再从 GitHub 取一份对照，两份应该一字不差：`https://raw.githubusercontent.com/jrsoftware/issrc/refs/heads/main/def02.ispublickey`。

3. **装之前验签**。在仓库根目录跑：

   ```sh
   node scripts/package/verify-issig.ts "$TC/dl/def02.ispublickey" "$TC/dl/innosetup-7.1.1-x64.exe" "$TC/dl/innosetup-7.1.1-x64.exe.issig"
   ```

   - 它照 Inno 自己的做法验（issrc 的 `Components/ISSigFunc.pas`，见 `scripts/package/lib/issig.ts`）：文件大小、SHA-256、公钥的 key-id、ECDSA P-256 签名。
   - 四样都对才退出 0。有一样不对就别装。

4. 装进前缀的 `C:\Inno7`：

   ```sh
   ( unset TMPDIR; . "$TC/env.sh" && \
     wine "$TC/dl/innosetup-7.1.1-x64.exe" /VERYSILENT /SUPPRESSMSGBOXES /CURRENTUSER '/DIR=C:\Inno7' '/LOG=C:\inno7-install.log' )
   ```

   Inno 的安装程序就算静默安装，也要建一个隐藏的窗口。没有 X 时它一启动就报 `Invalid window handle` 退出，有两种办法：
   - 起一个 Xvfb（比如 `Xvfb :97 &`），在环境文件里打开 `export DISPLAY=:97` 那一行。
   - 临时把这个前缀的图形驱动设成 null：

     ```sh
     ( unset TMPDIR; . "$TC/env.sh" && wine reg add 'HKCU\Software\Wine\Drivers' /v Graphics /d null /f && wineserver -w )
     ```

     装完删掉这一项，因为托盘的 wine 冒烟要截图：

     ```sh
     ( unset TMPDIR; . "$TC/env.sh" && wine reg delete 'HKCU\Software\Wine\Drivers' /v Graphics /f && wineserver -w )
     ```

装好以后，`build.ts` 在环境文件的 `WINEPREFIX` 里找这两个文件：
- `C:\Inno7\ISCC.exe`；
- Inno 的 `license.txt`，写进安装版的第三方声明。

要换别的前缀用 `--wineprefix <目录>`（或 `OPENDOTS_WINEPREFIX`），`license.txt` 也可以用 `--inno-license <文件>` 另给。

### 出包和检查

```sh
export OPENDOTS_TOOLCHAIN_ENV=/path/to/opendots-toolchain/env.sh
pnpm install --frozen-lockfile
pnpm package --all                                     # 或 --target win-x64；不要安装程序加 --no-inno
node scripts/package/check-windows.ts release/<版本>/OpenDots-<版本>-win-x64.zip --linux-tarball release/<版本>/opendots-<版本>-linux-x64.tar.gz --strict
pnpm smoke:package --installer                         # 发版前：Linux 包冒烟，安装程序在前缀的副本里装一遍
```

`pnpm smoke:package --installer` 把环境文件里的 wine 前缀拷一份到临时目录再装，不弄脏原来的前缀，详见 `packages/testkit/e2e/package-smoke.ts` 开头。

## 2. 在 Windows 上出

用 `scripts/package/build-windows.ps1`。它不要 mono、wine，也不要上面的环境文件：

- 三个 exe 用 .NET Framework 自带的 `csc.exe` 编：
  - 托盘：照 `native/windows/tray/build.sh` 的三步；
  - odjob：参数和服务在 Windows 上现编时一样（`packages/server/src/process/windows.ts` 的 `ODJOB_CSC_FLAGS`）。
  - od-sandbox：内置 Agent 专用，源码和编译参数与 `packages/server/src/builtin/windows-native.ts` 一致；不改变外置 Agent 的启动方式。
- 安装程序用本机装的 Inno Setup 7 的 `ISCC.exe` 出。
- 其余步骤交给 `build.ts`。

前置条件：
- Windows 10 1803 以上或 Windows 11，x64，带 .NET Framework 4.8。
- Windows PowerShell 5.1。
- Node 24.15 以上、pnpm、git。
- Inno Setup 7.1.1，装之前同样用上面的 `verify-issig.ts` 验签。不出安装程序时带 `-NoInno`，可以不装。

在仓库根目录跑：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\package\build-windows.ps1 [-Iscc <ISCC.exe>] [-Dirty] [-Offline] [-AllowIncomplete] [-NoInno]
```

产物也在 `release\<版本>\`。参数和细节见脚本开头的说明。
