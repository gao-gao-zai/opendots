#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# wine 下的冒烟（m6-spec 11.3）：先 build.sh --test 编出 OpenDots.exe、FakeService.exe，再用 tests/SmokeWine.cs 在 wine 里实跑托盘。
#
# 用法：native/windows/tray/tests/smoke-wine.sh [--out <build.sh 的产物目录>] [--display N] [--only A,B,…]
#   场景：A 手动启动（自动打开、第二个实例、--quit）、B 崩溃 70 后 2 秒重启（--autostart）、C fatal 的中文、D 卡住 30 秒强杀、
#        E 10 分钟内第 4 次崩溃停下、F 版本不一致、G 服务自己以 0 退出、H 坏行和超长行、I 核对式配对的窗口、J 注销（wineboot --end-session）、
#        K 没有托盘时 --quit、L 真的注册表（scratch 前缀里的 HKCU，autostart.query/apply 的四个动作和哨兵）、M first-run.json 和 tray-hint-shown、
#        N 气泡（--after-upgrade 的本地气泡、长标题长正文的 notify，各截一张）、
#        O 起服务前补上 HKCU\Environment 里新加的 Path（审查 5.7）、P --quit --only-self（另一份不退、退出码 3，同一个 exe 退）、
#        Q --after-cancel（不开浏览器、不弹气泡、不记 tray-hint-shown）、R 提权托盘的 Quit 事件打不开（tests/EventSquat.cs 冒充；--only-self 报 4，不带报 1）、
#        S 注销被取消（tests/SessionPoke.cs 发 WM_QUERYENDSESSION、wParam 为 FALSE 的 WM_ENDSESSION：托盘、服务照常在）、
#        T 环境块里有只差大小写的两项（tests/EnvDupLaunch.cs 这样起托盘：服务照常起、只拿到一份）。
#        C、E、F、I 还用 tests/FocusProbe.cs 查弹窗的初始焦点（审查 S2）
# 结果写在 <仓库>/release/wine-smoke/<时间>/（release/ 被忽略）：report.txt、每个场景的安装目录、fake-log.txt、tray.log、截图。
#
# 环境：调用的人先设好 WINEPREFIX、WINEARCH（比如工具链环境文件里的那个 64 位前缀、win64，见 scripts/package/windows/README.md），
# 不用改 HOME、XDG_*：
# 驱动把 DBUS_SESSION_BUS_ADDRESS 指到不存在的套接字，免得 libdbus 自动起 dbus-daemon、往 ~/.dbus 写地址文件。
# 驱动只结束自己起的 Xvfb 和 wine 进程，最后对这个 WINEPREFIX 跑 wineserver -k。
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
OUT="$REPO/release/.stage/tray"
DISPLAY_NUM=97
ONLY=()
while [ $# -gt 0 ]; do
  case "$1" in
    --out) OUT="$2"; shift 2 ;;
    --display) DISPLAY_NUM="$2"; shift 2 ;;
    --only) ONLY=(--only "$2"); shift 2 ;;
    *) echo "smoke-wine.sh：不认识的参数 $1" >&2; exit 2 ;;
  esac
done
: "${WINEPREFIX:?先设 WINEPREFIX}"
for f in OpenDots.exe FakeService.exe; do
  [ -f "$OUT/$f" ] || { echo "smoke-wine.sh：没有 $OUT/$f，先跑 build.sh --test" >&2; exit 1; }
done
RUN="$REPO/release/wine-smoke/$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$RUN"
mcs -sdk:4.8 -langversion:5 -nologo -warn:4 -warnaserror+ -codepage:utf8 -r:System.dll -target:exe -out:"$OUT/SmokeWine.exe" \
  "$HERE/tests/SmokeWine.cs" "$HERE/src/InstallLayout.cs" "$HERE/src/Json.cs"
mcs -sdk:4.8 -langversion:5 -nologo -warn:4 -warnaserror+ -codepage:utf8 -target:exe -out:"$OUT/FocusProbe.exe" "$HERE/tests/FocusProbe.cs"
mcs -sdk:4.8 -langversion:5 -nologo -warn:4 -warnaserror+ -codepage:utf8 -target:winexe -out:"$OUT/EventSquat.exe" "$HERE/tests/EventSquat.cs"
mcs -sdk:4.8 -langversion:5 -nologo -warn:4 -warnaserror+ -codepage:utf8 -target:exe -out:"$OUT/SessionPoke.exe" "$HERE/tests/SessionPoke.cs"
mcs -sdk:4.8 -langversion:5 -nologo -warn:4 -warnaserror+ -codepage:utf8 -target:winexe -out:"$OUT/EnvDupLaunch.exe" "$HERE/tests/EnvDupLaunch.cs"
set +e
mono "$OUT/SmokeWine.exe" --tray "$OUT/OpenDots.exe" --fake "$OUT/FakeService.exe" --run "$RUN" --display "$DISPLAY_NUM" --probe "$OUT/FocusProbe.exe" --squat "$OUT/EventSquat.exe" \
  --poke "$OUT/SessionPoke.exe" --envdup "$OUT/EnvDupLaunch.exe" "${ONLY[@]}"
rc=$?
set -e
# 截图转成 PNG（只用 python3 的标准库）
for x in "$RUN"/*/*.xwd; do
  [ -e "$x" ] || continue
  python3 -I "$HERE/tests/xwd2png.py" "$x" "${x%.xwd}.png" && rm -f -- "$x"
done
echo "结果在 $RUN"
exit $rc
