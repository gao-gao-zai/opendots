// SPDX-License-Identifier: GPL-3.0-or-later
// opendots.iss（m6-spec 第 7 节）的文字检查：关键的几行在不在、不该有的没有。真正装、升级、卸载在 tests/smoke-wine.sh 里跑。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isccArgs, wineWinPath } from "../lib/inno.ts";
import { APP_PLACEHOLDER, embeddedScanScript, extractRunExe, psQuote, scanParams, scanScriptFor } from "./scan-script.ts";
import { cases } from "./tests/selftest-cases.ts";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const raw = (p: string) => readFileSync(here(p));
const text = (p: string) => readFileSync(here(p), "utf8").replace(/^\uFEFF/, "");
const ISS = text("./opendots.iss");
const HELPERS = text("./helpers.iss");
const PS1 = text("./scan-processes.ps1");

/** [节名] 到下一个 [节名] 之间、去掉 ; 注释和空行的行。 */
function section(name: string): string[] {
  const lines = ISS.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === `[${name}]`);
  if (start < 0) return [];
  const out: string[] = [];
  for (const l of lines.slice(start + 1)) {
    if (/^\[[A-Za-z]+\]\s*$/.test(l.trim())) break;
    if (l.trim() === "" || l.trim().startsWith(";")) continue;
    out.push(l.trim());
  }
  return out;
}
const setup = section("Setup");
const code = ISS.slice(ISS.indexOf("[Code]")) + HELPERS;

