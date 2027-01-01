#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# 编 OpenDots.exe（托盘和启动器，m6-spec 5.1），顺带做 PE 头、引用表的检查；--test 时再编、跑 TrayCore 等的单测。
#
# 用法：native/windows/tray/build.sh [--out <目录>] [--version <X.Y.Z>] [--commit <commit>] [--test]
#   --out      产物目录，默认 <仓库>/release/.stage/tray（release/ 被 .gitignore 忽略）
#   --version  版本号，默认读 packages/server/src/version.ts 的 VERSION（第 3.4 节：唯一来源）；也可以用环境变量 OPENDOTS_VERSION
#   --commit   commit，默认 git rev-parse --short=12 HEAD；也可以用环境变量 OPENDOTS_COMMIT
#   --test     另编 TrayTests.exe、FakeService.exe（假服务），在 mono 上跑单测（顺带和 packages/contracts/src/control.ts 对照常量、类型名、枚举）
#
# 产物（都在 --out 下）：
#   OpenDots.exe       托盘，GUI 子系统（PE Subsystem 2），带图标、版本信息、清单
#   OpenDots.ico       同一份图标（给 Inno 的 SetupIconFile、快捷方式用）
#   obj/               中间文件（BuildInfo.cs、OpenDots.res、构建工具）
#   TrayTests.exe、FakeService.exe（--test 时）
#
# 依赖：mono 的 mcs、mono、monodis（Ubuntu 的 mono-devel）。不联网。
# 不用改 HOME、XDG_*：mono 只在用到注册表等功能时才往 ~/.mono 写，单测不碰真注册表（AutostartRegistry.cs、EnvironmentRegistry.cs 不编进单测，见下面的 PURE）。
#
# 为什么这样编（A 块的构建脚本照这里调用或照抄）：
#   - 一律带 -sdk:4.8：默认对照的是 mono 自己的程序集，.NET Framework 4.8 没有的接口（比如 ProcessStartInfo.StandardInputEncoding）
#     也编得过，到 Windows 上才报 MissingMethodException（m6-checks F6）。-sdk:4.8 对照 /usr/lib/mono/4.8-api 的参考程序集。
#   - 一律带 -langversion:5：Windows 上的退路 build-windows.ps1 用 .NET Framework 自带的 csc.exe，只认 C# 5（spec 3.2 第 5 步）。
#   - -target:winexe：GUI 子系统，不然一启动就弹控制台。编完用 tools/PeCheck.cs 读 PE 头断言子系统是 2。
#   - 图标、版本信息、清单由 tools/ResGen.cs 写成一个 .res，用 -win32res 嵌进去（mcs 没有 -win32manifest）。
#     Windows 上用 csc 编时同样可以 /win32res:OpenDots.res。
#   - 引用只许 .NET Framework 自带的 mscorlib、System、System.Core（HashSet）、System.Drawing、System.Windows.Forms：
#     monodis --assemblyref 检查，版本都得是 4.0.0.0。
#   - 产物不是逐字节可复现的：mcs 每次写新的 MVID 和时间戳（m6-checks F6）。图标和 .res 是可复现的。
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
OUT="$REPO/release/.stage/tray"
VERSION="${OPENDOTS_VERSION:-}"
COMMIT="${OPENDOTS_COMMIT:-}"
RUN_TESTS=0

while [ $# -gt 0 ]; do
  case "$1" in
    --out) OUT="$2"; shift 2 ;;
    --version) VERSION="$2"; shift 2 ;;
    --commit) COMMIT="$2"; shift 2 ;;
    --test) RUN_TESTS=1; shift ;;
    *) echo "build.sh：不认识的参数 $1" >&2; exit 2 ;;
  esac
done

