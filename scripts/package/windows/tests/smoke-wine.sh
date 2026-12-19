#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# 在 wine 里实跑 opendots.iss 编出来的安装程序（m6-spec 7.1～7.4、6.4、11.2）：
#   不能装进去的目录（别的项目、压缩包版、已经装在别处）、上次卸载留下的 node.exe 被占着、第一次安装、覆盖升级
#   （删上一版留下的旧文件、拷到一半失败）、卸载（目录里有你自己的文件）、带中文、空格、'、[ ] 的目录、桌面图标、
#   OpenDots.exe 不见了的那一份；托盘这一边（5.4 的 --quit --only-self、--after-cancel）：odjob.exe、od-sandbox.exe、OpenDots.exe 被占着时
#   不装、把这一份重新打开，认不出的托盘（返回 4）、另一份（返回 3）不让它退。
#   v1.0 补：以管理员身份运行的安装程序不装（wine 里的进程都是 TokenElevationTypeFull，所以除了专门看它被拦下的那一步，
#   每次装都带 /ODALLOWELEVATED 跳过这项检查）；写不进去的安装目录不装（wine 不管 ACL，用 Z:\proc 模拟）。
#   Windows 上才能验的部分（PowerShell 列进程、结束进程、给正在跑的 node.exe 改名）见文末。
#
# 用法：scripts/package/windows/tests/smoke-wine.sh --setup <OpenDots-*-setup-win-x64.exe> [--out <结果目录>] [--linux-tarball <tar.gz>]
#   结果默认写在 <仓库>/release/wine-installer-smoke/<时间>/（release/ 被忽略）：report.txt、各步的 Inno 日志、托盘日志。
#   第一次安装以后对装好的目录跑 scripts/package/check-windows.ts --installed --strict（给了 --linux-tarball 时也和 Linux 包对照）。
#   pnpm smoke:package --installer 会自己准备前缀副本再调这里。
#   直接运行时要设 OPENDOTS_TOOLCHAIN_ENV（样例 scripts/package/windows/toolchain-env.example.sh），或者把 monodis 放进 PATH，
#   不然 check-windows --strict 那一步不过。
#
# 环境：调用的人先设好 WINEPREFIX、WINEARCH=win64（WINEDEBUG=-all 省得刷屏）。
#   - 用一份可以弄脏的前缀：脚本往里装 OpenDots、写 HKCU 的 Run 和 StartupApproved\Run、在 C:\users\<你>\ 下建几个目录。
#     不要拿共用的前缀跑。
#   - 前缀里要有 C:\windows\syswow64\kernel32.dll（空文件就行）。Inno 7 的 64 位安装程序启动时看它判断系统支持 WOW64，
#     只有 64 位的 wine 前缀里没有，安装程序报 "This program does not support the version of Windows" 退出。真的 x64 Windows 都有。
#     脚本不替你建。
#   - 没有 X 时（不给 DISPLAY）前缀的图形驱动要设成 null：wine reg add 'HKCU\Software\Wine\Drivers' /v Graphics /d null /f，
#     再 wineserver -w。不然 Inno 建不了它那个隐藏的窗口，一启动就 "Error reading FComponentsList.Offset … Code: 1400.
#     Invalid window handle."、退出码 1（静默安装也一样）。脚本只检查，不替你设。
#   - 环境里不能有 TMPDIR：本机的 wine 9.0 有 TMPDIR 就一启动 free(): invalid pointer；脚本自己 unset。
#   - 前缀里还不能有装好的 OpenDots（%LOCALAPPDATA%\Programs\OpenDots），也不能有脚本要建的那几个目录。
#   - 托盘起的服务：脚本先放一个指向不存在目录的 %APPDATA%\OpenDots\data-dir.json，服务在起 HTTP 之前就以 fatal 退出；
#     另设 OPENDOTS_PORT=0，不碰 7787。
# 只结束自己起的 wine 进程（经安装程序、--quit、SmokeTool unlock）；最后对这个 WINEPREFIX 跑 wineserver -k。
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../../.." && pwd)"
SETUP=""
OUT=""
LINUX_TARBALL=""
while [ $# -gt 0 ]; do
  case "$1" in
    --setup) SETUP="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    --linux-tarball) LINUX_TARBALL="$2"; shift 2 ;;
    *) echo "smoke-wine.sh：不认识的参数 $1" >&2; exit 2 ;;
  esac
done
: "${WINEPREFIX:?先设 WINEPREFIX（一份可以弄脏的前缀）}"
[ -f "$SETUP" ] || { echo "smoke-wine.sh：没有安装程序 $SETUP（--setup）" >&2; exit 2; }
[ -f "$WINEPREFIX/drive_c/windows/syswow64/kernel32.dll" ] || { echo "smoke-wine.sh：前缀里没有 C:\\windows\\syswow64\\kernel32.dll，见脚本开头的说明" >&2; exit 2; }
SETUP="$(cd "$(dirname "$SETUP")" && pwd)/$(basename "$SETUP")"
OUT="${OUT:-$REPO/release/wine-installer-smoke/$(date -u +%Y%m%dT%H%M%SZ)}"
mkdir -p "$OUT"
REPORT="$OUT/report.txt"
: >"$REPORT"
export OPENDOTS_PORT=0
# 本机的 wine 9.0 环境里有 TMPDIR（什么值都一样）就一启动 free(): invalid pointer、SIGABRT（scripts/package/lib/inno.ts 的 WINE_UNSET_ENV）
unset TMPDIR
# 没有 DISPLAY 时前缀的图形驱动要是 null，见开头的说明
if [ -z "${DISPLAY:-}" ] && ! wine reg query 'HKCU\Software\Wine\Drivers' /v Graphics 2>/dev/null | grep -qi 'REG_SZ *null'; then
  echo "smoke-wine.sh：没有 DISPLAY，前缀里 HKCU\\Software\\Wine\\Drivers 的 Graphics 也不是 null，见脚本开头的说明" >&2
  exit 2
fi

