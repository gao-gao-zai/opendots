; SPDX-License-Identifier: GPL-3.0-or-later
; helpers.iss 的自测：tests/helpers-selftest.sh 在 wine 里编它、跑它，读 /in= 的用例，把结果写到 /out=，
; 再由 tests/selftest-cases.ts 拿 scan-script.ts（同一算法的 TS 版）对照。什么都不装：InitializeSetup 返回 False。
; 用例一行一个：<种类><Tab><参数>，参数里的控制字符和 | 写成 |xxxx（种类是 unesc 时原样）。
; writable、elevation 两种不是纯函数：ProbeWritable 真的建、删一个探测目录，TokenElevationKind 读这个进程的令牌。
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

// 结果里的控制字符和 | 写成 |xxxx（小写十六进制），和 selftest-cases.ts 的 esc 一样
function EscOut(const S: String): String;
var
  I: Integer;
begin
  Result := '';
  for I := 1 to Length(S) do
    if (Ord(S[I]) < 32) or (S[I] = '|') then Result := Result + '|' + LowerCase(Format('%.4x', [Ord(S[I])]))
    else Result := Result + S[I];
end;

// 两个参数用 Tab 隔开（用例文件里写成 |0009，Unesc 之后是真的 Tab）
procedure Split2(const Arg: String; var A, B: String);
var
  P: Integer;
begin
  P := Pos(#9, Arg);
  if P = 0 then begin
    A := Arg;
    B := '';
  end else begin
    A := Copy(Arg, 1, P - 1);
    B := Copy(Arg, P + 1, Length(Arg));
  end;
end;

// ProbeWritable 之后 Base 里还有没有探测用的目录（应该删干净了）
function ProbeLeft(const Base: String): Boolean;
var
  FR: TFindRec;
begin
  Result := False;
  if Base = '' then Exit;
  if FindFirst(AddBackslash(Base) + 'opendots-write-probe-*', FR) then begin
    Result := True;
    FindClose(FR);
  end;
end;

function InitializeSetup: Boolean;
var
  Raw: AnsiString;
  Kind, Arg, R, A, B, V: String;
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
    else if Kind = 'normpath' then R := EscOut(NormPath(Arg))
    else if Kind = 'samepath' then begin
      Split2(Arg, A, B);
      R := Pick(SamePath(A, B), '1', '0');
    end else if Kind = 'hastask' then begin
      Split2(Arg, A, B);
      R := Pick(HasTask(A, B), '1', '0');
    end else if Kind = 'json' then begin
      // 参数是 <字段名><Tab><JSON 文本>；结果是 1<值> 或者 0
      Split2(Arg, A, B);
      if JsonStringField(B, A, V) then R := '1' + EscOut(V) else R := '0';
    end else if Kind = 'writable' then begin
      // 结果是 1 或 0，接着是实际试的目录（照 EscOut 写）；探测目录没删干净的话再接 |leftover
      R := Pick(ProbeWritable(Arg, V), '1', '0') + EscOut(V);
      if ProbeLeft(V) then R := R + '|leftover';
    end else if Kind = 'elevation' then
      R := IntToStr(TokenElevationKind)
    else R := '?';
    Res[I] := Kind + #9 + R;
  end;
  if not SaveStringsToUTF8FileWithoutBOM(ExpandConstant('{param:out}'), Res, False) then Log('写不了 /out=');
end;