if [ -z "$VERSION" ]; then
  VERSION="$(sed -n 's/^export const VERSION = "\([^"]*\)";.*$/\1/p' "$REPO/packages/server/src/version.ts")"
fi
if [ -z "$VERSION" ]; then echo "build.sh：读不到版本号（packages/server/src/version.ts）" >&2; exit 1; fi
if ! printf '%s' "$VERSION" | grep -Eq '^[0-9]+(\.[0-9]+){0,3}([-+][0-9A-Za-z.+-]+)?$'; then
  echo "build.sh：版本号不对：$VERSION" >&2; exit 1
fi
if [ -z "$COMMIT" ]; then COMMIT="$(git -C "$REPO" rev-parse --short=12 HEAD 2>/dev/null || echo unknown)"; fi
if ! printf '%s' "$COMMIT" | grep -Eq '^[0-9A-Za-z._-]{1,64}$'; then echo "build.sh：commit 不对：$COMMIT" >&2; exit 1; fi

for tool in mcs mono monodis; do
  command -v "$tool" >/dev/null || { echo "build.sh：没有 $tool（装 mono-devel）" >&2; exit 1; }
done

mkdir -p "$OUT/obj"
OBJ="$OUT/obj"
# 4 段的数字版本（AssemblyVersion 只认数字）
NUMVER="$(printf '%s' "$VERSION" | sed 's/[-+].*$//')"
while [ "$(printf '%s' "$NUMVER" | tr -cd '.' | wc -c)" -lt 3 ]; do NUMVER="$NUMVER.0"; done

MCS=(mcs -sdk:4.8 -langversion:5 -nologo -optimize+ -warn:4 -warnaserror+ -nowarn:1591 -codepage:utf8 -pathmap:"$HERE"=tray)

cat >"$OBJ/BuildInfo.cs" <<EOF
// 由 native/windows/tray/build.sh 生成，不要手改。
using System.Reflection;
using System.Runtime.Versioning;
[assembly: AssemblyTitle("OpenDots")]
[assembly: AssemblyDescription("OpenDots 的托盘和启动器")]
[assembly: AssemblyCompany("OpenDots")]
[assembly: AssemblyProduct("OpenDots")]
[assembly: AssemblyCopyright("Copyright (C) 2026 gao-gao-zai (GPL-3.0-or-later)")]
[assembly: AssemblyVersion("$NUMVER")]
[assembly: AssemblyFileVersion("$NUMVER")]
[assembly: AssemblyInformationalVersion("$VERSION+$COMMIT")]
[assembly: TargetFramework(".NETFramework,Version=v4.8", FrameworkDisplayName = ".NET Framework 4.8")]
static class BuildInfo {
  public const string Version = "$VERSION";
  public const string Commit = "$COMMIT";
}
EOF

# 列表都逐个写出文件（不用数组套数组）：scripts/package/lib/tray-build.test.ts 从这里的原文读出列表，和 Windows 上的退路
# scripts/package/build-windows.ps1 比对。
# SRC 必须正好是 src/*.cs 的全部（ps1 编托盘时取 src\*.cs）
SRC=(
  "$HERE/src/Json.cs" "$HERE/src/Protocol.cs" "$HERE/src/TrayCore.cs" "$HERE/src/TrayView.cs" "$HERE/src/Autostart.cs" "$HERE/src/Balloons.cs"
  "$HERE/src/LineSplitter.cs" "$HERE/src/FirstRun.cs" "$HERE/src/PathRefresh.cs" "$HERE/src/CodexDesktop.cs"
  "$HERE/src/TrayLog.cs" "$HERE/src/InstallLayout.cs" "$HERE/src/TrayArgs.cs" "$HERE/src/IconArt.cs"
  "$HERE/src/ServiceHost.cs" "$HERE/src/SingleInstance.cs" "$HERE/src/Native.cs"
  "$HERE/src/AutostartRegistry.cs" "$HERE/src/EnvironmentRegistry.cs" "$HERE/src/Dialogs.cs" "$HERE/src/TrayApp.cs" "$HERE/src/Program.cs"
)
# 不引用 WinForms 的那几个（单测、假服务用）。
# AutostartRegistry.cs、EnvironmentRegistry.cs（真的注册表）故意不在这里：mono 在 Linux 上会把注册表模拟写到 ~/.mono，单测只用内存里的假实现
PURE=(
  "$HERE/src/Json.cs" "$HERE/src/Protocol.cs" "$HERE/src/TrayCore.cs" "$HERE/src/TrayView.cs" "$HERE/src/Autostart.cs" "$HERE/src/Balloons.cs"
  "$HERE/src/LineSplitter.cs" "$HERE/src/FirstRun.cs" "$HERE/src/PathRefresh.cs" "$HERE/src/CodexDesktop.cs"
  "$HERE/src/TrayLog.cs" "$HERE/src/InstallLayout.cs" "$HERE/src/TrayArgs.cs" "$HERE/src/IconArt.cs"
  "$HERE/src/ServiceHost.cs" "$HERE/src/SingleInstance.cs"
)

echo "== 版本 $VERSION（$NUMVER），commit $COMMIT，输出 $OUT"

# 1. 资源：图标、版本信息、清单。ResGen 要编 TrayCore 和它用到的纯逻辑（TrayCore、TrayView、Protocol、Json、Autostart、Balloons）。
#    改了这一步的文件列表，照着改 scripts/package/build-windows.ps1 的 $resGenSources，scripts/package/lib/tray-build.test.ts 对照两边
"${MCS[@]}" -target:exe -out:"$OBJ/ResGen.exe" -r:System.dll "$HERE/tools/ResGen.cs" "$HERE/src/IconArt.cs" "$HERE/src/TrayView.cs" \
  "$HERE/src/TrayCore.cs" "$HERE/src/Protocol.cs" "$HERE/src/Json.cs" "$HERE/src/Autostart.cs" "$HERE/src/Balloons.cs"
mono "$OBJ/ResGen.exe" --version "$VERSION" --commit "$COMMIT" --manifest "$HERE/app.manifest" \
  --out "$OBJ/OpenDots.res" --ico "$OUT/OpenDots.ico"

# 2. 托盘
"${MCS[@]}" -target:winexe -platform:anycpu -out:"$OUT/OpenDots.exe" -win32res:"$OBJ/OpenDots.res" \
  -r:System.dll -r:System.Drawing.dll -r:System.Windows.Forms.dll \
  "${SRC[@]}" "$OBJ/BuildInfo.cs"

# 3. 检查：PE 子系统是 2（GUI）、有图标/版本/清单资源；引用只有 .NET Framework 自带的程序集
"${MCS[@]}" -target:exe -out:"$OBJ/PeCheck.exe" "$HERE/tools/PeCheck.cs"
mono "$OBJ/PeCheck.exe" "$OUT/OpenDots.exe" --subsystem 2 --resources 3,14,16,24
REFS="$(monodis --assemblyref "$OUT/OpenDots.exe" | sed -n 's/^[[:space:]]*Name=\(.*\)$/\1/p' | sort | tr '\n' ' ')"
echo "引用：$REFS"
for r in $REFS; do
  case "$r" in
    mscorlib|System|System.Core|System.Drawing|System.Windows.Forms) ;;
    *) echo "build.sh：引用了不该引用的程序集 $r" >&2; exit 1 ;;
  esac
done
monodis --assemblyref "$OUT/OpenDots.exe" | grep -E 'Version=' | sort -u | while read -r line; do
  case "$line" in *"Version=4.0.0.0"*|*"Version=2.0.0.0"*) ;; *) echo "build.sh：程序集版本不对：$line" >&2; exit 1 ;; esac
done
echo "OpenDots.exe：$(stat -c %s "$OUT/OpenDots.exe") 字节"

# 4. 单测（--test）
if [ "$RUN_TESTS" = 1 ]; then
  "${MCS[@]}" -target:exe -out:"$OUT/FakeService.exe" "$HERE/tests/FakeService.cs" "$HERE/src/Json.cs"
  "${MCS[@]}" -target:exe -out:"$OUT/TrayTests.exe" -r:System.dll "$HERE/tests/TrayTests.cs" "${PURE[@]}"
  mono "$OUT/TrayTests.exe" "$OUT/FakeService.exe" "$REPO/packages/contracts/src/control.ts" "$HERE/src"
fi
