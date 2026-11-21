// SPDX-License-Identifier: GPL-3.0-or-later
// 单实例和 --quit（m6-spec 5.4、7.2）：
// - 托盘启动时建 Local\OpenDots.Tray 的 Mutex（每个登录会话一个，不分安装位置）。已经有了：给 Local\OpenDots.Tray.Open 发信号，
//   第一个托盘收到后照"打开 OpenDots"处理，第二个直接退出。
// - --quit：给 Local\OpenDots.Tray.Quit 发信号，等托盘进程退出（--wait 秒，默认 60），退出码 0 表示已经退了。
// - --quit --only-self（审查 F-UNINST-3）：名字不分安装位置，卸载、升级安装版时跑的 --quit 会让另一份（压缩包版）直接退出。
//   带 --only-self 时发信号之前先看正在跑的托盘是不是这一份 exe 起的（DecideOnlySelf），不是就不发，退出码 3 或 4。
//   Quit 事件没有权限打开（托盘是以管理员身份跑的）时认不出是哪一份：带 --only-self 报 4，不带照旧报 1（审查 proc-windows-2）。
// 没有竞争窗口的做法：每个实例先"打开或新建"两个自动复位的事件，再抢 Mutex。第二个实例给 Open 发的信号会一直留在事件上，
// 第一个实例哪怕还没开始等，开始等的时候也能收到。--quit 只打开已有的 Quit 事件，不新建：没有托盘时不留下一个发过信号的事件，
// 免得之后起来的托盘一启动就退出。
// 同一用户的程序都碰得到这几个名字，最多能让 OpenDots 打开一次网页或退出（第 5.3 节"安全"），这里不多加防护。
// 只用 C# 5 语法，只引用 mscorlib、System。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Threading;

/// <summary>--quit --only-self 时看到的一个同会话、同名的进程：进程号和 exe 的完整路径（读不到为 null）。</summary>
public sealed class RunningTray {
  public readonly int Pid;
  public readonly string Path;
  public RunningTray(int pid, string path) { Pid = pid; Path = path; }
}

/// <summary>--quit --only-self 的判断：发不发 Quit；不发时以 ExitCode 结束。Message 记进 tray.log。</summary>
public sealed class OnlySelfDecision {
  public bool Send;
  public int ExitCode;
  public string Message;
}

public sealed class SingleInstance {
  public const string MutexName = @"Local\OpenDots.Tray";
  public const string OpenEventName = @"Local\OpenDots.Tray.Open";
  public const string QuitEventName = @"Local\OpenDots.Tray.Quit";

  // 留着引用：Mutex 的最后一个句柄关掉它就没了，第二个实例会以为自己是第一个
  static Mutex heldMutex;
  /// <summary>这个进程抢到了单实例。</summary>
  public static bool Held { get { return heldMutex != null; } }
  readonly EventWaitHandle openEvent;
  readonly EventWaitHandle quitEvent;

  SingleInstance(EventWaitHandle open, EventWaitHandle quit) { openEvent = open; quitEvent = quit; }

  /// <summary>
  /// 抢单实例。抢到了返回实例（之后调 Listen）。已经有一个托盘了：给它发"打开"（signalOpen 为 false 时不发：
  /// 登录自启、升级完拉起来时不该替你打开浏览器），返回 null（调用方直接退出）。
  /// 互斥量、事件打不开（被提权的实例占着：UnauthorizedAccessException；同名的是别的类型：WaitHandleCannotBeOpenedException）
  /// 时记一行日志，也返回 null，照"已有实例"退出，不抛出去（审查 S3）。
  /// 转给它打开之前先调 grantForeground（Native.AllowAnyForeground）把自己的前台权限交出去（审查 tray-second-instance-foreground）：
  /// 这个实例是你双击时由资源管理器起的，有权限；正在跑的托盘早就起来了，没有，它打开的浏览器就到不了前面、只闪任务栏按钮。
  /// 交给任何进程（ASFW_ANY）而不是只交给托盘：托盘之后经 ShellExecute 起的浏览器进程也要能用上，不靠权限沿着进程往下传。
  /// 返回 true 表示交出去了；null 时不交。
  /// </summary>
  public static SingleInstance Acquire(bool signalOpen, Func<bool> grantForeground, Action<string> log) {
    return Acquire(MutexName, OpenEventName, QuitEventName, signalOpen, grantForeground, log);
  }

  /// <summary>同上，名字由调用方给（单测用别的名字），不交前台权限。</summary>
  internal static SingleInstance Acquire(string mutexName, string openName, string quitName, bool signalOpen, Action<string> log) {
    return Acquire(mutexName, openName, quitName, signalOpen, null, log);
  }

