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
using System.Text;
using System.Threading;

static class TrayTests {
  static int passed, failed;
  static string fakeExe;
  static readonly List<string> failures = new List<string>();

  static int Main(string[] argv) {
    fakeExe = argv.Length > 0 ? Path.GetFullPath(argv[0]) : null;
    contractTs = argv.Length > 1 ? Path.GetFullPath(argv[1]) : null;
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
    Run("5.6：锁定时也自动打开；等确认搬家时不打开", AutoOpenPhases);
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
    if (fakeExe != null && File.Exists(fakeExe)) {
      Run("管道：中文往返不乱码、没有 BOM", PipeEcho);
      Run("管道：fatal 的中文、退出前的消息先到", PipeFatal);
      Run("管道：stderr 只留最后 200 行、stdout 一条不丢", PipeFlood);
      Run("管道：关掉 stdin，服务读到 EOF 正常退出", PipeEof);
      Run("管道：强制结束卡住的服务", PipeKill);
      Run("管道：超长行丢掉、后面的照收", PipeBigLine);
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
    Eq(EnumOf(ts, @"svc\(""pair\.cancel"", \{[^}]*reason: z\.enum\(\[([^\]]*)\]\)", "pair.cancel 的 reason"), Sorted(Protocol.CancelReasons), "pair.cancel 的 reason");
    Eq(EnumOf(ts, @"svc\(""ack"", \{ of: z\.enum\(\[([^\]]*)\]\)", "ack 的 of"), Sorted(Protocol.AckOf), "ack 的 of");
    Eq(EnumOf(ts, @"export const TrayLaunchedBy = z\.enum\(\[([^\]]*)\]\)", "TrayLaunchedBy"),
       Sorted(new string[] { TrayArgs.Parse(new string[0]).LaunchedBy, TrayArgs.Parse(new string[] { "--autostart" }).LaunchedBy,
                             TrayArgs.Parse(new string[] { "--after-install" }).LaunchedBy }), "launchedBy");
    // 托盘发的每种类型都在契约里，契约里托盘该发的每种托盘都会发
    string[] built = { Protocol.Hello("0.1.0", "x", "user"), Protocol.Open(null), Protocol.Pairing(), Protocol.PairAnswer("r", true), Protocol.Pause(),
                       Protocol.Resume(), Protocol.Shutdown("user"), Protocol.AutostartFacts("q", null, null, "x", true), Protocol.AutostartDone("a", true, null) };
    List<string> trayTypes = new List<string>();
    foreach (string b in built) trayTypes.Add((string)((Dictionary<string, object>)Json.Parse(b))["t"]);
    Eq(Sorted(Matches(ts, "tray\\(\"([a-z.]+)\"")), Sorted(trayTypes), "托盘发的类型");
    Eq(EnumOf(ts, @"export const TrayShutdownReason = z\.enum\(\[([^\]]*)\]\)", "TrayShutdownReason"), "session_end,upgrade,user", "shutdown 的 reason");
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
    public Sim(string launchedBy, bool autoOpen) {
      TrayInfo info = new TrayInfo();
      info.TrayVersion = "0.1.0";
      info.ExePath = "C:\\Users\\张 三\\OpenDots\\OpenDots.exe";
      info.LaunchedBy = launchedBy;
      info.AutoOpen = autoOpen;
      Core = new TrayCore(info);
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
        case "session": return Core.SessionEnding(now);
        case "open": return Core.RequestOpen(now, arg.Length > 0 ? arg : null);
        case "pair": return Core.RequestPairing(now, false);
        case "paircopy": return Core.RequestPairing(now, true);
        case "answer": { string[] a = arg.Split(' '); return Core.AnswerPair(now, a[0], a[1] == "true"); }
        case "pause": return Core.RequestPauseToggle(now);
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
        default: parts.Add(e.Kind.ToString()); break;
      }
    }
    return parts.Count == 0 ? "-" : string.Join(",", parts.ToArray());
  }

  const long M = 60 * 1000;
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
    new string[] { "注销、关机：发 shutdown session_end，最多等 4 秒就放手（不强杀）",
      "0:start => " + Boot, "10:hello => -", "5000:session => Send:shutdown/session_end", "8999:tick => -", "9000:tick => ExitTray:0" },
    new string[] { "注销时服务及时退了：托盘退出",
      "0:start => " + Boot, "10:hello => -", "5000:session => Send:shutdown/session_end", "6000:exit 0 => ExitTray:0" },
    new string[] { "正在退出时来了注销：补发 session_end，等待缩到 4 秒",
      "0:start => " + Boot, "10:hello => -", "1000:quitc => Send:shutdown/user", "2000:session => Send:shutdown/session_end",
      "5999:tick => -", "6000:tick => ExitTray:0" },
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
    Eq("Send:shutdown/session_end", Summary(s.Do(3, "session")), "注销不问");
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
    s = new Sim("user", true);
    s.Do(0, "start"); s.Do(1, "hello");
    Eq("-", Summary(s.Do(2, "state confirm_move")), "confirm_move 不开（照 spec 字面）");
    Eq("Send:open", Summary(s.Do(3, "state open")), "确认后进 open 再开");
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
    a = TrayArgs.Parse(new string[] { "--whatever", "x" });
    Eq(2, a.Ignored.Count, "不认识的忽略");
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

    public PipeRun(string script) {
      Dir = TempDir();
      string scriptPath = Path.Combine(Dir, "server.mjs");
      File.WriteAllText(scriptPath, script + "\n", new UTF8Encoding(false));
      // mono 上用 mono 起假服务；Windows 上托盘直接起 node.exe
      Host = new ServiceHost(1, "mono", InstallLayout.QuoteArg(fakeExe) + " " + InstallLayout.QuoteArg(scriptPath) + " --control-stdio", Dir, Poster,
        delegate(int g, string line, bool tooLong) { if (tooLong) TooLong++; else Lines.Add(line); },
        delegate(int g, int code, string[] tail) { ExitCode = code; Tail = tail; },
        delegate(string s) { });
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
}