WUSER="$(id -un)"
U="$WINEPREFIX/drive_c/users/$WUSER"
UW="C:\\users\\$WUSER"
LOCAL="$U/AppData/Local"
ROAM="$U/AppData/Roaming"
APP="$LOCAL/Programs/OpenDots"
APPW="$UW\\AppData\\Local\\Programs\\OpenDots"
NAME2="张 三's [x] 目录"
APP2="$U/$NAME2/OpenDots"
APP2W="$UW\\$NAME2\\OpenDots"
# 不能装进去的目录：别的项目（有 app\server.mjs、node\node.exe，也有别的文件）、压缩包版、已经装了以后换的位置
PROJ="$U/od-smoke-project"
PROJW="$UW\\od-smoke-project"
ZIPD="$U/od-smoke-zip"
ZIPDW="$UW\\od-smoke-zip"
ELSE="$U/od-smoke-elsewhere"
ELSEW="$UW\\od-smoke-elsewhere"
MENU="$ROAM/Microsoft/Windows/Start Menu/Programs/OpenDots.lnk"
DESK="$U/Desktop/OpenDots.lnk"
RUN='HKCU\Software\Microsoft\Windows\CurrentVersion\Run'
APPROVED='HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run'
UNKEY='Software\Microsoft\Windows\CurrentVersion\Uninstall\{483C156A-77A7-4A0C-95D8-7710E49CF4C8}_is1'
for d in "$APP" "$APP2" "$PROJ" "$ZIPD" "$ELSE" "$DESK"; do
  [ ! -e "$d" ] || { echo "smoke-wine.sh：$d 已经在了，换一份干净的前缀" >&2; exit 2; }
done

zpath() { printf 'Z:%s' "${1//\//\\}"; }
SETUPW="$(zpath "$SETUP")"
PASSN=0
FAILN=0
say() { echo "$*" | tee -a "$REPORT"; }
ok() { say "PASS $*"; PASSN=$((PASSN + 1)); }
bad() { say "FAIL $*"; FAILN=$((FAILN + 1)); }
check() { local d="$1"; shift; if "$@"; then ok "$d"; else bad "$d"; fi; }
not() { ! "$@"; }
haslog() { grep -qF -- "$2" "$1"; }
lineof() { grep -nF -- "$2" "$1" | head -1 | cut -d: -f1; }
before() { local a b; a="$(lineof "$1" "$2")"; b="$(lineof "$1" "$3")"; [ -n "$a" ] && [ -n "$b" ] && [ "$a" -lt "$b" ]; }
regval() { wine reg query "$1" /v "$2" >/dev/null 2>&1; }
regkey() { wine reg query "$1" >/dev/null 2>&1; }
bytes() { [ -f "$1" ] && [ "$(cat "$1")" = "$2" ] && [ "$(wc -c <"$1")" -eq "${#2}" ]; }
# 内容一样（不比结尾的换行；脚本自己写的文件用）
same() { [ -f "$1" ] && [ "$(cat "$1")" = "$2" ]; }
snap() { find "$U/.opendots" "$ROAM/OpenDots" -type f -print0 | sort -z | xargs -0 sha256sum; }
tree() { find "$1" -print0 | sort -z | xargs -0 -I{} sh -c 'if [ -f "$1" ]; then sha256sum "$1"; else echo "dir $1"; fi' _ {}; }
nooldnode() { test -z "$(find "$1" -maxdepth 1 -name 'node.exe.old-*' -print -quit)"; }
tool() { wine "$(zpath "$OUT/SmokeTool.exe")" "$@"; }
# 假托盘打印过这一行没有（它在 wine 里按 Windows 的习惯写 CRLF）
holdsaw() { tr -d '\r' <"$OUT/hold.txt" | grep -qx -- "$1"; }
# SmokeTool lock 占住一个文件（只许别人读），unlockfile 放开
LOCKPID=""
lockfile() { tool lock "$1" 600 >"$OUT/lock-$2.txt" 2>&1 & LOCKPID=$!; tool wait-locked 60; }
unlockfile() { tool unlock && wait "$LOCKPID"; }
# /ODALLOWELEVATED：wine 里的进程都是提权的（TokenElevationTypeFull），不带它安装程序一律不装（7.1，第 1 步专门看这个）
setup() { local log="$1"; shift; wine "$SETUPW" /VERYSILENT /SUPPRESSMSGBOXES /ODALLOWELEVATED "/LOG=$(zpath "$log")" "$@"; }
uninstall() { local exe="$1" log="$2"; wine "$exe" /VERYSILENT /SUPPRESSMSGBOXES "/LOG=$(zpath "$log")"; }
quittray() { wine "$1\\OpenDots.exe" --quit --wait 60 && tool wait-no-tray 30; }
# tray.log 里最近一次"托盘启动："那一行有没有这段字
traystart() { grep -F "托盘启动：" "$LOCAL/OpenDots/tray.log" 2>/dev/null | tail -1 | grep -qF -- "$1"; }
# 另一份 OpenDots：把装好的 OpenDots.exe 拷到结果目录里跑（照 native/windows/tray/tests/SmokeWine.cs 的 P 场景）。
# 只拷 exe：起不来服务，托盘停在"启动失败"，照样占着单实例、听 Quit，也碰不到数据目录
OTHER="$OUT/另一份 目录"
OTHERW="$(zpath "$OTHER")"
# 卸载程序的第一段把自己拷到临时目录再起第二段；等这个前缀里的 wine 进程都退了（最多 5 分钟）
settle() { timeout 300 wineserver -w; }

say "== 环境：$(wine --version 2>/dev/null)，前缀 $WINEPREFIX，安装程序 $SETUP"
say "   wine 的 powershell.exe：$(ls "$WINEPREFIX/drive_c/windows/system32/WindowsPowerShell/v1.0/" 2>/dev/null | tr '\n' ' ')（wine 自带的是空壳，列不出进程）"