  /// <summary>同上，名字、交前台权限的办法都由调用方给（单测用）。</summary>
  internal static SingleInstance Acquire(string mutexName, string openName, string quitName, bool signalOpen, Func<bool> grantForeground,
                                         Action<string> log) {
    EventWaitHandle open = null, quit = null;
    Mutex m = null;
    try {
      open = new EventWaitHandle(false, EventResetMode.AutoReset, openName);
      quit = new EventWaitHandle(false, EventResetMode.AutoReset, quitName);
      bool createdNew;
      m = new Mutex(true, mutexName, out createdNew);
      if (!createdNew) {
        string foreground = "";
        if (signalOpen) {
          // 先交权限再发信号：托盘收到信号后很快就会打开浏览器
          if (grantForeground != null) foreground = grantForeground() ? "（前台权限交出去了）" : "（前台权限没交成：这个进程自己也没有）";
          open.Set();
        }
        log(signalOpen ? "已经有一个托盘在跑，转给它打开" + foreground : "已经有一个托盘在跑，不打开，退出");
        Close(open, quit, m);
        return null;
      }
    } catch (UnauthorizedAccessException e) {
      log("单实例的互斥量、事件打不开（没有权限，可能有一个提权运行的托盘占着）：" + e.Message + "。照已有实例处理，退出");
      Close(open, quit, m);
      return null;
    } catch (WaitHandleCannotBeOpenedException e) {
      log("单实例的互斥量、事件打不开（同名的是别的类型）：" + e.Message + "。照已有实例处理，退出");
      Close(open, quit, m);
      return null;
    }
    heldMutex = m;   // 不主动释放：主线程结束（进程退出）时随之放开，--quit 据此知道托盘退了
    return new SingleInstance(open, quit);
  }

  static void Close(params WaitHandle[] hs) {
    foreach (WaitHandle h in hs) { if (h != null) { try { h.Close(); } catch (Exception) { } } }
  }

  /// <summary>起一个后台线程等两个事件；收到后经 poster 投给界面线程。</summary>
  public void Listen(IPoster poster, Action onOpen, Action onQuit) {
    Thread t = new Thread(delegate() {
      WaitHandle[] handles = { openEvent, quitEvent };
      while (true) {
        int i;
        try { i = WaitHandle.WaitAny(handles); } catch (Exception) { return; }
        if (i == 0) poster.Post(onOpen);
        else if (i == 1) { poster.Post(onQuit); }
      }
    });
    t.IsBackground = true;
    t.Name = "OpenDots single-instance";
    t.Start();
  }

  // --quit 的退出码（安装程序照这个分，F 块）。2 是参数不对，在 Program 里
  public const int QuitExited = 0;          // 已经退了，或者本来就没有托盘
  public const int QuitFailed = 1;          // 到时间还没退，或者事件、互斥量打不开（带 --only-self 时 Quit 事件没有权限打开是 4）
  public const int QuitOtherCopy = 3;       // --only-self：正在跑的是另一份 OpenDots，没让它退
  public const int QuitUnknownCopy = 4;     // --only-self：确定不了正在跑的是不是这一份（Quit 事件没有权限打开、读不到路径、找不到进程），没让它退

  /// <summary>
  /// --quit --wait N [--only-self]：让正在跑的托盘退出，最多等 waitSeconds 秒。
  /// 返回退出码：0 已经退了（或者本来就没有托盘），1 到时间还没退，或者事件、互斥量打不开（记一行日志，审查 S3）；
  /// 带 --only-self 时另有 3、4（DecideOnlySelf），这两种都没发 Quit。
  /// </summary>
  public static int Quit(int waitSeconds, bool onlySelf, Action<string> log) {
    return Quit(MutexName, QuitEventName, waitSeconds, onlySelf, OtherTrays, MainModulePath, MainModulePath(Process.GetCurrentProcess()), log);
  }

  /// <summary>不带 --only-self，名字由调用方给（单测用别的名字）。</summary>
  internal static int Quit(string mutexName, string quitName, int waitSeconds, Action<string> log) {
    return Quit(mutexName, quitName, waitSeconds, false, OtherTrays, MainModulePath, null, log);
  }

  /// <summary>
  /// 同上，名字、列进程、读路径都由调用方给（单测用）。listOthers 给"同会话、同名的别的进程"，pathOf 读一个进程的 exe 完整路径
  /// （读不到返回 null，不抛），selfPath 是这一份 exe 的路径（和 pathOf 同一种读法，读不到为 null）。onlySelf 为 false 时不读路径（pathOf、selfPath 不用）。
  /// </summary>
  internal static int Quit(string mutexName, string quitName, int waitSeconds, bool onlySelf,
                           Func<Process, Process[]> listOthers, Func<Process, string> pathOf, string selfPath, Action<string> log) {
    return Quit(mutexName, quitName, waitSeconds, onlySelf, OpenQuitEvent, listOthers, pathOf, selfPath, log);
  }

