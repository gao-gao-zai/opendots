// SPDX-License-Identifier: GPL-3.0-or-later
// wine 实跑托盘（m6-spec 11.3 的"wine 下的冒烟"）：在 Linux 的 mono 上跑这个驱动，它起自己的 Xvfb，用 wine 起 OpenDots.exe，
// 假服务（tests/FakeService.cs）冒充 node\node.exe。每个场景一个安装目录（路径带中文和空格），看假服务记下的 fake-log.txt、
// 托盘的退出码和 tray.log 判断对不对。
// 用法（tests/smoke-wine.sh 会这样调）：
//   mono SmokeWine.exe --tray <OpenDots.exe> --fake <FakeService.exe> --run <输出目录> --display <N> [--only 场景,场景] [--probe <FocusProbe.exe>]
// 给了 --probe 时，C、E、F、I 场景在弹窗出来以后用 FocusProbe（tests/FocusProbe.cs）在 wine 里读初始焦点在哪个按钮上（审查 S2）。
// 环境：WINEPREFIX、WINEARCH 由调用的人设好；DISPLAY 由这里按 --display 设。只结束自己起的进程（Xvfb、wine），最后 wineserver -k。
// 只用 C# 5 语法。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;

static class SmokeWine {
  static string trayExe, fakeExe, probeExe, runDir, display, prefix, trayLogPath;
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

  // 没有托盘在跑时 --quit：马上以 0 退出
  static void ScenarioQuitNone(string name) {
    Install i = New(name, "hello; serve");
    Stopwatch sw = Stopwatch.StartNew();
    int q = Quit(i, 5, 60000);
    Say("  --quit 退出码 " + q + "，" + sw.ElapsedMilliseconds + " 毫秒");
    Check(q == 0, "--quit 退出码 0");
    Check(i.Gen() == 0, "没起服务");
  }
}