say "== 0 准备：小工具、假的数据目录和配置目录"
mcs -sdk:4.8 -langversion:5 -nologo -warn:4 -warnaserror+ -codepage:utf8 -target:exe -out:"$OUT/SmokeTool.exe" "$HERE/SmokeTool.cs" || exit 1
mkdir -p "$U/.opendots/memory" "$ROAM/OpenDots" "$LOCAL/OpenDots"
printf 'fake events %s\n' "$(date +%s%N)" >"$U/.opendots/events.db"
printf '# 记忆\n' >"$U/.opendots/memory/note.md"
printf 'fake master key %s\n' "$(date +%s%N)" >"$ROAM/OpenDots/master.key"
printf '{"version":1,"dataDir":"C:\\\\opendots-smoke-no-such-dir\\\\data"}\n' >"$ROAM/OpenDots/data-dir.json"
snap >"$OUT/data-before.txt"
say "   数据目录、配置目录里 $(wc -l <"$OUT/data-before.txt") 个文件，哈希记在 data-before.txt"

say "== 1 以管理员身份运行的不装；不能装进去的目录（还没装过 OpenDots）：别的项目、压缩包版、写不进去的；什么都不改"
# 不带 /ODALLOWELEVATED，也不带 /SUPPRESSMSGBOXES：静默安装时不弹框，InitializeSetup 返回 False，退出码 1
timeout 120 wine "$SETUPW" /VERYSILENT "/LOG=$(zpath "$OUT/1-elevated.log")"
rc=$?
L="$OUT/1-elevated.log"
check "以管理员身份运行（wine 里都是）：退出码 1，没有卡在对话框上（实际 $rc，124 是 2 分钟超时）" test "$rc" -eq 1
check "日志：令牌是 TokenElevationTypeFull" haslog "$L" "令牌：TokenElevationType 2（"
check "日志：以管理员身份运行的，没有安装" haslog "$L" "安装程序是以管理员身份运行的，没有安装。"
check "日志：叫你直接双击运行" haslog "$L" "请直接双击运行安装程序，不要选“以管理员身份运行”"
check "日志：还没读上一次的安装记录就停了" not haslog "$L" "上一次的安装记录"
check "没有装进任何文件" test ! -e "$APP"
check "没写卸载项" not regkey "HKCU\\$UNKEY"
mkdir -p "$PROJ/app" "$PROJ/node"
printf 'my server\n' >"$PROJ/app/server.mjs"
printf 'my node\n' >"$PROJ/node/node.exe"
printf '# 我的项目\n' >"$PROJ/README.md"
tree "$PROJ" >"$OUT/proj-before.txt"
setup "$OUT/1-foreign.log" "/DIR=$PROJW"
rc=$?
L="$OUT/1-foreign.log"
check "别的项目的目录：退出码 7（实际 $rc）" test "$rc" -eq 7
check "日志：这个目录里已经有别的文件" haslog "$L" "这个目录里已经有别的文件：$PROJW"
check "日志：app\\server.mjs 不算 OpenDots 的目录，不列进程" not haslog "$L" "列进程："
check "日志：不给别人的 node.exe 改名" not haslog "$L" "node.exe 改名"
tree "$PROJ" >"$OUT/proj-after.txt"
check "别的项目的目录一个字节没动" cmp -s "$OUT/proj-before.txt" "$OUT/proj-after.txt"
check "没有 node.exe.old-*" nooldnode "$PROJ/node"
mkdir -p "$ZIPD/app"
printf 'zip tray\n' >"$ZIPD/OpenDots.exe"
printf '{"version": "0.1.0", "channel": "zip"}\n' >"$ZIPD/app/build.json"
tree "$ZIPD" >"$OUT/zip-before.txt"
setup "$OUT/1-zip.log" "/DIR=$ZIPDW"
rc=$?
check "压缩包版的目录：退出码 7（实际 $rc）" test "$rc" -eq 7
check "日志：这里是压缩包版" haslog "$OUT/1-zip.log" "这里是压缩包版的 OpenDots：$ZIPDW"
tree "$ZIPD" >"$OUT/zip-after.txt"
check "压缩包版的目录一个字节没动" cmp -s "$OUT/zip-before.txt" "$OUT/zip-after.txt"
# 写不进去的目录：wine 不管 ACL，Z:\proc 是 Linux 的 /proc，在里面建不了目录（真 Windows 上是 C:\Program Files 这类）
NOWRITEW='Z:\proc\opendots-smoke\OpenDots'
setup "$OUT/1-nowrite.log" "/DIR=$NOWRITEW"
rc=$?
L="$OUT/1-nowrite.log"
check "写不进去的目录：退出码 7（实际 $rc）" test "$rc" -eq 7
check "日志：在 Z:\\proc 里建不了目录" haslog "$L" '写入测试：在 Z:\proc 里建不了目录，写不进去'
check "日志：当前用户写不进，请换一个目录（给出 {autopf}\\OpenDots）" haslog "$L" "当前用户写不进 Z:\\proc（Program Files 这类位置要管理员权限）。"
check "日志：建议的目录是 $APPW" haslog "$L" "请换一个目录，比如 $APPW。"
check "日志：没跑到列进程、退出托盘" not haslog "$L" "列进程："
check "没写卸载项" not regkey "HKCU\\$UNKEY"

say "== 2 上次卸载留下的 node.exe 被占着（MCP 桥开着）：不装，什么都不改"
mkdir -p "$APP/node"
printf 'old node\n' >"$APP/node/node.exe"
printf 'older node\n' >"$APP/node/node.exe.old-20260101-000000"
check "占住了 node\\node.exe" lockfile "$APPW\\node\\node.exe" residue
setup "$OUT/2-residue-locked.log"
rc=$?
L="$OUT/2-residue-locked.log"
check "退出码 7（实际 $rc）" test "$rc" -eq 7
check "日志：认出只剩上次卸载留下的 node.exe" haslog "$L" "只剩上次卸载留下的 node\\node.exe"
check "日志：改名失败" haslog "$L" "node.exe 改名失败"
check "日志：请你关掉 MCP 桥（列不出进程，照实说可能开着）" haslog "$L" "可能开着 OpenDots 的 MCP 桥（列不出进程："
check "node.exe 原样还在" same "$APP/node/node.exe" 'old node'
check "没有装进任何文件" test ! -e "$APP/OpenDots.exe"
check "放开 node\\node.exe" unlockfile

