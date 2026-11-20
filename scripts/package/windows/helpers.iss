// SPDX-License-Identifier: GPL-3.0-or-later
// opendots.iss 的 [Code] 用的纯函数（不碰文件、注册表、进程），单独放一个文件，
// 好让 tests/helpers-selftest.iss 在 wine 里跑一遍，和 Node 算的结果对照（tests/smoke-wine.sh）。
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
