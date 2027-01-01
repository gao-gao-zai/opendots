// SPDX-License-Identifier: GPL-3.0-or-later
// 托盘不依赖 WinForms 的那部分的单测（m6-spec 11.1、11.3）：mono 上跑，mono TrayTests.exe <FakeService.exe> <packages/contracts/src/control.ts>。
// 覆盖：第 5.2 节的表（退出码、10 分钟 4 次、2 秒、30 秒、注销 4 秒）、5.7 的退出提醒、协议的编解码（中文、转义、BOM、超长行、
// 不认识的类型）、按行切、图标和提示文字、命令行、清 node\*.old-*、托盘日志的滚动；最后用假服务实测管道（中文往返、stderr 环形缓冲、
// EOF、强制结束）。没有测试框架：每个用例是一个方法，失败抛异常。
// 只用 C# 5 语法。
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

static class TrayTests {
  static int passed, failed;
  static string fakeExe;
  static readonly List<string> failures = new List<string>();

  static int Main(string[] argv) {
    fakeExe = argv.Length > 0 ? Path.GetFullPath(argv[0]) : null;
    contractTs = argv.Length > 1 ? Path.GetFullPath(argv[1]) : null;
    traySrc = argv.Length > 2 ? Path.GetFullPath(argv[2]) : null;
    Run("协议：和 packages/contracts/src/control.ts 对得上", ProtoMatchesContract);
    Run("JSON：基本值和中文", JsonBasics);
    Run("JSON：转义和 \\u、代理对、落单的代理项", JsonEscapes);
    Run("JSON：坏输入一律报错", JsonInvalid);
    Run("JSON：编码再解码原样回来", JsonRoundTrip);
    Run("协议：hello、state 解码", ProtoDecode);
    Run("协议：行首 BOM、行尾 \\r 容忍", ProtoBom);
    Run("协议：超长行（按 UTF-8 字节数）", ProtoTooLong);
    Run("协议：不是 JSON、没有 t、不认识的类型", ProtoInvalid);
    Run("协议：字段不对的是坏行", ProtoBadFields);
    Run("协议：托盘发的消息", ProtoEncode);
    Run("按行切：跨块、\\r\\n、空行、结尾半行", SplitBasics);
    Run("按行切：超长的整行丢掉、接着切下一行", SplitTooLong);
    Run("按行切：stderr 截断", SplitTruncate);
    RunCases("5.2 的表", SupervisionCases);
    Run("5.2：自检没过、和 git 有关时用 5.7 的文字", FatalGitText);
    Run("5.2：没有 fatal 的退出码 1 用 stderr 的最后几行", FatalStderrTail);
    Run("5.2：上一代迟到的消息、退出一律忽略", StaleGeneration);
    Run("5.7：退出前的提醒", QuitPrompt);
    Run("5.6：手动启动自动打开一次，--autostart 不打开", AutoOpen);
    Run("5.6：锁定时、等确认数据目录时也自动打开，只开一次", AutoOpenPhases);
    Run("5.6：HTTP 起来之前点打开，先记着", DeferredOpen);
    Run("5.6：只打开本机的 http 地址", LocalUrl);
    Run("5.6：配对、按住 Shift 复制地址", Pairing);
    Run("5.6：核对窗口、回答、作废", PairConfirm);
    Run("5.6：两个申请都作废的提示只弹一次", PairDuplicateNotice);
    Run("4.7：暂停和继续只在 open 时能点，ack 失败提示原因", PauseResume);
    Run("5.5：图标和提示文字", ViewTable);
    Run("5.5：提示文字不超过 63 个字符", ViewTooltipLimit);
    Run("命令行", Args);
    Run("安装目录：路径和引号", Layout);
    Run("7.2：清掉 node\\*.old-*", CleanOld);
    Run("托盘日志：1 MB 滚动一份、一行一条", LogRotate);
    Run("图标：每种都画得出来、每次一样", Icons);
    Run("图标：.ico 的格式", IcoFormat);
    Run("图标：exe 的 256 像素那张是 PNG，能解回原图", IcoPng);
    Run("审查 P1：U+2028、U+2029 写成 \\u，一行不会被 readline 切开", ReviewLineSeparators);
    Run("审查 P4/S1：只打开本机的 http 地址（userinfo、反斜杠、%40、假域名）", ReviewLocalUrl);
    Run("审查 S5：已有托盘时要不要让它打开，和自动打开是同一个条件", ReviewSignalOpen);
    Run("审查 S4：没有 WM_QUERYENDSESSION 就来了 WM_ENDSESSION，照样发 session_end", ReviewEndSession);
    Run("审查 tray-endsession-cancel：QUERY 什么都不停，注销被取消后托盘、服务照常在", ReviewEndSessionCancel);
    Run("审查 tray-second-instance-foreground、tray-async-dialog-behind：前台锁下的打开和弹窗", ReviewForegroundLock);
    Run("审查 tray-clipboard-contended：剪贴板被占着时再试，都不成就弹窗；成了弹气泡", ReviewClipboardContended);
    Run("审查 tray-env-duplicate-keys：只差大小写的环境变量各留一份，留哪个是确定的", ReviewEnvDuplicates);
    Run("审查 P2：hello 先看 v，别的版本改了其余字段也认得出版本不一致", ReviewHelloVersionFirst);
    Run("审查 S2：弹窗的默认按钮是不丢东西的那个", ReviewDialogDefaults);
    Run("审查 S3：单实例的互斥量、事件打不开时记日志、照已有实例退出", ReviewSingleInstance);
    Run("审查 F-UNINST-3：--quit --only-self 只让这一份 exe 起的托盘退出", ReviewOnlySelf);
    Run("审查 proc-windows-2：提权托盘的 Quit 事件打不开，带 --only-self 报 4", ReviewQuitElevated);
    Run("审查 proc-windows-3：起来过的服务以 1 退出叫“后台服务意外退出”", ReviewUnexpectedExit);
    Run("审查 P3：超出 double 范围的数字是坏 JSON", ReviewNumberOverflow);
    Run("审查 supervision S3：说过 bye 才以 1 退出，标题是“退出时出错”", ReviewByeThenExit1);
    Run("6.2：四个动作在假注册表上的前后状态，别的值、别的键不动", AutostartActions);
    Run("6.1：命令行超过 260 个字符，enable、repoint 拒绝写", AutostartTooLong);
    Run("6.2：autostart.facts 的内容（原文、小写十六进制、类型不对、读写出错）", AutostartFactsTable);
    Run("6.2：targetExists 从 Run 的值里取路径", AutostartTargetPath);
    Run("6.4：first-run.json（true、false、坏的、删不掉、读不了、--autostart 不碰）", FirstRunFile);
    Run("6.4：firstRun 每一代都带，直到这一代报了 autostart.status", FirstRunAcrossGenerations);
    Run("5.8：notify 气泡：截断、空正文、点气泡带最近那条的 id", NotifyBalloon);
    Run("5.5：第一次启动的气泡看标记文件 tray-hint-shown", FirstLaunchMarker);
    Run("5.5、6.3：菜单“登录时启动”的状态表", AutostartMenu);
    Run("6.2：TrayCore 收 autostart.query、autostart.apply", AutostartViaCore);
    Run("不变量 8：只有 autostart.apply 会写注册表，--autostart 启动时托盘自己不写", AutostartOnlyOnApply);
    Run("审查 R1：targetExists 查不了的（UNC、\\\\?\\UNC、\\\\.\\、网络盘）报在，只有本地确定不在才报 false", ReviewTargetUnknown);
    Run("审查 5.7：起服务前补上注册表里新加的 PATH（追加、去重、读失败、超长）", ReviewPathRefresh);
    Run("Codex Desktop：仅当前用户官方包，优先有效新版", CodexDesktopSelection);
    Run("Codex Desktop：缓冲区有界、升级竞争和缺 API 不挡启动", CodexDesktopBounds);
    Run("Codex Desktop：只在起服务时查询，覆盖继承提示", CodexDesktopWiring);
    if (fakeExe != null && File.Exists(fakeExe)) {
      Run("管道：中文往返不乱码、没有 BOM", PipeEcho);
      Run("管道：fatal 的中文、退出前的消息先到", PipeFatal);
      Run("管道：stderr 只留最后 200 行、stdout 一条不丢", PipeFlood);
      Run("管道：关掉 stdin，服务读到 EOF 正常退出", PipeEof);
      Run("管道：强制结束卡住的服务", PipeKill);
      Run("管道：超长行丢掉、后面的照收", PipeBigLine);
      Run("管道：起服务前设的 PATH 交到服务进程手里（5.7）", PipeEnvironment);
      Run("管道：Codex Desktop 提示覆盖继承值，无包时为空", PipeCodexDesktopHint);
    } else {
      Console.WriteLine("（没给 FakeService.exe，跳过管道测试）");
    }
    Console.WriteLine();
    Console.WriteLine("通过 " + passed + "，失败 " + failed);
    foreach (string f in failures) Console.WriteLine("  失败：" + f);
    return failed == 0 ? 0 : 1;
  }

  static void Run(string name, Action body) {
    try {
      body();
      passed++;
      Console.WriteLine("ok   " + name);
    } catch (Exception e) {
      failed++;
      failures.Add(name + "：" + e.Message);
      Console.WriteLine("FAIL " + name + "：" + e.Message);
    }
  }

  static void Eq<T>(T expected, T actual, string what) {
    if (!EqualityComparer<T>.Default.Equals(expected, actual))
      throw new Exception(what + "：应为 [" + expected + "]，实际 [" + actual + "]");
  }

  static void True(bool cond, string what) { if (!cond) throw new Exception(what); }

  static void Throws(Action a, string what) {
    try { a(); } catch (Exception) { return; }
    throw new Exception(what + "：应当报错");
  }

  // 内存里的包 API：不给真实包管理器、注册表或磁盘任何调用。
  sealed class FakeCodexPackages : ICodexDesktopPackages {
    public string[] Names = new string[0];
    public readonly Dictionary<string, string> Roots = new Dictionary<string, string>();
    public uint CountOverride, CharsOverride;
    public int FillResult, ListCalls, PathCalls;
    public bool BadPointer, HugePath;
    public Exception Failure;

    public int GetPackages(ref uint count, IntPtr[] names, ref uint chars, IntPtr buffer) {
      ListCalls++;
      if (Failure != null) throw Failure;
      string joined = string.Join("\0", Names) + "\0";
      count = CountOverride != 0 ? CountOverride : (uint)Names.Length;
      chars = CharsOverride != 0 ? CharsOverride : (uint)joined.Length;
      if (names == null) return Names.Length == 0 && CountOverride == 0 ? 0 : 122;
      if (FillResult != 0) return FillResult;
      Marshal.Copy(joined.ToCharArray(), 0, buffer, joined.Length);
      int offset = 0;
      for (int i = 0; i < Names.Length; i++) {
        names[i] = BadPointer ? IntPtr.Add(buffer, (int)chars * 2) : IntPtr.Add(buffer, offset * 2);
        offset += Names[i].Length + 1;
      }
      return 0;
    }

    public int GetPath(string name, ref uint chars, StringBuilder buffer) {
      PathCalls++;
      string root;
      if (!Roots.TryGetValue(name, out root)) return 2;
      chars = HugePath ? (uint)CodexDesktop.MaxPathChars + 1 : (uint)root.Length + 1;
      if (buffer == null) return 122;
      buffer.Append(root);
      return 0;
    }
  }

  static string DesktopName(string version) { return "OpenAI.Codex_" + version + "_x64__2p2nqsd0c76g0"; }
  static string DesktopExe(string root) { return root + @"\app\resources\codex.exe"; }
  static FakeCodexPackages DesktopFixture() {
    FakeCodexPackages api = new FakeCodexPackages();
    api.Names = new string[] { DesktopName("2.9.0.0"), DesktopName("2.10.0.0") };
    api.Roots[api.Names[0]] = @"C:\Apps\Codex 旧版";
    api.Roots[api.Names[1]] = @"D:\Apps\Codex 新版";
    return api;
  }

  static void CodexDesktopSelection() {
    FakeCodexPackages api = new FakeCodexPackages();
    Eq<string>(null, CodexDesktop.Find(api, delegate { throw new Exception("无包不查文件"); }, null), "没有包");
    Eq(1, api.ListCalls, "没有包只查一次");
    api = DesktopFixture();
    Eq(DesktopExe(api.Roots[api.Names[1]]), CodexDesktop.Find(api, delegate { return true; }, null), "按数字版本选新，不能按字典序");
    Eq(2, api.ListCalls, "两阶段取包名");
    Eq(4, api.PathCalls, "每个包最多两阶段取路径");
    string oldExe = DesktopExe(api.Roots[api.Names[0]]);
    Eq(oldExe, CodexDesktop.Find(api, delegate(string p) { return p == oldExe; }, null), "新版 CLI 不在时用仍有效的旧版");
    api.Names = new string[] { "Other.Codex_9.0.0.0_x64__2p2nqsd0c76g0", "OpenAI.Codex_9.0.0.0_x64__fake", DesktopName("bad") };
    api.PathCalls = 0;
    Eq<string>(null, CodexDesktop.Find(api, delegate { return true; }, null), "错误身份、版本不查");
    Eq(0, api.PathCalls, "不查其他包路径");
    api = DesktopFixture();
    api.Roots[api.Names[0]] = "relative"; api.Roots[api.Names[1]] = @"\\server\share";
    Eq<string>(null, CodexDesktop.Find(api, delegate { throw new Exception("不接受非本地绝对路径"); }, null), "不接受相对路径或 UNC");
  }

  static void CodexDesktopBounds() {
    FakeCodexPackages api = DesktopFixture();
    api.CountOverride = (uint)CodexDesktop.MaxPackages + 1;
    Eq<string>(null, CodexDesktop.Find(api, delegate { return true; }, null), "包数超过上限");
    Eq(1, api.ListCalls, "超限不分配或再次查询");
    api = DesktopFixture(); api.CharsOverride = (uint)CodexDesktop.MaxNameChars + 1;
    Eq<string>(null, CodexDesktop.Find(api, delegate { return true; }, null), "包名缓冲区超限");
    Eq(1, api.ListCalls, "超限不再次查询");
    api = DesktopFixture(); api.FillResult = 122;
    Eq<string>(null, CodexDesktop.Find(api, delegate { return true; }, null), "升级中第二次缓冲区不足");
    Eq(2, api.ListCalls, "不无限重试");
    api = DesktopFixture(); api.BadPointer = true;
    Eq<string>(null, CodexDesktop.Find(api, delegate { return true; }, null), "不读缓冲区外指针");
    Eq(0, api.PathCalls, "坏指针没有路径查询");
    api = DesktopFixture(); api.HugePath = true;
    Eq<string>(null, CodexDesktop.Find(api, delegate { return true; }, null), "路径缓冲区超限");
    Eq(2, api.PathCalls, "每包只查大小，不分配超长路径");
    foreach (Exception e in new Exception[] { new DllNotFoundException(), new EntryPointNotFoundException(), new IOException() }) {
      api = DesktopFixture(); api.Failure = e;
      List<string> logs = new List<string>();
      Eq<string>(null, CodexDesktop.Find(api, delegate { return true; }, logs.Add), "API 缺失、查询出错不抛出");
      Eq(1, logs.Count, "失败最多记一行");
    }
  }

  static void CodexDesktopWiring() {
    string app = Src("TrayApp.cs"), program = Src("Program.cs"), source = Src("CodexDesktop.cs");
    True(After(app, "void StartChild(int gen) {",
      "h.SetEnvironment(CodexDesktop.ExecutableHint, CodexDesktop.Find(log.Write) ?? \"\");", "h.Start();"), "每次起服务前查询并覆盖提示");
    Eq(1, Matches(app, @"CodexDesktop\.Find\(").Count, "只在 StartChild 查询");
    True(After(program, "static int Main(string[] argv) {",
      "Environment.SetEnvironmentVariable(CodexDesktop.ExecutableHint, null);", "TrayArgs args = TrayArgs.Parse(argv);"), "最先清当前进程提示，原样继承退路也安全");
    True(source.Contains("GetPackagesByPackageFamily(PackageFamily,") && source.Contains("OpenAI.Codex_2p2nqsd0c76g0"), "固定当前用户包族 API");
    foreach (string forbidden in new string[] { "Directory.", "Process.", "Registry.", "EnvironmentVariableTarget." })
      True(!source.Contains(forbidden), "不遍历目录、不起外部程序、不写系统环境：" + forbidden);
    True(source.Contains("GetPackagePathByFullName") && source.Contains("ExactSpelling = true"), "使用官方包路径 API");
  }

  static void PipeCodexDesktopHint() {
    string original = Environment.GetEnvironmentVariable(CodexDesktop.ExecutableHint);
    string originalPath = Environment.GetEnvironmentVariable("PATH");
    try {
      foreach (string hint in new string[] { @"C:\Apps\Codex\app\resources\codex.exe", "" }) {
        Environment.SetEnvironmentVariable(CodexDesktop.ExecutableHint, "forged");
        // 有值覆盖伪造继承值；无值时另核对 Program.Main 的清理和原样继承退路。
        if (hint.Length == 0) Environment.SetEnvironmentVariable(CodexDesktop.ExecutableHint, null);
        PipeRun r = new PipeRun("env OPENDOTS_CODEX_DESKTOP_EXE; exit 0", delegate(ServiceHost h) {
          h.SetEnvironment(CodexDesktop.ExecutableHint, hint);
        });
        try {
          r.WaitExit(10000);
          Eq(0, r.ExitCode, "没有提示也正常启动");
          string log = r.FakeLog();
          True(!log.Contains("forged"), "伪造继承值不传给服务");
          bool received = log.Contains("env OPENDOTS_CODEX_DESKTOP_EXE=" + hint + "\n");
          if (hint.Length == 0) received = received || log.Contains("env OPENDOTS_CODEX_DESKTOP_EXE=(没有)\n");
          True(received, "实际提示传入，无提示时为空或不存在");
          Eq(originalPath, Environment.GetEnvironmentVariable("PATH"), "PATH 没改");
        } finally { r.Cleanup(); }
      }
    } finally { Environment.SetEnvironmentVariable(CodexDesktop.ExecutableHint, original); }
  }

  // ---------- JSON ----------

  static void JsonBasics() {
    Dictionary<string, object> o = (Dictionary<string, object>)Json.Parse(" {\"a\":1,\"b\":-2.5e1,\"c\":true,\"d\":false,\"e\":null,\"f\":[1,\"x\",{}],\"g\":\"张三 OpenDots\"} ");
    Eq(1.0, (double)o["a"], "a");
    Eq(-25.0, (double)o["b"], "b");
    Eq(true, (bool)o["c"], "c");
    Eq(false, (bool)o["d"], "d");
    True(o.ContainsKey("e") && o["e"] == null, "e 是 null");
    Eq(3, ((List<object>)o["f"]).Count, "f");
    Eq("张三 OpenDots", (string)o["g"], "g");
    Eq(0.0, (double)Json.Parse("0"), "0");
    Eq(0.001, (double)Json.Parse("1e-3"), "1e-3");
    Eq("后者", (string)((Dictionary<string, object>)Json.Parse("{\"k\":\"前者\",\"k\":\"后者\"}"))["k"], "同名键后者覆盖");
  }

  static void JsonEscapes() {
    Eq("a\"b\\c/d\b\f\n\r\t", (string)Json.Parse("\"a\\\"b\\\\c\\/d\\b\\f\\n\\r\\t\""), "简单转义");
    Eq("中文", (string)Json.Parse("\"\\u4e2d\\u6587\""), "\\u 中文");
    Eq("中文", (string)Json.Parse("\"\\u4E2D\\u6587\""), "\\u 大写");
    Eq("😀", (string)Json.Parse("\"\\ud83d\\ude00\""), "代理对");
    Eq("\ud800", (string)Json.Parse("\"\\ud800\""), "落单的代理项照 JSON.parse 保留");
    Eq("\"\\ud800x\"", Json.Stringify("\ud800x"), "落单的代理项编成 \\u");
    Eq("\"😀\"", Json.Stringify("😀"), "代理对原样写");
    Eq("\"\\u0001\\u001f\"", Json.Stringify("\u0001\u001f"), "控制字符编成 \\u");
    Eq("\"C:\\\\Users\\\\张 三\"", Json.Stringify("C:\\Users\\张 三"), "反斜杠");
  }

  static void JsonInvalid() {
    string[] bad = { "", " ", "{", "}", "[1,]", "{\"a\":1,}", "{a:1}", "'x'", "01", "1.", ".5", "-", "1e", "+1", "tru", "nul",
                     "\"abc", "\"a\nb\"", "\"\\x\"", "\"\\u12\"", "\"\\u12g4\"", "{} x", "[1 2]", "{\"a\" 1}", "NaN", "\"\t\"" };
    foreach (string s in bad) {
      string copy = s;
      Throws(delegate { Json.Parse(copy); }, "坏输入 [" + s + "]");
    }
    StringBuilder deep = new StringBuilder();
    for (int i = 0; i < Json.MaxDepth + 2; i++) deep.Append('[');
    for (int i = 0; i < Json.MaxDepth + 2; i++) deep.Append(']');
    Throws(delegate { Json.Parse(deep.ToString()); }, "嵌套太深");
  }

  static void JsonRoundTrip() {
    Random rnd = new Random(7);
    for (int n = 0; n < 500; n++) {
      StringBuilder sb = new StringBuilder();
      int len = rnd.Next(0, 40);
      for (int i = 0; i < len; i++) {
        int pick = rnd.Next(6);
        if (pick == 0) sb.Append((char)rnd.Next(0, 0x20));
        else if (pick == 1) sb.Append("\"\\/");
        else if (pick == 2) sb.Append((char)rnd.Next(0x4e00, 0x9fff));
        else if (pick == 3) sb.Append((char)rnd.Next(0xd800, 0xe000));    // 代理项（可能落单）
        else sb.Append((char)rnd.Next(0x20, 0x7f));
      }
      string s = sb.ToString();
      Json.Obj o = new Json.Obj().Add("t", "x").Add("s", s).Add("n", n).Add("b", n % 2 == 0).Add("z", null);
      string line = Json.Stringify(o);
      True(line.IndexOf('\n') < 0 && line.IndexOf('\r') < 0, "编出来的一行里没有换行");
      Dictionary<string, object> back = (Dictionary<string, object>)Json.Parse(line);
      Eq(s, (string)back["s"], "第 " + n + " 个字符串");
      Eq((double)n, (double)back["n"], "数字");
    }
    Eq("{\"t\":\"a\",\"x\":[1,true,null]}", Json.Stringify(new Json.Obj().Add("t", "a").Add("x", new object[] { 1, true, null })), "键按加入的顺序");
  }

  // ---------- 协议 ----------

  const string HelloLine = "{\"t\":\"hello\",\"v\":1,\"version\":\"0.1.0\",\"pid\":1234,\"node\":\"v26.13.1\"}";

  static string StateLine(string phase, bool paused, string url, int pending, int agents) {
    return "{\"t\":\"state\",\"phase\":\"" + phase + "\",\"paused\":" + (paused ? "{\"since\":\"2026-11-21T00:00:00.000Z\",\"by\":\"tray\"}" : "null")
      + ",\"url\":" + (url == null ? "null" : "\"" + url + "\"") + ",\"pending\":" + pending + ",\"runningAgents\":" + agents
      + ",\"dataDir\":\"C:\\\\Users\\\\张 三\\\\.opendots\",\"version\":\"0.1.0\"}";
  }

  static void ProtoDecode() {
    Decoded d = Protocol.DecodeServiceLine(HelloLine);
    Eq(DecodeKind.Message, d.Kind, "hello");
    Eq(1, d.Message.V, "v");
    Eq(1234, d.Message.Pid, "pid");
    Eq("v26.13.1", d.Message.Node, "node");
    d = Protocol.DecodeServiceLine(StateLine("open", true, "http://127.0.0.1:7787/", 3, 2));
    Eq(DecodeKind.Message, d.Kind, "state");
    ControlState s = d.Message.State;
    Eq("open", s.Phase, "phase");
    True(s.Paused, "paused");
    Eq("tray", s.PausedBy, "paused.by");
    Eq(3, s.Pending, "pending");
    Eq(2, s.RunningAgents, "runningAgents");
    Eq("C:\\Users\\张 三\\.opendots", s.DataDir, "dataDir 的中文和反斜杠");
    d = Protocol.DecodeServiceLine(StateLine("starting", false, null, 0, 0).Replace("\"dataDir\":\"C:\\\\Users\\\\张 三\\\\.opendots\"", "\"dataDir\":null"));
    Eq(DecodeKind.Message, d.Kind, "url、dataDir 为 null");
    True(d.Message.State.Url == null && d.Message.State.DataDir == null && !d.Message.State.Paused, "null 字段");
    d = Protocol.DecodeServiceLine("{\"t\":\"fatal\",\"code\":\"some_future_code\",\"message\":\"端口 7787 被占用\"}");
    Eq(DecodeKind.Message, d.Kind, "fatal 的 code 不按枚举查");
    Eq("端口 7787 被占用", d.Message.Message, "fatal.message");
    d = Protocol.DecodeServiceLine("{\"t\":\"ack\",\"of\":\"pause\",\"ok\":false,\"message\":null,\"extra\":{\"x\":[1]}}");
    Eq(DecodeKind.Message, d.Kind, "多出来的字段不管");
    d = Protocol.DecodeServiceLine("{\"t\":\"pair.confirm\",\"requestId\":\"r1\",\"code\":\"482913\"}");
    Eq("482913", d.Message.Code, "pair.confirm");
    d = Protocol.DecodeServiceLine("{\"t\":\"pair.cancel\",\"requestId\":\"r1\",\"reason\":\"duplicate\"}");
    Eq("duplicate", d.Message.Reason, "pair.cancel");
    d = Protocol.DecodeServiceLine("{\"t\":\"notify\",\"id\":\"n1\",\"title\":\"提问 · 小点\",\"body\":null}");
    Eq(DecodeKind.Message, d.Kind, "notify 的 body 可以是 null");
    d = Protocol.DecodeServiceLine("{\"t\":\"autostart.apply\",\"id\":\"a1\",\"action\":\"repoint\"}");
    Eq("repoint", d.Message.Action, "autostart.apply");
    d = Protocol.DecodeServiceLine("{\"t\":\"bye\",\"reason\":\"tray\"}");
    Eq("tray", d.Message.Reason, "bye");
  }

  static void ProtoBom() {
    Eq(DecodeKind.Message, Protocol.DecodeServiceLine("\uFEFF" + HelloLine).Kind, "行首 BOM");
    Eq(DecodeKind.Message, Protocol.DecodeServiceLine(HelloLine + "\r").Kind, "行尾 \\r");
    Eq(DecodeKind.Invalid, Protocol.DecodeServiceLine("\uFEFF\uFEFF" + HelloLine).Kind, "两个 BOM 只去一个");
  }

  static void ProtoTooLong() {
    // 正好 64 KB 的 ASCII 行可以；多一个字节不行
    string head = "{\"t\":\"future.pad\",\"p\":\"";
    string tail = "\"}";
    string ok = head + new string('x', Protocol.MaxLineBytes - head.Length - tail.Length) + tail;
    Eq(Protocol.MaxLineBytes, ok.Length, "构造的长度");
    Eq(DecodeKind.Unknown, Protocol.DecodeServiceLine(ok).Kind, "正好 64 KB");
    Decoded d = Protocol.DecodeServiceLine(ok.Insert(head.Length, "x"));
    Eq(DecodeKind.Invalid, d.Kind, "多一个字节");
    Eq("too_long", d.Reason, "原因");
    // 中文 3 个字节：字符数没超、字节数超了
    string cjk = head + new string('中', 22000) + tail;
    True(cjk.Length < Protocol.MaxLineBytes, "字符数没超");
    Eq("too_long", Protocol.DecodeServiceLine(cjk).Reason, "按 UTF-8 字节数算");
    True(!Protocol.FitsLine(new string('中', 22000)), "FitsLine 也按字节数");
    True(Protocol.FitsLine(new string('中', 21845)), "21845 个中文正好 65535 字节");
  }

  static void ProtoInvalid() {
    Eq("not_json", Protocol.DecodeServiceLine("这不是 JSON {").Reason, "不是 JSON");
    Eq("not_json", Protocol.DecodeServiceLine("").Reason, "空行");
    Eq("no_type", Protocol.DecodeServiceLine("[1,2]").Reason, "数组");
    Eq("no_type", Protocol.DecodeServiceLine("{\"t\":1}").Reason, "t 不是字符串");
    Eq("no_type", Protocol.DecodeServiceLine("{\"x\":\"hello\"}").Reason, "没有 t");
    Decoded d = Protocol.DecodeServiceLine("{\"t\":\"future.thing\",\"x\":1}");
    Eq(DecodeKind.Unknown, d.Kind, "不认识的类型");
    Eq("future.thing", d.Type, "类型名");
    // 托盘 → 服务的类型从服务那边来也不认
    Eq(DecodeKind.Unknown, Protocol.DecodeServiceLine("{\"t\":\"shutdown\",\"reason\":\"user\"}").Kind, "托盘的类型");
  }

  static void ProtoBadFields() {
    string[] bad = {
      "{\"t\":\"hello\",\"v\":1.5,\"version\":\"0.1.0\",\"pid\":1,\"node\":\"v\"}",
      "{\"t\":\"hello\",\"v\":\"1\",\"version\":\"0.1.0\",\"pid\":1,\"node\":\"v\"}",
      "{\"t\":\"hello\",\"version\":\"0.1.0\",\"pid\":1,\"node\":\"v\"}",
      StateLine("bogus", false, null, 0, 0),
      StateLine("open", false, null, -1, 0),
      StateLine("open", false, null, 0, 0).Replace("\"pending\":0,", ""),
      StateLine("open", false, null, 0, 0).Replace("\"paused\":null", "\"paused\":true"),
      StateLine("open", false, null, 0, 0).Replace("\"version\":\"0.1.0\"", "\"version\":null"),
      "{\"t\":\"pair.confirm\",\"requestId\":\"r1\",\"code\":\"12345\"}",
      "{\"t\":\"pair.confirm\",\"requestId\":\"r1\",\"code\":\"１２３４５６\"}",
      "{\"t\":\"pair.cancel\",\"requestId\":\"r1\",\"reason\":\"other\"}",
      "{\"t\":\"ack\",\"of\":\"pause\",\"ok\":\"false\",\"message\":null}",
      "{\"t\":\"open.url\",\"url\":null}",
      "{\"t\":\"autostart.apply\",\"id\":\"a\",\"action\":\"delete_everything\"}",
      "{\"t\":\"fatal\",\"code\":\"x\"}",
    };
    foreach (string s in bad) {
      Decoded d = Protocol.DecodeServiceLine(s);
      Eq(DecodeKind.Invalid, d.Kind, "坏字段 " + s);
      Eq("bad_fields", d.Reason, "原因 " + s);
    }
  }

