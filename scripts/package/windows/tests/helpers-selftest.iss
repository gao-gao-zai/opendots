; SPDX-License-Identifier: GPL-3.0-or-later
; helpers.iss 的自测：tests/smoke-wine.sh 在 wine 里跑它，读 /in= 的用例，把结果写到 /out=，
; 再由 tests/selftest-cases.ts 拿 scan-script.ts（同一算法的 TS 版）对照。什么都不装：InitializeSetup 返回 False。
; 用例一行一个：<种类><Tab><参数>，参数里的控制字符和 | 写成 |xxxx（种类是 unesc 时原样）。
[Setup]
AppName=OpenDots helpers selftest
AppVersion=0
DefaultDirName={tmp}\selftest
CreateAppDir=no
Uninstallable=no
PrivilegesRequired=lowest
SetupArchitecture=x64
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=..\..\..\..\release\inno
OutputBaseFilename=helpers-selftest

[Code]
#include "..\helpers.iss"

function InitializeSetup: Boolean;
var
  Raw: AnsiString;
  Kind, Arg, R: String;
  Lines, F, Res: TArrayOfString;
  I: Integer;
begin
  Result := False;
  if not LoadStringFromFile(ExpandConstant('{param:in}'), Raw) then begin
    Log('读不了 /in=');
    Exit;
  end;
  Lines := StringSplit(Utf8Decode(Raw), [#10], stExcludeEmpty);
  SetLength(Res, GetArrayLength(Lines));
  for I := 0 to GetArrayLength(Lines) - 1 do begin
    F := StringSplit(Lines[I], [#9], stAll);
    Kind := F[0];
    Arg := '';
    if GetArrayLength(F) > 1 then Arg := F[1];
    if Kind <> 'unesc' then Arg := Unesc(Arg);
    if Kind = 'psquote' then R := PsQuote(Arg)
    else if Kind = 'b64' then R := Base64Utf16Le(Arg)
    else if Kind = 'unesc' then R := Unesc(Arg)
    else if Kind = 'runexe' then R := ExtractRunExe(Arg)
    else if Kind = 'scan' then R := ScanParams(Arg)
    else R := '?';
    Res[I] := Kind + #9 + R;
  end;
  if not SaveStringsToUTF8FileWithoutBOM(ExpandConstant('{param:out}'), Res, False) then Log('写不了 /out=');
end;
