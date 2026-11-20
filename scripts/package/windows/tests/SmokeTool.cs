// SPDX-License-Identifier: GPL-3.0-or-later
// tests/smoke-wine.sh 的小工具，在 wine 里跑（Windows 的命名对象只有 wine 里看得见）。只用 C# 5、mscorlib。
//   hold                 假托盘：照 native/windows/tray/src/SingleInstance.cs 占住 Local\OpenDots.Tray 和两个事件，
//                        模拟"另一份 OpenDots 正在运行"（m6-spec 7.2 第 0 步）。收到 Open 打印 open，收到 Quit 打印 quit 并退出；
//                        10 分钟没动静也退出（打印 timeout）。
//   wait-tray <秒>       等到会话里有托盘（Mutex 和 Quit 事件都在），退出码 0；到时间还没有，退出码 1
//   wait-no-tray <秒>    等到会话里没有托盘，退出码 0；到时间还有，退出码 1
// 等的时候每 100 毫秒看一次，有上限，不会一直等下去。
using System;
using System.Threading;

static class SmokeTool {
  const string MutexName = @"Local\OpenDots.Tray";
  const string OpenEventName = @"Local\OpenDots.Tray.Open";
  const string QuitEventName = @"Local\OpenDots.Tray.Quit";

  static int Main(string[] args) {
    if (args.Length == 1 && args[0] == "hold") return Hold();
    if (args.Length == 2 && (args[0] == "wait-tray" || args[0] == "wait-no-tray")) {
      int seconds;
      if (!int.TryParse(args[1], out seconds)) return 2;
      return WaitFor(args[0] == "wait-tray", seconds);
    }
    Console.Error.WriteLine("用法：SmokeTool hold | wait-tray <秒> | wait-no-tray <秒>");
    return 2;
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
