// SPDX-License-Identifier: GPL-3.0-or-later
// 登录时自启的托盘这一边（m6-spec 6.1、6.2、6.4、6.5，不变量 8）：回 autostart.query 的事实，做 autostart.apply 的四个固定动作。
// 判断状态（on、off、disabled_by_you……）是服务的事（E 块的 autostartStatus），托盘只原样报事实、照做动作。
// 注册表放在 IAutostartRegistry 后面：Windows 上是 AutostartRegistry.cs 的 WindowsAutostartRegistry（只碰两个写死的值），
// mono 单测用内存里的假实现。mono 在 Linux 上会把 .NET 的注册表类模拟写到 ~/.mono，所以单测绝不碰真的注册表，
// 这个文件也不引用 Win32 的注册表命名空间（单测编进来的是这个文件，WindowsAutostartRegistry 不编进单测）。
// 托盘自己从不主动写注册表：只在收到服务的 autostart.apply 时写（你在网页、托盘菜单上点的，或者 E 按 6.4、6.5 选的）；
// --autostart 启动时不自动改由 E 保证（第 6.1 节），托盘不另加拒绝。
// 只用 C# 5 语法，只引用 mscorlib，能在 mono 上测。
using System;
using System.Text;

/// <summary>托盘碰的两个注册表位置。只有这两个，值名都是 OpenDots（WindowsAutostartRegistry 里写死）。</summary>
public enum AutostartKey {
  Run,               // HKCU\Software\Microsoft\Windows\CurrentVersion\Run
  StartupApproved,   // HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run
}

public enum RegKind { Missing, String, ExpandString, Binary, Other }

/// <summary>读到的值：Missing 是值不在（键不在也算）。</summary>
public sealed class RegRead {
  public RegKind Kind;
  public string Text;     // String、ExpandString：原文（不展开环境变量）
  public byte[] Bytes;    // Binary
  public static readonly RegRead Missing = new RegRead();
}

/// <summary>
/// 注册表的这几个操作，值名一律是 OpenDots，键只能是 AutostartKey 的两个。不接受外来的键名、值名：接口里根本没有这两个参数。
/// 出错（没有权限、IO）时抛异常，由 Autostart 接住。
/// </summary>
public interface IAutostartRegistry {
  RegRead Read(AutostartKey key);
  bool KeyExists(AutostartKey key);
  /// <summary>Run 的 OpenDots 写成 REG_SZ。Run 键不在时建（它本来就该在）。</summary>
  void WriteRun(string command);
  /// <summary>StartupApproved\Run 的 OpenDots 写成 REG_BINARY。键不在时不建，返回 false。</summary>
  bool WriteApproved(byte[] data);
  /// <summary>删掉 key 下的 OpenDots；值或键本来就不在时什么也不做。</summary>
  void Delete(AutostartKey key);
}

/// <summary>autostart.facts 的内容（第 6.2 节）。</summary>
public sealed class AutostartFacts {
  public string RunValue;       // Run 里 OpenDots 的原文，没有为 null
  public string Approved;       // StartupApproved\Run 里同名值的小写十六进制，没有为 null
  public string SelfCommand;    // "<本 exe 的完整路径>" --autostart
  public bool TargetExists;     // Run 里那个 exe 在不在：只有确定不在时为 false，查不了的报 true（见 Autostart.TargetExists）；Run 里没有时为 false
}

/// <summary>autostart.apply 做完的结果。</summary>
public sealed class AutostartResult {
  public bool Ok;
  public string Error;          // 没做成时的原因（回给服务，网页上显示）
  public string Log;            // 记进 tray.log 的一行
}

public sealed class Autostart {
  /// <summary>Run 里的命令行不超过 260 个字符（微软文档，第 6.1 节），超了拒绝写。</summary>
  public const int MaxCommandChars = 260;
  /// <summary>reenable 写回的值：02 加 11 个 0 字节（第 6.2 节）。</summary>
  public static readonly byte[] EnabledApproved = { 0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 };

  readonly IAutostartRegistry reg;
  readonly string selfCommand;
  readonly Func<string, bool> fileExists;
  readonly Func<string, string> expandEnv;
  readonly Func<char, bool> isNetworkDrive;

  /// <param name="exePath">本 exe 的完整路径</param>
  /// <param name="fileExists">查 Run 里那个 exe 在不在（Windows 上是 File.Exists；单测给假的）。只拿本地盘符的路径去查</param>
  /// <param name="expandEnv">REG_EXPAND_SZ 的值展开环境变量（Windows 上是 Environment.ExpandEnvironmentVariables）</param>
  /// <param name="isNetworkDrive">这个盘符是不是网络盘（Windows 上看 DriveInfo.DriveType 是不是 Network；单测给假的）</param>
  public Autostart(IAutostartRegistry reg, string exePath, Func<string, bool> fileExists, Func<string, string> expandEnv,
                   Func<char, bool> isNetworkDrive) {
    if (reg == null) throw new ArgumentNullException("reg");
    this.reg = reg;
    selfCommand = SelfCommandFor(exePath);
    this.fileExists = fileExists;
    this.expandEnv = expandEnv;
    this.isNetworkDrive = isNetworkDrive;
  }

