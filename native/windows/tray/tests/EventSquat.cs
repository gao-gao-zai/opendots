// SPDX-License-Identifier: GPL-3.0-or-later
// wine 冒烟用（审查 proc-windows-2）：冒充一个以管理员身份跑的托盘。建 Local\OpenDots.Tray.Quit，安全描述符拒绝 Everyone 的全部访问，
// 别的进程打开它时得到"拒绝访问"（.NET 抛 UnauthorizedAccessException），和提权托盘建的事件、普通权限的 --quit 去打开时一样。
// 建的人自己的句柄不受影响（新建时不查 DACL）。
// 用法：EventSquat.exe <就绪文件> <结束文件>：建好后写就绪文件（内容 ok 或者出错的原因），看到结束文件（最多 120 秒）后关掉句柄退出。
// 只在 wine 的 scratch 前缀里跑。只用 C# 5 语法。
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

static class EventSquat {
  const string QuitEventName = @"Local\OpenDots.Tray.Quit";
  const string DenyEveryone = "D:(D;;GA;;;WD)";
  const int ErrorAlreadyExists = 183;

  [StructLayout(LayoutKind.Sequential)]
  struct SecurityAttributes {
    public int Length;
    public IntPtr SecurityDescriptor;
    public int InheritHandle;
  }

  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string sddl, uint revision, out IntPtr sd, IntPtr size);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateEventW(ref SecurityAttributes sa, bool manualReset, bool initialState, string name);

  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr h);

  [DllImport("kernel32.dll")]
  static extern IntPtr LocalFree(IntPtr p);

  static int Main(string[] argv) {
    if (argv.Length != 2) { Console.Error.WriteLine("用法：EventSquat.exe <就绪文件> <结束文件>"); return 2; }
    string ready = argv[0], stop = argv[1];
    IntPtr sd;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(DenyEveryone, 1, out sd, IntPtr.Zero)) {
      File.WriteAllText(ready, "安全描述符建不了：" + Marshal.GetLastWin32Error());
      return 3;
    }
    SecurityAttributes sa = new SecurityAttributes();
    sa.Length = Marshal.SizeOf(typeof(SecurityAttributes));
    sa.SecurityDescriptor = sd;
    IntPtr h = CreateEventW(ref sa, false, false, QuitEventName);
    int err = Marshal.GetLastWin32Error();
    LocalFree(sd);
    if (h == IntPtr.Zero) { File.WriteAllText(ready, "事件建不了：" + err); return 4; }
    if (err == ErrorAlreadyExists) { CloseHandle(h); File.WriteAllText(ready, "事件已经有了（有托盘在跑？）"); return 5; }
    File.WriteAllText(ready, "ok");
    for (int i = 0; i < 1200 && !File.Exists(stop); i++) Thread.Sleep(100);
    CloseHandle(h);
    return 0;
  }
}
