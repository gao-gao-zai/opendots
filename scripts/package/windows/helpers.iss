// SPDX-License-Identifier: GPL-3.0-or-later
// opendots.iss 的 [Code] 用的函数，单独放一个文件，好让 tests/helpers-selftest.iss 在 wine 里跑一遍，
// 和 Node 算的结果对照（tests/helpers-selftest.sh）。大多是纯函数（不碰文件、注册表、进程）；文件末尾的
// TokenElevationKind（读这个进程的令牌）和 ProbeWritable（建一个探测用的目录、马上删）例外。
// 由 opendots.iss 在 [Code] 里 #include，所以这里只写 Pascal（注释用 //，不用 ;）和 ISPP 指令。

const
  B64Chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function Pick(const B: Boolean; const T, F: String): String;
begin
  if B then Result := T else Result := F;
end;


// PowerShell 单引号字符串：' 和 U+2018～U+201B（PowerShell 也当单引号认）都写两个
function PsQuote(const S: String): String;
var
  I: Integer;
  C: Char;
begin
  Result := '''';
  for I := 1 to Length(S) do begin
    C := S[I];
    if (C = '''') or (C = #$2018) or (C = #$2019) or (C = #$201A) or (C = #$201B) then
      Result := Result + C;
    Result := Result + C;
  end;
  Result := Result + '''';
end;

// -EncodedCommand 要的格式：UTF-16LE 的字节再转 Base64
function Base64Utf16Le(const S: String): String;
var
  Bytes: array of Integer;
  Table: String;
  N, I, K, B0, B1, B2, C: Integer;
begin
  Table := B64Chars;
  N := Length(S) * 2;
  SetLength(Bytes, N);
  for I := 1 to Length(S) do begin
    C := Ord(S[I]);
    Bytes[(I - 1) * 2] := C and $FF;
    Bytes[(I - 1) * 2 + 1] := (C shr 8) and $FF;
  end;
  SetLength(Result, ((N + 2) div 3) * 4);
  K := 1;
  I := 0;
  while I < N do begin
    B0 := Bytes[I];
    if I + 1 < N then B1 := Bytes[I + 1] else B1 := 0;
    if I + 2 < N then B2 := Bytes[I + 2] else B2 := 0;
    Result[K] := Table[(B0 shr 2) + 1];
    Result[K + 1] := Table[(((B0 and 3) shl 4) or (B1 shr 4)) + 1];
    if I + 1 < N then Result[K + 2] := Table[(((B1 and 15) shl 2) or (B2 shr 6)) + 1] else Result[K + 2] := '=';
    if I + 2 < N then Result[K + 3] := Table[(B2 and 63) + 1] else Result[K + 3] := '=';
    K := K + 4;
    I := I + 3;
  end;
end;

// 还原 scan-processes.ps1 的 |xxxx 转义
function Unesc(const S: String): String;
var
  I: Integer;
begin
  Result := '';
  I := 1;
  while I <= Length(S) do begin
    if (S[I] = '|') and (I + 4 <= Length(S)) then begin
      Result := Result + Chr(StrToIntDef('$' + Copy(S, I + 1, 4), 63));
      I := I + 5;
    end else begin
      Result := Result + S[I];
      I := I + 1;
    end;
  end;
end;

function PowerShellExe: String;
begin
  Result := ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe');
end;

// scan-processes.ps1 的内容（编译时嵌进来：去掉 # 开头的整行和空行，' 写成两个）
function ScanScriptTemplate: String;
begin
  Result := '';
#define ScanFile AddBackslash(__DIR__) + "scan-processes.ps1"
#if !FileExists(ScanFile)
  #error 找不到 scan-processes.ps1
#endif
#define ScanHandle
#define ScanLine
#sub EmitScanLine
  #define ScanLine = FileRead(ScanHandle)
  #if Trim(ScanLine) != "" && Copy(Trim(ScanLine), 1, 1) != "#"
  Result := Result + '{#StringChange(ScanLine, "'", "''")}' + #10;
  #endif
#endsub
#for {ScanHandle = FileOpen(ScanFile); ScanHandle && !FileEof(ScanHandle); ""} EmitScanLine
#if ScanHandle
  #expr FileClose(ScanHandle)
#endif
end;

// 给 powershell.exe 的参数：脚本里的 __OD_APP__ 换成加了引号的安装目录，整段 -EncodedCommand
// （照 packages/server/src/process/windows.ts 的 compileCommand；scripts/package/windows/scan-script.ts 是同一算法的 TS 版，测试拿它对照）
function ScanParams(const App: String): String;
var
  Script: String;
begin
  Script := ScanScriptTemplate;
  StringChangeEx(Script, '__OD_APP__', PsQuote(App), True);
  Result := '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ' + Base64Utf16Le(Script);
end;

// Run 值里的 exe 路径（照托盘 Autostart.ExtractExePath 的认法）：带引号取引号里的；不带引号取到第一个后面是空白或结尾的 .exe
function ExtractRunExe(const V: String): String;
var
  S: String;
  I, Close: Integer;
begin
  Result := '';
  S := V;
  while (Length(S) > 0) and ((S[1] = ' ') or (S[1] = #9)) do Delete(S, 1, 1);
  if S = '' then Exit;
  if S[1] = '"' then begin
    Close := Pos('"', Copy(S, 2, Length(S)));
    if Close > 0 then Result := Copy(S, 2, Close - 1);
    Exit;
  end;
  for I := 1 to Length(S) - 3 do
    if (Lowercase(Copy(S, I, 4)) = '.exe') and ((I + 4 > Length(S)) or (S[I + 4] = ' ') or (S[I + 4] = #9)) then begin
      Result := Copy(S, 1, I + 3);
      Exit;
    end;
  for I := 1 to Length(S) do
    if (S[I] = ' ') or (S[I] = #9) then begin
      Result := Copy(S, 1, I - 1);
      Exit;
    end;
  Result := S;
end;

// 路径规范化后比较用：/ 换成 \，去掉 \\?\（UNC 的不去），展开 . 和 ..，去掉结尾的 \（根目录的不去）
function NormPath(const P: String): String;
begin
  Result := Trim(P);
  StringChangeEx(Result, '/', '\', True);
  if (Copy(Result, 1, 4) = '\\?\') and (Uppercase(Copy(Result, 5, 4)) <> 'UNC\') then
    Result := Copy(Result, 5, Length(Result));
  if Result <> '' then Result := RemoveBackslashUnlessRoot(ExpandFileName(Result));
end;

// 两个路径是不是同一个目录（规范化以后不分大小写比；有一个是空的就不算）
function SamePath(const A, B: String): Boolean;
var
  NA, NB: String;
begin
  NA := NormPath(A);
  NB := NormPath(B);
  Result := (NA <> '') and (NB <> '') and (AnsiUppercase(NA) = AnsiUppercase(NB));
end;

// Inno 记在卸载项里的 "Inno Setup: Selected Tasks"（逗号分开）里有没有这个任务
function HasTask(const Selected, Name: String): Boolean;
var
  F: TArrayOfString;
  I: Integer;
begin
  Result := False;
  F := StringSplit(Selected, [','], stExcludeEmpty);
  for I := 0 to GetArrayLength(F) - 1 do
    if CompareText(Trim(F[I]), Name) = 0 then Result := True;
end;

// 从 S[I]（是 "）开始读一个 JSON 字符串，还原转义；读完 I 指向右引号后面。不合 JSON 的返回 False
function JsonReadString(const S: String; var I: Integer; var Value: String): Boolean;
var
  C: Char;
  N: Integer;
  Done: Boolean;
begin
  Result := False;
  Value := '';
  Done := False;
  I := I + 1;
  while (I <= Length(S)) and not Done do begin
    C := S[I];
    if C = '"' then begin
      I := I + 1;
      Result := True;
      Done := True;
    end else if C = '\' then begin
      if I + 1 > Length(S) then Exit;
      C := S[I + 1];
      if (C = '"') or (C = '\') or (C = '/') then Value := Value + C
      else if C = 'b' then Value := Value + #8
      else if C = 'f' then Value := Value + #12
      else if C = 'n' then Value := Value + #10
      else if C = 'r' then Value := Value + #13
      else if C = 't' then Value := Value + #9
      else if C = 'u' then begin
        if (I + 5 > Length(S)) or (Pos('-', Copy(S, I + 2, 4)) > 0) or (Pos('+', Copy(S, I + 2, 4)) > 0) or (Pos(' ', Copy(S, I + 2, 4)) > 0) then Exit;
        N := StrToIntDef('$' + Copy(S, I + 2, 4), -1);
        if N < 0 then Exit;
        Value := Value + Chr(N);
        I := I + 4;
      end else
        Exit;
      I := I + 2;
    end else begin
      if Ord(C) < 32 then Exit;
      Value := Value + C;
      I := I + 1;
    end;
  end;
end;

function JsonSkipWs(const S: String; I: Integer): Integer;
begin
  Result := I;
  while (Result <= Length(S)) and ((S[Result] = ' ') or (S[Result] = #9) or (S[Result] = #10) or (S[Result] = #13)) do
    Result := Result + 1;
end;

// 取 JSON 最外层对象里名为 Name 的字符串字段（build.json 的 channel、data-dir.json 的 dataDir）。
// 字符串当整体跳过，里面的 { } " 不会认错；只认最外层的键。没有这个键、值不是字符串、JSON 坏了都返回 False
function JsonStringField(const S, Name: String; var Value: String): Boolean;
var
  I, J, Depth: Integer;
  C: Char;
  Tok: String;
  Done: Boolean;
begin
  Result := False;
  Value := '';
  Depth := 0;
  Done := False;
  I := 1;
  while (I <= Length(S)) and not Done do begin
    C := S[I];
    if C = '"' then begin
      if not JsonReadString(S, I, Tok) then Exit;
      J := JsonSkipWs(S, I);
      if (Depth = 1) and (J <= Length(S)) and (S[J] = ':') and (Tok = Name) then begin
        J := JsonSkipWs(S, J + 1);
        if (J <= Length(S)) and (S[J] = '"') then Result := JsonReadString(S, J, Value);
        if not Result then Value := '';
        Done := True;
      end;
    end else begin
      if (C = '{') or (C = '[') then Depth := Depth + 1
      else if (C = '}') or (C = ']') then Depth := Depth - 1;
      I := I + 1;
    end;
  end;
end;

// ---------- 下面两个不是纯函数，也放这里，好让 tests/helpers-selftest.iss 在 wine 里实跑 ----------

const
  TokenQueryAccess = $0008;   // TOKEN_QUERY
  TokenElevationTypeClass = 18;
  ElevationDefault = 1;       // 没有拆分令牌：关了 UAC，或者标准用户
  ElevationFull = 2;          // 提权了：以管理员身份运行、管理员终端、在 UAC 框里输入了（别的）管理员账户的密码
  ElevationLimited = 3;       // 管理员账户没提权（双击运行）

function OdGetCurrentProcess: NativeInt; external 'GetCurrentProcess@kernel32.dll stdcall';
function OdOpenProcessToken(Process: NativeInt; Access: DWORD; var Token: NativeInt): BOOL; external 'OpenProcessToken@advapi32.dll stdcall';
function OdGetTokenInformation(Token: NativeInt; InfoClass: Integer; var Info: DWORD; InfoLength: DWORD; var ReturnLength: DWORD): BOOL; external 'GetTokenInformation@advapi32.dll stdcall';
function OdCloseHandle(Handle: NativeInt): BOOL; external 'CloseHandle@kernel32.dll stdcall';

// 这个进程的令牌是哪一种（TOKEN_ELEVATION_TYPE：1 Default、2 Full、3 Limited）；读不出来是 0。
// wine 9 里所有进程都是 2（Full）。BOOL 不能和 Boolean 一起 and（Pascal Script 报类型不符），所以分开写
function TokenElevationKind: Integer;
var
  Token: NativeInt;
  V, Len: DWORD;
begin
  Result := 0;
  if not OdOpenProcessToken(OdGetCurrentProcess, TokenQueryAccess, Token) then Exit;
  V := 0;
  Len := 0;
  if OdGetTokenInformation(Token, TokenElevationTypeClass, V, 4, Len) then
    if Len = 4 then Result := V;
  OdCloseHandle(Token);
end;

// 7.1（v0.9 补）：Dir 写不写得进去。Dir 不存在时往上找最近一个存在的上级目录（Inno 要从那里往下建），
// 在那里建一个探测用的子目录、在里面写一个文件，马上删掉。用这个进程的令牌实测，不按路径判断
// （以管理员身份运行时 Program Files 本来就写得进去）。Base 是实际试的目录；往上找不到存在的目录时 Base 是空串、
// 返回 True，交给 Inno 自己报错。探测目录叫 opendots-write-probe-<时间>-<n>，不以 node 开头，
// DecideTarget 的 SurveyDir 不会把它当成上次卸载的残留
function ProbeWritable(const Dir: String; var Base: String): Boolean;
var
  Up, Stamp, Probe, F: String;
  I: Integer;
begin
  Result := True;
  Base := RemoveBackslashUnlessRoot(Dir);
  while not DirExists(Base) do begin
    Up := ExtractFileDir(Base);
    if (Up = '') or (Up = Base) then begin
      Log('写入测试：' + Dir + ' 往上找不到存在的目录，不试');
      Base := '';
      Exit;
    end;
    Base := Up;
  end;
  Stamp := GetDateTimeString('yyyymmddhhnnsszzz', #0, #0);
  I := 0;
  repeat
    Probe := AddBackslash(Base) + 'opendots-write-probe-' + Stamp + '-' + IntToStr(I);
    I := I + 1;
  until not FileOrDirExists(Probe) or (I > 100);
  if not CreateDir(Probe) then begin
    Log('写入测试：在 ' + Base + ' 里建不了目录，写不进去');
    Result := False;
    Exit;
  end;
  F := AddBackslash(Probe) + 'probe.tmp';
  Result := SaveStringToFile(F, 'x', False);
  if Result then Log('写入测试：' + Base + ' 写得进去')
  else Log('写入测试：在 ' + Base + ' 里建得了目录，写不了文件');
  DeleteFile(F);
  if not RemoveDir(Probe) then Log('写入测试：探测用的目录删不掉：' + Probe);
end;
