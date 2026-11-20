# SPDX-License-Identifier: GPL-3.0-or-later
# 安装、升级、卸载时列出并结束从安装目录启动的进程（m6-spec 7.2 第 2、3 步，7.4）。
#
# 怎么用：opendots.iss 编译时用 ISPP 把这个文件逐行嵌进 [Code]（以 # 开头的整行、空行去掉，其余原样）；
# 运行时把 __OD_APP__ 换成按 PowerShell 单引号规则写好的安装目录（' 和 U+2018～U+201B 都写成两个），
# 整段按 UTF-16LE 转 Base64，用 powershell.exe -EncodedCommand 跑（照 packages/server/src/process/windows.ts 的 compileCommand）。
#
# 写这个文件的规矩（scripts/package/windows/opendots-iss.test.ts 会查）：
#   - 代码行只用 ASCII；中文只写在以 # 开头的整行注释里。不写行尾注释、块注释、here-string。
#   - 不用 -like、-match 比路径：-like 把 [ ] 当通配符。只用 StartsWith、Equals 加 OrdinalIgnoreCase。
#   - 按可执行文件的完整路径认进程，不按映像名：按 node.exe 名字杀会杀掉你别的 Node 程序。
#
# 输出每行一条，字段用制表符分开。路径里的控制字符、非 ASCII 字符和 | 写成 |xxxx（四位十六进制），
# 这样输出只有 ASCII，不受控制台代码页影响，[Code] 那边再还原：
#   K <pid> <路径>          结束了
#   N <pid> <路径>          没结束：进程的启动时间和列表里的对不上（pid 已经换了人）
#   F <pid> <路径> <原因>   结束失败
#   U <pid> <路径>          不认识的程序，不结束（只列出来）
#   B <pid> <路径>          复查时还在的 MCP 桥，从来不杀
#   S <pid> <路径>          复查时还在的其他进程
#
# 怎么分（7.2 第 3 步）：
#   - MCP 桥：<安装目录>\node\node.exe（或者上次升级改名留下的 node\node.exe.old-*），命令行里带 opendots-mcp.mjs。不杀。
#   - 自己的程序：<安装目录>\OpenDots.exe、odjob.exe、node\node.exe、node\node.exe.old-*，不是桥的（没退干净的托盘、服务、
#     runner、odjob），Stop-Process -Force，最多再等 5 秒。
#   - 安装目录下别的 exe：不是我们装的（比如你把 OpenDots 装进了一个本来就有别的程序的目录），不杀，照实列出来。
#   OD-SCAN-OK              走完了（没有这一行就当列不出来）
#   OD-SCAN-ERR <原因>      出错，退出码 3
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
$app = __OD_APP__
$prefix = $app.TrimEnd('\') + '\'
$nodeDir = $prefix + 'node\'
$ours = @($prefix + 'OpenDots.exe', $prefix + 'odjob.exe')
$ord = [System.StringComparison]::OrdinalIgnoreCase
function Esc([string]$s) {
  $b = New-Object System.Text.StringBuilder
  foreach ($c in $s.ToCharArray()) {
    $n = [int]$c
    if ($n -lt 32 -or $n -gt 126 -or $n -eq 124) { [void]$b.Append('|' + $n.ToString('x4')) } else { [void]$b.Append($c) }
  }
  return $b.ToString()
}
function Scan {
  $all = @(Get-CimInstance -ClassName Win32_Process -OperationTimeoutSec 30)
  $parent = @{}
  foreach ($p in $all) { $parent[[int]$p.ProcessId] = [int]$p.ParentProcessId }
# 跳过自己和自己的祖先：卸载时 {app}\unins000.exe（卸载程序的第一段）可能还在等着
  $skip = @{}
  $cur = [int]$PID
  for ($i = 0; $i -lt 64; $i++) {
    $skip[$cur] = $true
    if (-not $parent.ContainsKey($cur)) { break }
    $next = $parent[$cur]
    if ($next -eq 0 -or $skip.ContainsKey($next)) { break }
    $cur = $next
  }
  foreach ($p in $all) {
    $exe = [string]$p.ExecutablePath
    if ($exe.Length -eq 0) { continue }
    if (-not $exe.StartsWith($prefix, $ord)) { continue }
    $id = [int]$p.ProcessId
    if ($skip.ContainsKey($id)) { continue }
    $cmd = [string]$p.CommandLine
    $isNode = $false
    if ($exe.StartsWith($nodeDir, $ord)) {
      $name = $exe.Substring($nodeDir.Length)
      $isNode = ($name.IndexOf('\') -lt 0) -and ($name.Equals('node.exe', $ord) -or $name.StartsWith('node.exe.old-', $ord))
    }
    $known = $isNode
    foreach ($o in $ours) { if ($exe.Equals($o, $ord)) { $known = $true } }
# 命令行读不到的 node.exe 也当桥：宁可不杀
    $bridge = $isNode -and (($cmd.Length -eq 0) -or ($cmd.IndexOf('opendots-mcp.mjs', $ord) -ge 0))
    [pscustomobject]@{ Id = $id; Path = $exe; Bridge = $bridge; Known = $known; Created = $p.CreationDate }
  }
}
$killed = @()
foreach ($f in @(Scan)) {
  if ($f.Bridge) { continue }
  $line = [string]$f.Id + "`t" + (Esc $f.Path)
  if (-not $f.Known) { Write-Output ("U`t" + $line); continue }
  $pr = $null
  try { $pr = Get-Process -Id $f.Id } catch { continue }
  $same = $false
  try { $same = ($null -ne $f.Created) -and ([Math]::Abs(($pr.StartTime - $f.Created).TotalSeconds) -lt 2) } catch { $same = $false }
  if (-not $same) { Write-Output ("N`t" + $line); continue }
  try {
    Stop-Process -InputObject $pr -Force
    $killed += $pr
    Write-Output ("K`t" + $line)
  } catch {
    $why = [string]$_
    $gone = $false
    try { $gone = $pr.HasExited } catch { $gone = $false }
    if (-not $gone) { Write-Output ("F`t" + $line + "`t" + (Esc $why)) }
  }
}
# 7.2 第 3 步的"再等 5 秒"：等结束掉的进程真的退出，最多 5 秒
$deadline = [DateTime]::UtcNow.AddSeconds(5)
foreach ($pr in $killed) {
  $left = [int](($deadline - [DateTime]::UtcNow).TotalMilliseconds)
  if ($left -lt 0) { $left = 0 }
  try { [void]$pr.WaitForExit($left) } catch { }
}
foreach ($f in @(Scan)) {
  $tag = 'S'
  if ($f.Bridge) { $tag = 'B' }
  Write-Output ($tag + "`t" + [string]$f.Id + "`t" + (Esc $f.Path))
}
Write-Output 'OD-SCAN-OK'
} catch {
  Write-Output ('OD-SCAN-ERR ' + (Esc ([string]$_)))
  exit 3
}
