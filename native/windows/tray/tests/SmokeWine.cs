// SPDX-License-Identifier: GPL-3.0-or-later
// wine 实跑托盘（m6-spec 11.3 的"wine 下的冒烟"）：在 Linux 的 mono 上跑这个驱动，它起自己的 Xvfb，用 wine 起 OpenDots.exe，
// 假服务（tests/FakeService.cs）冒充 node\node.exe。每个场景一个安装目录（路径带中文和空格），看假服务记下的 fake-log.txt、
// 托盘的退出码和 tray.log 判断对不对。
// 用法（tests/smoke-wine.sh 会这样调）：
//   mono SmokeWine.exe --tray <OpenDots.exe> --fake <FakeService.exe> --run <输出目录> --display <N> [--only 场景,场景] [--probe <FocusProbe.exe>]
// 给了 --probe 时，C、E、F、I 场景在弹窗出来以后用 FocusProbe（tests/FocusProbe.cs）在 wine 里读初始焦点在哪个按钮上（审查 S2）。
// D2 加的：L 真的注册表（scratch 前缀里 query → enable → query → disable → reenable 出错 → repoint，再造一个被任务管理器关掉的值，
// 换另一份 OpenDots 走 reenable → enable → disable；别的值、别的键当哨兵），M first-run.json 和 tray-hint-shown，N 气泡的截图，O 起服务前补上注册表里新加的 Path（L 的第三轮看本地不在的 targetExists）。
// 后加的：P --quit --only-self（另一个目录拷出来的 exe 不让托盘退、退出码 3，同一个 exe 让它退），Q --after-cancel（不开浏览器、不弹气泡、不记标记），
// R 提权托盘的 Quit 事件打不开（tests/EventSquat.cs 建一个拒绝所有人的事件冒充）：--only-self 报 4，不带报 1（审查 proc-windows-2）。
// V 验收的真 Windows 审查加的：S 注销被取消（tests/SessionPoke.cs 发 WM_QUERYENDSESSION、wParam 为 FALSE 的 WM_ENDSESSION）：托盘、服务照常在
// （审查 tray-endsession-cancel）；T 环境块里有只差大小写的两项（tests/EnvDupLaunch.cs 用这样的环境起托盘）：服务照常起、只拿到一份（审查 tray-env-duplicate-keys）。
// 注册表的准备、核对用 wine 自带的 reg.exe（只在这个 scratch 前缀里）；托盘自己只用 .NET 的注册表类。
// 环境：WINEPREFIX、WINEARCH 由调用的人设好；DISPLAY 由这里按 --display 设。只结束自己起的进程（Xvfb、wine），最后 wineserver -k。
// 只用 C# 5 语法。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;

static class SmokeWine {
  static string trayExe, fakeExe, probeExe, squatExe, pokeExe, envDupExe, runDir, display, prefix, trayLogPath;
  static readonly List<string> results = new List<string>();
  static readonly UTF8Encoding Utf8 = new UTF8Encoding(false);
  static int bad;
  static Process xvfb;
  static StreamWriter report;

  static int Main(string[] argv) {
    HashSet<string> only = null;
    for (int i = 0; i + 1 < argv.Length; i += 2) {
      switch (argv[i]) {
        case "--tray": trayExe = Path.GetFullPath(argv[i + 1]); break;
        case "--fake": fakeExe = Path.GetFullPath(argv[i + 1]); break;
        case "--probe": probeExe = Path.GetFullPath(argv[i + 1]); break;
        case "--squat": squatExe = Path.GetFullPath(argv[i + 1]); break;
        case "--poke": pokeExe = Path.GetFullPath(argv[i + 1]); break;
        case "--envdup": envDupExe = Path.GetFullPath(argv[i + 1]); break;
        case "--run": runDir = Path.GetFullPath(argv[i + 1]); break;
        case "--display": display = argv[i + 1]; break;
        case "--only": only = new HashSet<string>(argv[i + 1].Split(',')); break;
        default: Console.Error.WriteLine("不认识的参数 " + argv[i]); return 2;
      }
    }
    prefix = Environment.GetEnvironmentVariable("WINEPREFIX");
    if (trayExe == null || fakeExe == null || runDir == null || display == null || string.IsNullOrEmpty(prefix)) {
      Console.Error.WriteLine("用法：SmokeWine --tray <exe> --fake <exe> --run <目录> --display <N>（先设 WINEPREFIX）");
      return 2;
    }
    if (File.Exists("/tmp/.X" + display + "-lock")) { Console.Error.WriteLine("显示 :" + display + " 已经有人在用，换一个"); return 2; }
    Directory.CreateDirectory(runDir);
    report = new StreamWriter(Path.Combine(runDir, "report.txt"), false, Utf8);
    report.AutoFlush = true;
    trayLogPath = Path.Combine(prefix, "drive_c/users/" + Environment.UserName + "/AppData/Local/OpenDots/tray.log");
    Environment.SetEnvironmentVariable("DISPLAY", ":" + display);
    Environment.SetEnvironmentVariable("WINEDEBUG", "-all");
    Environment.SetEnvironmentVariable("WINEDLLOVERRIDES", "winemenubuilder.exe=d");
    // 会话总线指到一个不存在的套接字：不然 libdbus 在新的 X 显示上自动起 dbus-daemon，还往真主目录的 ~/.dbus/session-bus 写地址文件
    Environment.SetEnvironmentVariable("DBUS_SESSION_BUS_ADDRESS", "unix:path=" + Path.Combine(runDir, "no-dbus-socket"));
    try {
      StartXvfb();
      // 先把 wine 和 wine-mono 热起来（第一次起要好几秒），免得第一个场景超时
      Stopwatch warm = Stopwatch.StartNew();
      RunWine(new string[] { "cmd", "/c", "exit", "0" }, 120000);
      Say("wine 热身 " + warm.ElapsedMilliseconds + " 毫秒");

      Scenario(only, "A-手动启动", ScenarioUser);
      Scenario(only, "B-崩溃重启", ScenarioCrashRestart);
      Scenario(only, "C-fatal中文", ScenarioFatal);
      Scenario(only, "D-卡住强杀", ScenarioHang);
      Scenario(only, "E-反复崩溃", ScenarioCrashLoop);
      Scenario(only, "F-版本不一致", ScenarioMismatch);
      Scenario(only, "G-服务自己退", ScenarioServiceExit);
      Scenario(only, "H-坏行", ScenarioBadLines);
      Scenario(only, "I-配对核对", ScenarioPair);
      Scenario(only, "J-注销", ScenarioSessionEnd);
      Scenario(only, "K-没有托盘时quit", ScenarioQuitNone);
      Scenario(only, "L-注册表", ScenarioRegistry);
      Scenario(only, "M-first-run", ScenarioFirstRun);
      Scenario(only, "N-气泡", ScenarioBalloon);
      Scenario(only, "O-PATH", ScenarioPathRefresh);
      Scenario(only, "P-只退自己", ScenarioOnlySelf);
      Scenario(only, "Q-after-cancel", ScenarioAfterCancel);
      Scenario(only, "R-提权托盘的quit", ScenarioElevatedQuit);
      Scenario(only, "S-注销被取消", ScenarioSessionCancel);
      Scenario(only, "T-环境变量只差大小写", ScenarioEnvDuplicates);
    } catch (Exception e) {
      bad++;
      Say("驱动出错：" + e);
    } finally {
      Cleanup();
    }
    Say("");
    foreach (string r in results) Say(r);
    Say(bad == 0 ? "全部通过" : "失败 " + bad + " 项");
    report.Close();
    return bad == 0 ? 0 : 1;
  }

  static void Say(string s) { Console.WriteLine(s); if (report != null) report.WriteLine(s); }

  // ---------- 基础设施 ----------