  static void ProtoEncode() {
    string h = Protocol.Hello("0.1.0", "C:\\Users\\张 三\\AppData\\Local\\Programs\\OpenDots\\OpenDots.exe", "autostart");
    Eq("{\"t\":\"hello\",\"v\":1,\"trayVersion\":\"0.1.0\",\"exePath\":\"C:\\\\Users\\\\张 三\\\\AppData\\\\Local\\\\Programs\\\\OpenDots\\\\OpenDots.exe\",\"launchedBy\":\"autostart\"}", h, "hello");
    Eq("{\"t\":\"open\"}", Protocol.Open(null), "open");
    Eq("{\"t\":\"open\",\"notifyId\":\"n1\"}", Protocol.Open("n1"), "open 带 notifyId");
    Eq("{\"t\":\"pairing\"}", Protocol.Pairing(), "pairing");
    Eq("{\"t\":\"pair.answer\",\"requestId\":\"r\\\"1\",\"ok\":true}", Protocol.PairAnswer("r\"1", true), "pair.answer");
    Eq("{\"t\":\"pause\"}", Protocol.Pause(), "pause");
    Eq("{\"t\":\"resume\"}", Protocol.Resume(), "resume");
    Eq("{\"t\":\"shutdown\",\"reason\":\"session_end\"}", Protocol.Shutdown("session_end"), "shutdown");
    Eq("{\"t\":\"autostart.facts\",\"id\":\"q\",\"runValue\":null,\"approved\":null,\"selfCommand\":\"\\\"C:\\\\O\\\\OpenDots.exe\\\" --autostart\",\"targetExists\":false}",
       Protocol.AutostartFacts("q", null, null, "\"C:\\O\\OpenDots.exe\" --autostart", false), "autostart.facts");
    Eq("{\"t\":\"autostart.done\",\"id\":\"a\",\"ok\":false,\"error\":\"拒绝访问\"}", Protocol.AutostartDone("a", false, "拒绝访问"), "autostart.done");
  }

  // ---------- 和契约对照 ----------
  // 托盘是 C#，用不了 contracts 的 zod；这里读 control.ts 的源文件，把常量、类型名、枚举和托盘这边的抄写对一遍，改了契约忘了改托盘就会失败。

  static string contractTs;

  static List<string> Matches(string text, string pattern) {
    List<string> o = new List<string>();
    foreach (System.Text.RegularExpressions.Match m in System.Text.RegularExpressions.Regex.Matches(text, pattern)) o.Add(m.Groups[1].Value);
    return o;
  }

  static string One(string text, string pattern, string what) {
    List<string> m = Matches(text, pattern);
    if (m.Count != 1) throw new Exception("control.ts 里找不到（或不止一个）" + what);
    return m[0];
  }

  static string EnumOf(string text, string pattern, string what) {
    List<string> items = Matches(One(text, pattern, what), "\"([^\"]*)\"");
    items.Sort(StringComparer.Ordinal);
    return string.Join(",", items.ToArray());
  }

  static string Sorted(IEnumerable<string> xs) {
    List<string> l = new List<string>(xs);
    l.Sort(StringComparer.Ordinal);
    return string.Join(",", l.ToArray());
  }

