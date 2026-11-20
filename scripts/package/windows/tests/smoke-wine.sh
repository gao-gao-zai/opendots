#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# 在 wine 里实跑 opendots.iss 编出来的安装程序：第一次安装、覆盖升级、卸载，再换一个带中文、空格、'、[ ] 的目录走一遍
# （m6-spec 7.1～7.4、6.4、11.2）。Windows 上才能验的部分（PowerShell 列进程、结束进程、给正在跑的 node.exe 改名）见文末。
#
# 用法：scripts/package/windows/tests/smoke-wine.sh --setup <OpenDots-*-setup-win-x64.exe> [--out <结果目录>]
#   结果默认写在 <仓库>/release/wine-installer-smoke/<时间>/（release/ 被忽略）：report.txt、各步的 Inno 日志、托盘日志。
#
# 环境：调用的人先设好 WINEPREFIX、WINEARCH=win64（WINEDEBUG=-all 省得刷屏）。
#   - 用一份可以弄脏的前缀：脚本往里装 OpenDots、写 HKCU 的 Run 和 StartupApproved\Run。不要拿共用的前缀跑。
#   - 前缀里要有 C:\windows\syswow64\kernel32.dll（空文件就行）。Inno 7 的 64 位安装程序启动时看它判断系统支持 WOW64，
#     只有 64 位的 wine 前缀里没有，安装程序报 "This program does not support the version of Windows" 退出。真的 x64 Windows 都有。
#     脚本不替你建。
#   - 前缀里还不能有装好的 OpenDots（%LOCALAPPDATA%\Programs\OpenDots）。
#   - 托盘起的服务：脚本先放一个指向不存在目录的 %APPDATA%\OpenDots\data-dir.json，服务在起 HTTP 之前就以 fatal 退出；
#     另设 OPENDOTS_PORT=0，不碰 7787。
# 只结束自己起的 wine 进程（经安装程序、--quit）；最后对这个 WINEPREFIX 跑 wineserver -k。
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../../.." && pwd)"
SETUP=""
OUT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --setup) SETUP="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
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

WUSER="$(id -un)"
U="$WINEPREFIX/drive_c/users/$WUSER"
LOCAL="$U/AppData/Local"
ROAM="$U/AppData/Roaming"
APP="$LOCAL/Programs/OpenDots"
APPW="C:\\users\\$WUSER\\AppData\\Local\\Programs\\OpenDots"
NAME2="张 三's [x] 目录"
APP2="$U/$NAME2/OpenDots"
APP2W="C:\\users\\$WUSER\\$NAME2\\OpenDots"
MENU="$ROAM/Microsoft/Windows/Start Menu/Programs/OpenDots.lnk"
DESK="$U/Desktop/OpenDots.lnk"
RUN='HKCU\Software\Microsoft\Windows\CurrentVersion\Run'
APPROVED='HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run'
UNKEY='Software\Microsoft\Windows\CurrentVersion\Uninstall\{483C156A-77A7-4A0C-95D8-7710E49CF4C8}_is1'
[ ! -e "$APP" ] || { echo "smoke-wine.sh：前缀里已经装了 OpenDots（$APP），换一份干净的前缀" >&2; exit 2; }
[ ! -e "$APP2" ] || { echo "smoke-wine.sh：$APP2 已经在了，换一份干净的前缀" >&2; exit 2; }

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
snap() { find "$U/.opendots" "$ROAM/OpenDots" -type f -print0 | sort -z | xargs -0 sha256sum; }
tool() { wine "$(zpath "$OUT/SmokeTool.exe")" "$@"; }
# 假托盘打印过这一行没有（它在 wine 里按 Windows 的习惯写 CRLF）
holdsaw() { tr -d '\r' <"$OUT/hold.txt" | grep -qx -- "$1"; }
setup() { local log="$1"; shift; wine "$SETUPW" /VERYSILENT /SUPPRESSMSGBOXES "/LOG=$(zpath "$log")" "$@"; }
uninstall() { local exe="$1" log="$2"; wine "$exe" /VERYSILENT /SUPPRESSMSGBOXES "/LOG=$(zpath "$log")"; }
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

say "== 1 第一次安装，另一份 OpenDots 在跑（7.2 第 0 步；静默安装默认选否）"
tool hold >"$OUT/hold.txt" 2>&1 &
HOLD=$!
check "假托盘占住了 Local\\OpenDots.Tray" tool wait-tray 60
setup "$OUT/1-install.log"
rc=$?
check "安装程序退出码 0（实际 $rc）" test "$rc" -eq 0
L="$OUT/1-install.log"
check "日志：第一次安装，问过要不要退出另一份" haslog "$L" "第一次安装，会话里已经有托盘在跑（Local\\OpenDots.Tray）"
check "日志：静默时按否处理" haslog "$L" "不退出另一份（你选了否，或者静默安装）"
check "日志：第一次安装不列进程" haslog "$L" "安装目录里没有 OpenDots，不列进程"
check "日志：装完不拉起这一份" haslog "$L" "装完时会话里还有托盘在跑：不拉起这一份"
check "日志：没有跑 [Run]（--after-install 没有转给另一份）" not haslog "$L" "--after-install"
for f in OpenDots.exe odjob.exe node/node.exe app/server.mjs app/opendots-mcp.mjs app/build.json unins000.exe unins000.dat; do
  check "装好了 $f" test -f "$APP/$f"