  static void StartXvfb() {
    ProcessStartInfo si = new ProcessStartInfo("Xvfb", ":" + display + " -screen 0 1280x800x24 -nolisten tcp -displayfd 1");
    si.UseShellExecute = false;
    si.RedirectStandardOutput = true;
    si.RedirectStandardError = true;
    xvfb = Process.Start(si);
    xvfb.ErrorDataReceived += delegate { };
    xvfb.BeginErrorReadLine();
    // -displayfd：准备好了才往 fd 1 写显示号
    string line = xvfb.StandardOutput.ReadLine();
    if (line == null || line.Trim() != display) throw new Exception("Xvfb 没起来：" + line);
    Say("Xvfb :" + display + " pid " + xvfb.Id);
  }

  static void Cleanup() {
    try {
      Process k = Process.Start(new ProcessStartInfo("wineserver", "-k") { UseShellExecute = false });
      k.WaitForExit(30000);
      Say("wineserver -k 退出码 " + (k.HasExited ? k.ExitCode.ToString() : "（没退）"));
    } catch (Exception e) { Say("wineserver -k 出错：" + e.Message); }
    if (xvfb != null) {
      try { if (!xvfb.HasExited) { xvfb.Kill(); xvfb.WaitForExit(10000); } Say("Xvfb 已结束（pid " + xvfb.Id + "）"); } catch (Exception e) { Say("结束 Xvfb 出错：" + e.Message); }
    }
  }

  static string Quote(string a) { return InstallLayout.QuoteArg(a); }

  static Process StartWine(string[] args) {
    StringBuilder sb = new StringBuilder();
    foreach (string a in args) { if (sb.Length > 0) sb.Append(' '); sb.Append(Quote(a)); }
    ProcessStartInfo si = new ProcessStartInfo("wine", sb.ToString());
    si.UseShellExecute = false;
    si.RedirectStandardOutput = true;
    si.RedirectStandardError = true;
    Process p = Process.Start(si);
    p.OutputDataReceived += delegate { };
    p.ErrorDataReceived += delegate { };
    p.BeginOutputReadLine();
    p.BeginErrorReadLine();
    return p;
  }

  /// <summary>
  /// 跑 wine 的命令、收下 stdout。参数一律加双引号：mono 在 Linux 上按 shell 的规则拆命令行，不加引号的反斜杠会被吃掉
  /// （注册表的路径全是反斜杠）；双引号里反斜杠后面不是 " \ $ ` 时原样保留。所以参数里不许有这几个字符、不许有连着的两个反斜杠、不许以反斜杠结尾。
  /// </summary>
  static int RunWineOut(string[] args, int timeoutMs, out string stdout) {
    StringBuilder sb = new StringBuilder();
    foreach (string a in args) {
      if (a.IndexOfAny(new char[] { '"', '$', '`' }) >= 0 || a.EndsWith("\\") || a.Contains("\\\\"))
        throw new ArgumentException("这个参数没法原样传给 wine：" + a);
      if (sb.Length > 0) sb.Append(' ');
      sb.Append('"').Append(a).Append('"');
    }
    ProcessStartInfo si = new ProcessStartInfo("wine", sb.ToString());
    si.UseShellExecute = false;
    si.RedirectStandardOutput = true;
    si.RedirectStandardError = true;
    Process p = Process.Start(si);
    p.ErrorDataReceived += delegate { };
    p.BeginErrorReadLine();
    string text = p.StandardOutput.ReadToEnd();
    if (!p.WaitForExit(timeoutMs)) { try { p.Kill(); } catch (Exception) { } throw new Exception("wine " + string.Join(" ", args) + " 超时"); }
    p.WaitForExit();
    stdout = text;
    return p.ExitCode;
  }

  /// <summary>跑 wine 的命令，只等进程退出（不等 stdout、stderr 读到结束）。</summary>
  static int RunWineExitOnly(string[] args, int timeoutMs) {
    Process p = StartWine(args);
    if (!p.WaitForExit(timeoutMs)) { try { p.Kill(); } catch (Exception) { } throw new Exception("wine " + string.Join(" ", args) + " 超时"); }
    return p.ExitCode;
  }

  static int RunWine(string[] args, int timeoutMs) {
    Process p = StartWine(args);
    if (!p.WaitForExit(timeoutMs)) { try { p.Kill(); } catch (Exception) { } throw new Exception("wine " + string.Join(" ", args) + " 超时"); }
    p.WaitForExit();
    return p.ExitCode;
  }

  static void WaitFor(Func<bool> cond, int timeoutMs, string what) {
    Stopwatch sw = Stopwatch.StartNew();
    while (!cond()) {
      if (sw.ElapsedMilliseconds > timeoutMs) throw new Exception("等 " + what + " 超时（" + timeoutMs + " 毫秒）");
      Thread.Sleep(100);
    }
  }

  sealed class Install {
    public string Root, Dir, Exe, FakeLog, FakeState;
    public Process Tray;
    public long TrayLogStart;

    public string Log() { return File.Exists(FakeLog) ? File.ReadAllText(FakeLog, Utf8) : ""; }
    public int Gen() { return File.Exists(FakeState) ? int.Parse(File.ReadAllText(FakeState).Trim()) : 0; }
    public int Count(string needle) {
      int n = 0, at = 0;
      string s = Log();
      while ((at = s.IndexOf(needle, at, StringComparison.Ordinal)) >= 0) { n++; at += needle.Length; }
      return n;
    }
    public string TrayLog() {
      if (!File.Exists(trayLogPath)) return "";
      byte[] all = File.ReadAllBytes(trayLogPath);
      long start = all.Length >= TrayLogStart ? TrayLogStart : 0;   // 滚动过就从头
      return Utf8.GetString(all, (int)start, (int)(all.Length - start));
    }
  }

  static Install Make(string name, params string[] scriptLines) {
    Install i = new Install();
    i.Root = Path.Combine(runDir, name);
    i.Dir = Path.Combine(i.Root, "安装 目录");
    Directory.CreateDirectory(Path.Combine(i.Dir, "node"));
    Directory.CreateDirectory(Path.Combine(i.Dir, "app"));
    i.Exe = Path.Combine(i.Dir, "OpenDots.exe");
    File.Copy(trayExe, i.Exe, true);
    File.Copy(fakeExe, Path.Combine(i.Dir, "node/node.exe"), true);
    File.WriteAllText(Path.Combine(i.Dir, "app/server.mjs"), string.Join("\n", scriptLines) + "\n", Utf8);
    // 升级留下的旧 node（7.2）：托盘启动时应当清掉
    File.WriteAllText(Path.Combine(i.Dir, "node/node.exe.old-20261121T000000"), "old");
    i.FakeLog = Path.Combine(i.Dir, "app/fake-log.txt");
    i.FakeState = Path.Combine(i.Dir, "app/fake-state.txt");
    i.TrayLogStart = File.Exists(trayLogPath) ? new FileInfo(trayLogPath).Length : 0;
    return i;
  }

  static void Launch(Install i, params string[] args) {
    List<string> a = new List<string>();
    a.Add(i.Exe);
    a.AddRange(args);
    i.Tray = StartWine(a.ToArray());
  }

  static int Quit(Install i, int waitSeconds, int timeoutMs) {
    return RunWine(new string[] { i.Exe, "--quit", "--wait", waitSeconds.ToString() }, timeoutMs);
  }

  static int QuitOnlySelf(string exe, int waitSeconds, int timeoutMs) {
    return RunWine(new string[] { exe, "--quit", "--only-self", "--wait", waitSeconds.ToString() }, timeoutMs);
  }

  static int WaitTrayExit(Install i, int timeoutMs) {
    if (!i.Tray.WaitForExit(timeoutMs)) throw new Exception("托盘 " + timeoutMs + " 毫秒内没退");
    i.Tray.WaitForExit();
    return i.Tray.ExitCode;
  }

  static void Check(bool cond, string what) {
    if (!cond) throw new Exception(what);
  }

