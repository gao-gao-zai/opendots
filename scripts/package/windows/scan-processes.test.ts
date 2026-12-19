// SPDX-License-Identifier: GPL-3.0-or-later
// scan-processes.ps1（m6-spec 7.2 第 2、3 步，7.4）的行为测试：用 pwsh 真跑嵌进安装程序的那一份脚本（scanScriptFor，
// 和 helpers.iss 同样去掉注释、换占位符），看每个进程是被结束、挡路，还是只记下。
//   - Get-CimInstance、Get-Process、Stop-Process 先定义成同名函数替身（函数比 cmdlet 先被找到）：进程表是假的，
//     Stop-Process 只记下进程号、从假表里拿掉，不碰真进程。假进程号从 5000000 起，比 Linux 的 pid 上限（4194304）还大。
//   - 先查脚本里没有能绕过替身的写法（模块限定名、别名、.NET 直接拿进程、Get-Command 等），有就失败。
//   - pwsh 用 -NoProfile -NonInteractive -EncodedCommand（和安装程序一样传），关掉遥测和更新检查，不联网；
//     pwsh 在 Linux 上往 XDG_CACHE_HOME、XDG_DATA_HOME 下写启动缓存，这两个指到临时目录，跑完删掉。HOME、XDG_CONFIG_HOME 不改。
// Windows 使用正式安装器调用的 Windows PowerShell 5.1。Linux 可指定 OPENDOTS_PWSH，或从 PATH 查找。
// wine 里的 powershell.exe 是空壳，跑不了这份脚本（tests/smoke-wine.sh 末尾的说明）。
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { psQuote, scanScriptFor } from "./scan-script.ts";

const PWSH = process.platform === "win32"
  ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  : process.env.OPENDOTS_PWSH || (process.env.PATH ?? "").split(delimiter)
      .filter(isAbsolute).map((dir) => join(dir, "pwsh")).find((file) => existsSync(file));
const PS1 = readFileSync(fileURLToPath(new URL("./scan-processes.ps1", import.meta.url)), "utf8");
const CODE = PS1.split("\n").filter((l) => l.trim() !== "" && !l.trim().startsWith("#"));

// 带中文、空格、'、[ ] 的安装目录
const APP = "C:\\Users\\张 三\\AppData\\Local\\Programs\\it's [x]\\OpenDots";
const B = 5_000_000;
const SELF = "self";

interface Proc {
  id: number | typeof SELF;
  parent: number;
  exe: string;
  cmd?: string;
  /** SessionId 比这个 PowerShell 的大多少（0 = 同一个会话） */
  session?: number;
  /** 启动时间（秒） */
  t: number;
  /** denied：Stop-Process 失败；reused：Get-Process 拿到的启动时间对不上（pid 换了人） */
  flags?: string;
}

const PRELUDE = [
  "$global:__t0 = [datetime]'2026-01-01T00:00:00'",
  "$global:__S = [System.Diagnostics.Process]::GetCurrentProcess().SessionId",
  "$global:__procs = @{}",
  "$global:__stops = New-Object System.Collections.ArrayList",
  "$global:__cim = 0",
  "function __P([int]$id, [int]$parent, [string]$exe, [string]$cmd, [int]$session, [int]$t, [string]$flags) {",
  "  $global:__procs[$id] = [pscustomobject]@{ ProcessId = $id; ParentProcessId = $parent; ExecutablePath = $exe; CommandLine = $cmd; SessionId = ($global:__S + $session); CreationDate = $global:__t0.AddSeconds($t); Flags = $flags }",
  "}",
  "function Get-CimInstance { param([string]$ClassName, [int]$OperationTimeoutSec)",
  "  $global:__cim++",
  "  if ($ClassName -ne 'Win32_Process') { throw ('unexpected class ' + $ClassName) }",
  "  return @($global:__procs.Values)",
  "}",
  "function Get-Process { param([int]$Id)",
  "  $p = $global:__procs[$Id]",
  "  if ($null -eq $p) { throw ('no process ' + $Id) }",
  "  $start = $p.CreationDate",
  "  if ($p.Flags.Contains('reused')) { $start = $start.AddSeconds(30) }",
  "  $o = [pscustomobject]@{ Id = $Id; StartTime = $start; HasExited = $false }",
  "  $o | Add-Member -MemberType ScriptMethod -Name WaitForExit -Value { param($ms) return $true }",
  "  return $o",
  "}",
  "function Stop-Process { param($InputObject, [switch]$Force)",
  "  $id = [int]$InputObject.Id",
  "  [void]$global:__stops.Add($id)",
  "  if ($global:__procs[$id].Flags.Contains('denied')) { throw 'Access is denied' }",
  "  $global:__procs.Remove($id)",
  "}",
].join("\n");

