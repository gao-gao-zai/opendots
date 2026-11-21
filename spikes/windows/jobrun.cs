// SPDX-License-Identifier: GPL-3.0-or-later
// Windows 验证用的 Job 小程序（docs/spikes/windows.md 第 3 节）。
// 编译：Add-Type -Path jobrun.cs -OutputAssembly jobrun.exe -OutputType ConsoleApplication
// 用法：jobrun <Job 名> <命令...>    jobrun --list <名字>    jobrun --terminate <名字>
// 环境变量：JOB_BREAKAWAY_OK=1 给 Job 加 BREAKAWAY_OK；JOB_DESKTOP_POLICY=<n> 设 PROC_THREAD_ATTRIBUTE_DESKTOP_APP_POLICY。
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class JobRun {
  [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)] struct BASIC_LIMIT { public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass; }
  [StructLayout(LayoutKind.Sequential)] struct EXT_LIMIT { public BASIC_LIMIT Basic; public IO_COUNTERS Io; public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit; public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct STARTUPINFO { public int cb; public string r, d, t; public int x, y, xs, ys, xc, yc, fill, flags; public short show, r2; public IntPtr r3, hIn, hOut, hErr; }
  [StructLayout(LayoutKind.Sequential)] struct STARTUPINFOEX { public STARTUPINFO si; public IntPtr attr; }
  [StructLayout(LayoutKind.Sequential)] struct PROCINFO { public IntPtr hProcess, hThread; public int pid, tid; }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr a, string n);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr OpenJobObjectW(uint acc, bool inh, string n);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr j, int c, ref EXT_LIMIT i, int l);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr j, int c, IntPtr buf, int l, IntPtr ret);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr j, uint code);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCINFO pi);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool InitializeProcThreadAttributeList(IntPtr l, int n, int f, ref IntPtr sz);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool UpdateProcThreadAttribute(IntPtr l, uint f, IntPtr attr, IntPtr val, IntPtr sz, IntPtr prev, IntPtr rs);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "CreateProcessW")] static extern bool CreateProcessExW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFOEX si, out PROCINFO pi);
  [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr t);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr h, out uint c);
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int n);
  static string Q(string a) { if (a.Length > 0 && a.IndexOfAny(new[] { (char)32, (char)9, (char)34 }) < 0) return a; var sb = new StringBuilder(); sb.Append((char)34); int bs = 0; foreach (char ch in a) { if (ch == (char)92) { bs++; continue; } if (ch == (char)34) { sb.Append((char)92, bs * 2 + 1); } else sb.Append((char)92, bs); bs = 0; sb.Append(ch); } sb.Append((char)92, bs * 2); sb.Append((char)34); return sb.ToString(); }
  static void List(IntPtr j) { int sz = 8 + 8 * 4096; IntPtr buf = Marshal.AllocHGlobal(sz); if (!QueryInformationJobObject(j, 3, buf, sz, IntPtr.Zero)) { Console.WriteLine("query failed " + Marshal.GetLastWin32Error()); return; } int n = Marshal.ReadInt32(buf, 4); var sb = new StringBuilder(); for (int i = 0; i < n; i++) { sb.Append(Marshal.ReadIntPtr(buf, 8 + i * IntPtr.Size).ToInt64()); sb.Append(i + 1 < n ? "," : ""); } Console.WriteLine(sb.ToString()); }
  public static int Main(string[] args) {
    if (args[0] == "--list") { IntPtr j = OpenJobObjectW(0x1F001F, false, args[1]); if (j == IntPtr.Zero) { Console.WriteLine("open failed " + Marshal.GetLastWin32Error()); return 2; } List(j); return 0; }
    if (args[0] == "--terminate") { IntPtr j = OpenJobObjectW(0x1F001F, false, args[1]); return TerminateJobObject(j, 1) ? 0 : 3; }
    string name = args[0]; bool breakawayOk = Environment.GetEnvironmentVariable("JOB_BREAKAWAY_OK") == "1";
    IntPtr job = CreateJobObjectW(IntPtr.Zero, name);
    var info = new EXT_LIMIT(); info.Basic.LimitFlags = 0x2000 | (breakawayOk ? 0x800u : 0u);
    if (!SetInformationJobObject(job, 9, ref info, Marshal.SizeOf(typeof(EXT_LIMIT)))) { Console.Error.WriteLine("setinfo failed " + Marshal.GetLastWin32Error()); return 4; }
    var cmd = new StringBuilder(); for (int i = 1; i < args.Length; i++) { if (i > 1) cmd.Append((char)32); cmd.Append(Q(args[i])); }
    var si = new STARTUPINFO(); si.cb = Marshal.SizeOf(typeof(STARTUPINFO)); si.flags = 0x100; si.hIn = GetStdHandle(-10); si.hOut = GetStdHandle(-11); si.hErr = GetStdHandle(-12);
    PROCINFO pi; bool ok; string pol = Environment.GetEnvironmentVariable("JOB_DESKTOP_POLICY");
    if (!string.IsNullOrEmpty(pol)) { var six = new STARTUPINFOEX(); six.si = si; six.si.cb = Marshal.SizeOf(typeof(STARTUPINFOEX)); IntPtr sz = IntPtr.Zero; InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref sz); six.attr = Marshal.AllocHGlobal(sz); if (!InitializeProcThreadAttributeList(six.attr, 1, 0, ref sz)) { Console.Error.WriteLine("init attr failed " + Marshal.GetLastWin32Error()); return 7; } IntPtr v = Marshal.AllocHGlobal(4); Marshal.WriteInt32(v, int.Parse(pol)); if (!UpdateProcThreadAttribute(six.attr, 0, (IntPtr)0x20012, v, (IntPtr)4, IntPtr.Zero, IntPtr.Zero)) { Console.Error.WriteLine("update attr failed " + Marshal.GetLastWin32Error()); return 8; } ok = CreateProcessExW(null, cmd, IntPtr.Zero, IntPtr.Zero, true, 0x4 | 0x400 | 0x80000, IntPtr.Zero, null, ref six, out pi); }
    else ok = CreateProcessW(null, cmd, IntPtr.Zero, IntPtr.Zero, true, 0x4 | 0x400, IntPtr.Zero, null, ref si, out pi);
    if (!ok) { Console.Error.WriteLine("create failed " + Marshal.GetLastWin32Error()); return 5; }
    if (!AssignProcessToJobObject(job, pi.hProcess)) { Console.Error.WriteLine("assign failed " + Marshal.GetLastWin32Error()); return 6; }
    ResumeThread(pi.hThread); WaitForSingleObject(pi.hProcess, 0xFFFFFFFF); uint code; GetExitCodeProcess(pi.hProcess, out code); return (int)code;
  }
}