  public string SelfCommand { get { return selfCommand; } }

  /// <summary>按自己的位置拼出的命令（第 6.1 节）：路径必须加引号（Windows 的路径里不会有引号）。</summary>
  public static string SelfCommandFor(string exePath) { return "\"" + exePath + "\" --autostart"; }

  /// <summary>
  /// 回 autostart.query 的事实。读注册表出错（没有权限等）时返回 null、error 是原因：托盘这时不回 facts，
  /// 服务 2 秒等不到回答就当 unsupported（C3），不拿一份读错的事实让服务去判断、去改。
  /// </summary>
  public AutostartFacts Query(out string error) {
    error = null;
    try {
      AutostartFacts f = new AutostartFacts();
      f.SelfCommand = selfCommand;
      RegRead run = reg.Read(AutostartKey.Run);
      // Run 的值不是字符串（REG_BINARY、REG_DWORD……，不是 OpenDots 写的）：报 null，服务当成 off，不自动改它；
      // 你开"登录时启动"时 enable 照样覆盖它，关的时候 disable 照样删掉它
      if (run.Kind == RegKind.String || run.Kind == RegKind.ExpandString) {
        f.RunValue = run.Text;
        string target = run.Kind == RegKind.ExpandString && expandEnv != null ? SafeExpand(run.Text) : run.Text;
        f.TargetExists = TargetExists(target, fileExists, isNetworkDrive);
      }
      RegRead ap = reg.Read(AutostartKey.StartupApproved);
      // StartupApproved 的值不是 REG_BINARY：报 null（等于"没有这个值"，第 6.2 节里没有的算启用）。
      // 任务管理器只写 REG_BINARY，别的类型是别的程序写的，不当成"你关掉了"，也就不会让服务给出"重新打开"
      if (ap.Kind == RegKind.Binary && ap.Bytes != null) f.Approved = Hex(ap.Bytes);
      return f;
    } catch (Exception e) {
      error = "读注册表出错：" + e.GetType().Name + "：" + e.Message;
      return null;
    }
  }

  string SafeExpand(string s) {
    try { return expandEnv(s); } catch (Exception) { return s; }
  }

  /// <summary>autostart.apply 的四个固定动作（第 6.2 节）。安全、权限、IO 异常（其实是所有异常）一律接住，回 ok:false。</summary>
  public AutostartResult Apply(string action) {
    try {
      switch (action) {
        case "enable":
          // 写 Run，删掉 StartupApproved 的同名值（先写 Run：写不进去就不动 StartupApproved）
          if (!FitsRun()) return TooLong(action);
          reg.WriteRun(selfCommand);
          reg.Delete(AutostartKey.StartupApproved);
          return Done(action, "写了 Run，删了 StartupApproved 的同名值");
        case "disable":
          reg.Delete(AutostartKey.Run);
          reg.Delete(AutostartKey.StartupApproved);
          return Done(action, "删了 Run 和 StartupApproved 的同名值");
        case "reenable":
          // 只写 StartupApproved；键不在时不建（不是任务管理器关掉的，没有什么可"重新打开"的）
          if (!reg.KeyExists(AutostartKey.StartupApproved) || !reg.WriteApproved(EnabledApproved))
            return Fail(action, "StartupApproved\\Run 键不存在，没有可以重新打开的");
          return Done(action, "StartupApproved 写回了启用（02 加 11 个 0 字节）");
        case "repoint":
          // 只改 Run，不碰 StartupApproved：你在任务管理器里的开关状态保留
          if (!FitsRun()) return TooLong(action);
          reg.WriteRun(selfCommand);
          return Done(action, "Run 改成了这一份");
      }
      return Fail(action, "不认识的动作");
    } catch (Exception e) {
      return Fail(action, "写注册表出错：" + e.GetType().Name + "：" + e.Message);
    }
  }

  bool FitsRun() { return selfCommand.Length <= MaxCommandChars; }

  AutostartResult TooLong(string action) {
    return Fail(action, "自启的命令行有 " + selfCommand.Length + " 个字符，超过了 Windows 的上限 " + MaxCommandChars
      + " 个，没有写。把 OpenDots 放到路径短一点的文件夹里再试。");
  }

  static AutostartResult Done(string action, string what) {
    AutostartResult r = new AutostartResult();
    r.Ok = true;
    r.Log = "自启：" + action + "：" + what;
    return r;
  }

  static AutostartResult Fail(string action, string why) {
    AutostartResult r = new AutostartResult();
    r.Ok = false;
    r.Error = why;
    r.Log = "自启：" + action + " 没做成：" + why;
    return r;
  }

  // ---------- Run 的值里的 exe 路径（targetExists） ----------