const EPILOGUE = [
  "$__tab = [string][char]9",
  "Write-Output ('OD-TEST-OURS' + $__tab + $ours.Count + $__tab + (Esc ($ours -join '*')))",
  "Write-Output ('OD-TEST-AREAS' + $__tab + $areas.Count + $__tab + (Esc ($areas -join '*')))",
  "Write-Output ('OD-TEST-STOPS' + $__tab + (($global:__stops | Sort-Object) -join ','))",
  "Write-Output ('OD-TEST-CIM' + $__tab + $global:__cim)",
].join("\n");

const unesc = (s: string) => s.replace(/\|([0-9a-f]{4})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));

const tmp = mkdtempSync(join(tmpdir(), "od-scan-pwsh-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

interface Result {
  code: number | null;
  /** 第一遍和复查的输出行（Tab 分开的字段，路径已还原），OD-SCAN-OK 也在里面 */
  scan: string[];
  ours: string[];
  areas: string[];
  stops: number[];
  cim: number;
}

/** 照安装程序的传法（-EncodedCommand，UTF-16LE 的 Base64）让 pwsh 跑一段脚本 */
function pwsh(script: string) {
  if (!PWSH) throw new Error("没有找到 pwsh");
  // 替身和假进程表加上被测脚本会超过 Windows 的命令行长度上限。BOM 文件只存测试生成的代码，
  // 仍经 EncodedCommand 调用；生产扫描脚本的直接编码另由 opendots-iss.test.ts 核对。
  const file = join(tmp, "scan-test.ps1");
  writeFileSync(file, `\uFEFF${script}`, "utf8");
  const command = `$global:LASTEXITCODE = 0; & ${psQuote(file)}; exit $LASTEXITCODE`;
  const r = spawnSync(PWSH, ["-NoLogo", "-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")], {
    encoding: "utf8",
    timeout: 60_000,
    env: {
      ...process.env,
      POWERSHELL_TELEMETRY_OPTOUT: "1",
      POWERSHELL_UPDATECHECK: "Off",
      DOTNET_CLI_TELEMETRY_OPTOUT: "1",
      XDG_CACHE_HOME: join(tmp, "cache"),
      XDG_DATA_HOME: join(tmp, "data"),
    },
  });
  if (r.error) throw r.error;
  return r;
}

function run(app: string, procs: Proc[]): Result {
  const table = procs
    .map((p) => `__P ${p.id === SELF ? "$PID" : p.id} ${p.parent} ${psQuote(p.exe)} ${psQuote(p.cmd ?? "")} ${p.session ?? 0} ${p.t} ${psQuote(p.flags ?? "")}`)
    .join("\n");
  const r = pwsh(`${PRELUDE}\n${table}\n${scanScriptFor(PS1, app)}${EPILOGUE}\n`);
  const lines = r.stdout.split(/\r?\n/).filter((l) => l !== "");
  const field = (tag: string) => {
    const l = lines.find((x) => x.startsWith(`${tag}\t`));
    if (!l) throw new Error(`pwsh 没有输出 ${tag}（退出码 ${r.status}）\n${r.stdout}\n${r.stderr}`);
    return l.split("\t").slice(1);
  };
  const [oursN, ours] = field("OD-TEST-OURS");
  const [areasN, areas] = field("OD-TEST-AREAS");
  const list = (n: string, s: string) => {
    const xs = unesc(s).split("*");
    expect(xs).toHaveLength(Number(n));
    return xs;
  };
  return {
    code: r.status,
    scan: lines.filter((l) => !l.startsWith("OD-TEST-")).map((l) => l.split("\t").map(unesc).join("\t")),
    ours: list(oursN!, ours!),
    areas: list(areasN!, areas!),
    stops: field("OD-TEST-STOPS")[0]!.split(",").filter((x) => x !== "").map(Number),
    cim: Number(field("OD-TEST-CIM")[0]),
  };
}

/** 一行输出：标记、进程号、路径，再加第 4 个字段（F 的原因、S 的标记） */
const row = (tag: string, p: Proc, extra?: string) => [tag, String(p.id), p.exe, ...(extra === undefined ? [] : [extra])].join("\t");
const sorted = (xs: string[]) => [...xs].sort();
/** 第一遍的行（K N F O U）都在复查的行（B S）前面，最后是 OD-SCAN-OK */
function inOrder(scan: string[]) {
  const pass = (l: string) => ("KNFOU".includes(l[0]!) && l[1] === "\t" ? 1 : "BS".includes(l[0]!) && l[1] === "\t" ? 2 : 3);
  const ps = scan.map(pass);
  expect(ps).toEqual([...ps].sort());
  expect(scan.at(-1)).toBe("OD-SCAN-OK");
  expect(ps.filter((x) => x === 3)).toHaveLength(1);
}

describe("scan-processes.ps1 不会绕过替身", () => {
  it("Get-CimInstance、Get-Process、Stop-Process 按名字调，没有模块限定名、别名，不从 .NET 直接拿进程、结束进程", () => {
    const joined = CODE.join("\n");
    expect(joined).not.toMatch(/[\w.]+\\(Get-CimInstance|Get-Process|Stop-Process|Get-WmiObject)\b/i);
    expect(joined).not.toMatch(/(^|[\s;|({&])(kill|spps|gps|ps|gcim|gwmi|taskkill|wmic)(?=[\s;|)}]|$)/im);
    expect(joined).not.toMatch(/GetProcessById|GetProcesses\b|\.Kill\(|Invoke-CimMethod|Get-WmiObject|Get-Command|InvokeCommand|Start-Process|Invoke-Expression|\biex\b/i);
    expect(joined.match(/\bStop-Process\b/g)).toHaveLength(1);
    expect(joined.match(/\bGet-Process\b/g)).toHaveLength(1);
    expect(joined.match(/\bGet-CimInstance\b/g)).toHaveLength(1);
    // 唯一用到的 .NET 进程对象：读自己的 SessionId
    expect(joined.match(/\[System\.Diagnostics\.Process\]/g)).toHaveLength(1);
    expect(joined).toContain("[System.Diagnostics.Process]::GetCurrentProcess().SessionId");
  });
});

describe.skipIf(!PWSH || (process.platform === "win32" && !existsSync(PWSH)))("scan-processes.ps1 在 pwsh 里跑（假的进程表）", () => {
  const app = APP;
  const p = (rest: string) => `${app}\\${rest}`;

  it("安装、升级：残留的托盘、odjob、服务结束；MCP 桥不杀；外来的只在要写要删的位置上才挡路；别的会话的不结束", () => {
    const explorer: Proc = { id: B + 1, parent: 4, exe: "C:\\Windows\\explorer.exe", t: 0 };
    // 安装程序在 {tmp}；它的"父进程号"指向一个比它晚启动的进程（pid 换了人），祖先链到此为止
    const setupTmp: Proc = { id: B + 2, parent: B + 16, exe: "C:\\Users\\张 三\\AppData\\Local\\Temp\\is-ABC.tmp\\OpenDots-setup.tmp", t: 40 };
    const self: Proc = { id: SELF, parent: B + 2, exe: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", t: 45 };
    const tray: Proc = { id: B + 10, parent: B + 1, exe: p("OpenDots.exe"), t: 10 };
    const odjob: Proc = { id: B + 11, parent: B + 10, exe: p("odjob.exe"), t: 11 };
    const service: Proc = { id: B + 12, parent: B + 10, exe: p("node\\node.exe"), cmd: `"${p("node\\node.exe")}" "${p("app\\server.mjs")}"`, t: 12 };
    const bridge: Proc = { id: B + 13, parent: 900, exe: p("node\\node.exe"), cmd: `"${p("node\\node.exe")}" "${p("app\\opendots-mcp.mjs")}"`, t: 13 };
    // 上次升级改了名的 node.exe，命令行读不到：也当桥
    const oldBridge: Proc = { id: B + 14, parent: 900, exe: p("node\\node.exe.old-20261121-000000"), cmd: "", t: 14 };
    const foreignInArea: Proc = { id: B + 15, parent: B + 1, exe: p("app\\helper.exe"), t: 15 };
    const foreignElsewhere: Proc = { id: B + 16, parent: B + 1, exe: p("tools\\x.exe"), t: 50 };
    const strayUnins: Proc = { id: B + 17, parent: B + 1, exe: p("unins000.exe"), t: 17 };
    const otherSession: Proc = { id: B + 18, parent: 777, exe: p("OpenDots.exe"), session: 1, t: 18 };
    const denied: Proc = { id: B + 19, parent: B + 10, exe: p("odjob.exe"), t: 19, flags: "denied" };
    const reused: Proc = { id: B + 20, parent: B + 10, exe: p("odjob.exe"), t: 20, flags: "reused" };
    const outside: Proc = { id: B + 21, parent: 900, exe: "C:\\Program Files\\nodejs\\node.exe", cmd: "node opendots-mcp.mjs", t: 21 };
    const sibling: Proc = { id: B + 22, parent: B + 1, exe: `${app}2\\OpenDots.exe`, t: 22 };
    const noPath: Proc = { id: B + 23, parent: 0, exe: "", t: 0 };
    // 大小写不同也认（OrdinalIgnoreCase）
    const upper: Proc = { id: B + 24, parent: B + 10, exe: `${app.toUpperCase()}\\ODJOB.EXE`, t: 24 };
    // node\ 下面别的 exe：不是我们的程序，但在要写要删的位置上
    const nestedNode: Proc = { id: B + 25, parent: B + 1, exe: p("node\\node_modules\\.bin\\node.exe"), t: 25 };
    const sandbox: Proc = { id: B + 26, parent: B + 12, exe: p("od-sandbox.exe"), t: 26 };
    const otherSandbox: Proc = { id: B + 27, parent: 777, exe: p("od-sandbox.exe"), session: 1, t: 27 };
    const procs = [explorer, setupTmp, self, tray, odjob, service, bridge, oldBridge, foreignInArea, foreignElsewhere, strayUnins, otherSession, denied, reused, outside, sibling, noPath, upper, nestedNode, sandbox, otherSandbox];

    const r = run(app, procs);
    expect(r.code).toBe(0);
    expect(r.ours).toEqual([p("OpenDots.exe"), p("odjob.exe"), p("od-sandbox.exe")]);
    expect(r.areas).toEqual([p("node\\"), p("app\\"), p("licenses\\"), p("source\\")]);
    expect(r.cim).toBe(2);
    // 结束的：残留的托盘、odjob、服务（大小写不同的也算）；结束失败的也试过
    expect(r.stops).toEqual([tray, odjob, service, denied, upper, sandbox].map((x) => x.id as number).sort((a, b) => a - b));
    inOrder(r.scan);
    expect(sorted(r.scan)).toEqual(
      sorted([
        row("K", tray),
        row("K", odjob),
        row("K", service),
        row("K", upper),
        row("K", sandbox),
        row("F", denied, "Access is denied"),
        row("N", reused),
        row("O", otherSession),
        row("O", otherSandbox),
        row("U", foreignInArea),
        row("U", foreignElsewhere),
        row("U", strayUnins),
        row("U", nestedNode),
        row("B", bridge),
        row("B", oldBridge),
        // 复查：b = 挡路，o = 在别的会话里；没有 b 的只写日志
        row("S", foreignInArea, "b"),
        row("S", foreignElsewhere, ""),
        row("S", strayUnins, "b"),
        row("S", nestedNode, "b"),
        row("S", otherSession, "bo"),
        row("S", otherSandbox, "bo"),
        row("S", denied, "b"),
        row("S", reused, "b"),
        "OD-SCAN-OK",
      ]),
    );
  });

  it("卸载：祖先里的 {app}\\unins000.exe 跳过（不列、不挡），祖先里的 {app}\\OpenDots.exe 不跳过、照样结束", () => {
    // 托盘 → {app}\unins000.exe（第一段）→ {tmp}\_iu14D2N.tmp（第二段）→ PowerShell；目录末尾带 \ 也一样
    const explorer: Proc = { id: B + 1, parent: 4, exe: "C:\\Windows\\explorer.exe", t: 0 };
    const tray: Proc = { id: B + 30, parent: B + 1, exe: p("OpenDots.exe"), t: 10 };
    const unins: Proc = { id: B + 31, parent: B + 30, exe: p("unins000.exe"), t: 20 };
    const second: Proc = { id: B + 32, parent: B + 31, exe: "C:\\Users\\张 三\\AppData\\Local\\Temp\\_iu14D2N.tmp", t: 21 };
    const self: Proc = { id: SELF, parent: B + 32, exe: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", t: 22 };
    const bridge: Proc = { id: B + 33, parent: 900, exe: p("node\\node.exe"), cmd: `"${p("node\\node.exe")}" "${p("app\\opendots-mcp.mjs")}"`, t: 5 };

    const r = run(`${app}\\`, [explorer, tray, unins, second, self, bridge]);
    expect(r.code).toBe(0);
    expect(r.ours).toEqual([p("OpenDots.exe"), p("odjob.exe"), p("od-sandbox.exe")]);
    expect(r.areas).toEqual([p("node\\"), p("app\\"), p("licenses\\"), p("source\\")]);
    expect(r.stops).toEqual([B + 30]);
    inOrder(r.scan);
    expect(sorted(r.scan)).toEqual(sorted([row("K", tray), row("B", bridge), "OD-SCAN-OK"]));
    expect(r.scan.join("\n")).not.toContain(String(B + 31));
  });

  it("列进程出错：OD-SCAN-ERR，退出码 3", () => {
    const r = pwsh(`${PRELUDE}\nfunction Get-CimInstance { throw 'WMI is broken' }\n${scanScriptFor(PS1, app)}`);
    expect(r.status).toBe(3);
    expect(r.stdout.trim().split(/\r?\n/)).toEqual(["OD-SCAN-ERR WMI is broken"]);
  });
});