describe("opendots.iss 的 [Setup]", () => {
  it("带 BOM 的 UTF-8（Inno 认 BOM 才按 UTF-8 读中文）", () => {
    for (const f of ["./opendots.iss", "./helpers.iss", "./tests/helpers-selftest.iss"]) expect([...raw(f).subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  });

  it("按当前用户装、不让改成给所有用户装，装到 {autopf}\\OpenDots（7.1）", () => {
    expect(setup).toContain("PrivilegesRequired=lowest");
    expect(ISS).not.toMatch(/PrivilegesRequiredOverridesAllowed/i);
    expect(setup).toContain("DefaultDirName={autopf}\\OpenDots");
  });

  it("AppId 固定（换了它，升级就认不出旧版）", () => {
    expect(ISS).toContain('#define AppGuid "483C156A-77A7-4A0C-95D8-7710E49CF4C8"');
    expect(setup).toContain("AppId={#AppIdEscaped}");
    expect(ISS).toContain('#define AppIdEscaped "{{" + AppGuid + "}"');
  });

  it("关掉 Restart Manager（7.2）", () => {
    expect(setup).toContain("CloseApplications=no");
    expect(setup).toContain("RestartApplications=no");
  });

  it("64 位安装程序、64 位安装模式", () => {
    expect(setup).toContain("SetupArchitecture=x64");
    expect(setup).toContain("ArchitecturesInstallIn64BitMode=x64compatible");
  });

  it("图标只在传了 OdIcon 时设（build.ts 编不出托盘时不传）", () => {
    expect(ISS).toMatch(/#ifdef OdIcon\r?\nSetupIconFile=\{#OdIcon\}\r?\n#endif/);
  });

  it("缺 OdVersion、OdStage 或者 OdStage 里没有 OpenDots.exe 时编不过", () => {
    expect(ISS).toMatch(/#ifndef OdVersion\s+#error/);
    expect(ISS).toMatch(/#ifndef OdStage\s+#error/);
    expect(ISS).toMatch(/#if !FileExists\(AddBackslash\(OdStage\) \+ "OpenDots\.exe"\)\s+#error/);
  });
});

describe("opendots.iss 的安装部分", () => {
  it("[Run]：postinstall nowait，不加 skipifsilent，参数按升级与否选（7.1）", () => {
    const run = section("Run");
    expect(run).toHaveLength(1);
    expect(run[0]).toMatch(/^Filename: "\{app\}\\OpenDots\.exe"; Parameters: "\{code:TrayLaunchParams\}";/);
    expect(run[0]).toMatch(/Flags: postinstall nowait;/);
    expect(run[0]).not.toMatch(/skipifsilent/);
    expect(run[0]).toMatch(/Check: ShouldLaunchTray$/);
    expect(code).toMatch(/if PrevInstallFound then Result := '--after-upgrade' else Result := '--after-install';/);
  });

  it("自启的勾选框只在第一次安装时出现，默认勾上；装的时候只写 first-run.json（6.4）", () => {
    const tasks = section("Tasks");
    const auto = tasks.find((l) => l.startsWith('Name: "autostart"'));
    expect(auto).toBe('Name: "autostart"; Description: "登录时启动 OpenDots"; Check: IsFirstInstall');
    expect(code).toContain(`Body := '{"autostart": true}' else Body := '{"autostart": false}';`);
    expect(code).toMatch(/if IsFirstInstall then\s+WriteFirstRunJson/);
    // 不写注册表：没有 [Registry]，[Code] 里不写值
    expect(ISS).not.toMatch(/^\[Registry\]/m);
    expect(code).not.toMatch(/RegWrite|RegCreate/);
  });

  it("勾选框旁边写明口令模式下开机不解锁（6.6）", () => {
    expect(code).toContain("口令模式下，开机后不解锁，Dot、Agent 和定时任务都不会跑");
  });

  it("升级先 --quit；第一次装时另一份在跑先问你（7.2 第 0、1 步）", () => {
    const tray = readFileSync(here("../../../native/windows/tray/src/SingleInstance.cs"), "utf8");
    expect(tray).toContain('MutexName = @"Local\\OpenDots.Tray"');
    expect(code).toContain("TrayMutex = 'Local\\OpenDots.Tray';");
    expect(code).toContain("Exec(Exe, '--quit --wait 60',");
    expect(code).toContain("另一份 OpenDots 正在运行。装好以后要先退出它，这一份才会启动。现在退出它吗？");
    expect(code).toMatch(/SuppressibleMsgBox\('另一份 OpenDots 正在运行。[^']*',\s+mbConfirmation, MB_YESNO, IDNO\) = IDYES/);
    expect(code).toMatch(/ExtractTemporaryFile\('OpenDots\.exe'\);\s+QuitTray\(ExpandConstant\('\{tmp\}\\OpenDots\.exe'\)\);/);
    // 托盘认得这几个参数
    const args = readFileSync(here("../../../native/windows/tray/src/TrayArgs.cs"), "utf8");
    for (const a of ["--after-install", "--after-upgrade", "--quit", "--wait"]) expect(args).toContain(`"${a}"`);
  });

  it("[InstallDelete] 只删 {app} 里的程序文件，只在 {app} 是一份 OpenDots 时删", () => {
    for (const l of section("InstallDelete")) {
      if (l.includes("{autodesktop}")) {
        expect(l).toBe('Type: files; Name: "{autodesktop}\\OpenDots.lnk"; Tasks: not desktopicon');
        continue;
      }
      expect(l).toMatch(/^Type: filesandordirs; Name: "\{app\}\\(app|licenses|source|node\\node_modules)"; Check: IsExistingInstall$/);
    }
  });
});

describe("opendots.iss 的卸载部分（7.4、不变量 9）", () => {
  it("删托盘自己的文件（%LOCALAPPDATA%，不是 Roaming 的配置目录）", () => {
    const del = section("UninstallDelete");
    for (const f of ["tray.log", "tray.log.1", "tray-hint-shown"]) expect(del).toContain(`Type: files; Name: "{localappdata}\\OpenDots\\${f}"`);
    for (const l of del) expect(l).toMatch(/Name: "(\{localappdata\}\\OpenDots|\{app\})(\\[^"]*)?"$/);
  });

  it("安装、卸载都碰不到数据目录和配置目录", () => {
    for (const name of ["InstallDelete", "UninstallDelete", "Files", "Dirs"]) {
      for (const l of section(name)) expect(l).not.toMatch(/\.opendots|userappdata|%APPDATA|\{%USERPROFILE|\{userprofile/i);
    }
    // [Code] 里不删文件、不删目录：只改名 node.exe
    expect(code).not.toMatch(/\b(DelTree|DeleteFile|RemoveDir)\s*\(/);
    expect(code.match(/\bRenameFile\(/g)).toHaveLength(2);
    expect(code).not.toMatch(/^\[UninstallRun\]/m);
  });

  it("自启项只删 Run 和 StartupApproved\\Run 下名为 OpenDots 的值，只在指向本安装目录时删", () => {
    expect(code).toContain("RunKey = 'Software\\Microsoft\\Windows\\CurrentVersion\\Run';");
    expect(code).toContain("ApprovedKey = 'Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run';");
    expect(code).toContain("RunValueName = 'OpenDots';");
    const deletes = code.match(/RegDeleteValue\([^)]*\)/g) ?? [];
    expect(deletes.sort()).toEqual(["RegDeleteValue(HKCU, ApprovedKey, RunValueName)", "RegDeleteValue(HKCU, RunKey, RunValueName)"]);
    expect(code).toMatch(/if \(P = ''\) or \(AnsiUppercase\(P\) <> AnsiUppercase\(Mine\)\) then begin\s+Log\('Run 的 OpenDots 值指向别处/);
  });

  it("最后一页写明两个目录和两条命令", () => {
    for (const s of [
      "要彻底删除，手动删掉这两个目录；删掉主密钥后已保存的密钥再也解不开。",
      "不然它们每次启动都会报 MCP 起不来",
      "claude mcp remove --scope user opendots",
      "codex mcp remove opendots",
    ])
      expect(code).toContain(s);
    // 和 opendots-mcp 自己打印的一样（S/cli/mcp-shim.ts，服务名是 SHIM_SERVER_NAME）
    const shim = readFileSync(here("../../../packages/server/src/cli/mcp-shim.ts"), "utf8");
    expect(shim).toContain("`claude mcp remove --scope user ${SHIM_SERVER_NAME}`");
    expect(shim).toContain("`codex mcp remove ${SHIM_SERVER_NAME}`");
    expect(shim).toMatch(/SHIM_SERVER_NAME = "opendots"/);
  });
});

describe("scan-processes.ps1（7.2 第 2、3 步）", () => {
  const codeLines = PS1.split("\n").filter((l) => l.trim() !== "" && !l.trim().startsWith("#"));

  it("代码行只有 ASCII，没有行尾注释、块注释、here-string", () => {
    for (const l of codeLines) {
      expect(l).toMatch(/^[\x20-\x7e]*$/);
      expect(l).not.toMatch(/<#|#>|@'|@"/);
    }
    expect(PS1).not.toMatch(/\r/);
  });

  it("按完整路径的前缀比，不用 -like、-match", () => {
    const joined = codeLines.join("\n");
    expect(joined).not.toMatch(/-[ci]?(like|notlike|match|notmatch)\b/i);
    expect(joined).toContain("Get-CimInstance -ClassName Win32_Process");
    expect(joined).toContain("$ord = [System.StringComparison]::OrdinalIgnoreCase");
    expect(joined).toContain("$exe.StartsWith($prefix, $ord)");
    expect(joined).not.toMatch(/ProcessName|Get-Process -Name|\.Name\b/);
  });

  it("命令行带 opendots-mcp.mjs 的 node.exe 是桥，不杀；只结束自己装的几个 exe", () => {
    const joined = codeLines.join("\n");
    expect(joined).toContain("$cmd.IndexOf('opendots-mcp.mjs', $ord) -ge 0");
    expect(joined).toContain("if ($f.Bridge) { continue }");
    expect(joined).toContain("if (-not $f.Known) {");
    expect(joined).toContain("$ours = @($prefix + 'OpenDots.exe', $prefix + 'odjob.exe')");
    expect(joined.match(/Stop-Process/g)).toHaveLength(1);
    expect(joined).toContain("Stop-Process -InputObject $pr -Force");
    expect(joined).toContain("AddSeconds(5)");
  });

  it("安装目录只从占位符进来，正好一处", () => {
    expect(codeLines.join("\n").split(APP_PLACEHOLDER)).toHaveLength(2);
    expect(PS1).toContain(`$app = ${APP_PLACEHOLDER}`);
  });
});

describe("scan-script.ts（和 helpers.iss 同一算法）", () => {
  it("psQuote：' 和 U+2018～U+201B 都写两个", () => {
    expect(psQuote("C:\\it's")).toBe("'C:\\it''s'");
    expect(psQuote("‘’‚‛")).toBe("'‘‘’’‚‚‛‛'");
    expect(psQuote("[a]*$x`")).toBe("'[a]*$x`'");
  });

  it("嵌进去的脚本去掉了注释和空行，占位符换成加了引号的目录，-EncodedCommand 解回来一样", () => {
    const s = embeddedScanScript(PS1);
    expect(s).not.toMatch(/^\s*#/m);
    expect(s.endsWith("\n")).toBe(true);
    const app = "C:\\Users\\张 三\\it's [x]\\$&";
    const script = scanScriptFor(PS1, app);
    expect(script).toContain(`$app = 'C:\\Users\\张 三\\it''s [x]\\$&'\n`);
    const p = scanParams(PS1, app);
    expect(p.startsWith("-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ")).toBe(true);
    expect(Buffer.from(p.split(" ").at(-1)!, "base64").toString("utf16le")).toBe(script);
    // CreateProcess 的命令行上限 32767 个字符，留足余量
    expect(p.length).toBeLessThan(16_000);
  });

  it("ExtractRunExe 照托盘的认法", () => {
    expect(extractRunExe('"C:\\a b\\OpenDots.exe" --autostart')).toBe("C:\\a b\\OpenDots.exe");
    expect(extractRunExe("C:\\a b\\OpenDots.exe --autostart")).toBe("C:\\a b\\OpenDots.exe");
    expect(extractRunExe('"unterminated')).toBe("");
    // 自测的用例和写死的期望值一致（cases 里自己核对）
    expect(cases(PS1).length).toBeGreaterThan(20);
  });

  it("[Code] 用的就是这一套：helpers.iss 嵌 scan-processes.ps1、拼 -EncodedCommand", () => {
    expect(HELPERS).toContain('#define ScanFile AddBackslash(__DIR__) + "scan-processes.ps1"');
    expect(HELPERS).toContain(`Result := Result + '{#StringChange(ScanLine, "'", "''")}' + #10;`);
    expect(HELPERS).toContain(`StringChangeEx(Script, '${APP_PLACEHOLDER}', PsQuote(App), True);`);
    expect(HELPERS).toContain("Result := '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ' + Base64Utf16Le(Script);");
    expect(code).toContain("ExpandConstant('{sys}\\WindowsPowerShell\\v1.0\\powershell.exe')");
  });
});

describe("lib/inno.ts 的 ISCC 参数（和 .iss 的约定）", () => {
  it("OdVersion、OdCommit、OdStage、OdArch、可选的 OdIcon，/O、/F，最后是 .iss", () => {
    const o = { iss: "/r/scripts/package/windows/opendots.iss", outDir: "/r/release/0.1.0", baseName: "OpenDots-0.1.0-setup-win-x64", stage: "/r/s", version: "0.1.0", commit: "abc" };
    expect(isccArgs({ ...o, icon: "/r/i.ico" }, wineWinPath)).toEqual([
      "/DOdVersion=0.1.0",
      "/DOdCommit=abc",
      "/DOdStage=Z:\\r\\s",
      "/DOdArch=x64",
      "/DOdIcon=Z:\\r\\i.ico",
      "/OZ:\\r\\release\\0.1.0",
      "/FOpenDots-0.1.0-setup-win-x64",
      "Z:\\r\\scripts\\package\\windows\\opendots.iss",
    ]);
    expect(isccArgs({ ...o, icon: null }, wineWinPath)).not.toContainEqual(expect.stringMatching(/OdIcon/));
  });
});