say "== 3 第一次安装（装进上次卸载留下的目录），另一份 OpenDots 在跑；不带 /SUPPRESSMSGBOXES，静默时也不弹框"
printf 'my own shortcut\n' >"$DESK"
tool hold >"$OUT/hold.txt" 2>&1 &
HOLD=$!
check "假托盘占住了 Local\\OpenDots.Tray" tool wait-tray 60
timeout 300 wine "$SETUPW" /VERYSILENT /ODALLOWELEVATED "/LOG=$(zpath "$OUT/3-install.log")"
rc=$?
check "安装程序退出码 0，没有卡在对话框上（实际 $rc，124 是 5 分钟超时）" test "$rc" -eq 0
L="$OUT/3-install.log"
check "日志：没有上一次的安装记录" haslog "$L" "没有上一次的安装记录：第一次安装"
check "日志：带了 /ODALLOWELEVATED，不查是不是以管理员身份运行" haslog "$L" "命令行带了 /ODALLOWELEVATED"
check "日志：安装目录写得进去" haslog "$L" "写入测试：$APPW 写得进去"
check "探测用的目录删掉了" test -z "$(find "$APP" -maxdepth 1 -name 'opendots-write-probe-*' -print -quit)"
check "日志：第一次安装，会话里已经有托盘" haslog "$L" "第一次安装，会话里已经有托盘在跑（Local\\OpenDots.Tray）"
check "日志：静默安装当作“否”" haslog "$L" "静默安装：当作“否”，不退出另一份"
check "日志：认出上次卸载留下的目录" haslog "$L" "只剩上次卸载留下的 node\\node.exe"
check "日志：给留下的 node.exe 改名让路" haslog "$L" "node.exe 改名成 "
check "日志：装完不拉起这一份" haslog "$L" "装完时会话里还有托盘在跑：不拉起这一份"
check "日志：没有跑 [Run]（--after-install 没有转给另一份）" not haslog "$L" "--after-install"
for f in OpenDots.exe odjob.exe od-sandbox.exe node/node.exe app/server.mjs app/opendots-mcp.mjs app/build.json unins000.exe unins000.dat; do
  check "装好了 $f" test -f "$APP/$f"
done
check "node.exe 换成了新的" not same "$APP/node/node.exe" 'old node'
check "app/build.json 的 channel 是 installer" grep -q '"channel": *"installer"' "$APP/app/build.json"
check "first-run.json 恰好是 {\"autostart\": true}（默认勾上，UTF-8 不带 BOM）" bytes "$APP/first-run.json" '{"autostart": true}'
check "开始菜单有 OpenDots.lnk" test -f "$MENU"
check "桌面上你自己的 OpenDots.lnk 没动（第一次安装不碰桌面）" same "$DESK" 'my own shortcut'
check "卸载项在 HKCU（$UNKEY）" regkey "HKCU\\$UNKEY"
check "卸载项不在 HKLM" not regkey "HKLM\\$UNKEY"
check "安装程序没写 Run 键" not regval "$RUN" OpenDots
# 装好的目录的静态检查（G 块，m6-spec 11.2）：2.1 的目录（有 unins000.exe、.dat）、build.json 的 channel installer、
# 声明里有 Inno 那一节且附的是这个前缀里 Inno 的 license.txt、node\ 和官方包一样、exe、许可证、产物扫描；--strict：有跳过的也算失败
CHECK_ARGS=(--installed "$APP" --strict)
[ ! -f "$WINEPREFIX/drive_c/Inno7/license.txt" ] || CHECK_ARGS+=(--inno-license "$WINEPREFIX/drive_c/Inno7/license.txt")
[ -z "$LINUX_TARBALL" ] || CHECK_ARGS+=(--linux-tarball "$LINUX_TARBALL")
node "$REPO/scripts/package/check-windows.ts" "${CHECK_ARGS[@]}" >"$OUT/3-check-installed.txt" 2>&1
rc=$?
sed 's/^/   | /' "$OUT/3-check-installed.txt" >>"$REPORT"
[ "$rc" -eq 0 ] || sed 's/^/   | /' "$OUT/3-check-installed.txt"
check "装好的目录过了 check-windows.ts --installed --strict（退出码 $rc，输出在 3-check-installed.txt）" test "$rc" -eq 0

say "== 4 用装好的 OpenDots.exe --quit 让另一份退出"
wine "$APPW\\OpenDots.exe" --quit --wait 60
rc=$?
check "--quit 退出码 0（实际 $rc）" test "$rc" -eq 0
check "另一份退出了" tool wait-no-tray 30
if ! kill -0 "$HOLD" 2>/dev/null; then wait "$HOLD"; fi
check "假托盘收到的是 Quit" holdsaw quit
check "假托盘没收到 Open（安装程序没把 --after-install 转给它）" not holdsaw open

say "== 5 已经装了，换个目录装：不装"
setup "$OUT/5-elsewhere.log" "/DIR=$ELSEW"
rc=$?
check "退出码 7（实际 $rc）" test "$rc" -eq 7
check "日志：已经装在原来的目录，先卸载那一份" haslog "$OUT/5-elsewhere.log" "OpenDots 已经装在 $APPW。要换位置，先在 设置→应用 里卸载那一份。"
check "没有建 $ELSEW" test ! -e "$ELSE"

