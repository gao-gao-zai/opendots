# SPDX-License-Identifier: GPL-3.0-or-later
# 在 Linux 上出 Windows 包用的工具链环境文件（样例）。
#
# 怎么用：复制一份到仓库外面（比如 /path/to/opendots-toolchain/env.sh），把下面的 /path/to/opendots-toolchain 换成你的工具目录，
# 再用下面任意一种方式交给构建脚本：
#   node scripts/package/build.ts --target win-x64 --toolchain-env /path/to/opendots-toolchain/env.sh
#   export OPENDOTS_TOOLCHAIN_ENV=/path/to/opendots-toolchain/env.sh
#     （build.ts、check-windows.ts、pnpm smoke:package 都认这个环境变量）
# 没有默认位置：两个都没给、又要用到 mono 或 wine 时，构建脚本报错停下。只出 Linux 包（--target linux-x64）不用它。
#
# 构建脚本跑 mcs、mono、monodis、wine、wineserver 之前，都在子进程里用 bash 的 . 先读一遍这个文件
# （scripts/package/lib/exec.ts 的 runInToolchain），不改构建脚本自己的环境。所以：
#   - 这里只设路径和环境变量，不放别的命令，也不要输出东西；
#   - 不要往里写密钥、令牌，构建用不着。
#
# 要装的东西（步骤和验签见同目录的 README.md）：
#   - mono：mcs、mono、monodis（Debian、Ubuntu 的 mono-devel 包，带 /usr/lib/mono/4.8-api）。
#     托盘的图标、版本信息、清单由仓库里的 native/windows/tray/tools/ResGen.cs 现编现跑，不用 mono 的 resgen。
#   - wine：64 位的就行（Debian、Ubuntu 的 wine、wine64 包），加一个 64 位（WINEARCH=win64）的前缀。
#   - Inno Setup 7.1.1（innosetup-7.1.1-x64.exe），装进这个前缀的 C:\Inno7。装之前验签。
#   - mono、wine 不在 /usr/bin 时，在下面的 PATH 那一行把它们的 bin 目录加进去。
#
# 为什么单独设 HOME、XDG_*、WINEPREFIX：
#   - wine 第一次跑会在 WINEPREFIX（默认 ~/.wine）建一整套 Windows 目录和注册表，往里装 Inno；还会往 ~/.local/share/applications、
#     ~/.config/menus 写菜单项和文件关联（winemenubuilder）。mono 用到注册表、证书库时也往 ~/.mono、~/.config/.mono 写。
#     全指到工具目录以后，出包不碰你真的主目录，删掉工具目录就清干净了。
#   - Inno 装在这个前缀的 C:\Inno7。build.ts 默认就在环境文件的 WINEPREFIX 里找 C:\Inno7\ISCC.exe 和 license.txt
#     （--wineprefix、OPENDOTS_WINEPREFIX 可以换一个前缀，--inno-license 可以另给 license.txt）。
#   - 前缀固定下来，出包的结果不受你平时用的 wine 前缀里装了什么、改了什么影响。
#   - 构建脚本跑完对这个 WINEPREFIX 跑 wineserver -k，只结束这个前缀里的 wine 进程，不碰你别的 wine 程序。

TOOLCHAIN=/path/to/opendots-toolchain

export HOME=$TOOLCHAIN/home
export XDG_CONFIG_HOME=$HOME/.config XDG_DATA_HOME=$HOME/.local/share XDG_CACHE_HOME=$HOME/.cache XDG_STATE_HOME=$HOME/.local/state
export WINEPREFIX=$TOOLCHAIN/wine
export WINEARCH=win64
export LANG=C.UTF-8

# mono、wine 不在 PATH 里时打开这一行：
# export PATH=/path/to/mono/bin:/path/to/wine/bin:$PATH

# 装 Inno 时安装程序要建一个隐藏的窗口：起了 Xvfb（比如 Xvfb :97）就把 DISPLAY 指过去；没有 X 时改把前缀的图形驱动设成 null，
# 见 README.md。ISCC 编安装程序不用。
# export DISPLAY=:97