done
check "app/build.json 的 channel 是 installer" grep -q '"channel": *"installer"' "$APP/app/build.json"
check "first-run.json 恰好是 {\"autostart\": true}（默认勾上，UTF-8 不带 BOM）" bytes "$APP/first-run.json" '{"autostart": true}'
check "开始菜单有 OpenDots.lnk" test -f "$MENU"
check "桌面图标默认不建" test ! -e "$DESK"
check "卸载项在 HKCU（$UNKEY）" regkey "HKCU\\$UNKEY"
check "卸载项不在 HKLM" not regkey "HKLM\\$UNKEY"
check "安装程序没写 Run 键" not regval "$RUN" OpenDots

say "== 2 用装好的 OpenDots.exe --quit 让另一份退出"
wine "$APPW\\OpenDots.exe" --quit --wait 60
rc=$?
check "--quit 退出码 0（实际 $rc）" test "$rc" -eq 0
check "另一份退出了" tool wait-no-tray 30
if ! kill -0 "$HOLD" 2>/dev/null; then wait "$HOLD"; fi
check "假托盘收到的是 Quit" holdsaw quit
check "假托盘没收到 Open（安装程序没把 --after-install 转给它）" not holdsaw open

say "== 3 托盘在跑时覆盖升级（7.2 第 1～4 步）"
wine "$APPW\\OpenDots.exe" >"$OUT/tray-manual.txt" 2>&1 &
TRAY=$!
check "手动起的托盘起来了" tool wait-tray 60
FR_BEFORE="$(stat -c '%Y %s' "$APP/first-run.json" 2>/dev/null)"
setup "$OUT/2-upgrade.log"
rc=$?
check "升级退出码 0（实际 $rc）" test "$rc" -eq 0
L="$OUT/2-upgrade.log"
check "日志：认出是升级" haslog "$L" "OpenDots.exe 还在：升级"
check "日志：先跑了 --quit" haslog "$L" "OpenDots.exe\" --quit --wait 60"
check "日志：--quit 退出码 0" haslog "$L" "--quit 退出码 0"
if kill -0 "$TRAY" 2>/dev/null; then bad "旧托盘在升级前退出了（进程 $TRAY 还在）"; else wait "$TRAY"; ok "旧托盘在升级前退出了"; fi
check "日志：列进程用 -EncodedCommand" haslog "$L" "-ExecutionPolicy Bypass -EncodedCommand "
check "日志：wine 里列不出进程，照实记下" haslog "$L" "列不出进程："
check "日志：node.exe 改名让路" haslog "$L" "node.exe 改名成 "
check "日志：升级不写 first-run.json" haslog "$L" "升级：不写 first-run.json"
check "first-run.json 没被改写" test "$(stat -c '%Y %s' "$APP/first-run.json" 2>/dev/null)" = "$FR_BEFORE"
check "日志：[Run] 带 --after-upgrade" haslog "$L" "--after-upgrade"
check "升级后的托盘起来了" tool wait-tray 60
check "新的 node.exe 在" test -f "$APP/node/node.exe"
node "$HERE/selftest-cases.ts" scan-log "$L" "$APPW" >>"$REPORT" 2>&1
check "日志里的 -EncodedCommand 解开就是 scan-processes.ps1（目录 $APPW）" test "$?" -eq 0