say "== 6 托盘在跑时覆盖升级（7.2 第 1～4 步），删上一版留下的旧文件"
wine "$APPW\\OpenDots.exe" >"$OUT/tray-manual.txt" 2>&1 &
TRAY=$!
check "手动起的托盘起来了" tool wait-tray 60
check "托盘启动时读走了 first-run.json" tool wait-gone "$APPW\\first-run.json" 60
mkdir -p "$APP/app/old-dir" "$APP/node/node_modules/stale" "$APP/licenses"
printf 'stale\n' >"$APP/app/old-stale.mjs"
printf 'stale\n' >"$APP/app/old-dir/x.js"
printf 'stale\n' >"$APP/node/node_modules/stale/x.js"
printf 'stale\n' >"$APP/licenses/stale.txt"
printf '我自己的笔记\n' >"$APP/user-note.txt"
setup "$OUT/6-upgrade.log"
rc=$?
check "升级退出码 0（实际 $rc）" test "$rc" -eq 0
L="$OUT/6-upgrade.log"
check "日志：认出是升级" haslog "$L" "卸载项指向它，OpenDots.exe 也在：升级"
check "日志：先跑了 --quit --only-self" haslog "$L" "OpenDots.exe\" --quit --only-self --wait 60"
check "日志：--quit 退出码 0" haslog "$L" "--quit 退出码 0"
check "日志：记下退出的是这个目录的托盘" haslog "$L" "退出的是这个目录的托盘"
check "托盘日志：--only-self 认出是这一份" grep -qF "正在跑的托盘是这一份" "$LOCAL/OpenDots/tray.log"
if kill -0 "$TRAY" 2>/dev/null; then bad "旧托盘在升级前退出了（进程 $TRAY 还在）"; else wait "$TRAY"; ok "旧托盘在升级前退出了"; fi
check "日志：列进程用 -EncodedCommand" haslog "$L" "-ExecutionPolicy Bypass -EncodedCommand "
check "日志：wine 里列不出进程，照实记下" haslog "$L" "列不出进程："
check "日志：node.exe 改名让路" haslog "$L" "node.exe 改名成 "
check "日志：升级不写 first-run.json" haslog "$L" "升级：不写 first-run.json"
check "升级没写 first-run.json" test ! -e "$APP/first-run.json"
check "日志：[Run] 带 --after-upgrade" haslog "$L" "--after-upgrade"
for f in app/old-stale.mjs app/old-dir node/node_modules/stale licenses/stale.txt; do
  check "删了上一版留下的 $f" test ! -e "$APP/$f"
done
check "日志：照清单删了 4 个旧文件" haslog "$L" "上一版留下、这一版没有的文件：删了 4 个，删不掉 0 个"
check "安装目录最上面一层你自己的文件没动" same "$APP/user-note.txt" '我自己的笔记'
check "新的文件都在" test -f "$APP/app/server.mjs" -a -f "$APP/app/build.json" -a -f "$APP/node/node.exe"
check "桌面上你自己的 OpenDots.lnk 还是没动（上次没选桌面图标）" same "$DESK" 'my own shortcut'
check "升级后的托盘起来了" tool wait-tray 60
node "$HERE/selftest-cases.ts" scan-log "$L" "$APPW" >>"$REPORT" 2>&1
check "日志里的 -EncodedCommand 解开就是 scan-processes.ps1（目录 $APPW）" test "$?" -eq 0

say "== 6b 升级时 odjob.exe 被占着（列进程看不到的那种，比如以管理员身份运行的）：不装，什么都不改，OpenDots 重新打开"
sha256sum "$APP/OpenDots.exe" "$APP/odjob.exe" "$APP/node/node.exe" "$APP/app/server.mjs" >"$OUT/6b-before.txt"
check "占住了 odjob.exe" lockfile "$APPW\\odjob.exe" odjob
setup "$OUT/6b-busy-odjob.log"
rc=$?
L="$OUT/6b-busy-odjob.log"
check "退出码 7（实际 $rc）" test "$rc" -eq 7
check "日志：先让这一份的托盘退了" haslog "$L" "退出的是这个目录的托盘"
check "日志：独占打开 odjob.exe 失败" haslog "$L" "独占打开 $APPW\\odjob.exe 失败"
check "日志：点名 OpenDots 还在运行" haslog "$L" "OpenDots 还在运行（可能是以管理员身份运行的），请从托盘菜单退出后点重试"
check "日志：照实说会重新打开" haslog "$L" "点“取消”就不装新版，OpenDots 会重新打开。"
check "日志：没装成的原因照实写" haslog "$L" "PrepareToInstall failed: 没有装新版：OpenDots 还在运行"
# 原因的最后一行单独是"OpenDots 会重新打开。"（以 #13#10 开头拼中文时 Pascal Script 会把中文折成问号）
check "日志：原因最后一行是“OpenDots 会重新打开。”，中文没变成问号" sh -c 'tr -d "\r" <"$1" | grep -qxE " *OpenDots 会重新打开。"' _ "$L"
check "日志：没给 node.exe 改名" not haslog "$L" "node.exe 改名成 "
check "日志：用 --after-cancel 重新打开" haslog "$L" "没装成：重新打开 OpenDots（\"$APPW\\OpenDots.exe\" --after-cancel）"
check "文件一个没动" sha256sum -c --quiet "$OUT/6b-before.txt"
check "放开 odjob.exe" unlockfile
check "OpenDots 重新起来了" tool wait-tray 60
check "托盘日志：这次是 --after-cancel 起的" traystart "（--after-cancel：安装取消了，重新拉起）"
check "托盘日志：认得 --after-cancel（没有不认识的参数）" not traystart "忽略了不认识的参数"

say "== 6c 升级时内置沙箱 od-sandbox.exe 被占着：拷文件之前拒绝升级"
sha256sum "$APP/OpenDots.exe" "$APP/od-sandbox.exe" "$APP/node/node.exe" "$APP/app/server.mjs" >"$OUT/6c-before.txt"
check "占住了 od-sandbox.exe" lockfile "$APPW\\od-sandbox.exe" sandbox
setup "$OUT/6c-busy-sandbox.log"
rc=$?
L="$OUT/6c-busy-sandbox.log"
check "退出码 7（实际 $rc）" test "$rc" -eq 7
check "日志：独占打开 od-sandbox.exe 失败" haslog "$L" "独占打开 $APPW\\od-sandbox.exe 失败"
check "日志：没给 node.exe 改名" not haslog "$L" "node.exe 改名成 "
check "文件一个没动" sha256sum -c --quiet "$OUT/6c-before.txt"
check "放开 od-sandbox.exe" unlockfile
check "OpenDots 重新起来了" tool wait-tray 60