  /// <summary>同上，打开 Quit 事件的办法也由调用方给（单测用：mono 上造不出"没有权限"）。openQuit 没有这个事件时返回 null。</summary>
  internal static int Quit(string mutexName, string quitName, int waitSeconds, bool onlySelf, Func<string, EventWaitHandle> openQuit,
                           Func<Process, Process[]> listOthers, Func<Process, string> pathOf, string selfPath, Action<string> log) {
    try {
      return QuitCore(mutexName, quitName, waitSeconds, onlySelf, openQuit, listOthers, pathOf, selfPath, log);
    } catch (UnauthorizedAccessException e) {
      log("--quit：单实例的事件、互斥量打不开（没有权限，可能是提权运行的托盘）：" + e.Message);
      return 1;
    } catch (WaitHandleCannotBeOpenedException e) {
      log("--quit：单实例的事件、互斥量打不开（同名的是别的类型）：" + e.Message);
      return 1;
    }
  }

  static int QuitCore(string mutexName, string quitName, int waitSeconds, bool onlySelf, Func<string, EventWaitHandle> openQuit,
                      Func<Process, Process[]> listOthers, Func<Process, string> pathOf, string selfPath, Action<string> log) {
    EventWaitHandle quit;
    try {
      quit = openQuit(quitName);
    } catch (UnauthorizedAccessException e) {
      // 托盘是以管理员身份跑的：我们打不开它建的事件，也就认不出它是不是这一份（审查 proc-windows-2）。
      // 带 --only-self 时照"认不出"报 4，不发；不带时照旧由 Quit 接住，报 1
      if (!onlySelf) throw;
      log("--quit：单实例的 Quit 事件打不开（没有权限，可能是提权运行的托盘），确定不了是不是这一份，不让它退出：" + e.Message);
      return QuitUnknownCopy;
    }
    if (quit == null) {
      log("--quit：没有正在跑的托盘");
      return 0;
    }
    Stopwatch sw = Stopwatch.StartNew();
    long budget = (long)waitSeconds * 1000;
    Process self = Process.GetCurrentProcess();
    Process[] trays = listOthers(self);
    if (onlySelf) {
      // 发信号之前先认人：Quit 事件不分安装位置，发了谁在跑谁就退
      OnlySelfDecision d = DecideOnlySelf(Describe(trays, pathOf), selfPath, MutexExists(mutexName));
      log(d.Message);
      if (!d.Send) { quit.Close(); return d.ExitCode; }
    }
    quit.Set();
    quit.Close();
    log("--quit：已通知托盘退出，最多等 " + waitSeconds + " 秒");

    // 先等 Mutex：托盘的主线程结束时放开（abandoned 也算）
    Mutex m;
    if (Mutex.TryOpenExisting(mutexName, out m)) {
      bool got = false;
      try { got = m.WaitOne(Remaining(sw, budget)); }
      catch (AbandonedMutexException) { got = true; }
      if (got) { try { m.ReleaseMutex(); } catch (Exception) { } }
      m.Close();
      if (!got) { log("--quit：" + waitSeconds + " 秒内托盘没有退出"); return 1; }
    }
    // 再等进程本身没了（exe 文件解锁，安装程序才能覆盖）
    foreach (Process p in trays) {
      try {
        if (!p.WaitForExit(Remaining(sw, budget))) { log("--quit：" + waitSeconds + " 秒内托盘进程 " + p.Id + " 没有退出"); return 1; }
      } catch (Exception) { }
    }
    log("--quit：托盘已退出（" + sw.ElapsedMilliseconds + " 毫秒）");
    return 0;
  }

  static int Remaining(Stopwatch sw, long budget) {
    long r = budget - sw.ElapsedMilliseconds;
    return r <= 0 ? 0 : (int)Math.Min(r, int.MaxValue);
  }

