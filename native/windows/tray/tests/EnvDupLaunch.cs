// SPDX-License-Identifier: GPL-3.0-or-later
// wine 冒烟用（审查 tray-env-duplicate-keys）：用一个有"名字只差大小写的两项"的环境块起托盘，等它退出，退出码照传。
// Windows 的环境块允许这样，CreateProcess 原样传下去；Cygwin、MSYS 一类的 shell、自己拼环境的脚本起程序时就会造出这种环境。
// 环境块 = 自己的环境（按名字排好），最后再加三项：和 PATH 只差大小写的 Path（值是 PATH 的值加 ;Z:\opendots-dup-path）、
// OPENDOTS_DUP=大写、opendots_dup=小写。加在最后：GetEnvironmentVariable 取第一个对上的，托盘读到的是原来的 PATH 和"大写"。
// 用法：wine EnvDupLaunch.exe <exe> [参数...]。只用 C# 5 语法。
using System;
using System.Collections;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

static class EnvDupLaunch {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFO {
    public int cb;
    public string lpReserved, lpDesktop, lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2;
    public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd,
                                    ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);

  const uint CREATE_UNICODE_ENVIRONMENT = 0x400, INFINITE = 0xFFFFFFFF;

  static int Main(string[] argv) {
    if (argv.Length < 1) { Console.Error.WriteLine("用法：EnvDupLaunch <exe> [参数...]"); return 2; }
    List<string> entries = new List<string>();
    string pathName = "PATH";
    foreach (DictionaryEntry e in Environment.GetEnvironmentVariables()) {
      string k = (string)e.Key;
      if (string.Equals(k, "PATH", StringComparison.OrdinalIgnoreCase)) pathName = k;
      entries.Add(k + "=" + e.Value);
    }
    entries.Sort(StringComparer.OrdinalIgnoreCase);
    string path = Environment.GetEnvironmentVariable("PATH") ?? "";
    entries.Add((pathName == "Path" ? "PATH" : "Path") + "=" + path + ";Z:\\opendots-dup-path");
    entries.Add("OPENDOTS_DUP=大写");
    entries.Add("opendots_dup=小写");
    string block = string.Join("\0", entries.ToArray()) + "\0\0";

    StringBuilder cmd = new StringBuilder();
    foreach (string a in argv) { if (cmd.Length > 0) cmd.Append(' '); cmd.Append('"').Append(a).Append('"'); }
    STARTUPINFO si = new STARTUPINFO();
    si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
    PROCESS_INFORMATION pi;
    IntPtr env = Marshal.StringToHGlobalUni(block);
    try {
      if (!CreateProcessW(argv[0], cmd, IntPtr.Zero, IntPtr.Zero, false, CREATE_UNICODE_ENVIRONMENT, env, null, ref si, out pi)) {
        Console.Error.WriteLine("CreateProcess 失败：" + Marshal.GetLastWin32Error());
        return 3;
      }
    } finally {
      Marshal.FreeHGlobal(env);
    }
    CloseHandle(pi.hThread);
    WaitForSingleObject(pi.hProcess, INFINITE);
    uint code;
    if (!GetExitCodeProcess(pi.hProcess, out code)) code = 4;
    CloseHandle(pi.hProcess);
    return (int)code;
  }
}