say "== 7 升级时拷文件拷到一半失败（app\\server.mjs 被占着）：说实话，不删旧文件，不重新打开"
printf 'stale\n' >"$APP/app/stale2.mjs"
sha256sum "$APP/app/server.mjs" >"$OUT/server-before.txt"
check "占住了 app\\server.mjs" lockfile "$APPW\\app\\server.mjs" server
setup "$OUT/7-upgrade-fail.log"
rc=$?
L="$OUT/7-upgrade-fail.log"
check "升级没成功（退出码 $rc）" test "$rc" -ne 0
check "日志：这次没装完，OpenDots 可能不完整" haslog "$L" "这次没装完，OpenDots 现在可能不完整，请重新运行安装程序"
check "日志：没装完就不照清单删旧文件" not haslog "$L" "上一版留下、这一版没有的文件"
check "日志：文件可能不完整，不重新打开" haslog "$L" "文件可能不完整：不重新打开 OpenDots"
check "日志：没有用 --after-cancel 重新打开" not haslog "$L" "没装成：重新打开 OpenDots"
check "托盘没有被拉起来" tool wait-no-tray 10
check "上一版留下的 app\\stale2.mjs 还在（拷文件之前不整目录删）" test -f "$APP/app/stale2.mjs"
check "app\\build.json 还在" test -f "$APP/app/build.json"
check "被占着的 app\\server.mjs 原样" sha256sum -c --quiet "$OUT/server-before.txt"
check "node\\node.exe 在（新的拷进去了，或者改名的改回来了）" test -f "$APP/node/node.exe"
check "放开 app\\server.mjs" unlockfile

say "== 7b 托盘没在跑、OpenDots.exe 被占着：不装，不拉起"
check "占住了 OpenDots.exe" lockfile "$APPW\\OpenDots.exe" tray
setup "$OUT/7b-busy-tray.log"
rc=$?
L="$OUT/7b-busy-tray.log"
check "退出码 7（实际 $rc）" test "$rc" -eq 7
check "日志：独占打开 OpenDots.exe 失败" haslog "$L" "独占打开 $APPW\\OpenDots.exe 失败"
check "日志：托盘原来没在跑，照实说已经装的不变" haslog "$L" "点“取消”就不装新版，已经装的 OpenDots 不变。"
check "日志：没有用 --after-cancel 重新打开" not haslog "$L" "没装成：重新打开 OpenDots"
check "放开 OpenDots.exe" unlockfile
setup "$OUT/7-upgrade-again.log"
rc=$?
check "重新运行安装程序：退出码 0（实际 $rc）" test "$rc" -eq 0
check "这回删了 app\\stale2.mjs" test ! -e "$APP/app/stale2.mjs"
check "升级后的托盘起来了" tool wait-tray 60

say "== 7c 认不出在跑的托盘（--only-self 返回 4）：不让它退，独占打开没拦住就照常装，装完不拉起"
check "让托盘退出" quittray "$APPW"
tool hold >"$OUT/hold.txt" 2>&1 &
HOLD=$!
check "假托盘占住了 Local\\OpenDots.Tray" tool wait-tray 60
setup "$OUT/7c-unknown-tray.log"
rc=$?
L="$OUT/7c-unknown-tray.log"
check "升级退出码 0（实际 $rc）" test "$rc" -eq 0
check "日志：--quit 退出码 4" haslog "$L" "--quit 退出码 4"
check "日志：装完时还有托盘在跑，不拉起这一份" haslog "$L" "装完时会话里还有托盘在跑：不拉起这一份"
check "假托盘没收到 Quit" not holdsaw quit
wine "$APPW\\OpenDots.exe" --quit --wait 60
check "假托盘退出了" tool wait-no-tray 30
if ! kill -0 "$HOLD" 2>/dev/null; then wait "$HOLD"; fi

say "== 7d 另一份 OpenDots 在跑（--only-self 返回 3）：静默升级当作“否”，不让它退，装完不拉起"
mkdir -p "$OTHER"
cp "$APP/OpenDots.exe" "$OTHER/OpenDots.exe"
wine "$OTHERW\\OpenDots.exe" >"$OUT/tray-other.txt" 2>&1 &
OTHERPID=$!
check "另一份起来了" tool wait-tray 60
setup "$OUT/7d-other-tray.log"
rc=$?
L="$OUT/7d-other-tray.log"
check "升级退出码 0（实际 $rc）" test "$rc" -eq 0
check "日志：--quit 退出码 3" haslog "$L" "--quit 退出码 3"
check "日志：认出是另一份" haslog "$L" "会话里在跑的是另一份 OpenDots"
check "日志：静默安装当作“否”" haslog "$L" "静默安装：当作“否”，不退出另一份"
check "日志：装完不拉起这一份" haslog "$L" "装完时会话里还有托盘在跑：不拉起这一份"
check "另一份还在跑" kill -0 "$OTHERPID"
check "托盘日志：--only-self 认出是另一份" grep -qF "正在跑的是另一份 OpenDots（" "$LOCAL/OpenDots/tray.log"
check "让另一份退出" quittray "$OTHERW"
if ! kill -0 "$OTHERPID" 2>/dev/null; then wait "$OTHERPID"; fi
wine "$APPW\\OpenDots.exe" >"$OUT/tray-manual-2.txt" 2>&1 &
check "手动起的托盘起来了" tool wait-tray 60

