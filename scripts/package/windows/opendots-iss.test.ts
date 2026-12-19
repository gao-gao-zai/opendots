// SPDX-License-Identifier: GPL-3.0-or-later
// opendots.iss（m6-spec 第 7 节）的文字检查：关键的几行在不在、不该有的没有。真正装、升级、卸载在 tests/smoke-wine.sh 里跑。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installManifestText, isccArgs, wineWinPath, writeInstallManifest } from "../lib/inno.ts";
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

/** [Code] 里一个 function / procedure 的全文（到下一个顶格的 function / procedure 为止）。 */
function fn(name: string): string {
  const m = new RegExp(`^(function|procedure) ${name}\\b`, "m").exec(code);
  if (!m) throw new Error(`[Code] 里没有 ${name}`);
  const rest = code.slice(m.index + 1);
  const next = /^(function|procedure) /m.exec(rest);
  return code.slice(m.index, next ? m.index + 1 + next.index : undefined);
}

describe("opendots.iss 的 [Setup]", () => {
  it("带 BOM 的 UTF-8（Inno 认 BOM 才按 UTF-8 读中文）", () => {
    for (const f of ["./opendots.iss", "./helpers.iss", "./tests/helpers-selftest.iss"]) expect([...raw(f).subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  });

  it("[Code] 里没有以 # 字符开头、接着拼字符串的表达式（Pascal Script 按 AnsiString 折叠，中文变成问号）", () => {
    for (const f of ["./opendots.iss", "./helpers.iss", "./tests/helpers-selftest.iss"]) {
      const bad = text(f)
        .split(/\r?\n/)
        .filter((l) => !l.trim().startsWith("//") && /(\(|:=|,|\bthen|\belse)\s*#\d+(#\d+)*\s*\+/.test(l));
      expect(bad, f).toEqual([]);
    }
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

  it("缺 OdVersion、OdStage、OdManifest 或者 OdStage 里没有 OpenDots.exe 时编不过", () => {
    expect(ISS).toMatch(/#ifndef OdVersion\s+#error/);
    expect(ISS).toMatch(/#ifndef OdStage\s+#error/);
    expect(ISS).toMatch(/#ifndef OdManifest\s+#error/);
    expect(ISS).toMatch(/#if !FileExists\(OdManifest\)\s+#error/);
    expect(ISS).toMatch(/#if !FileExists\(AddBackslash\(OdStage\) \+ "OpenDots\.exe"\)\s+#error/);
  });
});

describe("opendots.iss 的安装部分", () => {
  it("[Run]：postinstall nowait runasoriginaluser，不加 skipifsilent，参数按升级与否选（7.1）", () => {
    const run = section("Run");
    expect(run).toHaveLength(1);
    expect(run[0]).toMatch(/^Filename: "\{app\}\\OpenDots\.exe"; Parameters: "\{code:TrayLaunchParams\}";/);
    expect(run[0]).toMatch(/Flags: postinstall nowait runasoriginaluser;/);
    expect(run[0]).not.toMatch(/runascurrentuser/);
    expect(run[0]).not.toMatch(/skipifsilent/);
    expect(run[0]).toMatch(/Check: ShouldLaunchTray$/);
    expect(code).toMatch(/if IsUpgrade then Result := '--after-upgrade' else Result := '--after-install';/);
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

  it("升级先 --quit --only-self；另一份在跑先问你（7.2 第 0、1 步）", () => {
    const tray = readFileSync(here("../../../native/windows/tray/src/SingleInstance.cs"), "utf8");
    expect(tray).toContain('MutexName = @"Local\\OpenDots.Tray"');
    expect(code).toContain("TrayMutex = 'Local\\OpenDots.Tray';");
    // 升级、卸载只让这一份 exe 起的托盘退出；第 0 步问过你、你选了"是"才不带 --only-self
    expect(code).toContain("QuitSelf = '--quit --only-self --wait 60';");
    expect(code).toContain("QuitAny = '--quit --wait 60';");
    expect(fn("QuitTray")).toContain("Exec(Exe, Params, ExpandConstant('{sys}'), SW_HIDE, ewWaitUntilTerminated, Code)");
    expect(fn("QuitTray")).toContain("Result := Code;");
    const prep = fn("PrepareToInstall");
    expect(prep).toMatch(/Before := CheckForMutexes\(TrayMutex\);\s+Code := QuitTray\(Exe, QuitSelf\);\s+TrayWasOurs := Before and \(\(Code = 0\) or \(Code = 1\)\);/);
    expect(prep).toMatch(/if Code = 3 then\s+AskQuitOtherTray\(/);
    expect(fn("CurUninstallStepChanged")).toContain("Code := QuitTray(AddBackslash(App) + 'OpenDots.exe', QuitSelf);");
    expect(code.match(/QuitTray\([^;]*\)/g)?.filter((c) => !c.includes("QuitSelf") && !c.includes("QuitAny"))).toEqual(["QuitTray(const Exe, Params: String)"]);
    expect(code).toContain("另一份 OpenDots 正在运行。装好以后要先退出它，这一份才会启动。现在退出它吗？");
    // 静默安装（不管带没带 /SUPPRESSMSGBOXES）不弹框，当作"否"
    const ask = fn("AskQuitOtherTray");
    expect(ask).toMatch(/if WizardSilent then\s+Log\('静默安装：当作“否”/);
    expect(ask).toMatch(/else if MsgBox\('另一份 OpenDots 正在运行。[^']*', mbConfirmation, MB_YESNO\) = IDYES then/);
    expect(code).not.toMatch(/SuppressibleMsgBox\(/);
    expect(code).toMatch(/ExtractTemporaryFile\('OpenDots\.exe'\);\s+QuitTray\(ExpandConstant\('\{tmp\}\\OpenDots\.exe'\), QuitAny\);/);
    // 托盘认得这几个参数
    const args = readFileSync(here("../../../native/windows/tray/src/TrayArgs.cs"), "utf8");
    for (const a of ["--after-install", "--after-upgrade", "--after-cancel", "--quit", "--only-self", "--wait"]) expect(args).toContain(`"${a}"`);
  });

  it("往下装之前独占打开托盘、odjob 和沙箱 helper；没装成、文件没动时用 --after-cancel 重新打开（7.2 第 5、6 步）", () => {
    const busy = fn("BusyExe");
    expect(busy).toContain("TFileStream.Create(P, fmOpenReadWrite or fmShareExclusive);");
    expect(busy).toContain("Names[0] := 'OpenDots.exe';");
    expect(busy).toContain("Names[1] := 'odjob.exe';");
    expect(busy).toContain("Names[2] := 'od-sandbox.exe';");
    expect(busy).toContain("SetArrayLength(Names, 3);");
    const clear = fn("ClearInstallDir");
    // 不管列进程成不成功都试；在改名 node.exe（第一处改动）之前
    expect(clear).toMatch(/\n    Busy := BusyExe\(App\);/);
    expect(clear.indexOf("Busy := BusyExe(App);")).toBeLessThan(clear.indexOf("RenameFile("));
    expect(clear).toContain("'OpenDots 还在运行（可能是以管理员身份运行的），请从托盘菜单退出后点重试。'");
    expect(fn("RelaunchTray")).toContain("ExecAsOriginalUser(Exe, '--after-cancel', ExpandConstant('{app}'), SW_SHOWNORMAL, ewNoWait, Code)");
    expect(fn("RelaunchTray")).toMatch(/if CheckForMutexes\(TrayMutex\) then begin/);
    const deinit = fn("DeinitializeSetup");
    expect(deinit).toMatch(/if InstallStarted and not InstallDone and \(TargetKind >= dkInstaller\) then begin[^]*end else if TrayWasOurs and not InstallStarted then\s+(\/\/[^\n]*\s+)?RelaunchTray;/);
    // 照实写：没有装新版，OpenDots 会重新打开；不写"旧版原样留着"
    expect(fn("CancelText")).toContain("'点“取消”就不装新版，OpenDots 会重新打开。'");
    expect(fn("NotInstalled")).toContain("'OpenDots 会重新打开。'");
    expect(code).not.toContain("旧版原样留着");
    expect(code.match(/'--after-upgrade'/g)).toHaveLength(1);
  });

  it("只有挡路的进程才拦：自己的程序、exe 在要写要删的位置上；第一遍结束失败的也算；别的会话的请你去那边退出", () => {
    const scan = fn("RunScan");
    expect(scan).toMatch(/end else if Tag = 'F' then begin\s+[^]*ScanBlockCount := ScanBlockCount \+ 1;/);
    expect(scan).toMatch(/if Pos\('b', Flags\) = 0 then\s+Log\('  不挡路，只记下：/);
    expect(scan).toContain("if Pos('o', Flags) > 0 then ScanOtherSession := True;");
    expect(fn("BlockText")).toContain("请到那个会话或账户里从托盘菜单退出 OpenDots");
    expect(fn("ClearInstallDir")).toContain("if ScanOk and (ScanBlockCount > 0) then begin");
    const un = fn("UninstallClearProcesses");
    expect(un).toContain("if (ScanBridgeCount = 0) and (ScanBlockCount = 0) then Exit;");
    // 最后一页的"（MCP 桥还开着）"只在真的有桥时写
    expect(un).toContain("UninstallLeftBridges := ScanBridgeCount > 0;");
  });

  it("[InstallDelete] 不在拷文件之前删程序目录；桌面图标只在升级、上次选过时删", () => {
    expect(section("InstallDelete")).toEqual(['Type: files; Name: "{autodesktop}\\OpenDots.lnk"; Tasks: not desktopicon; Check: PrevHadDesktopIcon']);
    expect(fn("PrevHadDesktopIcon")).toContain("Result := IsUpgrade and HasTask(PrevTasks, 'desktopicon');");
    expect(ISS).not.toMatch(/filesandordirs/);
  });

  it("以管理员身份运行的安装程序不装：只拦 TokenElevationTypeFull，/ODALLOWELEVATED 只给 wine 冒烟（7.1，v1.0 补）", () => {
    // InitializeSetup 一开头就查，拦下就返回 False（Setup 退出码 1），什么都还没读、没改
    expect(fn("InitializeSetup")).toMatch(/^function InitializeSetup: Boolean;\s+begin\s+Result := False;\s+if RefuseElevated then Exit;\s+PrevAppPath := '';/);
    const r = fn("RefuseElevated");
    expect(r).toContain("Kind := TokenElevationKind;");
    expect(r).toContain("if Kind <> ElevationFull then Exit;");
    expect(r).toMatch(/for I := 1 to ParamCount do\s+if CompareText\(ParamStr\(I\), '\/ODALLOWELEVATED'\) = 0 then begin\s+Log\([^;]*\);\s+Exit;/);
    expect(r).toContain("'请直接双击运行安装程序，不要选“以管理员身份运行”，也不要在管理员终端里运行。");
    expect(r).toContain("if not WizardSilent then MsgBox(Msg, mbError, MB_OK);");
    // 跳过开关在拦下之前；拦下要先写日志（静默安装只看得到日志）
    expect(r.indexOf("ODALLOWELEVATED")).toBeLessThan(r.indexOf("Result := True;"));
    expect(r.indexOf("Log(Msg);")).toBeGreaterThan(r.indexOf("Result := True;"));
    // 不按 IsAdmin 拦：关了 UAC 的机器上 IsAdmin 总是真
    expect(r).not.toMatch(/if [^;]*IsAdmin/);
    // TOKEN_ELEVATION_TYPE 的取值、GetTokenInformation 的信息类（TokenElevationType = 18）、TOKEN_QUERY
    const t = fn("TokenElevationKind");
    expect(t).toContain("OdOpenProcessToken(OdGetCurrentProcess, TokenQueryAccess, Token)");
    expect(t).toMatch(/if OdGetTokenInformation\(Token, TokenElevationTypeClass, V, 4, Len\) then\s+if Len = 4 then Result := V;/);
    expect(t).toContain("OdCloseHandle(Token);");
    for (const c of ["TokenQueryAccess = $0008;", "TokenElevationTypeClass = 18;", "ElevationDefault = 1;", "ElevationFull = 2;", "ElevationLimited = 3;"]) expect(HELPERS).toContain(c);
    expect(HELPERS).toContain("external 'OpenProcessToken@advapi32.dll stdcall'");
    expect(HELPERS).toContain("external 'GetTokenInformation@advapi32.dll stdcall'");
    // 冒烟每一次装都带开关，另有一步不带、看它被拦下
    const smoke = text("./tests/smoke-wine.sh");
    expect(smoke).toMatch(/\/ODALLOWELEVATED/);
    expect(smoke).toContain("以管理员身份运行的，没有安装");
  });

  it("升级只有一个判断：卸载项的 App Path 就是安装目录，OpenDots.exe 也在（7.1）", () => {
    expect(fn("IsUpgrade")).toContain("Result := PrevValid and SamePath(PrevAppPath, WizardDirValue);");
    expect(fn("IsFirstInstall")).toContain("Result := not IsUpgrade;");
    expect(fn("InitializeSetup")).toMatch(/RegQueryStringValue\(HKCU, UninstallKey, 'Inno Setup: App Path', PrevAppPath\)/);
    expect(fn("InitializeSetup")).toContain("PrevValid := FileExists(AddBackslash(PrevAppPath) + 'OpenDots.exe');");
    // 旧的几种判断都不要了
    expect(code).not.toMatch(/PrevInstallFound|IsExistingInstall|IsOpenDotsDir/);
  });

  it("安装目录只能是空目录或 OpenDots 的目录（DecideTarget）", () => {
    const d = fn("DecideTarget");
    const order = [
      "if PrevValid and not SamePath(PrevAppPath, Dir) then",
      "'OpenDots 已经装在 ' + PrevAppPath + '。要换位置，先在 设置→应用 里卸载那一份。'",
      "TargetKind := dkUpgrade",
      "if not DirExists(Dir) then",
      "if (Channel = 'installer') and (FileExists(AddBackslash(Dir) + 'OpenDots.exe') or SamePath(PrevAppPath, Dir)) then",
      "else if Channel = 'zip' then",
      "'安装版请装到别的目录。'",
      "SurveyDir(Dir, '', Others, Residue);",
      "'OpenDots 要装进空目录或原来装 OpenDots 的目录，请换一个（比如在后面加上 \\OpenDots）。'",
      "TargetKind := dkResidue",
      // 7.1（v1.0 补）：前面都能装才实测写不写得进去，写不进去就不能装
      "if (Result = '') and not ProbeWritable(Dir, Base) then begin",
      "if TargetKind = dkUpgrade then",
      "'请先在 设置→应用 里卸载那一份，再重新运行安装程序。'",
      "'OpenDots 按当前用户安装，当前用户写不进 ' + Base + '（Program Files 这类位置要管理员权限）。'",
      "'请换一个目录，比如 ' + ExpandConstant('{autopf}\\OpenDots') + '。'",
      "TargetKind := 0;",
      "if Result <> '' then Log(",
    ];
    let at = 0;
    for (const s of order) {
      const i = d.indexOf(s, at);
      expect(i, s).toBeGreaterThanOrEqual(0);
      at = i;
    }
    // app\server.mjs 不算数；残留只认 node\node.exe、node\node.exe.old-*
    expect(code).not.toMatch(/server\.mjs'\)/);
    expect(fn("IsResidueFile")).toContain("(U = 'NODE\\NODE.EXE') or ((Copy(U, 1, 18) = 'NODE\\NODE.EXE.OLD-')");
    // 有界面时在目录页拦下来，静默安装到 PrepareToInstall 以同样的原因失败
    expect(fn("NextButtonClick")).toMatch(/if CurPageID = wpSelectDir then begin\s+Reason := DecideTarget\(WizardDirValue\);[^]*if \(Reason <> ''\) and not WizardSilent then begin\s+MsgBox\(Reason, mbError, MB_OK\);\s+Result := False;/);
    expect(fn("PrepareToInstall")).toMatch(/Result := DecideTarget\(App\);\s+if Result <> '' then Exit;/);
    // 只在 OpenDots 的目录里列进程、给 node.exe 改名
    expect(fn("PrepareToInstall")).toMatch(/if TargetKind >= dkResidue then\s+Result := ClearInstallDir\(App\)/);
    expect(setup).toContain("DirExistsWarning=no");
  });

  it("装完照文件清单删上一版留下的旧文件，只在四个目录里删，不进 reparse point", () => {
    expect(section("Files")).toContain('Source: "{#OdManifest}"; DestDir: "{tmp}"; DestName: "install-manifest.txt"; Flags: dontcopy');
    const p = fn("PruneOldFiles");
    expect(p.match(/PruneRoot\(App, '[^']*'/g)).toEqual(["PruneRoot(App, 'app\\'", "PruneRoot(App, 'licenses\\'", "PruneRoot(App, 'source\\'", "PruneRoot(App, 'node\\node_modules\\'"]);
    expect(p).toContain("if (Keep.IndexOf('OPENDOTS.EXE') < 0) or (Keep.IndexOf('APP\\SERVER.MJS') < 0) then");
    expect(fn("PruneDir")).toMatch(/if \(FR\.Attributes and FAReparse\) <> 0 then\s+Log\('跳过 reparse point/);
    expect(fn("PruneRoot")).toContain("((FR.Attributes and FAReparse) = 0)");
    expect(code).toContain("FAReparse = $400;");
    expect(fn("CurStepChanged")).toContain("if TargetKind >= dkInstaller then PruneOldFiles(ExpandConstant('{app}'));");
    // 拷到一半失败：说实话
    expect(fn("DeinitializeSetup")).toMatch(/if InstallStarted and not InstallDone and \(TargetKind >= dkInstaller\) then begin[^]*if not WizardSilent then MsgBox\('这次没装完，OpenDots 现在可能不完整，请重新运行安装程序。'/);
    expect(code).not.toContain("旧版还能用");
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
    // [Code] 里只有 PruneDir 删文件、删目录（照清单，只在 {app} 的四个目录里）；
    // ProbeWritable 只删它自己刚建的探测目录和里面的文件；别处只改名 node.exe
    const prune = fn("PruneDir");
    expect(prune.match(/\bDeleteFile\(/g)).toHaveLength(1);
    expect(prune.match(/\bRemoveDir\(/g)).toHaveLength(1);
    const probe = fn("ProbeWritable");
    expect(probe.match(/\b(DelTree|DeleteFile|RemoveDir)\s*\([^)]*\)/g)).toEqual(["DeleteFile(F)", "RemoveDir(Probe)"]);
    expect(probe).toMatch(/until not FileOrDirExists\(Probe\) or \(I > 100\);\s+if not CreateDir\(Probe\) then begin[^]*Exit;\s+end;\s+F := AddBackslash\(Probe\) \+ 'probe\.tmp';/);
    // 探测目录不以 node 开头：SurveyDir、IsResidueFile 不会把它当成上次卸载的残留
    expect(probe).toContain("Probe := AddBackslash(Base) + 'opendots-write-probe-' + Stamp + '-' + IntToStr(I);");
    expect(code.replace(prune, "").replace(probe, "")).not.toMatch(/\b(DelTree|DeleteFile|RemoveDir)\s*\(/);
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
    // 不变量 8：Run 的值还在（删不掉）时不删 StartupApproved
    const d = fn("DeleteAutostartIfOurs");
    const guard = d.indexOf("if RegValueExists(HKCU, RunKey, RunValueName) then begin");
    expect(guard).toBeGreaterThan(d.indexOf("RegDeleteValue(HKCU, RunKey, RunValueName)"));
    expect(guard).toBeLessThan(d.indexOf("RegDeleteValue(HKCU, ApprovedKey, RunValueName)"));
    expect(d).toMatch(/AutostartLeft := V;[^]*Exit;/);
  });

  it("最后一页只查几样自己的文件，不递归，别的文件不叫你删", () => {
    const c = fn("CollectLeftovers");
    expect(c.match(/CollectLeftovers\(/g)).toHaveLength(1);
    expect(c).toContain("(U = 'OPENDOTS.EXE') or (U = 'ODJOB.EXE') or (U = 'FIRST-RUN.JSON')");
    expect(c).toContain("IsResidueFile('node\\' + FR.Name)");
    expect(c).toContain("FAReparse");
    const s = fn("ShowUninstallSummary");
    expect(s).toContain("'安装目录 ' + App + ' 里还有不是 OpenDots 装的文件，没有动。'");
    expect(s).toContain("'  实际的数据目录：' + Moved");
    expect(s).toContain("删配置目录之前先记下 data-dir.json 里的 dataDir");
    expect(s).toMatch(/if UninstallLeftBridges then Text := Text \+ '（MCP 桥还开着）'\s+else if UninstallLeftProcs then Text := Text \+ '（还有程序在运行）';/);
    expect(fn("ReadDataDir")).toContain("JsonStringField(Utf8Decode(Raw), 'dataDir', Dir)");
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
    // 只结束自己装的几个 exe（$ours 正好两项）：scan-processes.test.ts 用 pwsh 真跑
    expect(joined.match(/Stop-Process/g)).toHaveLength(1);
    expect(joined).toContain("Stop-Process -InputObject $pr -Force");
    expect(joined).toContain("AddSeconds(5)");
  });

  it("别的会话里的不结束；挡路的只有自己的程序和要写、要删的位置上的；祖先里的 OpenDots.exe 不跳过", () => {
    const joined = codeLines.join("\n");
    expect(joined).toContain("$mySession = [System.Diagnostics.Process]::GetCurrentProcess().SessionId");
    expect(joined).toContain("$other = ($null -eq $p.SessionId) -or ([int]$p.SessionId -ne $mySession)");
    // 先跳过桥、不认识的、别的会话的，再结束
    const first = joined.slice(joined.indexOf("foreach ($f in @(Scan)) {"));
    const stop = first.indexOf("Stop-Process");
    for (const s of ["if ($f.Bridge) { continue }", 'if (-not $f.Known) { Write-Output ("U`t" + $line); continue }', 'if ($f.Other) { Write-Output ("O`t" + $line); continue }']) {
      const i = first.indexOf(s);
      expect(i, s).toBeGreaterThanOrEqual(0);
      expect(i, s).toBeLessThan(stop);
    }
    // $areas、$ours 有几项、每种进程是结束还是挡路：scan-processes.test.ts 用 pwsh 真跑（只比原文看不出逗号的优先级）
    expect(joined).toContain("Blocks = ($known -or (InArea $exe))");
    expect(joined).toContain("return ($rest.StartsWith('unins', $ord) -and $rest.EndsWith('.exe', $ord))");
    expect(joined).toContain("if ($anc.ContainsKey($id) -and (-not $known)) { continue }");
    expect(joined).toContain("if ($f.Blocks) { $flags += 'b' }");
    expect(joined).toContain("if ($f.Other) { $flags += 'o' }");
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
  it("产品文本版本和托盘用相同的 12 位短 SHA，超过 50 个字符拒绝编译", () => {
    const o = {
      iss: "/setup.iss", outDir: "/out", baseName: "OpenDots", stage: "/stage", manifest: "/manifest",
      version: "0.1.0-rc.1", commit: "3b9187a6372c123fd2d409c7511ce6276c39e144",
    };
    expect(setup).toContain("VersionInfoProductTextVersion={#OdVersion}+{#OdCommit}");
    for (const toWin of [wineWinPath, (p: string) => p]) {
      const args = isccArgs(o, toWin);
      expect(args).toContain("/DOdVersion=0.1.0-rc.1");
      expect(args).toContain("/DOdCommit=3b9187a6372c");
      const version = o.version.padEnd(37, "1");
      expect(isccArgs({ ...o, version }, toWin)).toContain(`/DOdVersion=${version}`);
      expect(() => isccArgs({ ...o, version: version + "1" }, toWin)).toThrow("VersionInfoProductTextVersion");
    }
  });

  it("OdVersion、OdCommit、OdStage、OdArch、可选的 OdIcon、OdManifest，/O、/F，最后是 .iss", () => {
    const o = { iss: "/r/scripts/package/windows/opendots.iss", outDir: "/r/release/0.1.0", baseName: "OpenDots-0.1.0-setup-win-x64", stage: "/r/s", version: "0.1.0", commit: "abc", manifest: "/r/m.txt" };
    expect(isccArgs({ ...o, icon: "/r/i.ico" }, wineWinPath)).toEqual([
      "/DOdVersion=0.1.0",
      "/DOdCommit=abc",
      "/DOdStage=Z:\\r\\s",
      "/DOdArch=x64",
      "/DOdIcon=Z:\\r\\i.ico",
      "/DOdManifest=Z:\\r\\m.txt",
      "/OZ:\\r\\release\\0.1.0",
      "/FOpenDots-0.1.0-setup-win-x64",
      "Z:\\r\\scripts\\package\\windows\\opendots.iss",
    ]);
    expect(isccArgs({ ...o, icon: null }, wineWinPath)).not.toContainEqual(expect.stringMatching(/OdIcon/));
  });
});

describe("lib/inno.ts 的文件清单（OdManifest）", () => {
  it("分隔符是 \\，目录以 \\ 结尾，排好序，一行一个", () => {
    expect(installManifestText([{ rel: "app/server.mjs", dir: false }, { rel: "app", dir: true }, { rel: "OpenDots.exe", dir: false }, { rel: "node/node_modules/a b/中.js", dir: false }])).toBe(
      "OpenDots.exe\napp\\\napp\\server.mjs\nnode\\node_modules\\a b\\中.js\n",
    );
  });

  it("照 stage 写清单；不能写在 stage 里", async () => {
    const root = await mkdtemp(join(tmpdir(), "od-manifest-"));
    try {
      const stage = join(root, "stage");
      await mkdir(join(stage, "app", "sub"), { recursive: true });
      await writeFile(join(stage, "OpenDots.exe"), "x");
      await writeFile(join(stage, "app", "server.mjs"), "x");
      await writeFile(join(stage, "app", "sub", "y.js"), "x");
      const out = join(root, "install-manifest.txt");
      expect(await writeInstallManifest(stage, out)).toBe(5);
      expect(await readFile(out, "utf8")).toBe("OpenDots.exe\napp\\\napp\\server.mjs\napp\\sub\\\napp\\sub\\y.js\n");
      await expect(writeInstallManifest(stage, join(stage, "m.txt"))).rejects.toThrow(/不能写在 stage 里/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
