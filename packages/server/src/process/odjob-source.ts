// SPDX-License-Identifier: GPL-3.0-or-later
// Windows 的 Job 小程序 odjob 的 C# 源码（D-168），从 spikes/windows/jobrun.cs 改来。
// 第一次用时由 windows.ts 写进数据目录，用系统自带的 Windows PowerShell 5.1（Add-Type）编译成 exe。
// 只能用 C# 5 的语法（.NET Framework 自带的编译器）。
//
// 用法：
//   odjob run <Job 名> [--shared]
//     子进程的命令行从环境变量 OPENDOTS_ODJOB_CMDLINE 读（原样交给 CreateProcessW），
//     OPENDOTS_ODJOB_UNSET 里按换行分隔的变量名在启动子进程前删掉；这两个变量本身也删掉。
//     建命名 Job（只设 KILL_ON_JOB_CLOSE，不设 BREAKAWAY_OK 和 UI 限制），挂起启动子进程，放进 Job，
//     在标准错误输出第一行写 "ODJOB1 ok <进程号> <创建时间>"，然后恢复运行、等它结束。
//     子进程设 PROCESS_CREATION_DESKTOP_APP_BREAKAWAY_DISABLE_PROCESS_TREE（PROC_THREAD_ATTRIBUTE 0x20012）。
//     标准输入输出直接交给子进程（Codex 的 JSON-RPC 走它）。
//     不带 --shared 时，子进程结束后结束整个 Job（先结束跳出 Job 的后代），确认都没了才退出，退出码和子进程一样。
//     --shared（平台 git 用的公共 Job）只等子进程，不结束 Job。
//     启动前出错：标准错误输出第一行写 "ODJOB1 err <错误码> <说明>"，退出码 200 以上。
//   odjob kill <Job 名>
//     先按父进程号找出 Job 里进程的后代中不在 Job 里的（用创建时间核对，防止进程号复用），结束它们，
//     再结束 Job，等到 Job 里没有活着的进程。标准输出写 "killed" 或 "gone"（Job 已经不在），退出码 0。
export const ODJOB_VERSION = 1;

