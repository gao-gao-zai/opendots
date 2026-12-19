# SPDX-License-Identifier: GPL-3.0-or-later
# 文件带 UTF-8 BOM：Windows PowerShell 5.1 读没有 BOM 的脚本时按系统代码页解，中文会乱、引号会错位。
# OpenDots 在 Windows 上出包的退路（m6-spec 3.3）：Linux 构建机（mono、wine 加 Inno）用不了的时候，
# 或者以后上 GitHub Actions（windows-latest）时用。和 Linux 上的 scripts/package/build.ts 只差两处：
#   - 三个 exe 用 .NET Framework 自带的编译器 csc.exe 编（只认 C# 5，3.2 第 5 步），不用 mono：
#       odjob.exe     csc /target:exe，参数 $odjobCscFlags 和服务在 Windows 上现编 odjob 的一样（S/process/windows.ts 的 ODJOB_CSC_FLAGS，
#                     单测对照），源码是 emit-csharp.ts 写出的 odjob.cs（ODJOB_SOURCE 原样）。原来用 Add-Type，路径里有 [ 或 ]
#                     时 -OutputAssembly 直接报错（审查 add-type-path-wildcard）。
#       od-sandbox.exe 内置 Agent 的沙箱启动器，和开发版 provider 使用相同源码、参数及 Framework 引用。
#       OpenDots.exe  照 native/windows/tray/build.sh 的三步，直接调 csc.exe（为什么不用 Add-Type 见下面"托盘"一节）：
#                     1 编 tools/ResGen.cs 并跑它，写出 OpenDots.res（图标、版本信息、清单）和 OpenDots.ico；
#                     2 /target:winexe /win32res:OpenDots.res 编 src\*.cs 加 BuildInfo.cs；
#                     3 编 tools/PeCheck.cs 查 PE 子系统和资源，再查引用表。
#                     BuildInfo.cs 由 emit-csharp.ts 写，和 build.sh 生成的逐字节一样（版本号、4 段数字版本、commit 前 12 位）。
#   - Inno 直接跑本机装的 ISCC.exe，不经 wine。
# 其余（Node 下载校验、tsdown、产物扫描、网页、组装、许可证、源码包、自检、zip、安装程序、SHA256SUMS.txt）都交给 build.ts
# （带 --prebuilt-exe、--iscc、--skip-install）；build.ts 照样查三个 exe 的 PE 子系统（托盘 2、odjob 和沙箱 3）。
#
# 这台 Linux 开发机上测不了这个脚本，只有 scripts/package/lib/tray-build.test.ts 对照 build.sh 查列表和参数；
# 第一次在 Windows 上跑时对照 build.sh 和 build.ts 的输出看一遍。
#
# 前置条件：
#   - Windows 10 1803 以上或 Windows 11，x64，带 .NET Framework 4.8（系统自带）；
#     用 Windows PowerShell 5.1 跑（不是 PowerShell 7：查引用表用的 Assembly.ReflectionOnlyLoad 只有 .NET Framework 有）。
#   - Node 24.15 以上、pnpm（版本见 package.json 的 packageManager）、git，都在 PATH 里。
#   - 系统自带的 C:\Windows\System32\tar.exe（解 Node 的 zip、打 zip 用）。
#   - Inno Setup 7.1.1（不出安装程序时带 -NoInno 可以不装）。装之前验签：
#       node scripts/package/verify-issig.ts def02.ispublickey innosetup-7.1.1-x64.exe innosetup-7.1.1-x64.exe.issig
#     公钥和 .issig 从 https://jrsoftware.org/isdl.php 取。
#   - 工作区干净（不然带 -Dirty，产物名加 -dirty）。
#
# 用法（仓库根目录，Windows PowerShell 5.1）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\package\build-windows.ps1 [-Iscc <ISCC.exe>] [-Dirty] [-Offline] [-AllowIncomplete] [-NoInno]
# 产物在 release\<版本>\，和 build.ts 一样。退出码也一样：0 成功，1 失败，3 出了包但不能发布（-AllowIncomplete）。
[CmdletBinding()]
param(
  [string]$Iscc = (Join-Path $env:ProgramFiles 'Inno Setup 7\ISCC.exe'),
  [switch]$Dirty,
  [switch]$Offline,
  [switch]$AllowIncomplete,
  [switch]$NoInno
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3

if ($PSVersionTable.PSVersion.Major -ne 5) {
  throw "要用 Windows PowerShell 5.1 跑（现在是 $($PSVersionTable.PSVersion)）：三个 exe 要用 .NET Framework 自带的 C# 5 编译器编"
}
# -LiteralPath：-Path 会把 [ ] 当通配符，仓库路径里有它们就找不到（审查 add-type-path-wildcard）
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
Set-Location -LiteralPath $repo

function Invoke-Checked([string]$file, [string[]]$arguments) {
  & $file @arguments
  if ($LASTEXITCODE -ne 0) { throw "$file 失败（退出码 $LASTEXITCODE）" }
}

# ---- 1 依赖（build.ts 在 Windows 上起不了 pnpm.cmd，所以在这里装） ----
Write-Host '== 1 pnpm install --frozen-lockfile'
$installArgs = @('install', '--frozen-lockfile')
if ($Offline) { $installArgs += '--offline' }
Invoke-Checked 'pnpm' $installArgs

# ---- 5 三个 exe ----
Write-Host '== 5 三个 exe'
$csDir = Join-Path $repo 'release\.stage\csharp-win'
$exeDir = Join-Path $repo 'release\.stage\exe-win'
foreach ($d in @($csDir, $exeDir)) {
  if (Test-Path -LiteralPath $d) { Remove-Item -LiteralPath $d -Recurse -Force }
  New-Item -ItemType Directory -Path $d | Out-Null
}
$objDir = Join-Path $csDir 'obj'
New-Item -ItemType Directory -Path $objDir | Out-Null
# 写出 odjob.cs、od-sandbox.cs、BuildInfo.cs、buildinfo.json（版本号来自 S/version.ts，commit 是 HEAD 的前 12 位）
Invoke-Checked 'node' @('scripts/package/emit-csharp.ts', $csDir)
$buildInfo = Get-Content -LiteralPath (Join-Path $csDir 'buildinfo.json') -Raw -Encoding UTF8 | ConvertFrom-Json

# 三个 exe 都用 .NET Framework 4 自带的 csc.exe 编
$csc = @(
  (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
  (Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
) | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if ($null -eq $csc) { throw '找不到 .NET Framework 4 自带的 csc.exe（%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe）' }

# odjob.exe：控制台子系统，只引用 mscorlib。参数和 S/process/windows.ts 的 ODJOB_CSC_FLAGS 一样（单测对照）
$odjobCscFlags = @('/nologo', '/noconfig', '/langversion:5', '/target:exe', '/platform:anycpu', '/optimize+', '/codepage:65001', '/utf8output')
Invoke-Checked $csc ($odjobCscFlags + @("/out:$(Join-Path $exeDir 'odjob.exe')", (Join-Path $csDir 'odjob.cs')))
Write-Host '  odjob.exe 编好'

# 内置 Agent 沙箱启动器：和开发版 provider 使用同一份 C# 源码及编译参数。
$sandboxCscFlags = @('/nologo', '/noconfig', '/langversion:5', '/target:exe', '/platform:anycpu', '/optimize+', '/codepage:65001', '/utf8output', '/r:System.dll', '/r:System.Core.dll', '/r:System.Web.Extensions.dll')
Invoke-Checked $csc ($sandboxCscFlags + @("/out:$(Join-Path $exeDir 'od-sandbox.exe')", (Join-Path $csDir 'od-sandbox.cs')))
Write-Host '  od-sandbox.exe 编好'

# ---- 托盘 OpenDots.exe：照 native/windows/tray/build.sh 的三步 ----
# 直接调 csc.exe，不用 Add-Type（CodeDom 的 CompilerParameters）：
#   - 要一一对上 build.sh 的 mcs 参数（/noconfig 加明确的 /r:、/win32res:、/codepage:65001、/warnaserror+ 这些），
#     命令行摆在这里，和 build.sh 并排就能对；CodeDom 底下跑的也是这个 csc.exe，只是参数由它拼，还会带上它自己的默认值；
#   - ResGen.exe、PeCheck.exe 本来就要编成 exe 再跑，csc 的退出码和报错原样给出来，不用从 CompilerResults 里捞。
# /noconfig：不读 csc.rsp（它默认引用一大串程序集），引用只有下面明写的，和 build.sh 一样。mcs 默认还引用 System.Core，
# 所以这里比 build.sh 多写一个 System.Core.dll（HashSet 在里面）。
# /pathmap 是 Roslyn 才有的参数，老的 csc 不认，这条路不带（build.sh 带了，只影响 PDB、调用栈里的路径）。
$trayDir = Join-Path $repo 'native\windows\tray'
$traySrcDir = Join-Path $trayDir 'src'
if (-not (Test-Path -LiteralPath $traySrcDir)) {
  Write-Host '  跳过 OpenDots.exe：没有 native\windows\tray\src\（D 块）'
} else {
  # 环境变量 LIB 里有不存在的目录时 csc 报 CS1668 警告，/warnaserror+ 会把它变成错误；装过 VS 的机器上常见，这里清掉
  $env:LIB = $null
  # 对应 build.sh 的 MCS=(mcs -sdk:4.8 -langversion:5 -nologo -optimize+ -warn:4 -warnaserror+ -nowarn:1591 -codepage:utf8 ...)
  $cscCommon = @('/nologo', '/noconfig', '/langversion:5', '/optimize+', '/warn:4', '/warnaserror+', '/nowarn:1591', '/codepage:65001')

  # 第 1 步 ResGen 要编的源文件：必须和 native/windows/tray/build.sh 第 1 步（"# 1. 资源"那条 mcs 命令）的列表一致。
  # scripts/package/lib/tray-build.test.ts 从两边读出来比对：D 块改了 build.sh 的列表，单测就会失败，照着改这里。
  $resGenSources = @(
    'tools\ResGen.cs',
    'src\IconArt.cs',
    'src\TrayView.cs',
    'src\TrayCore.cs',
    'src\Protocol.cs',
    'src\Json.cs',
    'src\Autostart.cs',
    'src\Balloons.cs'
  )
  $resGenRefs = @('System.dll', 'System.Core.dll')
  # 第 2 步托盘的引用（build.sh 的 -r:System.dll -r:System.Drawing.dll -r:System.Windows.Forms.dll，加上 mcs 默认带的 System.Core）
  $trayRefs = @('System.dll', 'System.Core.dll', 'System.Drawing.dll', 'System.Windows.Forms.dll')
  # 第 3 步：PeCheck 的参数（build.sh 第 3 步；允许的引用 $allowedRefs 在下面，两个 exe 共用）
  $peCheckArgs = @('--subsystem', '2', '--resources', '3,14,16,24')

  $resGenExe = Join-Path $objDir 'ResGen.exe'
  $res = Join-Path $objDir 'OpenDots.res'
  $ico = Join-Path $exeDir 'OpenDots.ico'
  $trayExe = Join-Path $exeDir 'OpenDots.exe'
  $peCheckExe = Join-Path $objDir 'PeCheck.exe'

  Write-Host "  版本 $($buildInfo.version)，commit $($buildInfo.commit)，csc：$csc"
  # 1. 资源：图标、版本信息、清单
  Invoke-Checked $csc ($cscCommon + @('/target:exe', "/out:$resGenExe") + ($resGenRefs | ForEach-Object { "/r:$_" }) + ($resGenSources | ForEach-Object { Join-Path $trayDir $_ }))
  & $resGenExe --version $buildInfo.version --commit $buildInfo.commit --manifest (Join-Path $trayDir 'app.manifest') --out $res --ico $ico
  if ($LASTEXITCODE -ne 0) { throw "ResGen.exe 失败（退出码 $LASTEXITCODE）" }

  # 2. 托盘：src\*.cs 的全部（现在正好是 build.sh 的 SRC 列表；单测对照）加生成的 BuildInfo.cs
  $traySources = @(Get-ChildItem -LiteralPath $traySrcDir -File | Where-Object { $_.Extension -eq '.cs' } | Sort-Object Name | ForEach-Object { $_.FullName })
  if ($traySources.Count -eq 0) { throw "native\windows\tray\src\ 里没有 .cs" }
  Invoke-Checked $csc ($cscCommon + @('/target:winexe', '/platform:anycpu', "/out:$trayExe", "/win32res:$res") + ($trayRefs | ForEach-Object { "/r:$_" }) + $traySources + @((Join-Path $csDir 'BuildInfo.cs')))

  # 3. 检查：PE 子系统是 2（GUI）、有图标/版本/清单资源；引用只有 .NET Framework 自带的程序集
  Invoke-Checked $csc ($cscCommon + @('/target:exe', "/out:$peCheckExe", (Join-Path $trayDir 'tools\PeCheck.cs')))
  Invoke-Checked $peCheckExe (@($trayExe) + $peCheckArgs)
  Write-Host "  OpenDots.exe 编好（$($traySources.Count) 个源文件加 BuildInfo.cs）：$((Get-Item -LiteralPath $trayExe).Length) 字节"
}

# 引用表（build.sh 第 3 步用 monodis，这里用反射只读加载；读成字节再加载，不锁文件）：
# 名字在 $allowedRefs 里（build.sh 的 case 列表，单测对照），版本 4.0.0.0 或 2.0.0.0
$allowedRefs = @('mscorlib', 'System', 'System.Core', 'System.Drawing', 'System.Windows.Forms')
function Assert-FrameworkRefs([string]$exe, [string[]]$allowed) {
  $asm = [System.Reflection.Assembly]::ReflectionOnlyLoad([System.IO.File]::ReadAllBytes($exe))
  $names = @()
  foreach ($r in $asm.GetReferencedAssemblies()) {
    if ($allowed -notcontains $r.Name) { throw "$exe 引用了不该引用的程序集 $($r.FullName)" }
    $v = $r.Version.ToString()
    if ($v -ne '4.0.0.0' -and $v -ne '2.0.0.0') { throw "$exe 引用的程序集版本不对：$($r.FullName)" }
    $names += "$($r.Name) $v"
  }
  Write-Host "  $(Split-Path -Leaf $exe) 的引用：$($names -join '；')"
}
Assert-FrameworkRefs (Join-Path $exeDir 'odjob.exe') $allowedRefs
Assert-FrameworkRefs (Join-Path $exeDir 'od-sandbox.exe') @('mscorlib', 'System', 'System.Core', 'System.Web.Extensions')
if (Test-Path -LiteralPath (Join-Path $exeDir 'OpenDots.exe')) { Assert-FrameworkRefs (Join-Path $exeDir 'OpenDots.exe') $allowedRefs }

# ---- 其余交给 build.ts（PE 子系统照样查：托盘 2、odjob 和沙箱 3） ----
$buildArgs = @('scripts/package/build.ts', '--target', 'win-x64', '--skip-install', '--prebuilt-exe', $exeDir)
if ($Dirty) { $buildArgs += '--dirty' }
if ($Offline) { $buildArgs += '--offline' }
if ($AllowIncomplete) { $buildArgs += '--allow-incomplete' }
if ($NoInno) { $buildArgs += '--no-inno' } else {
  if (-not (Test-Path -LiteralPath $Iscc)) { throw "找不到 ISCC.exe：$Iscc（-Iscc 指定，或者带 -NoInno）" }
  $buildArgs += @('--iscc', $Iscc, '--inno-license', (Join-Path (Split-Path -Parent $Iscc) 'license.txt'))
}
& node @buildArgs
exit $LASTEXITCODE
