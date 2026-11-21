// SPDX-License-Identifier: GPL-3.0-or-later
// 起服务进程、读写三路管道（m6-spec 5.2、5.3 的实现约束）。不引用 WinForms：
// 读线程、写线程把事情经 IPoster 投给界面线程（WinForms 里是 Control.BeginInvoke，不用 Invoke），所以能在 mono 上测。
//
// - stdout、stderr 各一个后台线程不停地读：Windows 上 node 写管道是同步的，收的一方不读，管道写满后整个事件循环就卡住。
//   任何对话框、菜单都不挡读：读线程只投消息，不等界面线程。
// - stderr 只留最后 200 行的环形缓冲（每行最多 2000 个字符），不投给界面线程，出错时由退出的那一刻取走。
// - 写 stdin 放一个后台线程加队列，界面线程不直接写（管道满了会卡住写的一方）。
// - 编码：stdout、stderr 是 new UTF8Encoding(false)；stdin 是 new StreamWriter(BaseStream, new UTF8Encoding(false))
//   { NewLine = "\n", AutoFlush = true }。.NET Framework 4.8 的 ProcessStartInfo 没有 StandardInputEncoding。
// - 句柄：只经 RedirectStandard* 传三路管道，不另开要继承的句柄（F10：node 只清这三个和 CRT 表里的继承标志）。
// 只用 C# 5 语法，只引用 mscorlib、System。
using System;
using System.Collections;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Collections.Specialized;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;

/// <summary>把一件事投给界面线程，不等它做完。</summary>
public interface IPoster {
  void Post(Action action);
}

public sealed class ServiceHost {
  public const int StderrKeepLines = 200;
  public const int StderrMaxLineChars = 2000;
  /// <summary>进程退出以后最多再等读线程多久（管道被别的进程拿着、一直读不到 EOF 的极端情况）。</summary>
  public const int ReaderJoinMs = 3000;

  static readonly UTF8Encoding Utf8 = new UTF8Encoding(false);

  readonly int generation;
  readonly ProcessStartInfo psi;
  readonly IPoster poster;
  readonly Action<int, string, bool> onLine;        // (代号, 一行, 太长)
  readonly Action<int, int, string[]> onExit;       // (代号, 退出码, stderr 的最后几行)
  readonly Action<string> log;                      // 后台线程上调，自己要线程安全

  readonly BlockingCollection<string> outbox = new BlockingCollection<string>();
  readonly LinkedList<string> stderrTail = new LinkedList<string>();
  readonly object tailLock = new object();
  static readonly string CloseMarker = "\0close";   // 队列里的"关掉 stdin"（不会是协议的一行：JSON 里的 \0 必须转义）

  StringDictionary childEnv;   // 服务进程的环境（ChildEnvironment），第一次 SetEnvironment 时建
  bool childEnvFailed;          // 建不出来：服务照原样继承托盘的环境
  Process process;
  StreamWriter stdin;
  Thread outThread, errThread;
  int exited;   // 0/1
  int pid;

  public ServiceHost(int generation, string fileName, string arguments, string workingDirectory,
                     IPoster poster, Action<int, string, bool> onLine, Action<int, int, string[]> onExit, Action<string> log) {
    this.generation = generation;
    this.poster = poster;
    this.onLine = onLine;
    this.onExit = onExit;
    this.log = log ?? delegate(string s) { };
    psi = new ProcessStartInfo(fileName, arguments);
    psi.UseShellExecute = false;
    psi.CreateNoWindow = true;                // CREATE_NO_WINDOW：node 有一个看不见的控制台（不变量 4）
    psi.ErrorDialog = false;
    psi.RedirectStandardInput = true;
    psi.RedirectStandardOutput = true;
    psi.RedirectStandardError = true;
    psi.StandardOutputEncoding = Utf8;
    psi.StandardErrorEncoding = Utf8;
    if (workingDirectory != null) psi.WorkingDirectory = workingDirectory;
  }

  public int Generation { get { return generation; } }
  public int Pid { get { return pid; } }
  public bool HasExited { get { return Thread.VolatileRead(ref exited) == 1; } }

  /// <summary>
  /// 给服务进程设一个环境变量（在 Start 之前调；别的照继承托盘的，见 ChildEnvironment）。value 为 null 时什么也不做。
  /// 起服务前的 PATH 用它（PathRefresh，第 5.7 节）。Windows 上环境变量名不分大小写，设 PATH 就是改 Path。
  /// </summary>
  public void SetEnvironment(string name, string value) {
    if (value == null) return;
    StringDictionary env = ChildEnvironment();
    if (env == null) { log("服务的环境建不出来，这次不设 " + name + "，服务照原样继承托盘的环境"); return; }
    env[name] = value;
  }