  static void Screenshot(Install i, string name) {
    string xwd = Path.Combine(i.Root, name + ".xwd");
    for (int attempt = 1; attempt <= 2; attempt++) {
      ProcessStartInfo si = new ProcessStartInfo("xwd", "-root -silent -display :" + display + " -out " + Quote(xwd));
      si.UseShellExecute = false;
      si.RedirectStandardError = true;
      Process p = Process.Start(si);
      string err = p.StandardError.ReadToEnd();
      p.WaitForExit(20000);
      if (File.Exists(xwd) && new FileInfo(xwd).Length > 100) return;
      Say("  截图 " + name + " 第 " + attempt + " 次没成：退出码 " + (p.HasExited ? p.ExitCode.ToString() : "?") + " " + err.Trim());
      File.Delete(xwd);
      Thread.Sleep(500);
    }
  }

  // 审查 S2：弹窗出来时键盘焦点在哪个按钮上（回车、空格按的是它）。FocusProbe 在 wine 里跑，结果写在 <场景>/<name>.txt
  static void CheckFocus(Install i, string name, string title, string want) {
    if (probeExe == null) { Say("  没给 --probe，不查焦点"); return; }
    string outFile = Path.Combine(i.Root, name + ".txt");
    // 用正斜杠：mono 在 Linux 上拆命令行时会吃掉没加引号的反斜杠
    int code = RunWine(new string[] { probeExe, "Z:" + outFile }, 60000);
    string text = File.Exists(outFile) ? File.ReadAllText(outFile, Utf8) : "";
    Say("  焦点（" + name + "）：" + text.Trim().Replace("\t", " / ").Replace("\n", " | "));
    Check(code == 0, "FocusProbe 退出码 " + code);
    bool found = false;
    foreach (string line in text.Split('\n')) {
      string[] f = line.Split('\t');
      if (f.Length < 2 || f[0] != title) continue;
      found = true;
      Check(f[1] == want, "窗口 " + title + " 的初始焦点应在 " + want + " 上，实际在 " + f[1]);
    }
    Check(found, "没找到窗口 " + title);
  }

  static void Scenario(HashSet<string> only, string name, Action<string> body) {
    if (only != null && !only.Contains(name.Substring(0, 1))) return;
    Say("== " + name);
    Stopwatch sw = Stopwatch.StartNew();
    try {
      body(name);
      results.Add("通过 " + name + "（" + (sw.ElapsedMilliseconds / 1000.0).ToString("0.0") + " 秒）");
    } catch (Exception e) {
      bad++;
      results.Add("失败 " + name + "：" + e.Message);
      Say("  失败：" + e.Message);
    } finally {
      // 不管成败都把这一场的日志留下来，再把这一场起的托盘收掉（只结束自己起的）
      string root = Path.Combine(runDir, name);
      try {
        if (File.Exists(trayLogPath)) {
          Install probe = currentInstall;
          if (probe != null) File.WriteAllText(Path.Combine(root, "tray.log"), probe.TrayLog(), Utf8);
        }
      } catch (Exception e) { Say("  复制 tray.log 出错：" + e.Message); }
      if (currentInstall != null && currentInstall.Tray != null && !currentInstall.Tray.HasExited) {
        Say("  托盘还在，--quit 收掉");
        try { Quit(currentInstall, 40, 60000); currentInstall.Tray.WaitForExit(20000); } catch (Exception e) { Say("  收不掉：" + e.Message); }
        if (!currentInstall.Tray.HasExited) { try { currentInstall.Tray.Kill(); } catch (Exception) { } }
      }
      currentInstall = null;
    }
  }

  static Install currentInstall;

  static Install New(string name, params string[] script) {
    currentInstall = Make(name, script);
    return currentInstall;
  }

  // ---------- 场景 ----------

  // 手动启动：hello 带中文路径和 launchedBy user，HTTP 起来后自动打开一次；第二个实例只让第一个打开，自己退；--quit 让它退
  static void ScenarioUser(string name) {
    Install i = New(name, "hello; state starting nourl; sleep 300; state open; serve");
    Launch(i);
    WaitFor(delegate { return i.Count("recv {\"t\":\"open\"}") >= 1; }, 60000, "自动打开");
    string log = i.Log();
    Check(log.Contains("\"launchedBy\":\"user\""), "hello 里 launchedBy 是 user");
    Check(log.Contains("安装 目录\\\\OpenDots.exe\""), "hello 的 exePath 带中文、空格，不乱码");
    Check(log.Contains("\"trayVersion\":\"0.1.0\""), "trayVersion");
    Check(!log.Contains("recv-bom"), "第一行没有 BOM");
    Check(log.Contains("args=") && log.Contains("安装 目录\\app\\server.mjs --control-stdio"), "node 的参数");
    Check(!File.Exists(Path.Combine(i.Dir, "node/node.exe.old-20261121T000000")), "清掉了 node.exe.old-*");
    // 第二个实例
    Stopwatch sw = Stopwatch.StartNew();
    int code2 = RunWine(new string[] { i.Exe }, 60000);
    Say("  第二个实例退出码 " + code2 + "，" + sw.ElapsedMilliseconds + " 毫秒");
    Check(code2 == 0, "第二个实例退出码 0");
    WaitFor(delegate { return i.Count("recv {\"t\":\"open\"}") >= 2; }, 20000, "第二个实例让第一个打开");
    Check(i.Gen() == 1, "没有起第二个服务");
    // --quit
    sw = Stopwatch.StartNew();
    int q = Quit(i, 30, 60000);
    Say("  --quit 退出码 " + q + "，" + sw.ElapsedMilliseconds + " 毫秒");
    Check(q == 0, "--quit 退出码 0");
    Check(i.Tray.HasExited || i.Tray.WaitForExit(10000), "托盘退了");
    Check(i.Tray.ExitCode == 0, "托盘退出码 0：" + i.Tray.ExitCode);
    Check(i.Log().Contains("recv {\"t\":\"shutdown\",\"reason\":\"upgrade\"}"), "--quit 发的是 shutdown upgrade");
    string tl = i.TrayLog();
    Check(tl.Contains("服务进程已起：pid"), "tray.log 记了起服务：" + tl);
    Check(tl.Contains("退出码 0"), "tray.log 记了退出码");
  }

  // --autostart：不自动打开；服务以 70 退出，2 秒后重启第 2 代
  static void ScenarioCrashRestart(string name) {
    Install i = New(name, "hello; state open; sleep 1500; exit 70", "hello; state open; serve");
    Launch(i, "--autostart");
    WaitFor(delegate { return i.Log().Contains("gen=2 start"); }, 60000, "第 2 代");
    WaitFor(delegate { return i.Log().Contains("gen=2 recv {\"t\":\"hello\""); }, 20000, "第 2 代的 hello");
    string log = i.Log();
    Check(log.Contains("\"launchedBy\":\"autostart\""), "launchedBy autostart");
    long exit1 = Stamp(log, "gen=1 exit 70"), start2 = Stamp(log, "gen=2 start");
    Say("  第 1 代退出到第 2 代起来 " + (start2 - exit1) + " 毫秒");
    Check(start2 - exit1 >= 1900, "重启前等了 2 秒：" + (start2 - exit1));
    Check(i.Count("recv {\"t\":\"open\"}") == 0, "自启不自动打开");
    Check(Quit(i, 30, 60000) == 0, "--quit");
    Check(WaitTrayExit(i, 10000) == 0, "托盘退出码 0");
    Check(i.Gen() == 2, "只起了两代");
    string tl = i.TrayLog();
    Check(tl.Contains("退出码 70"), "tray.log 记了 70：" + tl);
    Check(tl.Contains("累计重启 1 次"), "tray.log 记了重启次数：" + tl);
  }

  static long Stamp(string log, string needle) {
    int at = log.IndexOf(needle, StringComparison.Ordinal);
    if (at < 0) throw new Exception("fake-log 里没有 " + needle);
    int ls = log.LastIndexOf('\n', at) + 1;
    return long.Parse(log.Substring(ls, log.IndexOf(' ', ls) - ls));
  }