  /// <summary>
  /// --quit --only-self 发不发 Quit（纯函数，单测对照）。others 是同会话、同名的别的进程（Path 为 null 是读不到），
  /// selfPath 是这一份 exe 的完整路径，mutexExists 是单实例的互斥量还在不在（只在一个进程都没有时看）。路径按完整路径比，不分大小写。
  /// - 有一个是这一份：发，退出码照常（0 已退，1 超时或打不开）。
  /// - 都读得到路径，没有一个是这一份：不发，3。
  /// - 有读不到路径的（比如提权运行的托盘），又没有一个确定是这一份：不发，4。自己的路径读不到也是 4。
  /// - 一个进程都没有：互斥量也没了，说明托盘在我们打开事件以后已经退了（还开着的事件是我们自己的句柄），不发，0；
  ///   互斥量还在（列进程失败、或者刚好有托盘在起来）：确定不了，不发，4。
  /// 托盘活着时一直占着互斥量（heldMutex 不放），所以"进程没了、互斥量也没了"就是没有托盘在跑，0 不会让安装程序误以为可以覆盖还在用的文件。
  /// </summary>
  public static OnlySelfDecision DecideOnlySelf(IList<RunningTray> others, string selfPath, bool mutexExists) {
    if (string.IsNullOrEmpty(selfPath))
      return Decision(false, QuitUnknownCopy, "--quit：读不到这一份 OpenDots.exe 自己的路径，确定不了正在跑的托盘是不是这一份，不让它退出");
    List<string> otherPaths = new List<string>();
    List<string> unreadable = new List<string>();
    foreach (RunningTray t in others) {
      if (t == null) continue;
      if (string.IsNullOrEmpty(t.Path)) { unreadable.Add(t.Pid.ToString()); continue; }
      if (string.Equals(t.Path, selfPath, StringComparison.OrdinalIgnoreCase))
        return Decision(true, QuitExited, "--quit：正在跑的托盘是这一份（" + selfPath + "），通知它退出");
      if (!otherPaths.Exists(delegate(string x) { return string.Equals(x, t.Path, StringComparison.OrdinalIgnoreCase); })) otherPaths.Add(t.Path);
    }
    if (unreadable.Count > 0)
      return Decision(false, QuitUnknownCopy, "--quit：读不到正在跑的托盘的路径（进程 " + string.Join("、", unreadable.ToArray()) + "，可能是提权运行的）"
        + (otherPaths.Count > 0 ? "，别的是另一份 OpenDots（" + string.Join("；", otherPaths.ToArray()) + "）" : "")
        + "，确定不了是不是这一份（" + selfPath + "），不让它退出");
    if (otherPaths.Count > 0)
      return Decision(false, QuitOtherCopy, "--quit：正在跑的是另一份 OpenDots（" + string.Join("；", otherPaths.ToArray()) + "），不让它退出");
    if (!mutexExists)
      return Decision(false, QuitExited, "--quit：托盘已经退了（找不到托盘进程，单实例的互斥量也没了），不用再通知");
    return Decision(false, QuitUnknownCopy, "--quit：单实例的事件、互斥量都在，却找不到正在跑的托盘进程，确定不了是不是这一份，不让它退出");
  }

  static OnlySelfDecision Decision(bool send, int code, string message) {
    OnlySelfDecision d = new OnlySelfDecision();
    d.Send = send;
    d.ExitCode = code;
    d.Message = message;
    return d;
  }

  // 列出来的进程配上路径。读不到路径、而且已经退了的不算（列完到读路径之间退出的）
  static List<RunningTray> Describe(Process[] trays, Func<Process, string> pathOf) {
    List<RunningTray> r = new List<RunningTray>();
    foreach (Process p in trays) {
      string path = pathOf(p);
      if (path == null && HasExited(p)) continue;
      int pid = -1;
      try { pid = p.Id; } catch (Exception) { }
      r.Add(new RunningTray(pid, path));
    }
    return r;
  }

  static bool HasExited(Process p) {
    try { return p.HasExited; } catch (Exception) { return false; }   // 提权的进程查不了，当作还在
  }

  /// <summary>打开已有的 Quit 事件（只打开，不新建）；没有返回 null。没有权限时抛 UnauthorizedAccessException，同名的是别的类型时抛 WaitHandleCannotBeOpenedException。</summary>
  static EventWaitHandle OpenQuitEvent(string name) {
    EventWaitHandle h;
    return EventWaitHandle.TryOpenExisting(name, out h) ? h : null;
  }

  /// <summary>进程的 exe 完整路径（MainModule.FileName）；读不到（提权的进程、已经退了）返回 null。</summary>
  static string MainModulePath(Process p) {
    try {
      ProcessModule m = p.MainModule;
      return m == null ? null : m.FileName;
    } catch (Exception) {
      return null;
    }
  }

  // 单实例的互斥量在不在。没有权限打开也算在（有个提权的托盘占着）
  static bool MutexExists(string mutexName) {
    Mutex m;
    try {
      if (!Mutex.TryOpenExisting(mutexName, out m)) return false;
    } catch (UnauthorizedAccessException) {
      return true;
    }
    m.Close();
    return true;
  }

  // 同一个会话里、同名的别的进程（托盘）。拿不到会话号时不按会话筛。
  static Process[] OtherTrays(Process self) {
    try {
      Process[] all = Process.GetProcessesByName(self.ProcessName);
      List<Process> r = new List<Process>();
      foreach (Process p in all) {
        if (p.Id == self.Id) continue;
        bool sameSession = true;
        try { sameSession = p.SessionId == self.SessionId; } catch (Exception) { }
        if (sameSession) r.Add(p);
      }
      return r.ToArray();
    } catch (Exception) {
      return new Process[0];
    }
  }
}
