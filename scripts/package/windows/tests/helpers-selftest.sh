#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# helpers.iss 的自测：在 wine 里用 ISCC 编 tests/helpers-selftest.iss，跑它算一遍 selftest-cases.ts 写的用例，
# 再由 selftest-cases.ts 对照（PsQuote、Base64、Unesc、ExtractRunExe、-EncodedCommand、NormPath、SamePath、HasTask、JsonStringField，
# 还有 ProbeWritable、TokenElevationKind：期望值照 wine 前缀写死）。
#
# 用法：scripts/package/windows/tests/helpers-selftest.sh [--out <结果目录>]
#   结果默认写在 <仓库>/release/wine-helpers-selftest/<时间>/（release/ 被忽略）：in.txt、out.txt、log.txt、report.txt。
# 环境：调用的人先设好 WINEPREFIX、WINEARCH=win64；前缀里要有 C:\Inno7\ISCC.exe，还要有
#   C:\windows\syswow64\kernel32.dll（空文件就行，说明见 smoke-wine.sh 开头）。自测程序什么都不装（InitializeSetup 返回 False）。
# 最后对这个 WINEPREFIX 跑 wineserver -k。
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../../.." && pwd)"
OUT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --out) OUT="$2"; shift 2 ;;
    *) echo "helpers-selftest.sh：不认识的参数 $1" >&2; exit 2 ;;
  esac
done
: "${WINEPREFIX:?先设 WINEPREFIX}"
[ -f "$WINEPREFIX/drive_c/Inno7/ISCC.exe" ] || { echo "helpers-selftest.sh：前缀里没有 C:\\Inno7\\ISCC.exe" >&2; exit 2; }
[ -f "$WINEPREFIX/drive_c/windows/syswow64/kernel32.dll" ] || { echo "helpers-selftest.sh：前缀里没有 C:\\windows\\syswow64\\kernel32.dll，见 smoke-wine.sh 开头的说明" >&2; exit 2; }
OUT="${OUT:-$REPO/release/wine-helpers-selftest/$(date -u +%Y%m%dT%H%M%SZ)}"
mkdir -p "$OUT"
zpath() { printf 'Z:%s' "${1//\//\\}"; }
node "$HERE/selftest-cases.ts" write "$OUT/in.txt" || exit 1
wine 'C:\Inno7\ISCC.exe' /Q "/O$(zpath "$OUT")" /Fhelpers-selftest "$(zpath "$HERE/helpers-selftest.iss")"
rc=$?
if [ "$rc" -ne 0 ]; then
  echo "helpers-selftest.sh：ISCC 退出码 $rc" >&2
  wineserver -k
  exit 1
fi
rm -f "$OUT/out.txt"
wine "$(zpath "$OUT/helpers-selftest.exe")" /VERYSILENT /SUPPRESSMSGBOXES "/LOG=$(zpath "$OUT/log.txt")" "/in=$(zpath "$OUT/in.txt")" "/out=$(zpath "$OUT/out.txt")"
wineserver -k
[ -f "$OUT/out.txt" ] || { echo "helpers-selftest.sh：自测程序没写出 out.txt，见 $OUT/log.txt" >&2; exit 1; }
node "$HERE/selftest-cases.ts" check "$OUT/in.txt" "$OUT/out.txt" | tee "$OUT/report.txt"
exit "${PIPESTATUS[0]}"