  // fatal（自检没过，和 git 有关）：不重启，弹 5.7 的窗口；中文的原因原样到托盘
  static void ScenarioFatal(string name) {
    Install i = New(name, "hello; stderr 调用栈：在 某处 ✓; fatal self_check 没有找到 git：请安装 Git for Windows 2.38 以上（张三的电脑）; exit 1");
    Launch(i);
    WaitFor(delegate { return i.Log().Contains("gen=1 exit 1"); }, 60000, "服务退出");
    WaitFor(delegate { return i.TrayLog().Contains("退出码 1"); }, 20000, "tray.log 记下退出码 1");
    Thread.Sleep(5000);   // 看 5 秒内不重启（重启延迟是 2 秒）
    Check(i.Gen() == 1, "不重启：代数 " + i.Gen());
    string tl = i.TrayLog();
    Check(tl.Contains("self_check") && tl.Contains("没有找到 git：请安装 Git for Windows 2.38 以上（张三的电脑）"), "fatal 的中文原样：" + tl);
    Check(!i.Tray.HasExited, "托盘还在（等你点）");
    Screenshot(i, "fatal-dialog");
    CheckFocus(i, "focus-fatal", "OpenDots", "重试");
    Check(Quit(i, 30, 60000) == 0, "停下以后 --quit");
    Check(WaitTrayExit(i, 10000) == 0, "托盘退出码 0");
  }

  // 卡住：不理 shutdown，30 秒后强制结束
  static void ScenarioHang(string name) {
    Install i = New(name, "hello; state open; hang");
    Launch(i, "--autostart");
    WaitFor(delegate { return i.Log().Contains("recv {\"t\":\"hello\""); }, 60000, "hello");
    Stopwatch sw = Stopwatch.StartNew();
    int q = Quit(i, 60, 90000);
    long ms = sw.ElapsedMilliseconds;
    Say("  --quit 用了 " + ms + " 毫秒，退出码 " + q);
    Check(q == 0, "--quit 退出码 0");
    Check(ms >= 29000 && ms < 45000, "30 秒左右强制结束：" + ms);
    Check(WaitTrayExit(i, 10000) == 0, "托盘退出码 0");
    Check(i.Log().Contains("recv {\"t\":\"shutdown\""), "服务收到了 shutdown");
    Check(!i.Log().Contains("gen=1 exit"), "服务没有自己退（是被结束的）");
    Check(i.TrayLog().Contains("强制结束"), "tray.log 记了强制结束：" + i.TrayLog());
  }

  // 10 分钟内第 4 次崩溃：停下
  static void ScenarioCrashLoop(string name) {
    Install i = New(name, "hello; exit 70");
    Launch(i, "--autostart");
    WaitFor(delegate { return i.Log().Contains("gen=4 exit 70"); }, 90000, "第 4 次崩溃");
    Thread.Sleep(5000);
    Check(i.Gen() == 4, "第 4 次以后不再起：代数 " + i.Gen());
    Check(!i.Tray.HasExited, "托盘还在");
    Check(i.TrayLog().Contains("不再重启"), "tray.log：" + i.TrayLog());
    Screenshot(i, "crashloop-dialog");
    CheckFocus(i, "focus-crashloop", "OpenDots", "重新启动");
    Check(Quit(i, 30, 60000) == 0, "--quit");
    Check(WaitTrayExit(i, 10000) == 0, "托盘退出码 0");
  }

  // 服务回的 hello 版本是 2：托盘关掉 stdin，服务读到 EOF 退出，不重启，弹"版本不一致"
  static void ScenarioMismatch(string name) {
    Install i = New(name, "hello 2; serve");
    Launch(i, "--autostart");
    WaitFor(delegate { return i.Log().Contains("gen=1 eof"); }, 60000, "服务读到 EOF");
    WaitFor(delegate { return i.Log().Contains("gen=1 exit 0"); }, 20000, "服务退出");
    Thread.Sleep(4000);
    Check(i.Gen() == 1, "不重启");
    Check(i.TrayLog().Contains("版本不一致"), "tray.log：" + i.TrayLog());
    Screenshot(i, "mismatch-dialog");
    CheckFocus(i, "focus-mismatch", "OpenDots", "重试");
    Check(Quit(i, 30, 60000) == 0, "--quit");
    Check(WaitTrayExit(i, 10000) == 0, "托盘退出码 0");
  }

  // 服务自己以 0 退出（你在网页上选了退出）：托盘跟着退
  static void ScenarioServiceExit(string name) {
    Install i = New(name, "hello; state open; sleep 1500; bye exit; exit 0");
    Launch(i, "--autostart");
    int code = WaitTrayExit(i, 60000);
    Check(code == 0, "托盘退出码 0：" + code);
    Check(i.Gen() == 1, "没有重启");
  }

  // 超长行、不是 JSON 的行、不认识的类型都跳过；带 BOM 的 state 照收（照样自动打开）
  static void ScenarioBadLines(string name) {
    Install i = New(name, "hello; bigline; garbage; unknown; flood 300; bomstate open; serve");
    Launch(i);
    WaitFor(delegate { return i.Count("recv {\"t\":\"open\"}") >= 1; }, 60000, "自动打开");
    Check(Quit(i, 30, 60000) == 0, "--quit");
    Check(WaitTrayExit(i, 10000) == 0, "托盘退出码 0");
  }

  // 核对式配对：弹核对窗口（截图看），pair.cancel expired 只关窗口，退出时窗口跟着关
  // 假服务只在 serve 里才读 stdin、记 recv，所以按 "gen=1 start" 起算：r1 在 8 秒内截，r2 在作废 r1 以后截
  static void ScenarioPair(string name) {
    Install i = New(name, "hello; state open; pairconfirm r1 482913; sleep 8000; paircancel r1 expired; pairconfirm r2 135790; serve");
    Launch(i, "--autostart");
    WaitFor(delegate { return i.Log().Contains("gen=1 start"); }, 60000, "服务起来");
    long started = Stamp(i.Log(), "gen=1 start");
    Thread.Sleep(4000);
    Screenshot(i, "pair-r1");
    WaitFor(delegate { return i.Log().Contains("recv {\"t\":\"hello\""); }, 30000, "进入 serve（r1 已作废、r2 已发）");
    Say("  r1 截图在服务起来后 4 秒；serve 在 " + (Stamp(i.Log(), "recv {\"t\":\"hello\"") - started) + " 毫秒");
    // 没有窗口管理器时 winex11 关一个窗口要等 2 秒（等 WM_STATE），r1 关掉以后 r2 才出来，所以多等一会儿
    Thread.Sleep(5000);
    Screenshot(i, "pair-r2");
    CheckFocus(i, "focus-pair-r2", "OpenDots：核对配对", "不是");
    Check(Quit(i, 30, 60000) == 0, "--quit");
    Check(WaitTrayExit(i, 10000) == 0, "托盘退出码 0");
    Check(!i.TrayLog().Contains("482913") && !i.TrayLog().Contains("135790"), "核对的数字不进 tray.log");
    Check(!i.Log().Contains("pair.answer"), "没点就没回答");
  }

  // 注销：wineboot --end-session 给所有顶层窗口发 WM_QUERYENDSESSION、WM_ENDSESSION
  static void ScenarioSessionEnd(string name) {
    Install i = New(name, "hello; state open agents=2; serve");
    Launch(i, "--autostart");
    WaitFor(delegate { return i.Log().Contains("recv {\"t\":\"hello\""); }, 60000, "hello");
    Thread.Sleep(1500);
    int code = RunWine(new string[] { "wineboot", "--end-session" }, 60000);
    Say("  wineboot --end-session 退出码 " + code);
    WaitFor(delegate { return i.Tray.HasExited; }, 20000, "托盘退出");
    string log = i.Log();
    Check(log.Contains("recv {\"t\":\"shutdown\",\"reason\":\"session_end\"}"), "发了 shutdown session_end（有 Agent 也不问）");
    Say("  托盘退出码 " + i.Tray.ExitCode);
  }

