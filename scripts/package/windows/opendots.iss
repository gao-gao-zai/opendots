; SPDX-License-Identifier: GPL-3.0-or-later
; OpenDots 的 Windows 安装程序（m6-spec 第 7 节）。Inno Setup 7.1.1。
;
; 由 scripts/package/build.ts 第 8 步调 ISCC 编（参数由 scripts/package/lib/inno.ts 的 isccArgs 拼）：
;   ISCC /DOdVersion=<版本> /DOdCommit=<commit> /DOdStage=<组装好的目录> /DOdArch=x64 [/DOdIcon=<ico>]
;        /O<输出目录> /FOpenDots-<版本>-setup-win-x64 opendots.iss
; OdStage 是组装好的安装版目录（2.1 的布局：OpenDots.exe、odjob.exe、node\、app\、licenses\、source\），原样装进 {app}。
;
; 对照 spec 的位置：
;   7.1  [Setup]（PrivilegesRequired=lowest、{autopf}、AppId、HKCU 卸载项）、[Icons]、[Tasks]、[Run]
;   6.4  [Tasks] autostart、[Code] WriteFirstRunJson
;   7.2  [Setup] CloseApplications=no；[Code] PrepareToInstall → QuitTray、ClearInstallDir（RunScan、改名 node.exe）
;        第 0 步（v0.6）：[Code] PrepareToInstall 里 CheckForMutexes、AskQuitOtherTray，CurPageChanged 的说明
;   7.4  [Code] CurUninstallStepChanged（usUninstall：QuitTray、UninstallClearProcesses、DeleteAutostartIfOurs；
;        usDone：ShowUninstallSummary）、[UninstallDelete]
; 列进程的 PowerShell 在同目录的 scan-processes.ps1，编译时逐行嵌进 [Code] 的 ScanScriptTemplate（helpers.iss）。
; 文件是带 BOM 的 UTF-8（Inno 认 BOM 才按 UTF-8 读中文）。

#ifndef OdVersion
  #error 缺 /DOdVersion=<版本>（scripts/package/lib/inno.ts 的 isccArgs）
