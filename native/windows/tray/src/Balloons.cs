// SPDX-License-Identifier: GPL-3.0-or-later
// 托盘气泡的文字（m6-spec 5.5、5.8、7.1）：服务的 notify、第一次启动的"在 ^ 里"、升级后的"已升级到 <版本>"、按住 Shift 复制配对页地址后的"已复制"。
// 同一时刻只显示一条，新的顶掉旧的（Shell_NotifyIcon 本来就这样）；限流、合并、锁定时那一条都是服务的事，托盘收到什么弹什么。
// 只用 C# 5 语法，只引用 mscorlib，能在 mono 上测。
using System;
using System.Text;

public sealed class Balloon {
  public string Title;
  public string Text;
}

public static class Balloons {
  /// <summary>NOTIFYICONDATA 的 szInfoTitle 是 64 个 WCHAR，含结尾的 0：最多 63 个字符。</summary>
  public const int TitleMax = 63;
  /// <summary>szInfo 是 256 个 WCHAR，含结尾的 0：最多 255 个字符。</summary>
  public const int TextMax = 255;
  /// <summary>
  /// notify 的 body 是 null（你开了"只显示种类"）或空时的正文。不能空着：.NET Framework 的 NotifyIcon.ShowBalloonTip
  /// 遇到 null 或空的 tipText 抛 ArgumentException（NotifyIconEmptyOrNullTipText），Shell_NotifyIcon 收到空的 szInfo 也是把气泡收掉。
  /// 这句不带任何内容，所以"只显示种类"照样不泄露正文。
  /// </summary>
  public const string EmptyBodyText = "点这里打开 OpenDots 查看";
  public const string HintTitle = "OpenDots 在任务栏右下角的 ^ 里";
  public const string HintText = "单击图标打开 OpenDots，右键看更多选项。";

  /// <summary>
  /// 截到 max 个 UTF-16 单元以内：超了就取前 max-1 个再加"…"（一个单元），不把代理对切成两半。
  /// 不自己截的话 .NET 封送 ByValTStr 时会悄悄截掉，看不出被截了。
  /// </summary>
  public static string Fit(string s, int max) {
    if (s == null) return "";
    if (s.Length <= max) return s;
    int n = max - 1;
    if (n > 0 && Char.IsHighSurrogate(s[n - 1])) n--;
    return s.Substring(0, n) + "…";
  }

  /// <summary>
  /// 先清洗再截：去掉控制字符（Clean），清完是空的正文换成占位，最后截到上限（Fit）。
  /// </summary>
  public static Balloon Make(string title, string text) {
    Balloon b = new Balloon();
    string t = Clean(title), x = Clean(text);
    b.Title = Fit(t, TitleMax);
    b.Text = Fit(x.Length == 0 ? EmptyBodyText : x, TextMax);
    return b;
  }

  /// <summary>
  /// 控制字符（U+0000～U+001F、U+007F～U+009F，换行、制表符也在内）换成空格，连续的空白合成一个空格，去掉头尾的空白。
  /// Shell_NotifyIcon 拿到的是以 0 结尾的字符串：正文以 U+0000 开头时 szInfo 是空串，等于把气泡收掉；
  /// 标题、正文中间的 U+0000 会把后面的悄悄截掉。null 当空的。
  /// </summary>
  public static string Clean(string s) {
    if (s == null) return "";
    StringBuilder sb = new StringBuilder(s.Length);
    bool gap = false;
    foreach (char c0 in s) {
      char c = c0 <= '\u001F' || (c0 >= '\u007F' && c0 <= '\u009F') ? ' ' : c0;
      if (Char.IsWhiteSpace(c)) { gap = true; continue; }
      if (gap && sb.Length > 0) sb.Append(' ');
      gap = false;
      sb.Append(c);
    }
    return sb.ToString();
  }

  /// <summary>服务的 notify {title, body}。</summary>
  public static Balloon ForNotify(string title, string body) { return Make(title, body); }

  /// <summary>
  /// 启动时弹哪一条本地气泡（最多一条）：--after-cancel 什么都不弹（安装取消了，什么都没升级，把旧版重新拉起来）；
  /// --after-upgrade 弹"已升级到 &lt;版本&gt;"，不然第一次启动弹"在 ^ 里"，都不是就不弹。
  /// 点这两条都照"打开 OpenDots"处理（不带 notifyId）。--after-cancel 时 TrayApp 也不去记第一次启动的标记（不算弹过）。
  /// </summary>
  public static Balloon Startup(bool afterUpgrade, bool afterCancel, bool firstLaunch, string version) {
    if (afterCancel) return null;
    if (afterUpgrade) return Make("OpenDots 已升级到 " + version, "OpenDots 照常在后台运行，点这里打开。");
    if (firstLaunch) return Make(HintTitle, HintText);
    return null;
  }

  /// <summary>按住 Shift 点"配对新的浏览器"、地址放进了剪贴板（审查 tray-clipboard-contended）。点它照"打开 OpenDots"处理，和别的本地气泡一样。</summary>
  public static Balloon Copied() {
    return Make("已复制配对页的地址", "粘贴到要配对的浏览器的地址栏里打开。");
  }
}