say "== 8 卸载（7.4）：Run 指向本安装目录（大小写不同），安装目录里有你自己的文件"
printf 'fake rotated log\n' >"$LOCAL/OpenDots/tray.log.1"
printf '1\n' >"$LOCAL/OpenDots/tray-hint-shown"
UPPER="$(printf '%s' "$APPW" | tr '[:lower:]' '[:upper:]')"
wine reg add "$RUN" /v OpenDots /t REG_SZ /d "\"$UPPER\\OpenDots.exe\" --autostart" /f >/dev/null
wine reg add "$APPROVED" /v OpenDots /t REG_BINARY /d 020000000000000000000000 /f >/dev/null
wine reg add "$RUN" /v OpenDotsSmokeOther /t REG_SZ /d '"C:\Other\Thing.exe"' /f >/dev/null
wine reg add "$APPROVED" /v OpenDotsSmokeOther /t REG_BINARY /d 020000000000000000000000 /f >/dev/null
check "托盘日志：启动时清掉了改名留下的 node.exe.old-*" grep -q "清理 node" "$LOCAL/OpenDots/tray.log"
check "node.exe.old-* 已经被托盘删掉" nooldnode "$APP/node"
cp "$LOCAL/OpenDots/tray.log" "$OUT/tray-before-uninstall.log" 2>/dev/null
uninstall "$APPW\\unins000.exe" "$OUT/8-uninstall.log"
rc=$?
settle
check "卸载退出码 0（实际 $rc）" test "$rc" -eq 0
L="$OUT/8-uninstall.log"
check "日志：先让托盘退出" haslog "$L" "OpenDots.exe\" --quit --only-self --wait 60"
check "日志：--quit 在列进程之前" before "$L" "--quit --only-self --wait 60" "列进程："
check "日志：列进程在删自启项之前" before "$L" "列进程：" "删了 HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run 的 OpenDots"
check "日志：删自启项在删文件之前" before "$L" "删了 HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run 的 OpenDots" "Deleting file"
check "托盘退出了" tool wait-no-tray 30
check "Run 的 OpenDots 删了" not regval "$RUN" OpenDots
check "StartupApproved\\Run 的 OpenDots 删了" not regval "$APPROVED" OpenDots
check "Run 里别的值还在" regval "$RUN" OpenDotsSmokeOther
check "StartupApproved\\Run 里别的值还在" regval "$APPROVED" OpenDotsSmokeOther
check "安装目录里只剩你自己的 user-note.txt" test "$(ls -A "$APP" 2>/dev/null)" = "user-note.txt"
check "你自己的文件原样" same "$APP/user-note.txt" '我自己的笔记'
check "开始菜单的快捷方式删了" test ! -e "$MENU"
check "桌面上你自己的 OpenDots.lnk 没动" same "$DESK" 'my own shortcut'
check "卸载项删了" not regkey "HKCU\\$UNKEY"
for f in tray.log tray.log.1 tray-hint-shown; do check "删了 %LOCALAPPDATA%\\OpenDots\\$f" test ! -e "$LOCAL/OpenDots/$f"; done
check "%LOCALAPPDATA%\\OpenDots 空了就删" test ! -e "$LOCAL/OpenDots"
snap >"$OUT/data-after-1.txt"
check "数据目录、配置目录一个字节没动" cmp -s "$OUT/data-before.txt" "$OUT/data-after-1.txt"
check "日志：最后一页写了两个目录" haslog "$L" "要彻底删除，手动删掉这两个目录；删掉主密钥后已保存的密钥再也解不开。"
check "日志：最后一页写了 claude mcp remove" haslog "$L" "claude mcp remove --scope user opendots"
check "日志：最后一页写了实际的数据目录" haslog "$L" "实际的数据目录：C:\\opendots-smoke-no-such-dir\\data"
check "日志：最后一页说有不是 OpenDots 装的文件、没有动" haslog "$L" "安装目录 $APPW 里还有不是 OpenDots 装的文件，没有动。"
check "日志：不列你的文件、不叫你删" not haslog "$L" "user-note.txt"
check "日志：没有 MCP 桥时不说桥还开着" not haslog "$L" "（MCP 桥还开着）"
rm -f "$APP/user-note.txt" "$DESK"
rmdir "$APP"

say "== 9 中文、空格、'、[ ] 的目录；不勾自启、勾桌面图标；Run 指向另一份"
setup "$OUT/9-install-special.log" "/DIR=$APP2W" "/MERGETASKS=!autostart,desktopicon"
rc=$?
L="$OUT/9-install-special.log"
check "安装退出码 0（实际 $rc）" test "$rc" -eq 0
check "装进了 $APP2W" test -f "$APP2/OpenDots.exe"
check "日志：空目录，第一次安装" haslog "$L" "空的或者还不存在：第一次安装"
check "日志：第一次安装、目录里没有 OpenDots，不列进程" haslog "$L" "安装目录里没有 OpenDots，不列进程"
check "日志：first-run.json 写的是 {\"autostart\": false}" haslog "$L" "first-run.json：{\"autostart\": false}"
check "日志：[Run] 带 --after-install" haslog "$L" "--after-install"
check "建了桌面图标" test -f "$DESK"
check "托盘起来了" tool wait-tray 60
check "托盘启动时读走了 first-run.json" tool wait-gone "$APP2W\\first-run.json" 60
setup "$OUT/9-upgrade-special.log" "/MERGETASKS=!desktopicon"
rc=$?
L="$OUT/9-upgrade-special.log"
check "升级退出码 0（实际 $rc）" test "$rc" -eq 0
check "日志：升级沿用上次的目录" haslog "$L" "上一次安装在 $APP2W"
check "日志：上一次选了桌面图标" haslog "$L" "上一次选的任务：desktopicon"
check "这次没选桌面图标：删了上一版建的那个" test ! -e "$DESK"
node "$HERE/selftest-cases.ts" scan-log "$L" "$APP2W" >>"$REPORT" 2>&1
check "日志里的 -EncodedCommand 解开就是 scan-processes.ps1（目录带 ' 和 [ ]）" test "$?" -eq 0
check "升级后的托盘起来了" tool wait-tray 60

