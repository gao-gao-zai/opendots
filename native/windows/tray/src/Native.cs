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
