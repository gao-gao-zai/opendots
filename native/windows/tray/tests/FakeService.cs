// SPDX-License-Identifier: GPL-3.0-or-later
// 假服务：测托盘用，冒充 node\node.exe app\server.mjs --control-stdio（m6-spec 5.3 的协议）。控制台程序。
// 用法：FakeService.exe <脚本文件> [--control-stdio]
//   wine 实跑时它就放在 <安装目录>\node\node.exe，托盘传进来的 <安装目录>\app\server.mjs 就是脚本文件。
// 脚本：第 N 行是第 N 次启动（第 N 代）要做的事，代数超过行数时用最后一行；同一行里的命令用 ; 隔开：
//   hello [v]                      发 hello（v 默认 1）
//   state <phase> [paused] [pending=N] [agents=N] [nourl]   发 state（url 默认 http://127.0.0.1:7999/）
//   bomstate <phase>               同上，行首加 U+FEFF
//   bigline                        发一行超过 64 KB 的东西
//   garbage | unknown              发一行不是 JSON 的 | 发一条不认识的类型
//   fatal <code> <message…>        发 fatal
//   pairconfirm <id> <code> | paircancel <id> <reason>
//   say <json…>                    原样发一行
//   stderr <text…>                 往 stderr 写一行
//   flood <n>                      往 stderr 写 n 行，再往 stdout 发 n 条不认识的类型
//   openurl <url>                  serve 时回 open.url、pairing 用的地址（默认 http://example.invalid/，托盘不会打开）
//   sleep <毫秒> | bye <reason> | exit <码>
//   recv [n]                       读 stdin 的 n 行（默认 1）记进日志，不回答（EOF 就不读了）
//   env <名字>                     把这个环境变量的值记进日志（"env 名字=值"，没有时值是"(没有)"）
//   serve                          读 stdin：shutdown → bye tray、退出码 0；open → open.url；pairing → pairing；
//                                  pause/resume → ack {ok:false}；EOF → bye eof、退出码 0
//   hang                           读 stdin 但不理 shutdown；EOF 以后也不退（测 30 秒强制结束）
//   echo                           读 stdin，每行原样包进 notify 的 title 发回来；EOF 退出码 0
// 收到的每一行、每一代的起停记在脚本旁边的 fake-log.txt（UTF-8），代数记在 fake-state.txt。
// 只用 C# 5 语法，只引用 mscorlib。
using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Text;
using System.Threading;

static class FakeService {
  static readonly UTF8Encoding Utf8 = new UTF8Encoding(false);
  static StreamWriter stdout, stderr;
  static string logPath;
  static int gen;
  static string openUrl = "http://example.invalid/";

  static int Main(string[] argv) {
    if (argv.Length < 1) { Console.Error.WriteLine("用法：FakeService <脚本> [--control-stdio]"); return 2; }
    string script = Path.GetFullPath(argv[0]);
    string dir = Path.GetDirectoryName(script);
    logPath = Path.Combine(dir, "fake-log.txt");
    string statePath = Path.Combine(dir, "fake-state.txt");
    gen = 1;
    if (File.Exists(statePath)) gen = int.Parse(File.ReadAllText(statePath).Trim(), CultureInfo.InvariantCulture) + 1;
    File.WriteAllText(statePath, gen.ToString(CultureInfo.InvariantCulture));

    stdout = new StreamWriter(Console.OpenStandardOutput(), Utf8);
    stdout.NewLine = "\n";
    stdout.AutoFlush = true;
    stderr = new StreamWriter(Console.OpenStandardError(), Utf8);
    stderr.NewLine = "\n";
    stderr.AutoFlush = true;

    string[] lines = File.ReadAllLines(script, Utf8);
    string line = lines.Length == 0 ? "" : lines[Math.Min(gen, lines.Length) - 1];
    Log("start pid=" + Process.GetCurrentProcess().Id + " args=" + string.Join(" ", argv) + " script=" + line);
    try {
      foreach (string raw in line.Split(';')) {
        string cmd = raw.Trim();
        if (cmd.Length == 0) continue;
        int code;
        if (Run(cmd, out code)) { Log("exit " + code); return code; }
      }
    } catch (IOException e) {
      Log("io " + e.Message);
      return 3;
    }
    Log("exit 0 (end of script)");
    return 0;
  }

  static void Log(string s) {
    File.AppendAllText(logPath, DateTime.UtcNow.Ticks / 10000 + " gen=" + gen + " " + s + "\n", Utf8);
  }

  static void Send(string json) { stdout.WriteLine(json); }

  static string Q(string s) { StringBuilder sb = new StringBuilder(); Json.WriteString(sb, s); return sb.ToString(); }