  static void ProtoMatchesContract() {
    // 写死的值也钉一下：契约的文件没给时照样能抓住改坏的常量
    Eq(1, Protocol.Version, "协议版本");
    Eq(65536, Protocol.MaxLineBytes, "每行上限");
    if (contractTs == null || !File.Exists(contractTs)) throw new Exception("没给 control.ts 的路径（第二个参数）");
    string ts = File.ReadAllText(contractTs, Encoding.UTF8);
    Eq(int.Parse(One(ts, @"export const CONTROL_PROTOCOL_VERSION = (\d+);", "CONTROL_PROTOCOL_VERSION")), Protocol.Version, "协议版本和契约");
    int max = 1;
    foreach (string f in One(ts, @"export const CONTROL_MAX_LINE_BYTES = ([0-9 *]+);", "CONTROL_MAX_LINE_BYTES").Split('*')) max *= int.Parse(f.Trim());
    Eq(max, Protocol.MaxLineBytes, "每行上限和契约");
    Eq(Sorted(Matches(ts, "svc\\(\"([a-z.]+)\"")), Sorted(Protocol.ServiceTypes), "服务发的类型");
    Eq(EnumOf(ts, @"export const ControlPhase = z\.enum\(\[([^\]]*)\]\)", "ControlPhase"), Sorted(Protocol.Phases), "phase");
    Eq(EnumOf(ts, @"export const AutostartAction = z\.enum\(\[([^\]]*)\]\)", "AutostartAction"), Sorted(Protocol.AutostartActions), "autostart.apply 的 action");
    Eq(EnumOf(ts, @"export const AutostartStatus = z\.enum\(\[([^\]]*)\]\)", "AutostartStatus"), Sorted(Protocol.AutostartStatuses), "autostart.status 的 status");
    Eq(EnumOf(ts, @"svc\(""pair\.cancel"", \{[^}]*reason: z\.enum\(\[([^\]]*)\]\)", "pair.cancel 的 reason"), Sorted(Protocol.CancelReasons), "pair.cancel 的 reason");
    Eq(EnumOf(ts, @"svc\(""ack"", \{ of: z\.enum\(\[([^\]]*)\]\)", "ack 的 of"), Sorted(Protocol.AckOf), "ack 的 of");
    Eq(EnumOf(ts, @"export const TrayLaunchedBy = z\.enum\(\[([^\]]*)\]\)", "TrayLaunchedBy"),
       Sorted(new string[] { TrayArgs.Parse(new string[0]).LaunchedBy, TrayArgs.Parse(new string[] { "--autostart" }).LaunchedBy,
                             TrayArgs.Parse(new string[] { "--after-install" }).LaunchedBy }), "launchedBy");
    // 托盘发的每种类型都在契约里，契约里托盘该发的每种托盘都会发
    string[] built = { Protocol.Hello("0.1.0", "x", "user"), Protocol.Open(null), Protocol.Pairing(), Protocol.PairAnswer("r", true), Protocol.Pause(),
                       Protocol.Resume(), Protocol.Shutdown("user"), Protocol.AutostartFacts("q", null, null, "x", true), Protocol.AutostartDone("a", true, null),
                       Protocol.AutostartSet(true) };
    List<string> trayTypes = new List<string>();
    foreach (string b in built) trayTypes.Add((string)((Dictionary<string, object>)Json.Parse(b))["t"]);
    Eq(Sorted(Matches(ts, "tray\\(\"([a-z.]+)\"")), Sorted(trayTypes), "托盘发的类型");
    Eq(EnumOf(ts, @"export const TrayShutdownReason = z\.enum\(\[([^\]]*)\]\)", "TrayShutdownReason"), "session_end,upgrade,user", "shutdown 的 reason");
    // D2 补的三处（集成者的决定）：hello 的 firstRun、autostart.set、autostart.status 的字段，和托盘编出来的对一遍
    One(ts, @"tray\(""hello"", \{[^}]*(firstRun): z\.object\(\{ autostart: z\.boolean\(\) \}\)\.optional\(\),", "hello 的 firstRun");
    One(ts, @"svc\(""autostart\.status"", \{ (status): AutostartStatus \}\)", "autostart.status 的 status");
    Dictionary<string, object> hello = (Dictionary<string, object>)Json.Parse(Protocol.Hello("0.1.0", "x", "user", true));
    Eq("autostart", Sorted(((Dictionary<string, object>)hello["firstRun"]).Keys), "firstRun 只有 autostart");
    True(((Dictionary<string, object>)hello["firstRun"])["autostart"] is bool, "firstRun.autostart 是 true/false");
    True(!((Dictionary<string, object>)Json.Parse(Protocol.Hello("0.1.0", "x", "user", null))).ContainsKey("firstRun"), "没有 first-run.json 时不带 firstRun");
    // 单行定义的几种托盘消息：字段名和托盘编出来的一样（多一个少一个都抓得住）
    string[][] shapes = {
      new string[] { "autostart.facts", Protocol.AutostartFacts("q", "r", "a", "s", true) },
      new string[] { "autostart.done", Protocol.AutostartDone("a", false, "e") },
      new string[] { "autostart.set", Protocol.AutostartSet(false) },
      new string[] { "pair.answer", Protocol.PairAnswer("r", true) },
      new string[] { "shutdown", Protocol.Shutdown("user") },
    };
    foreach (string[] sh in shapes) {
      string body = One(ts, @"tray\(""" + sh[0].Replace(".", "\\.") + @""", \{ ([^\n]*) \}\),", sh[0] + " 的字段");
      List<string> keys = Matches(body, @"(?:^|, )(\w+): ");
      Dictionary<string, object> built2 = (Dictionary<string, object>)Json.Parse(sh[1]);
      built2.Remove("t");
      Eq(Sorted(keys), Sorted(built2.Keys), sh[0] + " 的字段名");
    }
  }

  // ---------- 按行切 ----------

  static List<SplitLine> Feed(LineSplitter s, params string[] chunks) {
    List<SplitLine> o = new List<SplitLine>();
    foreach (string c in chunks) { char[] a = c.ToCharArray(); s.Feed(a, 0, a.Length, o); }
    return o;
  }

  static void SplitBasics() {
    LineSplitter s = new LineSplitter(100, LineSplitter.Overflow.Discard);
    List<SplitLine> o = Feed(s, "ab", "c\r\nde", "f\n\n", "中文\n", "tail");
    Eq(4, o.Count, "行数");
    Eq("abc", o[0].Text, "跨块、去掉 \\r");
    Eq("def", o[1].Text, "跨块");
    Eq("", o[2].Text, "空行");
    Eq("中文", o[3].Text, "中文");
    o.Clear();
    s.Finish(o);
    Eq(1, o.Count, "结尾的半行");
    Eq("tail", o[0].Text, "结尾的半行内容");
    o.Clear();
    s.Finish(o);
    Eq(0, o.Count, "结束后没有了");
  }

  static void SplitTooLong() {
    LineSplitter s = new LineSplitter(10, LineSplitter.Overflow.Discard);
    List<SplitLine> o = Feed(s, "0123456789\n", "0123456789\r\n", "01234567890\n", "0123456", "7890123\nok\n");
    Eq(5, o.Count, "行数");
    Eq("0123456789", o[0].Text, "正好 10 个");
    Eq("0123456789", o[1].Text, "10 个加 \\r");
    True(o[2].TooLong && o[2].Text == null, "11 个太长");
    True(o[3].TooLong, "跨块的太长");
    Eq("ok", o[4].Text, "后面的照收");
  }

  static void SplitTruncate() {
    LineSplitter s = new LineSplitter(5, LineSplitter.Overflow.Truncate);
    List<SplitLine> o = Feed(s, "abcdefgh\n", "xy\n", "abc", "defgh");
    s.Finish(o);
    Eq("abcde", o[0].Text, "截断");
    True(o[0].Truncated, "标记截断");
    Eq("xy", o[1].Text, "下一行");
    True(!o[1].Truncated, "没截断");
    Eq("abcde", o[2].Text, "跨块截断");
  }

  // ---------- 5.2 的表 ----------
  // 每个用例是一串步骤 "时间:动作 => 期望"；期望是除 Log、ViewChanged 以外的效果，用 , 连起来，"-" 表示什么也不做

  sealed class Sim {
    public TrayCore Core;
    public Sim(string launchedBy, bool autoOpen) : this(launchedBy, autoOpen, null, null) { }
    public Sim(string launchedBy, bool autoOpen, bool? firstRun, Autostart autostart) {
      TrayInfo info = new TrayInfo();
      info.TrayVersion = "0.1.0";
      info.ExePath = SimExe;
      info.LaunchedBy = launchedBy;
      info.AutoOpen = autoOpen;
      info.FirstRunAutostart = firstRun;
      Core = new TrayCore(info, autostart);
    }

    public List<Effect> Do(long now, string action) {
      string[] w = action.Split(new char[] { ' ' }, 2);
      string arg = w.Length > 1 ? w[1] : "";
      int gen = Core.Generation;
      switch (w[0]) {
        case "start": return Core.Start(now);
        case "restart": return Core.ManualRestart(now);
        case "hello": return Core.OnLine(now, gen, HelloLine, false);
        case "hello2": return Core.OnLine(now, gen, HelloLine.Replace("\"v\":1", "\"v\":2"), false);
        case "state": {
          // state <phase> [paused] [agents=N] [pending=N] [nourl]
          string[] a = arg.Split(' ');
          bool paused = Array.IndexOf(a, "paused") >= 0, nourl = Array.IndexOf(a, "nourl") >= 0;
          int agents = 0, pending = 0;
          foreach (string x in a) {
            if (x.StartsWith("agents=")) agents = int.Parse(x.Substring(7));
            if (x.StartsWith("pending=")) pending = int.Parse(x.Substring(8));
          }
          return Core.OnLine(now, gen, StateLine(a[0], paused, nourl ? null : "http://127.0.0.1:7787/", pending, agents), false);
        }
        case "fatal": return Core.OnLine(now, gen, "{\"t\":\"fatal\",\"code\":\"" + arg + "\",\"message\":\"原因\"}", false);
        case "bye": return Core.OnLine(now, gen, "{\"t\":\"bye\",\"reason\":\"" + arg + "\"}", false);
        case "line": return Core.OnLine(now, gen, arg, false);
        case "toolong": return Core.OnLine(now, gen, null, true);
        case "exit": return Core.OnChildExit(now, gen, int.Parse(arg), new string[] { "最后一行" });
        case "exitold": return Core.OnChildExit(now, gen - 1, int.Parse(arg), null);
        case "launchfail": return Core.OnLaunchFailed(now, gen, "找不到 node.exe");
        case "tick": return Core.Tick(now);
        case "quit": return Core.RequestQuit(now, "user", false);
        case "quitc": return Core.RequestQuit(now, "user", true);
        case "upgrade": return Core.RequestQuit(now, "upgrade", true);
        case "session": return Core.SessionQuery(now);          // WM_QUERYENDSESSION
        case "endsession": return Core.SessionEnded(now);       // WM_ENDSESSION，wParam 为 TRUE
        case "endcancel": return Core.SessionCancelled(now);    // WM_ENDSESSION，wParam 为 FALSE（注销被取消）
        case "copyok": return Core.CopyDone(now);
        case "copyfail": return Core.CopyFailed(now, arg, "ExternalException：剪贴板打不开");
        case "open": return Core.RequestOpen(now, arg.Length > 0 ? arg : null);
        case "pair": return Core.RequestPairing(now, false);
        case "paircopy": return Core.RequestPairing(now, true);
        case "answer": { string[] a = arg.Split(' '); return Core.AnswerPair(now, a[0], a[1] == "true"); }
        case "pause": return Core.RequestPauseToggle(now);
        // D2
        case "notify": {
          // notify <id> [标题]：正文固定是"正文"；notifynull <id>：正文是 null
          string[] a = arg.Split(new char[] { ' ' }, 2);
          return Core.OnLine(now, gen, "{\"t\":\"notify\",\"id\":" + Json.Stringify(a[0]) + ",\"title\":" + Json.Stringify(a.Length > 1 ? a[1] : "提问 · 小助手")
            + ",\"body\":\"正文\"}", false);
        }
        case "notifynull": return Core.OnLine(now, gen, "{\"t\":\"notify\",\"id\":" + Json.Stringify(arg) + ",\"title\":\"提问\",\"body\":null}", false);
        case "status": return Core.OnLine(now, gen, "{\"t\":\"autostart.status\",\"status\":" + Json.Stringify(arg) + "}", false);
        case "statusold": return Core.OnLine(now, gen - 1, "{\"t\":\"autostart.status\",\"status\":" + Json.Stringify(arg) + "}", false);
        case "query": return Core.OnLine(now, gen, "{\"t\":\"autostart.query\",\"id\":" + Json.Stringify(arg) + "}", false);
        case "apply": { string[] a = arg.Split(' '); return Core.OnLine(now, gen, "{\"t\":\"autostart.apply\",\"id\":" + Json.Stringify(a[0]) + ",\"action\":" + Json.Stringify(a[1]) + "}", false); }
        case "click": return Core.BalloonClicked(now);
        case "local": return Core.ShowLocalBalloon(now, Balloons.Startup(false, false, true, "0.1.0"));
        case "toggle": return Core.RequestAutostartToggle(now);
      }
      throw new Exception("不认识的动作 " + action);
    }
  }

  public static string Summary(List<Effect> fx) {
    List<string> parts = new List<string>();
    foreach (Effect e in fx) {
      switch (e.Kind) {
        case EffectKind.Log:
        case EffectKind.ViewChanged:
          continue;
        case EffectKind.Send: {
          Dictionary<string, object> o = (Dictionary<string, object>)Json.Parse(e.Text);
          string t = (string)o["t"];
          if (t == "shutdown") t += "/" + o["reason"];
          if (t == "pair.answer") t += "/" + o["requestId"] + "/" + o["ok"];
          if (t == "open" && o.ContainsKey("notifyId")) t += "/" + o["notifyId"];
          if (t == "hello" && o.ContainsKey("firstRun")) t += "/firstRun=" + ((bool)((Dictionary<string, object>)o["firstRun"])["autostart"] ? "true" : "false");
          if (t == "autostart.set") t += "/" + ((bool)o["on"] ? "true" : "false");
          if (t == "autostart.facts") t += "/" + o["id"];
          if (t == "autostart.done") t += "/" + o["id"] + "/" + ((bool)o["ok"] ? "ok" : "fail");
          parts.Add("Send:" + t);
          break;
        }
        case EffectKind.StartChild: parts.Add("StartChild:" + e.Number); break;
        case EffectKind.ExitTray: parts.Add("ExitTray:" + e.Number); break;
        case EffectKind.ShowStopped: parts.Add("ShowStopped:" + e.Stop.Kind + (e.Stop.Code != null ? "/" + e.Stop.Code : "")); break;
        case EffectKind.ConfirmQuit: parts.Add("ConfirmQuit:" + e.Number); break;
        case EffectKind.ShowPairConfirm: parts.Add("ShowPairConfirm:" + e.Id + "/" + e.Text); break;
        case EffectKind.ClosePairConfirm: parts.Add("ClosePairConfirm:" + e.Id); break;
        case EffectKind.OpenUrl: parts.Add("OpenUrl:" + e.Text); break;
        case EffectKind.CopyUrl: parts.Add("CopyUrl:" + e.Text); break;
        case EffectKind.ShowBalloon: parts.Add("ShowBalloon:" + (e.Id ?? "local")); break;
        default: parts.Add(e.Kind.ToString()); break;
      }
    }
    return parts.Count == 0 ? "-" : string.Join(",", parts.ToArray());
  }

  const long M = 60 * 1000;
  const string SimExe = "C:\\Users\\张 三\\OpenDots\\OpenDots.exe";
  const string Boot = "StartChild:1,Send:hello";

  static readonly string[][] SupervisionCases = new string[][] {
    new string[] { "退出码 0：托盘跟着退",
      "0:start => " + Boot, "10:hello => -", "20:state open => Send:open", "5000:exit 0 => ExitTray:0", "9000:tick => -" },
    new string[] { "退出码 1：不重启，弹窗",
      "0:start => " + Boot, "10:hello => -", "100:exit 1 => ShowStopped:Fatal", "2100:tick => -", (20 * M) + ":tick => -" },
    new string[] { "退出码 2：不重启",
      "0:start => " + Boot, "10:hello => -", "100:exit 2 => ShowStopped:Fatal", "2100:tick => -" },
    new string[] { "收到 fatal 后以 70 退出：照 fatal，不重启",
      "0:start => " + Boot, "10:hello => -", "50:fatal port_in_use => -", "60:exit 70 => ShowStopped:Fatal/port_in_use", "5000:tick => -" },
    new string[] { "收到 fatal 后以 0 退出：照 fatal，不当成正常退出",
      "0:start => " + Boot, "10:hello => -", "50:fatal data_dir => -", "60:exit 0 => ShowStopped:Fatal/data_dir" },
    new string[] { "hello 之前就来了 fatal：照样认",
      "0:start => " + Boot, "50:fatal instance_locked => -", "60:exit 1 => ShowStopped:Fatal/instance_locked" },
    new string[] { "退出码 70：正好 2 秒后重启",
      "0:start => " + Boot, "10:hello => -", "1000:exit 70 => -", "2999:tick => -", "3000:tick => StartChild:2,Send:hello", "3001:tick => -" },
    new string[] { "别的退出码（-1、137、3）也按崩溃：2 秒后重启",
      "0:start => " + Boot, "1000:exit -1 => -", "3000:tick => StartChild:2,Send:hello", "4000:exit 137 => -", "6000:tick => StartChild:3,Send:hello",
      "7000:exit 3 => -", "9000:tick => StartChild:4,Send:hello" },
    new string[] { "10 分钟内第 4 次崩溃：停下",
      "0:start => " + Boot, "1000:exit 70 => -", "3000:tick => StartChild:2,Send:hello",
      "60000:exit 70 => -", "62000:tick => StartChild:3,Send:hello",
      "120000:exit 70 => -", "122000:tick => StartChild:4,Send:hello",
      "180000:exit 70 => ShowStopped:CrashLoop", "182000:tick => -", (30 * M) + ":tick => -" },
    new string[] { "窗口会滑动：0、4、8、11 分钟各崩一次，第 4 次照旧重启",
      "0:start => " + Boot, "1:exit 70 => -", "2001:tick => StartChild:2,Send:hello",
      (4 * M) + ":exit 70 => -", (4 * M + 2000) + ":tick => StartChild:3,Send:hello",
      (8 * M) + ":exit 70 => -", (8 * M + 2000) + ":tick => StartChild:4,Send:hello",
      (11 * M) + ":exit 70 => -", (11 * M + 2000) + ":tick => StartChild:5,Send:hello" },
    new string[] { "边界：第 1 次和第 4 次正好差 10 分钟，不算在窗口内（重启）",
      "0:start => " + Boot, "1000:exit 70 => -", "3000:tick => StartChild:2,Send:hello",
      "200000:exit 70 => -", "202000:tick => StartChild:3,Send:hello",
      "400000:exit 70 => -", "402000:tick => StartChild:4,Send:hello",
      (1000 + 10 * M) + ":exit 70 => -" },
    new string[] { "边界：差 10 分钟少 1 毫秒，算在窗口内（停下）",
      "0:start => " + Boot, "1000:exit 70 => -", "3000:tick => StartChild:2,Send:hello",
      "200000:exit 70 => -", "202000:tick => StartChild:3,Send:hello",
      "400000:exit 70 => -", "402000:tick => StartChild:4,Send:hello",
      (1000 + 10 * M - 1) + ":exit 70 => ShowStopped:CrashLoop" },
    new string[] { "停下后手动重新启动：崩溃记录清零",
      "0:start => " + Boot, "1:exit 70 => -", "2001:tick => StartChild:2,Send:hello", "3000:exit 70 => -", "5000:tick => StartChild:3,Send:hello",
      "6000:exit 70 => -", "8000:tick => StartChild:4,Send:hello", "9000:exit 70 => ShowStopped:CrashLoop",
      "20000:restart => HideStopped,StartChild:5,Send:hello", "21000:exit 70 => -", "23000:tick => StartChild:6,Send:hello",
      "24000:exit 70 => -", "26000:tick => StartChild:7,Send:hello", "27000:exit 70 => -", "29000:tick => StartChild:8,Send:hello" },
    new string[] { "启动失败后点重试：能再起，没成功之前不自动重启",
      "0:start => " + Boot, "100:exit 1 => ShowStopped:Fatal", "5000:restart => HideStopped,StartChild:2,Send:hello",
      "6000:hello => -", "7000:exit 0 => ExitTray:0" },
    new string[] { "没有停下时点重新启动：不理",
      "0:start => " + Boot, "100:restart => -", "200:exit 70 => -", "300:restart => -" },
    new string[] { "你选了退出：发 shutdown，服务以 70 退出也不重启，托盘退出",
      "0:start => " + Boot, "10:hello => -", "20:state open => Send:open", "5000:quit => Send:shutdown/user", "6000:exit 70 => ExitTray:0", "9000:tick => -" },
    new string[] { "关闭请求 30 秒没退：正好 30 秒时强制结束，结束后托盘退出",
      "0:start => " + Boot, "10:hello => -", "5000:quit => Send:shutdown/user", "34999:tick => -", "35000:tick => KillChild",
      "35001:tick => -", "35100:exit -1 => ExitTray:0" },
    new string[] { "强制结束以后 5 秒还没退：托盘不等了",
      "0:start => " + Boot, "5000:quitc => Send:shutdown/user", "35000:tick => KillChild", "39999:tick => -", "40000:tick => ExitTray:0",
      "40100:exit -1 => -" },
    new string[] { "升级（--quit）：发 shutdown upgrade，同样 30 秒",
      "0:start => " + Boot, "10:hello => -", "20:state open agents=3 => Send:open", "100:upgrade => Send:shutdown/upgrade", "30099:tick => -", "30100:tick => KillChild" },
    new string[] { "注销、关机：WM_QUERYENDSESSION 什么都不停，WM_ENDSESSION 才发 shutdown session_end，从那时起最多等 4 秒就放手（不强杀）",
      "0:start => " + Boot, "10:hello => -", "5000:session => -", "5500:endsession => Send:shutdown/session_end", "9499:tick => -", "9500:tick => ExitTray:0" },
    new string[] { "注销时服务及时退了：托盘退出",
      "0:start => " + Boot, "10:hello => -", "5000:session => -", "5000:endsession => Send:shutdown/session_end", "6000:exit 0 => ExitTray:0" },
    new string[] { "正在退出时来了注销：补发 session_end，等待缩到 4 秒",
      "0:start => " + Boot, "10:hello => -", "1000:quitc => Send:shutdown/user", "2000:session => -", "2000:endsession => Send:shutdown/session_end",
      "5999:tick => -", "6000:tick => ExitTray:0" },
    new string[] { "注销被取消（审查 tray-endsession-cancel）：什么都没停，照常运行、照常看着服务",
      "0:start => " + Boot, "10:hello => -", "20:state open agents=2 => Send:open", "5000:session => -", "5100:endcancel => -", "9100:tick => -",
      "40000:tick => -", "41000:open => Send:open", "50000:exit 70 => -", "52000:tick => StartChild:2,Send:hello" },
    new string[] { "取消以后又注销了一次：照常发 session_end、4 秒",
      "0:start => " + Boot, "10:hello => -", "5000:session => -", "5100:endcancel => -", "60000:session => -", "60100:endsession => Send:shutdown/session_end",
      "64099:tick => -", "64100:tick => ExitTray:0" },
    new string[] { "停下时注销被取消：还是停下，不退出",
      "0:start => " + Boot, "100:exit 1 => ShowStopped:Fatal", "200:session => -", "300:endcancel => -", "5000:tick => -", "6000:open => ShowStopped:Fatal" },
    new string[] { "你点了退出、还在等服务时注销被取消：照常退（30 秒那一档不缩短）",
      "0:start => " + Boot, "10:hello => -", "1000:quitc => Send:shutdown/user", "2000:session => -", "2100:endcancel => -", "6100:tick => -",
      "30999:tick => -", "31000:tick => KillChild" },
    new string[] { "正在退出时再点退出：不重复发",
      "0:start => " + Boot, "1000:quitc => Send:shutdown/user", "2000:quitc => -", "3000:upgrade => -" },
    new string[] { "等重启的 2 秒里你选了退出：直接退，之后不再起",
      "0:start => " + Boot, "1000:exit 70 => -", "1500:quitc => ExitTray:0", "3000:tick => -" },
    new string[] { "停下以后退出：直接退",
      "0:start => " + Boot, "100:exit 1 => ShowStopped:Fatal", "200:quit => ExitTray:0" },
    new string[] { "起不来 node：照启动失败，不重启；重试能再起",
      "0:start => " + Boot, "1:launchfail => ShowStopped:LaunchError", "3000:tick => -", "4000:restart => HideStopped,StartChild:2,Send:hello" },
    new string[] { "版本不一致：关掉 stdin，退出后弹窗，不重启、不当成正常退出",
      "0:start => " + Boot, "10:hello2 => CloseStdin", "20:state open => -", "30:open => -", "500:exit 0 => ShowStopped:VersionMismatch",
      "3000:tick => -" },
    new string[] { "版本不一致又不退：30 秒后强制结束",
      "0:start => " + Boot, "10:hello2 => CloseStdin", "30009:tick => -", "30010:tick => KillChild", "30100:exit -1 => ShowStopped:VersionMismatch" },
    new string[] { "坏行、超长行、不认识的类型都忽略，不影响后面的",
      "0:start => " + Boot, "10:line 这不是 JSON => -", "11:toolong => -", "12:line {\"t\":\"future\"} => -", "13:hello => -",
      "14:state open => Send:open", "20:exit 0 => ExitTray:0" },
    new string[] { "hello 之前的 state 不认",
      "0:start => " + Boot, "10:state open => -", "20:hello => -", "30:state open => Send:open" },
  };

  static void RunCases(string group, string[][] cases) {
    foreach (string[] c in cases) {
      string[] steps = c;
      Run(group + "：" + c[0], delegate {
        Sim sim = new Sim("user", true);
        for (int i = 1; i < steps.Length; i++) {
          string step = steps[i];
          int colon = step.IndexOf(':');
          int arrow = step.LastIndexOf(" => ", StringComparison.Ordinal);
          long t = long.Parse(step.Substring(0, colon));
          string action = step.Substring(colon + 1, arrow - colon - 1);
          string want = step.Substring(arrow + 4);
          string got = Summary(sim.Do(t, action));
          if (got != want) throw new Exception("第 " + i + " 步 [" + step + "]：实际 " + got);
        }
      });
    }
  }

  static List<Effect> Find(List<Effect> fx, EffectKind k) { return fx.FindAll(delegate(Effect e) { return e.Kind == k; }); }

  static void FatalGitText() {
    Sim s = new Sim("user", true);
    s.Do(0, "start");
    s.Do(1, "hello");
    s.Core.OnLine(2, 1, "{\"t\":\"fatal\",\"code\":\"self_check\",\"message\":\"没有找到 git：需要 Git for Windows 2.38 以上\"}", false);
    List<Effect> fx = s.Do(3, "exit 1");
    StoppedInfo st = Find(fx, EffectKind.ShowStopped)[0].Stop;
    Eq("OpenDots 需要 Git for Windows 2.38 以上", st.Title, "标题");
    True(st.GitDownload, "给下载按钮");
    True(st.Text.Contains(TrayCore.GitDownloadUrl), "写了下载地址");
    True(st.Text.Contains("没有找到 git"), "写了服务给的原因");
    // 自检没过但和 git 无关：照一般的启动失败
    s = new Sim("user", true);
    s.Do(0, "start");
    s.Core.OnLine(2, 1, "{\"t\":\"fatal\",\"code\":\"self_check\",\"message\":\"数据目录没有写权限\"}", false);
    st = Find(s.Do(3, "exit 1"), EffectKind.ShowStopped)[0].Stop;
    Eq("OpenDots 启动失败", st.Title, "一般标题");
    True(!st.GitDownload && st.ViewLog, "查看日志");
    Eq("数据目录没有写权限", st.Text, "原因");
    True(Summary(s.Do(5000, "tick")) == "-", "不重启");
  }

  static void FatalStderrTail() {
    Sim s = new Sim("user", true);
    s.Do(0, "start");
    string[] tail = new string[30];
    for (int i = 0; i < tail.Length; i++) tail[i] = "at line " + i;
    StoppedInfo st = Find(s.Core.OnChildExit(10, 1, 1, tail), EffectKind.ShowStopped)[0].Stop;
    True(st.Text.Contains("退出码 1"), "写了退出码");
    True(st.Text.Contains("at line 29") && st.Text.Contains("at line 15") && !st.Text.Contains("at line 14"), "最后 15 行");
  }

  static void StaleGeneration() {
    Sim s = new Sim("user", true);
    s.Do(0, "start");
    s.Do(1, "exit 70");
    s.Do(2001, "tick");    // 第 2 代
    Eq(2, s.Core.Generation, "代号");
    Eq("-", Summary(s.Core.OnLine(2002, 1, HelloLine, false)), "上一代的 hello");
    Eq("-", Summary(s.Do(2003, "exitold 0")), "上一代的退出");
    True(s.Core.ChildAlive, "这一代还在");
    Eq("-", Summary(s.Core.OnLaunchFailed(2004, 1, "x")), "上一代的起不来");
  }

  static void QuitPrompt() {
    Eq(null, TrayCore.QuitPrompt(0), "没有 Agent 不问");
    Eq("有 2 个 Agent 正在跑，退出会停下它们，下次启动接着跑。退出吗？", TrayCore.QuitPrompt(2), "问句");
    Sim s = new Sim("user", true);
    s.Do(0, "start");
    s.Do(1, "hello");
    s.Do(2, "state open agents=2");
    List<Effect> fx = s.Do(3, "quit");
    Eq("ConfirmQuit:2", Summary(fx), "先问");
    Eq(TrayCore.QuitPrompt(2), Find(fx, EffectKind.ConfirmQuit)[0].Text, "问句文字");
    Eq(SupervisorPhase.Running, s.Core.Phase, "问的时候还在跑");
    Eq("Send:shutdown/user", Summary(s.Do(4, "quitc")), "点了退出");
    // 注销、升级不问
    s = new Sim("user", true);
    s.Do(0, "start"); s.Do(1, "hello"); s.Do(2, "state open agents=5");
    Eq("-", Summary(s.Do(3, "session")), "注销的询问：什么都不停");
    Eq("Send:shutdown/session_end", Summary(s.Do(4, "endsession")), "注销不问");
    s = new Sim("user", true);
    s.Do(0, "start"); s.Do(1, "hello"); s.Do(2, "state open agents=5");
    Eq("Send:shutdown/upgrade", Summary(s.Do(3, "upgrade")), "升级不问");
    // 没有 Agent 不问
    s = new Sim("user", true);
    s.Do(0, "start"); s.Do(1, "hello"); s.Do(2, "state open");
    Eq("Send:shutdown/user", Summary(s.Do(3, "quit")), "没有 Agent");
  }

  static void AutoOpen() {
    Sim s = new Sim("user", true);
    s.Do(0, "start");
    s.Do(1, "hello");
    Eq("-", Summary(s.Do(2, "state starting")), "starting 不开");
    Eq("Send:open", Summary(s.Do(3, "state open")), "open 时开一次");
    Eq("-", Summary(s.Do(4, "state open pending=1")), "只开一次");
    // 崩溃重启以后不再自动开
    s.Do(5, "exit 70");
    s.Do(2005, "tick");
    s.Do(2006, "hello");
    Eq("-", Summary(s.Do(2007, "state open")), "重启后不再开");
    // --autostart
    s = new Sim("autostart", false);
    s.Do(0, "start"); s.Do(1, "hello");
    Eq("-", Summary(s.Do(2, "state open")), "自启不开");
    Eq("Send:open", Summary(s.Do(3, "open")), "自启时点了照样开");
  }

  static void AutoOpenPhases() {
    Sim s = new Sim("user", true);
    s.Do(0, "start"); s.Do(1, "hello");
    Eq("Send:open", Summary(s.Do(2, "state locked")), "locked 时开");
    Eq("-", Summary(s.Do(3, "state open")), "解锁后进 open 不再开");
    // confirm_move（等你在网页上确认数据目录，只有网页能答）：也开一次（D2 审查 S2）
    s = new Sim("user", true);
    s.Do(0, "start"); s.Do(1, "hello");
    Eq("-", Summary(s.Do(2, "state starting nourl")), "starting 不开");
    Eq("-", Summary(s.Do(3, "state starting")), "starting（有 url）也不开");
    Eq("Send:open", Summary(s.Do(4, "state confirm_move")), "confirm_move 时开");
    True(!s.Core.AutoOpenPending, "开过就不再等着开");
    Eq("-", Summary(s.Do(5, "state confirm_move pending=1")), "还在 confirm_move：不再开");
    Eq("-", Summary(s.Do(6, "state open")), "确认以后进 open 不再开第二次");
    Eq("-", Summary(s.Do(7, "state locked")), "之后进 locked 也不再开");
    // 只在 open、locked、confirm_move 这三个阶段开：moving、stopping 不开
    s = new Sim("user", true);
    s.Do(0, "start"); s.Do(1, "hello");
    Eq("-", Summary(s.Do(2, "state moving")), "moving 不开");
    Eq("-", Summary(s.Do(3, "state stopping")), "stopping 不开");
    Eq("Send:open", Summary(s.Do(4, "state open")), "open 开（还没开过）");
    // confirm_move 时 url 还没有：等有了再开，只开一次
    s = new Sim("user", true);
    s.Do(0, "start"); s.Do(1, "hello");
    Eq("-", Summary(s.Do(2, "state confirm_move nourl")), "没有 url 先不开");
    Eq("Send:open", Summary(s.Do(3, "state confirm_move")), "url 有了就开");
    Eq("-", Summary(s.Do(4, "state open")), "进 open 不再开");
    // 不自动打开的启动照旧不开（照 TrayArgs 解析出来的，交给 TrayCore 的那一份）：--autostart、--after-upgrade、--after-cancel
    // （后两个 launchedBy 都是 install）。--after-install 照手动启动，开
    string[][] noOpen = { new string[] { "--autostart" }, new string[] { "--after-upgrade" }, new string[] { "--after-cancel" } };
    foreach (string[] flags in noOpen) {
      TrayInfo ti = TrayArgs.Parse(flags).ToTrayInfo("0.1.0", SimExe);
      string what = string.Join(" ", flags);
      True(!ti.AutoOpen, what + "：AutoOpen 为假");
      foreach (string ph in new string[] { "confirm_move", "locked", "open" }) {
        s = new Sim(ti.LaunchedBy, ti.AutoOpen);
        s.Do(0, "start"); s.Do(1, "hello");
        Eq("-", Summary(s.Do(2, "state " + ph)), what + "：" + ph + " 不开");
      }
      s = new Sim(ti.LaunchedBy, ti.AutoOpen);
      s.Do(0, "start"); s.Do(1, "hello"); s.Do(2, "state confirm_move");
      Eq("-", Summary(s.Do(3, "state open")), what + "：确认以后进 open 也不开");
    }
    Eq("install", TrayArgs.Parse(new string[] { "--after-upgrade" }).LaunchedBy, "--after-upgrade 的 launchedBy");
    Eq("install", TrayArgs.Parse(new string[] { "--after-cancel" }).LaunchedBy, "--after-cancel 的 launchedBy");
    TrayInfo inst = TrayArgs.Parse(new string[] { "--after-install" }).ToTrayInfo("0.1.0", SimExe);
    s = new Sim(inst.LaunchedBy, inst.AutoOpen);
    s.Do(0, "start"); s.Do(1, "hello");
    Eq("Send:open", Summary(s.Do(2, "state confirm_move")), "--after-install（launchedBy install，照手动启动）：confirm_move 开");
    // 第一次 fatal 没开成，点重试后起来照样自动开（7.3 第 4 步：装好 git 后重试）
    s = new Sim("user", true);
    s.Do(0, "start"); s.Do(1, "hello"); s.Do(2, "exit 1");
    s.Do(3, "restart"); s.Do(4, "hello");
    Eq("Send:open", Summary(s.Do(5, "state open")), "重试后开");
  }

  static void DeferredOpen() {
    Sim s = new Sim("autostart", false);
    s.Do(0, "start");
    Eq("-", Summary(s.Do(1, "open")), "还没 hello");
    s.Do(2, "hello");
    Eq("-", Summary(s.Do(3, "open n7")), "还没 state");
    Eq("-", Summary(s.Do(4, "state starting nourl")), "url 还是 null");
    Eq("Send:open/n7", Summary(s.Do(5, "state starting")), "url 有了就发（带最后一次的 notifyId）");
    Eq("-", Summary(s.Do(6, "state open")), "不重复");
    // 手动打开过了，就不再自动打开
    s = new Sim("user", true);
    s.Do(0, "start"); s.Do(1, "hello");
    s.Do(2, "open");
    Eq("Send:open", Summary(s.Do(3, "state confirm_move")), "确认搬家时你点的打开");
    Eq("-", Summary(s.Do(4, "state open")), "不再自动打开");
  }

  static void LocalUrl() {
    string[] ok = { "http://127.0.0.1:7787/", "http://127.0.0.1:7787/pair", "http://localhost:1/", "http://[::1]:5/x?y=1#z" };
    string[] bad = { null, "", "https://127.0.0.1:7787/", "http://127.0.0.1.evil.com/", "http://example.com/", "file:///C:/Windows/notepad.exe",
                     "C:\\Windows\\System32\\calc.exe", "http://127.0.0.1:7787/ --x", "http://127.0.0.1:7787/\"", "http://127.0.0.1:7787/\n" };
    foreach (string u in ok) True(TrayCore.IsLocalUrl(u), "应当认：" + u);
    foreach (string u in bad) True(!TrayCore.IsLocalUrl(u), "不该认：" + u);
    Sim s = new Sim("autostart", false);
    s.Do(0, "start"); s.Do(1, "hello"); s.Do(2, "state open");
    Eq("OpenUrl:http://127.0.0.1:7787/pair", Summary(s.Do(3, "line {\"t\":\"open.url\",\"url\":\"http://127.0.0.1:7787/pair\"}")), "打开");
    Eq("-", Summary(s.Do(4, "line {\"t\":\"open.url\",\"url\":\"file:///C:/x.exe\"}")), "不是本机的 http 不打开");
  }

  static void Pairing() {
    Sim s = new Sim("autostart", false);
    s.Do(0, "start"); s.Do(1, "hello"); s.Do(2, "state open");
    Eq("Send:pairing", Summary(s.Do(3, "pair")), "发 pairing");
    Eq("OpenUrl:http://127.0.0.1:7787/pair", Summary(s.Do(4, "line {\"t\":\"pairing\",\"url\":\"http://127.0.0.1:7787/pair\"}")), "打开配对页");
    Eq("Send:pairing", Summary(s.Do(5, "paircopy")), "按住 Shift");
    Eq("CopyUrl:http://127.0.0.1:7787/pair", Summary(s.Do(6, "line {\"t\":\"pairing\",\"url\":\"http://127.0.0.1:7787/pair\"}")), "复制地址");
    Eq("OpenUrl:http://127.0.0.1:7787/pair", Summary(s.Do(7, "line {\"t\":\"pairing\",\"url\":\"http://127.0.0.1:7787/pair\"}")), "复制只管一次");
    // 停下以后点配对：重新弹停下的窗口
    s.Do(8, "exit 1");
    Eq("ShowStopped:Fatal", Summary(s.Do(9, "pair")), "停下以后");
    Eq("ShowStopped:Fatal", Summary(s.Do(10, "open")), "停下以后点打开");
  }

  static void PairConfirm() {
    Sim s = new Sim("autostart", false);
    s.Do(0, "start"); s.Do(1, "hello"); s.Do(2, "state open");
    List<Effect> fx = s.Do(3, "line {\"t\":\"pair.confirm\",\"requestId\":\"r1\",\"code\":\"482913\"}");
    Eq("ShowPairConfirm:r1/482913", Summary(fx), "弹核对窗口");
    foreach (Effect e in fx) if (e.Kind == EffectKind.Log) True(!e.Text.Contains("482913"), "数字不进日志");
    Eq("-", Summary(s.Do(4, "line {\"t\":\"pair.confirm\",\"requestId\":\"r1\",\"code\":\"482913\"}")), "同一个 id 不弹第二次");
    Eq("Send:pair.answer/r1/True", Summary(s.Do(5, "answer r1 true")), "是我");
    Eq("-", Summary(s.Do(6, "answer r1 true")), "答过了不再发");
    s.Do(7, "line {\"t\":\"pair.confirm\",\"requestId\":\"r2\",\"code\":\"000111\"}");
    Eq("ClosePairConfirm:r2", Summary(s.Do(8, "line {\"t\":\"pair.cancel\",\"requestId\":\"r2\",\"reason\":\"expired\"}")), "过期：只关窗口");
    Eq("-", Summary(s.Do(9, "answer r2 false")), "作废以后的回答不发");
    s.Do(10, "line {\"t\":\"pair.confirm\",\"requestId\":\"r3\",\"code\":\"123456\"}");
    Eq("Send:pair.answer/r3/False", Summary(s.Do(11, "answer r3 false")), "不是");
    s.Do(12, "line {\"t\":\"pair.confirm\",\"requestId\":\"r4\",\"code\":\"123456\"}");
    Eq("CloseAllPairConfirms,ExitTray:0", Summary(s.Do(13, "exit 0")), "服务退出了，核对窗口都关掉");
    // 坏的 code 不弹
    s = new Sim("autostart", false);
    s.Do(0, "start"); s.Do(1, "hello");
    Eq("-", Summary(s.Do(2, "line {\"t\":\"pair.confirm\",\"requestId\":\"r1\",\"code\":\"12a456\"}")), "不是 6 位数字");
  }

  static void PairDuplicateNotice() {
    Sim s = new Sim("autostart", false);
    s.Do(0, "start"); s.Do(1, "hello"); s.Do(2, "state open");
    s.Do(3, "line {\"t\":\"pair.confirm\",\"requestId\":\"a\",\"code\":\"111111\"}");
    List<Effect> fx = s.Do(4, "line {\"t\":\"pair.cancel\",\"requestId\":\"a\",\"reason\":\"duplicate\"}");
    Eq("ClosePairConfirm:a,ShowNotice", Summary(fx), "关窗口、提示");
    True(Find(fx, EffectKind.ShowNotice)[0].Text.StartsWith("同时有两个配对申请，都已作废。不是你开的话，可能有程序在冒充，请重新配对"), "提示文字");
    Eq("-", Summary(s.Do(5, "line {\"t\":\"pair.cancel\",\"requestId\":\"b\",\"reason\":\"duplicate\"}")), "第二个申请的作废不再提示");
    Eq("ShowNotice", Summary(s.Do(5 + TrayCore.DuplicateNoticeQuietMs, "line {\"t\":\"pair.cancel\",\"requestId\":\"c\",\"reason\":\"duplicate\"}")), "过了 10 秒再来一次照样提示");
  }

  static void PauseResume() {
    Sim s = new Sim("autostart", false);
    s.Do(0, "start"); s.Do(1, "hello");
    Eq("-", Summary(s.Do(2, "pause")), "没有 state");
    s.Do(3, "state locked");
    True(!s.Core.PauseEnabled, "锁定时置灰");
    Eq("-", Summary(s.Do(4, "pause")), "锁定时不发");
    s.Do(5, "state open");
    True(s.Core.PauseEnabled, "open 时能点");
    Eq("Send:pause", Summary(s.Do(6, "pause")), "暂停");
    s.Do(7, "state open paused");
    Eq("Send:resume", Summary(s.Do(8, "pause")), "继续");
    List<Effect> fx = s.Do(9, "line {\"t\":\"ack\",\"of\":\"pause\",\"ok\":false,\"message\":\"已锁定：先输入口令解锁\"}");
    Eq("ShowNotice", Summary(fx), "ack 失败");
    Eq("已锁定：先输入口令解锁", Find(fx, EffectKind.ShowNotice)[0].Text, "显示 message");
    Eq("-", Summary(s.Do(10, "line {\"t\":\"ack\",\"of\":\"resume\",\"ok\":true,\"message\":null}")), "ack 成功不提示");
    s.Do(11, "state moving");
    True(!s.Core.PauseEnabled, "搬家时置灰");
  }

  static TrayViewModel ViewAfter(params string[] actions) {
    Sim s = new Sim("autostart", false);
    long t = 0;
    foreach (string a in actions) s.Do(t++, a);
    return TrayView.Compute(s.Core);
  }

  static void View(string what, TrayViewModel v, IconBase b, IconBadge badge, string tooltip) {
    Eq(b, v.Base, what + "：图标");
    Eq(badge, v.Badge, what + "：角标");
    Eq(tooltip, v.Tooltip, what + "：提示");
  }

  static void ViewTable() {
    View("还没 hello", ViewAfter("start"), IconBase.Gray, IconBadge.None, "OpenDots：正在启动");
    View("hello 之后、第一条 state 之前", ViewAfter("start", "hello"), IconBase.Gray, IconBadge.None, "OpenDots：正在启动");
    View("starting", ViewAfter("start", "hello", "state starting"), IconBase.Gray, IconBadge.None, "OpenDots：正在启动");
    View("open", ViewAfter("start", "hello", "state open"), IconBase.Normal, IconBadge.None, "OpenDots：运行中");
    View("有待处理", ViewAfter("start", "hello", "state open pending=3"), IconBase.Normal, IconBadge.Pending, "OpenDots：运行中，3 件待你处理");
    View("暂停", ViewAfter("start", "hello", "state open paused"), IconBase.Normal, IconBadge.Paused, "OpenDots：已暂停");
    View("暂停加待处理", ViewAfter("start", "hello", "state open paused pending=2"), IconBase.Normal, IconBadge.Paused, "OpenDots：已暂停，2 件待你处理");
    View("锁定", ViewAfter("start", "hello", "state locked"), IconBase.Normal, IconBadge.Locked, "OpenDots：已锁定，点开解锁");
    View("等确认搬家", ViewAfter("start", "hello", "state confirm_move"), IconBase.Normal, IconBadge.Question, "OpenDots：等你确认数据目录");
    View("搬家中", ViewAfter("start", "hello", "state moving"), IconBase.Gray, IconBadge.None, "OpenDots：正在搬数据目录");
    View("服务在关", ViewAfter("start", "hello", "state stopping"), IconBase.Gray, IconBadge.None, "OpenDots：正在退出");
    View("托盘在退出", ViewAfter("start", "hello", "state open", "quitc"), IconBase.Gray, IconBadge.None, "OpenDots：正在退出");
    View("等重启", ViewAfter("start", "hello", "state open", "exit 70"), IconBase.Gray, IconBadge.None, "OpenDots：正在启动");
    View("启动失败", ViewAfter("start", "exit 1"), IconBase.Error, IconBadge.Cross, "OpenDots：启动失败");
    View("版本不一致", ViewAfter("start", "hello2"), IconBase.Error, IconBadge.Cross, "OpenDots：启动失败");
    View("反复崩溃", ViewAfter("start", "exit 70", "exit 70", "exit 70", "exit 70"), IconBase.Gray, IconBadge.None, "OpenDots：正在启动");
    // 菜单
    TrayViewModel v = ViewAfter("start", "hello", "state locked");
    Eq("解锁 OpenDots…", v.OpenText, "锁定时的打开");
    True(v.OpenEnabled && v.PairEnabled && !v.PauseEnabled && !v.RestartEnabled, "锁定时的菜单");
    v = ViewAfter("start", "hello", "state open paused");
    Eq("继续", v.PauseText, "暂停时");
    True(v.PauseEnabled, "暂停时能点继续");
    v = ViewAfter("start", "exit 1");
    True(!v.OpenEnabled && !v.PairEnabled && !v.PauseEnabled && v.RestartEnabled, "停下时只能重新启动");
    v = ViewAfter("start");
    True(!v.OpenEnabled && !v.RestartEnabled, "还没 hello 时不能打开");
  }

  static void ViewTooltipLimit() {
    TrayViewModel v = ViewAfter("start", "hello", "state open paused pending=2147483647");
    True(v.Tooltip.Length <= TrayView.TooltipMax, "提示不超过 63：" + v.Tooltip.Length);
    Eq("ab", TrayView.Truncate("ab😀", 3), "不切开代理对");
    Eq("ab😀", TrayView.Truncate("ab😀", 4), "正好");
    string[] all = { "OpenDots：正在启动", "OpenDots：运行中，2147483647 件待你处理", "OpenDots：已锁定，点开解锁", "OpenDots：等你确认数据目录" };
    foreach (string s in all) True(s.Length <= 63, s);
  }

  static void Args() {
    TrayArgs a = TrayArgs.Parse(new string[0]);
    Eq("user", a.LaunchedBy, "默认");
    True(a.AutoOpen && !a.Quit, "默认自动打开");
    a = TrayArgs.Parse(new string[] { "--autostart" });
    Eq("autostart", a.LaunchedBy, "自启");
    True(!a.AutoOpen, "自启不打开");
    a = TrayArgs.Parse(new string[] { "--after-install" });
    Eq("install", a.LaunchedBy, "装完");
    True(a.AutoOpen, "装完照手动启动打开");
    a = TrayArgs.Parse(new string[] { "--after-upgrade" });
    Eq("install", a.LaunchedBy, "升级完");
    True(!a.AutoOpen, "升级完不开浏览器");
    a = TrayArgs.Parse(new string[] { "--quit" });
    True(a.Quit && a.QuitWaitSeconds == 60 && a.Error == null, "--quit 默认等 60 秒");
    a = TrayArgs.Parse(new string[] { "--quit", "--wait", "5" });
    True(a.Quit && a.QuitWaitSeconds == 5 && a.Error == null, "--wait 5");
    True(TrayArgs.Parse(new string[] { "--quit", "--wait" }).Error != null, "--wait 没有数");
    True(TrayArgs.Parse(new string[] { "--quit", "--wait", "-1" }).Error != null, "--wait 负数");
    True(TrayArgs.Parse(new string[] { "--quit", "--wait", "abc" }).Error != null, "--wait 不是数");
    True(TrayArgs.Parse(new string[] { "--quit", "--wait", "99999" }).Error != null, "--wait 太大");
    True(TrayArgs.Parse(new string[] { "--wait", "5" }).Error != null, "--wait 没有 --quit");
    True(!TrayArgs.Parse(new string[] { "--wait", "5" }).QuitMode, "单给 --wait 不是 --quit 模式（照旧：记日志、照常启动）");
    a = TrayArgs.Parse(new string[] { "--whatever", "x" });
    Eq(2, a.Ignored.Count, "不认识的忽略");
    // --only-self：只能和 --quit 一起用；单给它是 --quit 模式下的参数错（Program 以 2 结束，不起托盘）
    a = TrayArgs.Parse(new string[] { "--quit", "--only-self" });
    True(a.Quit && a.OnlySelf && a.QuitMode && a.Error == null && a.QuitWaitSeconds == 60, "--quit --only-self");
    a = TrayArgs.Parse(new string[] { "--only-self", "--wait", "7", "--quit" });
    True(a.Quit && a.OnlySelf && a.Error == null && a.QuitWaitSeconds == 7, "顺序随意");
    True(!TrayArgs.Parse(new string[] { "--quit" }).OnlySelf, "不带就不是");
    a = TrayArgs.Parse(new string[] { "--only-self" });
    True(a.OnlySelf && !a.Quit && a.QuitMode, "单给 --only-self 也走 --quit 模式");
    Eq("--only-self 只能和 --quit 一起用", a.Error, "单给 --only-self 是参数错");
    a = TrayArgs.Parse(new string[] { "--autostart", "--only-self" });
    True(a.QuitMode && a.Error != null, "--autostart --only-self：参数错，不起托盘");
    a = TrayArgs.Parse(new string[] { "--quit", "--only-self", "--wait", "abc" });
    True(a.QuitMode && a.Error != null && a.Error.Contains("--wait"), "--wait 不对照旧报");
    // --after-cancel：launchedBy install，不自动打开，不转给已有的托盘打开
    a = TrayArgs.Parse(new string[] { "--after-cancel" });
    True(a.AfterCancel && a.Error == null && !a.QuitMode, "--after-cancel");
    Eq("install", a.LaunchedBy, "--after-cancel 的 launchedBy");
    True(!a.AutoOpen && !a.SignalOpenToRunningTray, "--after-cancel 不开浏览器");
    True(!a.Autostart && !a.AfterInstall && !a.AfterUpgrade, "别的和手动启动一样");
    TrayInfo ci = a.ToTrayInfo("0.1.0", "C:\\x\\OpenDots.exe");
    True(ci.LaunchedBy == "install" && !ci.AutoOpen, "交给 TrayCore 的也是 install、不打开");
    // 和 --after-install、--after-upgrade、--autostart、--quit 互斥：参数错，当作没给 --after-cancel（不是 --quit 模式时照常启动）
    string[][] clashes = {
      new string[] { "--after-cancel", "--after-install" }, new string[] { "--after-upgrade", "--after-cancel" },
      new string[] { "--after-cancel", "--autostart" }, new string[] { "--quit", "--after-cancel" },
      new string[] { "--after-cancel", "--autostart", "--after-upgrade" },
    };
    foreach (string[] c in clashes) {
      TrayArgs t = TrayArgs.Parse(c);
      string what = string.Join(" ", c);
      True(t.Error != null && t.Error.StartsWith("--after-cancel 不能和 "), what + "：参数错（" + t.Error + "）");
      True(!t.AfterCancel, what + "：当作没给 --after-cancel");
    }
    a = TrayArgs.Parse(new string[] { "--after-cancel", "--after-install" });
    True(a.AfterInstall && a.AutoOpen && a.Error.Contains("--after-install"), "撞了 --after-install：照 --after-install 走");
    a = TrayArgs.Parse(new string[] { "--after-cancel", "--autostart" });
    Eq("autostart", a.LaunchedBy, "撞了 --autostart：照 --autostart 走");
    a = TrayArgs.Parse(new string[] { "--after-cancel", "--after-upgrade" });
    True(a.AfterUpgrade && !a.AutoOpen && a.Error.Contains("--after-upgrade"), "撞了 --after-upgrade：照 --after-upgrade 走");
    a = TrayArgs.Parse(new string[] { "--quit", "--after-cancel" });
    True(a.QuitMode && a.Error.Contains("--quit"), "撞了 --quit：--quit 模式的参数错（退出码 2）");
    a = TrayArgs.Parse(new string[] { "--after-cancel", "--after-cancel" });
    True(a.AfterCancel && a.Error == null, "给两遍不算撞");
    // Program：--quit 模式看 QuitMode，参数错以 2 结束，--only-self 交给 SingleInstance.Quit
    string program = Src("Program.cs");
    True(program.Contains("if (args.QuitMode) {") && !program.Contains("if (args.Quit) {"), "Program 看 QuitMode");
    True(After(program, "if (args.QuitMode) {", "if (args.Error != null) { log.Write(\"--quit 的参数不对：\" + args.Error); return 2; }", "SingleInstance.Quit(args.QuitWaitSeconds, args.OnlySelf, log.Write)"),
      "先查参数错（2），再带着 OnlySelf 去 Quit");
  }

  static void Layout() {
    Eq("abc", InstallLayout.QuoteArg("abc"), "不用引号");
    Eq("\"C:\\Program Files\\OpenDots\\app\\server.mjs\"", InstallLayout.QuoteArg("C:\\Program Files\\OpenDots\\app\\server.mjs"), "有空格");
    Eq("\"a\\\\\\\"b\"", InstallLayout.QuoteArg("a\\\"b"), "引号前的反斜杠");
    Eq("\"a b\\\\\"", InstallLayout.QuoteArg("a b\\"), "结尾的反斜杠");
    Eq("\"\"", InstallLayout.QuoteArg(""), "空的");
    char sep = Path.DirectorySeparatorChar;
    InstallLayout l = new InstallLayout(sep + "x" + sep + "张 三");
    True(l.NodeExe.EndsWith("node" + sep + "node.exe"), "node.exe");
    True(l.ServerMjs.EndsWith("app" + sep + "server.mjs"), "server.mjs");
    True(l.ServerArguments.StartsWith("\"") && l.ServerArguments.EndsWith("server.mjs\" --control-stdio"), "参数：" + l.ServerArguments);
  }

  static string TempDir() {
    string d = Path.Combine(Path.GetTempPath(), "opendots-tray-test-" + Process.GetCurrentProcess().Id + "-" + Guid.NewGuid().ToString("N").Substring(0, 8));
    Directory.CreateDirectory(d);
    return d;
  }

  static void CleanOld() {
    string root = TempDir();
    try {
      string node = Path.Combine(root, "node");
      Directory.CreateDirectory(node);
      string[] keep = { "node.exe", "node.exe.old-", "old-node.exe", "README.md" };
      string[] remove = { "node.exe.old-20261121T101500", "node.exe.OLD-1", "x.old-y" };
      foreach (string f in keep) File.WriteAllText(Path.Combine(node, f), "k");
      foreach (string f in remove) File.WriteAllText(Path.Combine(node, f), "r");
      File.SetAttributes(Path.Combine(node, "x.old-y"), FileAttributes.ReadOnly);
      Directory.CreateDirectory(Path.Combine(node, "dir.old-1"));                  // 目录不删
      Directory.CreateDirectory(Path.Combine(node, "node_modules"));
      File.WriteAllText(Path.Combine(Path.Combine(node, "node_modules"), "a.old-1"), "deep");   // 只看一层
      InstallLayout.CleanResult r = new InstallLayout(root).CleanOldNode();
      Eq(3, r.Deleted, "删了几个");
      Eq(0, r.Skipped.Count, "跳过几个");
      foreach (string f in keep) True(File.Exists(Path.Combine(node, f)), "留着 " + f);
      foreach (string f in remove) True(!File.Exists(Path.Combine(node, f)), "删了 " + f);
      True(Directory.Exists(Path.Combine(node, "dir.old-1")), "目录不删");
      True(File.Exists(Path.Combine(Path.Combine(node, "node_modules"), "a.old-1")), "不往下找");
      Eq(0, new InstallLayout(Path.Combine(root, "nope")).CleanOldNode().Deleted, "没有 node 目录");
      // 删不掉的（Windows 上是 MCP 桥开着的 node.exe）跳过、下次再试，只能在 Windows 上测（W9）
    } finally {
      Directory.Delete(root, true);
    }
  }

  static void LogRotate() {
    string root = TempDir();
    try {
      string path = Path.Combine(Path.Combine(root, "OpenDots"), "tray.log");
      TrayLog log = new TrayLog(path, 300);
      for (int i = 0; i < 20; i++) log.Write("第 " + i + " 行\n注入\r换行");
      True(!log.LastWriteFailed, "写成功");
      True(File.Exists(path) && File.Exists(path + ".1"), "滚动了一份");
      True(!File.Exists(path + ".2"), "只留一份");
      True(new FileInfo(path).Length <= 300 && new FileInfo(path + ".1").Length <= 300, "都不超过上限");
      string[] lines = File.ReadAllLines(path, Encoding.UTF8);
      foreach (string l in lines) True(l.Contains(" 行 ⏎ ") || l.Contains("行 注入 换行"), "一条一行：" + l);
      True(lines[lines.Length - 1].Contains("第 19 行"), "最后一条在新文件里");
      byte[] head = File.ReadAllBytes(path);
      True(!(head.Length >= 3 && head[0] == 0xEF && head[1] == 0xBB && head[2] == 0xBF), "不带 BOM");
      True(TrayLog.DefaultPath().EndsWith(Path.Combine("OpenDots", "tray.log")), "默认位置");
    } finally {
      Directory.Delete(root, true);
    }
  }

  static void Icons() {
    foreach (int size in IconArt.TraySizes) {
      foreach (IconBase b in new IconBase[] { IconBase.Normal, IconBase.Gray, IconBase.Error }) {
        foreach (IconBadge badge in (IconBadge[])Enum.GetValues(typeof(IconBadge))) {
          foreach (bool dark in new bool[] { false, true }) {
            uint[] px = IconArt.Render(size, b, badge, dark);
            Eq(size * size, px.Length, "像素数");
            int opaque = 0;
            foreach (uint p in px) if ((p >> 24) > 0) opaque++;
            True(opaque > size * size / 5 && opaque < size * size, size + " " + b + " " + badge + " 有图有透明");
            uint[] again = IconArt.Render(size, b, badge, dark);
            for (int i = 0; i < px.Length; i++) if (px[i] != again[i]) throw new Exception("画两次不一样");
          }
        }
      }
    }
    // 角标那块颜色不一样；深浅色只影响灰色
    uint[] plain = IconArt.Render(32, IconBase.Normal, IconBadge.None, false);
    uint[] paused = IconArt.Render(32, IconBase.Normal, IconBadge.Paused, false);
    int k = (int)(0.72 * 32) * 32 + (int)(0.72 * 32) - 4;
    True(plain[k] != paused[k], "角标改了右下");
    uint[] grayLight = IconArt.Render(16, IconBase.Gray, IconBadge.None, false);
    uint[] grayDark = IconArt.Render(16, IconBase.Gray, IconBadge.None, true);
    uint[] normLight = IconArt.Render(16, IconBase.Normal, IconBadge.None, false);
    uint[] normDark = IconArt.Render(16, IconBase.Normal, IconBadge.None, true);
    bool grayDiffers = false, normSame = true;
    for (int i = 0; i < 256; i++) { if (grayLight[i] != grayDark[i]) grayDiffers = true; if (normLight[i] != normDark[i]) normSame = false; }
    True(grayDiffers && normSame, "深浅色只影响灰色");
    Throws(delegate { IconArt.Render(4, IconBase.Normal, IconBadge.None, false); }, "太小");
  }

  static void IcoFormat() {
    byte[] ico = IconArt.Ico(IconArt.TraySizes, IconBase.Normal, IconBadge.Locked, false);
    Eq(0, BitConverter.ToUInt16(ico, 0), "reserved");
    Eq(1, BitConverter.ToUInt16(ico, 2), "type 是图标");
    Eq(IconArt.TraySizes.Length, BitConverter.ToUInt16(ico, 4), "张数");
    int expectOffset = 6 + 16 * IconArt.TraySizes.Length;
    for (int i = 0; i < IconArt.TraySizes.Length; i++) {
      int e = 6 + 16 * i, size = IconArt.TraySizes[i];
      Eq(size, (int)ico[e], "宽");
      Eq(size, (int)ico[e + 1], "高");
      Eq(32, BitConverter.ToUInt16(ico, e + 6), "32 位");
      int bytes = BitConverter.ToInt32(ico, e + 8), off = BitConverter.ToInt32(ico, e + 12);
      Eq(expectOffset, off, "偏移");
      Eq(40 + size * size * 4 + ((size + 31) / 32) * 4 * size, bytes, "字节数");
      Eq(40, BitConverter.ToInt32(ico, off), "BITMAPINFOHEADER");
      Eq(size * 2, BitConverter.ToInt32(ico, off + 8), "高度写两倍");
      expectOffset += bytes;
    }
    Eq(expectOffset, ico.Length, "总长");
  }

  // ---------- D2：自启的注册表、first-run.json、气泡、菜单"登录时启动" ----------

  /// <summary>
  /// 内存里的注册表（只给单测用；mono 上绝不碰真的注册表，它会写到 ~/.mono）。键 → 值名 → 值，
  /// 除了托盘碰的两个值，还放了别的值、别的键当哨兵，动作做完对一遍没被碰过。Writes 记下每一次写（含删）。
  /// </summary>
  sealed class FakeReg : IAutostartRegistry {
    public const string RunPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
    public const string ApprovedPath = @"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
    public const string Name = "OpenDots";
    public readonly SortedDictionary<string, SortedDictionary<string, RegRead>> Keys =
      new SortedDictionary<string, SortedDictionary<string, RegRead>>(StringComparer.Ordinal);
    public readonly List<string> Writes = new List<string>();
    public Exception ThrowOnRead, ThrowOnWrite;

    static string PathOf(AutostartKey k) { return k == AutostartKey.Run ? RunPath : ApprovedPath; }

    public FakeReg Key(string path) {
      if (!Keys.ContainsKey(path)) Keys[path] = new SortedDictionary<string, RegRead>(StringComparer.Ordinal);
      return this;
    }
    public FakeReg Set(string path, string name, RegRead v) { Key(path); Keys[path][name] = v; return this; }
    /// <summary>典型的一台机器：两个键都在，各有一个别的值；别的键里也有叫 OpenDots 的值（都不该碰）。</summary>
    public static FakeReg Typical() {
      return new FakeReg().Set(RunPath, "OneDrive", Sz("\"C:\\Users\\张 三\\OneDrive.exe\" /background"))
        .Set(ApprovedPath, "OneDrive", Bin(3, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8))
        .Set(@"Software\Microsoft\Windows\CurrentVersion\RunOnce", Name, Sz("C:\\x.exe"))
        .Set(@"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\StartupFolder", Name, Bin(3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0));
    }

    public static RegRead Sz(string s) { RegRead r = new RegRead(); r.Kind = RegKind.String; r.Text = s; return r; }
    public static RegRead Expand(string s) { RegRead r = new RegRead(); r.Kind = RegKind.ExpandString; r.Text = s; return r; }
    public static RegRead Bin(params int[] b) {
      RegRead r = new RegRead();
      r.Kind = RegKind.Binary;
      r.Bytes = new byte[b.Length];
      for (int i = 0; i < b.Length; i++) r.Bytes[i] = (byte)b[i];
      return r;
    }
    public static RegRead Dword() { RegRead r = new RegRead(); r.Kind = RegKind.Other; return r; }

    public RegRead Read(AutostartKey key) {
      if (ThrowOnRead != null) throw ThrowOnRead;
      SortedDictionary<string, RegRead> k;
      RegRead v;
      if (!Keys.TryGetValue(PathOf(key), out k) || !k.TryGetValue(Name, out v)) return RegRead.Missing;
      RegRead c = new RegRead();
      c.Kind = v.Kind;
      c.Text = v.Text;
      c.Bytes = v.Bytes == null ? null : (byte[])v.Bytes.Clone();
      return c;
    }
    public bool KeyExists(AutostartKey key) {
      if (ThrowOnRead != null) throw ThrowOnRead;
      return Keys.ContainsKey(PathOf(key));
    }
    public void WriteRun(string command) {
      if (ThrowOnWrite != null) throw ThrowOnWrite;
      Writes.Add("WriteRun");
      Set(RunPath, Name, Sz(command));
    }
    public bool WriteApproved(byte[] data) {
      if (ThrowOnWrite != null) throw ThrowOnWrite;
      Writes.Add("WriteApproved");
      if (!Keys.ContainsKey(ApprovedPath)) return false;
      RegRead r = new RegRead();
      r.Kind = RegKind.Binary;
      r.Bytes = (byte[])data.Clone();
      Keys[ApprovedPath][Name] = r;
      return true;
    }
    public void Delete(AutostartKey key) {
      if (ThrowOnWrite != null) throw ThrowOnWrite;
      Writes.Add("Delete:" + key);
      SortedDictionary<string, RegRead> k;
      if (Keys.TryGetValue(PathOf(key), out k)) k.Remove(Name);
    }

    static string Show(RegRead v) {
      switch (v.Kind) {
        case RegKind.String: return "sz:" + v.Text;
        case RegKind.ExpandString: return "expand:" + v.Text;
        case RegKind.Binary: return "bin:" + Autostart.Hex(v.Bytes);
      }
      return v.Kind.ToString();
    }
    /// <summary>两个值的样子："Run 的值 | StartupApproved 的值"，没有值写 -，键不在写 (没有键)。</summary>
    public string Mine() { return ValueAt(RunPath) + " | " + ValueAt(ApprovedPath); }
    string ValueAt(string path) {
      SortedDictionary<string, RegRead> k;
      if (!Keys.TryGetValue(path, out k)) return "(没有键)";
      RegRead v;
      return k.TryGetValue(Name, out v) ? Show(v) : "-";
    }
    /// <summary>除了那两个值以外的所有键和值。</summary>
    public string Others() {
      StringBuilder sb = new StringBuilder();
      foreach (KeyValuePair<string, SortedDictionary<string, RegRead>> k in Keys) {
        sb.Append('[').Append(k.Key).Append(']');
        foreach (KeyValuePair<string, RegRead> v in k.Value) {
          if (v.Key == Name && (k.Key == RunPath || k.Key == ApprovedPath)) continue;
          sb.Append(' ').Append(v.Key).Append('=').Append(Show(v.Value));
        }
        sb.Append('\n');
      }
      return sb.ToString();
    }
  }

  const string Self = "\"" + SimExe + "\" --autostart";
  const string Enabled12 = "020000000000000000000000";
  const string Disabled12 = "030000000a0b0c0d0e0f1011";

  /// <summary>单测里的网络盘：N: 是映射的网络盘，别的是本地盘。</summary>
  static bool FakeNetworkDrive(char d) { return d == 'N' || d == 'n'; }

  static Autostart AutostartOn(FakeReg reg, string exe, Func<string, bool> exists) {
    return new Autostart(reg, exe, exists, delegate(string s) { return s.Replace("%LOCALAPPDATA%", "C:\\Users\\张 三\\AppData\\Local"); }, FakeNetworkDrive);
  }

  static Autostart AutostartOn(FakeReg reg) { return AutostartOn(reg, SimExe, delegate(string p) { return false; }); }

  static byte[] Cat(params byte[][] parts) {
    List<byte> o = new List<byte>();
    foreach (byte[] p in parts) o.AddRange(p);
    return o.ToArray();
  }

  static void Seed(FakeReg reg, string path, string v) {
    if (v == "nokey") { reg.Keys.Remove(path); return; }
    reg.Key(path);
    if (v == "-") return;
    if (v.StartsWith("sz:")) reg.Set(path, FakeReg.Name, FakeReg.Sz(v.Substring(3)));
    else if (v.StartsWith("expand:")) reg.Set(path, FakeReg.Name, FakeReg.Expand(v.Substring(7)));
    else if (v.StartsWith("bin:")) {
      string h = v.Substring(4);
      int[] b = new int[h.Length / 2];
      for (int i = 0; i < b.Length; i++) b[i] = Convert.ToInt32(h.Substring(i * 2, 2), 16);
      reg.Set(path, FakeReg.Name, FakeReg.Bin(b));
    } else throw new Exception("不认识的种子 " + v);
  }

  static void AutostartActions() {
    // 每行：起始的 Run 值 | 起始的 StartupApproved 值（nokey 是键不在）| 动作 | 成没成 | 做完的样子
    string[][] cases = {
      new string[] { "-", "-", "enable", "ok", "sz:" + Self + " | -" },
      new string[] { "sz:C:\\旧\\OpenDots.exe", "bin:" + Disabled12, "enable", "ok", "sz:" + Self + " | -" },
      new string[] { "-", "nokey", "enable", "ok", "sz:" + Self + " | (没有键)" },
      new string[] { "sz:" + Self, "bin:" + Disabled12, "disable", "ok", "- | -" },
      new string[] { "-", "-", "disable", "ok", "- | -" },
      new string[] { "-", "nokey", "disable", "ok", "- | (没有键)" },
      new string[] { "sz:" + Self, "bin:" + Disabled12, "reenable", "ok", "sz:" + Self + " | bin:" + Enabled12 },
      new string[] { "sz:" + Self, "-", "reenable", "ok", "sz:" + Self + " | bin:" + Enabled12 },
      new string[] { "sz:" + Self, "nokey", "reenable", "fail", "sz:" + Self + " | (没有键)" },
      new string[] { "sz:\"D:\\别的\\OpenDots.exe\" --autostart", "bin:" + Disabled12, "repoint", "ok", "sz:" + Self + " | bin:" + Disabled12 },
      new string[] { "expand:%LOCALAPPDATA%\\x.exe", "-", "repoint", "ok", "sz:" + Self + " | -" },
      new string[] { "sz:" + Self, "bin:" + Disabled12, "bogus", "fail", "sz:" + Self + " | bin:" + Disabled12 },
    };
    foreach (string[] c in cases) {
      FakeReg reg = FakeReg.Typical();
      Seed(reg, FakeReg.RunPath, c[0]);
      Seed(reg, FakeReg.ApprovedPath, c[1]);
      string others = reg.Others();
      AutostartResult r = AutostartOn(reg).Apply(c[2]);
      string what = c[2] + "（起始 " + c[0] + " | " + c[1] + "）";
      Eq(c[3], r.Ok ? "ok" : "fail", what + "：成没成");
      Eq(c[4], reg.Mine(), what + "：做完的样子");
      Eq(others, reg.Others(), what + "：别的值、别的键没动");
      True(r.Ok ? r.Error == null : !string.IsNullOrEmpty(r.Error), what + "：error");
      True(r.Log != null && r.Log.Contains(c[2]), what + "：日志");
    }
    // reenable 键不在：不建键，原因写明，一次都没写
    FakeReg nokey = new FakeReg().Set(FakeReg.RunPath, FakeReg.Name, FakeReg.Sz(Self));
    AutostartResult rr = AutostartOn(nokey).Apply("reenable");
    True(!rr.Ok && rr.Error.Contains("不存在"), "reenable 键不在：" + rr.Error);
    True(!nokey.Keys.ContainsKey(FakeReg.ApprovedPath), "reenable 不建 StartupApproved\\Run 键");
    Eq("", string.Join(",", nokey.Writes.ToArray()), "reenable 键不在：一次都没写");
    // 写的顺序：enable 先写 Run 再删 StartupApproved；disable 两个都删；repoint 只写 Run
    FakeReg order = FakeReg.Typical();
    AutostartOn(order).Apply("enable");
    Eq("WriteRun,Delete:StartupApproved", string.Join(",", order.Writes.ToArray()), "enable 的顺序");
    order.Writes.Clear();
    AutostartOn(order).Apply("disable");
    Eq("Delete:Run,Delete:StartupApproved", string.Join(",", order.Writes.ToArray()), "disable");
    order.Writes.Clear();
    AutostartOn(order).Apply("repoint");
    Eq("WriteRun", string.Join(",", order.Writes.ToArray()), "repoint 只写 Run");
    Eq(Enabled12, Autostart.Hex(Autostart.EnabledApproved), "02 加 11 个 0");
  }

  static void AutostartTooLong() {
    // selfCommand = "<exe>" --autostart，比 exe 的路径多 14 个字符
    string exe260 = "C:\\" + new string('a', 246 - 3 - 4) + ".exe";
    Eq(260, Autostart.SelfCommandFor(exe260).Length, "造出 260 个字符的命令");
    string exe261 = "C:\\" + new string('a', 247 - 3 - 4) + ".exe";
    Eq(261, Autostart.SelfCommandFor(exe261).Length, "造出 261 个字符的命令");
    foreach (string action in new string[] { "enable", "repoint" }) {
      FakeReg ok = FakeReg.Typical();
      True(AutostartOn(ok, exe260, null).Apply(action).Ok, action + "：正好 260 个字符能写");
      Eq("\"" + exe260 + "\" --autostart", ok.Keys[FakeReg.RunPath][FakeReg.Name].Text, action + "：写进去的是自己的命令");
      FakeReg reg = FakeReg.Typical();
      Seed(reg, FakeReg.RunPath, "sz:C:\\旧\\OpenDots.exe");
      Seed(reg, FakeReg.ApprovedPath, "bin:" + Disabled12);
      string before = reg.Mine(), others = reg.Others();
      AutostartResult r = AutostartOn(reg, exe261, null).Apply(action);
      True(!r.Ok, action + "：261 个字符拒绝");
      True(r.Error.Contains("261") && r.Error.Contains("260"), action + "：原因写明长度和上限：" + r.Error);
      Eq(before, reg.Mine(), action + "：拒绝时什么都没动");
      Eq(others, reg.Others(), action + "：别的也没动");
      Eq(0, reg.Writes.Count, action + "：一次都没写");
    }
    // 不写 Run 的两个动作不受长度限制
    FakeReg d = FakeReg.Typical();
    Seed(d, FakeReg.RunPath, "sz:x");
    True(AutostartOn(d, exe261, null).Apply("disable").Ok, "disable 不看长度");
    True(AutostartOn(d, exe261, null).Apply("reenable").Ok, "reenable 不看长度");
  }

  static void AutostartFactsTable() {
    Func<string, bool> exists = delegate(string p) { return p == SimExe || p == "C:\\Users\\张 三\\AppData\\Local\\OpenDots\\OpenDots.exe"; };
    // 每行：Run 的值 | StartupApproved 的值 | runValue | approved | targetExists
    string[][] cases = {
      new string[] { "-", "-", null, null, "false" },
      new string[] { "sz:" + Self, "-", Self, null, "true" },
      new string[] { "sz:" + Self, "bin:" + Disabled12, Self, Disabled12, "true" },
      new string[] { "sz:\"D:\\不在\\OpenDots.exe\" --autostart", "nokey", "\"D:\\不在\\OpenDots.exe\" --autostart", null, "false" },
      new string[] { "sz:", "-", "", null, "true" },                                          // 空的：取不出路径，查不了，当作在
      new string[] { "sz:\"\\\\nas\\共享\\OpenDots.exe\" --autostart", "-", "\"\\\\nas\\共享\\OpenDots.exe\" --autostart", null, "true" },   // UNC：不查
      new string[] { "sz:\"N:\\OpenDots\\OpenDots.exe\" --autostart", "-", "\"N:\\OpenDots\\OpenDots.exe\" --autostart", null, "true" },     // 网络盘：不查
      // REG_EXPAND_SZ：原文照报，查在不在时展开
      new string[] { "expand:\"%LOCALAPPDATA%\\OpenDots\\OpenDots.exe\" --autostart", "-", "\"%LOCALAPPDATA%\\OpenDots\\OpenDots.exe\" --autostart", null, "true" },
      // 十六进制小写、不带分隔符；全 0、空的也原样报（算不算启用是服务的事）
      new string[] { "sz:" + Self, "bin:ABCDEF000000000000000000", Self, "abcdef000000000000000000", "true" },
      new string[] { "sz:" + Self, "bin:", Self, "", "true" },
    };
    foreach (string[] c in cases) {
      FakeReg reg = FakeReg.Typical();
      Seed(reg, FakeReg.RunPath, c[0]);
      Seed(reg, FakeReg.ApprovedPath, c[1]);
      string error;
      AutostartFacts f = AutostartOn(reg, SimExe, exists).Query(out error);
      string what = "facts（" + c[0] + " | " + c[1] + "）";
      True(f != null && error == null, what + "：读得出来");
      Eq(c[2], f.RunValue, what + "：runValue");
      Eq(c[3], f.Approved, what + "：approved");
      Eq(c[4], f.TargetExists ? "true" : "false", what + "：targetExists");
      Eq(Self, f.SelfCommand, what + "：selfCommand");
      Eq(0, reg.Writes.Count, what + "：查不写");
    }
    // 不是字符串的 Run 值（REG_BINARY、REG_DWORD）报 null；不是 REG_BINARY 的 StartupApproved 值报 null
    FakeReg odd = FakeReg.Typical().Set(FakeReg.RunPath, FakeReg.Name, FakeReg.Bin(1, 2)).Set(FakeReg.ApprovedPath, FakeReg.Name, FakeReg.Sz("03"));
    string err;
    AutostartFacts o = AutostartOn(odd, SimExe, exists).Query(out err);
    True(o.RunValue == null && o.Approved == null && !o.TargetExists, "类型不对的值都报 null");
    odd.Set(FakeReg.RunPath, FakeReg.Name, FakeReg.Dword()).Set(FakeReg.ApprovedPath, FakeReg.Name, FakeReg.Dword());
    o = AutostartOn(odd, SimExe, exists).Query(out err);
    True(o.RunValue == null && o.Approved == null, "REG_DWORD 也报 null");
    // 读不了：Query 返回 null 和原因（TrayCore 据此不回 facts）
    FakeReg locked = FakeReg.Typical();
    locked.ThrowOnRead = new System.Security.SecurityException("不允许所请求的注册表访问权");
    o = AutostartOn(locked).Query(out err);
    True(o == null && err.Contains("SecurityException") && err.Contains("注册表访问权"), "读不了：" + err);
    // 写不了：安全、权限、IO（还有别的）异常都接住，回 ok:false 带类型和原因
    Exception[] boom = { new System.Security.SecurityException("安全"), new UnauthorizedAccessException("拒绝访问"), new IOException("磁盘"), new InvalidOperationException("别的") };
    foreach (Exception ex in boom) {
      foreach (string action in new string[] { "enable", "disable", "reenable", "repoint" }) {
        FakeReg w = FakeReg.Typical();
        w.ThrowOnWrite = ex;
        AutostartResult r = AutostartOn(w).Apply(action);
        True(!r.Ok && r.Error.Contains(ex.GetType().Name) && r.Error.Contains(ex.Message), action + " 遇到 " + ex.GetType().Name + "：" + r.Error);
      }
      FakeReg rd = FakeReg.Typical();
      rd.ThrowOnRead = ex;
      True(!AutostartOn(rd).Apply("reenable").Ok, "reenable 查键时出错也接住：" + ex.GetType().Name);
    }
  }

  static void AutostartTargetPath() {
    // 每行：Run 的值 → 要查的本地路径（null 是取不出、不是本地盘符的路径：查不了）
    string[][] cases = {
      new string[] { "\"C:\\Program Files\\OpenDots\\OpenDots.exe\" --autostart", "C:\\Program Files\\OpenDots\\OpenDots.exe" },
      new string[] { "  \"C:\\张 三\\OpenDots.exe\"", "C:\\张 三\\OpenDots.exe" },
      new string[] { "\"C:\\a b\\OpenDots.exe", null },                                           // 引号没配对
      new string[] { "\"\" --autostart", null },
      new string[] { "C:\\Program Files\\OpenDots\\OpenDots.exe --autostart", "C:\\Program Files\\OpenDots\\OpenDots.exe" },   // 不带引号：到 .exe 为止
      new string[] { "C:\\a.exe.bak\\OpenDots.EXE --autostart", "C:\\a.exe.bak\\OpenDots.EXE" },   // .exe 后面不是空白的不算
      new string[] { "C:\\tools\\run --autostart", "C:\\tools\\run" },                                // 没有 .exe：取第一个空白之前的
      new string[] { "c:/x/OpenDots.exe", "c:/x/OpenDots.exe" },
      new string[] { "\\\\?\\C:\\OpenDots\\OpenDots.exe --autostart", "C:\\OpenDots\\OpenDots.exe" },   // \\?\ 去掉前缀照本地算
      new string[] { "\"\\\\?\\D:\\张 三\\OpenDots.exe\" --autostart", "D:\\张 三\\OpenDots.exe" },
      new string[] { "OpenDots.exe --autostart", null },                                              // 相对路径
      new string[] { "\\OpenDots\\OpenDots.exe", null },
      new string[] { "\\\\server\\share\\OpenDots.exe", null },                                       // UNC：不是本地盘符的路径
      new string[] { "\"\\\\server\\share\\OpenDots.exe\" --autostart", null },
      new string[] { "//server/share/OpenDots.exe", null },
      new string[] { "\\\\?\\UNC\\server\\share\\OpenDots.exe", null },
      new string[] { "\\\\.\\C:\\OpenDots.exe", null },
      new string[] { "\\\\?\\Volume{0b1c2d3e-0000-0000-0000-000000000000}\\OpenDots.exe", null },
      new string[] { "C:OpenDots.exe", null },                                                        // 盘符后面不是 \
      new string[] { "\"C:\\a|b\\OpenDots.exe\"", null },
      new string[] { "\"C:\\a\\OpenDots.exe:流\"", null },
      new string[] { "C:\\a\\*.exe", null },
      new string[] { "\"C:\\a\\Open\u0001Dots.exe\"", null },
      new string[] { "", null },
      new string[] { "   ", null },
      new string[] { "1:\\x.exe", null },
    };
    foreach (string[] c in cases) Eq(c[1], Autostart.ExtractExePath(c[0]), "取路径：" + c[0]);
    Eq(null, Autostart.ExtractExePath(null), "null");
    // targetExists：只拿取出来的本地路径去查。查不了的（取不出、不是本地盘符的路径、太长、查的时候出错、没给查的函数）一律当作在，不抛
    List<string> asked = new List<string>();
    Func<string, bool> rec = delegate(string p) { asked.Add(p); return false; };
    Func<char, bool> local = delegate(char d) { return false; };
    True(!Autostart.TargetExists("\"C:\\x\\OpenDots.exe\" --autostart", rec, local), "本地盘、说没有：false");
    Eq("C:\\x\\OpenDots.exe", string.Join("|", asked.ToArray()), "查的是取出来的路径");
    asked.Clear();
    True(Autostart.TargetExists("\"C:\\x\\OpenDots.exe\" --autostart", delegate(string p) { return true; }, local), "本地盘、说有：true");
    foreach (string[] c in cases) if (c[1] == null) True(Autostart.TargetExists(c[0], rec, local), "查不了的当作在：" + c[0]);
    True(!Autostart.TargetExists(null, rec, local), "Run 里没有值：false（没什么可查的）");
    Eq(259, Autostart.MaxCheckedPathChars, "能查的路径最长 259 个字符（MAX_PATH 260 含结尾的 0）");
    True(Autostart.TargetExists("C:\\" + new string('a', 40000) + ".exe", rec, local), "超过 32767 个字符：查不了");
    True(Autostart.TargetExists("C:\\" + new string('a', Autostart.MaxCheckedPathChars - 6) + ".exe", rec, local), "超过 259 个字符：不去查（没开长路径时 File.Exists 一律说没有）");
    Eq(0, asked.Count, "查不了的根本不去查");
    True(!Autostart.TargetExists("C:\\" + new string('a', Autostart.MaxCheckedPathChars - 7) + ".exe", rec, local), "正好 259 个字符照查");
    Eq(1, asked.Count, "259 个字符的查了");
    True(Autostart.TargetExists("C:\\x.exe", delegate(string p) { throw new ArgumentException("路径中具有非法字符"); }, local), "查的时候抛异常：当作在");
    True(Autostart.TargetExists("C:\\x.exe", delegate(string p) { throw new IOException("网络名不再可用"); }, local), "IO 出错：当作在");
    True(Autostart.TargetExists("C:\\x.exe", null, local), "没给查的函数：当作在");
    True(Autostart.TargetExists("C:\\x.exe", rec, null), "没给查盘符的函数：当作在");
    True(Autostart.TargetExists("C:\\x.exe", rec, delegate(char d) { throw new ArgumentException("盘符不对"); }), "查盘符出错：当作在");
  }

  // 审查 R1、Fr3：查不了的路径报"在"，服务判成 other_copy、不自动改；只有本地盘符的路径、File.Exists 说没有，才报 false（服务判成 moved）
  static void ReviewTargetUnknown() {
    List<string> asked = new List<string>();
    Func<string, bool> none = delegate(string p) { asked.Add(p); return false; };            // 本地盘上什么都没有
    Func<string, bool> all = delegate(string p) { asked.Add(p); return true; };
    Func<char, bool> net = FakeNetworkDrive;                                                    // N: 是网络盘
    // UNC、\\?\UNC\、\\.\：不查，报在
    True(Autostart.TargetExists("\"\\\\nas\\共享\\OpenDots\\OpenDots.exe\" --autostart", none, net), "UNC");
    True(Autostart.TargetExists("\"\\\\?\\UNC\\nas\\共享\\OpenDots.exe\" --autostart", none, net), "\\\\?\\UNC\\");
    True(Autostart.TargetExists("\\\\.\\pipe\\OpenDots.exe --autostart", none, net), "\\\\.\\");
    Eq(0, asked.Count, "UNC 这几种一次都没去查");
    // \\?\C:\：去掉前缀照本地查，在和不在各一个
    True(Autostart.TargetExists("\"\\\\?\\C:\\OpenDots\\OpenDots.exe\" --autostart", all, net), "\\\\?\\C: 在");
    True(!Autostart.TargetExists("\"\\\\?\\C:\\OpenDots\\OpenDots.exe\" --autostart", none, net), "\\\\?\\C: 不在");
    Eq("C:\\OpenDots\\OpenDots.exe|C:\\OpenDots\\OpenDots.exe", string.Join("|", asked.ToArray()), "查的是去掉前缀的");
    asked.Clear();
    // 网络盘：不查（断开时 File.Exists 会卡住界面线程），报在；盘符大小写都认
    True(Autostart.TargetExists("\"N:\\OpenDots\\OpenDots.exe\" --autostart", none, net), "网络盘");
    True(Autostart.TargetExists("n:\\OpenDots\\OpenDots.exe --autostart", none, net), "网络盘（小写盘符）");
    True(Autostart.TargetExists("\"\\\\?\\N:\\OpenDots\\OpenDots.exe\"", none, net), "\\\\?\\ 加网络盘");
    Eq(0, asked.Count, "网络盘没去查");
    List<char> drives = new List<char>();
    Autostart.TargetExists("\"D:\\x\\OpenDots.exe\"", none, delegate(char d) { drives.Add(d); return false; });
    Eq("D", new string(drives.ToArray()), "问的是 Run 里那个盘符");
    asked.Clear();
    // 本地盘、不在：false（这是唯一报 false 的情形）
    True(!Autostart.TargetExists("\"D:\\挪走了\\OpenDots.exe\" --autostart", none, net), "本地盘不在");
    Eq(1, asked.Count, "本地盘查了一次");
    // 经 Query：UNC 的那份报在（服务据此判成 other_copy），本地不在的报 false（moved）
    FakeReg reg = FakeReg.Typical();
    Seed(reg, FakeReg.RunPath, "sz:\"\\\\nas\\共享\\OpenDots.exe\" --autostart");
    string err;
    Autostart a = new Autostart(reg, SimExe, none, delegate(string s) { return s; }, net);
    True(a.Query(out err).TargetExists, "Query：UNC 报在");
    Seed(reg, FakeReg.RunPath, "expand:\"%NAS%\\OpenDots.exe\" --autostart");
    True(new Autostart(reg, SimExe, none, delegate(string s) { return s.Replace("%NAS%", "\\\\nas\\共享"); }, net).Query(out err).TargetExists, "Query：展开以后是 UNC，报在");
    Seed(reg, FakeReg.RunPath, "sz:\"D:\\挪走了\\OpenDots.exe\" --autostart");
    True(!a.Query(out err).TargetExists, "Query：本地不在报 false");
    // 源文件：TrayApp 给的查盘符函数看的是 DriveType.Network
    string app = Src("TrayApp.cs");
    True(app.Contains("File.Exists, Environment.ExpandEnvironmentVariables, IsNetworkDrive)"), "TrayApp 把查盘符的函数传进去");
    True(app.Contains("return new DriveInfo(letter.ToString()).DriveType == DriveType.Network;"), "网络盘看 DriveType.Network");
  }

  /// <summary>内存里的两份 Path（系统的、你的）。</summary>
  sealed class FakeEnvReg : IEnvironmentRegistry {
    public RegRead Machine = RegRead.Missing, User = RegRead.Missing;
    public Exception Throw;
    public int Calls;
    public RegRead ReadPath(EnvScope scope) {
      Calls++;
      if (Throw != null) throw Throw;
      return scope == EnvScope.Machine ? Machine : User;
    }
    public static RegRead Sz(string s) { RegRead r = new RegRead(); r.Kind = RegKind.String; r.Text = s; return r; }
    public static RegRead Expand(string s) { RegRead r = new RegRead(); r.Kind = RegKind.ExpandString; r.Text = s; return r; }
  }

  static string Refresh(string current, FakeEnvReg reg, List<string> logs) {
    return PathRefresh.Compute(current, reg, delegate(string s) { return s.Replace("%SystemRoot%", "C:\\WINDOWS").Replace("%USERPROFILE%", "C:\\Users\\张 三"); }, logs.Add);
  }

  // 审查（5.7、7.3 第 4 步）：装完 Git 再点"重试"，服务要拿到注册表里新加的 PATH
  static void ReviewPathRefresh() {
    const string Cur = "C:\\WINDOWS\\system32;C:\\WINDOWS;C:\\Users\\张 三\\AppData\\Local\\Microsoft\\WindowsApps";
    List<string> logs = new List<string>();
    // 追加：系统的先、你的后；当前的项和顺序不动
    FakeEnvReg reg = new FakeEnvReg();
    reg.Machine = FakeEnvReg.Expand("%SystemRoot%\\system32;%SystemRoot%;C:\\Program Files\\Git\\cmd");
    reg.User = FakeEnvReg.Expand("%USERPROFILE%\\AppData\\Local\\Microsoft\\WindowsApps;%USERPROFILE%\\bin");
    Eq(Cur + ";C:\\Program Files\\Git\\cmd;C:\\Users\\张 三\\bin", Refresh(Cur, reg, logs), "追加注册表里新加的两项");
    True(logs.Count == 1 && logs[0].Contains("2 项") && logs[0].Contains("C:\\Program Files\\Git\\cmd"), "记一行：" + string.Join("|", logs.ToArray()));
    // 去重：不分大小写、去掉末尾的 \、去掉头尾空白；空项跳过；当前 PATH 里重复的、末尾带 ; 的照原样
    logs.Clear();
    reg.Machine = FakeEnvReg.Sz("c:\\windows\\SYSTEM32\\; C:\\Windows ;;;");
    reg.User = FakeEnvReg.Sz("C:\\WINDOWS\\system32");
    string same = Cur + ";C:\\WINDOWS;";
    True(object.ReferenceEquals(same, Refresh(same, reg, logs)), "没有要加的：原样返回（同一个字符串）");
    Eq(0, logs.Count, "没有要加的不记日志");
    reg.Machine = FakeEnvReg.Sz(";;C:\\Git\\cmd\\;;c:\\git\\CMD; ;");
    reg.User = FakeEnvReg.Sz("C:\\GIT\\cmd");
    Eq(Cur + ";C:\\WINDOWS;C:\\Git\\cmd\\", Refresh(Cur + ";C:\\WINDOWS;", reg, logs), "注册表里自己重复的只加一次，末尾已有 ; 不再加");
    // REG_SZ 不展开，REG_EXPAND_SZ 展开
    logs.Clear();
    reg.Machine = FakeEnvReg.Sz("%SystemRoot%\\x");
    reg.User = FakeEnvReg.Expand("%SystemRoot%\\y");
    Eq("A;%SystemRoot%\\x;C:\\WINDOWS\\y", Refresh("A", reg, logs), "REG_SZ 照原文、REG_EXPAND_SZ 展开");
    // 两份都没有：原样，不记日志
    logs.Clear();
    Eq(Cur, Refresh(Cur, new FakeEnvReg(), logs), "都没有");
    Eq(0, logs.Count, "都没有不记日志");
    // 当前没有 PATH：只有注册表里的
    reg.Machine = FakeEnvReg.Sz("C:\\a;C:\\b");
    reg.User = RegRead.Missing;
    Eq("C:\\a;C:\\b", Refresh(null, reg, logs), "当前没有 PATH");
    Eq("C:\\a;C:\\b", Refresh("", reg, logs), "当前 PATH 是空的");
    // 读失败：照原样，记一行
    foreach (Exception ex in new Exception[] { new System.Security.SecurityException("不允许所请求的注册表访问权"), new UnauthorizedAccessException("拒绝访问"), new IOException("磁盘") }) {
      logs.Clear();
      FakeEnvReg bad = new FakeEnvReg();
      bad.Throw = ex;
      Eq(Cur, Refresh(Cur, bad, logs), "读失败照原样：" + ex.GetType().Name);
      True(logs.Count == 1 && logs[0].Contains(ex.GetType().Name) && logs[0].Contains("照原样起服务"), "读失败记一行：" + string.Join("|", logs.ToArray()));
    }
    // 系统的读得到、你的类型不对：也照原样（不加一半）
    logs.Clear();
    reg.Machine = FakeEnvReg.Sz("C:\\new");
    RegRead dword = new RegRead();
    dword.Kind = RegKind.Other;
    reg.User = dword;
    Eq(Cur, Refresh(Cur, reg, logs), "类型不对照原样");
    True(logs.Count == 1 && logs[0].Contains("不是字符串"), "类型不对记一行：" + string.Join("|", logs.ToArray()));
    // 展开出错：照原样
    logs.Clear();
    reg.Machine = FakeEnvReg.Expand("%X%");
    reg.User = RegRead.Missing;
    Eq(Cur, PathRefresh.Compute(Cur, reg, delegate(string s) { throw new ArgumentException("展开出错"); }, logs.Add), "展开出错照原样");
    Eq(1, logs.Count, "展开出错记一行");
    // 超长：合并后超过 32767 个字符就一项也不加
    logs.Clear();
    string big = "C:\\" + new string('p', PathRefresh.MaxChars - 3 - 5);   // 32762 个字符
    reg.Machine = FakeEnvReg.Sz("C:\\ab");                                  // 加上是 32762 + 1 + 5 = 32768
    reg.User = RegRead.Missing;
    Eq(big, Refresh(big, reg, logs), "超过 32767：照原样");
    True(logs.Count == 1 && logs[0].Contains("32767") && logs[0].Contains("32768"), "超长记一行：" + string.Join("|", logs.ToArray()));
    logs.Clear();
    reg.Machine = FakeEnvReg.Sz("C:\\a");                                   // 正好 32767
    Eq(PathRefresh.MaxChars, Refresh(big, reg, logs).Length, "正好 32767 照加");
    // 源文件：每次起服务之前都补（StartChild 里、h.Start() 之前），读的是真注册表的只读实现
    string app = Src("TrayApp.cs");
    True(After(app, "void StartChild(int gen) {",
      "h.SetEnvironment(\"PATH\", PathRefresh.Compute(Environment.GetEnvironmentVariable(\"PATH\"), envRegistry, Environment.ExpandEnvironmentVariables, log.Write));",
      "h.Start();"), "StartChild 在 Start 之前补 PATH");
    True(app.Contains("readonly IEnvironmentRegistry envRegistry = new WindowsEnvironmentRegistry();"), "用真注册表的实现");
    string env = Src("EnvironmentRegistry.cs");
    True(env.Contains("const string MachineKeyPath = @\"SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment\";")
         && env.Contains("const string UserKeyPath = \"Environment\";") && env.Contains("const string ValueName = \"Path\";"), "键名、值名是写死的常量");
    foreach (string w in new string[] { "SetValue", "DeleteValue", "CreateSubKey", "DeleteSubKey", "OpenBaseKey", "OpenRemoteBaseKey", "Process", ", true)" })
      True(!env.Contains(w), "EnvironmentRegistry 只读：不用 " + w);
    Eq(1, Matches(env, @"(OpenSubKey\()").Count, "只有一处 OpenSubKey");
    True(env.Contains("root.OpenSubKey(path, false)"), "只读打开");
    Eq(Matches(env, @"(GetValue\()").Count, Matches(env, @"(GetValue\(ValueName, null, RegistryValueOptions\.DoNotExpandEnvironmentNames\))").Count, "GetValue 读的是 Path、不展开");
    True(Type.GetType("WindowsEnvironmentRegistry") == null, "单测没编进真的注册表");
    string build = File.ReadAllText(Path.Combine(Path.GetDirectoryName(traySrc), "build.sh"), Encoding.UTF8);
    int pure = build.IndexOf("\nPURE=(", StringComparison.Ordinal);
    int pureEnd = pure < 0 ? -1 : build.IndexOf("\n)", pure, StringComparison.Ordinal);
    True(pure > 0 && pureEnd > pure && build.Substring(pure, pureEnd - pure).IndexOf("EnvironmentRegistry.cs", StringComparison.Ordinal) < 0, "PURE 里没有 EnvironmentRegistry.cs");
  }

  /// <summary>内存里的文件（first-run.json、标记文件）：删不掉、读不了、写不了都造得出来，Calls 数碰了几次。</summary>
  sealed class FakeFiles : IFileOps {
    public readonly Dictionary<string, byte[]> Files = new Dictionary<string, byte[]>(StringComparer.Ordinal);
    public readonly List<string> Dirs = new List<string>();
    public bool FailExists, FailRead, FailDelete, FailWrite;
    public int Calls;
    public bool Exists(string p) { Calls++; if (FailExists) throw new UnauthorizedAccessException("拒绝访问"); return Files.ContainsKey(p); }
    public byte[] ReadAtMost(string p, int max) {
      Calls++;
      if (FailRead) throw new IOException("另一个程序正在使用此文件");
      byte[] b = Files[p];
      byte[] o = new byte[Math.Min(b.Length, max + 1)];
      Array.Copy(b, o, o.Length);
      return o;
    }
    public void WriteAllText(string p, string t) { Calls++; if (FailWrite) throw new UnauthorizedAccessException("只读"); Files[p] = Encoding.UTF8.GetBytes(t); }
    public void Delete(string p) { Calls++; if (FailDelete) throw new IOException("另一个程序正在使用此文件"); Files.Remove(p); }
    public void CreateDirectory(string p) { Calls++; if (FailWrite) throw new UnauthorizedAccessException("只读"); Dirs.Add(p); }
  }

  const string AppDir = "C:\\Users\\张 三\\AppData\\Local\\Programs\\OpenDots";

  static void FirstRunFile() {
    string path = Path.Combine(AppDir, FirstRun.FileName);
    Eq("first-run.json", FirstRun.FileName, "文件名");
    // 每行：内容 → 返回值（null 是不带）、删了没有
    object[][] cases = {
      new object[] { Encoding.UTF8.GetBytes("{\"autostart\": true}"), (bool?)true, true },
      new object[] { Encoding.UTF8.GetBytes("{\"autostart\":false}\r\n"), (bool?)false, true },
      new object[] { Cat(new byte[] { 0xEF, 0xBB, 0xBF }, Encoding.UTF8.GetBytes("{\"autostart\": true}")), (bool?)true, true },     // Inno 的 UTF-8 带 BOM
      new object[] { Cat(new byte[] { 0xFF, 0xFE }, Encoding.Unicode.GetBytes("{\"autostart\": false}")), (bool?)false, true },      // UTF-16
      new object[] { Encoding.UTF8.GetBytes("{\"autostart\": true, \"version\": 1}"), (bool?)true, true },                              // 多的键不管
      // 坏的：删掉、不带
      new object[] { Encoding.UTF8.GetBytes("{\"autostart\": \"true\"}"), null, true },
      new object[] { Encoding.UTF8.GetBytes("{\"autostart\": 1}"), null, true },
      new object[] { Encoding.UTF8.GetBytes("{\"autostart\": null}"), null, true },
      new object[] { Encoding.UTF8.GetBytes("{}"), null, true },
      new object[] { Encoding.UTF8.GetBytes("[true]"), null, true },
      new object[] { Encoding.UTF8.GetBytes("true"), null, true },
      new object[] { Encoding.UTF8.GetBytes("autostart=true"), null, true },
      new object[] { Encoding.UTF8.GetBytes("{\"autostart\": true"), null, true },
      new object[] { new byte[0], null, true },
      new object[] { new byte[] { (byte)'{', 0xC3, 0x28, (byte)'}' }, null, true },                                                        // 不合法的 UTF-8
      // 不合法的字节在字符串里：宽松解码会换成 U+FFFD、照样是合法的 JSON，所以要严格解码才认得出
      new object[] { Cat(Encoding.UTF8.GetBytes("{\"autostart\": true, \"x\": \""), new byte[] { 0xFF }, Encoding.UTF8.GetBytes("\"}")), null, true },
      new object[] { Cat(new byte[] { 0xFF, 0xFE }, Encoding.Unicode.GetBytes("{\"autostart\": true, \"x\": \""), new byte[] { 0x00, 0xD8 }, Encoding.Unicode.GetBytes("\"}")), null, true },  // UTF-16 里落单的代理
      new object[] { Encoding.UTF8.GetBytes("{\"autostart\": true, \"pad\": \"" + new string('x', 5000) + "\"}"), null, true },          // 太大
    };
    foreach (object[] c in cases) {
      FakeFiles fs = new FakeFiles();
      fs.Files[path] = (byte[])c[0];
      List<string> logs = new List<string>();
      bool? got = FirstRun.Take(AppDir, false, fs, logs.Add);
      string shown = Encoding.UTF8.GetString((byte[])c[0]);
      string what = "first-run.json [" + shown.Substring(0, Math.Min(40, shown.Length)) + "]";
      Eq((bool?)c[1], got, what + "：返回值");
      Eq((bool)c[2], !fs.Files.ContainsKey(path), what + "：删了");
      True(logs.Count >= 1, what + "：记了日志");
      if (got == null) True(logs[0].Contains("内容不对"), what + "：日志说内容不对：" + logs[0]);
    }
    // 没有这个文件：不带，不记日志
    FakeFiles none = new FakeFiles();
    List<string> l0 = new List<string>();
    Eq(null, FirstRun.Take(AppDir, false, none, l0.Add), "没有文件");
    Eq(0, l0.Count, "没有文件不记日志");
    // 删不掉：记日志、这次不带，文件留着
    FakeFiles stuck = new FakeFiles();
    stuck.Files[path] = Encoding.UTF8.GetBytes("{\"autostart\": true}");
    stuck.FailDelete = true;
    List<string> l1 = new List<string>();
    Eq(null, FirstRun.Take(AppDir, false, stuck, l1.Add), "删不掉不带");
    True(stuck.Files.ContainsKey(path), "删不掉：文件还在");
    True(l1.Count == 1 && l1[0].Contains("删不掉") && l1[0].Contains("IOException"), "删不掉记日志：" + string.Join("|", l1.ToArray()));
    // 内容坏、又删不掉：记两行，不带
    FakeFiles badStuck = new FakeFiles();
    badStuck.Files[path] = Encoding.UTF8.GetBytes("坏的");
    badStuck.FailDelete = true;
    List<string> l2 = new List<string>();
    Eq(null, FirstRun.Take(AppDir, false, badStuck, l2.Add), "坏的、删不掉");
    Eq(2, l2.Count, "坏的、删不掉：两行日志");
    // 读不了：记日志，留着下次
    FakeFiles busy = new FakeFiles();
    busy.Files[path] = Encoding.UTF8.GetBytes("{\"autostart\": true}");
    busy.FailRead = true;
    List<string> l3 = new List<string>();
    Eq(null, FirstRun.Take(AppDir, false, busy, l3.Add), "读不了");
    True(busy.Files.ContainsKey(path) && l3.Count == 1 && l3[0].Contains("读不了"), "读不了：留着、记日志");
    // --autostart：不读、不删，一次都不碰
    FakeFiles auto = new FakeFiles();
    auto.Files[path] = Encoding.UTF8.GetBytes("{\"autostart\": true}");
    List<string> l4 = new List<string>();
    Eq(null, FirstRun.Take(AppDir, true, auto, l4.Add), "--autostart 不带");
    Eq(0, auto.Calls, "--autostart 一次都不碰文件");
    True(auto.Files.ContainsKey(path) && l4.Count == 0, "--autostart：文件还在、不记日志");
    // TrayApp 按命令行传 --autostart（源文件里查）
    True(Src("TrayApp.cs").Contains("FirstRun.Take(layout.InstallDir, args.Autostart, RealFileOps.Instance, log.Write)"), "TrayApp 照 --autostart 传");
    // 真的文件：RealFileOps 读、删
    string root = TempDir();
    try {
      string real = Path.Combine(root, FirstRun.FileName);
      File.WriteAllText(real, "{\"autostart\": false}", new UTF8Encoding(true));
      List<string> l5 = new List<string>();
      Eq((bool?)false, FirstRun.Take(root, false, RealFileOps.Instance, l5.Add), "真文件");
      True(!File.Exists(real), "真文件删掉了");
      File.WriteAllBytes(real, new byte[10000]);
      Eq(FirstRun.MaxBytes + 1, RealFileOps.Instance.ReadAtMost(real, FirstRun.MaxBytes).Length, "最多多读一个字节");
    } finally {
      Directory.Delete(root, true);
    }
  }

  static void RunFlow(Sim sim, string[] steps) {
    for (int i = 0; i < steps.Length; i++) {
      string step = steps[i];
      int colon = step.IndexOf(':');
      int arrow = step.LastIndexOf(" => ", StringComparison.Ordinal);
      long t = long.Parse(step.Substring(0, colon));
      string action = step.Substring(colon + 1, arrow - colon - 1);
      string want = step.Substring(arrow + 4);
      string got = Summary(sim.Do(t, action));
      if (got != want) throw new Exception("第 " + (i + 1) + " 步 [" + step + "]：实际 " + got);
    }
  }

  static void FirstRunAcrossGenerations() {
    // first-run.json 读到 true：hello 带上；这一代报了 autostart.status 以后，下一代的 hello 不再带
    RunFlow(new Sim("install", true, true, null), new string[] {
      "0:start => StartChild:1,Send:hello/firstRun=true", "10:hello => -", "20:state open => Send:open",
      "30:status off => -", "1000:exit 70 => -", "3000:tick => StartChild:2,Send:hello",
    });
    // 没等到 status 就崩了：下一代照样带；上一代迟到的 status、hello 之前的 status 都不算
    Sim s = new Sim("install", true, false, null);
    RunFlow(s, new string[] {
      "0:start => StartChild:1,Send:hello/firstRun=false", "10:hello => -", "1000:exit 70 => -",
      "3000:tick => StartChild:2,Send:hello/firstRun=false", "3001:statusold on => -", "3002:status on => -",
      "4000:exit 70 => -", "6000:tick => StartChild:3,Send:hello/firstRun=false", "6010:hello => -",
      "6020:status on => -", "7000:exit 70 => -", "9000:tick => StartChild:4,Send:hello",
    });
    Eq(null, s.Core.FirstRunPending, "收到以后不再带");
    // 版本不一致的那一代照样带（它不处理），它报的 status 不认；手动重新启动的那一代也带
    RunFlow(new Sim("install", true, true, null), new string[] {
      "0:start => StartChild:1,Send:hello/firstRun=true", "10:hello2 => CloseStdin", "20:status on => -",
      "30:exit 0 => ShowStopped:VersionMismatch", "40:restart => HideStopped,StartChild:2,Send:hello/firstRun=true",
    });
    // 没有 first-run.json：从来不带
    RunFlow(new Sim("user", true, null, null), new string[] { "0:start => " + Boot, "1000:exit 70 => -", "3000:tick => StartChild:2,Send:hello" });
    // 坏的 status 是坏行：不算处理过
    Sim bad = new Sim("install", true, true, null);
    RunFlow(bad, new string[] { "0:start => StartChild:1,Send:hello/firstRun=true", "10:hello => -", "20:status maybe => -" });
    Eq((bool?)true, bad.Core.FirstRunPending, "坏的 status 不算");
  }

  static void NotifyBalloon() {
    Eq(63, Balloons.TitleMax, "标题上限：szInfoTitle[64] 减结尾的 0");
    Eq(255, Balloons.TextMax, "正文上限：szInfo[256] 减结尾的 0");
    // 截断：正好的不动；超了取前 max-1 个加"…"；不切开代理对
    string t63 = new string('标', 63), t64 = new string('标', 64);
    Eq(t63, Balloons.Fit(t63, 63), "63 个不截");
    Eq(new string('标', 62) + "…", Balloons.Fit(t64, 63), "64 个截成 62 个加…");
    Eq(63, Balloons.Fit(t64, 63).Length, "截完正好 63");
    Eq(new string('a', 255), Balloons.Fit(new string('a', 255), 255), "正文 255 个不截");
    Eq(new string('a', 254) + "…", Balloons.Fit(new string('a', 256), 255), "正文 256 个截成 254 个加…");
    string emoji = new string('a', 61) + "😀" + "bbbb";   // 第 62、63 个单元是一对代理
    string fit = Balloons.Fit(emoji, 63);
    Eq(new string('a', 61) + "…", fit, "不把代理对切成两半");
    foreach (char ch in fit) True(!Char.IsSurrogate(ch), "没有落单的代理项");
    Eq(new string('a', 61) + "😀", Balloons.Fit(new string('a', 61) + "😀", 63), "正好 63 个单元（含代理对）不截");
    // 正文是 null、空的、全是空白：用不带内容的占位（.NET 遇到空的 tipText 抛 ArgumentException）
    foreach (string body in new string[] { null, "", "  \t" }) Eq(Balloons.EmptyBodyText, Balloons.ForNotify("提问", body).Text, "空正文：[" + body + "]");
    True(Balloons.EmptyBodyText.Length > 0 && Balloons.EmptyBodyText.Length <= Balloons.TextMax, "占位不空、不超");
    Eq("", Balloons.ForNotify(null, "x").Title, "标题 null 当空的");
    // 控制字符（审查 U1）：换成空格、连续的空白合成一个、去掉头尾；清完是空的正文用占位。以 U+0000 开头的正文会把气泡收掉
    Eq("x", Balloons.ForNotify("提问", "\u0000x").Text, "正文以 NUL 开头");
    Eq(Balloons.EmptyBodyText, Balloons.ForNotify("提问", "\u0000").Text, "正文只有一个 NUL");
    Eq(Balloons.EmptyBodyText, Balloons.ForNotify("提问", " \u0000 ").Text, "正文是空白夹 NUL");
    Eq("提 问", Balloons.ForNotify("提\u0000问", "x").Title, "标题里的 NUL 不截掉后面的");
    Eq("第一行 第二行 完", Balloons.ForNotify("提问", "第一行\r\n第二行\t\t完\n").Text, "换行、制表符");
    Eq("a b c", Balloons.ForNotify("a\u007Fb\u009F\u0085c", "x").Title, "U+007F～U+009F 也换掉");
    Eq("a b", Balloons.Clean("  a 　  b  "), "别的空白也合成一个、去掉头尾");
    Eq("", Balloons.Clean(null), "Clean(null)");
    foreach (string dirty in new string[] { "\u0000x", "提\u0000问", "a\u001Fb\u007F\u009F", "\u0001\u0002" })
      foreach (char ch in Balloons.ForNotify(dirty, dirty).Title + Balloons.ForNotify(dirty, dirty).Text)
        True(ch >= ' ' && !(ch >= '\u007F' && ch <= '\u009F'), "清完没有控制字符：" + (int)ch);
    // 先清再截：清完不超的不截
    Eq(new string('a', 63), Balloons.ForNotify(new string('a', 63) + "\n\n\n", "x").Title, "头尾的换行去掉以后正好 63 个");
    // 经 TrayCore：弹什么、点了带哪个 id
    Sim s = new Sim("autostart", false, null, null);
    RunFlow(s, new string[] {
      "0:start => " + Boot, "5:notify n0 => -",                             // hello 之前不认
      "10:hello => -", "20:state open => -",
      "30:notify n1 => ShowBalloon:n1", "40:notify n2 => ShowBalloon:n2",   // 新的顶掉旧的
      "50:click => Send:open/n2", "60:click => Send:open",                  // 点过就清掉：再来一次只是"打开"
      "70:notify n3 => ShowBalloon:n3", "80:local => ShowBalloon:local", "90:click => Send:open",   // 本地气泡顶掉了 n3
      "100:notifynull n4 => ShowBalloon:n4", "110:click => Send:open/n4",
    });
    List<Effect> fx = s.Do(120, "notify n5 " + new string('题', 100));
    Effect b = Find(fx, EffectKind.ShowBalloon)[0];
    True(b.Title.Length == 63 && b.Title.EndsWith("…"), "长标题截到 63：" + b.Title.Length);
    Eq("正文", b.Text, "正文");
    Eq("n5", b.Id, "id");
    fx = s.Do(130, "notifynull n6");
    Eq(Balloons.EmptyBodyText, Find(fx, EffectKind.ShowBalloon)[0].Text, "null 正文用占位");
    Eq(0, Find(fx, EffectKind.Log).Count, "notify 的内容不进日志");
    // HTTP 还没起来时点气泡：先记着，起来以后发的 open 带着这个 id
    RunFlow(new Sim("autostart", false, null, null), new string[] {
      "0:start => " + Boot, "10:hello => -", "20:state starting nourl => -", "30:notify n1 => ShowBalloon:n1",
      "40:click => -", "50:state open => Send:open/n1",
    });
    // 正在退出时不弹
    RunFlow(new Sim("autostart", false, null, null), new string[] {
      "0:start => " + Boot, "10:hello => -", "20:state open => -", "30:quitc => Send:shutdown/user", "40:notify n1 => -", "50:local => -",
    });
    // 启动时的本地气泡：--after-cancel 什么都不弹，升级优先，第一次启动弹"在 ^ 里"，都不是不弹
    Eq("OpenDots 已升级到 0.2.0", Balloons.Startup(true, false, true, "0.2.0").Title, "升级");
    Eq("OpenDots 已升级到 0.2.0", Balloons.Startup(true, false, false, "0.2.0").Title, "升级（不是第一次）");
    Eq(Balloons.HintTitle, Balloons.Startup(false, false, true, "0.2.0").Title, "第一次启动");
    True(Balloons.HintTitle.Contains("任务栏右下角的 ^ 里"), "第一次启动的文字");
    Eq(null, Balloons.Startup(false, false, false, "0.2.0"), "都不是不弹");
    True(Balloons.Startup(true, false, false, new string('9', 100)).Title.Length <= 63, "版本号再长也截住");
    Eq(null, Balloons.Startup(false, true, false, "0.2.0"), "--after-cancel：不弹");
    Eq(null, Balloons.Startup(false, true, true, "0.2.0"), "--after-cancel：第一次启动也不弹\"在 ^ 里\"");
    Eq(null, Balloons.Startup(true, true, true, "0.2.0"), "--after-cancel：不弹\"已升级\"（解析时两个撞了会去掉 --after-cancel，这里只看函数本身）");
    // TrayApp 照解析出的参数调：--after-cancel 时不去记第一次启动的标记（短路，不调 Take）
    string startupSrc = Src("TrayApp.cs");
    True(startupSrc.Contains("bool firstLaunch = !args.AfterCancel && FirstLaunchHint.Take(log.Directory, BuildInfo.Version, RealFileOps.Instance, log.Write);"),
      "--after-cancel 不记 tray-hint-shown");
    True(startupSrc.Contains("Balloons.Startup(args.AfterUpgrade, args.AfterCancel, firstLaunch, BuildInfo.Version)"), "Startup 拿到 AfterCancel");
    // 启动时的本地气泡点了是"打开"、不带 id（服务还没起来时先记着）
    RunFlow(new Sim("user", false, null, null), new string[] {
      "0:local => ShowBalloon:local", "1:start => " + Boot, "10:hello => -", "20:click => -", "30:state open => Send:open",
    });
    // WinForms 那一半：点气泡交给 BalloonClicked，弹的就是效果里截好的文字（源文件里查）
    string app = Src("TrayApp.cs");
    True(app.Contains("icon.BalloonTipClicked += delegate { Apply(core.BalloonClicked(Now())); };"), "点气泡交给 TrayCore");
    True(app.Contains("icon.ShowBalloonTip(BalloonTimeoutMs, e.Title, e.Text, ToolTipIcon.None)"), "弹的就是效果里的文字");
    True(!app.Contains("BalloonTipClosed +="), "超时关掉不清 id");
    True(After(app, "icon.Visible = true;", "icon.Visible = true;", "core.ShowLocalBalloon("), "本地气泡在图标显示以后弹");
  }

  static void FirstLaunchMarker() {
    string dir = "C:\\Users\\张 三\\AppData\\Local\\OpenDots";
    string marker = Path.Combine(dir, FirstLaunchHint.MarkerName);
    Eq("tray-hint-shown", FirstLaunchHint.MarkerName, "标记文件名（卸载时 F 块删它）");
    FakeFiles fs = new FakeFiles();
    List<string> logs = new List<string>();
    True(FirstLaunchHint.Take(dir, "0.1.0", fs, logs.Add), "第一次");
    True(fs.Files.ContainsKey(marker) && fs.Dirs.Contains(dir), "记下了标记");
    True(!FirstLaunchHint.Take(dir, "0.1.0", fs, logs.Add), "第二次不弹");
    Eq(0, logs.Count, "正常时不记日志");
    FakeFiles ro = new FakeFiles();
    ro.FailWrite = true;
    True(FirstLaunchHint.Take(dir, "0.1.0", ro, logs.Add), "记不下照样弹");
    True(logs.Count == 1 && logs[0].Contains("记不下"), "记不下记日志");
    FakeFiles broken = new FakeFiles();
    broken.FailExists = true;
    True(!FirstLaunchHint.Take(dir, "0.1.0", broken, logs.Add), "查不了不弹");
    // TrayApp 把标记放在 tray.log 旁边（%LOCALAPPDATA%\OpenDots\），升级时也记
    True(Src("TrayApp.cs").Contains("FirstLaunchHint.Take(log.Directory, BuildInfo.Version, RealFileOps.Instance, log.Write)"), "标记在 tray.log 的目录");
  }

  static void AutostartMenu() {
    // 每行：状态 → 文字、勾、能不能点、点了发什么
    string[][] table = {
      new string[] { "on", "登录时启动", "勾", "能点", "Send:autostart.set/false" },
      new string[] { "off", "登录时启动", "不勾", "能点", "Send:autostart.set/true" },
      new string[] { "disabled_by_you", "登录时启动（在任务管理器里关掉了）", "不勾", "能点", "Send:autostart.set/true" },
      new string[] { "other_copy", "登录时启动（指向另一份）", "不勾", "能点", "Send:autostart.set/true" },
      new string[] { "moved", "登录时启动", "不勾", "能点", "Send:autostart.set/true" },
      new string[] { "unsupported", "登录时启动", "不勾", "灰", "-" },
    };
    foreach (string[] row in table) {
      Sim s = new Sim("autostart", false, null, null);
      RunFlow(s, new string[] { "0:start => " + Boot, "10:hello => -", "20:state open => -", "30:status " + row[0] + " => -" });
      TrayViewModel v = TrayView.Compute(s.Core);
      Eq(row[1], v.AutostartText, row[0] + "：文字");
      Eq(row[2], v.AutostartChecked ? "勾" : "不勾", row[0] + "：勾");
      Eq(row[3], v.AutostartEnabled ? "能点" : "灰", row[0] + "：能不能点");
      Eq(row[4], Summary(s.Do(40, "toggle")), row[0] + "：点了");
      Eq(row[0], s.Core.AutostartStatus, row[0] + "：点了不自己改状态");
    }
    // 还没报、服务没在跑、换了一代：灰，不勾，点了什么都不发
    Sim m = new Sim("autostart", false, null, null);
    Func<string> show = delegate {
      TrayViewModel v = TrayView.Compute(m.Core);
      return v.AutostartText + "/" + (v.AutostartChecked ? "勾" : "不勾") + "/" + (v.AutostartEnabled ? "能点" : "灰");
    };
    Eq("登录时启动/不勾/灰", show(), "还没起");
    m.Do(0, "start");
    Eq("登录时启动/不勾/灰", show(), "还没 hello");
    m.Do(10, "hello");
    m.Do(20, "state starting nourl");
    Eq("登录时启动/不勾/灰", show(), "hello 了但还没报状态");
    Eq("-", Summary(m.Do(25, "toggle")), "还没报状态点了不发");
    m.Do(30, "status on");
    Eq("登录时启动/勾/能点", show(), "报了 on（autostart.set 不等 HTTP）");
    m.Do(40, "status maybe");
    Eq("登录时启动/勾/能点", show(), "坏的 status 不改");
    m.Do(1000, "exit 70");
    Eq("登录时启动/不勾/灰", show(), "服务退了：清掉");
    Eq("-", Summary(m.Do(1100, "toggle")), "服务没在跑点了不发");
    m.Do(3000, "tick");
    m.Do(3010, "hello");
    Eq("登录时启动/不勾/灰", show(), "新的一代：等它重新报");
    m.Do(3020, "status disabled_by_you");
    Eq("登录时启动（在任务管理器里关掉了）/不勾/能点", show(), "新的一代报了");
    m.Do(3030, "quitc");
    Eq("灰", TrayView.Compute(m.Core).AutostartEnabled ? "能点" : "灰", "正在退出：灰");
    Eq("-", Summary(m.Do(3040, "toggle")), "正在退出点了不发");
    // 停下以后：灰
    Sim st = new Sim("autostart", false, null, null);
    st.Do(0, "start");
    st.Do(10, "hello");
    st.Do(20, "status on");
    st.Do(30, "exit 1");
    True(!TrayView.Compute(st.Core).AutostartEnabled, "停下以后：灰");
    // 版本不一致的服务报的状态不认
    Sim mm = new Sim("autostart", false, null, null);
    mm.Do(0, "start");
    mm.Do(10, "hello2");
    mm.Do(20, "status on");
    True(!TrayView.Compute(mm.Core).AutostartEnabled && mm.Core.AutostartStatus == null, "版本不一致：不认");
    // TrayApp 照 TrayView 设菜单项（源文件里查）
    string app = Src("TrayApp.cs");
    True(app.Contains("miAutostart.Checked = v.AutostartChecked;") && app.Contains("miAutostart.Enabled = v.AutostartEnabled;")
         && app.Contains("miAutostart.Text = v.AutostartText;"), "菜单项照 TrayView");
    True(app.Contains("Apply(core.RequestAutostartToggle(Now()))") && !app.Contains("CheckOnClick"), "点了交给 TrayCore，不自己改勾");
  }

  static void AutostartViaCore() {
    FakeReg reg = FakeReg.Typical();
    Sim s = new Sim("user", false, null, AutostartOn(reg, SimExe, delegate(string p) { return p == SimExe; }));
    RunFlow(s, new string[] {
      "0:start => " + Boot, "5:query q0 => -",            // hello 之前不认
      "10:hello => -", "20:query q1 => Send:autostart.facts/q1",
      "30:apply a1 enable => Send:autostart.done/a1/ok", "40:query q2 => Send:autostart.facts/q2",
      "50:apply a2 reenable => Send:autostart.done/a2/ok", "60:apply a3 disable => Send:autostart.done/a3/ok",
      "70:apply a4 bogus => -",                             // 不认识的动作是坏行
    });
    Eq("- | -", reg.Mine(), "做完是关的");
    // facts 的内容
    List<Effect> fx = s.Do(80, "query q3");
    Dictionary<string, object> f = (Dictionary<string, object>)Json.Parse(Find(fx, EffectKind.Send)[0].Text);
    True(f["runValue"] == null && f["approved"] == null && (bool)f["targetExists"] == false && (string)f["selfCommand"] == Self && (string)f["id"] == "q3", "关的时候的 facts");
    s.Do(90, "apply a5 enable");
    fx = s.Do(100, "query q4");
    f = (Dictionary<string, object>)Json.Parse(Find(fx, EffectKind.Send)[0].Text);
    True((string)f["runValue"] == Self && f["approved"] == null && (bool)f["targetExists"], "开了以后的 facts");
    // 动作记日志
    fx = s.Do(110, "apply a6 repoint");
    True(Find(fx, EffectKind.Log).Count == 1 && Find(fx, EffectKind.Log)[0].Text.Contains("repoint"), "动作记日志");
    // 读不了：不回 facts，记日志；写不了：回 ok:false 带原因
    reg.ThrowOnRead = new UnauthorizedAccessException("拒绝访问");
    fx = s.Do(120, "query q5");
    Eq("-", Summary(fx), "读不了不回");
    True(Find(fx, EffectKind.Log).Count == 1 && Find(fx, EffectKind.Log)[0].Text.Contains("拒绝访问"), "读不了记日志");
    reg.ThrowOnRead = null;
    reg.ThrowOnWrite = new IOException("磁盘满");
    fx = s.Do(130, "apply a7 enable");
    Eq("Send:autostart.done/a7/fail", Summary(fx), "写不了回失败");
    Eq("写注册表出错：IOException：磁盘满", (string)((Dictionary<string, object>)Json.Parse(Find(fx, EffectKind.Send)[0].Text))["error"], "失败的原因");
    // 没给注册表（TrayCore 的一参数构造）：query 不回，apply 回失败
    RunFlow(new Sim("user", false), new string[] {
      "0:start => " + Boot, "10:hello => -", "20:query q => -", "30:apply a enable => Send:autostart.done/a/fail",
    });
    // Run 里的值大到 facts 超过一行的上限：不回（不发半截）
    FakeReg huge = FakeReg.Typical().Set(FakeReg.RunPath, FakeReg.Name, FakeReg.Sz(new string('x', 70000)));
    Sim h = new Sim("user", false, null, AutostartOn(huge));
    h.Do(0, "start");
    h.Do(10, "hello");
    Eq("-", Summary(h.Do(20, "query q")), "facts 太长不回");
  }

  static void AutostartOnlyOnApply() {
    // 不变量 8：托盘只在收到 autostart.apply 时写注册表。--autostart 启动、带 firstRun、点菜单、点气泡、查询……都不写
    foreach (string kind in new string[] { "autostart", "user", "install" }) {
      FakeReg reg = FakeReg.Typical();
      Seed(reg, FakeReg.RunPath, "sz:\"D:\\挪走了\\OpenDots.exe\" --autostart");   // moved：E 会选 repoint，但那是服务的事
      Sim s = new Sim(kind, kind != "autostart", kind == "install" ? (bool?)true : null, AutostartOn(reg));
      string[] flow = { "start", "hello", "state open", "query q1", "status moved", "toggle", "notify n1", "click", "local", "click",
                        "open", "pair", "pause", "query q2", "status on", "toggle", "exit 70", "tick", "hello", "query q3", "status off",
                        "toggle", "session", "endsession" };
      long t = 0;
      foreach (string step in flow) { s.Do(t, step); t += 3000; }
      Eq("", string.Join(",", reg.Writes.ToArray()), kind + "：没有 apply 就一次都不写");
    }
    FakeReg r2 = FakeReg.Typical();
    Sim s2 = new Sim("autostart", false, null, AutostartOn(r2));
    s2.Do(0, "start");
    s2.Do(10, "hello");
    s2.Do(20, "apply a1 repoint");
    Eq("WriteRun", string.Join(",", r2.Writes.ToArray()), "--autostart 启动时，服务要求了才写");
    // 源文件：注册表只在 AutostartRegistry.cs 里写（EnvironmentRegistry.cs 只读 Path，见 ReviewPathRefresh；TrayApp 还有一处只读的深浅色），
    // 值名、键名都是写死的常量
    string regSrc = Src("AutostartRegistry.cs"), app = Src("TrayApp.cs"), core = Src("TrayCore.cs");
    System.Text.RegularExpressions.Regex registry = new System.Text.RegularExpressions.Regex(@"(?<![\w.])Registry\.|Microsoft\.Win32");
    foreach (string f in Directory.GetFiles(traySrc, "*.cs")) {
      string name = Path.GetFileName(f);
      if (name == "AutostartRegistry.cs" || name == "EnvironmentRegistry.cs" || name == "TrayApp.cs") continue;
      True(!registry.IsMatch(File.ReadAllText(f, Encoding.UTF8)), name + " 不碰注册表");
    }
    Eq(1, Matches(app, @"(Registry\.CurrentUser)").Count, "TrayApp 只有深浅色那一处");
    True(app.Contains(@"Registry.CurrentUser.OpenSubKey(@""Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"")"), "深浅色那一处是只读打开");
    foreach (string w in new string[] { "SetValue", "DeleteValue", "CreateSubKey", "DeleteSubKey", "\"reg", "WriteRun", "WriteApproved", "autostart.Apply" })
      True(!app.Contains(w), "TrayApp 不写注册表：" + w);
    True(regSrc.Contains("const string RunKeyPath = @\"Software\\Microsoft\\Windows\\CurrentVersion\\Run\";")
         && regSrc.Contains("const string ApprovedKeyPath = @\"Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run\";")
         && regSrc.Contains("const string ValueName = \"OpenDots\";"), "键名、值名是写死的常量");
    // 每个注册表调用的参数都是这几个常量
    string[][] calls = {
      new string[] { "OpenSubKey(", @"OpenSubKey\((?:PathOf\(key\)|ApprovedKeyPath), (?:true|false)\)" },
      new string[] { "CreateSubKey(", @"CreateSubKey\(RunKeyPath\)" },
      new string[] { "SetValue(", @"SetValue\(ValueName, (?:command|data), RegistryValueKind\.(?:String|Binary)\)" },
      new string[] { "DeleteValue(", @"DeleteValue\(ValueName, false\)" },
      new string[] { "GetValue(", @"GetValue\(ValueName, null, RegistryValueOptions\.DoNotExpandEnvironmentNames\)" },
      new string[] { "GetValueKind(", @"GetValueKind\(ValueName\)" },
    };
    foreach (string[] c in calls) {
      int all = Matches(regSrc, "(" + System.Text.RegularExpressions.Regex.Escape(c[0]) + ")").Count;
      True(all > 0, c[0] + " 用到了");
      Eq(all, Matches(regSrc, "(" + c[1] + ")").Count, c[0] + " 的参数都是写死的");
    }
    foreach (string w in new string[] { "Process", "\"reg", "LocalMachine", "Registry.Users", "OpenBaseKey", "DeleteSubKey", "OpenRemoteBaseKey" })
      True(!regSrc.Contains(w), "AutostartRegistry 不用 " + w);
    // 写注册表的入口只有 autostart.apply 那一处
    Eq(1, Matches(core, @"(autostart\.Apply\()").Count, "TrayCore 只有一处 autostart.Apply");
    Eq(2, Matches(core, @"(DoAutostartApply\()").Count, "DoAutostartApply：定义一处、调用一处");
    True(After(core, "case \"autostart.apply\":", "case \"autostart.apply\":", "DoAutostartApply(fx, m.Id, m.Action);"), "调用在 autostart.apply 的分支里");
    // 单测的程序集里没有真的注册表（build.sh 的 PURE 不含 AutostartRegistry.cs）
    True(Type.GetType("WindowsAutostartRegistry") == null, "单测没编进真的注册表");
    string build = File.ReadAllText(Path.Combine(Path.GetDirectoryName(traySrc), "build.sh"), Encoding.UTF8);
    int pure = build.IndexOf("\nPURE=(", StringComparison.Ordinal);
    int pureEnd = pure < 0 ? -1 : build.IndexOf("\n)", pure, StringComparison.Ordinal);
    True(pure > 0 && pureEnd > pure && build.Substring(pure, pureEnd - pure).IndexOf("AutostartRegistry.cs", StringComparison.Ordinal) < 0, "PURE 里没有 AutostartRegistry.cs");
  }

  // ---------- 审查修复（D1 对抗审查） ----------

  static string traySrc;

  /// <summary>托盘的源文件（Program.cs、TrayApp.cs、Dialogs.cs 引用 WinForms，单测编不进来，照源文件查调用的是不是测过的那几个）。</summary>
  static string Src(string file) {
    if (traySrc == null) throw new Exception("没给托盘源码目录（第三个参数）");
    return File.ReadAllText(Path.Combine(traySrc, file), Encoding.UTF8);
  }

  static void IcoPng() {
    // 已知的 CRC-32 测试向量，先确认 CRC 本身对
    Eq(0xCBF43926u, IconArt.Crc32(0xFFFFFFFF, Encoding.ASCII.GetBytes("123456789")) ^ 0xFFFFFFFF, "CRC-32 的测试向量");
    byte[] ico = IconArt.Ico(IconArt.ExeSizes, IconBase.Normal, IconBadge.None, false);
    True(Array.IndexOf(IconArt.ExeSizes, 256) >= 0, "exe 图标有 256 像素那张");
    Eq(IconArt.ExeSizes.Length, (int)BitConverter.ToUInt16(ico, 4), "张数");
    int bmpBytes = 0, pngBytes = 0;
    for (int i = 0; i < IconArt.ExeSizes.Length; i++) {
      int e = 6 + 16 * i, size = IconArt.ExeSizes[i];
      int bytes = BitConverter.ToInt32(ico, e + 8), off = BitConverter.ToInt32(ico, e + 12);
      if (size < 256) { bmpBytes += bytes; Eq(40, BitConverter.ToInt32(ico, off), size + "：BMP"); continue; }
      pngBytes = bytes;
      Eq(0, (int)ico[e], "256 写成宽 0");
      Eq(0, (int)ico[e + 1], "256 写成高 0");
      byte[] png = new byte[bytes];
      Array.Copy(ico, off, png, 0, bytes);
      CheckPng(png, size, IconArt.Render(size, IconBase.Normal, IconBadge.None, false));
    }
    True(pngBytes > 0 && pngBytes < 30 * 1024, "256 像素的 PNG 不到 30 KB：" + pngBytes);
    Console.WriteLine("     （exe 图标：256 像素的 PNG " + pngBytes + " 字节，其余 BMP 一共 " + bmpBytes + " 字节）");
    byte[] again = IconArt.Ico(IconArt.ExeSizes, IconBase.Normal, IconBadge.None, false);
    True(Convert.ToBase64String(ico) == Convert.ToBase64String(again), "写两次一样");
  }

  static uint BE(byte[] b, int at) { return ((uint)b[at] << 24) | ((uint)b[at + 1] << 16) | ((uint)b[at + 2] << 8) | b[at + 3]; }

  static void CheckPng(byte[] png, int size, uint[] argb) {
    byte[] sig = { 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A };
    for (int i = 0; i < 8; i++) Eq(sig[i], png[i], "PNG 签名");
    int p = 8;
    MemoryStream idat = new MemoryStream();
    List<string> types = new List<string>();
    while (p < png.Length) {
      int len = (int)BE(png, p);
      string type = Encoding.ASCII.GetString(png, p + 4, 4);
      types.Add(type);
      byte[] typeAndData = new byte[4 + len];
      Array.Copy(png, p + 4, typeAndData, 0, 4 + len);
      Eq(IconArt.Crc32(0xFFFFFFFF, typeAndData) ^ 0xFFFFFFFF, BE(png, p + 8 + len), type + " 的 CRC");
      if (type == "IHDR") {
        Eq((uint)size, BE(png, p + 8), "宽");
        Eq((uint)size, BE(png, p + 12), "高");
        Eq(8, (int)png[p + 16], "8 位");
        Eq(6, (int)png[p + 17], "RGBA");
      }
      if (type == "IDAT") idat.Write(png, p + 8, len);
      if (type == "IEND") Eq(0xAE426082u, BE(png, p + 8), "IEND 的 CRC（固定值）");
      p += 12 + len;
    }
    Eq("IHDR,IDAT,IEND", string.Join(",", types.ToArray()), "块的顺序");
    byte[] z = idat.ToArray();
    Eq(0, ((z[0] << 8) | z[1]) % 31, "zlib 头的校验");
    Eq(8, z[0] & 0x0F, "deflate");
    byte[] raw;
    using (MemoryStream src = new MemoryStream(z, 2, z.Length - 6))
    using (System.IO.Compression.DeflateStream d = new System.IO.Compression.DeflateStream(src, System.IO.Compression.CompressionMode.Decompress))
    using (MemoryStream dst = new MemoryStream()) {
      d.CopyTo(dst);
      raw = dst.ToArray();
    }
    Eq(size * (1 + size * 4), raw.Length, "解压后的长度");
    uint a = 1, b = 0;
    foreach (byte x in raw) { a = (a + x) % 65521; b = (b + a) % 65521; }
    Eq((b << 16) | a, BE(z, z.Length - 4), "Adler-32");
    for (int y = 0; y < size; y++) {
      int row = y * (1 + size * 4);
      Eq(0, (int)raw[row], "过滤方式");
      for (int x = 0; x < size; x++) {
        uint px = argb[y * size + x];
        int k = row + 1 + x * 4;
        uint got = ((uint)raw[k + 3] << 24) | ((uint)raw[k] << 16) | ((uint)raw[k + 1] << 8) | raw[k + 2];
        if (got != px) throw new Exception("像素 (" + x + "," + y + ") 不一样");
      }
    }
  }

  static void ReviewLineSeparators() {
    Eq("\"a\\u2028b\\u2029c\"", Json.Stringify("a\u2028b\u2029c"), "写成 \\u");
    string exe = "C:\\Users\\张三\\怪\u2028文件夹\u2029\\OpenDots.exe";
    string hello = Protocol.Hello("0.1.0", exe, "user");
    foreach (char c in new char[] { '\n', '\r', '\u2028', '\u2029' }) True(hello.IndexOf(c) < 0, "hello 一行里没有 U+" + ((int)c).ToString("X4"));
    Eq(exe, (string)((Dictionary<string, object>)Json.Parse(hello))["exePath"], "解回来原样");
    // 收的方向：服务那边按 JSON.stringify 原样写 U+2028 也照收（托盘只按 \n 切）
    Decoded d = Protocol.DecodeServiceLine("{\"t\":\"fatal\",\"code\":\"data_dir\",\"message\":\"目录\u2028名字\"}");
    Eq("目录\u2028名字", d.Message.Message, "收到原样的 U+2028");
    LineSplitter s = new LineSplitter(1000, LineSplitter.Overflow.Discard);
    List<SplitLine> o = Feed(s, "a\u2028b\u2029c\n");
    Eq(1, o.Count, "托盘按行切时不把 U+2028、U+2029 当行尾");
  }

  static void ReviewLocalUrl() {
    string[] ok = {
      "http://127.0.0.1:7787/", "http://127.0.0.1/", "http://127.0.0.1:7787/pair?x=1#y", "http://localhost:1/", "http://localhost/",
      "http://[::1]:5/x?y=1#z", "http://[::1]/", "http://127.0.0.1:65535/", "http://127.0.0.1:7787/@evil.example",
      "http://127.0.0.1:7787?@evil.example", "http://127.0.0.1:7787#@evil.example",
    };
    string[] bad = {
      // userinfo
      "http://127.0.0.1:80@evil.example/", "http://127.0.0.1@evil.example/", "http://localhost:7787@evil.example/",
      "http://user:pw@127.0.0.1:7787/", "http://user@localhost/", "http://[::1]@evil.example/",
      "http://[::2]/", "http://[0:0:0:0:0:0:0:1]/", "http://[::1%251]/", "http://[::1]:65536/",
      // 反斜杠
      "http://127.0.0.1\\@evil.example/", "http://127.0.0.1:7787\\..\\x", "http://127.0.0.1:7787/a\\b", "http://evil.example\\127.0.0.1/",
      // %40 等编码
      "http://127.0.0.1%40evil.example/", "http://evil.example%40127.0.0.1/", "http://127.0.0.1:7787%40evil.example/", "http://127.0.0.1%2F@evil.example/",
      // 假域名
      "http://127.0.0.1.evil.com/", "http://localhost.evil.com/", "http://[::1].evil.com/", "http://127.0.0.1x/", "http://localhostx/",
      // 端口不对
      "http://127.0.0.1:/", "http://127.0.0.1:0/", "http://127.0.0.1:65536/", "http://127.0.0.1:123456/", "http://127.0.0.1:7787x/", "http://127.0.0.1:+1/",
      // 别的主机写法、别的协议、残缺的
      "http://127.0.0.2/", "http://127.1/", "http://2130706433/", "http://LOCALHOST/", "http://[0:0:0:0:0:0:0:1]/", "HTTP://127.0.0.1/",
      "https://127.0.0.1/", "http:/127.0.0.1/", "http:127.0.0.1/", "//127.0.0.1/", "http://", "file:///C:/Windows/notepad.exe",
      // 空白、引号、控制字符
      "http://127.0.0.1/ x", "http://127.0.0.1/\t", "http://127.0.0.1/\"", "http://127.0.0.1/\u0085", "http://127.0.0.1/\u007f", " http://127.0.0.1/",
    };
    foreach (string u in ok) True(TrayCore.IsLocalUrl(u), "应当认：" + u);
    foreach (string u in bad) True(!TrayCore.IsLocalUrl(u), "不该认：" + u);
    // 接到 TrayCore：带 userinfo 的 open.url 不打开
    Sim s = new Sim("autostart", false);
    s.Do(0, "start"); s.Do(1, "hello"); s.Do(2, "state open");
    Eq("-", Summary(s.Do(3, "line {\"t\":\"open.url\",\"url\":\"http://127.0.0.1:80@evil.example/\"}")), "带 userinfo 的不打开");
    Eq("-", Summary(s.Do(4, "line {\"t\":\"pairing\",\"url\":\"http://127.0.0.1\\\\@evil.example/\"}")), "带反斜杠的配对地址不打开");
  }

  static void ReviewSignalOpen() {
    string[] flags = { "--autostart", "--after-install", "--after-upgrade", "--after-cancel" };
    for (int mask = 0; mask < 16; mask++) {
      List<string> a = new List<string>();
      for (int b = 0; b < 4; b++) if ((mask & (1 << b)) != 0) a.Add(flags[b]);
      TrayArgs t = TrayArgs.Parse(a.ToArray());
      TrayInfo info = t.ToTrayInfo("0.1.0", "C:\\x\\OpenDots.exe");
      string what = "[" + string.Join(" ", a.ToArray()) + "]";
      Eq(info.AutoOpen, t.SignalOpenToRunningTray, "同一个条件 " + what);
      Eq(t.AutoOpen, info.AutoOpen, "ToTrayInfo 的 AutoOpen " + what);
      Eq(t.LaunchedBy, info.LaunchedBy, "ToTrayInfo 的 launchedBy " + what);
    }
    True(TrayArgs.Parse(new string[0]).SignalOpenToRunningTray, "手动启动：转给已有的托盘打开");
    True(TrayArgs.Parse(new string[] { "--after-install" }).SignalOpenToRunningTray, "装完：转给它打开");
    True(!TrayArgs.Parse(new string[] { "--after-upgrade" }).SignalOpenToRunningTray, "升级完：不让它开浏览器");
    True(!TrayArgs.Parse(new string[] { "--autostart" }).SignalOpenToRunningTray, "登录自启：不让它开");
    string program = Src("Program.cs"), app = Src("TrayApp.cs");
    True(program.Contains("SingleInstance.Acquire(args.SignalOpenToRunningTray, Native.AllowAnyForeground, log.Write)"), "Program 用 SignalOpenToRunningTray 决定要不要转给它打开，转之前交前台权限");
    True(!program.Contains("!args.Autostart") && !program.Contains("args.AutoOpen"), "Program 不再自己拼条件");
    True(app.Contains("args.ToTrayInfo(") && !app.Contains("info.AutoOpen ="), "TrayApp 的 AutoOpen 只从 ToTrayInfo 来");
  }

  static void ReviewEndSession() {
    Sim s = new Sim("autostart", false);
    s.Do(0, "start"); s.Do(1, "hello"); s.Do(2, "state open agents=2");
    Eq(SessionEndWait(s, 1000), 4000, "还没注销时按现在算，最多 4 秒");
    Eq("Send:shutdown/session_end", Summary(s.Do(1000, "endsession")), "直接来 WM_ENDSESSION：发 session_end，有 Agent 也不问");
    Eq(4000, s.Core.SessionEndRemainingMs(1000), "从这时起最多等 4 秒");
    Eq(1500, s.Core.SessionEndRemainingMs(3500), "过了 2.5 秒剩 1.5 秒");
    Eq(0, s.Core.SessionEndRemainingMs(9000), "过了 4 秒就是 0");
    Eq("-", Summary(s.Do(1200, "endsession")), "再来一次不重复发");
    Eq(1500, s.Core.SessionEndRemainingMs(3500), "再来一次也不重新计时");
    Eq("ExitTray:0", Summary(s.Do(5000, "tick")), "4 秒到了放手");
    // 正常顺序：先 QUERY 再 END。QUERY 什么都不停（审查 tray-endsession-cancel），END 才发，等待从 END 算起
    s = new Sim("autostart", false);
    s.Do(0, "start"); s.Do(1, "hello"); s.Do(2, "state open");
    Eq("-", Summary(s.Do(1000, "session")), "WM_QUERYENDSESSION 不发 shutdown");
    Eq(SupervisorPhase.Running, s.Core.Phase, "QUERY 以后还在跑");
    Eq(null, s.Core.QuitReason, "QUERY 不算开始退出");
    Eq("Send:shutdown/session_end", Summary(s.Do(2500, "endsession")), "WM_ENDSESSION 才发");
    Eq(4000, s.Core.SessionEndRemainingMs(2500), "从 END 算起最多 4 秒（QUERY 到 END 之间被挡住多久都不吃掉这 4 秒）");
    Eq("-", Summary(s.Do(2600, "session")), "END 以后再来 QUERY：什么也不做");
    // 你点了退出、服务还没退时直接来了 WM_ENDSESSION：补发 session_end
    s = new Sim("autostart", false);
    s.Do(0, "start"); s.Do(1, "hello"); s.Do(2, "state open");
    Eq("Send:shutdown/user", Summary(s.Do(1000, "quitc")), "先是你点的退出");
    Eq("Send:shutdown/session_end", Summary(s.Do(2000, "endsession")), "补发 session_end");
    Eq("ExitTray:0", Summary(s.Do(6000, "tick")), "4 秒后放手（不等 30 秒）");
    // 服务已经停下（启动失败）时：直接退
    s = new Sim("autostart", false);
    s.Do(0, "start"); s.Do(1, "exit 1");
    Eq("ExitTray:0", Summary(s.Do(100, "endsession")), "停下时直接退");
    string app = Src("TrayApp.cs");
    True(app.Contains("core.SessionEnded(Now())") && app.Contains("core.SessionEndRemainingMs(Now())"), "TrayApp 的 WM_ENDSESSION 走这两个");
  }

  // 审查 tray-endsession-cancel：QUERY 以后注销被取消（WM_ENDSESSION 的 wParam 为 FALSE），托盘和服务都照常在。
  // 每种起点：QUERY、取消都不发 shutdown、不退、阶段不变；之后真注销一次照常发 session_end
  static void ReviewEndSessionCancel() {
    string[][] starts = {
      new string[] { "运行中、有 Agent", "start", "hello", "state open agents=2" },
      new string[] { "还在 starting", "start", "hello", "state starting nourl" },
      new string[] { "hello 之前", "start" },
      new string[] { "锁定", "start", "hello", "state locked" },
      new string[] { "等重启的 2 秒里", "start", "hello", "exit 70" },
      new string[] { "停下了", "start", "exit 1" },
    };
    foreach (string[] st in starts) {
      Sim s = new Sim("user", true);
      long t = 0;
      for (int i = 1; i < st.Length; i++) s.Do(t++, st[i]);
      SupervisorPhase before = s.Core.Phase;
      int gen = s.Core.Generation;
      List<Effect> fx = s.Do(100, "session");
      fx.AddRange(s.Do(200, "endcancel"));
      foreach (Effect e in fx) True(e.Kind == EffectKind.Log, st[0] + "：QUERY、取消只记日志，实际有 " + e.Kind);
      Eq(before, s.Core.Phase, st[0] + "：阶段不变");
      Eq(gen, s.Core.Generation, st[0] + "：没有换一代");
      Eq(null, s.Core.QuitReason, st[0] + "：没开始退出");
      Eq("-", Summary(s.Do(900, "tick")), st[0] + "：取消以后 4 秒那一档不在");
      Eq(4000, s.Core.SessionEndRemainingMs(5000), st[0] + "：没记下注销的时间");
      List<Effect> end = s.Do(6000, "endsession");
      if (before == SupervisorPhase.Stopped || before == SupervisorPhase.RestartWait) Eq("ExitTray:0", Summary(end), st[0] + "：真注销时服务不在，直接退");
      else Eq("Send:shutdown/session_end", Summary(end), st[0] + "：真注销时照常发 session_end");
    }
    // 取消的日志：照常运行
    Sim c = new Sim("user", true);
    c.Do(0, "start"); c.Do(1, "hello");
    List<Effect> q = c.Do(2, "session"), x = c.Do(3, "endcancel");
    True(q.Count == 1 && q[0].Text.Contains("WM_QUERYENDSESSION") && q[0].Text.Contains("先不停"), "QUERY 的日志：" + (q.Count > 0 ? q[0].Text : ""));
    True(x.Count == 1 && x[0].Text.Contains("被取消") && x[0].Text.Contains("照常运行"), "取消的日志：" + (x.Count > 0 ? x[0].Text : ""));
    // TrayApp、SessionWindow：QUERY 只调 SessionQuery、答 1；END 把 wParam 交下去，FALSE 走 SessionCancelled
    string app = Src("TrayApp.cs");
    int qAt = app.IndexOf("void OnQueryEndSession()", StringComparison.Ordinal);
    int eAt = app.IndexOf("void OnEndSession(bool ending)", StringComparison.Ordinal);
    True(qAt >= 0 && eAt > qAt, "TrayApp 有 OnQueryEndSession、OnEndSession(bool)");
    string query = app.Substring(qAt, eAt - qAt);
    True(query.Contains("core.SessionQuery(Now())") && !query.Contains("RequestQuit") && !query.Contains("SessionEnded"), "QUERY 只调 SessionQuery：" + query);
    string endBody = app.Substring(eAt, app.IndexOf("core.SessionEnded(Now())", eAt, StringComparison.Ordinal) - eAt);
    True(endBody.Contains("if (!ending)") && endBody.Contains("core.SessionCancelled(Now())") && endBody.Contains("return;"), "wParam 为 FALSE 走 SessionCancelled、不往下：" + endBody);
    True(app.Contains("onEnd(m.WParam != IntPtr.Zero)") && app.Contains("if (m.Msg == WM_ENDSESSION) {"), "SessionWindow 两种 WM_ENDSESSION 都交下去");
    True(app.Contains("m.Result = new IntPtr(1);   // 不拦着注销"), "QUERY 照旧答 1");
    True(!Src("TrayCore.cs").Contains("SessionEnding("), "没有在 QUERY 时就退的旧入口");
  }

  // 前台锁：常驻的托盘起浏览器之前把权限转出去；后台出事弹的"已停下"窗口置顶（和核对窗口一样）。效果只有真 Windows 上看得到，这里查源码
  static void ReviewForegroundLock() {
    string app = Src("TrayApp.cs"), native = Src("Native.cs"), dialogs = Src("Dialogs.cs");
    True(native.Contains("const int ASFW_ANY = -1;") && native.Contains("AllowSetForegroundWindow(ASFW_ANY)"), "Native 交给任何进程（ASFW_ANY）");
    True(native.Contains("catch (Exception) { return false; }"), "不是 Windows、调用失败都不抛");
    int open = app.IndexOf("void ShellOpen(string target) {", StringComparison.Ordinal);
    True(open >= 0, "有 ShellOpen");
    int grant = app.IndexOf("Native.AllowAnyForeground();", open, StringComparison.Ordinal);
    int start = app.IndexOf("Process.Start(psi)", open, StringComparison.Ordinal);
    True(grant > open && start > grant, "ShellOpen 先交权限再 ShellExecute");
    int stopped = app.IndexOf("void ShowStopped(StoppedInfo s) {", StringComparison.Ordinal);
    int next = app.IndexOf("void ShowPairConfirm(", StringComparison.Ordinal);
    True(stopped >= 0 && next > stopped, "有 ShowStopped");
    string body = app.Substring(stopped, next - stopped);
    True(body.Contains("}, true);   // 置顶") && !body.Contains("}, false);"), "已停下的窗口置顶：" + body);
    True(dialogs.Contains("TopMost = topMost;") && dialogs.Contains("TopMost = true;"), "PromptForm 照参数置顶，核对窗口照旧置顶");
    int notice = app.IndexOf("void ShowNotice(", StringComparison.Ordinal);
    True(notice >= 0 && app.IndexOf("delegate(int i) { notices.Remove(f); }, true);", notice, StringComparison.Ordinal) > notice, "提示窗口照旧置顶");
  }

  static void ReviewClipboardContended() {
    const string url = "http://127.0.0.1:7787/pair";
    string pairing = "line {\"t\":\"pairing\",\"url\":\"" + url + "\"}";
    Sim s = new Sim("autostart", false);
    s.Do(0, "start"); s.Do(1, "hello"); s.Do(2, "state open");
    Eq("Send:pairing", Summary(s.Do(3, "paircopy")), "按住 Shift");
    Eq("CopyUrl:" + url, Summary(s.Do(4, pairing)), "复制");
    // 一直被占着：隔 400 毫秒再试两次，第三次失败弹窗
    Eq("-", Summary(s.Do(10, "copyfail " + url)), "第 1 次失败：先不说");
    Eq("-", Summary(s.Do(409, "tick")), "不到 400 毫秒不试");
    Eq("CopyUrl:" + url, Summary(s.Do(410, "tick")), "400 毫秒后再试");
    Eq("-", Summary(s.Do(411, "tick")), "只试一次");
    Eq("-", Summary(s.Do(420, "copyfail " + url)), "第 2 次失败");
    Eq("CopyUrl:" + url, Summary(s.Do(820, "tick")), "再试");
    List<Effect> fx = s.Do(830, "copyfail " + url);
    Eq("ShowNotice", Summary(fx), "第 3 次失败：弹窗告诉你");
    Effect n = Find(fx, EffectKind.ShowNotice)[0];
    Eq(TrayCore.CopyFailedTitle, n.Title, "标题");
    True(n.Text.Contains("剪贴板") && n.Text.Contains("Shift") && n.Text.Contains(url) && n.Text.Contains("原来的内容"), "正文说清楚了：" + n.Text);
    True(Find(fx, EffectKind.Log)[0].Text.Contains("剪贴板打不开"), "原因进日志");
    Eq("-", Summary(s.Do(5000, "tick")), "不再试");
    Eq(TrayCore.CopyFailedText(url), n.Text, "正文就是 CopyFailedText");
    // 再试一次就成了：弹"已复制"的气泡（本地气泡，点它照"打开"）
    s.Do(6000, "paircopy");
    Eq("CopyUrl:" + url, Summary(s.Do(6001, pairing)), "又复制");
    Eq("-", Summary(s.Do(6002, "copyfail " + url)), "失败一次");
    Eq("CopyUrl:" + url, Summary(s.Do(6402, "tick")), "再试");
    Eq("ShowBalloon:local", Summary(s.Do(6403, "copyok")), "成了：气泡");
    Eq("-", Summary(s.Do(7000, "tick")), "成了就不再试");
    Eq("Send:open", Summary(s.Do(7001, "click")), "点气泡照打开");
    // 一次就成：照样弹气泡
    s.Do(8000, "paircopy"); s.Do(8001, pairing);
    Eq("ShowBalloon:local", Summary(s.Do(8002, "copyok")), "一次就成");
    // 失败了两次、还等着再试时你又按住 Shift 点了一次：旧的作废，重新计数
    s.Do(9000, "paircopy"); s.Do(9001, pairing);
    s.Do(9002, "copyfail " + url); s.Do(9402, "tick"); s.Do(9403, "copyfail " + url);
    s.Do(9500, "paircopy");
    Eq("CopyUrl:" + url, Summary(s.Do(9501, pairing)), "新的一次复制");
    Eq("-", Summary(s.Do(9803, "tick")), "旧的那次再试作废了");
    Eq("-", Summary(s.Do(9502, "copyfail " + url)), "新的一次第 1 次失败：先不说（重新计数）");
    Eq("CopyUrl:" + url, Summary(s.Do(9902, "tick")), "新的一次再试");
    // 正在退出：不再试、不弹
    s.Do(9903, "copyfail " + url);
    s.Do(9950, "quitc");
    Eq("-", Summary(s.Do(10400, "tick")), "退出时不再试");
    Eq("-", Summary(s.Do(10500, "copyfail " + url)), "退出时失败了也不弹窗");
    Eq("-", Summary(s.Do(10501, "copyok")), "退出时成了也不弹气泡");
    // 气泡的文字
    Balloon b = Balloons.Copied();
    True(b.Title.Length > 0 && b.Title.Length <= Balloons.TitleMax && b.Text.Length > 0 && b.Text.Length <= Balloons.TextMax, "气泡文字不空、不超");
    // TrayApp：CopyUrl 走 CopyToClipboard，失败交给 CopyFailed，成了交给 CopyDone，不再用 Clipboard.SetText（重试次数由自己定）
    string app = Src("TrayApp.cs");
    True(app.Contains("case EffectKind.CopyUrl: CopyToClipboard(e.Text); break;"), "CopyUrl 走 CopyToClipboard");
    True(app.Contains("Clipboard.SetDataObject(data, true, ClipboardTries, ClipboardTryDelayMs);") && !app.Contains("Clipboard.SetText("), "自己定重试次数");
    True(app.Contains("Apply(core.CopyFailed(Now(), text,") && app.Contains("Apply(core.CopyDone(Now()));"), "成败都交给 TrayCore");
  }

  static void ReviewEnvDuplicates() {
    System.Collections.Hashtable env = new System.Collections.Hashtable();
    env["Path"] = "C:\\a"; env["PATH"] = "C:\\b"; env["TMP"] = "t1"; env["tmp"] = "t2"; env["Other"] = "o";
    env["X"] = "1"; env["x"] = "1"; env["A"] = "1"; env["a"] = "2"; env["Empty"] = "";
    // lookup 照 Windows 的 GetEnvironmentVariable：不分大小写，给环境块里第一个对上的
    Func<string, string> lookup = delegate(string name) {
      switch (name.ToUpperInvariant()) {
        case "PATH": return "C:\\b";
        case "TMP": return "t2";
        case "X": return "1";
        case "A": return null;   // 对不上（不该有的情况）：留名字排在前面的
      }
      return (string)env[name];
    };
    List<string> dups = new List<string>();
    List<KeyValuePair<string, string>> r = ServiceHost.MergeEnvironment(env, lookup, dups);
    Eq("A=1|Empty=|Other=o|PATH=C:\\b|X=1|tmp=t2", JoinEnv(r), "每组一项，留托盘读到的那个值，按名字排好");
    dups.Sort(StringComparer.Ordinal);
    Eq("A、a 留 A|PATH、Path 留 PATH|TMP、tmp 留 tmp|X、x 留 X", string.Join("|", dups.ToArray()), "只记名字");
    foreach (string d in dups) True(!d.Contains("C:\\") && !d.Contains("t1") && !d.Contains("t2"), "不记值：" + d);
    // 托盘读到的是 Path 那一项时就留 Path
    Eq("Path=C:\\a", JoinEnv(ServiceHost.MergeEnvironment(Pairs("PATH", "C:\\b", "Path", "C:\\a"), delegate(string n) { return "C:\\a"; }, null)), "留值对上的那一项");
    // 确定：放进去的顺序不同，结果一样
    for (int seed = 0; seed < 20; seed++) {
      List<string> names = new List<string>(new string[] { "Path", "PATH", "TMP", "tmp", "Other", "X", "x", "A", "a", "Empty" });
      Random rnd = new Random(seed);
      System.Collections.Hashtable h = new System.Collections.Hashtable();
      while (names.Count > 0) { int i = rnd.Next(names.Count); h[names[i]] = env[names[i]]; names.RemoveAt(i); }
      Eq("A=1|Empty=|Other=o|PATH=C:\\b|X=1|tmp=t2", JoinEnv(ServiceHost.MergeEnvironment(h, lookup, null)), "顺序 " + seed);
    }
    // 没有重复：原样（只是排好）
    List<string> none = new List<string>();
    Eq("A=1|B=2", JoinEnv(ServiceHost.MergeEnvironment(Pairs("B", "2", "A", "1"), delegate(string n) { return null; }, none)), "没有重复");
    Eq(0, none.Count, "没有重复时不记");
    // ServiceHost：SetEnvironment 不再直接改 psi.EnvironmentVariables，经 ChildEnvironment：接住 ArgumentException 再取一次、清空、重填
    string host = Src("ServiceHost.cs");
    int set = host.IndexOf("public void SetEnvironment(", StringComparison.Ordinal);
    int child = host.IndexOf("StringDictionary ChildEnvironment() {", StringComparison.Ordinal);
    int merge = host.IndexOf("public static List<KeyValuePair<string, string>> MergeEnvironment(", StringComparison.Ordinal);
    True(set >= 0 && child > set && merge > child, "三个都在");
    string setBody = host.Substring(set, child - set), childBody = host.Substring(child, merge - child);
    True(setBody.Contains("ChildEnvironment()") && !setBody.Contains("psi.EnvironmentVariables"), "SetEnvironment 经 ChildEnvironment");
    True(childBody.Contains("catch (ArgumentException e)") && childBody.Contains("try { env = psi.EnvironmentVariables; } catch (ArgumentException) { env = null; }")
      && childBody.Contains("env.Clear();") && childBody.Contains("MergeEnvironment(Environment.GetEnvironmentVariables(), Environment.GetEnvironmentVariable, duplicates)"),
      "接住、再取一次、清空、按 MergeEnvironment 重填：" + childBody);
    int other = host.IndexOf("EnvironmentVariables", merge, StringComparison.Ordinal);
    True(other < 0, "别处不碰 EnvironmentVariables");
  }

  static string JoinEnv(List<KeyValuePair<string, string>> r) {
    List<string> parts = new List<string>();
    foreach (KeyValuePair<string, string> kv in r) parts.Add(kv.Key + "=" + kv.Value);
    return string.Join("|", parts.ToArray());
  }

  static System.Collections.Hashtable Pairs(params string[] kv) {
    System.Collections.Hashtable h = new System.Collections.Hashtable();
    for (int i = 0; i + 1 < kv.Length; i += 2) h[kv[i]] = kv[i + 1];
    return h;
  }

  static int SessionEndWait(Sim s, long now) { return s.Core.SessionEndRemainingMs(now); }

  static void ReviewHelloVersionFirst() {
    string[] other = {
      "{\"t\":\"hello\",\"v\":2}",
      "{\"t\":\"hello\",\"v\":2,\"version\":{\"major\":1},\"pid\":\"abc\",\"node\":null,\"extra\":[1]}",
      "{\"t\":\"hello\",\"v\":0,\"version\":\"0.0.1\"}",
      "{\"t\":\"hello\",\"v\":-3,\"ver\":\"x\"}",
    };
    foreach (string l in other) {
      Decoded d = Protocol.DecodeServiceLine(l);
      Eq(DecodeKind.Message, d.Kind, "别的版本也解得出来：" + l);
      True(d.Message.V != Protocol.Version, "v");
    }
    Decoded k = Protocol.DecodeServiceLine("{\"t\":\"hello\",\"v\":2,\"version\":\"9.0.0\",\"pid\":7,\"node\":\"v30\"}");
    True(k.Message.Version == "9.0.0" && k.Message.Pid == 7 && k.Message.Node == "v30", "别的版本的其余字段能取就取");
    string[] bad = {
      "{\"t\":\"hello\",\"v\":1}",
      "{\"t\":\"hello\",\"v\":1,\"version\":1,\"pid\":1,\"node\":\"x\"}",
      "{\"t\":\"hello\",\"v\":1,\"version\":\"0.1.0\",\"pid\":\"1\",\"node\":\"x\"}",
      "{\"t\":\"hello\",\"v\":\"2\",\"version\":\"0.1.0\",\"pid\":1,\"node\":\"x\"}",
      "{\"t\":\"hello\",\"v\":1.5}",
      "{\"t\":\"hello\",\"v\":null}",
      "{\"t\":\"hello\"}",
    };
    foreach (string l in bad) Eq("bad_fields", Protocol.DecodeServiceLine(l).Reason, "v 是 1 时其余字段照旧严格、v 不是整数是坏行：" + l);
    // 接到 TrayCore：关 stdin，退出后弹版本不一致，不重启
    Sim s = new Sim("autostart", false);
    s.Do(0, "start");
    Eq("CloseStdin", Summary(s.Do(1, "line {\"t\":\"hello\",\"v\":2,\"newField\":{}}")), "认出版本不一致");
    List<Effect> fx = s.Do(2, "exit 0");
    Eq("ShowStopped:VersionMismatch", Summary(fx), "退出后弹窗");
    True(Find(fx, EffectKind.ShowStopped)[0].Stop.Text.Contains("协议 2"), "写了服务的协议版本");
    Eq("-", Summary(s.Do(5000, "tick")), "不重启");
  }

  static void ReviewDialogDefaults() {
    StoppedInfo fatal = new StoppedInfo();
    fatal.Kind = StopKind.Fatal;
    fatal.ViewLog = true;
    DialogButtons b = DialogButtons.Stopped(fatal);
    Eq("重试,查看日志,退出", string.Join(",", b.Texts), "启动失败的按钮");
    Eq("重试", b.Texts[b.Default], "启动失败：默认重试");
    Eq("退出", b.Texts[b.Quit], "退出按钮");
    Eq("查看日志", b.Texts[b.KeepOpen], "不关窗口的按钮");
    StoppedInfo git = new StoppedInfo();
    git.Kind = StopKind.Fatal;
    git.GitDownload = true;
    b = DialogButtons.Stopped(git);
    Eq("重试,下载 Git,退出", string.Join(",", b.Texts), "git 的按钮");
    Eq("重试", b.Texts[b.Default], "git：默认重试");
    StoppedInfo loop = new StoppedInfo();
    loop.Kind = StopKind.CrashLoop;
    loop.ViewLog = true;
    Eq("重新启动", DialogButtons.Stopped(loop).Texts[DialogButtons.Stopped(loop).Default], "反复崩溃：默认重新启动");
    StoppedInfo bare = new StoppedInfo();
    bare.Kind = StopKind.LaunchError;
    b = DialogButtons.Stopped(bare);
    Eq("重试,退出", string.Join(",", b.Texts), "没有第三个按钮");
    True(b.Default == 0 && b.Quit == 1 && b.KeepOpen == -1, "默认重试");
    DialogButtons q = DialogButtons.QuitConfirm();
    Eq("退出,不退出", string.Join(",", q.Texts), "退出确认的按钮");
    Eq("不退出", q.Texts[q.Default], "退出确认：默认不退出");
    True(q.Default != q.Quit, "默认按钮不是退出");
    Eq(0, DialogButtons.Single("知道了").Default, "一个按钮");
    // TrayCore 实际给出的几种停下：默认按钮都不是"退出"
    string[][] flows = { new string[] { "start", "exit 1" }, new string[] { "start", "launchfail" }, new string[] { "start", "hello2", "exit 0" },
                         new string[] { "start", "exit 70", "tick", "exit 70", "tick", "exit 70", "tick", "exit 70" } };
    foreach (string[] flow in flows) {
      Sim s = new Sim("autostart", false);
      long t = 0;
      List<Effect> last = null;
      foreach (string step in flow) { List<Effect> fx = s.Do(t, step); t += 3000; if (Find(fx, EffectKind.ShowStopped).Count > 0) last = fx; }
      True(last != null, "停下了：" + string.Join(" ", flow));
      DialogButtons d = DialogButtons.Stopped(Find(last, EffectKind.ShowStopped)[0].Stop);
      True(d.Default != d.Quit && (d.Texts[d.Default] == "重试" || d.Texts[d.Default] == "重新启动"), "默认按钮：" + string.Join(" ", flow));
    }
    // WinForms 那一半（初始焦点、回车）：照源文件查用的是 spec.Default；真的焦点在 wine 冒烟里用 FocusProbe 查（C、E、I 场景），Windows 上 W 项再看
    string dlg = Src("Dialogs.cs"), app = Src("TrayApp.cs");
    True(dlg.Contains("AcceptButton = defaultButton;") && dlg.Contains("ActiveControl = defaultButton;") && dlg.Contains("defaultButton.Select();"),
         "PromptForm 的回车、初始焦点都给默认按钮");
    True(!dlg.Contains("if (i == 0) AcceptButton"), "不再把第一个按钮当回车键");
    True(dlg.Contains("ActiveControl = no;") && dlg.Contains("noButton.Select();") && !dlg.Contains("AcceptButton = yes"), "配对窗口的初始焦点是\"不是\"，没有回车键");
    // ActiveControl 要在按钮加进窗口以后设，之前设会抛 ArgumentException、窗口弹不出来（wine 冒烟 I 场景抓到过）
    True(After(dlg, "class PromptForm", "Controls.Add(root);", "ActiveControl = defaultButton;"), "PromptForm：先 Controls.Add(root) 再设 ActiveControl");
    True(After(dlg, "class PairConfirmForm", "Controls.Add(root);", "ActiveControl = no;"), "PairConfirmForm：先 Controls.Add(root) 再设 ActiveControl");
    True(app.Contains("DialogButtons.Stopped(s)") && app.Contains("DialogButtons.QuitConfirm()"), "TrayApp 的两个窗口用这里的按钮");
  }

  /// <summary>源文件里 section 之后，first 出现在 second 之前（两个都要有）。</summary>
  static bool After(string text, string section, string first, string second) {
    int s = text.IndexOf(section, StringComparison.Ordinal);
    if (s < 0) return false;
    int a = text.IndexOf(first, s, StringComparison.Ordinal), b = text.IndexOf(second, s, StringComparison.Ordinal);
    return a >= 0 && b >= 0 && a < b;
  }

  static void ReviewSingleInstance() {
    string tag = "OpenDots.Test." + Process.GetCurrentProcess().Id + "." + Guid.NewGuid().ToString("N").Substring(0, 8);
    List<string> logs = new List<string>();
    Action<string> log = delegate(string s) { logs.Add(s); };
    // 正常：第一个抢到；第二个返回 null，signalOpen 为 true 时给第一个发"打开"，false 时不发
    string mx = "Local\\" + tag, ev = mx + ".Open", qv = mx + ".Quit";
    SingleInstance first = SingleInstance.Acquire(mx, ev, qv, true, log);
    True(first != null, "第一个抢到");
    using (EventWaitHandle open = EventWaitHandle.OpenExisting(ev)) {
      True(SingleInstance.Acquire(mx, ev, qv, false, log) == null, "第二个（不转打开）返回 null");
      True(!open.WaitOne(0), "signalOpen=false 不发打开");
      True(SingleInstance.Acquire(mx, ev, qv, true, log) == null, "第二个（转打开）返回 null");
      True(open.WaitOne(0), "signalOpen=true 发了打开");
    }
    True(logs.Exists(delegate(string l) { return l.Contains("不打开"); }) && logs.Exists(delegate(string l) { return l.Contains("转给它打开"); }), "两种都记了日志");
    // 审查 tray-second-instance-foreground：转给它打开之前先交前台权限（发信号之前），不转的时候不交
    using (EventWaitHandle open = EventWaitHandle.OpenExisting(ev)) {
      List<string> order = new List<string>();
      Func<bool> grant = delegate { order.Add(open.WaitOne(0) ? "交权限时已经发了信号" : "交权限"); return true; };
      logs.Clear();
      True(SingleInstance.Acquire(mx, ev, qv, false, grant, log) == null, "不转打开：返回 null");
      Eq("", string.Join(",", order.ToArray()), "不转打开时不交权限");
      True(!open.WaitOne(0), "也没发信号");
      True(SingleInstance.Acquire(mx, ev, qv, true, grant, log) == null, "转打开：返回 null");
      Eq("交权限", string.Join(",", order.ToArray()), "交了一次，在发信号之前");
      True(open.WaitOne(0), "然后发了信号");
      True(logs.Exists(delegate(string l) { return l.Contains("转给它打开") && l.Contains("前台权限交出去了"); }), "日志记了交成了：" + string.Join(" | ", logs.ToArray()));
      logs.Clear();
      True(SingleInstance.Acquire(mx, ev, qv, true, delegate { return false; }, log) == null, "交不成也照常转");
      True(open.WaitOne(0), "交不成照样发信号");
      True(logs.Exists(delegate(string l) { return l.Contains("前台权限没交成"); }), "日志记了没交成：" + string.Join(" | ", logs.ToArray()));
    }
    // 同名的是别的类型（WaitHandleCannotBeOpenedException）：记日志、返回 null，不抛出去
    string mx2 = "Local\\" + tag + ".b", ev2 = mx2 + ".Open", qv2 = mx2 + ".Quit";
    logs.Clear();
    using (Semaphore squat = new Semaphore(1, 1, ev2)) {
      SingleInstance r = SingleInstance.Acquire(mx2, ev2, qv2, true, log);
      True(r == null, "打不开时照已有实例处理");
      True(logs.Count == 1 && logs[0].Contains("打不开") && logs[0].Contains("同名的是别的类型"), "记了原因：" + string.Join(" | ", logs.ToArray()));
      Mutex left;
      True(!Mutex.TryOpenExisting(mx2, out left), "没有留下互斥量（下次能正常起）");
    }
    True(SingleInstance.Acquire(mx2, ev2, qv2, true, log) != null, "占着的东西没了以后能正常抢到");
    // --quit：Quit 事件的名字被别的类型占着：不抛出去，退出码 0 或 1，记一行日志
    string mx3 = "Local\\" + tag + ".c", qv3 = mx3 + ".Quit";
    logs.Clear();
    using (Semaphore squat = new Semaphore(1, 1, qv3)) {
      int code = SingleInstance.Quit(mx3, qv3, 1, log);
      True(code == 0 || code == 1, "退出码：" + code);
      True(logs.Count >= 1, "记了日志");
      Console.WriteLine("     （Quit 事件被别的类型占着时：退出码 " + code + "，" + logs[0] + "）");
    }
    // 没有托盘：0
    logs.Clear();
    Eq(0, SingleInstance.Quit("Local\\" + tag + ".none", "Local\\" + tag + ".none.Quit", 1, log), "没有托盘时 --quit 是 0");
    // 没有权限（UnauthorizedAccessException，被提权的实例占着）mono 上造不出来：两处都和上面同一个 catch 结构，Windows 上 W 项再看
    True(Src("SingleInstance.cs").Contains("catch (UnauthorizedAccessException e)"), "两种异常都接住");
  }

  // 正在跑的进程："?" 是读不到路径（null），"<空>" 是读到空串，别的是路径；进程号从 100 起
  static List<RunningTray> Trays(string spec) {
    List<RunningTray> r = new List<RunningTray>();
    if (spec.Length == 0) return r;
    string[] paths = spec.Split('|');
    for (int i = 0; i < paths.Length; i++) r.Add(new RunningTray(100 + i, paths[i] == "?" ? null : paths[i] == "<空>" ? "" : paths[i]));
    return r;
  }

  static void ReviewOnlySelf() {
    const string me = @"C:\Users\a\AppData\Local\Programs\OpenDots\OpenDots.exe";
    const string zip = @"D:\tools\OpenDots\OpenDots.exe";
    const string zip2 = @"E:\OpenDots 2\OpenDots.exe";
    // 退出码约定（安装程序照这个分，F 块）
    Eq(0, SingleInstance.QuitExited, "0 已退");
    Eq(1, SingleInstance.QuitFailed, "1 超时或打不开");
    Eq(3, SingleInstance.QuitOtherCopy, "3 是另一份");
    Eq(4, SingleInstance.QuitUnknownCopy, "4 确定不了");
    // 每行：自己的路径（<null> 是读不到）| 互斥量在不在 | 正在跑的 | 结果 | 说明
    string[][] table = {
      new string[] { me, "y", me, "send:0", "只有这一份：发" },
      new string[] { me, "y", me.ToUpperInvariant(), "send:0", "大小写不同照样是这一份" },
      new string[] { me, "y", @"c:\users\A\appdata\local\programs\opendots\opendots.EXE", "send:0", "混着大小写" },
      new string[] { me, "y", zip, "no:3", "另一份：不发，3" },
      new string[] { me, "y", zip + "|" + zip2, "no:3", "两份别的：3" },
      new string[] { me, "y", zip + "|" + me, "send:0", "有一个是这一份就发" },
      new string[] { me, "y", me + "|" + zip, "send:0", "顺序不要紧" },
      new string[] { me, "y", "?|" + me, "send:0", "有读不到的，但有一个确定是这一份：发" },
      new string[] { me, "y", "?", "no:4", "读不到路径：4" },
      new string[] { me, "y", "<空>", "no:4", "读到空串当读不到" },
      new string[] { me, "y", zip + "|?", "no:4", "另一份加读不到的：4（读不到的可能就是这一份）" },
      new string[] { me, "y", "", "no:4", "找不到进程、互斥量还在：4" },
      new string[] { me, "n", "", "no:0", "找不到进程、互斥量也没了：托盘已经退了，0，不发" },
      new string[] { me, "n", zip, "no:3", "互斥量只在一个进程都没有时看" },
      new string[] { me, "n", "?", "no:4", "互斥量没了也不改读不到的结论" },
      new string[] { me, "y", me + ".old", "no:3", "前缀一样不算" },
      new string[] { me, "y", @"C:\Users\a\AppData\Local\Programs\OpenDots 2\OpenDots.exe", "no:3", "隔壁目录不算" },
      new string[] { "<null>", "y", me, "no:4", "自己的路径读不到：4" },
      new string[] { "", "y", me, "no:4", "自己的路径是空串：4" },
      new string[] { "<null>", "n", "", "no:4", "自己的路径读不到时先报 4" },
    };
    foreach (string[] row in table) {
      string self = row[0] == "<null>" ? null : row[0];
      OnlySelfDecision d = SingleInstance.DecideOnlySelf(Trays(row[2]), self, row[1] == "y");
      Eq(row[3], (d.Send ? "send:" : "no:") + d.ExitCode, row[4]);
      True(!string.IsNullOrEmpty(d.Message) && d.Message.StartsWith("--quit："), row[4] + "：有日志（" + d.Message + "）");
    }
    // 日志的字
    Eq("--quit：正在跑的是另一份 OpenDots（" + zip + "），不让它退出", SingleInstance.DecideOnlySelf(Trays(zip), me, true).Message, "3 的日志");
    Eq("--quit：正在跑的是另一份 OpenDots（" + zip + "；" + zip2 + "），不让它退出",
       SingleInstance.DecideOnlySelf(Trays(zip + "|" + zip.ToLowerInvariant() + "|" + zip2), me, true).Message, "几份别的都列出来、同一个不重复");
    string m4 = SingleInstance.DecideOnlySelf(Trays(zip + "|?"), me, true).Message;
    True(m4.Contains("读不到") && m4.Contains("进程 101") && m4.Contains("提权") && m4.Contains(zip) && m4.Contains(me) && m4.Contains("不让它退出"), "4（读不到）的日志：" + m4);
    string m4b = SingleInstance.DecideOnlySelf(Trays(""), me, true).Message;
    True(m4b.Contains("找不到正在跑的托盘进程") && m4b.Contains("不让它退出"), "4（找不到）的日志：" + m4b);
    True(SingleInstance.DecideOnlySelf(Trays(""), me, false).Message.Contains("已经退了"), "0 的日志");
    True(SingleInstance.DecideOnlySelf(Trays(me), me, true).Message.Contains(me), "发的时候记下是哪一份");
    List<RunningTray> withNull = Trays(me);
    withNull.Insert(0, null);
    True(SingleInstance.DecideOnlySelf(withNull, me, true).Send, "列表里的 null 跳过");

    // 走一遍 QuitCore（单测用自己的名字；列进程、读路径换成假的）
    string tag = "OpenDots.Test." + Process.GetCurrentProcess().Id + "." + Guid.NewGuid().ToString("N").Substring(0, 8);
    List<string> logs = new List<string>();
    Action<string> log = delegate(string x) { logs.Add(x); };
    Process cur = Process.GetCurrentProcess();
    Func<Process, Process[]> one = delegate(Process self) { return new Process[] { cur }; };
    Func<Process, Process[]> none = delegate(Process self) { return new Process[0]; };
    Func<Process, string> noRead = delegate(Process p) { throw new Exception("不带 --only-self 不该读路径"); };
    // 起一个会立即退出的子进程，当作“等它退”的对象。
    ProcessStartInfo dsi = Environment.OSVersion.Platform == PlatformID.Win32NT
      ? new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "cmd.exe"), "/d /c exit 0")
      : new ProcessStartInfo("mono", "--version");
    dsi.CreateNoWindow = true;
    dsi.UseShellExecute = false;
    dsi.RedirectStandardOutput = true;
    Process done = Process.Start(dsi);
    done.StandardOutput.ReadToEnd();
    done.WaitForExit();
    string mx = "Local\\" + tag + ".os", qv = mx + ".Quit";
    using (EventWaitHandle q = new EventWaitHandle(false, EventResetMode.AutoReset, qv))
    using (Mutex held = new Mutex(false, mx)) {
      logs.Clear();
      Eq(3, SingleInstance.Quit(mx, qv, 5, true, one, delegate(Process p) { return zip; }, me, log), "另一份：3");
      True(!q.WaitOne(0), "另一份：没发 Quit");
      True(logs.Contains("--quit：正在跑的是另一份 OpenDots（" + zip + "），不让它退出"), "另一份：日志 " + string.Join(" | ", logs.ToArray()));
      Eq(4, SingleInstance.Quit(mx, qv, 5, true, one, delegate(Process p) { return null; }, me, log), "读不到（进程还在）：4");
      True(!q.WaitOne(0), "读不到：没发");
      Eq(4, SingleInstance.Quit(mx, qv, 5, true, one, delegate(Process p) { return me; }, null, log), "自己的路径读不到：4");
      True(!q.WaitOne(0), "自己的读不到：没发");
      Eq(4, SingleInstance.Quit(mx, qv, 5, true, none, delegate(Process p) { return me; }, me, log), "找不到进程、互斥量在：4");
      True(!q.WaitOne(0), "找不到进程：没发");
      Eq(4, SingleInstance.Quit(mx, qv, 5, true, delegate(Process self) { return new Process[] { done }; }, delegate(Process p) { return null; }, me, log),
        "读不到路径、已经退了的进程不算，剩下一个都没有、互斥量在：4");
      True(!q.WaitOne(0), "没发");
      logs.Clear();
      Eq(0, SingleInstance.Quit(mx, qv, 5, true, delegate(Process self) { return new Process[] { done }; }, delegate(Process p) { return me.ToLowerInvariant(); }, me, log),
        "是这一份：发，等它退，0");
      True(q.WaitOne(0), "是这一份：发了 Quit");
      True(logs.Count >= 2 && logs[0].Contains("是这一份") && logs.Exists(delegate(string x) { return x.Contains("已通知托盘退出"); }), "先记认出来了，再记已通知：" + string.Join(" | ", logs.ToArray()));
      // 不带 --only-self：照旧，不读路径，直接发
      Eq(0, SingleInstance.Quit(mx, qv, 5, false, none, noRead, null, log), "不带 --only-self：照旧 0");
      True(q.WaitOne(0), "不带 --only-self：发了");
      Eq(1, SingleInstance.Quit(mx, qv, 0, false, one, noRead, null, log), "不带 --only-self：有进程也不读路径，照旧等它退（这里它不会退，等 0 秒：1）");
      True(q.WaitOne(0), "不带 --only-self：有进程也发了");
    }
    // 事件在、互斥量没了、找不到进程：托盘已经退了，0，不发
    string mx2 = "Local\\" + tag + ".os2", qv2 = mx2 + ".Quit";
    using (EventWaitHandle q2 = new EventWaitHandle(false, EventResetMode.AutoReset, qv2)) {
      logs.Clear();
      Eq(0, SingleInstance.Quit(mx2, qv2, 5, true, none, delegate(Process p) { return me; }, me, log), "托盘已经退了：0");
      True(!q2.WaitOne(0), "托盘已经退了：没发");
      True(logs.Exists(delegate(string x) { return x.Contains("已经退了"); }), "托盘已经退了：日志");
      Eq(3, SingleInstance.Quit(mx2, qv2, 5, true, one, delegate(Process p) { return zip; }, me, log), "互斥量没了也照样认另一份：3");
      // 读不到路径的：还活着的照算（4），已经退了的不算（剩下一个都没有、互斥量也没了：0）
      Eq(4, SingleInstance.Quit(mx2, qv2, 5, true, one, delegate(Process p) { return null; }, me, log), "读不到路径、进程还活着：照算，4");
      Eq(0, SingleInstance.Quit(mx2, qv2, 5, true, delegate(Process self) { return new Process[] { done }; }, delegate(Process p) { return null; }, me, log),
        "读不到路径、已经退了：不算，托盘已经退了，0");
      True(!q2.WaitOne(0), "这几次都没发");
    }
    // 没有托盘（事件都没有）：0，和不带 --only-self 一样
    Eq(0, SingleInstance.Quit("Local\\" + tag + ".none", "Local\\" + tag + ".none.Quit", 5, true, one, delegate(Process p) { return zip; }, me, log), "没有托盘：0");

    // 源码：先认人再发；真的读法两边一样（MainModule.FileName）；列的是同会话、同名的进程
    string src = Src("SingleInstance.cs");
    True(After(src, "static int QuitCore(", "OnlySelfDecision d = DecideOnlySelf(Describe(trays, pathOf), selfPath, MutexExists(mutexName));", "quit.Set();"), "QuitCore 在 Set 之前判断");
    True(After(src, "static int QuitCore(", "if (!d.Send) { quit.Close(); return d.ExitCode; }", "quit.Set();"), "不发就在 Set 之前返回");
    True(After(src, "static int QuitCore(", "quit = openQuit(quitName);", "OnlySelfDecision d"), "先打开 Quit 事件（没有就是没有托盘，0）");
    True(src.Contains("return Quit(MutexName, QuitEventName, waitSeconds, onlySelf, OtherTrays, MainModulePath, MainModulePath(Process.GetCurrentProcess()), log);"),
      "真的 --quit：列 OtherTrays，自己和别人都用 MainModulePath 读");
    True(src.Contains("ProcessModule m = p.MainModule;") && src.Contains("return m == null ? null : m.FileName;"), "读的是 MainModule.FileName");
    // 互斥量没有权限打开（提权的托盘占着）mono 上造不出来：算"在"（找不到进程时报 4，不报 0），只能查源码
    True(src.Replace("\r\n", "\n").Contains("      if (!Mutex.TryOpenExisting(mutexName, out m)) return false;\n    } catch (UnauthorizedAccessException) {\n      return true;\n    }"),
      "互斥量没有权限打开算在");
    True(src.Contains("Process.GetProcessesByName(self.ProcessName)") && src.Contains("sameSession = p.SessionId == self.SessionId"), "同名、同会话");
  }

  static void ReviewQuitElevated() {
    const string me = @"C:\Users\a\AppData\Local\Programs\OpenDots\OpenDots.exe";
    string tag = "OpenDots.Test." + Process.GetCurrentProcess().Id + "." + Guid.NewGuid().ToString("N").Substring(0, 8);
    string mx = "Local\\" + tag + ".pw2", qv = mx + ".Quit";
    List<string> logs = new List<string>();
    Action<string> log = delegate(string x) { logs.Add(x); };
    // 打不开事件时还没到认人那一步：列进程、读路径都不该调（调了就抛，测试失败）
    Func<Process, Process[]> noList = delegate(Process self) { throw new Exception("打不开 Quit 事件时不该列进程"); };
    Func<Process, string> noRead = delegate(Process p) { throw new Exception("打不开 Quit 事件时不该读路径"); };
    Func<string, EventWaitHandle> denied = delegate(string n) { throw new UnauthorizedAccessException("拒绝访问。"); };
    Func<string, EventWaitHandle> wrongType = delegate(string n) { throw new WaitHandleCannotBeOpenedException("同名的是别的类型"); };
    Func<string, EventWaitHandle> missing = delegate(string n) { return null; };
    // 提权运行的托盘（Quit 事件没有权限打开）：带 --only-self 认不出是哪一份，4，不发
    logs.Clear();
    Eq(4, SingleInstance.Quit(mx, qv, 5, true, denied, noList, noRead, me, log), "带 --only-self：4");
    Eq(1, logs.Count, "记一行：" + string.Join(" | ", logs.ToArray()));
    Eq("--quit：单实例的 Quit 事件打不开（没有权限，可能是提权运行的托盘），确定不了是不是这一份，不让它退出：拒绝访问。", logs[0], "日志的字");
    Eq(SingleInstance.QuitUnknownCopy, 4, "就是\"认不出\"的那个 4");
    // 不带 --only-self：照旧 1
    logs.Clear();
    Eq(1, SingleInstance.Quit(mx, qv, 5, false, denied, noList, noRead, null, log), "不带 --only-self：照旧 1");
    True(logs.Count == 1 && logs[0].StartsWith("--quit：单实例的事件、互斥量打不开（没有权限，可能是提权运行的托盘）："), "不带：日志照旧 " + string.Join(" | ", logs.ToArray()));
    // 同名的是别的类型：两种都照旧 1（不是提权的托盘：托盘自己也建不起来）
    Eq(1, SingleInstance.Quit(mx, qv, 5, true, wrongType, noList, noRead, me, log), "同名的是别的类型，带 --only-self：照旧 1");
    Eq(1, SingleInstance.Quit(mx, qv, 5, false, wrongType, noList, noRead, null, log), "同名的是别的类型，不带：照旧 1");
    // 没有事件：两种都是 0（没有托盘）
    Eq(0, SingleInstance.Quit(mx, qv, 5, true, missing, noList, noRead, me, log), "没有事件，带 --only-self：0");
    Eq(0, SingleInstance.Quit(mx, qv, 5, false, missing, noList, noRead, null, log), "没有事件，不带：0");
    // 打得开的照常往下走（真的事件、假的列进程）：另一份还是 3
    using (EventWaitHandle q = new EventWaitHandle(false, EventResetMode.AutoReset, qv)) {
      Eq(3, SingleInstance.Quit(mx, qv, 5, true, delegate(string n) { return EventWaitHandle.OpenExisting(n); },
        delegate(Process self) { return new Process[] { Process.GetCurrentProcess() }; }, delegate(Process p) { return @"D:\zip\OpenDots.exe"; }, me, log), "打得开：照常认人");
      True(!q.WaitOne(0), "没发");
    }
    // 源码：真的 --quit 用 OpenQuitEvent（TryOpenExisting，只打开不新建）；没有权限的接法只在 --only-self 时变，发信号之前
    string src = Src("SingleInstance.cs");
    True(src.Contains("return Quit(mutexName, quitName, waitSeconds, onlySelf, OpenQuitEvent, listOthers, pathOf, selfPath, log);"), "真的打开办法");
    True(src.Contains("return EventWaitHandle.TryOpenExisting(name, out h) ? h : null;"), "只打开已有的");
    True(After(src, "static int QuitCore(", "if (!onlySelf) throw;", "return QuitUnknownCopy;") && After(src, "static int QuitCore(", "return QuitUnknownCopy;", "quit.Set();"),
      "不带 --only-self 照旧抛给 Quit（1）；带的在发信号之前报 4");
  }

  static void ReviewUnexpectedExit() {
    // 起来过（state open）、没有 fatal、没说 bye，以 1 退出（任务管理器结束 node）：标题、提示换成"后台服务意外退出"，不重启、按钮照旧
    Sim s = new Sim("autostart", false);
    s.Do(0, "start"); s.Do(1, "hello"); s.Do(2, "state open");
    List<Effect> fx = s.Do(3, "exit 1");
    Eq("ShowStopped:Fatal", Summary(fx), "不重启、弹窗（和启动失败一样）");
    StoppedInfo st = Find(fx, EffectKind.ShowStopped)[0].Stop;
    Eq("OpenDots 后台服务意外退出", st.Title, "标题");
    Eq(TrayCore.UnexpectedExitTitle, st.Title, "常量");
    True(st.UnexpectedExit && !st.ShutdownError && st.Code == null && st.Kind == StopKind.Fatal && st.ViewLog, "标记、种类、查看日志");
    Eq("后台服务在运行中以退出码 1 退出，可能是在任务管理器里被结束了。\n\n最后的输出：\n最后一行", st.Text, "说明（带 stderr 的最后几行）");
    Eq("OpenDots：后台服务意外退出", TrayView.Compute(s.Core).Tooltip, "提示文字");
    DialogButtons b = DialogButtons.Stopped(st);
    Eq("重试|查看日志|退出", string.Join("|", b.Texts), "按钮照旧");
    Eq("重试", b.Texts[b.Default], "默认按钮照旧");
    Eq("-", Summary(s.Do(5000, "tick")), "不自动重启（照旧）");
    Eq("HideStopped,StartChild:2,Send:hello", Summary(s.Do(5001, "restart")), "重试照旧");
    // 别的"起来过"的阶段一样（HTTP 起来了）；退出码 2 一样；带着 stderr 的最后几行
    foreach (string ph in new string[] { "locked", "confirm_move", "moving", "stopping" }) {
      s = new Sim("autostart", false);
      s.Do(0, "start"); s.Do(1, "hello"); s.Do(2, "state " + ph);
      Eq(TrayCore.UnexpectedExitTitle, Find(s.Do(3, "exit 1"), EffectKind.ShowStopped)[0].Stop.Title, "phase " + ph);
    }
    s = new Sim("autostart", false);
    s.Do(0, "start"); s.Do(1, "hello"); s.Do(2, "state starting nourl"); s.Do(3, "state open");
    st = Find(s.Do(4, "exit 2"), EffectKind.ShowStopped)[0].Stop;
    True(st.Title == TrayCore.UnexpectedExitTitle && st.Text.StartsWith("后台服务在运行中以退出码 2 退出"), "退出码 2：" + st.Text);
    // 起来过以后又回到 starting（同进程重启：moving → starting），照算起来过
    s = new Sim("autostart", false);
    s.Do(0, "start"); s.Do(1, "hello"); s.Do(2, "state open"); s.Do(3, "state moving"); s.Do(4, "state starting");
    Eq(TrayCore.UnexpectedExitTitle, Find(s.Do(5, "exit 1"), EffectKind.ShowStopped)[0].Stop.Title, "回到 starting 也算起来过");
    // 没起来过：只有 hello、只有 starting 的 state：照旧"启动失败"
    s = new Sim("autostart", false);
    s.Do(0, "start"); s.Do(1, "hello");
    st = Find(s.Do(2, "exit 1"), EffectKind.ShowStopped)[0].Stop;
    True(st.Title == "OpenDots 启动失败" && !st.UnexpectedExit && st.Text.StartsWith("后台服务以退出码 1 退出。"), "只有 hello：照旧");
    Eq("OpenDots：启动失败", TrayView.Compute(s.Core).Tooltip, "只有 hello：提示照旧");
    s = new Sim("autostart", false);
    s.Do(0, "start"); s.Do(1, "hello"); s.Do(2, "state starting nourl"); s.Do(3, "state starting");
    Eq("OpenDots 启动失败", Find(s.Do(4, "exit 1"), EffectKind.ShowStopped)[0].Stop.Title, "只有 starting：照旧");
    // 有 fatal：照 fatal（启动失败），哪怕起来过
    s = new Sim("autostart", false);
    s.Do(0, "start"); s.Do(1, "hello"); s.Do(2, "state locked"); s.Do(3, "fatal data_dir");
    st = Find(s.Do(4, "exit 1"), EffectKind.ShowStopped)[0].Stop;
    True(st.Title == "OpenDots 启动失败" && st.Code == "data_dir" && !st.UnexpectedExit, "有 fatal 照 fatal");
    // 说过 bye：照旧"退出时出错"
    s = new Sim("autostart", false);
    s.Do(0, "start"); s.Do(1, "hello"); s.Do(2, "state open"); s.Do(3, "bye exit");
    st = Find(s.Do(4, "exit 1"), EffectKind.ShowStopped)[0].Stop;
    True(st.Title == "OpenDots 退出时出错" && st.ShutdownError && !st.UnexpectedExit, "说过 bye 照旧");
    // 不跨代：上一代起来过、以 70 崩溃重启；这一代还没起来就以 1 退出：照旧"启动失败"
    s = new Sim("autostart", false);
    s.Do(0, "start"); s.Do(1, "hello"); s.Do(2, "state open");
    Eq("-", Summary(s.Do(3, "exit 70")), "70 照崩溃");
    Eq("StartChild:2,Send:hello", Summary(s.Do(2003, "tick")), "2 秒后重启");
    s.Do(2004, "hello");
    Eq("OpenDots 启动失败", Find(s.Do(2005, "exit 1"), EffectKind.ShowStopped)[0].Stop.Title, "起来过不跨代");
    // 重试以后的那一代也重新算
    s = new Sim("autostart", false);
    s.Do(0, "start"); s.Do(1, "hello"); s.Do(2, "state open");
    Eq(TrayCore.UnexpectedExitTitle, Find(s.Do(3, "exit 1"), EffectKind.ShowStopped)[0].Stop.Title, "第 1 代起来过");
    s.Do(4, "restart"); s.Do(5, "hello");
    Eq("OpenDots 启动失败", Find(s.Do(6, "exit 1"), EffectKind.ShowStopped)[0].Stop.Title, "重试后的第 2 代没起来过");
    // 70 和别的崩溃、0 都不受影响
    s = new Sim("autostart", false);
    s.Do(0, "start"); s.Do(1, "hello"); s.Do(2, "state open");
    Eq("ExitTray:0", Summary(s.Do(3, "exit 0")), "0 照旧跟着退出");
    // 没有 stderr：说明后面接"没有更多信息"
    s = new Sim("autostart", false);
    s.Do(0, "start"); s.Do(1, "hello"); s.Do(2, "state open");
    st = Find(s.Core.OnChildExit(3, s.Core.Generation, 1, new string[0]), EffectKind.ShowStopped)[0].Stop;
    Eq("后台服务在运行中以退出码 1 退出，可能是在任务管理器里被结束了。没有更多信息，可以查看日志。", st.Text, "说明（没有 stderr）");
  }

  static void ThrowsJson(string s) {
    try { Json.Parse(s); } catch (JsonException) { return; }
    throw new Exception(s + "：应当报 JsonException");
  }

  static void ReviewNumberOverflow() {
    ThrowsJson("1e400");
    ThrowsJson("-1e400");
    ThrowsJson("[1, 1e999]");
    ThrowsJson("{\"a\":123456789012345678901234567890123456789012345678901234567890e300}");
    Eq(1.7976931348623157e308, (double)Json.Parse("1.7976931348623157e308"), "最大的 double 照收");
    Eq(0.0, (double)Json.Parse("1e-400"), "下溢到 0 照收（和 JSON.parse 一样）");
    Decoded d = Protocol.DecodeServiceLine("{\"t\":\"hello\",\"v\":1e400,\"version\":\"0.1.0\",\"pid\":1,\"node\":\"v\"}");
    Eq("not_json", d.Reason, "协议上归 not_json");
    // 接到 TrayCore：坏行忽略，不崩
    Sim s = new Sim("autostart", false);
    s.Do(0, "start");
    Eq("-", Summary(s.Do(1, "line {\"t\":\"state\",\"pending\":1e400}")), "忽略");
  }

  static void ReviewByeThenExit1() {
    Sim s = new Sim("autostart", false);
    s.Do(0, "start"); s.Do(1, "hello"); s.Do(2, "state open");
    s.Do(3, "bye exit");
    List<Effect> fx = s.Do(4, "exit 1");
    Eq("ShowStopped:Fatal", Summary(fx), "不重启、弹窗");
    StoppedInfo st = Find(fx, EffectKind.ShowStopped)[0].Stop;
    Eq("OpenDots 退出时出错", st.Title, "标题");
    True(st.ShutdownError, "标记");
    True(st.Text.Contains("关闭时出错") && st.Text.Contains("退出码 1") && st.Text.Contains("最后一行"), "说明：" + st.Text);
    Eq("OpenDots：退出时出错", TrayView.Compute(s.Core).Tooltip, "提示文字");
    Eq("重试", DialogButtons.Stopped(st).Texts[DialogButtons.Stopped(st).Default], "按钮照旧");
    Eq("-", Summary(s.Do(5000, "tick")), "不重启");
    // 退出码 2 一样
    s = new Sim("autostart", false);
    s.Do(0, "start"); s.Do(1, "hello"); s.Do(2, "bye signal");
    Eq("OpenDots 退出时出错", Find(s.Do(3, "exit 2"), EffectKind.ShowStopped)[0].Stop.Title, "退出码 2");
    // 没说 bye：照旧"启动失败"
    s = new Sim("autostart", false);
    s.Do(0, "start"); s.Do(1, "hello");
    st = Find(s.Do(2, "exit 1"), EffectKind.ShowStopped)[0].Stop;
    True(st.Title == "OpenDots 启动失败" && !st.ShutdownError, "没说 bye");
    Eq("OpenDots：启动失败", TrayView.Compute(s.Core).Tooltip, "提示文字照旧");
    // 有 fatal：照 fatal（启动失败）
    s = new Sim("autostart", false);
    s.Do(0, "start"); s.Do(1, "hello"); s.Do(2, "fatal data_dir"); s.Do(3, "bye exit");
    st = Find(s.Do(4, "exit 1"), EffectKind.ShowStopped)[0].Stop;
    True(st.Title == "OpenDots 启动失败" && st.Code == "data_dir" && !st.ShutdownError, "有 fatal 照 fatal");
    // 上一代说过 bye、以 70 崩溃重启；这一代没说 bye 就以 1 退出：照旧"启动失败"
    s = new Sim("autostart", false);
    s.Do(0, "start"); s.Do(1, "hello"); s.Do(2, "bye exit");
    Eq("-", Summary(s.Do(3, "exit 70")), "bye 后以 70 退出照崩溃");
    Eq("StartChild:2,Send:hello", Summary(s.Do(2003, "tick")), "2 秒后重启");
    s.Do(2004, "hello");
    st = Find(s.Do(2005, "exit 1"), EffectKind.ShowStopped)[0].Stop;
    Eq("OpenDots 启动失败", st.Title, "bye 不跨代");
  }

  // ---------- 管道（用假服务） ----------

  sealed class QueuePoster : IPoster {
    public readonly BlockingCollection<Action> Q = new BlockingCollection<Action>();
    public void Post(Action a) { Q.Add(a); }
  }

  sealed class PipeRun {
    public readonly List<string> Lines = new List<string>();
    public int TooLong;
    public int ExitCode = int.MinValue;
    public string[] Tail;
    public readonly QueuePoster Poster = new QueuePoster();
    public ServiceHost Host;
    public readonly string Dir;

    public PipeRun(string script) : this(script, null) { }

    /// <summary>before：Start 之前对 ServiceHost 做的事（设环境变量）。</summary>
    public PipeRun(string script, Action<ServiceHost> before) {
      Dir = TempDir();
      string scriptPath = Path.Combine(Dir, "server.mjs");
      File.WriteAllText(scriptPath, script + "\n", new UTF8Encoding(false));
      bool windows = Environment.OSVersion.Platform == PlatformID.Win32NT;
      string args = InstallLayout.QuoteArg(scriptPath) + " --control-stdio";
      if (!windows) args = InstallLayout.QuoteArg(fakeExe) + " " + args;
      Host = new ServiceHost(1, windows ? fakeExe : "mono", args, Dir, Poster,
        delegate(int g, string line, bool tooLong) { if (tooLong) TooLong++; else Lines.Add(line); },
        delegate(int g, int code, string[] tail) { ExitCode = code; Tail = tail; },
        delegate(string s) { });
      if (before != null) before(Host);
      Host.Start();
    }

    /// <summary>在测试线程上处理投来的事，直到 until 成立或超时。</summary>
    public void Pump(Func<bool> until, int timeoutMs, string what) {
      Stopwatch sw = Stopwatch.StartNew();
      while (!until()) {
        int left = timeoutMs - (int)sw.ElapsedMilliseconds;
        if (left <= 0) throw new Exception("等 " + what + " 超时");
        Action a;
        if (Poster.Q.TryTake(out a, left)) a();
      }
    }

    public void WaitExit(int timeoutMs) { Pump(delegate { return ExitCode != int.MinValue; }, timeoutMs, "服务退出"); }

    public string FakeLog() { return File.ReadAllText(Path.Combine(Dir, "fake-log.txt"), Encoding.UTF8); }

    public void Cleanup() { try { Directory.Delete(Dir, true); } catch (Exception) { } }
  }

  static void PipeEcho() {
    PipeRun r = new PipeRun("echo");
    try {
      string hello = Protocol.Hello("0.1.0", "C:\\Users\\张 三\\AppData\\Local\\Programs\\OpenDots\\OpenDots.exe", "user");
      r.Host.Send(hello);
      r.Host.Send(Protocol.Shutdown("user"));
      r.Pump(delegate { return r.Lines.Count >= 2; }, 10000, "回声");
      Decoded d = Protocol.DecodeServiceLine(r.Lines[0]);
      Eq(DecodeKind.Message, d.Kind, "回来的是 notify");
      Eq(hello, d.Message.Title, "中文往返原样");
      True(!r.FakeLog().Contains("recv-bom"), "服务收到的第一行前面没有 BOM");
      r.Host.CloseStdin();
      r.WaitExit(10000);
      Eq(0, r.ExitCode, "EOF 后退出码 0");
    } finally { r.Cleanup(); }
  }

  static void PipeFatal() {
    PipeRun r = new PipeRun("hello; stderr 调用栈：在 某处; fatal self_check 没有找到 git：请安装 Git for Windows 2.38 以上 ✓; exit 1");
    try {
      r.WaitExit(10000);
      Eq(1, r.ExitCode, "退出码");
      Eq(2, r.Lines.Count, "退出前的两行都先到了");
      Decoded d = Protocol.DecodeServiceLine(r.Lines[1]);
      Eq("fatal", d.Type, "第二行是 fatal");
      Eq("没有找到 git：请安装 Git for Windows 2.38 以上 ✓", d.Message.Message, "fatal 的中文");
      Eq("调用栈：在 某处", r.Tail[r.Tail.Length - 1], "stderr 的中文");
      // 接到 TrayCore 上：照第 5.7 节弹 git 的窗口
      Sim s = new Sim("user", true);
      s.Do(0, "start");
      foreach (string l in r.Lines) s.Core.OnLine(1, 1, l, false);
      StoppedInfo st = Find(s.Core.OnChildExit(2, 1, r.ExitCode, r.Tail), EffectKind.ShowStopped)[0].Stop;
      True(st.GitDownload, "git 的弹窗");
    } finally { r.Cleanup(); }
  }

  static void PipeFlood() {
    PipeRun r = new PipeRun("flood 3000; exit 0");
    try {
      r.WaitExit(30000);
      Eq(3000, r.Lines.Count, "stdout 一条不丢");
      Eq(ServiceHost.StderrKeepLines, r.Tail.Length, "stderr 只留 200 行");
      Eq("stderr 第 2999 行", r.Tail[r.Tail.Length - 1], "最后一行");
      Eq("stderr 第 2800 行", r.Tail[0], "第一行");
    } finally { r.Cleanup(); }
  }

  static void PipeEof() {
    PipeRun r = new PipeRun("hello; serve");
    try {
      r.Host.Send(Protocol.Hello("0.1.0", "x", "user"));
      r.Host.CloseStdin();
      r.Host.Send(Protocol.Pause());    // 关了以后的丢掉
      r.WaitExit(10000);
      Eq(0, r.ExitCode, "退出码");
      Eq("bye", Protocol.DecodeServiceLine(r.Lines[r.Lines.Count - 1]).Type, "最后一行是 bye");
      Eq("eof", Protocol.DecodeServiceLine(r.Lines[r.Lines.Count - 1]).Message.Reason, "bye 的原因");
      True(r.FakeLog().Contains("eof") && !r.FakeLog().Contains("\"t\":\"pause\""), "关了以后的没发出去");
    } finally { r.Cleanup(); }
  }

  static void PipeKill() {
    PipeRun r = new PipeRun("hello; hang");
    try {
      r.Pump(delegate { return r.Lines.Count >= 1; }, 10000, "hello");
      r.Host.Send(Protocol.Shutdown("user"));
      r.Pump(delegate { return File.Exists(Path.Combine(r.Dir, "fake-log.txt")) && r.FakeLog().Contains("shutdown"); }, 10000, "服务收到 shutdown");
      True(!r.Host.HasExited, "卡住了没退");
      r.Host.Kill();
      r.WaitExit(10000);
      True(r.ExitCode != 0, "强制结束的退出码不是 0：" + r.ExitCode);
    } finally { r.Cleanup(); }
  }

  static void PipeBigLine() {
    PipeRun r = new PipeRun("bigline; bomstate open; garbage; exit 0");
    try {
      r.WaitExit(10000);
      Eq(1, r.TooLong, "超长行报一次");
      Eq(2, r.Lines.Count, "后面两行照收");
      Eq(DecodeKind.Message, Protocol.DecodeServiceLine(r.Lines[0]).Kind, "带 BOM 的 state 能解");
    } finally { r.Cleanup(); }
  }

  // 第 5.7 节：起服务前补上的 PATH 真的交到了服务进程手里；别的环境变量照继承
  static void PipeEnvironment() {
    string path0 = Environment.GetEnvironmentVariable("PATH");
    string path = path0 + Path.PathSeparator + Path.Combine(Path.GetTempPath(), "opendots-补上的 路径");
    // 审查 tray-env-duplicate-keys：托盘的环境里两项名字只差大小写（Linux 上本来就区分，正好造得出来），服务只拿到一份
    Environment.SetEnvironmentVariable("OPENDOTS_DUP", "大写");
    Environment.SetEnvironmentVariable("opendots_dup", "小写");
    PipeRun r;
    try {
      r = new PipeRun("env PATH; env OPENDOTS_TEST_ENV; env OPENDOTS_TEST_NULL; env HOME; env OPENDOTS_DUP; env opendots_dup; exit 0", delegate(ServiceHost h) {
        h.SetEnvironment("PATH", path);
        h.SetEnvironment("OPENDOTS_TEST_ENV", "值 1;C:\\x");
        h.SetEnvironment("OPENDOTS_TEST_NULL", null);   // null：什么也不做
      });
    } finally {
      Environment.SetEnvironmentVariable("OPENDOTS_DUP", null);
      Environment.SetEnvironmentVariable("opendots_dup", null);
    }
    try {
      r.WaitExit(10000);
      Eq(0, r.ExitCode, "退出码");
      string log = r.FakeLog();
      True(log.Contains("env PATH=" + path + "\n"), "PATH 是设的那个：" + log);
      True(log.Contains("env OPENDOTS_TEST_ENV=值 1;C:\\x\n"), "中文、分号原样");
      True(log.Contains("env OPENDOTS_TEST_NULL=(没有)\n"), "null 不设");
      string home = Environment.GetEnvironmentVariable("HOME");
      if (home != null) True(log.Contains("env HOME=" + home + "\n"), "别的照继承");
      if (Environment.OSVersion.Platform == PlatformID.Win32NT) {
        // Windows 的 SetEnvironmentVariable 第二次写入覆盖第一次，读两个拼法都应得到新值。
        True(log.Contains("env OPENDOTS_DUP=小写\n") && log.Contains("env opendots_dup=小写\n"), "Windows 忽略变量名大小写");
      } else {
        True(log.Contains("env OPENDOTS_DUP=大写\n") && log.Contains("env opendots_dup=(没有)\n"), "只差大小写的两项只留一份（托盘自己读到的那个）");
      }
      Eq(path0, Environment.GetEnvironmentVariable("PATH"), "托盘自己的 PATH 没变");
    } finally { r.Cleanup(); }
  }
}