  // 注销被取消（审查 tray-endsession-cancel）：SessionPoke 先发 WM_QUERYENDSESSION，再发 wParam 为 FALSE 的 WM_ENDSESSION。
  // 托盘不退、服务没收到 shutdown、还是第 1 代；过了 4 秒也一样；之后照常转"打开"、--quit 照常退
  static void ScenarioSessionCancel(string name) {
    if (pokeExe == null) throw new Exception("没给 --poke（tests/SessionPoke.cs）");
    Install i = New(name, "hello; state open agents=2; serve");
    Launch(i, "--autostart");
    WaitFor(delegate { return i.Log().Contains("recv {\"t\":\"hello\""); }, 60000, "hello");
    Thread.Sleep(1500);
    string outFile = Path.Combine(i.Root, "poke.txt");
    int code = RunWine(new string[] { pokeExe, "Z:" + outFile }, 60000);
    string text = File.Exists(outFile) ? File.ReadAllText(outFile, Utf8).Trim() : "";
    Say("  SessionPoke 退出码 " + code + "：" + text);
    Check(code == 0 && text == "query=1 end=ok", "QUERY 答了 1，取消发到了：" + text);
    Thread.Sleep(6000);   // 比 4 秒长
    Check(!i.Tray.HasExited, "取消以后托盘还在");
    Check(!i.Log().Contains("\"t\":\"shutdown\""), "服务没收到 shutdown");
    Check(i.Gen() == 1 && !i.Log().Contains("gen=1 exit"), "服务还是第 1 代、没退");
    string tl = i.TrayLog();
    Check(tl.Contains("WM_QUERYENDSESSION）：答应，先不停服务") && tl.Contains("注销、关机被取消") && tl.Contains("照常运行"), "tray.log 记了 QUERY 和取消：" + tl);
    Check(!tl.Contains("开始退出"), "没开始退出");
    // 还在照常干活：第二个实例转来的"打开"照收（--autostart 起的，之前一次 open 都没有）
    Check(RunWine(new string[] { i.Exe }, 60000) == 0, "第二个实例退出码 0");
    WaitFor(delegate { return i.Count("recv {\"t\":\"open\"}") >= 1; }, 20000, "取消以后第二个实例让它打开");
    Check(Quit(i, 30, 60000) == 0, "--quit");
    Check(WaitTrayExit(i, 10000) == 0, "托盘退出码 0");
    Check(i.Log().Contains("recv {\"t\":\"shutdown\",\"reason\":\"upgrade\"}"), "最后是 --quit 的 shutdown upgrade");
  }

  // 环境块里有只差大小写的两项（审查 tray-env-duplicate-keys）：EnvDupLaunch 在原来的环境后面加上 Path（和 PATH 只差大小写）、
  // OPENDOTS_DUP=大写、opendots_dup=小写。服务照常起，拿到的是托盘自己读到的那一份（原来的 PATH、"大写"），tray.log 记了留哪个
  static void ScenarioEnvDuplicates(string name) {
    if (envDupExe == null) throw new Exception("没给 --envdup（tests/EnvDupLaunch.cs）");
    Install i = New(name, "hello; env PATH; env OPENDOTS_DUP; state open; serve");
    i.Tray = StartWine(new string[] { envDupExe, i.Exe, "--autostart" });
    WaitFor(delegate { return i.Log().Contains("recv {\"t\":\"hello\""); }, 60000, "服务起来了（进入 serve）");
    string log = i.Log();
    string p = EnvLine(log, 1);
    Say("  服务的 PATH：" + p);
    Check(p.IndexOf("opendots-dup-path", StringComparison.OrdinalIgnoreCase) < 0, "PATH 是托盘读到的那一项，不是后加的 Path");
    Check(log.Contains("gen=1 env OPENDOTS_DUP=大写"), "OPENDOTS_DUP 是托盘读到的那个值：" + log);
    string tl = i.TrayLog();
    Check(!tl.Contains("起不来服务"), "没有起不来：" + tl);
    Check(tl.Contains("OPENDOTS_DUP、opendots_dup 留 OPENDOTS_DUP"), "tray.log 记了留哪个：" + tl);
    Say("  .NET 建环境时" + (tl.Contains("建服务的环境时报错") ? "抛了 ArgumentException（照 .NET Framework 的路子接住了）" : "没抛（wine-mono 的实现不一样）"));
    Check(Quit(i, 30, 60000) == 0, "--quit");
    Check(WaitTrayExit(i, 10000) == 0, "托盘退出码 0（EnvDupLaunch 照传）");
  }

  // ---------- D2：注册表、first-run.json、气泡 ----------

  const string RunKey = @"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
  const string ApprovedKey = @"HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
  const string SentinelKey = @"HKCU\Software\OpenDotsSmoke";

  static int Reg(params string[] args) {
    string[] a = new string[args.Length + 1];
    a[0] = "reg";
    Array.Copy(args, 0, a, 1, args.Length);
    string unused;
    return RunWineOut(a, 60000, out unused);
  }

  static bool RegKeyExists(string key) {
    string o;
    return RunWineOut(new string[] { "reg", "query", key }, 60000, out o) == 0;
  }

  /// <summary>reg query 出来的一个值："REG_SZ 内容"；没有这个值（或键不在）为 null。只拿来看类型和 ASCII 的部分（reg 的输出里中文可能被换掉）。</summary>
  static string RegValue(string key, string name) {
    string o;
    if (RunWineOut(new string[] { "reg", "query", key, "/v", name }, 60000, out o) != 0) return null;
    foreach (string line in o.Split('\n')) {
      System.Text.RegularExpressions.Match m = System.Text.RegularExpressions.Regex.Match(line.TrimEnd('\r'), @"^\s+(\S+)\s+(REG_\w+)\s*(.*)$");
      if (m.Success && m.Groups[1].Value == name) return m.Groups[2].Value + " " + m.Groups[3].Value;
    }
    throw new Exception("看不懂 reg query 的输出：" + o);
  }

  /// <summary>假服务记下的、托盘回的 autostart.facts、autostart.done（按 id 找）。</summary>
  static Dictionary<string, object> Reply(Install i, string id) {
    foreach (string line in i.Log().Split('\n')) {
      int at = line.IndexOf(" recv {", StringComparison.Ordinal);
      if (at < 0) continue;
      Dictionary<string, object> o = Json.Parse(line.Substring(at + 6)) as Dictionary<string, object>;
      object v;
      if (o != null && o.TryGetValue("id", out v) && (v as string) == id) return o;
    }
    throw new Exception("托盘没回 " + id + "：" + i.Log());
  }

  static string Q(string id) { return "say {\"t\":\"autostart.query\",\"id\":\"" + id + "\"}"; }
  static string A(string id, string action) { return "say {\"t\":\"autostart.apply\",\"id\":\"" + id + "\",\"action\":\"" + action + "\"}"; }