  /// <summary>
  /// 服务进程的环境：托盘自己的环境，名字不分大小写只留一份（MergeEnvironment，审查 tray-env-duplicate-keys）。
  /// Windows 的环境块允许两项名字只差大小写（Path 和 PATH、TMP 和 tmp：Cygwin、MSYS 一类的 shell、自己拼环境的脚本起托盘时会有）。
  /// .NET Framework 4.x 的 ProcessStartInfo.EnvironmentVariables 第一次取时先把一个不分大小写的空字典放进字段，再把
  /// Environment.GetEnvironmentVariables()（区分大小写）逐项 Add 进去，碰到第二项就抛 ArgumentException，服务就永远起不来。
  /// 所以抛了以后再取一次（拿到的是字段里那份不完整的字典），清空，按 MergeEnvironment 重新填；没抛也一样重新填，两条路结果一致。
  /// 再取一次还抛（实现不是这样）时返回 null：不碰环境，服务原样继承托盘的（lpEnvironment 为 NULL），只是这次不补 PATH。
  /// </summary>
  StringDictionary ChildEnvironment() {
    if (childEnv != null || childEnvFailed) return childEnv;
    StringDictionary env;
    try {
      env = psi.EnvironmentVariables;
    } catch (ArgumentException e) {
      log("托盘的环境里有名字只差大小写的变量，.NET 建服务的环境时报错（" + e.Message + "），自己按不分大小写重建");
      try { env = psi.EnvironmentVariables; } catch (ArgumentException) { env = null; }
    }
    if (env == null) { childEnvFailed = true; return null; }
    List<string> duplicates = new List<string>();
    List<KeyValuePair<string, string>> merged = MergeEnvironment(Environment.GetEnvironmentVariables(), Environment.GetEnvironmentVariable, duplicates);
    env.Clear();
    foreach (KeyValuePair<string, string> kv in merged) env[kv.Key] = kv.Value;
    if (duplicates.Count > 0) log("服务的环境里只差大小写的变量各留一份（留托盘自己读到的那个值）：" + string.Join("；", duplicates.ToArray()));
    childEnv = env;
    return env;
  }

  /// <summary>
  /// 把一份环境（区分大小写的 Environment.GetEnvironmentVariables()）按名字不分大小写合并，每组只留一项，按名字（区分大小写的序数）排好。
  /// 留哪一项是确定的：留值等于 lookup(名字) 的那一项。lookup 是 Environment.GetEnvironmentVariable，Windows 上它不分大小写、
  /// 取环境块里第一个对上的，也就是托盘自己（包括 PathRefresh 读的 PATH）看到的值；几项值都一样或者都对不上时留名字排在前面的。
  /// 只记名字不记值（值可能有密钥）：duplicates 里每组一条"Path、PATH 留 Path"，可以为 null。
  /// </summary>
  public static List<KeyValuePair<string, string>> MergeEnvironment(IDictionary parent, Func<string, string> lookup, List<string> duplicates) {
    Dictionary<string, string> values = new Dictionary<string, string>(StringComparer.Ordinal);
    Dictionary<string, List<string>> groups = new Dictionary<string, List<string>>(StringComparer.OrdinalIgnoreCase);
    foreach (DictionaryEntry e in parent) {
      string name = e.Key as string;
      if (string.IsNullOrEmpty(name) || values.ContainsKey(name)) continue;
      values[name] = e.Value as string ?? "";
      List<string> g;
      if (!groups.TryGetValue(name, out g)) { g = new List<string>(); groups[name] = g; }
      g.Add(name);
    }
    List<KeyValuePair<string, string>> result = new List<KeyValuePair<string, string>>();
    foreach (List<string> names in groups.Values) {
      names.Sort(StringComparer.Ordinal);
      string keep = names[0];
      if (names.Count > 1) {
        string seen = lookup != null ? lookup(names[0]) : null;
        foreach (string n in names) { if (values[n] == seen) { keep = n; break; } }
        if (duplicates != null) duplicates.Add(string.Join("、", names.ToArray()) + " 留 " + keep);
      }
      result.Add(new KeyValuePair<string, string>(keep, values[keep]));
    }
    result.Sort(delegate(KeyValuePair<string, string> a, KeyValuePair<string, string> b) { return string.CompareOrdinal(a.Key, b.Key); });
    return result;
  }

  /// <summary>起进程和四个后台线程。起不来时抛异常（调用方照 OnLaunchFailed 处理）。</summary>
  public void Start() {
    Process p = new Process();
    p.StartInfo = psi;
    p.Start();
    process = p;
    pid = p.Id;
    StreamWriter w = new StreamWriter(p.StandardInput.BaseStream, Utf8);
    w.NewLine = "\n";
    w.AutoFlush = true;
    stdin = w;

    outThread = Background("stdout", delegate { ReadLoop(p.StandardOutput, true); });
    errThread = Background("stderr", delegate { ReadLoop(p.StandardError, false); });
    Background("stdin", WriteLoop);
    Background("exit", ExitLoop);
  }