say "== 4 卸载（7.4）：Run 指向本安装目录（大小写不同）"
printf 'fake rotated log\n' >"$LOCAL/OpenDots/tray.log.1"
printf '1\n' >"$LOCAL/OpenDots/tray-hint-shown"
UPPER="$(printf '%s' "$APPW" | tr '[:lower:]' '[:upper:]')"
wine reg add "$RUN" /v OpenDots /t REG_SZ /d "\"$UPPER\\OpenDots.exe\" --autostart" /f >/dev/null
wine reg add "$APPROVED" /v OpenDots /t REG_BINARY /d 020000000000000000000000 /f >/dev/null
wine reg add "$RUN" /v OpenDotsSmokeOther /t REG_SZ /d '"C:\Other\Thing.exe"' /f >/dev/null
wine reg add "$APPROVED" /v OpenDotsSmokeOther /t REG_BINARY /d 020000000000000000000000 /f >/dev/null
check "托盘日志：启动时清掉了改名留下的 node.exe.old-*" grep -q "清理 node" "$LOCAL/OpenDots/tray.log"
check "node.exe.old-* 已经被托盘删掉" test -z "$(find "$APP/node" -maxdepth 1 -name 'node.exe.old-*' -print -quit)"
cp "$LOCAL/OpenDots/tray.log" "$OUT/tray-before-uninstall.log" 2>/dev/null
uninstall "$APPW\\unins000.exe" "$OUT/3-uninstall.log"
rc=$?
settle
check "卸载退出码 0（实际 $rc）" test "$rc" -eq 0
L="$OUT/3-uninstall.log"
check "日志：先让托盘退出" haslog "$L" "OpenDots.exe\" --quit --wait 60"
check "日志：--quit 在列进程之前" before "$L" "--quit --wait 60" "列进程："
check "日志：列进程在删自启项之前" before "$L" "列进程：" "删了 HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run 的 OpenDots"
check "日志：删自启项在删文件之前" before "$L" "删了 HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run 的 OpenDots" "Deleting file"
check "托盘退出了" tool wait-no-tray 30
check "Run 的 OpenDots 删了" not regval "$RUN" OpenDots
check "StartupApproved\\Run 的 OpenDots 删了" not regval "$APPROVED" OpenDots
check "Run 里别的值还在" regval "$RUN" OpenDotsSmokeOther
check "StartupApproved\\Run 里别的值还在" regval "$APPROVED" OpenDotsSmokeOther
check "安装目录删干净了" test ! -e "$APP"
check "开始菜单的快捷方式删了" test ! -e "$MENU"
check "卸载项删了" not regkey "HKCU\\$UNKEY"
for f in tray.log tray.log.1 tray-hint-shown; do check "删了 %LOCALAPPDATA%\\OpenDots\\$f" test ! -e "$LOCAL/OpenDots/$f"; done
check "%LOCALAPPDATA%\\OpenDots 空了就删" test ! -e "$LOCAL/OpenDots"
snap >"$OUT/data-after-1.txt"
check "数据目录、配置目录一个字节没动" cmp -s "$OUT/data-before.txt" "$OUT/data-after-1.txt"
check "日志：最后一页写了两个目录" haslog "$L" "要彻底删除，手动删掉这两个目录；删掉主密钥后已保存的密钥再也解不开。"
check "日志：最后一页写了 claude mcp remove" haslog "$L" "claude mcp remove --scope user opendots"
check "日志：最后一页提到搬过的数据目录" haslog "$L" "数据目录搬过：实际位置写在"

say "== 5 中文、空格、'、[ ] 的目录；不勾自启；Run 指向另一份"
setup "$OUT/4-install-special.log" "/DIR=$APP2W" "/MERGETASKS=!autostart"
rc=$?
check "安装退出码 0（实际 $rc）" test "$rc" -eq 0
check "装进了 $APP2W" test -f "$APP2/OpenDots.exe"
check "first-run.json 恰好是 {\"autostart\": false}" bytes "$APP2/first-run.json" '{"autostart": false}'
check "日志：[Run] 带 --after-install" haslog "$OUT/4-install-special.log" "--after-install"
check "托盘起来了" tool wait-tray 60
setup "$OUT/5-upgrade-special.log"
rc=$?
check "升级退出码 0（实际 $rc）" test "$rc" -eq 0
check "日志：升级沿用上次的目录" haslog "$OUT/5-upgrade-special.log" "上一次安装在 $APP2W"
node "$HERE/selftest-cases.ts" scan-log "$OUT/5-upgrade-special.log" "$APP2W" >>"$REPORT" 2>&1
check "日志里的 -EncodedCommand 解开就是 scan-processes.ps1（目录带 ' 和 [ ]）" test "$?" -eq 0
check "升级后的托盘起来了" tool wait-tray 60
wine reg add "$RUN" /v OpenDots /t REG_SZ /d '"C:\Other\OpenDots\OpenDots.exe" --autostart' /f >/dev/null
wine reg add "$APPROVED" /v OpenDots /t REG_BINARY /d 030000000000000000000000 /f >/dev/null
uninstall "$APP2W\\unins000.exe" "$OUT/6-uninstall-special.log"
rc=$?
settle
check "卸载退出码 0（实际 $rc）" test "$rc" -eq 0
check "日志：Run 指向别处，不动" haslog "$OUT/6-uninstall-special.log" "Run 的 OpenDots 值指向别处"
check "Run 的 OpenDots（另一份的）还在" regval "$RUN" OpenDots
check "StartupApproved\\Run 的 OpenDots（另一份的）还在" regval "$APPROVED" OpenDots
check "安装目录删干净了" test ! -e "$APP2"
snap >"$OUT/data-after-2.txt"
check "数据目录、配置目录一个字节没动" cmp -s "$OUT/data-before.txt" "$OUT/data-after-2.txt"

say "== 6 收尾"
for v in OpenDots OpenDotsSmokeOther; do
  wine reg delete "$RUN" /v "$v" /f >/dev/null 2>&1
  wine reg delete "$APPROVED" /v "$v" /f >/dev/null 2>&1
done
wineserver -k
say "PASS $PASSN 条，FAIL $FAILN 条。结果在 $OUT"
say "wine 里验不了、要在 Windows 上验的：PowerShell 的 Get-CimInstance 列进程和 Stop-Process（wine 的 powershell.exe 是空壳），"
say "  MCP 桥开着时给正在跑的 node.exe 改名（W9）、改名失败时的重试和取消、卸载时的重试和跳过（都是对话框），向导各页的样子。"
[ "$FAILN" -eq 0 ]