  // 返回 true 表示要退出（code 是退出码）
  static bool Run(string cmd, out int code) {
    code = 0;
    string[] w = cmd.Split(new char[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
    string rest = cmd.Length > w[0].Length ? cmd.Substring(w[0].Length).Trim() : "";
    switch (w[0]) {
      case "hello": {
        string v = w.Length > 1 ? w[1] : "1";
        Send("{\"t\":\"hello\",\"v\":" + v + ",\"version\":\"0.1.0\",\"pid\":" + Process.GetCurrentProcess().Id + ",\"node\":\"v26.13.1\"}");
        return false;
      }
      case "state": Send(State(w)); return false;
      case "bomstate": Send("\uFEFF" + State(w)); return false;
      case "bigline": Send("{\"t\":\"state\",\"pad\":\"" + new string('x', 70000) + "\"}"); return false;
      case "garbage": Send("这不是 JSON {"); return false;
      case "unknown": Send("{\"t\":\"future.thing\",\"x\":1}"); return false;
      case "fatal": {
        string fcode = w[1];
        string msg = rest.Substring(fcode.Length).Trim();
        Send("{\"t\":\"fatal\",\"code\":" + Q(fcode) + ",\"message\":" + Q(msg) + "}");
        return false;
      }
      case "pairconfirm": Send("{\"t\":\"pair.confirm\",\"requestId\":" + Q(w[1]) + ",\"code\":" + Q(w[2]) + "}"); return false;
      case "paircancel": Send("{\"t\":\"pair.cancel\",\"requestId\":" + Q(w[1]) + ",\"reason\":" + Q(w[2]) + "}"); return false;
      case "say": Send(rest); return false;
      case "stderr": stderr.WriteLine(rest); return false;
      case "flood": {
        int n = int.Parse(w[1], CultureInfo.InvariantCulture);
        for (int i = 0; i < n; i++) stderr.WriteLine("stderr 第 " + i + " 行");
        for (int i = 0; i < n; i++) Send("{\"t\":\"future.flood\",\"i\":" + i + "}");
        return false;
      }
      case "openurl": openUrl = w[1]; return false;
      case "env": {
        string v = Environment.GetEnvironmentVariable(w[1]);
        Log("env " + w[1] + "=" + (v ?? "(没有)"));
        return false;
      }
      case "sleep": Thread.Sleep(int.Parse(w[1], CultureInfo.InvariantCulture)); return false;
      case "bye": Send("{\"t\":\"bye\",\"reason\":" + Q(w[1]) + "}"); return false;
      case "exit": code = int.Parse(w[1], CultureInfo.InvariantCulture); return true;
      case "serve": code = Serve(); return true;
      case "hang": Hang(); return true;
      case "echo": code = Echo(); return true;
      case "recv": {
        int n = w.Length > 1 ? int.Parse(w[1], CultureInfo.InvariantCulture) : 1;
        for (int i = 0; i < n; i++) if (Recv(In()) == null) break;
        return false;
      }
    }
    Log("unknown command " + w[0]);
    return false;
  }

  static string State(string[] w) {
    string phase = w.Length > 1 ? w[1] : "open";
    bool paused = false, nourl = false;
    int pending = 0, agents = 0;
    for (int i = 2; i < w.Length; i++) {
      if (w[i] == "paused") paused = true;
      else if (w[i] == "nourl") nourl = true;
      else if (w[i].StartsWith("pending=")) pending = int.Parse(w[i].Substring(8), CultureInfo.InvariantCulture);
      else if (w[i].StartsWith("agents=")) agents = int.Parse(w[i].Substring(7), CultureInfo.InvariantCulture);
    }
    return "{\"t\":\"state\",\"phase\":" + Q(phase) + ",\"paused\":" + (paused ? "{\"since\":\"2026-11-21T00:00:00.000Z\",\"by\":\"tray\"}" : "null")
      + ",\"url\":" + (nourl ? "null" : "\"http://127.0.0.1:7999/\"") + ",\"pending\":" + pending + ",\"runningAgents\":" + agents
      + ",\"dataDir\":" + Q("C:\\Users\\张 三\\.opendots") + ",\"version\":\"0.1.0\"}";
  }

  static StreamReader stdin;

  // 同一个 StreamReader：recv 读过的、缓冲着的行，后面的 serve 接着读
  static StreamReader In() {
    if (stdin == null) stdin = new StreamReader(Console.OpenStandardInput(), Utf8, false);
    return stdin;
  }

  static string Recv(StreamReader r) {
    string l = r.ReadLine();
    if (l == null) { Log("eof"); return null; }
    Log((l.Length > 0 && l[0] == '\uFEFF' ? "recv-bom " : "recv ") + l);
    return l;
  }

  static int Serve() {
    StreamReader r = In();
    string l;
    while ((l = Recv(r)) != null) {
      string t = TypeOf(l);
      if (t == "shutdown") { Send("{\"t\":\"bye\",\"reason\":\"tray\"}"); return 0; }
      if (t == "open") Send("{\"t\":\"open.url\",\"url\":" + Q(openUrl) + "}");
      else if (t == "pairing") Send("{\"t\":\"pairing\",\"url\":" + Q(openUrl) + "}");
      else if (t == "pause" || t == "resume") Send("{\"t\":\"ack\",\"of\":\"" + t + "\",\"ok\":false,\"message\":\"已锁定：先输入口令解锁\"}");
    }
    Send("{\"t\":\"bye\",\"reason\":\"eof\"}");
    return 0;
  }

  static void Hang() {
    StreamReader r = In();
    while (Recv(r) != null) { }
    Thread.Sleep(Timeout.Infinite);
  }

  static int Echo() {
    StreamReader r = In();
    string l;
    while ((l = Recv(r)) != null) Send("{\"t\":\"notify\",\"id\":\"echo\",\"title\":" + Q(l) + ",\"body\":null}");
    return 0;
  }

  static string TypeOf(string line) {
    try {
      System.Collections.Generic.Dictionary<string, object> o = Json.Parse(line.TrimStart('\uFEFF')) as System.Collections.Generic.Dictionary<string, object>;
      object t;
      return o != null && o.TryGetValue("t", out t) ? t as string : null;
    } catch (JsonException) {
      return null;
    }
  }
}
