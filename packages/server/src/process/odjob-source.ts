// SPDX-License-Identifier: GPL-3.0-or-later
// Windows 的 Job 小程序 odjob 的 C# 源码（D-168），从 spikes/windows/jobrun.cs 改来。
// 正式包用预编译的 odjob.exe（m6-spec 4.9）；开发版第一次用时由 windows.ts 写进数据目录，用 .NET Framework 自带的 csc.exe 编译成 exe。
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
//     根进程自己退出以后，它已经不在 Job 的进程列表里：结束 Job 时也从它往下找跳出 Job 的后代，
//     它的句柄等这一步做完再关（开着句柄，进程号就不会被回收）。审查 odjob-escaped-after-root-exit、WIN-04。
//   odjob kill <Job 名> [<根进程号> <根进程的创建时间>]
//     先按父进程号找出 Job 里进程的后代中不在 Job 里的（用创建时间核对，防止进程号复用），结束它们，
//     再结束 Job，等到 Job 里没有活着的进程。标准输出写 "killed" 或 "gone"（Job 已经不在），退出码 0。
//     根进程号和创建时间可选，就是握手里的那两个（创建时间是 .NET 的 "o" 格式）。根进程可能已经自己退出了
//     （比如 ACP 关掉标准输入以后马上就结束进程）。按这个号打开的进程创建时间对得上，才从它往下找：
//     它还活着，或者退出了但 odjob run 还拿着它的句柄。打不开，或者对不上（进程号被复用了），就不用它。
//     解析不了也当没给。
//
// 查 Job 里还有几个活着的进程，用 QueryInformationJobObject 的类 1（JOBOBJECT_BASIC_ACCOUNTING_INFORMATION）。
// 长度必须正好是结构的大小：真 Windows 上给 64 报 ERROR_BAD_LENGTH（24），wine 不查（Windows 验收 V-1）。
// 原来每次都查不了，KillTree 空等满 60 秒：odjob run 在子进程结束后多挂 60 秒，odjob kill 等 60 秒后报 203。
// 现在查不了就退到类 3 的进程号列表，在标准错误输出写一行；两种都查不了就不等了。
// odjob-source.test.ts 按 Windows SDK 的结构大小核对每一处传给 Query/SetInformationJobObject 的长度。
//
// ODJOB_VERSION：v2 给 kill 加根进程，v3 加内置 MXC 专用 native exit 与可信清理失败传播。
// 开发版现编的 exe 文件名里带版本和源码的哈希，源码一改就会重编。
export const ODJOB_VERSION = 3;

