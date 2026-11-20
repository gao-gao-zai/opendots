// SPDX-License-Identifier: GPL-3.0-or-later
// 单实例和 --quit（m6-spec 5.4、7.2）：
// - 托盘启动时建 Local\OpenDots.Tray 的 Mutex（每个登录会话一个，不分安装位置）。已经有了：给 Local\OpenDots.Tray.Open 发信号，
//   第一个托盘收到后照"打开 OpenDots"处理，第二个直接退出。
// - --quit：给 Local\OpenDots.Tray.Quit 发信号，等托盘进程退出（--wait 秒，默认 60），退出码 0 表示已经退了。
// 没有竞争窗口的做法：每个实例先"打开或新建"两个自动复位的事件，再抢 Mutex。第二个实例给 Open 发的信号会一直留在事件上，
// 第一个实例哪怕还没开始等，开始等的时候也能收到。--quit 只打开已有的 Quit 事件，不新建：没有托盘时不留下一个发过信号的事件，
// 免得之后起来的托盘一启动就退出。
// 同一用户的程序都碰得到这几个名字，最多能让 OpenDots 打开一次网页或退出（第 5.3 节"安全"），这里不多加防护。
// 只用 C# 5 语法，只引用 mscorlib、System。
using System;
using System.Diagnostics;
using System.Threading;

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
  /// </summary>
  public static SingleInstance Acquire(bool signalOpen, Action<string> log) {
    return Acquire(MutexName, OpenEventName, QuitEventName, signalOpen, log);
  }

  /// <summary>同上，名字由调用方给（单测用别的名字）。</summary>
  internal static SingleInstance Acquire(string mutexName, string openName, string quitName, bool signalOpen, Action<string> log) {
    EventWaitHandle open = null, quit = null;
    Mutex m = null;
    try {
      open = new EventWaitHandle(false, EventResetMode.AutoReset, openName);
      quit = new EventWaitHandle(false, EventResetMode.AutoReset, quitName);
      bool createdNew;
      m = new Mutex(true, mutexName, out createdNew);
      if (!createdNew) {
        if (signalOpen) open.Set();
        log(signalOpen ? "已经有一个托盘在跑，转给它打开" : "已经有一个托盘在跑，不打开，退出");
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

  /// <summary>
  /// --quit --wait N：让正在跑的托盘退出，最多等 waitSeconds 秒。
  /// 返回退出码：0 已经退了（或者本来就没有托盘），1 到时间还没退，或者事件、互斥量打不开（记一行日志，审查 S3）。
  /// </summary>
  public static int Quit(int waitSeconds, Action<string> log) {
    return Quit(MutexName, QuitEventName, waitSeconds, log);
  }

  /// <summary>同上，名字由调用方给（单测用别的名字）。</summary>
  internal static int Quit(string mutexName, string quitName, int waitSeconds, Action<string> log) {
    try {
      return QuitCore(mutexName, quitName, waitSeconds, log);
    } catch (UnauthorizedAccessException e) {
      log("--quit：单实例的事件、互斥量打不开（没有权限，可能是提权运行的托盘）：" + e.Message);
      return 1;
    } catch (WaitHandleCannotBeOpenedException e) {
      log("--quit：单实例的事件、互斥量打不开（同名的是别的类型）：" + e.Message);
      return 1;
    }
  }

  static int QuitCore(string mutexName, string quitName, int waitSeconds, Action<string> log) {
    EventWaitHandle quit;
    if (!EventWaitHandle.TryOpenExisting(quitName, out quit)) {
      log("--quit：没有正在跑的托盘");
      return 0;
    }
    Stopwatch sw = Stopwatch.StartNew();
    long budget = (long)waitSeconds * 1000;
    Process self = Process.GetCurrentProcess();
    Process[] trays = OtherTrays(self);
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

  // 同一个会话里、同名的别的进程（托盘）。拿不到会话号时不按会话筛。
  static Process[] OtherTrays(Process self) {
    try {
      Process[] all = Process.GetProcessesByName(self.ProcessName);
      System.Collections.Generic.List<Process> r = new System.Collections.Generic.List<Process>();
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
