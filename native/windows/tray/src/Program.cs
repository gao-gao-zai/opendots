// SPDX-License-Identifier: GPL-3.0-or-later
// OpenDots.exe 的入口（m6-spec 5.1）：托盘兼启动器，C# WinForms，目标 .NET Framework 4.8，零依赖，GUI 子系统。
// 它是服务进程 node\node.exe app\server.mjs --control-stdio 的父进程兼看门狗，两边在三路匿名管道上传 JSON 行。
// 参数见 TrayArgs.cs。版本号、commit 由构建写进 BuildInfo（build.sh 生成），默认取 packages/server/src/version.ts。
using System;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;

static class Program {
  [STAThread]
  static int Main(string[] argv) {
    // 私有提示只信本次包查询；只清当前进程，原样继承环境的退路也不会带入伪造值。
    Environment.SetEnvironmentVariable(CodexDesktop.ExecutableHint, null);
    TrayArgs args = TrayArgs.Parse(argv);
    TrayLog log = new TrayLog(TrayLog.DefaultPath(), TrayLog.DefaultMaxBytes);

    if (args.QuitMode) {
      // 安装程序升级、卸载前跑（第 7.2、7.4 节）：不起托盘，只让正在跑的那个退出。
      // --only-self：只让这一份 exe 起的托盘退出，别的位置的那一份（比如压缩包版）不动（审查 F-UNINST-3）
      if (args.Error != null) { log.Write("--quit 的参数不对：" + args.Error); return 2; }
      return SingleInstance.Quit(args.QuitWaitSeconds, args.OnlySelf, log.Write);
    }
    if (args.Error != null) log.Write("参数不对，忽略：" + args.Error);

    Native.MakeStdHandlesNonInheritable();

    // 已经有托盘在跑：照 SignalOpenToRunningTray（和自动打开是同一个条件）决定要不要让它打开网页，自己退出。
    // 单实例的互斥量、事件打不开（被提权的实例占着、同名不同类型）时 Acquire 记一行日志，也照"已有实例"退出。
    // 转给它打开之前先把前台权限交出去，它打开的浏览器才能到前面（审查 tray-second-instance-foreground）
    SingleInstance single = SingleInstance.Acquire(args.SignalOpenToRunningTray, Native.AllowAnyForeground, log.Write);
    if (single == null) return 0;

    Application.EnableVisualStyles();
    Application.SetCompatibleTextRenderingDefault(false);
    Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
    Application.ThreadException += delegate(object s, ThreadExceptionEventArgs e) {
      log.Write("界面线程上的异常：" + e.Exception);
    };
    AppDomain.CurrentDomain.UnhandledException += delegate(object s, UnhandledExceptionEventArgs e) {
      // 托盘自己崩了：服务的 stdin 读到 EOF，会正常关闭（第 5.2 节第四行）
      log.Write("托盘崩溃：" + e.ExceptionObject);
    };

    string exe = Assembly.GetEntryAssembly().Location;
    TrayApp app = new TrayApp(args, single, log, exe);
    Application.Run(app);
    return app.ExitCode;
  }
}
