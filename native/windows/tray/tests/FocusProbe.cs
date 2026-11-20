// SPDX-License-Identifier: GPL-3.0-or-later
// wine 冒烟用（审查 S2：弹窗的初始焦点）：列出看得见的、标题以 "OpenDots" 开头的顶层窗口，
// 和窗口所在线程上有键盘焦点的控件（GetGUIThreadInfo 的 hwndFocus）的文字。
// 用法：wine FocusProbe.exe <输出文件（Windows 路径）>；每行 "窗口标题<TAB>焦点控件的文字<TAB>焦点控件的类名"，UTF-8 不带 BOM。
// 没有焦点时文字和类名写 "-"。只读别的窗口，不发点击、不改焦点。只用 C# 5 语法。
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

static class FocusProbe {
  delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);

  [StructLayout(LayoutKind.Sequential)]
  struct RECT { public int Left, Top, Right, Bottom; }

  [StructLayout(LayoutKind.Sequential)]
  struct GUITHREADINFO {
    public int cbSize;
    public int flags;
    public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret;
    public RECT rcCaret;
  }

  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll", SetLastError = true)] static extern bool GetGUIThreadInfo(uint tid, ref GUITHREADINFO info);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder sb, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint msg, IntPtr wParam, StringBuilder lParam, uint flags, uint timeoutMs, out IntPtr result);

  const uint WM_GETTEXT = 0x000D, SMTO_ABORTIFHUNG = 0x0002;

  // WM_GETTEXT 跨进程也能取到控件的文字（GetWindowText 取不到别的进程里控件的文字）
  static string Text(IntPtr hwnd) {
    StringBuilder sb = new StringBuilder(512);
    IntPtr r;
    if (SendMessageTimeout(hwnd, WM_GETTEXT, new IntPtr(sb.Capacity), sb, SMTO_ABORTIFHUNG, 2000, out r) == IntPtr.Zero) return "?";
    return sb.ToString();
  }

  static string ClassOf(IntPtr hwnd) {
    StringBuilder sb = new StringBuilder(256);
    GetClassName(hwnd, sb, sb.Capacity);
    return sb.ToString();
  }

  static string Clean(string s) { return s.Replace("\t", " ").Replace("\r", " ").Replace("\n", " "); }

  static int Main(string[] argv) {
    if (argv.Length != 1) { Console.Error.WriteLine("用法：FocusProbe <输出文件>"); return 2; }
    List<string> lines = new List<string>();
    EnumWindows(delegate(IntPtr hwnd, IntPtr lp) {
      if (!IsWindowVisible(hwnd)) return true;
      string title = Text(hwnd);
      if (!title.StartsWith("OpenDots", StringComparison.Ordinal)) return true;
      uint pid;
      uint tid = GetWindowThreadProcessId(hwnd, out pid);
      GUITHREADINFO gi = new GUITHREADINFO();
      gi.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO));
      string focus = "-", cls = "-";
      if (GetGUIThreadInfo(tid, ref gi) && gi.hwndFocus != IntPtr.Zero) {
        focus = Text(gi.hwndFocus);
        cls = ClassOf(gi.hwndFocus);
      }
      lines.Add(Clean(title) + "\t" + Clean(focus) + "\t" + Clean(cls));
      return true;
    }, IntPtr.Zero);
    File.WriteAllText(argv[0], string.Join("\n", lines.ToArray()) + "\n", new UTF8Encoding(false));
    return 0;
  }
}