  // 真的注册表（scratch 的 WINEPREFIX）：两轮，每轮托盘回完 7 条（facts、done）假服务就以 0 退出、托盘跟着退，再用 reg query 对一遍
  static void ScenarioRegistry(string name) {
    // 起始：Run 里没有 OpenDots，StartupApproved\Run 键不在（这个前缀本来就没有；上一次没收拾干净的话用固定路径删）
    Reg("delete", RunKey, "/v", "OpenDots", "/f");
    if (RegKeyExists(ApprovedKey)) { Say("  上一次留下了 StartupApproved\\Run，删掉"); Reg("delete", ApprovedKey, "/f"); }
    Check(RegValue(RunKey, "OpenDots") == null && !RegKeyExists(ApprovedKey), "起始状态");
    // 哨兵：同一个键里别的值、别的键里同名的值，都不该被碰
    Check(Reg("add", RunKey, "/v", "OpenDotsSentinel", "/t", "REG_SZ", "/d", @"C:\sentinel.exe --keep", "/f") == 0, "加哨兵 1");
    Check(Reg("add", SentinelKey, "/v", "OpenDots", "/t", "REG_SZ", "/d", "keep", "/f") == 0, "加哨兵 2");
    try {
      // 第一轮：StartupApproved\Run 键不在。enable、disable、reenable（键不在：报错、不建键）、repoint
      Install i = New(name, "hello; " + Q("q1") + "; " + A("a1", "enable") + "; " + Q("q2") + "; " + A("a2", "disable") + "; "
        + A("a3", "reenable") + "; " + A("a4", "repoint") + "; " + Q("q3") + "; recv 8; exit 0");
      Launch(i, "--autostart");
      Check(WaitTrayExit(i, 90000) == 0, "第一轮：托盘退出码 0");
      Dictionary<string, object> q1 = Reply(i, "q1"), q2 = Reply(i, "q2"), q3 = Reply(i, "q3");
      string self1 = (string)q1["selfCommand"];
      Say("  selfCommand：" + self1 + "（" + self1.Length + " 个字符）");
      Check(self1.StartsWith("\"Z:\\") && self1.EndsWith("安装 目录\\OpenDots.exe\" --autostart"), "selfCommand 是加了引号的本 exe 路径：" + self1);
      Check(q1["runValue"] == null && q1["approved"] == null && !(bool)q1["targetExists"], "q1：都没有");
      Check((bool)Reply(i, "a1")["ok"], "enable 成了");
      Check((string)q2["runValue"] == self1 && q2["approved"] == null && (bool)q2["targetExists"], "q2：Run 是自己、exe 在");
      Check((bool)Reply(i, "a2")["ok"], "disable 成了");
      Dictionary<string, object> a3 = Reply(i, "a3");
      Check(!(bool)a3["ok"] && ((string)a3["error"]).Contains("不存在"), "reenable 键不在：报错：" + a3["error"]);
      Check((bool)Reply(i, "a4")["ok"], "repoint 成了");
      Check((string)q3["runValue"] == self1 && q3["approved"] == null, "q3：repoint 写回了自己");
      string run = RegValue(RunKey, "OpenDots");
      Say("  reg query Run\\OpenDots：" + run);
      Check(run != null && run.StartsWith("REG_SZ \"Z:\\") && run.EndsWith("OpenDots.exe\" --autostart"), "Run 里是 REG_SZ 的命令：" + run);
      Check(!RegKeyExists(ApprovedKey), "reenable 没建 StartupApproved\\Run 键");
      string tl = i.TrayLog();
      Check(tl.Contains("自启：enable：写了 Run") && tl.Contains("自启：reenable 没做成") && tl.Contains("自启：repoint：Run 改成了这一份"), "tray.log 记了动作：" + tl);

      // 第二轮：另一份 OpenDots（另一个安装目录），StartupApproved 里有个被任务管理器关掉的值。reenable、enable、disable
      Check(Reg("add", ApprovedKey, "/v", "OpenDots", "/t", "REG_BINARY", "/d", "030000000a0b0c0d0e0f1011", "/f") == 0, "造一个关掉的值");
      Check(Reg("add", ApprovedKey, "/v", "OpenDotsSentinel", "/t", "REG_BINARY", "/d", "0300000000000000000000ff", "/f") == 0, "加哨兵 3");
      Install j = New(name + "/第二份", "hello; " + Q("p1") + "; " + A("r1", "reenable") + "; " + Q("p2") + "; " + A("e1", "enable") + "; "
        + Q("p3") + "; " + A("d1", "disable") + "; " + Q("p4") + "; recv 8; exit 0");
      Launch(j, "--autostart");
      Check(WaitTrayExit(j, 90000) == 0, "第二轮：托盘退出码 0");
      Dictionary<string, object> p1 = Reply(j, "p1"), p2 = Reply(j, "p2"), p3 = Reply(j, "p3"), p4 = Reply(j, "p4");
      string self2 = (string)p1["selfCommand"];
      Check(self2 != self1, "第二份的 selfCommand 不一样");
      Check((string)p1["runValue"] == self1 && (bool)p1["targetExists"] && (string)p1["approved"] == "030000000a0b0c0d0e0f1011",
            "p1：Run 指向第一份（还在）、StartupApproved 是关掉的（小写十六进制）：" + p1["approved"]);
      Check((bool)Reply(j, "r1")["ok"], "reenable 成了");
      Check((string)p2["approved"] == "020000000000000000000000" && (string)p2["runValue"] == self1, "p2：写回了 02 加 11 个 0，Run 没动");
      Check((bool)Reply(j, "e1")["ok"], "enable 成了");
      Check((string)p3["runValue"] == self2 && p3["approved"] == null, "p3：Run 是第二份，StartupApproved 的值删了");
      Check((bool)Reply(j, "d1")["ok"], "disable 成了");
      Check(p4["runValue"] == null && p4["approved"] == null && !(bool)p4["targetExists"], "p4：都没有了");
      Check(RegValue(RunKey, "OpenDots") == null, "Run 里的 OpenDots 删了");
      Check(RegKeyExists(ApprovedKey) && RegValue(ApprovedKey, "OpenDots") == null, "StartupApproved 的键还在、值删了");
      // 哨兵都没动
      string s1 = RegValue(RunKey, "OpenDotsSentinel"), s2 = RegValue(SentinelKey, "OpenDots"), s3 = RegValue(ApprovedKey, "OpenDotsSentinel");
      Say("  哨兵：" + s1 + " / " + s2 + " / " + s3);
      Check(s1 == @"REG_SZ C:\sentinel.exe --keep", "Run 里别的值没动：" + s1);
      Check(s2 == "REG_SZ keep", "别的键里同名的值没动：" + s2);
      Check(s3 != null && s3.ToLowerInvariant() == "reg_binary 0300000000000000000000ff", "StartupApproved 里别的值没动：" + s3);

      // 第三轮（审查 R1）：Run 指向本地盘上不在的 exe，经真的 DriveInfo、File.Exists 报 false（这是唯一报 false 的情形）
      Check(Reg("add", RunKey, "/v", "OpenDots", "/t", "REG_SZ", "/d", @"C:\missing-opendots\OpenDots.exe --autostart", "/f") == 0, "造一个指向本地不在的 Run");
      Install k = New(name + "/第三份", "hello; " + Q("m1") + "; recv 2; exit 0");
      Launch(k, "--autostart");
      Check(WaitTrayExit(k, 60000) == 0, "第三轮：托盘退出码 0");
      Dictionary<string, object> m1 = Reply(k, "m1");
      Check((string)m1["runValue"] == @"C:\missing-opendots\OpenDots.exe --autostart" && !(bool)m1["targetExists"], "本地盘上不在：targetExists false：" + m1["targetExists"]);
    } finally {
      // 收拾：都是固定的路径。StartupApproved\Run 键是这个场景建的（前缀里本来没有），整个删掉
      Reg("delete", RunKey, "/v", "OpenDots", "/f");
      Reg("delete", RunKey, "/v", "OpenDotsSentinel", "/f");
      Reg("delete", SentinelKey, "/f");
      Reg("delete", ApprovedKey, "/f");
      Say("  收拾以后：Run\\OpenDots " + (RegValue(RunKey, "OpenDots") ?? "没有") + "，StartupApproved\\Run " + (RegKeyExists(ApprovedKey) ? "还在" : "没有")
        + "，OpenDotsSmoke " + (RegKeyExists(SentinelKey) ? "还在" : "没有"));
    }
  }

  static string HelloOf(string log, int gen) {
    string needle = "gen=" + gen + " recv {\"t\":\"hello\"";
    int at = log.IndexOf(needle, StringComparison.Ordinal);
    if (at < 0) throw new Exception("第 " + gen + " 代没收到 hello：" + log);
    int end = log.IndexOf('\n', at);
    return log.Substring(at, (end < 0 ? log.Length : end) - at);
  }

