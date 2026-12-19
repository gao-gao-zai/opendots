# SPDX-License-Identifier: GPL-3.0-or-later
# 安装、升级、卸载时列出并结束从安装目录启动的进程（m6-spec 7.2 第 2、3 步，7.4）。
#
# 怎么用：opendots.iss 编译时用 ISPP 把这个文件逐行嵌进 [Code]（以 # 开头的整行、空行去掉，其余原样）；
# 运行时把 __OD_APP__ 换成按 PowerShell 单引号规则写好的安装目录（' 和 U+2018～U+201B 都写成两个），
# 整段按 UTF-16LE 转 Base64，用 powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand 跑
# （helpers.iss 的 ScanParams）：脚本不经命令行的引号转义，安装目录里有空格、引号也拆不开命令。
#
# 写这个文件的规矩（scripts/package/windows/opendots-iss.test.ts 会查）：
#   - 代码行只用 ASCII；中文只写在以 # 开头的整行注释里。不写行尾注释、块注释、here-string。
#   - 不用 -like、-match 比路径：-like 把 [ ] 当通配符。只用 StartsWith、EndsWith、Equals 加 OrdinalIgnoreCase。
#   - 按可执行文件的完整路径认进程，不按映像名：按 node.exe 名字杀会杀掉你别的 Node 程序。
#   - 数组里每一项是表达式时整项加括号：逗号比 + 绑得紧，@($a + 'x', $a + 'y') 是一个字符串（$a + ('x', $a) + 'y'）。
#   - Get-CimInstance、Get-Process、Stop-Process 直接按名字调，不写模块限定名：opendots-iss.test.ts 用 pwsh 跑这份脚本时
#     把它们换成只记录的替身，写成 Microsoft.PowerShell.Management\Stop-Process 就绕过替身、碰到真进程。
#
# 输出每行一条，字段用制表符分开。路径里的控制字符、非 ASCII 字符和 | 写成 |xxxx（四位十六进制），
# 这样输出只有 ASCII，不受控制台代码页影响，[Code] 那边再还原。第一遍（结束）：
#   K <pid> <路径>          结束了
#   N <pid> <路径>          没结束：进程的启动时间和列表里的对不上（pid 已经换了人）
#   F <pid> <路径> <原因>   结束失败
#   O <pid> <路径>          自己的程序，但在别的会话（别的账户、远程桌面）里，不结束（--quit 也只管自己的会话）
#   U <pid> <路径>          不认识的程序，不结束（只列出来）
# 复查（再列一遍还在的）：
#   B <pid> <路径>          MCP 桥，从来不杀
#   S <pid> <路径> <标记>   其他还在的进程。标记里有 b：挡路（自己的程序，或者 exe 就在安装程序要写、要删的位置）；
#                           有 o：在别的会话里。没有 b 的只写日志，不挡安装
#   OD-SCAN-OK              走完了（没有这一行就当列不出来）
#   OD-SCAN-ERR <原因>      出错，退出码 3
#
# 怎么分（7.2 第 3 步）：
#   - MCP 桥：<安装目录>\node\node.exe（或者上次升级改名留下的 node\node.exe.old-*），命令行里带 opendots-mcp.mjs，
#     或者命令行读不到（宁可不杀）。
#   - 自己的程序（Known）：<安装目录>\OpenDots.exe、odjob.exe、od-sandbox.exe、node\node.exe、node\node.exe.old-*，不是桥的（没退干净的托盘、
#     服务、runner、odjob）。和这个 PowerShell 在同一个会话里的才 Stop-Process -Force，最多再等 5 秒。
#   - 安装目录下别的 exe：不是我们装的，不杀。只有落在要写、要删的位置（<安装目录> 下的 OpenDots.exe、odjob.exe、od-sandbox.exe、unins*.exe，
#     node\、app\、licenses\、source\ 下面）才算挡路。
#   - 跳过自己的祖先里不是 Known 的（卸载程序的第一段 {app}\unins000.exe 在等着；安装程序本身）；
#     祖先里的 {app}\OpenDots.exe 不跳过（比如托盘打开的浏览器下载、运行了安装程序）。
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
$app = __OD_APP__
$prefix = $app.TrimEnd('\') + '\'
$nodeDir = $prefix + 'node\'
$ours = @(($prefix + 'OpenDots.exe'), ($prefix + 'odjob.exe'), ($prefix + 'od-sandbox.exe'))
$areas = @($nodeDir, ($prefix + 'app\'), ($prefix + 'licenses\'), ($prefix + 'source\'))
$ord = [System.StringComparison]::OrdinalIgnoreCase
$mySession = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
function Esc([string]$s) {
  $b = New-Object System.Text.StringBuilder
  foreach ($c in $s.ToCharArray()) {
    $n = [int]$c
    if ($n -lt 32 -or $n -gt 126 -or $n -eq 124) { [void]$b.Append('|' + $n.ToString('x4')) } else { [void]$b.Append($c) }
  }
  return $b.ToString()
}
function InArea([string]$e) {
  foreach ($d in $areas) { if ($e.StartsWith($d, $ord)) { return $true } }
  foreach ($o in $ours) { if ($e.Equals($o, $ord)) { return $true } }
  $rest = $e.Substring($prefix.Length)
  if ($rest.IndexOf('\') -ge 0) { return $false }
  return ($rest.StartsWith('unins', $ord) -and $rest.EndsWith('.exe', $ord))
}
function Scan {
  $all = @(Get-CimInstance -ClassName Win32_Process -OperationTimeoutSec 30)
  $byId = @{}
  foreach ($p in $all) { $byId[[int]$p.ProcessId] = $p }
# 祖先链：父进程要比子进程先启动，不然是 pid 换了人，就此打住
  $anc = @{}
  $cur = $byId[[int]$PID]
  for ($i = 0; ($i -lt 64) -and ($null -ne $cur); $i++) {
    $anc[[int]$cur.ProcessId] = $true
    $next = $byId[[int]$cur.ParentProcessId]
    if (($null -eq $next) -or $anc.ContainsKey([int]$next.ProcessId)) { break }
    if (($null -ne $next.CreationDate) -and ($null -ne $cur.CreationDate) -and ($next.CreationDate -gt $cur.CreationDate)) { break }
    $cur = $next
  }
  foreach ($p in $all) {
    $exe = [string]$p.ExecutablePath
    if ($exe.Length -eq 0) { continue }
    if (-not $exe.StartsWith($prefix, $ord)) { continue }
    $id = [int]$p.ProcessId
    if ($id -eq [int]$PID) { continue }
    $cmd = [string]$p.CommandLine
    $isNode = $false
    if ($exe.StartsWith($nodeDir, $ord)) {
      $name = $exe.Substring($nodeDir.Length)
      $isNode = ($name.IndexOf('\') -lt 0) -and ($name.Equals('node.exe', $ord) -or $name.StartsWith('node.exe.old-', $ord))
    }
    $known = $isNode
    foreach ($o in $ours) { if ($exe.Equals($o, $ord)) { $known = $true } }
    if ($anc.ContainsKey($id) -and (-not $known)) { continue }
# 命令行读不到的 node.exe 也当桥：宁可不杀
    $bridge = $isNode -and (($cmd.Length -eq 0) -or ($cmd.IndexOf('opendots-mcp.mjs', $ord) -ge 0))
    $other = ($null -eq $p.SessionId) -or ([int]$p.SessionId -ne $mySession)
    [pscustomobject]@{ Id = $id; Path = $exe; Bridge = $bridge; Known = $known; Other = $other; Blocks = ($known -or (InArea $exe)); Created = $p.CreationDate }
  }
}
$killed = @()
foreach ($f in @(Scan)) {
  if ($f.Bridge) { continue }
  $line = [string]$f.Id + "`t" + (Esc $f.Path)
  if (-not $f.Known) { Write-Output ("U`t" + $line); continue }
  if ($f.Other) { Write-Output ("O`t" + $line); continue }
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
  if ($f.Bridge) { Write-Output ("B`t" + [string]$f.Id + "`t" + (Esc $f.Path)); continue }
  $flags = ''
  if ($f.Blocks) { $flags += 'b' }
  if ($f.Other) { $flags += 'o' }
  Write-Output ("S`t" + [string]$f.Id + "`t" + (Esc $f.Path) + "`t" + $flags)
}
Write-Output 'OD-SCAN-OK'
} catch {
  Write-Output ('OD-SCAN-ERR ' + (Esc ([string]$_)))
  exit 3
}
