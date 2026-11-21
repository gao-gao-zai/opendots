// SPDX-License-Identifier: GPL-3.0-or-later
// tests/smoke-wine.sh 的小工具，在 wine 里跑（Windows 的命名对象只有 wine 里看得见）。只用 C# 5、mscorlib。
//   hold                 假托盘：照 native/windows/tray/src/SingleInstance.cs 占住 Local\OpenDots.Tray 和两个事件，
//                        模拟"另一份 OpenDots 正在运行"（m6-spec 7.2 第 0 步）。收到 Open 打印 open，收到 Quit 打印 quit 并退出；
//                        10 分钟没动静也退出（打印 timeout）。
//   wait-tray <秒>       等到会话里有托盘（Mutex 和 Quit 事件都在），退出码 0；到时间还没有，退出码 1
//   wait-no-tray <秒>    等到会话里没有托盘，退出码 0；到时间还有，退出码 1
//   lock <文件> <秒>      以只读打开文件、只许别人读（不许写、不许删、不许改名），模拟 MCP 桥占着 node.exe、
//                        或者别的程序占着要覆盖的文件。占好了打印 locked；等到 unlock 或者到时间才关掉（打印 unlocked / timeout）。
//                        一次只占一个文件
//   wait-locked <秒>     等到 lock 占好了，退出码 0；到时间还没有，退出码 1
//   unlock               让 lock 关掉文件退出
//   wait-gone <文件> <秒> 等到文件不在了（比如托盘读走了 first-run.json），退出码 0；到时间还在，退出码 1
//   wait-text <文件> <字> <秒> 等到文件里有这段字（比如卸载日志写到 Log closed），退出码 0；到时间还没有，退出码 1
// 等的时候每 100 毫秒看一次，有上限，不会一直等下去。
using System;
using System.IO;
using System.Threading;

static class SmokeTool {
  const string MutexName = @"Local\OpenDots.Tray";
  const string OpenEventName = @"Local\OpenDots.Tray.Open";
  const string QuitEventName = @"Local\OpenDots.Tray.Quit";
  const string LockedEventName = @"Local\OpenDotsSmoke.Locked";
  const string UnlockEventName = @"Local\OpenDotsSmoke.Unlock";

  static int Main(string[] args) {
    int seconds;
    if (args.Length == 1 && args[0] == "hold") return Hold();
    if (args.Length == 1 && args[0] == "unlock") return Unlock();
    if (args.Length == 2 && (args[0] == "wait-tray" || args[0] == "wait-no-tray")) {
      if (!int.TryParse(args[1], out seconds)) return 2;
      return WaitFor(args[0] == "wait-tray", seconds);
    }
    if (args.Length == 2 && args[0] == "wait-locked") {
      if (!int.TryParse(args[1], out seconds)) return 2;
      return WaitLocked(seconds);
    }
    if (args.Length == 3 && args[0] == "lock") {
      if (!int.TryParse(args[2], out seconds)) return 2;
      return Lock(args[1], seconds);
    }
    if (args.Length == 3 && args[0] == "wait-gone") {
      if (!int.TryParse(args[2], out seconds)) return 2;
      return WaitGone(args[1], seconds);
    }
    if (args.Length == 4 && args[0] == "wait-text") {
      if (!int.TryParse(args[3], out seconds)) return 2;
      return WaitText(args[1], args[2], seconds);
    }
    Console.Error.WriteLine("用法：SmokeTool hold | wait-tray <秒> | wait-no-tray <秒> | lock <文件> <秒> | wait-locked <秒> | unlock | wait-gone <文件> <秒> | wait-text <文件> <字> <秒>");
    return 2;
  }

  static int WaitText(string path, string text, int seconds) {
    DateTime end = DateTime.UtcNow.AddSeconds(seconds);
    while (true) {
      try {
        using (FileStream fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
        using (StreamReader r = new StreamReader(fs, true)) {
          if (r.ReadToEnd().Contains(text)) return 0;
        }
      } catch (IOException) {
      } catch (UnauthorizedAccessException) {
      }
      if (DateTime.UtcNow >= end) return 1;
      Thread.Sleep(100);
    }
  }

  static int Hold() {
    EventWaitHandle open = new EventWaitHandle(false, EventResetMode.AutoReset, OpenEventName);
    EventWaitHandle quit = new EventWaitHandle(false, EventResetMode.AutoReset, QuitEventName);
    bool createdNew;
    Mutex m = new Mutex(true, MutexName, out createdNew);
    if (!createdNew) { Console.WriteLine("already"); return 3; }
    Console.WriteLine("ready");
    Console.Out.Flush();
    WaitHandle[] hs = { open, quit };
    while (true) {
      int i = WaitHandle.WaitAny(hs, 600000);
      if (i == WaitHandle.WaitTimeout) { Console.WriteLine("timeout"); break; }
      if (i == 0) { Console.WriteLine("open"); Console.Out.Flush(); continue; }
      Console.WriteLine("quit");
      break;
    }
    Console.Out.Flush();
    m.ReleaseMutex();
    m.Close();
    return 0;
  }

  static int Lock(string path, int seconds) {
    EventWaitHandle unlock = new EventWaitHandle(false, EventResetMode.AutoReset, UnlockEventName);
    EventWaitHandle locked = new EventWaitHandle(false, EventResetMode.ManualReset, LockedEventName);
    FileStream fs;
    try {
      fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
    } catch (Exception e) {
      Console.WriteLine("open-failed " + e.Message);
      return 1;
    }
    Console.WriteLine("locked");
    Console.Out.Flush();
    locked.Set();
    bool got = unlock.WaitOne(seconds * 1000);
    fs.Close();
    locked.Reset();
    Console.WriteLine(got ? "unlocked" : "timeout");
    Console.Out.Flush();
    return 0;
  }

  static int WaitLocked(int seconds) {
    DateTime end = DateTime.UtcNow.AddSeconds(seconds);
    while (true) {
      EventWaitHandle e;
      if (EventWaitHandle.TryOpenExisting(LockedEventName, out e)) {
        bool set = e.WaitOne(0);
        e.Close();
        if (set) return 0;
      }
      if (DateTime.UtcNow >= end) return 1;
      Thread.Sleep(100);
    }
  }

  static int Unlock() {
    EventWaitHandle e;
    if (!EventWaitHandle.TryOpenExisting(UnlockEventName, out e)) return 1;
    e.Set();
    e.Close();
    return 0;
  }

  static int WaitGone(string path, int seconds) {
    DateTime end = DateTime.UtcNow.AddSeconds(seconds);
    while (true) {
      if (!File.Exists(path)) return 0;
      if (DateTime.UtcNow >= end) return 1;
      Thread.Sleep(100);
    }
  }

  static bool TrayPresent() {
    Mutex m;
    EventWaitHandle q;
    bool hasMutex = Mutex.TryOpenExisting(MutexName, out m);
    if (hasMutex) m.Close();
    bool hasQuit = EventWaitHandle.TryOpenExisting(QuitEventName, out q);
    if (hasQuit) q.Close();
    return hasMutex && hasQuit;
  }

  static int WaitFor(bool present, int seconds) {
    DateTime end = DateTime.UtcNow.AddSeconds(seconds);
    while (true) {
      if (TrayPresent() == present) return 0;
      if (DateTime.UtcNow >= end) return 1;
      Thread.Sleep(100);
    }
  }
}
