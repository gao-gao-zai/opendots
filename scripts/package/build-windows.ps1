# SPDX-License-Identifier: GPL-3.0-or-later
# 文件带 UTF-8 BOM：Windows PowerShell 5.1 读没有 BOM 的脚本时按系统代码页解，中文会乱、引号会错位。
# OpenDots 在 Windows 上出包的退路（m6-spec 3.3）：Linux 构建机（mono 的 mcs、wine 加 Inno）用不了的时候，
# 或者以后上 GitHub Actions（windows-latest）时用。步骤和 scripts/package/build.ts 一样，区别只在两处：
#   - 两个 exe 用系统 PowerShell 5.1 的 Add-Type 编（和服务在 Windows 上现编 odjob 是同一条路，S/process/windows.ts:80），
#     不用 mcs；源码由 emit-csharp.ts 准备，和 build.ts 用 mcs 编的是同一份（odjob.cs 是 ODJOB_SOURCE 原样，托盘另加生成的
#     AssemblyInfo.g.cs）。Add-Type 用 .NET Framework 自带的 csc，只认 C# 5（3.2 第 5 步）。
#   - Inno 直接跑本机装的 ISCC.exe，不经 wine。
# 其余（pnpm install、Node 下载校验、tsdown、产物扫描、网页、组装、许可证、源码包、自检、zip、安装程序、SHA256SUMS.txt）
# 都交给 build.ts（带 --prebuilt-exe、--iscc、--skip-install）。
#
# 这台 Linux 开发机上测不了这个脚本；第一次在 Windows 上跑时对照 build.ts 的输出看一遍。
#
# 前置条件：
#   - Windows 10 1803 以上或 Windows 11，x64；用 Windows PowerShell 5.1 跑（不是 PowerShell 7：Add-Type 在 7 里用的是 Roslyn，
#     认 C# 新语法，查不出"只能写 C# 5"，编出来的也不是对着 .NET Framework 的）。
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
  throw "要用 Windows PowerShell 5.1 跑（现在是 $($PSVersionTable.PSVersion)）：Add-Type 要用 .NET Framework 自带的 C# 5 编译器"
}
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
Set-Location $repo

function Invoke-Checked([string]$file, [string[]]$arguments) {
  & $file @arguments
  if ($LASTEXITCODE -ne 0) { throw "$file 失败（退出码 $LASTEXITCODE）" }
}

# ---- 1 依赖（build.ts 在 Windows 上起不了 pnpm.cmd，所以在这里装） ----
Write-Host '== 1 pnpm install --frozen-lockfile'
$installArgs = @('install', '--frozen-lockfile')
if ($Offline) { $installArgs += '--offline' }
Invoke-Checked 'pnpm' $installArgs

# ---- 5 两个 exe（Add-Type） ----
Write-Host '== 5 两个 exe（Add-Type）'
$csDir = Join-Path $repo 'release\.stage\csharp-win'
$exeDir = Join-Path $repo 'release\.stage\exe-win'
foreach ($d in @($csDir, $exeDir)) {
  if (Test-Path $d) { Remove-Item -LiteralPath $d -Recurse -Force }
  New-Item -ItemType Directory -Path $d | Out-Null
}
Invoke-Checked 'node' @('scripts/package/emit-csharp.ts', $csDir)

# odjob.exe：控制台子系统（ConsoleApplication），只引用 mscorlib
Add-Type -Path (Join-Path $csDir 'odjob.cs') -OutputAssembly (Join-Path $exeDir 'odjob.exe') -OutputType ConsoleApplication
Write-Host "  odjob.exe 编好"

# OpenDots.exe：GUI 子系统（WindowsApplication），引用 System.Windows.Forms、System.Drawing
$traySources = @(Get-Content -LiteralPath (Join-Path $csDir 'tray-sources.txt') -Encoding UTF8 | Where-Object { $_ -ne '' })
if ($traySources.Count -eq 0) {
  Write-Host '  跳过 OpenDots.exe：没有 native\windows\tray\ 的源码（D 块）'
} else {
  # 图标、清单：和 build.ts 一样，tray 目录里有 OpenDots.ico、app.manifest 就带上（Add-Type 经 CompilerParameters 传）
  $trayDir = Join-Path $repo 'native\windows\tray'
  $compilerOptions = @()
  if (Test-Path (Join-Path $trayDir 'OpenDots.ico')) { $compilerOptions += "/win32icon:`"$(Join-Path $trayDir 'OpenDots.ico')`"" }
  if (Test-Path (Join-Path $trayDir 'app.manifest')) { $compilerOptions += "/win32manifest:`"$(Join-Path $trayDir 'app.manifest')`"" }
  # mcs.rsp 是给 mcs 的响应文件，csc 的参数写法不全一样，这条路不读它；里面写了东西的话要在这里照着补
  if (Test-Path (Join-Path $trayDir 'mcs.rsp')) { Write-Warning 'native\windows\tray\mcs.rsp 在这条路上不读（只给 mcs 用）：里面的参数要在 build-windows.ps1 里另补' }
  $params = New-Object System.CodeDom.Compiler.CompilerParameters
  $params.GenerateExecutable = $true
  $params.OutputAssembly = (Join-Path $exeDir 'OpenDots.exe')
  $params.CompilerOptions = ((@('/target:winexe', '/optimize+') + $compilerOptions) -join ' ')
  foreach ($r in @('System.dll', 'System.Windows.Forms.dll', 'System.Drawing.dll')) { [void]$params.ReferencedAssemblies.Add($r) }
  $provider = New-Object Microsoft.CSharp.CSharpCodeProvider
  $result = $provider.CompileAssemblyFromFile($params, [string[]]$traySources)
  if ($result.Errors.HasErrors) {
    $result.Errors | ForEach-Object { Write-Host $_.ToString() }
    throw '编 OpenDots.exe 失败'
  }
  Write-Host "  OpenDots.exe 编好（$($traySources.Count - 1) 个源文件加生成的 AssemblyInfo.g.cs）"
}

# ---- 其余交给 build.ts（PE 子系统照样查：托盘 2、odjob 3） ----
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
