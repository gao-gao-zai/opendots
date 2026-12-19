; SPDX-License-Identifier: GPL-3.0-or-later
; OpenDots 的 Windows 安装程序（m6-spec 第 7 节）。Inno Setup 7.1.1。
;
; 由 scripts/package/build.ts 第 8 步调 ISCC 编（参数由 scripts/package/lib/inno.ts 的 isccArgs 拼）：
;   ISCC /DOdVersion=<版本> /DOdCommit=<commit> /DOdStage=<组装好的目录> /DOdArch=x64 [/DOdIcon=<ico>]
;        /DOdManifest=<文件清单> /O<输出目录> /FOpenDots-<版本>-setup-win-x64 opendots.iss
; OdStage 是组装好的安装版目录（2.1 的布局：OpenDots.exe、odjob.exe、od-sandbox.exe、node\、app\、licenses\、source\），原样装进 {app}。
; OdManifest 是 OdStage 的文件清单（lib/inno.ts 的 writeInstallManifest），装完照它删上一版留下的旧文件。
;
; 对照 spec 的位置：
;   7.1  [Setup]（PrivilegesRequired=lowest、{autopf}、AppId、HKCU 卸载项）、[Icons]、[Tasks]、[Run]；
;        [Code] DecideTarget：安装目录只能是空目录或 OpenDots 自己的目录，升级只认卸载项指向的那个目录，
;        还要当前用户写得进去（ProbeWritable）；InitializeSetup → RefuseElevated：以管理员身份运行的不装
;   6.4  [Tasks] autostart、[Code] WriteFirstRunJson
;   7.2  [Setup] CloseApplications=no；[Code] PrepareToInstall → QuitTray（--only-self）、ClearInstallDir（RunScan、
;        BusyExe 独占打开、改名 node.exe）；CurStepChanged(ssPostInstall) → PruneOldFiles（不在拷文件之前整目录删）；
;        没装成：DeinitializeSetup → RelaunchTray（--after-cancel），拷到一半失败照实说
;        第 0 步（v0.6）：[Code] PrepareToInstall 里 CheckForMutexes、AskQuitOtherTray，CurPageChanged 的说明
;   7.4  [Code] CurUninstallStepChanged（usUninstall：QuitTray（--only-self）、UninstallClearProcesses、DeleteAutostartIfOurs；
;        usDone：ShowUninstallSummary）、[UninstallDelete]
; 列进程的 PowerShell 在同目录的 scan-processes.ps1，编译时逐行嵌进 [Code] 的 ScanScriptTemplate（helpers.iss）。
; 文件是带 BOM 的 UTF-8（Inno 认 BOM 才按 UTF-8 读中文）。

#ifndef OdVersion
  #error 缺 /DOdVersion=<版本>（scripts/package/lib/inno.ts 的 isccArgs）
#endif
#ifndef OdStage
  #error 缺 /DOdStage=<组装好的安装目录>（scripts/package/lib/inno.ts 的 isccArgs）
#endif
#ifndef OdManifest
  #error 缺 /DOdManifest=<文件清单>（scripts/package/lib/inno.ts 的 writeInstallManifest）
#endif
#ifndef OdCommit
  #define OdCommit "unknown"
#endif
#ifndef OdArch
  #define OdArch "x64"
#endif
#if OdArch != "x64"
  #error 只支持 /DOdArch=x64
#endif
#if !FileExists(AddBackslash(OdStage) + "OpenDots.exe")
  #error OdStage 里没有 OpenDots.exe（托盘没编出来时 build.ts 不该调 ISCC）
#endif
#if !FileExists(OdManifest)
  #error 找不到 OdManifest 给的文件清单
#endif