  // first-run.json：--autostart 启动不读不删；--after-install 读完就删，hello 一代一代带着 firstRun，直到这一代报了 autostart.status。
  // 顺带看 tray-hint-shown：删掉以后第一次启动会记下
  static void ScenarioFirstRun(string name) {
    string marker = Path.Combine(prefix, "drive_c/users/" + Environment.UserName + "/AppData/Local/OpenDots/tray-hint-shown");
    if (File.Exists(marker)) File.Delete(marker);
    Install i = New(name, "recv 1; exit 0", "recv 1; hello; exit 70",
      "recv 1; hello; say {\"t\":\"autostart.status\",\"status\":\"on\"}; exit 70", "recv 1; exit 0");
    string fr = Path.Combine(i.Dir, "first-run.json");
    File.WriteAllText(fr, "{\"autostart\": true}\r\n", new UTF8Encoding(true));   // Inno 的 SaveStringsToUTF8File 带 BOM
    Launch(i, "--autostart");
    Check(WaitTrayExit(i, 60000) == 0, "--autostart：托盘退出码 0");
    Check(File.Exists(fr), "--autostart 不读不删 first-run.json");
    string h1 = HelloOf(i.Log(), 1);
    Check(!h1.Contains("firstRun") && h1.Contains("\"launchedBy\":\"autostart\""), "--autostart 的 hello 不带 firstRun：" + h1);
    Check(File.Exists(marker), "第一次启动记下了 tray-hint-shown");
    Launch(i, "--after-install");
    Check(WaitTrayExit(i, 90000) == 0, "--after-install：托盘退出码 0");
    Check(!File.Exists(fr), "读完删掉了 first-run.json");
    string log = i.Log();
    string h2 = HelloOf(log, 2), h3 = HelloOf(log, 3), h4 = HelloOf(log, 4);
    Say("  第 2、3、4 代的 hello：" + (h2.Contains("firstRun") ? "带" : "不带") + "、" + (h3.Contains("firstRun") ? "带" : "不带") + "、" + (h4.Contains("firstRun") ? "带" : "不带"));
    Check(h2.Contains("\"launchedBy\":\"install\",\"firstRun\":{\"autostart\":true}}"), "第 2 代带 firstRun：" + h2);
    Check(h3.Contains("\"firstRun\":{\"autostart\":true}"), "第 2 代没报状态就崩了：第 3 代照样带：" + h3);
    Check(!h4.Contains("firstRun"), "第 3 代报了状态：第 4 代不带：" + h4);
    string tl = i.TrayLog();
    Check(tl.Contains("first-run.json：autostart true，已删掉") && tl.Contains("以后的 hello 不再带 firstRun"), "tray.log：" + tl);
  }

  // 气泡：--after-upgrade 弹"已升级到 <版本>"，过一会儿服务发一条长标题、长正文的 notify（看截断）。没有中文字体，中文是方块
  static void ScenarioBalloon(string name) {
    string title = "Question - Helper " + new string('T', 60);   // 78 个字符：截成 62 个加…
    string body = "Body " + new string('b', 300);
    Install i = New(name, "hello; state open; sleep 6000; say {\"t\":\"notify\",\"id\":\"n1\",\"title\":\"" + title + "\",\"body\":\"" + body + "\"}; serve");
    Launch(i, "--after-upgrade");
    WaitFor(delegate { return i.Log().Contains("gen=1 start"); }, 60000, "服务起来");
    Thread.Sleep(3000);
    Screenshot(i, "balloon-upgrade");
    WaitFor(delegate { return i.Log().Contains("recv {\"t\":\"hello\""); }, 30000, "notify 发了（进入 serve）");
    Thread.Sleep(2500);
    Screenshot(i, "balloon-notify");
    Check(i.Count("recv {\"t\":\"open\"") == 0, "--after-upgrade 不开浏览器");
    Check(Quit(i, 30, 60000) == 0, "--quit");
    Check(WaitTrayExit(i, 10000) == 0, "托盘退出码 0");
    Check(!i.TrayLog().Contains("TTTTTTTT") && !i.TrayLog().Contains("bbbbbbbb"), "notify 的内容不进 tray.log");
    Check(!i.TrayLog().Contains("处理 ShowBalloon 出错"), "弹气泡没出错：" + i.TrayLog());
  }

  // 审查（5.7、7.3 第 4 步）：托盘跑着的时候往你的 HKCU\Environment 加一项 Path（像装了 Git），服务崩溃重启后的那一代拿得到；
  // 前一代没有，当前 PATH 的项和顺序不动。HKCU\Environment 的 Path 本来就有的话不碰它，这一场算失败
  const string UserEnvKey = @"HKCU\Environment";
  static void ScenarioPathRefresh(string name) {
    Check(RegValue(UserEnvKey, "Path") == null, "这个前缀的 HKCU\\Environment 本来就有 Path，不碰它");
    Install i = New(name, "hello; env PATH; sleep 8000; exit 70", "hello; env PATH; exit 0");
    bool added = false;
    try {
      Launch(i, "--autostart");
      WaitFor(delegate { return i.Log().Contains("gen=1 env PATH="); }, 60000, "第 1 代记下 PATH");
      Check(Reg("add", UserEnvKey, "/v", "Path", "/t", "REG_EXPAND_SZ", "/d", @"%SystemDrive%\opendots-smoke-git\cmd", "/f") == 0, "往 HKCU\\Environment 加 Path");
      added = true;
      Check(WaitTrayExit(i, 90000) == 0, "托盘退出码 0");
      string log = i.Log();
      string p1 = EnvLine(log, 1), p2 = EnvLine(log, 2);
      Say("  第 1 代的 PATH：" + p1);
      Say("  第 2 代的 PATH：" + p2);
      Check(p1.IndexOf("opendots-smoke-git", StringComparison.OrdinalIgnoreCase) < 0, "第 1 代还没有");
      Check(p2 == p1 + (p1.EndsWith(";") ? "" : ";") + @"C:\opendots-smoke-git\cmd", "第 2 代在原来的后面补上了展开的那一项");
      string tl = i.TrayLog();
      Check(tl.Contains(@"补上注册表里新加的 1 项：C:\opendots-smoke-git\cmd"), "tray.log 记了补上的：" + tl);
      Check(!tl.Contains("读注册表里的 Path 出错") && !tl.Contains("不是字符串"), "读注册表没出错");
    } finally {
      if (added) Reg("delete", UserEnvKey, "/v", "Path", "/f");   // 固定路径
      Say("  收拾以后：HKCU\\Environment 的 Path " + (RegValue(UserEnvKey, "Path") ?? "没有"));
    }
  }

  static string EnvLine(string log, int gen) {
    string needle = "gen=" + gen + " env PATH=";
    int at = log.IndexOf(needle, StringComparison.Ordinal);
    if (at < 0) throw new Exception("第 " + gen + " 代没记 PATH：" + log);
    int end = log.IndexOf('\n', at);
    return log.Substring(at + needle.Length, (end < 0 ? log.Length : end) - at - needle.Length).TrimEnd('\r');
  }

  // 没有托盘在跑时 --quit：马上以 0 退出
  static void ScenarioQuitNone(string name) {
    Install i = New(name, "hello; serve");
    Stopwatch sw = Stopwatch.StartNew();
    int q = Quit(i, 5, 60000);
    Say("  --quit 退出码 " + q + "，" + sw.ElapsedMilliseconds + " 毫秒");
    Check(q == 0, "--quit 退出码 0");
    Check(i.Gen() == 0, "没起服务");
  }