  static Thread Background(string name, ThreadStart body) {
    Thread t = new Thread(body);
    t.IsBackground = true;
    t.Name = "OpenDots " + name;
    t.Start();
    return t;
  }

  /// <summary>排队发一行（任何线程都能调，不阻塞）。stdin 关了以后的丢掉。</summary>
  public void Send(string line) {
    if (line == null) return;
    if (!Protocol.FitsLine(line)) { log("要发的一行超过了 " + Protocol.MaxLineBytes + " 字节，没发"); return; }
    try { outbox.Add(line); } catch (InvalidOperationException) { }   // 已经 CompleteAdding
  }

  /// <summary>发完队列里的，然后关掉 stdin（服务读到 EOF 就正常关闭）。</summary>
  public void CloseStdin() {
    try { outbox.Add(CloseMarker); outbox.CompleteAdding(); } catch (InvalidOperationException) { }
  }

  /// <summary>强制结束 node（Process.Kill 就是 TerminateProcess）。node 的子进程在 libuv 的 Job 里，跟着结束（第 5.2 节）。</summary>
  public void Kill() {
    Process p = process;
    if (p == null) return;
    try { p.Kill(); } catch (Exception e) { log("强制结束失败：" + e.Message); }
  }

  /// <summary>等进程退出，最多 ms 毫秒（注销时用）。</summary>
  public bool WaitForExit(int ms) {
    Process p = process;
    if (p == null) return true;
    try { return p.WaitForExit(ms); } catch (Exception) { return true; }
  }

  public string[] StderrTail() {
    lock (tailLock) {
      string[] a = new string[stderrTail.Count];
      stderrTail.CopyTo(a, 0);
      return a;
    }
  }

  void ReadLoop(StreamReader reader, bool isStdout) {
    LineSplitter splitter = isStdout
      ? new LineSplitter(Protocol.MaxLineBytes, LineSplitter.Overflow.Discard)
      : new LineSplitter(StderrMaxLineChars, LineSplitter.Overflow.Truncate);
    char[] buf = new char[8192];
    List<SplitLine> lines = new List<SplitLine>();
    try {
      while (true) {
        int n = reader.Read(buf, 0, buf.Length);
        if (n <= 0) break;
        splitter.Feed(buf, 0, n, lines);
        Deliver(lines, isStdout);
      }
    } catch (Exception e) {
      log((isStdout ? "stdout" : "stderr") + " 读失败：" + e.Message);
    }
    splitter.Finish(lines);
    Deliver(lines, isStdout);
  }

  void Deliver(List<SplitLine> lines, bool isStdout) {
    if (lines.Count == 0) return;
    if (isStdout) {
      int gen = generation;
      foreach (SplitLine l in lines) {
        SplitLine line = l;
        poster.Post(delegate { onLine(gen, line.Text, line.TooLong); });
      }
    } else {
      lock (tailLock) {
        foreach (SplitLine l in lines) {
          stderrTail.AddLast(l.Truncated ? l.Text + "…" : l.Text);
          while (stderrTail.Count > StderrKeepLines) stderrTail.RemoveFirst();
        }
      }
    }
    lines.Clear();
  }

  void WriteLoop() {
    StreamWriter w = stdin;
    bool broken = false;
    try {
      foreach (string msg in outbox.GetConsumingEnumerable()) {
        if (object.ReferenceEquals(msg, CloseMarker)) break;
        if (broken) continue;
        try { w.WriteLine(msg); }
        catch (Exception e) {
          // 服务退了（管道断了）：后面的都丢掉
          broken = true;
          log("写 stdin 失败：" + e.Message);
        }
      }
    } finally {
      try { w.Close(); } catch (Exception) { }
    }
  }

  void ExitLoop() {
    Process p = process;
    int code;
    try {
      p.WaitForExit();
      code = p.ExitCode;
    } catch (Exception e) {
      log("等服务退出失败：" + e.Message);
      code = -1;
    }
    // 先让读线程把 stdout 读完（fatal、bye 在退出前发），再投"退出了"：投递按顺序，界面线程先处理完这一代的消息
    if (!outThread.Join(ReaderJoinMs)) log("服务退出了，但 stdout 还没读到结尾（管道可能被别的进程拿着）");
    errThread.Join(ReaderJoinMs);
    Thread.VolatileWrite(ref exited, 1);
    try { outbox.CompleteAdding(); } catch (Exception) { }
    string[] tail = StderrTail();
    int gen = generation;
    poster.Post(delegate { onExit(gen, code, tail); });
    try { p.Dispose(); } catch (Exception) { }
  }
}