  /// <summary>File.Exists 能可靠回答的最长路径（MAX_PATH 260 含结尾的 0）。更长的不去查：没开长路径支持时 File.Exists 一律说没有。</summary>
  public const int MaxCheckedPathChars = 259;

  /// <summary>
  /// Run 的值指向的 exe 在不在（第 6.2 节）。只有能确定不在时才报 false：取得出本地盘符的路径（\\?\X:\… 去掉前缀照本地算），
  /// 那个盘不是网络盘，fileExists 说没有。别的一律报 true（"在"）：服务据此判成 other_copy，什么都不自动改，给你按钮；
  /// 报 false 的话服务会判成 moved，照 6.5 自动 repoint、照 6.4 可能 disable，把另一份还在的拷贝的自启改掉。报 true 的有：
  /// - UNC（\\server\…）、\\?\UNC\…、\\.\…、相对路径、看不懂的格式：不是本地盘符的路径，查不了；
  /// - 网络盘（映射的 Z:\）：File.Exists 要走网络，网络盘断开时会在界面线程上卡住，不查；
  /// - 路径太长（超过 259 个字符）、查的时候出错、没给查的函数。
  /// Run 里没有值（runValue 为 null）时为 false：没有可查的东西。不抛异常。
  /// </summary>
  public static bool TargetExists(string runValue, Func<string, bool> fileExists, Func<char, bool> isNetworkDrive) {
    if (runValue == null) return false;
    string path = ExtractExePath(runValue);
    if (path == null || path.Length > MaxCheckedPathChars || fileExists == null || isNetworkDrive == null) return true;
    try {
      if (isNetworkDrive(path[0])) return true;
      return fileExists(path);
    } catch (Exception) {
      return true;
    }
  }

  /// <summary>
  /// 从 Run 的值里取出要查的本地 exe 路径；取不出、不是本地盘符的路径时返回 null（targetExists 当作"在"）。
  /// - 开头（去掉前导空白）是引号：取引号里面的，没有配对的引号算取不出。
  /// - 不带引号：照 CreateProcess 处理不带引号的路径的方式，从左往右找第一个"以 .exe 结尾、后面是空白或到头"的位置，
  ///   取它之前的（C:\Program Files\OpenDots\OpenDots.exe --autostart 取到 .exe 为止）；没有 .exe 时取第一个空白之前的。
  /// - \\?\X:\… 去掉 \\?\ 照本地路径算。
  /// - 只认盘符开头的绝对路径（C:\…）：相对路径、\ 开头、UNC（\\server\…）、\\?\UNC\…、\\.\… 一律 null。
  /// - 路径里有不合法的字符（引号、&lt;、&gt;、|、控制字符、通配符……）也是 null。
  /// </summary>
  public static string ExtractExePath(string runValue) {
    if (runValue == null) return null;
    string s = runValue.TrimStart(' ', '\t');
    string path;
    if (s.Length > 0 && s[0] == '"') {
      int close = s.IndexOf('"', 1);
      if (close < 0) return null;
      path = s.Substring(1, close - 1);
    } else {
      path = null;
      int from = 0;
      while (true) {
        int at = s.IndexOf(".exe", from, StringComparison.OrdinalIgnoreCase);
        if (at < 0) break;
        int end = at + 4;
        if (end == s.Length || s[end] == ' ' || s[end] == '\t') { path = s.Substring(0, end); break; }
        from = at + 1;
      }
      if (path == null) {
        int sp = s.IndexOfAny(new char[] { ' ', '\t' });
        path = sp < 0 ? s : s.Substring(0, sp);
      }
    }
    if (path.StartsWith(@"\\?\", StringComparison.Ordinal)) path = path.Substring(4);   // \\?\UNC\… 去掉前缀以后也不是盘符开头
    return IsDriveAbsolute(path) ? path : null;
  }

  /// <summary>盘符开头的绝对路径（X:\ 或 X:/），没有不合法的字符，不超过 32767 个字符。</summary>
  public static bool IsDriveAbsolute(string path) {
    if (string.IsNullOrEmpty(path) || path.Length < 4 || path.Length > 32767) return false;
    char d = path[0];
    if (!((d >= 'A' && d <= 'Z') || (d >= 'a' && d <= 'z')) || path[1] != ':' || (path[2] != '\\' && path[2] != '/')) return false;
    for (int i = 0; i < path.Length; i++) {
      char c = path[i];
      if (c < 0x20 || c == '"' || c == '<' || c == '>' || c == '|' || c == '*' || c == '?') return false;
      if (c == ':' && i != 1) return false;   // 备用数据流（a.exe:stream）也不认
    }
    return true;
  }

  /// <summary>字节写成小写十六进制，不带分隔符（02 00 00 … → "020000…"）。</summary>
  public static string Hex(byte[] b) {
    StringBuilder sb = new StringBuilder(b.Length * 2);
    foreach (byte x in b) sb.Append("0123456789abcdef"[x >> 4]).Append("0123456789abcdef"[x & 0xF]);
    return sb.ToString();
  }
}