export const ODJOB_SOURCE = String.raw`// SPDX-License-Identifier: GPL-3.0-or-later
// OpenDots odjob（由 packages/server/src/process/odjob-source.ts 生成，不要手改）。
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class OdJob {
  [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)] struct BASIC_LIMIT { public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass; }
  [StructLayout(LayoutKind.Sequential)] struct EXT_LIMIT { public BASIC_LIMIT Basic; public IO_COUNTERS Io; public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit; public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct STARTUPINFO { public int cb; public string r, d, t; public int x, y, xs, ys, xc, yc, fill, flags; public short show, r2; public IntPtr r3, hIn, hOut, hErr; }
  [StructLayout(LayoutKind.Sequential)] struct STARTUPINFOEX { public STARTUPINFO si; public IntPtr attr; }
  [StructLayout(LayoutKind.Sequential)] struct PROCINFO { public IntPtr hProcess, hThread; public int pid, tid; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct PROCESSENTRY32W { public uint dwSize; public uint cntUsage; public uint th32ProcessID; public IntPtr th32DefaultHeapID; public uint th32ModuleID; public uint cntThreads; public uint th32ParentProcessID; public int pcPriClassBase; public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile; }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr a, string n);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr OpenJobObjectW(uint acc, bool inh, string n);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr j, int c, ref EXT_LIMIT i, int l);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr j, int c, IntPtr buf, int l, IntPtr ret);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr j, uint code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool IsProcessInJob(IntPtr p, IntPtr j, out bool r);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool InitializeProcThreadAttributeList(IntPtr l, int n, int f, ref IntPtr sz);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool UpdateProcThreadAttribute(IntPtr l, uint f, IntPtr attr, IntPtr val, IntPtr sz, IntPtr prev, IntPtr rs);
  [DllImport("kernel32.dll", SetLastError = true)] static extern void DeleteProcThreadAttributeList(IntPtr l);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "CreateProcessW")] static extern bool CreateProcessExW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFOEX si, out PROCINFO pi);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint ResumeThread(IntPtr t);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr h, out uint c);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetProcessTimes(IntPtr h, out long creation, out long exit, out long kernel, out long user);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr GetStdHandle(int n);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint acc, bool inh, uint pid);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr h, uint code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool Process32FirstW(IntPtr snap, ref PROCESSENTRY32W e);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool Process32NextW(IntPtr snap, ref PROCESSENTRY32W e);

  const uint JOB_ALL_ACCESS = 0x1F001F;
  const uint KILL_ON_JOB_CLOSE = 0x2000;
  const uint CREATE_SUSPENDED = 0x4;
  const uint CREATE_UNICODE_ENVIRONMENT = 0x400;
  const uint EXTENDED_STARTUPINFO_PRESENT = 0x80000;
  const uint CREATE_NO_WINDOW = 0x08000000;
  const int STARTF_USESTDHANDLES = 0x100;
  const int PROC_THREAD_ATTRIBUTE_DESKTOP_APP_POLICY = 0x20012;
  const int DESKTOP_APP_BREAKAWAY_DISABLE_PROCESS_TREE = 0x2;
  const uint PROCESS_TERMINATE = 0x1;
  const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  const uint SYNCHRONIZE = 0x100000;
  const uint INFINITE = 0xFFFFFFFF;
  const uint TH32CS_SNAPPROCESS = 0x2;
  const int ERROR_FILE_NOT_FOUND = 2;
  const int ERROR_ALREADY_EXISTS = 183;

  public static int Main(string[] args) {
    try {
      if (args.Length >= 2 && args[0] == "run") return Run(args[1], args.Length >= 3 && args[2] == "--shared");
      if (args.Length == 2 && args[0] == "kill") return Kill(args[1]);
      return Fail(87, "bad arguments");
    } catch (Exception e) {
      return Fail(0, e.GetType().Name + ": " + e.Message);
    }
  }

  static int Fail(int code, string message) {
    Console.Error.WriteLine("ODJOB1 err " + code + " " + message.Replace("\r", " ").Replace("\n", " "));
    Console.Error.Flush();
    return 200;
  }

  static int Run(string name, bool shared) {
    string cmdline = Environment.GetEnvironmentVariable("OPENDOTS_ODJOB_CMDLINE");
    string unset = Environment.GetEnvironmentVariable("OPENDOTS_ODJOB_UNSET");
    Environment.SetEnvironmentVariable("OPENDOTS_ODJOB_CMDLINE", null);
    Environment.SetEnvironmentVariable("OPENDOTS_ODJOB_UNSET", null);
    if (string.IsNullOrEmpty(cmdline)) return Fail(87, "OPENDOTS_ODJOB_CMDLINE is empty");
    if (!string.IsNullOrEmpty(unset)) {
      foreach (string n in unset.Split('\n')) { if (n.Length > 0) Environment.SetEnvironmentVariable(n, null); }
    }

    IntPtr job = CreateJobObjectW(IntPtr.Zero, name);
    if (job == IntPtr.Zero) return Fail(Marshal.GetLastWin32Error(), "CreateJobObject failed");
    if (Marshal.GetLastWin32Error() == ERROR_ALREADY_EXISTS && !shared) return Fail(ERROR_ALREADY_EXISTS, "job already exists: " + name);
    EXT_LIMIT info = new EXT_LIMIT();
    info.Basic.LimitFlags = KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(job, 9, ref info, Marshal.SizeOf(typeof(EXT_LIMIT)))) return Fail(Marshal.GetLastWin32Error(), "SetInformationJobObject failed");

    STARTUPINFOEX six = new STARTUPINFOEX();
    six.si.flags = STARTF_USESTDHANDLES;
    six.si.hIn = GetStdHandle(-10);
    six.si.hOut = GetStdHandle(-11);
    six.si.hErr = GetStdHandle(-12);
    IntPtr policy = Marshal.AllocHGlobal(4);
    Marshal.WriteInt32(policy, DESKTOP_APP_BREAKAWAY_DISABLE_PROCESS_TREE);
    IntPtr size = IntPtr.Zero;
    InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
    IntPtr attrList = Marshal.AllocHGlobal(size);
    bool haveAttr = InitializeProcThreadAttributeList(attrList, 1, 0, ref size)
      && UpdateProcThreadAttribute(attrList, 0, new IntPtr(PROC_THREAD_ATTRIBUTE_DESKTOP_APP_POLICY), policy, new IntPtr(4), IntPtr.Zero, IntPtr.Zero);

    uint baseFlags = CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW;
    PROCINFO pi = new PROCINFO();
    bool ok = false;
    if (haveAttr) {
      six.si.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
      six.attr = attrList;
      ok = CreateProcessExW(null, new StringBuilder(cmdline), IntPtr.Zero, IntPtr.Zero, true, baseFlags | EXTENDED_STARTUPINFO_PRESENT, IntPtr.Zero, null, ref six, out pi);
    }
    if (!ok) {
      // 系统不认这个属性（老版本）：不带它再试一次。
      six.si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
      six.attr = IntPtr.Zero;
      ok = CreateProcessExW(null, new StringBuilder(cmdline), IntPtr.Zero, IntPtr.Zero, true, baseFlags, IntPtr.Zero, null, ref six, out pi);
    }
    if (!ok) return Fail(Marshal.GetLastWin32Error(), "CreateProcess failed");
    if (haveAttr) DeleteProcThreadAttributeList(attrList);
    if (!AssignProcessToJobObject(job, pi.hProcess)) {
      int err = Marshal.GetLastWin32Error();
      TerminateProcess(pi.hProcess, 1);
      return Fail(err, "AssignProcessToJobObject failed");
    }
    long created, exited, kernel, user;
    GetProcessTimes(pi.hProcess, out created, out exited, out kernel, out user);
    Console.Error.WriteLine("ODJOB1 ok " + pi.pid + " " + DateTime.FromFileTimeUtc(created).ToString("o"));
    Console.Error.Flush();
    ResumeThread(pi.hThread);
    CloseHandle(pi.hThread);
    WaitForSingleObject(pi.hProcess, INFINITE);
    uint code;
    GetExitCodeProcess(pi.hProcess, out code);
    CloseHandle(pi.hProcess);
    if (!shared) KillTree(job);
    return unchecked((int)code);
  }

  static int Kill(string name) {
    IntPtr job = OpenJobObjectW(JOB_ALL_ACCESS, false, name);
    if (job == IntPtr.Zero) {
      int err = Marshal.GetLastWin32Error();
      if (err == ERROR_FILE_NOT_FOUND) { Console.Out.WriteLine("gone"); return 0; }
      Console.Error.WriteLine("ODJOB1 err " + err + " OpenJobObject failed");
      return 202;
    }
    bool done = KillTree(job);
    CloseHandle(job);
    if (!done) { Console.Error.WriteLine("ODJOB1 err 1460 job still has processes"); return 203; }
    Console.Out.WriteLine("killed");
    return 0;
  }

  // 先结束跳出 Job 的后代，再结束 Job，等到 Job 里没有活着的进程（最多 60 秒）。
  static bool KillTree(IntPtr job) {
    List<IntPtr> escaped = new List<IntPtr>();
    foreach (uint pid in FindEscaped(job)) {
      IntPtr h = OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE, false, pid);
      if (h == IntPtr.Zero) continue;
      TerminateProcess(h, 1);
      escaped.Add(h);
    }
    TerminateJobObject(job, 1);
    foreach (IntPtr h in escaped) { WaitForSingleObject(h, 10000); CloseHandle(h); }
    for (int i = 0; i < 3000; i++) {
      if (ActiveProcesses(job) == 0) return true;
      Thread.Sleep(20);
      if (i % 50 == 49) TerminateJobObject(job, 1);
    }
    return false;
  }

  static int ActiveProcesses(IntPtr job) {
    IntPtr buf = Marshal.AllocHGlobal(64);
    try {
      if (!QueryInformationJobObject(job, 1, buf, 64, IntPtr.Zero)) return -1;
      return Marshal.ReadInt32(buf, 40);
    } finally { Marshal.FreeHGlobal(buf); }
  }

  static List<uint> JobPids(IntPtr job) {
    List<uint> list = new List<uint>();
    int sz = 8 + IntPtr.Size * 8192;
    IntPtr buf = Marshal.AllocHGlobal(sz);
    try {
      if (!QueryInformationJobObject(job, 3, buf, sz, IntPtr.Zero)) return list;
      int n = Marshal.ReadInt32(buf, 4);
      for (int i = 0; i < n; i++) list.Add((uint)Marshal.ReadIntPtr(buf, 8 + i * IntPtr.Size).ToInt64());
    } finally { Marshal.FreeHGlobal(buf); }
    return list;
  }

  // 进程的创建时间；打不开时返回 0。
  static long CreationTime(uint pid) {
    IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (h == IntPtr.Zero) return 0;
    try {
      long created, exited, kernel, user;
      return GetProcessTimes(h, out created, out exited, out kernel, out user) ? created : 0;
    } finally { CloseHandle(h); }
  }

  static bool InJob(uint pid, IntPtr job) {
    IntPtr h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (h == IntPtr.Zero) return true;
    try {
      bool r;
      return IsProcessInJob(h, job, out r) ? r : true;
    } finally { CloseHandle(h); }
  }

  // 从 Job 里的进程出发按父进程号往下找；子进程的创建时间早于"父进程"的，说明进程号被复用了，不算。
  static List<uint> FindEscaped(IntPtr job) {
    Dictionary<uint, long> known = new Dictionary<uint, long>();
    foreach (uint pid in JobPids(job)) {
      long c = CreationTime(pid);
      if (c != 0) known[pid] = c;
    }
    List<uint[]> entries = new List<uint[]>();
    IntPtr snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return new List<uint>();
    try {
      PROCESSENTRY32W e = new PROCESSENTRY32W();
      e.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
      if (Process32FirstW(snap, ref e)) {
        do { entries.Add(new uint[] { e.th32ProcessID, e.th32ParentProcessID }); } while (Process32NextW(snap, ref e));
      }
    } finally { CloseHandle(snap); }
    List<uint> escaped = new List<uint>();
    bool changed = true;
    while (changed) {
      changed = false;
      foreach (uint[] pe in entries) {
        uint pid = pe[0], ppid = pe[1];
        if (pid == 0 || known.ContainsKey(pid)) continue;
        long parentCreated;
        if (!known.TryGetValue(ppid, out parentCreated)) continue;
        long c = CreationTime(pid);
        if (c == 0 || c < parentCreated) continue;
        known[pid] = c;
        if (!InJob(pid, job)) escaped.Add(pid);
        changed = true;
      }
    }
    return escaped;
  }
}
`;