  // 审查 F-UNINST-3：--quit --only-self 只让这一份 exe 起的托盘退出。另一份是同一个 OpenDots.exe 拷到另一个目录（只跑 --quit，用不着 node、app）
  static void ScenarioOnlySelf(string name) {
    Install i = New(name, "hello; state open; serve");
    string otherDir = Path.Combine(i.Root, "另一份 目录");
    Directory.CreateDirectory(otherDir);
    string other = Path.Combine(otherDir, "OpenDots.exe");
    File.Copy(trayExe, other, true);
    Stopwatch sw = Stopwatch.StartNew();
    int q = QuitOnlySelf(other, 5, 60000);
    Say("  没有托盘时 --quit --only-self 退出码 " + q + "，" + sw.ElapsedMilliseconds + " 毫秒");
    Check(q == 0, "没有托盘时 --quit --only-self 是 0");
    q = RunWine(new string[] { other, "--only-self" }, 60000);
    Say("  单给 --only-self 退出码 " + q);
    Check(q == 2, "单给 --only-self 是参数错，退出码 2");
    Check(i.TrayLog().Contains("--quit 的参数不对：--only-self 只能和 --quit 一起用"), "tray.log 记了参数错");

    Launch(i, "--autostart");
    WaitFor(delegate { return i.Log().Contains("recv {\"t\":\"hello\""); }, 60000, "服务进入 serve");
    // 另一份跑 --quit --only-self：不发 Quit，3，托盘照常跑
    sw = Stopwatch.StartNew();
    q = QuitOnlySelf(other, 10, 60000);
    Say("  另一份跑 --quit --only-self 退出码 " + q + "，" + sw.ElapsedMilliseconds + " 毫秒");
    string tl = i.TrayLog();
    Say("  tray.log：" + LineWith(tl, "--quit："));
    Check(q == 3, "另一份：退出码 3");
    Check(tl.Contains("--quit：正在跑的是另一份 OpenDots（") && tl.Contains("安装 目录\\OpenDots.exe），不让它退出"), "tray.log 记了是另一份、带着它的路径");
    Check(!i.Tray.HasExited, "托盘还在");
    // 托盘还在听：第二个实例（手动启动）让它打开一次；服务没收到 shutdown
    Check(RunWine(new string[] { i.Exe }, 60000) == 0, "第二个实例退出码 0");
    WaitFor(delegate { return i.Count("recv {\"t\":\"open\"}") >= 1; }, 20000, "托盘还在听（第二个实例让它打开）");
    Check(!i.Log().Contains("\"t\":\"shutdown\""), "服务没收到 shutdown");
    Check(!i.Tray.HasExited, "托盘还在（第二次看）");
    // 同一个 exe 跑 --quit --only-self：照常退，0
    sw = Stopwatch.StartNew();
    q = QuitOnlySelf(i.Exe, 30, 60000);
    Say("  同一个 exe 跑 --quit --only-self 退出码 " + q + "，" + sw.ElapsedMilliseconds + " 毫秒");
    Check(q == 0, "同一个 exe：退出码 0");
    Check(WaitTrayExit(i, 10000) == 0, "托盘退出码 0");
    Check(i.Log().Contains("recv {\"t\":\"shutdown\",\"reason\":\"upgrade\"}"), "发的是 shutdown upgrade");
    tl = i.TrayLog();
    Check(tl.Contains("--quit：正在跑的托盘是这一份（") && tl.Contains("--quit：托盘已退出"), "tray.log 记了是这一份、已退出");
  }

  static string LineWith(string text, string needle) {
    List<string> r = new List<string>();
    foreach (string line in text.Split('\n')) if (line.Contains(needle)) r.Add(line.Trim());
    return string.Join(" | ", r.ToArray());
  }

  // --after-cancel（安装取消了，把旧版重新拉起来）：launchedBy install，不开浏览器，不弹本地气泡（截一张看），不记 tray-hint-shown
  static void ScenarioAfterCancel(string name) {
    string marker = Path.Combine(prefix, "drive_c/users/" + Environment.UserName + "/AppData/Local/OpenDots/tray-hint-shown");
    if (File.Exists(marker)) File.Delete(marker);
    Install i = New(name, "hello; state open; serve");
    Launch(i, "--after-cancel");
    WaitFor(delegate { return i.Log().Contains("recv {\"t\":\"hello\""); }, 60000, "服务进入 serve");
    Thread.Sleep(3000);
    Screenshot(i, "after-cancel");
    string h = HelloOf(i.Log(), 1);
    Check(h.Contains("\"launchedBy\":\"install\""), "hello 的 launchedBy 是 install：" + h);
    Check(i.Count("recv {\"t\":\"open\"") == 0, "不开浏览器");
    Check(!File.Exists(marker), "不记 tray-hint-shown（没弹过\"在 ^ 里\"）");
    Check(i.TrayLog().Contains("launchedBy install（--after-cancel：安装取消了，重新拉起）"), "tray.log 记了是 --after-cancel");
    Check(Quit(i, 30, 60000) == 0, "--quit");
    Check(WaitTrayExit(i, 10000) == 0, "托盘退出码 0");
  }

  // 审查 proc-windows-2：托盘以管理员身份跑时，普通权限的 --quit 打不开它的 Quit 事件。EventSquat 建一个拒绝所有人的同名事件冒充它（没有真的托盘）。
  // 带 --only-self 认不出是哪一份：4，不发；不带照旧：1
  static void ScenarioElevatedQuit(string name) {
    if (squatExe == null) throw new Exception("没给 --squat");
    Install i = New(name, "hello; serve");
    string ready = Path.Combine(i.Root, "squat-ready.txt"), stop = Path.Combine(i.Root, "squat-stop.txt");
    // 用正斜杠：mono 在 Linux 上拆命令行时会吃掉没加引号的反斜杠
    Process squat = StartWine(new string[] { squatExe, "Z:" + ready, "Z:" + stop });
    try {
      WaitFor(delegate { return File.Exists(ready) || squat.HasExited; }, 60000, "EventSquat 建好事件");
      WaitFor(delegate { return File.Exists(ready) && new FileInfo(ready).Length > 0; }, 5000, "就绪文件写完");
      string r = File.ReadAllText(ready, Utf8).Trim();
      Say("  EventSquat：" + r);
      Check(r == "ok", "EventSquat 没建好：" + r);
      // 只等进程退出，不等它的 stdout、stderr 读到结束：EventSquat 活着时，这两个管道要等它退出才读得到结束
      // （wine 下的现象，从 bash 直接跑 --quit 是马上退的），用 RunWine 会白等到 EventSquat 自己退出
      Stopwatch sw = Stopwatch.StartNew();
      int q = RunWineExitOnly(new string[] { i.Exe, "--quit", "--only-self", "--wait", "5" }, 60000);
      Say("  --quit --only-self 退出码 " + q + "，" + sw.ElapsedMilliseconds + " 毫秒");
      sw = Stopwatch.StartNew();
      int q1 = RunWineExitOnly(new string[] { i.Exe, "--quit", "--wait", "5" }, 60000);
      Say("  --quit 退出码 " + q1 + "，" + sw.ElapsedMilliseconds + " 毫秒");
      string tl = i.TrayLog();
      Say("  tray.log：" + LineWith(tl, "--quit："));
      Check(q == 4, "带 --only-self：退出码 4");
      Check(tl.Contains("--quit：单实例的 Quit 事件打不开（没有权限，可能是提权运行的托盘），确定不了是不是这一份，不让它退出"), "带 --only-self：tray.log 记了认不出");
      Check(q1 == 1, "不带 --only-self：照旧退出码 1");
      Check(tl.Contains("--quit：单实例的事件、互斥量打不开（没有权限，可能是提权运行的托盘）"), "不带 --only-self：tray.log 照旧");
      Check(i.Gen() == 0, "没起服务");
    } finally {
      File.WriteAllText(stop, "stop");
      if (!squat.WaitForExit(30000)) { try { squat.Kill(); } catch (Exception) { } }
    }
    Check(squat.ExitCode == 0, "EventSquat 退出码 " + squat.ExitCode);
  }
}