export const ODJOB_SOURCE = String.raw`// SPDX-License-Identifier: GPL-3.0-or-later
// OpenDots odjob（由 packages/server/src/process/odjob-source.ts 生成，不要手改）。
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class OdJob {
  [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)] struct BASIC_LIMIT { public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass; }
  [StructLayout(LayoutKind.Sequential)] struct EXT_LIMIT { public BASIC_LIMIT Basic; public IO_COUNTERS Io; public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit; public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed; }
  // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION：4 个 LARGE_INTEGER 加 4 个 DWORD，32 位、64 位都是 48 字节。
  [StructLayout(LayoutKind.Sequential)] struct BASIC_ACCOUNTING { public long TotalUserTime; public long TotalKernelTime; public long ThisPeriodTotalUserTime; public long ThisPeriodTotalKernelTime; public uint TotalPageFaultCount; public uint TotalProcesses; public uint ActiveProcesses; public uint TotalTerminatedProcesses; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct STARTUPINFO { public int cb; public string r, d, t; public int x, y, xs, ys, xc, yc, fill, flags; public short show, r2; public IntPtr r3, hIn, hOut, hErr; }
  [StructLayout(LayoutKind.Sequential)] struct STARTUPINFOEX { public STARTUPINFO si; public IntPtr attr; }
  [StructLayout(LayoutKind.Sequential)] struct PROCINFO { public IntPtr hProcess, hThread; public int pid, tid; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct PROCESSENTRY32W { public uint dwSize; public uint cntUsage; public uint th32ProcessID; public IntPtr th32DefaultHeapID; public uint th32ModuleID; public uint cntThreads; public uint th32ParentProcessID; public int pcPriClassBase; public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile; }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr a, string n);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr OpenJobObjectW(uint acc, bool inh, string n);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr j, int c, ref EXT_LIMIT i, int l);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr j, int c, out BASIC_ACCOUNTING i, int l, IntPtr ret);
  // 只给类 3（进程号列表，长度可变）用。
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
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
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
  const int ERROR_INVALID_PARAMETER = 87;
  const uint WAIT_OBJECT_0 = 0;
  const uint WAIT_FAILED = 0xFFFFFFFF;
  // QueryInformationJobObject、SetInformationJobObject 的信息类
  const int JobObjectBasicAccountingInformation = 1;
  const int JobObjectBasicProcessIdList = 3;
  const int JobObjectExtendedLimitInformation = 9;

  public static int Main(string[] args) {
    bool nativeExit = args.Length > 0 && args[0] == "--native-exit";
    if (nativeExit) {
      string[] rest = new string[args.Length - 1];
      Array.Copy(args, 1, rest, 0, rest.Length);
      args = rest;
    }
    int result = Entry(args);
    // PSEC 中 CLR 正常关闭可在 ProcessExit 后不结束。仅显式的内置命令路径使用此方式；
    // Entry 的所有 Win32 finally 已执行，并先同步 flush，不能据此跳过清理或改变退出结果。
    if (nativeExit) {
      try { Console.Out.Flush(); Console.Error.Flush(); } catch { result = 200; }
      if (!TerminateProcess(GetCurrentProcess(), unchecked((uint)result))) return Fail(Marshal.GetLastWin32Error(), "native exit failed");
    }
    return result;
  }

  static int Entry(string[] args) {
    try {
      if (args.Length >= 2 && args[0] == "run") return Run(args[1], args.Length >= 3 && args[2] == "--shared");
      if ((args.Length == 2 || args.Length == 4) && args[0] == "kill") {
        uint rootPid = 0;
        long rootCreated = 0;
        DateTime t;
        // 根进程的参数解析不了就当没给：结束 Job 要紧。
        if (args.Length == 4 && uint.TryParse(args[2], NumberStyles.None, CultureInfo.InvariantCulture, out rootPid)
            && DateTime.TryParseExact(args[3], "o", CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out t)) {
          rootCreated = t.ToFileTimeUtc();
        } else {
          rootPid = 0;
        }
        return Kill(args[1], rootPid, rootCreated);
      }
      return Fail(87, "bad arguments");
    } catch (Exception e) {
      return Fail(0, e.GetType().Name + ": " + e.Message);
    }
  }

  static bool commandLaunched = false;
  static void CleanupFailure(string message) {
    // Child stderr may end without a newline. Keep this negative frame separate.
    Console.Error.WriteLine("\nODJOB1 cleanup_failed " + message.Replace("\r", " ").Replace("\n", " "));
    Console.Error.Flush();
  }

  static int Fail(int code, string message) {
    if (commandLaunched) CleanupFailure(code + " " + message);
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

    IntPtr job = IntPtr.Zero, policy = IntPtr.Zero, attrList = IntPtr.Zero;
    PROCINFO pi = new PROCINFO();
    bool attrInitialized = false;
    try {
    job = CreateJobObjectW(IntPtr.Zero, name);
    if (job == IntPtr.Zero) return Fail(Marshal.GetLastWin32Error(), "CreateJobObject failed");
    if (Marshal.GetLastWin32Error() == ERROR_ALREADY_EXISTS && !shared) return Fail(ERROR_ALREADY_EXISTS, "job already exists: " + name);
    EXT_LIMIT info = new EXT_LIMIT();
    info.Basic.LimitFlags = KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref info, Marshal.SizeOf(typeof(EXT_LIMIT)))) return Fail(Marshal.GetLastWin32Error(), "SetInformationJobObject failed");

    STARTUPINFOEX six = new STARTUPINFOEX();
    six.si.flags = STARTF_USESTDHANDLES;
    six.si.hIn = GetStdHandle(-10);
    six.si.hOut = GetStdHandle(-11);
    six.si.hErr = GetStdHandle(-12);
    policy = Marshal.AllocHGlobal(4);
    Marshal.WriteInt32(policy, DESKTOP_APP_BREAKAWAY_DISABLE_PROCESS_TREE);
    IntPtr size = IntPtr.Zero;
    InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
    attrList = Marshal.AllocHGlobal(size);
    attrInitialized = InitializeProcThreadAttributeList(attrList, 1, 0, ref size);
    bool haveAttr = attrInitialized && UpdateProcThreadAttribute(attrList, 0, new IntPtr(PROC_THREAD_ATTRIBUTE_DESKTOP_APP_POLICY), policy, new IntPtr(4), IntPtr.Zero, IntPtr.Zero);

    uint baseFlags = CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW;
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
    if (!AssignProcessToJobObject(job, pi.hProcess)) {
      int err = Marshal.GetLastWin32Error();
      TerminateProcess(pi.hProcess, 1);
      return Fail(err, "AssignProcessToJobObject failed");
    }
    long created, exited, kernel, user;
    if (!GetProcessTimes(pi.hProcess, out created, out exited, out kernel, out user)) {
      int err = Marshal.GetLastWin32Error();
      TerminateJobObject(job, 1);
      return Fail(err, "GetProcessTimes failed");
    }
    commandLaunched = true;
    Console.Error.WriteLine("ODJOB1 ok " + pi.pid + " " + DateTime.FromFileTimeUtc(created).ToString("o"));
    Console.Error.Flush();
    if (ResumeThread(pi.hThread) == WAIT_FAILED) {
      int err = Marshal.GetLastWin32Error();
      TerminateJobObject(job, 1);
      return Fail(err, "ResumeThread failed");
    }
    CloseHandle(pi.hThread);
    pi.hThread = IntPtr.Zero;
    if (WaitForSingleObject(pi.hProcess, INFINITE) != WAIT_OBJECT_0) {
      int err = Marshal.GetLastWin32Error();
      TerminateJobObject(job, 1);
      return Fail(err, "WaitForSingleObject failed");
    }
    uint code;
    if (!GetExitCodeProcess(pi.hProcess, out code)) return Fail(Marshal.GetLastWin32Error(), "GetExitCodeProcess failed");
    // 根进程自己退出了，已经不在 Job 的进程列表里，拿它当找跳出 Job 的后代的起点（审查 odjob-escaped-after-root-exit、WIN-04）。
    // 它的句柄等 KillTree 做完再关：开着句柄进程号就不会被回收，父进程号是它、创建时间不早于它的，一定是它的子进程。
    if (!shared) {
      string why;
      if (!KillTree(job, (uint)pi.pid, created, out why)) {
        CleanupFailure(why);
        Console.Error.Flush();
        return 203;
      }
    }
    return unchecked((int)code);
    } finally {
      if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
      if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
      if (attrInitialized) DeleteProcThreadAttributeList(attrList);
      if (attrList != IntPtr.Zero) Marshal.FreeHGlobal(attrList);
      if (policy != IntPtr.Zero) Marshal.FreeHGlobal(policy);
      if (job != IntPtr.Zero) CloseHandle(job);
    }
  }

  static int Kill(string name, uint rootPid, long rootCreated) {
    IntPtr job = OpenJobObjectW(JOB_ALL_ACCESS, false, name);
    if (job == IntPtr.Zero) {
      int err = Marshal.GetLastWin32Error();
      if (err == ERROR_FILE_NOT_FOUND) { Console.Out.WriteLine("gone"); return 0; }
      Console.Error.WriteLine("ODJOB1 err " + err + " OpenJobObject failed");
      return 202;
    }
    // 根进程：按进程号打开、创建时间对得上才拿它当起点（它还活着，或者退出了但 odjob run 还拿着它的句柄）。
    // 打不开（进程对象已经没了，odjob run 自己的 KillTree 已经做完）或者对不上（进程号被复用了）就不用。
    try {
      if (rootPid != 0 && (rootCreated == 0 || CreationTime(rootPid) != rootCreated)) rootPid = 0;
      string why;
      bool done = KillTree(job, rootPid, rootCreated, out why);
      if (!done) { Console.Error.WriteLine("ODJOB1 err " + why); return 203; }
      Console.Out.WriteLine("killed");
      return 0;
    } finally { CloseHandle(job); }
  }

  // 先结束跳出 Job 的后代，再结束 Job，等到 Job 里没有活着的进程（最多 60 秒）。
  // rootPid 不是 0 时（rootCreated 是它的创建时间），也从它往下找跳出 Job 的后代：根进程退出以后不在 Job 的进程列表里。
  // 局限：跳出 Job 的进程要是在这之前已经先结束了（比如根进程正常退出时自己结束了它），它的后代的父进程号指向一个
  // 已经没了的进程，按父进程号追不到，只能漏掉。要补上，得在根进程活着时定期扫一遍、记下跳出去的进程，这一版没做。
  // 都结束了返回 true；否则 why 写原因（"<错误码> <说明>"）。
  static bool KillTree(IntPtr job, uint rootPid, long rootCreated, out string why) {
    List<IntPtr> escaped = new List<IntPtr>();
    string escapedFailure = null;
    try {
    foreach (uint pid in FindEscaped(job, rootPid, rootCreated)) {
      IntPtr h = OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE, false, pid);
      if (h == IntPtr.Zero) {
        int err = Marshal.GetLastWin32Error();
        if (err != ERROR_INVALID_PARAMETER) escapedFailure = err + " cannot open escaped process";
        continue;
      }
      escaped.Add(h);
      if (!TerminateProcess(h, 1)) {
        int err = Marshal.GetLastWin32Error();
        if (WaitForSingleObject(h, 0) != WAIT_OBJECT_0) escapedFailure = err + " cannot terminate escaped process";
      }
    }
    TerminateJobObject(job, 1);
    // 所有 escaped 共用一个时限，不能按每个后代累加 10 秒。
    uint started = unchecked((uint)Environment.TickCount);
    foreach (IntPtr h in escaped) {
      uint elapsed = unchecked((uint)Environment.TickCount - started);
      uint remaining = elapsed >= 10000 ? 0 : 10000 - elapsed;
      if (WaitForSingleObject(h, remaining) != WAIT_OBJECT_0) escapedFailure = "1460 escaped process still active";
    }
    for (int i = 0; i < 3000; i++) {
      int err;
      int n = ActiveProcesses(job, out err);
      if (n == 0) { why = escapedFailure; return escapedFailure == null; }
      // 两种查法都不行：查不出来，空等 60 秒也没用。
      if (n < 0) { why = err + " cannot query job"; return false; }
      Thread.Sleep(20);
      if (i % 50 == 49) TerminateJobObject(job, 1);
    }
    why = "1460 job still has processes";
    return false;
    } finally { foreach (IntPtr h in escaped) CloseHandle(h); }
  }

  static bool warnedAccounting = false;

  // Job 里还活着的进程数。类 1 查不了时退到类 3 的进程号列表（第一次在标准错误输出写一行）；两种都不行返回 -1，err 是错误码。
  static int ActiveProcesses(IntPtr job, out int err) {
    BASIC_ACCOUNTING info;
    if (QueryInformationJobObject(job, JobObjectBasicAccountingInformation, out info, Marshal.SizeOf(typeof(BASIC_ACCOUNTING)), IntPtr.Zero)) {
      err = 0;
      return (int)info.ActiveProcesses;
    }
    err = Marshal.GetLastWin32Error();
    if (!warnedAccounting) {
      warnedAccounting = true;
      Console.Error.WriteLine("odjob: QueryInformationJobObject(JobObjectBasicAccountingInformation) failed with error " + err + ", counting the process id list instead");
      Console.Error.Flush();
    }
    List<uint> pids = JobPids(job);
    if (pids == null) { err = Marshal.GetLastWin32Error(); return -1; }
    return pids.Count;
  }

  // Job 里活着的进程号（类 3，长度可变）；查不了返回 null。
  static List<uint> JobPids(IntPtr job) {
    List<uint> list = new List<uint>();
    int sz = 8 + IntPtr.Size * 8192;
    IntPtr buf = Marshal.AllocHGlobal(sz);
    try {
      if (!QueryInformationJobObject(job, JobObjectBasicProcessIdList, buf, sz, IntPtr.Zero)) return null;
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

  // 从 Job 里的进程（rootPid 不是 0 时还有它）出发，按父进程号往下找；子进程的创建时间早于"父进程"的，说明进程号被复用了，不算。
  static List<uint> FindEscaped(IntPtr job, uint rootPid, long rootCreated) {
    Dictionary<uint, long> known = new Dictionary<uint, long>();
    List<uint> inJob = JobPids(job);
    if (inJob != null) {
      foreach (uint pid in inJob) {
        long c = CreationTime(pid);
        if (c != 0) known[pid] = c;
      }
    }
    if (rootPid != 0 && rootCreated != 0 && !known.ContainsKey(rootPid)) known[rootPid] = rootCreated;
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