; AppId 固定，以后的版本都用这一个（7.1）。卸载项在 HKCU\...\Uninstall\{AppId}_is1。
#define AppGuid "483C156A-77A7-4A0C-95D8-7710E49CF4C8"
#define AppIdBraced "{" + AppGuid + "}"
; [Setup] 的 AppId 里 { 要写成 {{
#define AppIdEscaped "{{" + AppGuid + "}"

; 版本信息只认 4 段数字：去掉 -beta.1、+meta 这类后缀
#define OdNumVer OdVersion
#if Pos("-", OdNumVer) > 0
  #define OdNumVer Copy(OdNumVer, 1, Pos("-", OdNumVer) - 1)
#endif
#if Pos("+", OdNumVer) > 0
  #define OdNumVer Copy(OdNumVer, 1, Pos("+", OdNumVer) - 1)
#endif

[Setup]
AppId={#AppIdEscaped}
AppName=OpenDots
AppVersion={#OdVersion}
AppVerName=OpenDots {#OdVersion}
AppPublisher=OpenDots
AppCopyright=Copyright (C) 2026 gao-gao-zai (GPL-3.0-or-later)
VersionInfoVersion={#OdNumVer}
VersionInfoProductVersion={#OdNumVer}
VersionInfoProductTextVersion={#OdVersion}+{#OdCommit}
VersionInfoDescription=OpenDots 安装程序
; 7.1：按当前用户装，不要管理员权限，不让你在界面上改成给所有用户装。
; 这只是不主动要权限：以管理员身份运行的，[Code] 的 InitializeSetup 不装（RefuseElevated）
PrivilegesRequired=lowest
DefaultDirName={autopf}\OpenDots
; 升级时沿用上次的目录，不再问
DisableDirPage=auto
; 目录已经存在时不用 Inno 那句通用的"仍要安装吗"：[Code] 的 DecideTarget 自己查，不是空目录、也不是 OpenDots 的目录就拒绝
DirExistsWarning=no
DisableProgramGroupPage=yes
; 7.2：关掉 Restart Manager（后台的 node 没有窗口，靠不住），由 [Code] 自己让托盘退出、结束没退干净的进程
CloseApplications=no
RestartApplications=no
SetupArchitecture=x64
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
WizardStyle=modern dynamic
ShowLanguageDialog=no
LanguageDetectionMethod=none
Compression=lzma2/max
SolidCompression=yes
SetupLogging=yes
SetupMutex=OpenDotsSetup{#AppGuid}
UninstallDisplayName=OpenDots
UninstallDisplayIcon={app}\OpenDots.exe
#ifdef OdIcon
SetupIconFile={#OdIcon}
#endif
; build.ts 用 /O、/F 覆盖这两项；直接跑 ISCC 时写到被忽略的 release\inno
OutputDir=..\..\..\release\inno
OutputBaseFilename=OpenDots-{#OdVersion}-setup-win-x64

[Languages]
Name: "chs"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"

[Messages]
ConfirmUninstall=要卸载 %1 吗？%n%n只删程序。你的数据目录和配置目录（主密钥、令牌文件）都不删，卸载完会告诉你它们在哪里。

[Tasks]
; 6.4：只在第一次安装时出现，默认勾上；升级时不出现、不改你的设置。勾没勾只写进 {app}\first-run.json，安装程序不写注册表
Name: "autostart"; Description: "登录时启动 OpenDots"; Check: IsFirstInstall
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[InstallDelete]
; 不在拷文件之前整目录删程序文件：拷到一半失败时 {app} 里至少还是全套。上一版留下、这一版没有的文件，
; 装完由 [Code] 的 PruneOldFiles 照文件清单删（只删 app\、licenses\、source\、node\node_modules\ 下面的）。
; 桌面图标：只在升级、上一次选了桌面图标、这一次没选时，删上一版建的那个。第一次安装不碰你桌面上的 OpenDots.lnk。
Type: files; Name: "{autodesktop}\OpenDots.lnk"; Tasks: not desktopicon; Check: PrevHadDesktopIcon

[Files]
; OpenDots.exe 放第一条：固实压缩时 PrepareToInstall 里 ExtractTemporaryFile 取它最快
Source: "{#OdStage}\OpenDots.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#OdStage}\*"; Excludes: "\OpenDots.exe"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
; 文件清单：不装进 {app}，装完由 PruneOldFiles 用 ExtractTemporaryFile 取出来
Source: "{#OdManifest}"; DestDir: "{tmp}"; DestName: "install-manifest.txt"; Flags: dontcopy

[Icons]
Name: "{autoprograms}\OpenDots"; Filename: "{app}\OpenDots.exe"; WorkingDir: "{app}"
Name: "{autodesktop}\OpenDots"; Filename: "{app}\OpenDots.exe"; WorkingDir: "{app}"; Tasks: desktopicon

[Run]
; 7.1：不加 skipifsilent，静默升级后也拉起托盘。第一次装带 --after-install（托盘打开一次网页），升级带 --after-upgrade（只弹气泡）。
; 另一份 OpenDots 还在跑时不拉（ShouldLaunchTray）：单实例会把参数转给那一份，这一份起不来（7.2 第 0 步）。
; runasoriginaluser 是 postinstall 的默认，写明而已：安装程序是你自己提权启动的（以管理员身份运行）时它降不了权，
; 所以那种情况 InitializeSetup 直接不装（RefuseElevated）
Filename: "{app}\OpenDots.exe"; Parameters: "{code:TrayLaunchParams}"; WorkingDir: "{app}"; Description: "{cm:LaunchProgram,OpenDots}"; Flags: postinstall nowait runasoriginaluser; Check: ShouldLaunchTray

[UninstallDelete]
; 7.4：托盘自己的日志、轮换下来的上一份、"在任务栏右下角"气泡的标记（都在 %LOCALAPPDATA%\OpenDots，不是 Roaming 的配置目录）
Type: files; Name: "{localappdata}\OpenDots\tray.log"
Type: files; Name: "{localappdata}\OpenDots\tray.log.1"
Type: files; Name: "{localappdata}\OpenDots\tray-hint-shown"
Type: dirifempty; Name: "{localappdata}\OpenDots"
; 托盘还没读的 first-run.json、升级时改名让路的旧 node.exe（7.2 第 4 步；桥还开着时删不掉，最后一页列出来）
Type: files; Name: "{app}\first-run.json"
Type: files; Name: "{app}\node\node.exe.old-*"
Type: dirifempty; Name: "{app}\node"
Type: dirifempty; Name: "{app}"

[Code]
// 卸载不用 [UninstallRun]：Inno 先调 CurUninstallStepChanged(usUninstall)，后跑 [UninstallRun]，
// 而结束进程、删自启项都得排在 --quit 之后，所以 7.4 的 --quit 也放在 usUninstall 里由代码跑（顺序见 QuitTray 的调用处）。

const
  TrayMutex = 'Local\OpenDots.Tray';
  RunKey = 'Software\Microsoft\Windows\CurrentVersion\Run';
  ApprovedKey = 'Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run';
  RunValueName = 'OpenDots';
  UninstallKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{#AppIdBraced}_is1';
  // 7.2 第 1 步、7.4：升级、卸载只让这一份 exe 起的托盘退出（5.4 的 --only-self）；第 0 步问过你、你选了"是"，用 QuitAny
  QuitSelf = '--quit --only-self --wait 60';
  QuitAny = '--quit --wait 60';
  // FILE_ATTRIBUTE_REPARSE_POINT（junction、符号链接）：不进去、不删、不列
  FAReparse = $400;
  // 安装目录是哪一种（DecideTarget 定）。0 = 还没定，或者不能装进去
  dkEmpty = 1;       // 不存在，或者是空的
  dkResidue = 2;     // 只剩上次卸载留下的 node\node.exe、node\node.exe.old-*（卸载时 MCP 桥开着，你选了跳过）
  dkInstaller = 3;   // 安装版的 OpenDots（app\build.json 的 channel 是 installer），OpenDots.exe 在、或者卸载项登记的就是它
                     // （OpenDots.exe 不见了），但不是升级：按第一次安装
  dkUpgrade = 4;     // 卸载项的 App Path 就是它，OpenDots.exe 也在：升级

var
  PrevAppPath: String;        // 卸载项记的上一次的安装目录（没有就是空）
  PrevValid: Boolean;         // PrevAppPath 里 OpenDots.exe 还在
  PrevTasks: String;          // 上一次选的任务（卸载项的 Inno Setup: Selected Tasks）
  TargetDir: String;          // DecideTarget 最近一次看的目录
  TargetKind: Integer;        // DecideTarget 的结论（dk*）
  OtherTrayChecked: Boolean;
  OtherTrayRunning: Boolean;  // 装完时会话里还有托盘在跑（另一份，或者没退掉的旧版）
  RenamedNode: String;        // node.exe 改成的名字；没装完就失败时 DeinitializeSetup 改回来
  InstallStarted: Boolean;    // 进了 ssInstall：开始改 {app} 里的文件了
  InstallDone: Boolean;
  TrayWasOurs: Boolean;       // 升级前在跑的托盘是这一份（--quit --only-self 让它退了）：没装成、文件又没动时重新拉起
  AutostartNote: TNewStaticText;
  TasksListShrunk: Boolean;
  // 最近一次 RunScan 的结果
  ScanOk: Boolean;
  ScanError: String;
  ScanBridgeCount: Integer;
  ScanBridgePids: String;
  ScanBlockCount: Integer;    // 挡路的：自己的程序，或者 exe 在要写、要删的位置上（第一遍结束失败的也算）
  ScanBlocks: String;
  ScanOtherSession: Boolean;  // 挡路的里面有在别的会话或账户里的
  ScanFailedPids: String;     // 第一遍结束失败的进程号（;1;2; 这样），复查时不再重复列
  // 卸载
  UninstallLeftBridges: Boolean;
  UninstallLeftProcs: Boolean;
  AutostartLeft: String;      // 删不掉的 Run 值（最后一页告诉你）

#include "helpers.iss"

// ---------- 列进程、结束进程（7.2 第 2、3 步） ----------

// 跑一遍 scan-processes.ps1：结束 {app} 下没退干净的自己的程序（不碰 MCP 桥，不碰别的会话里的），再复查一遍还剩什么。
// 挡路的只有自己的程序、exe 在要写要删的位置上的；别的只写日志（7.2 第 3 步，v0.7）
procedure RunScan(const App: String);
var
  Params, Line, Tag, Path, Flags, Why: String;
  Output: TExecOutput;
  Code, I: Integer;
  F: TArrayOfString;
begin
  ScanOk := False;
  ScanError := '';
  ScanBridgeCount := 0;
  ScanBridgePids := '';
  ScanBlockCount := 0;
  ScanBlocks := '';
  ScanOtherSession := False;
  ScanFailedPids := ';';
  Params := ScanParams(App);
  Log('列进程：' + PowerShellExe + ' ' + Params);
  try
    if not ExecAndCaptureOutput(PowerShellExe, Params, ExpandConstant('{sys}'), SW_HIDE, ewWaitUntilTerminated, Code, Output) then begin
      ScanError := '起不来 PowerShell：' + SysErrorMessage(Code);
      Log(ScanError);
      Exit;
    end;
  except
    ScanError := '起不来 PowerShell：' + GetExceptionMessage;
    Log(ScanError);
    Exit;
  end;
  Log('PowerShell 退出码 ' + IntToStr(Code) + '，输出 ' + IntToStr(GetArrayLength(Output.StdOut)) + ' 行');
  for I := 0 to GetArrayLength(Output.StdErr) - 1 do
    Log('  stderr: ' + Output.StdErr[I]);
  for I := 0 to GetArrayLength(Output.StdOut) - 1 do begin
    Line := Trim(Output.StdOut[I]);
    if Line = '' then Continue;
    Log('  ' + Line);
    if Line = 'OD-SCAN-OK' then begin
      ScanOk := True;
      Continue;
    end;
    if Copy(Line, 1, 12) = 'OD-SCAN-ERR ' then begin
      ScanError := Unesc(Copy(Line, 13, Length(Line)));
      Continue;
    end;
    F := StringSplit(Line, [#9], stAll);
    if GetArrayLength(F) < 3 then Continue;
    Tag := F[0];
    Path := Unesc(F[2]);
    // 第 4 个字段：F 是结束失败的原因，S 是标记（行尾的 Tab 被 Trim 去掉时就是没有标记）
    Flags := '';
    if GetArrayLength(F) > 3 then Flags := F[3];
    if Tag = 'B' then begin
      ScanBridgeCount := ScanBridgeCount + 1;
      if ScanBridgePids <> '' then ScanBridgePids := ScanBridgePids + '、';
      ScanBridgePids := ScanBridgePids + F[1];
    end else if Tag = 'F' then begin
      // 第一遍结束失败的也挡路（复查时它可能刚好退了，宁可让你再点一次重试）
      Why := Unesc(Flags);
      ScanBlockCount := ScanBlockCount + 1;
      ScanFailedPids := ScanFailedPids + F[1] + ';';
      ScanBlocks := ScanBlocks + '  ' + Path + '（进程号 ' + F[1] + '，结束不了：' + Why + '）' + #13#10;
    end else if Tag = 'S' then begin
      if Pos('b', Flags) = 0 then
        Log('  不挡路，只记下：' + Path + '（进程号 ' + F[1] + '）')
      else begin
        if Pos('o', Flags) > 0 then ScanOtherSession := True;
        if Pos(';' + F[1] + ';', ScanFailedPids) = 0 then begin
          ScanBlockCount := ScanBlockCount + 1;
          ScanBlocks := ScanBlocks + '  ' + Path + '（进程号 ' + F[1] + Pick(Pos('o', Flags) > 0, '，在别的会话或账户里', '') + '）' + #13#10;
        end;
      end;
    end;
  end;
  if ScanOk then
    Log('复查：MCP 桥 ' + IntToStr(ScanBridgeCount) + ' 个，挡路的 ' + IntToStr(ScanBlockCount) + ' 个' +
      Pick(ScanOtherSession, '（有的在别的会话或账户里）', ''))
  else begin
    if ScanError = '' then
      ScanError := 'PowerShell 没有输出 OD-SCAN-OK（退出码 ' + IntToStr(Code) + '）';
    Log('列不出进程：' + ScanError);
  end;
end;

// 挡路的进程，请你怎么处理
function BlockText: String;
begin
  if ScanOtherSession then
    Result := '下面这些 OpenDots 的程序在别的会话或账户里运行（比如另一个登录的账户、远程桌面），安装程序不结束它们：' + #13#10#13#10 +
      ScanBlocks + #13#10 + '请到那个会话或账户里从托盘菜单退出 OpenDots，关掉其余的程序后点“重试”。'
  else
    Result := '下面这些从安装目录启动的程序还在运行（结束不了，或者不是 OpenDots 装的、但在要覆盖或删除的位置上）：' + #13#10#13#10 +
      ScanBlocks + #13#10 + '请关掉它们后点“重试”。';
end;

// 7.2 第 1 步：OpenDots.exe <Params>，返回退出码（起不来是 -1）。Params 是 QuitSelf（升级、卸载）或 QuitAny（第 0 步问过你以后）。
// 0 = 托盘退了或者本来没在跑，1 = 60 秒没退完或者打不开，2 = 参数不对，
// 3 = 在跑的是另一份（--only-self 不让它退），4 = 认不出在跑的托盘是哪一份（--only-self 不让它退）。
// 认不得 --only-self 的旧版托盘把它当成不认识的参数忽略，照 --quit --wait 60 退出
function QuitTray(const Exe, Params: String): Integer;
var
  Code: Integer;
begin
  Result := -1;
  Log('跑 "' + Exe + '" ' + Params);
  if not Exec(Exe, Params, ExpandConstant('{sys}'), SW_HIDE, ewWaitUntilTerminated, Code) then begin
    Log('起不来（' + SysErrorMessage(Code) + '），接着按路径结束');
    Exit;
  end;
  Result := Code;
  case Code of
    0: Log('--quit 退出码 0：托盘退了，或者本来就没在跑');
    1: Log('--quit 退出码 1：60 秒内没退完（或者打不开它），接着按路径结束');
    2: Log('--quit 退出码 2：参数不对，接着按路径结束');
    3: Log('--quit 退出码 3：在跑的是另一份 OpenDots，没让它退');
    4: Log('--quit 退出码 4：认不出在跑的托盘是哪一份（可能是以管理员身份运行的），没让它退');
  else
    Log('--quit 退出码 ' + IntToStr(Code) + '，接着按路径结束');
  end;
end;

// 按钮是"重试"和 Second（"取消"或"跳过"）；静默加 /SUPPRESSMSGBOXES 时当作点了 Second
function AskRetry(const Instruction, Text, Second: String): Boolean;
begin
  Log('问你：' + Instruction + ' / ' + Text);
  Result := SuppressibleTaskDialogMsgBox(Instruction, Text, mbError, MB_RETRYCANCEL, ['重试', Second], 0, IDCANCEL) = IDRETRY;
  if Result then Log('你点了重试') else Log('你点了' + Second);
end;

function OldNodeName(const Node: String): String;
var
  Base: String;
  N: Integer;
begin
  Base := Node + '.old-' + GetDateTimeString('yyyymmdd-hhnnss', '-', '-');
  Result := Base;
  N := 2;
  while FileExists(Result) do begin
    Result := Base + '-' + IntToStr(N);
    N := N + 1;
  end;
end;

// ---------- 安装目录是不是 OpenDots 的（7.1、7.2，不变量 9） ----------

// 上次卸载时 MCP 桥占着、留下来的：node\node.exe、node\node.exe.old-*（Rel 是相对 {app} 的路径）
function IsResidueFile(const Rel: String): Boolean;
var
  U: String;
begin
  U := Uppercase(Rel);
  Result := (U = 'NODE\NODE.EXE') or ((Copy(U, 1, 18) = 'NODE\NODE.EXE.OLD-') and (Pos('\', Copy(U, 6, Length(U))) = 0));
end;

// 看目录里有什么：Others 是上面那几个以外的文件（reparse point 也算），看到一个就停；Residue 是那几个的个数
procedure SurveyDir(const Dir, Rel: String; var Others, Residue: Integer);
var
  FR: TFindRec;
  More: Boolean;
begin
  if not FindFirst(AddBackslash(Dir) + '*', FR) then Exit;
  try
    More := True;
    while More and (Others = 0) do begin
      if (FR.Name <> '.') and (FR.Name <> '..') then begin
        if (FR.Attributes and FAReparse) <> 0 then
          Others := Others + 1
        else if (FR.Attributes and FILE_ATTRIBUTE_DIRECTORY) <> 0 then
          SurveyDir(AddBackslash(Dir) + FR.Name, Rel + FR.Name + '\', Others, Residue)
        else if IsResidueFile(Rel + FR.Name) then
          Residue := Residue + 1
        else
          Others := Others + 1;
      end;
      if Others = 0 then More := FindNext(FR);
    end;
  finally
    FindClose(FR);
  end;
end;

// app\build.json 的 channel（installer / zip）；没有或者读不出来是空串
function BuildChannel(const App: String): String;
var
  Raw: AnsiString;
  V: String;
begin
  Result := '';
  if LoadStringFromFile(AddBackslash(App) + 'app\build.json', Raw) then
    if JsonStringField(Utf8Decode(Raw), 'channel', V) then Result := V;
end;

function KindText(const Kind: Integer): String;
begin
  case Kind of
    dkEmpty: Result := '空的或者还不存在：第一次安装';
    dkResidue: Result := '只剩上次卸载留下的 node\node.exe：第一次安装，照样给 node.exe 改名让路';
    dkInstaller: Result := '是安装版的 OpenDots，但不是卸载项登记的、OpenDots.exe 还在的那一份：按第一次安装';
    dkUpgrade: Result := '卸载项指向它，OpenDots.exe 也在：升级';
  else
    Result := '？';
  end;
end;

// 定下安装目录以后看能不能装进去（有界面时在目录页点"下一步"时，跳过目录页和静默安装时在 PrepareToInstall）。
// 返回空串 = 能装，TargetKind 是哪一种；否则是不能装的原因。
// 不改任何已有的东西，只建一个探测用的临时目录、马上删（ProbeWritable，v1.0 补）
function DecideTarget(const Dir: String): String;
var
  Others, Residue: Integer;
  Channel, Base: String;
begin
  Result := '';
  TargetDir := Dir;
  TargetKind := 0;
  if PrevValid and not SamePath(PrevAppPath, Dir) then
    // 换了位置：原来那份会变成没人登记的孤儿目录
    Result := 'OpenDots 已经装在 ' + PrevAppPath + '。要换位置，先在 设置→应用 里卸载那一份。'
  else if PrevValid then
    TargetKind := dkUpgrade
  else if not DirExists(Dir) then
    TargetKind := dkEmpty
  else begin
    Channel := BuildChannel(Dir);
    if (Channel = 'installer') and (FileExists(AddBackslash(Dir) + 'OpenDots.exe') or SamePath(PrevAppPath, Dir)) then
      TargetKind := dkInstaller
    else if Channel = 'zip' then
      Result := '这里是压缩包版的 OpenDots：' + Dir + #13#10 + '安装版请装到别的目录。'
    else begin
      Others := 0;
      Residue := 0;
      SurveyDir(Dir, '', Others, Residue);
      if Others > 0 then
        Result := '这个目录里已经有别的文件：' + Dir + #13#10 +
          'OpenDots 要装进空目录或原来装 OpenDots 的目录，请换一个（比如在后面加上 \OpenDots）。'
      else if Residue > 0 then
        TargetKind := dkResidue
      else
        TargetKind := dkEmpty;
    end;
  end;
  // 7.1（v1.0 补）：用这个进程的令牌实测写不写得进去（不按路径判断：以管理员身份运行时 Program Files 本来就写得进去）。
  // 不查的话，选了 C:\Program Files\OpenDots 这类位置要到拷文件时才报"拒绝访问"；升级时会先在给 node.exe 改名那一步
  // 报成"被别的程序占着"。在退出托盘、列进程之前查
  if (Result = '') and not ProbeWritable(Dir, Base) then begin
    if TargetKind = dkUpgrade then
      Result := 'OpenDots 装在 ' + Dir + '，当前用户写不进这个目录（可能是以前以管理员身份装的）。' + #13#10 +
        '请先在 设置→应用 里卸载那一份，再重新运行安装程序。'
    else
      Result := 'OpenDots 按当前用户安装，当前用户写不进 ' + Base + '（Program Files 这类位置要管理员权限）。' + #13#10 +
        '请换一个目录，比如 ' + ExpandConstant('{autopf}\OpenDots') + '。';
    TargetKind := 0;
  end;
  if Result <> '' then Log('不能装进 ' + Dir + '：' + Result)
  else Log('安装目录 ' + Dir + '：' + KindText(TargetKind));
end;

// 升级的唯一判断（7.1、6.4）：卸载项的 App Path 就是现在的安装目录，那里的 OpenDots.exe 也在。
// 第 0 步、[Tasks]、first-run.json、--after-install / --after-upgrade、桌面图标都用它
function IsUpgrade: Boolean;
begin
  Result := PrevValid and SamePath(PrevAppPath, WizardDirValue);
end;

function IsFirstInstall: Boolean;
begin
  Result := not IsUpgrade;
end;

function PrevHadDesktopIcon: Boolean;
begin
  Result := IsUpgrade and HasTask(PrevTasks, 'desktopicon');
end;

// 点"取消"会怎样（7.2 第 6 步，v0.7）：这时还没改任何文件；托盘是我们让它退的，就会重新打开
function CancelText: String;
begin
  if TrayWasOurs then
    Result := '点“取消”就不装新版，OpenDots 会重新打开。'
  else if TargetKind >= dkInstaller then
    Result := '点“取消”就不装新版，已经装的 OpenDots 不变。'
  else
    Result := '点“取消”就不装。';
end;

// PrepareToInstall 返回的原因（安装程序显示它，然后只能退出）。
// 不写成 #13#10 + '中文' 这样以 # 字符开头的常量表达式：Pascal Script 按 AnsiString 折叠，中文变成问号（wine 里实测）
function NotInstalled(const Why: String): String;
begin
  Result := '没有装新版：' + Why;
  if TrayWasOurs then Result := Result + #13#10#13#10 + 'OpenDots 会重新打开。';
end;

// 试着独占打开 OpenDots.exe、odjob.exe、od-sandbox.exe：打不开就是还有程序在用它（列进程看不到的，比如以管理员身份运行的托盘）。
// 只打开、不写，打开了马上关
function BusyExe(const App: String): String;
var
  Names: TArrayOfString;
  I: Integer;
  P: String;
  S: TFileStream;
begin
  Result := '';
  SetArrayLength(Names, 3);
  Names[0] := 'OpenDots.exe';
  Names[1] := 'odjob.exe';
  Names[2] := 'od-sandbox.exe';
  for I := 0 to GetArrayLength(Names) - 1 do begin
    P := AddBackslash(App) + Names[I];
    if FileExists(P) then begin
      try
        S := TFileStream.Create(P, fmOpenReadWrite or fmShareExclusive);
        S.Free;
      except
        Log('独占打开 ' + P + ' 失败：' + GetExceptionMessage);
        Result := Result + '  ' + P + #13#10;
      end;
    end;
  end;
end;

// 7.2 第 2～5 步。返回空串 = 可以装；否则是 PrepareToInstall 要显示的原因（这时还没改任何文件）
function ClearInstallDir(const App: String): String;
var
  Node, OldName, Msg, Busy: String;
begin
  Result := '';
  Node := AddBackslash(App) + 'node\node.exe';
  while True do begin
    RunScan(App);
    // 先看有没有挡路的：这时还没改任何文件
    if ScanOk and (ScanBlockCount > 0) then begin
      if AskRetry('还有 OpenDots 的程序没退出', BlockText + #13#10 + CancelText, '取消') then
        Continue;
      Result := NotInstalled('安装目录里还有程序在运行。' + #13#10#13#10 + ScanBlocks);
      Exit;
    end;
    // --quit 没退成、列进程又看不到的（v0.7）：不管列进程成不成功都试一次
    Busy := BusyExe(App);
    if Busy <> '' then begin
      if AskRetry('OpenDots 还在运行', 'OpenDots 还在运行（可能是以管理员身份运行的），请从托盘菜单退出后点重试。' + #13#10#13#10 +
          Busy + #13#10 + CancelText, '取消') then
        Continue;
      Result := NotInstalled('OpenDots 还在运行（可能是以管理员身份运行的），请从托盘菜单退出后重新运行安装程序。' + #13#10#13#10 + Busy);
      Exit;
    end;
    // 7.2 第 4 步：给 MCP 桥让路。改名不影响正在跑的桥；不知道有没有桥时（列不出进程）也改，反正无害，托盘下次启动会删掉
    if not FileExists(Node) then Exit;
    OldName := OldNodeName(Node);
    if RenameFile(Node, OldName) then begin
      RenamedNode := OldName;
      Log('node.exe 改名成 ' + OldName + '（MCP 桥 ' + IntToStr(ScanBridgeCount) + ' 个，列进程' + Pick(ScanOk, '成功', '失败') + '）');
      Exit;
    end;
    Log('node.exe 改名失败：' + OldName);
    // 7.2 第 5 步
    if ScanOk and (ScanBridgeCount > 0) then
      Msg := '终端里的 Claude Code、Codex 开着 OpenDots 的 MCP 桥（' + IntToStr(ScanBridgeCount) + ' 个），请关掉它们后点重试'
    else if ScanOk then
      Msg := Node + ' 被别的程序占着，改不了名，请关掉占着它的程序后点重试'
    else
      Msg := '终端里的 Claude Code、Codex 可能开着 OpenDots 的 MCP 桥（列不出进程：' + ScanError + '），请关掉它们后点重试';
    if AskRetry('OpenDots 的 node.exe 被占着', Msg + #13#10#13#10 + '不会强行结束 MCP 桥，也不会只装一半。' + CancelText, '取消') then
      Continue;
    Result := NotInstalled(Msg);
    Exit;
  end;
end;

// ---------- 安装 ----------

// 7.1（v1.0 补）：安装程序是以管理员身份运行的（右键"以管理员身份运行"、在管理员终端里跑、在 UAC 框里输入了
// 另一个管理员账户的密码），就不装。PrivilegesRequired=lowest 只是不主动要权限；你自己提权启动时 Setup 就是提权的，
// [Run] 的 runasoriginaluser 和 ExecAsOriginalUser 都降不了权（Setup 没有自己提权，手里没有原来身份的进程），
// 装完拉起的托盘、它起的服务、Claude Code、Codex 就都带着管理员令牌跑；输入别的账户的密码时，还会装进那个账户。
// 只拦 TokenElevationTypeFull：关了 UAC 的机器、标准用户是 Default，管理员账户双击是 Limited，照常装。
// /ODALLOWELEVATED 跳过这项检查，只给 wine 冒烟用（wine 里的进程都是 Full，tests/smoke-wine.sh）。返回 True = 不装。
// 开关自己逐个比命令行参数：{param:} 只认 /名字=值 的写法
function RefuseElevated: Boolean;
var
  Kind, I: Integer;
  Msg: String;
begin
  Result := False;
  Kind := TokenElevationKind;
  Log('令牌：TokenElevationType ' + IntToStr(Kind) + '（1 没有拆分令牌，2 提权了，3 没提权，0 读不出来），IsAdmin ' + Pick(IsAdmin, '是', '否'));
  if Kind <> ElevationFull then Exit;
  for I := 1 to ParamCount do
    if CompareText(ParamStr(I), '/ODALLOWELEVATED') = 0 then begin
      Log('命令行带了 /ODALLOWELEVATED：不管是不是以管理员身份运行（只给 wine 冒烟用）');
      Exit;
    end;
  Result := True;
  Msg := '安装程序是以管理员身份运行的，没有安装。' + #13#10#13#10 +
    '请直接双击运行安装程序，不要选“以管理员身份运行”，也不要在管理员终端里运行。OpenDots 按当前用户安装，不需要管理员权限。' + #13#10#13#10 +
    '以管理员身份安装的话，装完启动的 OpenDots 和它启动的 Claude Code、Codex 都会带着管理员权限运行；' +
    '在 UAC 框里输入了另一个账户的密码时，还会装进那个账户。';
  Log(Msg);
  if not WizardSilent then MsgBox(Msg, mbError, MB_OK);
end;

function InitializeSetup: Boolean;
begin
  Result := False;
  if RefuseElevated then Exit;
  PrevAppPath := '';
  PrevTasks := '';
  PrevValid := False;
  if RegQueryStringValue(HKCU, UninstallKey, 'Inno Setup: App Path', PrevAppPath) and (Trim(PrevAppPath) <> '') then begin
    RegQueryStringValue(HKCU, UninstallKey, 'Inno Setup: Selected Tasks', PrevTasks);
    PrevValid := FileExists(AddBackslash(PrevAppPath) + 'OpenDots.exe');
    Log('上一次安装在 ' + PrevAppPath + '，OpenDots.exe ' + Pick(PrevValid, '还在（装回这里就是升级）', '不在了（当作第一次安装）') +
      '；上一次选的任务：' + PrevTasks);
  end else begin
    PrevAppPath := '';
    Log('没有上一次的安装记录：第一次安装');
  end;
  Result := True;
end;

procedure InitializeWizard;
begin
  // 6.6：勾选框旁边写明口令模式下开机不解锁。任务列表的一项放不下两行，在列表下面另放一行字；只在第一次安装时显示（CurPageChanged）
  AutostartNote := TNewStaticText.Create(WizardForm);
  AutostartNote.Parent := WizardForm.SelectTasksPage;
  AutostartNote.AutoSize := False;
  AutostartNote.WordWrap := True;
  AutostartNote.Left := WizardForm.TasksList.Left;
  AutostartNote.Width := WizardForm.TasksList.Width;
  AutostartNote.Height := ScaleY(36);
  AutostartNote.Caption := '“登录时启动 OpenDots”：口令模式下，开机后不解锁，Dot、Agent 和定时任务都不会跑。以后可以在网页的设置或托盘菜单里改。';
  AutostartNote.Anchors := [akLeft, akRight, akBottom];
  AutostartNote.Visible := False;
end;

procedure ShowAutostartNote(const Show: Boolean);
begin
  if Show = TasksListShrunk then Exit;
  if Show then
    WizardForm.TasksList.Height := WizardForm.TasksList.Height - AutostartNote.Height - ScaleY(8)
  else
    WizardForm.TasksList.Height := WizardForm.TasksList.Height + AutostartNote.Height + ScaleY(8);
  AutostartNote.Top := WizardForm.TasksList.Top + WizardForm.TasksList.Height + ScaleY(8);
  AutostartNote.Visible := Show;
  TasksListShrunk := Show;
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  Reason: String;
begin
  Result := True;
  if CurPageID = wpSelectDir then begin
    Reason := DecideTarget(WizardDirValue);
    // 静默安装没人看对话框：照常往下走，到 PrepareToInstall 以同样的原因失败（退出码 7）
    if (Reason <> '') and not WizardSilent then begin
      MsgBox(Reason, mbError, MB_OK);
      Result := False;
    end;
  end;
end;

// 7.2 第 0 步（v0.6；v0.7：升级时 --only-self 返回 3 也走这一步）：会话里有另一份托盘（单实例不分安装位置），
// 不退出它的话 --after-install / --after-upgrade 会转给它。问过你、你选了"是"才让它退（QuitAny，不带 --only-self）
procedure AskQuitOtherTray(const Why: String);
begin
  Log(Why);
  if WizardSilent then
    Log('静默安装：当作“否”，不退出另一份，照常装，装完不拉起这一份')
  else if MsgBox('另一份 OpenDots 正在运行。装好以后要先退出它，这一份才会启动。现在退出它吗？', mbConfirmation, MB_YESNO) = IDYES then begin
    Log('你选了退出它：从安装包里取出新的 OpenDots.exe 到 {tmp}');
    ExtractTemporaryFile('OpenDots.exe');
    QuitTray(ExpandConstant('{tmp}\OpenDots.exe'), QuitAny);
  end else
    Log('你选了否：不退出另一份，照常装，装完不拉起这一份');
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  App, Exe: String;
  Before: Boolean;
  Code: Integer;
begin
  App := ExpandConstant('{app}');
  // 目录这时才最终定下来（跳过目录页、静默安装都走到这里）
  Result := DecideTarget(App);
  if Result <> '' then Exit;
  Exe := AddBackslash(App) + 'OpenDots.exe';
  if (TargetKind >= dkInstaller) and FileExists(Exe) then begin
    // 7.2 第 1 步：不问，只让这一份 exe 起的托盘退出。先记下托盘原来在不在跑：没装成时要把它重新拉起来
    Before := CheckForMutexes(TrayMutex);
    Code := QuitTray(Exe, QuitSelf);
    TrayWasOurs := Before and ((Code = 0) or (Code = 1));
    if TrayWasOurs then Log('退出的是这个目录的托盘：没装成、文件又没动时用 --after-cancel 重新打开');
    if Code = 3 then
      AskQuitOtherTray('会话里在跑的是另一份 OpenDots（不是 ' + Exe + ' 起的）');
    // 4（认不出）：不让它退，交给 ClearInstallDir 的独占打开去拦
  end else if CheckForMutexes(TrayMutex) then
    AskQuitOtherTray('第一次安装，会话里已经有托盘在跑（' + TrayMutex + '）');
  // 7.2 第 2～5 步：只在 {app} 是 OpenDots 的目录（或者上次卸载的残留）时做，不碰别的目录里的程序
  if TargetKind >= dkResidue then
    Result := ClearInstallDir(App)
  else
    Log('安装目录里没有 OpenDots，不列进程');
end;

function OtherTrayStillRunning: Boolean;
begin
  if not OtherTrayChecked then begin
    OtherTrayRunning := CheckForMutexes(TrayMutex);
    OtherTrayChecked := True;
    if OtherTrayRunning then begin
      Log('装完时会话里还有托盘在跑：不拉起这一份');
      if WizardSilent then Log('静默安装：这一份装好了但没有启动，要等另一份 OpenDots 退出以后，从开始菜单打开');
    end;
  end;
  Result := OtherTrayRunning;
end;

function ShouldLaunchTray: Boolean;
begin
  Result := not OtherTrayStillRunning;
end;

function TrayLaunchParams(Param: String): String;
begin
  if IsUpgrade then Result := '--after-upgrade' else Result := '--after-install';
end;

// 6.4：只在第一次安装时写，内容恰好是 {"autostart": true} 或 {"autostart": false}，UTF-8 不带 BOM（纯 ASCII）
procedure WriteFirstRunJson;
var
  Path, Body: String;
begin
  Path := ExpandConstant('{app}\first-run.json');
  if WizardIsTaskSelected('autostart') then Body := '{"autostart": true}' else Body := '{"autostart": false}';
  if SaveStringToFile(Path, Body, False) then
    Log('写了 ' + Path + '：' + Body)
  else
    Log('写不了 ' + Path + '（托盘这次不设自启）');
end;

// ---------- 装完删上一版留下的旧文件（7.2；拷文件之前不整目录删） ----------

// 删 Dir（相对 {app} 是 Rel，以 \ 结尾）下面不在清单里的文件、删空了的不在清单里的目录。reparse point 不进去、不删
procedure PruneDir(const Dir, Rel: String; Keep: TStringList; var Deleted, Failed: Integer);
var
  FR: TFindRec;
  Files, Dirs: TStringList;
  I: Integer;
  P: String;
begin
  Files := TStringList.Create;
  Dirs := TStringList.Create;
  try
    if FindFirst(AddBackslash(Dir) + '*', FR) then begin
      try
        repeat
          if (FR.Name <> '.') and (FR.Name <> '..') then begin
            if (FR.Attributes and FAReparse) <> 0 then
              Log('跳过 reparse point：' + AddBackslash(Dir) + FR.Name)
            else if (FR.Attributes and FILE_ATTRIBUTE_DIRECTORY) <> 0 then
              Dirs.Add(FR.Name)
            else
              Files.Add(FR.Name);
          end;
        until not FindNext(FR);
      finally
        FindClose(FR);
      end;
    end;
    for I := 0 to Files.Count - 1 do
      if Keep.IndexOf(AnsiUppercase(Rel + Files[I])) < 0 then begin
        P := AddBackslash(Dir) + Files[I];
        if DeleteFile(P) then begin
          Deleted := Deleted + 1;
          Log('删了上一版留下的 ' + P);
        end else begin
          Failed := Failed + 1;
          Log('删不掉上一版留下的 ' + P);
        end;
      end;
    for I := 0 to Dirs.Count - 1 do begin
      PruneDir(AddBackslash(Dir) + Dirs[I], Rel + Dirs[I] + '\', Keep, Deleted, Failed);
      // 这一版没有这个目录、里面也删空了才删（RemoveDir 只删得掉空目录）
      if Keep.IndexOf(AnsiUppercase(Rel + Dirs[I] + '\')) < 0 then
        if RemoveDir(AddBackslash(Dir) + Dirs[I]) then Log('删了上一版留下的空目录 ' + AddBackslash(Dir) + Dirs[I]);
    end;
  finally
    Files.Free;
    Dirs.Free;
  end;
end;

// Rel 是 app\ 这种相对 {app} 的目录；它本身是 reparse point 时不进去
procedure PruneRoot(const App, Rel: String; Keep: TStringList; var Deleted, Failed: Integer);
var
  Dir: String;
  FR: TFindRec;
  Ok: Boolean;
begin
  Dir := AddBackslash(App) + RemoveBackslash(Rel);
  Ok := False;
  if FindFirst(Dir, FR) then begin
    Ok := ((FR.Attributes and FILE_ATTRIBUTE_DIRECTORY) <> 0) and ((FR.Attributes and FAReparse) = 0);
    if (FR.Attributes and FAReparse) <> 0 then Log('跳过 reparse point：' + Dir);
    FindClose(FR);
  end;
  if Ok then PruneDir(Dir, Rel, Keep, Deleted, Failed);
end;

procedure PruneOldFiles(const App: String);
var
  Raw: AnsiString;
  Lines: TArrayOfString;
  Keep: TStringList;
  I, Deleted, Failed: Integer;
  L: String;
  Loaded: Boolean;
begin
  Loaded := False;
  try
    ExtractTemporaryFile('install-manifest.txt');
    Loaded := LoadStringFromFile(ExpandConstant('{tmp}\install-manifest.txt'), Raw);
  except
    Log('取不出文件清单：' + GetExceptionMessage);
  end;
  if not Loaded then begin
    Log('没有文件清单，不删上一版留下的文件');
    Exit;
  end;
  Lines := StringSplit(Utf8Decode(Raw), [#10], stExcludeEmpty);
  Keep := TStringList.Create;
  try
    Keep.Sorted := True;
    for I := 0 to GetArrayLength(Lines) - 1 do begin
      L := Trim(Lines[I]);
      if L <> '' then Keep.Add(AnsiUppercase(L));
    end;
    // 清单不像样（没有 OpenDots.exe、app\server.mjs）就一个都不删
    if (Keep.IndexOf('OPENDOTS.EXE') < 0) or (Keep.IndexOf('APP\SERVER.MJS') < 0) then
      Log('文件清单不完整（' + IntToStr(Keep.Count) + ' 行），不删上一版留下的文件')
    else begin
      Deleted := 0;
      Failed := 0;
      PruneRoot(App, 'app\', Keep, Deleted, Failed);
      PruneRoot(App, 'licenses\', Keep, Deleted, Failed);
      PruneRoot(App, 'source\', Keep, Deleted, Failed);
      PruneRoot(App, 'node\node_modules\', Keep, Deleted, Failed);
      Log('上一版留下、这一版没有的文件：删了 ' + IntToStr(Deleted) + ' 个，删不掉 ' + IntToStr(Failed) + ' 个（清单 ' + IntToStr(Keep.Count) + ' 行）');
    end;
  finally
    Keep.Free;
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssInstall then
    InstallStarted := True
  else if CurStep = ssPostInstall then begin
    InstallDone := True;
    if IsFirstInstall then
      WriteFirstRunJson
    else
      Log('升级：不写 first-run.json，不改你的自启设置');
    if TargetKind >= dkInstaller then PruneOldFiles(ExpandConstant('{app}'));
    OtherTrayStillRunning;
  end;
end;

procedure CurPageChanged(CurPageID: Integer);
begin
  if CurPageID = wpSelectTasks then
    ShowAutostartNote(IsFirstInstall)
  else if (CurPageID = wpFinished) and OtherTrayStillRunning then begin
    WizardForm.FinishedLabel.Caption := WizardForm.FinishedLabel.Caption + #13#10#13#10 +
      '另一份 OpenDots 还在运行，这一份要等你退出它以后再启动：在任务栏右下角那份 OpenDots 的托盘菜单里点“退出”，再从开始菜单打开 OpenDots。';
    WizardForm.AdjustLabelHeight(WizardForm.FinishedLabel);
  end;
end;

// 7.2 第 6 步（v0.7）：没装成、文件也没动，托盘原来是这一份在跑：以你的身份重新拉起它。
// --after-cancel：照手动启动，不开浏览器、不弹气泡（--after-upgrade 会弹"已升级"，这时并没有升级）。
// ExecAsOriginalUser 在 Setup 是你自己提权启动的时候降不了权，那种情况 InitializeSetup 已经不装了（RefuseElevated）
procedure RelaunchTray;
var
  Exe: String;
  Code: Integer;
begin
  Exe := ExpandConstant('{app}\OpenDots.exe');
  if not FileExists(Exe) then begin
    Log('没装成：' + Exe + ' 不在，不重新打开');
    Exit;
  end;
  if CheckForMutexes(TrayMutex) then begin
    Log('没装成：会话里还有托盘在跑，不重新打开');
    Exit;
  end;
  if ExecAsOriginalUser(Exe, '--after-cancel', ExpandConstant('{app}'), SW_SHOWNORMAL, ewNoWait, Code) then
    Log('没装成：重新打开 OpenDots（"' + Exe + '" --after-cancel）')
  else
    Log('没装成：重新打开 OpenDots 失败（' + SysErrorMessage(Code) + '）');
end;

procedure DeinitializeSetup;
var
  Node: String;
begin
  // 改了名但没装完（取消、出错）：新的 node.exe 没写进去的话，把旧的改回来
  if (RenamedNode <> '') and not InstallDone then begin
    Node := ExpandConstant('{app}\node\node.exe');
    if not FileExists(Node) then begin
      if RenameFile(RenamedNode, Node) then Log('没装完：node.exe 改回来了')
      else Log('没装完：node.exe 改不回来，旧的在 ' + RenamedNode);
    end;
  end;
  if InstallStarted and not InstallDone and (TargetKind >= dkInstaller) then begin
    // 拷文件拷到一半失败：Inno 回滚只删这次新建的文件，被覆盖的旧文件回不来，旧版不一定还能用。不拉起托盘
    Log('这次没装完，OpenDots 现在可能不完整，请重新运行安装程序');
    if TrayWasOurs then Log('文件可能不完整：不重新打开 OpenDots');
    if not WizardSilent then MsgBox('这次没装完，OpenDots 现在可能不完整，请重新运行安装程序。', mbError, MB_OK);
  end else if TrayWasOurs and not InstallStarted then
    // 在 PrepareToInstall 里取消、失败，或者之后、拷文件之前退出：{app} 里的文件一个没动
    RelaunchTray;
end;

// ---------- 卸载（7.4） ----------

// 7.4 第 1 点：结束没退干净的进程，MCP 桥不杀；桥还开着、或者有挡路的结束不了，就请你关掉后重试，或者跳过。
// 不挡路的（不是我们装的、也不在要删的位置上）只写日志
procedure UninstallClearProcesses(const App: String);
var
  Text: String;
begin
  UninstallLeftBridges := False;
  UninstallLeftProcs := False;
  while True do begin
    RunScan(App);
    if not ScanOk then begin
      Log('卸载：列不出进程，照常删；删不掉的最后一页列出来');
      Exit;
    end;
    if (ScanBridgeCount = 0) and (ScanBlockCount = 0) then Exit;
    Text := '';
    if ScanBridgeCount > 0 then
      Text := '它们占着 ' + AddBackslash(App) + 'node\node.exe（进程号 ' + ScanBridgePids + '），卸载程序删不掉。' + #13#10;
    if ScanBlockCount > 0 then
      Text := Text + BlockText + #13#10;
    if ScanBridgeCount > 0 then
      Text := Text + #13#10 + '请关掉终端里的 Claude Code、Codex 后点“重试”；';
    Text := Text + '点“跳过”就留下这几个文件，卸载完会告诉你位置，关掉以后手动删。';
    if ScanBridgeCount > 0 then begin
      if AskRetry('终端里的 Claude Code、Codex 开着 OpenDots 的 MCP 桥（' + IntToStr(ScanBridgeCount) + ' 个）', Text, '跳过') then Continue;
    end else begin
      if AskRetry('还有 OpenDots 的程序没退出', Text, '跳过') then Continue;
    end;
    UninstallLeftBridges := ScanBridgeCount > 0;
    UninstallLeftProcs := ScanBlockCount > 0;
    Exit;
  end;
end;

// 7.4 第 3 点：只在 Run 的 OpenDots 值指向本安装目录的 OpenDots.exe 时（路径不分大小写比），删 Run 和 StartupApproved\Run 的同名值
procedure DeleteAutostartIfOurs(const App: String);
var
  V, P, Mine: String;
begin
  if not RegQueryStringValue(HKCU, RunKey, RunValueName, V) then begin
    Log('Run 里没有 OpenDots 值：Run、StartupApproved 都不动');
    Exit;
  end;
  P := ExtractRunExe(V);
  StringChangeEx(P, '/', '\', True);
  if (Copy(P, 1, 4) = '\\?\') and (Uppercase(Copy(P, 5, 4)) <> 'UNC\') then P := Copy(P, 5, Length(P));
  Mine := AddBackslash(App) + 'OpenDots.exe';
  if (P = '') or (AnsiUppercase(P) <> AnsiUppercase(Mine)) then begin
    Log('Run 的 OpenDots 值指向别处（' + V + '），不动');
    Exit;
  end;
  if RegDeleteValue(HKCU, RunKey, RunValueName) then Log('删了 HKCU\' + RunKey + ' 的 OpenDots（' + V + '）')
  else Log('删不了 HKCU\' + RunKey + ' 的 OpenDots（' + V + '）');
  // 不变量 8：Run 还在时不删 StartupApproved，不然你在任务管理器里关掉的那一项会变回开着
  if RegValueExists(HKCU, RunKey, RunValueName) then begin
    AutostartLeft := V;
    Log('Run 的 OpenDots 还在：StartupApproved\Run 的同名值不动，最后一页告诉你');
    Exit;
  end;
  if RegValueExists(HKCU, ApprovedKey, RunValueName) then begin
    if RegDeleteValue(HKCU, ApprovedKey, RunValueName) then Log('删了 HKCU\' + ApprovedKey + ' 的 OpenDots')
    else Log('删不了 HKCU\' + ApprovedKey + ' 的 OpenDots');
  end;
end;

// 卸载完安装目录里还剩的：只查我们知道可能留下的几样（OpenDots.exe、odjob.exe、first-run.json、node\node.exe、
// node\node.exe.old-*），不递归，跳过 reparse point。别的东西不列、不叫你删，只记下 Foreign
procedure CollectLeftovers(const App: String; var List: String; var Count: Integer; var Foreign: Boolean);
var
  FR: TFindRec;
  U: String;
  NodeDir: Boolean;
begin
  NodeDir := False;
  if FindFirst(AddBackslash(App) + '*', FR) then begin
    try
      repeat
        if (FR.Name <> '.') and (FR.Name <> '..') then begin
          U := Uppercase(FR.Name);
          if (FR.Attributes and FAReparse) <> 0 then
            Foreign := True
          else if (FR.Attributes and FILE_ATTRIBUTE_DIRECTORY) <> 0 then begin
            if U = 'NODE' then NodeDir := True else Foreign := True;
          end else if (U = 'OPENDOTS.EXE') or (U = 'ODJOB.EXE') or (U = 'FIRST-RUN.JSON') then begin
            Count := Count + 1;
            if Count <= 20 then List := List + '  ' + AddBackslash(App) + FR.Name + #13#10;
          end else if Copy(U, 1, 5) <> 'UNINS' then
            // unins000.exe、unins000.dat 由卸载程序最后自己删
            Foreign := True;
        end;
      until not FindNext(FR);
    finally
      FindClose(FR);
    end;
  end;
  if NodeDir and FindFirst(AddBackslash(App) + 'node\*', FR) then begin
    try
      repeat
        if (FR.Name <> '.') and (FR.Name <> '..') then begin
          if ((FR.Attributes and (FAReparse or FILE_ATTRIBUTE_DIRECTORY)) = 0) and IsResidueFile('node\' + FR.Name) then begin
            Count := Count + 1;
            if Count <= 20 then List := List + '  ' + AddBackslash(App) + 'node\' + FR.Name + #13#10;
          end else
            Foreign := True;
        end;
      until not FindNext(FR);
    finally
      FindClose(FR);
    end;
  end;
end;

// data-dir.json 的 dataDir（搬过的数据目录的实际位置），读不出来返回 False
function ReadDataDir(const PointerFile: String; var Dir: String): Boolean;
var
  Raw: AnsiString;
begin
  Result := False;
  Dir := '';
  if LoadStringFromFile(PointerFile, Raw) then
    Result := JsonStringField(Utf8Decode(Raw), 'dataDir', Dir) and (Dir <> '');
end;

// 7.4 第 4 点：最后一页。只显示，什么都不删
procedure ShowUninstallSummary(const App: String);
var
  Home, Config, PointerFile, Moved, DataEnv, Text, Left: String;
  Count: Integer;
  Foreign: Boolean;
begin
  Home := GetEnv('USERPROFILE');
  if Home = '' then Home := ExpandConstant('{%USERPROFILE}');
  Config := GetEnv('APPDATA');
  if Config = '' then Config := ExpandConstant('{userappdata}');
  Config := AddBackslash(Config) + 'OpenDots';
  Text := 'OpenDots 的程序已经卸载，下面这些留着没删：' + #13#10#13#10 +
    '数据目录（事件、记忆、worktree、Claude SDK、编译缓存）：' + #13#10 + '  ' + AddBackslash(Home) + '.opendots' + #13#10;
  PointerFile := AddBackslash(Config) + 'data-dir.json';
  if FileExists(PointerFile) then begin
    if ReadDataDir(PointerFile, Moved) then
      Text := Text + '  实际的数据目录：' + Moved + #13#10
    else
      Text := Text + '  数据目录搬过：实际位置写在 ' + PointerFile + ' 的 dataDir 里（读不出来）。删配置目录之前先记下 data-dir.json 里的 dataDir' + #13#10;
  end;
  DataEnv := GetEnv('OPENDOTS_DATA_DIR');
  if DataEnv <> '' then
    Text := Text + '  环境变量 OPENDOTS_DATA_DIR 指定了数据目录：' + DataEnv + #13#10;
  Text := Text + '配置目录（主密钥、令牌文件、data-dir.json）：' + #13#10 + '  ' + Config + #13#10 +
    '要彻底删除，手动删掉这两个目录；删掉主密钥后已保存的密钥再也解不开。' + #13#10#13#10 +
    '你加进 Claude Code、Codex 的 opendots-mcp 要自己去掉，不然它们每次启动都会报 MCP 起不来：' + #13#10 +
    '  claude mcp remove --scope user opendots' + #13#10 +
    '  codex mcp remove opendots' + #13#10;
  Left := '';
  Count := 0;
  Foreign := False;
  if DirExists(App) then CollectLeftovers(App, Left, Count, Foreign);
  if Count > 0 then begin
    Text := Text + #13#10 + '安装目录里这些文件没删掉';
    if UninstallLeftBridges then Text := Text + '（MCP 桥还开着）'
    else if UninstallLeftProcs then Text := Text + '（还有程序在运行）';
    Text := Text + '，关掉还在用它们的程序（终端里的 Claude Code、Codex，或者还在运行的 OpenDots）以后手动删：' + #13#10 + Left;
    if Count > 20 then Text := Text + '  ……一共 ' + IntToStr(Count) + ' 个' + #13#10;
  end;
  if Foreign then
    Text := Text + #13#10 + '安装目录 ' + App + ' 里还有不是 OpenDots 装的文件，没有动。' + #13#10;
  if AutostartLeft <> '' then
    Text := Text + #13#10 + '登录时启动的 OpenDots 删不掉（HKCU\' + RunKey + ' 的 OpenDots：' + AutostartLeft + '）。' +
      '请在任务管理器的“启动应用”里关掉它，或者用注册表编辑器删掉这个值。' + #13#10;
  Log(Text);
  if not UninstallSilent then MsgBox(Text, mbInformation, MB_OK);
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  App: String;
  Code: Integer;
begin
  App := ExpandConstant('{app}');
  if CurUninstallStep = usUninstall then begin
    Log('卸载 ' + App);
    // 7.4 第 1 点的顺序：先让托盘退出，再结束没退干净的，然后才删自启项（托盘退了就不会再写 Run）。
    // 只让这一份 exe 起的托盘退出：另一份（比如压缩包版）在跑时返回 3，不动它，照常卸载，列进程本来就只看 {app}
    if FileExists(AddBackslash(App) + 'OpenDots.exe') then begin
      Code := QuitTray(AddBackslash(App) + 'OpenDots.exe', QuitSelf);
      if Code = 3 then Log('卸载：在跑的是另一份 OpenDots，不让它退，照常卸载 ' + App)
      else if Code = 4 then Log('卸载：认不出在跑的托盘是哪一份，不让它退；照常卸载，删不掉的最后一页列出来');
    end;
    UninstallClearProcesses(App);
    DeleteAutostartIfOurs(App);
  end else if CurUninstallStep = usDone then
    ShowUninstallSummary(App);
end;
