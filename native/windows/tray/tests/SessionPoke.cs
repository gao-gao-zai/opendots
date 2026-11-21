// SPDX-License-Identifier: GPL-3.0-or-later
// wine 冒烟用（审查 tray-endsession-cancel）：冒充一次被取消的注销。找到托盘收注销消息的隐藏窗口（标题 "OpenDots session"），
// 先发 WM_QUERYENDSESSION，再发 wParam 为 FALSE 的 WM_ENDSESSION（注销被别的程序挡住、你点了"取消"时系统发的就是这个）。
// 不用真的注销，wine 和真 Windows 上都能跑。
// 用法：wine SessionPoke.exe <输出文件（Windows 路径）>；输出一行 "query=<WM_QUERYENDSESSION 的返回值> end=ok"，UTF-8 不带 BOM。
// 找不到窗口退出码 3，发消息超时退出码 4。只用 C# 5 语法。
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

static class SessionPoke {
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr FindWindowW(string className, string windowName);
  [DllImport("user32.dll", SetLastError = true)]
  static extern IntPtr SendMessageTimeoutW(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam, uint flags, uint timeoutMs, out IntPtr result);

  const uint WM_QUERYENDSESSION = 0x0011, WM_ENDSESSION = 0x0016, SMTO_ABORTIFHUNG = 0x0002;
  static readonly IntPtr ENDSESSION_LOGOFF = new IntPtr(unchecked((int)0x80000000));

  static int Main(string[] argv) {
    if (argv.Length != 1) { Console.Error.WriteLine("用法：SessionPoke <输出文件>"); return 2; }
    IntPtr hwnd = FindWindowW(null, "OpenDots session");
    if (hwnd == IntPtr.Zero) { Write(argv[0], "nowindow"); return 3; }
    IntPtr q;
    if (SendMessageTimeoutW(hwnd, WM_QUERYENDSESSION, IntPtr.Zero, ENDSESSION_LOGOFF, SMTO_ABORTIFHUNG, 10000, out q) == IntPtr.Zero) {
      Write(argv[0], "query=timeout");
      return 4;
    }
    IntPtr e;
    if (SendMessageTimeoutW(hwnd, WM_ENDSESSION, IntPtr.Zero, ENDSESSION_LOGOFF, SMTO_ABORTIFHUNG, 10000, out e) == IntPtr.Zero) {
      Write(argv[0], "query=" + q.ToInt64() + " end=timeout");
      return 4;
    }
    Write(argv[0], "query=" + q.ToInt64() + " end=ok");
    return 0;
  }

  static void Write(string path, string text) {
    File.WriteAllText(path, text + "\n", new UTF8Encoding(false));
  }
}