say "== 10 卸载项登记的目录里 OpenDots.exe 不见了：当作第一次安装"
check "让托盘退出" quittray "$APP2W"
rm -f "$APP2/OpenDots.exe"
setup "$OUT/10-missing-exe.log" "/DIR=$APP2W" "/TASKS=autostart"
rc=$?
L="$OUT/10-missing-exe.log"
check "安装退出码 0（实际 $rc）" test "$rc" -eq 0
check "日志：上一次的 OpenDots.exe 不在了" haslog "$L" "OpenDots.exe 不在了（当作第一次安装）"
check "日志：是安装版的目录，按第一次安装" haslog "$L" "是安装版的 OpenDots，但不是卸载项登记的、OpenDots.exe 还在的那一份：按第一次安装"
check "日志：写了 first-run.json" haslog "$L" "first-run.json：{\"autostart\": true}"
check "日志：[Run] 带 --after-install" haslog "$L" "--after-install"
check "OpenDots.exe 装回来了" test -f "$APP2/OpenDots.exe"
check "托盘起来了" tool wait-tray 60
check "托盘启动时读走了 first-run.json" tool wait-gone "$APP2W\\first-run.json" 60

say "== 11 卸载：另一份 OpenDots 在跑（--only-self 返回 3，不让它退），Run 指向另一份，data-dir.json 读不出来"
check "让托盘退出" quittray "$APP2W"
wine "$OTHERW\\OpenDots.exe" >"$OUT/tray-other-2.txt" 2>&1 &
OTHERPID=$!
check "另一份起来了" tool wait-tray 60
cp "$ROAM/OpenDots/data-dir.json" "$OUT/data-dir.json.bak"
printf '{"version":1,"dataDir":5}\n' >"$ROAM/OpenDots/data-dir.json"
wine reg add "$RUN" /v OpenDots /t REG_SZ /d '"C:\Other\OpenDots\OpenDots.exe" --autostart' /f >/dev/null
wine reg add "$APPROVED" /v OpenDots /t REG_BINARY /d 030000000000000000000000 /f >/dev/null
uninstall "$APP2W\\unins000.exe" "$OUT/11-uninstall-special.log"
rc=$?
# 另一份还在跑，不能等这个前缀里的 wine 进程都退（settle）：等卸载程序的第二段把日志写完
check "卸载程序走完了（日志写到 Log closed）" tool wait-text "$(zpath "$OUT/11-uninstall-special.log")" "Log closed" 300
cp "$OUT/data-dir.json.bak" "$ROAM/OpenDots/data-dir.json"
L="$OUT/11-uninstall-special.log"
check "卸载退出码 0（实际 $rc）" test "$rc" -eq 0
check "日志：--quit 退出码 3" haslog "$L" "--quit 退出码 3"
check "日志：另一份不让它退，照常卸载" haslog "$L" "卸载：在跑的是另一份 OpenDots，不让它退，照常卸载"
check "另一份还在跑" kill -0 "$OTHERPID"
check "日志：Run 指向别处，不动" haslog "$L" "Run 的 OpenDots 值指向别处"
check "Run 的 OpenDots（另一份的）还在" regval "$RUN" OpenDots
check "StartupApproved\\Run 的 OpenDots（另一份的）还在" regval "$APPROVED" OpenDots
check "日志：读不出 dataDir 时叫你先记下" haslog "$L" "（读不出来）。删配置目录之前先记下 data-dir.json 里的 dataDir"
check "安装目录删干净了" test ! -e "$APP2"
check "让另一份退出" quittray "$OTHERW"
if ! kill -0 "$OTHERPID" 2>/dev/null; then wait "$OTHERPID"; fi
snap >"$OUT/data-after-2.txt"
check "数据目录、配置目录一个字节没动" cmp -s "$OUT/data-before.txt" "$OUT/data-after-2.txt"

say "== 12 收尾"
check "各步的 Inno 日志里，我们写的中文都没变成问号" not grep -qF '???' "$OUT"/[0-9]*.log
for v in OpenDots OpenDotsSmokeOther; do
  wine reg delete "$RUN" /v "$v" /f >/dev/null 2>&1
  wine reg delete "$APPROVED" /v "$v" /f >/dev/null 2>&1
done
# 第 1 步建的两个目录：只删自己写的那几个文件，再删空目录
rm -f "$PROJ/app/server.mjs" "$PROJ/node/node.exe" "$PROJ/README.md" "$ZIPD/OpenDots.exe" "$ZIPD/app/build.json"
rmdir "$PROJ/app" "$PROJ/node" "$PROJ" "$ZIPD/app" "$ZIPD"
wineserver -k
say "PASS $PASSN 条，FAIL $FAILN 条。结果在 $OUT"
say "wine 里验不了、要在 Windows 上验的：PowerShell 的 Get-CimInstance 列进程和 Stop-Process（wine 的 powershell.exe 是空壳），"
say "  所以别的会话里的进程不结束、只有要写要删位置上的进程才挡路、第一遍结束失败也挡路这几条，只在 scan-processes.test.ts 里用 pwsh 和假的进程表跑过；"
say "  MCP 桥开着时给正在跑的 node.exe 改名（W9）、改名失败时的重试和取消、卸载时的重试和跳过（都是对话框），向导各页的样子、"
say "  目录页上拦下不能装的目录（有界面时的 MsgBox），junction、符号链接（reparse point）不进去，Run 值删不掉时不删 StartupApproved；"
say "  以管理员身份运行的托盘（这里用 SmokeTool lock 占住 exe 模拟独占打开失败，用假托盘模拟 --only-self 返回 4），"
say "  以管理员身份运行安装程序时被拦下（有界面时的 MsgBox；wine 没有 UAC 拆分令牌，分不出 Default、Limited，这里只验了 Full 被拦），"
say "  管理员账户双击运行（Limited）、标准用户、关了 UAC（Default）照常装，任务管理器里 OpenDots.exe、node.exe 不是“已提升”；"
say "  ExecAsOriginalUser、runasoriginaluser 以谁的身份拉起 OpenDots；按 ACL 写不进去的目录（C:\\Program Files\\OpenDots，目录页的 MsgBox）。"
[ "$FAILN" -eq 0 ]