#endif
#ifndef OdStage
  #error 缺 /DOdStage=<组装好的安装目录>（scripts/package/lib/inno.ts 的 isccArgs）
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
AppCopyright=GPL-3.0-or-later
VersionInfoVersion={#OdNumVer}
VersionInfoProductVersion={#OdNumVer}
VersionInfoProductTextVersion={#OdVersion}+{#OdCommit}
VersionInfoDescription=OpenDots 安装程序
; 7.1：按当前用户装，不要管理员权限，不让你在界面上改成给所有用户装
PrivilegesRequired=lowest
DefaultDirName={autopf}\OpenDots
; 升级时沿用上次的目录，不再问
DisableDirPage=auto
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
; 覆盖安装前删掉上一版的程序文件，免得留下改了名的旧文件（迁移、网页资源、npm）。
; 只在 {app} 确实是一份 OpenDots 时删（IsExistingInstall，PrepareToInstall 里定），不碰你自己的目录。
; 数据目录 %USERPROFILE%\.opendots、配置目录 %APPDATA%\OpenDots 不在 {app} 里，这里碰不到（不变量 9）。
Type: filesandordirs; Name: "{app}\app"; Check: IsExistingInstall
Type: filesandordirs; Name: "{app}\licenses"; Check: IsExistingInstall
Type: filesandordirs; Name: "{app}\source"; Check: IsExistingInstall
Type: filesandordirs; Name: "{app}\node\node_modules"; Check: IsExistingInstall
Type: files; Name: "{autodesktop}\OpenDots.lnk"; Tasks: not desktopicon

[Files]
; OpenDots.exe 放第一条：固实压缩时 PrepareToInstall 里 ExtractTemporaryFile 取它最快
Source: "{#OdStage}\OpenDots.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#OdStage}\*"; Excludes: "\OpenDots.exe"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\OpenDots"; Filename: "{app}\OpenDots.exe"; WorkingDir: "{app}"
Name: "{autodesktop}\OpenDots"; Filename: "{app}\OpenDots.exe"; WorkingDir: "{app}"; Tasks: desktopicon

[Run]
; 7.1：不加 skipifsilent，静默升级后也拉起托盘。第一次装带 --after-install（托盘打开一次网页），升级带 --after-upgrade（只弹气泡）。
; 另一份 OpenDots 还在跑时不拉（ShouldLaunchTray）：单实例会把参数转给那一份，这一份起不来（7.2 第 0 步）。
Filename: "{app}\OpenDots.exe"; Parameters: "{code:TrayLaunchParams}"; WorkingDir: "{app}"; Description: "{cm:LaunchProgram,OpenDots}"; Flags: postinstall nowait; Check: ShouldLaunchTray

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

var
  PrevInstallFound: Boolean;  // 注册表里有上一次的安装，那个目录里 OpenDots.exe 还在（升级）
  ExistingInstall: Boolean;   // PrepareToInstall 时 {app} 已经是一份 OpenDots
  OtherTrayChecked: Boolean;
  OtherTrayRunning: Boolean;  // 装完时会话里还有托盘在跑（另一份，或者没退掉的旧版）
  RenamedNode: String;        // node.exe 改成的名字；没装完就失败时 DeinitializeSetup 改回来
  InstallDone: Boolean;
  AutostartNote: TNewStaticText;
  // 最近一次 RunScan 的结果
  ScanOk: Boolean;
  ScanError: String;
  ScanBridgeCount: Integer;
  ScanBridgePids: String;
  ScanOtherCount: Integer;
  ScanOthers: String;
  // 卸载
  UninstallLeftBridges: Boolean;

#include "helpers.iss"

// ---------- 列进程、结束进程（7.2 第 2、3 步） ----------

// 跑一遍 scan-processes.ps1：结束 {app} 下没退干净的自己的程序（不碰 MCP 桥），再复查一遍还剩什么
procedure RunScan(const App: String);
var
  Params, Line, Tag, Path: String;
  Output: TExecOutput;
  Code, I: Integer;
  F: TArrayOfString;
begin
  ScanOk := False;
  ScanError := '';
  ScanBridgeCount := 0;
  ScanBridgePids := '';
  ScanOtherCount := 0;
  ScanOthers := '';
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
    if Tag = 'B' then begin
      ScanBridgeCount := ScanBridgeCount + 1;
      if ScanBridgePids <> '' then ScanBridgePids := ScanBridgePids + '、';
      ScanBridgePids := ScanBridgePids + F[1];
    end else if Tag = 'S' then begin
      ScanOtherCount := ScanOtherCount + 1;
      ScanOthers := ScanOthers + '  ' + Path + '（进程号 ' + F[1] + '）' + #13#10;
    end;
  end;
  if ScanOk then
    Log('复查：MCP 桥 ' + IntToStr(ScanBridgeCount) + ' 个，其他还在的 ' + IntToStr(ScanOtherCount) + ' 个')
  else begin
    if ScanError = '' then
      ScanError := 'PowerShell 没有输出 OD-SCAN-OK（退出码 ' + IntToStr(Code) + '）';
    Log('列不出进程：' + ScanError);
  end;
end;

// 7.2 第 1 步：OpenDots.exe --quit --wait 60。0 = 托盘退了或者本来没在跑，1 = 60 秒没退完，2 = 参数不对
procedure QuitTray(const Exe: String);
var
  Code: Integer;
begin
  Log('跑 "' + Exe + '" --quit --wait 60');
  if not Exec(Exe, '--quit --wait 60', ExpandConstant('{sys}'), SW_HIDE, ewWaitUntilTerminated, Code) then begin
    Log('起不来（' + SysErrorMessage(Code) + '），接着按路径结束');
    Exit;
  end;
  case Code of
    0: Log('--quit 退出码 0：托盘退了，或者本来就没在跑');
    1: Log('--quit 退出码 1：60 秒内没退完，接着按路径结束');
    2: Log('--quit 退出码 2：参数不对，接着按路径结束');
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

function IsOpenDotsDir(const App: String): Boolean;
begin
  Result := FileExists(AddBackslash(App) + 'OpenDots.exe') or FileExists(AddBackslash(App) + 'app\server.mjs');
end;

// 7.2 第 2～5 步。返回空串 = 可以装；否则是 PrepareToInstall 要显示的原因（不装，旧版原样留着）
function ClearInstallDir(const App: String): String;
var
  Node, OldName, Msg: String;
begin
  Result := '';
  Node := AddBackslash(App) + 'node\node.exe';
  while True do begin
    RunScan(App);
    // 先看有没有结束不了的：这时还没改任何文件，点取消就原样留着旧版
    if ScanOk and (ScanOtherCount > 0) then begin
      if AskRetry('还有 OpenDots 的程序没退出',
          '下面这些从安装目录启动的程序还在运行（结束不了，或者不是 OpenDots 装的），可能占着要覆盖的文件：' + #13#10#13#10 +
          ScanOthers + #13#10 + '请关掉它们后点“重试”；点“取消”就不装，旧版原样留着。', '取消') then
        Continue;
      Result := '没有装：安装目录里还有程序在运行。' + #13#10#13#10 + ScanOthers;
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
    if AskRetry('OpenDots 的 node.exe 被占着', Msg + #13#10#13#10 + '不会强行结束 MCP 桥，也不会只装一半；点“取消”就不装，旧版原样留着。', '取消') then
      Continue;
    Result := '没有装：' + Msg;
    Exit;
  end;
end;

// ---------- 安装 ----------

function IsFirstInstall: Boolean;
begin
  Result := not PrevInstallFound;
end;

function IsExistingInstall: Boolean;
begin
  Result := ExistingInstall;
end;

function InitializeSetup: Boolean;
var
  PrevDir: String;
begin
  PrevInstallFound := False;
  if RegQueryStringValue(HKCU, UninstallKey, 'Inno Setup: App Path', PrevDir) then begin
    PrevInstallFound := FileExists(AddBackslash(PrevDir) + 'OpenDots.exe');
    Log('上一次安装在 ' + PrevDir + '，OpenDots.exe ' + Pick(PrevInstallFound, '还在：升级', '不在了：当作第一次安装'));
  end else
    Log('没有上一次的安装记录：第一次安装');
  Result := True;
end;

procedure InitializeWizard;
begin
  // 6.6：勾选框旁边写明口令模式下开机不解锁。任务列表的一项放不下两行，在列表下面另放一行字
  if IsFirstInstall then begin
    AutostartNote := TNewStaticText.Create(WizardForm);
    AutostartNote.Parent := WizardForm.SelectTasksPage;
    AutostartNote.AutoSize := False;
    AutostartNote.WordWrap := True;
    AutostartNote.Left := WizardForm.TasksList.Left;
    AutostartNote.Width := WizardForm.TasksList.Width;
    AutostartNote.Height := ScaleY(36);
    AutostartNote.Caption := '“登录时启动 OpenDots”：口令模式下，开机后不解锁，Dot、Agent 和定时任务都不会跑。以后可以在网页的设置或托盘菜单里改。';
    WizardForm.TasksList.Height := WizardForm.TasksList.Height - AutostartNote.Height - ScaleY(8);
    AutostartNote.Top := WizardForm.TasksList.Top + WizardForm.TasksList.Height + ScaleY(8);
    AutostartNote.Anchors := [akLeft, akRight, akBottom];
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  App, Exe: String;
begin
  Result := '';
  App := ExpandConstant('{app}');
  Exe := AddBackslash(App) + 'OpenDots.exe';
  ExistingInstall := IsOpenDotsDir(App);
  Log('安装目录 ' + App + Pick(ExistingInstall, '，已经是一份 OpenDots', '，还不是 OpenDots 的目录'));
  if FileExists(Exe) then
    // 7.2 第 1 步：升级时不问，直接让托盘退出
    QuitTray(Exe)
  else if CheckForMutexes(TrayMutex) then begin
    // 7.2 第 0 步（v0.6）：第一次安装，但会话里已经有一份托盘（单实例不分安装位置），不退出它的话 --after-install 会转给它
    Log('第一次安装，会话里已经有托盘在跑（' + TrayMutex + '）');
    if SuppressibleMsgBox('另一份 OpenDots 正在运行。装好以后要先退出它，这一份才会启动。现在退出它吗？',
        mbConfirmation, MB_YESNO, IDNO) = IDYES then begin
      Log('你选了退出它：从安装包里取出新的 OpenDots.exe 到 {tmp}');
      ExtractTemporaryFile('OpenDots.exe');
      QuitTray(ExpandConstant('{tmp}\OpenDots.exe'));
    end else
      Log('不退出另一份（你选了否，或者静默安装）：照常装，装完不拉起');
  end;
  // 7.2 第 2～5 步：只在 {app} 是一份 OpenDots 时做，免得结束你自己目录里的程序
  if ExistingInstall then
    Result := ClearInstallDir(App)
  else
    Log('安装目录里没有 OpenDots，不列进程');
end;

function OtherTrayStillRunning: Boolean;
begin
  if not OtherTrayChecked then begin
    OtherTrayRunning := CheckForMutexes(TrayMutex);
    OtherTrayChecked := True;
    if OtherTrayRunning then Log('装完时会话里还有托盘在跑：不拉起这一份');
  end;
  Result := OtherTrayRunning;
end;

function ShouldLaunchTray: Boolean;
begin
  Result := not OtherTrayStillRunning;
end;

function TrayLaunchParams(Param: String): String;
begin
  if PrevInstallFound then Result := '--after-upgrade' else Result := '--after-install';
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

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then begin
    InstallDone := True;
    if IsFirstInstall then
      WriteFirstRunJson
    else
      Log('升级：不写 first-run.json，不改你的自启设置');
    OtherTrayStillRunning;
  end;
end;

procedure CurPageChanged(CurPageID: Integer);
begin
  if (CurPageID = wpFinished) and OtherTrayStillRunning then begin
    WizardForm.FinishedLabel.Caption := WizardForm.FinishedLabel.Caption + #13#10#13#10 +
      '另一份 OpenDots 还在运行，这一份要等你退出它以后再启动：在任务栏右下角那份 OpenDots 的托盘菜单里点“退出”，再从开始菜单打开 OpenDots。';
    WizardForm.AdjustLabelHeight(WizardForm.FinishedLabel);
  end;
end;

procedure DeinitializeSetup;
var
  Node: String;
begin
  // 改了名但没装完（取消、出错）：新的 node.exe 没写进去的话，把旧的改回来，旧版还能用
  if (RenamedNode <> '') and not InstallDone then begin
    Node := ExpandConstant('{app}\node\node.exe');
    if not FileExists(Node) then begin
      if RenameFile(RenamedNode, Node) then Log('没装完：node.exe 改回来了')
      else Log('没装完：node.exe 改不回来，旧的在 ' + RenamedNode);
    end;
  end;
end;

// ---------- 卸载（7.4） ----------

// 7.4 第 1 点：结束没退干净的进程，MCP 桥不杀；桥还开着就请你关掉后重试，或者跳过
procedure UninstallClearProcesses(const App: String);
var
  Text: String;
begin
  UninstallLeftBridges := False;
  while True do begin
    RunScan(App);
    if not ScanOk then begin
      Log('卸载：列不出进程，照常删；删不掉的最后一页列出来');
      Exit;
    end;
    if (ScanBridgeCount = 0) and (ScanOtherCount = 0) then Exit;
    Text := '';
    if ScanBridgeCount > 0 then
      Text := '它们占着 ' + AddBackslash(App) + 'node\node.exe（进程号 ' + ScanBridgePids + '），卸载程序删不掉。' + #13#10;
    if ScanOtherCount > 0 then
      Text := Text + '另外这些从安装目录启动的程序还在运行：' + #13#10 + ScanOthers;
    Text := Text + #13#10 + '请关掉终端里的 Claude Code、Codex 后点“重试”；点“跳过”就留下这几个文件，卸载完会告诉你位置，关掉以后手动删。';
    if ScanBridgeCount > 0 then begin
      if AskRetry('终端里的 Claude Code、Codex 开着 OpenDots 的 MCP 桥（' + IntToStr(ScanBridgeCount) + ' 个）', Text, '跳过') then Continue;
    end else begin
      if AskRetry('还有 OpenDots 的程序没退出', Text, '跳过') then Continue;
    end;
    UninstallLeftBridges := True;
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
  else Log('删不了 HKCU\' + RunKey + ' 的 OpenDots');
  if RegValueExists(HKCU, ApprovedKey, RunValueName) then begin
    if RegDeleteValue(HKCU, ApprovedKey, RunValueName) then Log('删了 HKCU\' + ApprovedKey + ' 的 OpenDots')
    else Log('删不了 HKCU\' + ApprovedKey + ' 的 OpenDots');
  end;
end;

// 卸载后 {app} 里还剩的文件（unins000.* 由卸载程序最后自己删，不算）
procedure CollectLeftovers(const Dir: String; const Top: Boolean; var List: String; var Count: Integer);
var
  FR: TFindRec;
begin
  if FindFirst(AddBackslash(Dir) + '*', FR) then begin
    try
      repeat
        if (FR.Name <> '.') and (FR.Name <> '..') then begin
          if (FR.Attributes and FILE_ATTRIBUTE_DIRECTORY) <> 0 then
            CollectLeftovers(AddBackslash(Dir) + FR.Name, False, List, Count)
          else if not (Top and (Lowercase(Copy(FR.Name, 1, 5)) = 'unins')) then begin
            Count := Count + 1;
            if Count <= 20 then List := List + '  ' + AddBackslash(Dir) + FR.Name + #13#10;
          end;
        end;
      until not FindNext(FR);
    finally
      FindClose(FR);
    end;
  end;
end;

// 7.4 第 4 点：最后一页。只显示，什么都不删
procedure ShowUninstallSummary(const App: String);
var
  Home, Config, DataEnv, Text, Left: String;
  Count: Integer;
begin
  Home := GetEnv('USERPROFILE');
  if Home = '' then Home := ExpandConstant('{%USERPROFILE}');
  Config := GetEnv('APPDATA');
  if Config = '' then Config := ExpandConstant('{userappdata}');
  Config := AddBackslash(Config) + 'OpenDots';
  Text := 'OpenDots 的程序已经卸载，下面这些留着没删：' + #13#10#13#10 +
    '数据目录（事件、记忆、worktree、Claude SDK、编译缓存）：' + #13#10 + '  ' + AddBackslash(Home) + '.opendots' + #13#10;
  if FileExists(AddBackslash(Config) + 'data-dir.json') then
    Text := Text + '  数据目录搬过：实际位置写在 ' + AddBackslash(Config) + 'data-dir.json 的 dataDir 里' + #13#10;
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
  if DirExists(App) then CollectLeftovers(App, True, Left, Count);
  if Count > 0 then begin
    Text := Text + #13#10 + '安装目录里这些文件没删掉';
    if UninstallLeftBridges then Text := Text + '（MCP 桥还开着）';
    Text := Text + '，关掉终端里的 Claude Code、Codex 以后手动删：' + #13#10 + Left;
    if Count > 20 then Text := Text + '  ……一共 ' + IntToStr(Count) + ' 个，都在 ' + App + #13#10;
  end;
  Log(Text);
  if not UninstallSilent then MsgBox(Text, mbInformation, MB_OK);
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  App: String;
begin
  App := ExpandConstant('{app}');
  if CurUninstallStep = usUninstall then begin
    Log('卸载 ' + App);
    // 7.4 第 1 点的顺序：先让托盘退出，再结束没退干净的，然后才删自启项（托盘退了就不会再写 Run）
    if FileExists(AddBackslash(App) + 'OpenDots.exe') then QuitTray(AddBackslash(App) + 'OpenDots.exe');
    UninstallClearProcesses(App);
    DeleteAutostartIfOurs(App);
  end else if CurUninstallStep = usDone then
    ShowUninstallSummary(App);
end;
