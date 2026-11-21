// SPDX-License-Identifier: GPL-3.0-or-later
// 托盘用到的几个 Win32 调用。
using System;
using System.Runtime.InteropServices;

static class Native {
  const int STD_INPUT_HANDLE = -10, STD_OUTPUT_HANDLE = -11, STD_ERROR_HANDLE = -12;
  const uint HANDLE_FLAG_INHERIT = 0x1;

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr GetStdHandle(int nStdHandle);

  [DllImport("kernel32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  static extern bool SetHandleInformation(IntPtr hObject, uint dwMask, uint dwFlags);

  const int ASFW_ANY = -1;

  [DllImport("user32.dll", SetLastError = true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  static extern bool AllowSetForegroundWindow(int dwProcessId);

  /// <summary>
  /// 把这个进程的前台权限交出去，任何进程都能用一次（AllowSetForegroundWindow(ASFW_ANY)），到你下一次按键、点鼠标为止
  /// （审查 tray-second-instance-foreground）。Windows 的前台锁：只有前台进程、它起的进程、刚收到你的输入的进程能把窗口带到前面，
  /// 别的只闪任务栏按钮。这个进程自己没有权限时调用失败，什么也不发生。返回调用成没成（失败、不是 Windows 都是 false），不抛。
  /// </summary>
  public static bool AllowAnyForeground() {
    try { return AllowSetForegroundWindow(ASFW_ANY); }
    catch (Exception) { return false; }   // 不是 Windows（mono 上跑测试）
  }

  /// <summary>
  /// 托盘自己继承来的标准句柄（比如安装程序、终端拉起它时给的）设成不可继承，免得 Process.Start（bInheritHandles 为 TRUE）
  /// 把它们也带进 node、再从 node 漏给 Agent。和 libuv 的 uv_disable_stdio_inheritance 一个做法（m6-checks F10）。
  /// 托盘起 node 时，node 那边只拿到三路新建的管道（第 11 条）。
  /// </summary>
  public static void MakeStdHandlesNonInheritable() {
    foreach (int which in new int[] { STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE }) {
      try {
        IntPtr h = GetStdHandle(which);
        if (h == IntPtr.Zero || h == new IntPtr(-1)) continue;
        SetHandleInformation(h, HANDLE_FLAG_INHERIT, 0);
      } catch (Exception) {
        // 不是 Windows（mono 上跑测试）或者没有这个句柄：不管
      }
    }
  }
}
