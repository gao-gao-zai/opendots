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
    TrayArgs args = TrayArgs.Parse(argv);
    TrayLog log = new TrayLog(TrayLog.DefaultPath(), TrayLog.DefaultMaxBytes);

    if (args.Quit) {
      // 安装程序升级、卸载前跑（第 7.2、7.4 节）：不起托盘，只让正在跑的那个退出
      if (args.Error != null) { log.Write("--quit 的参数不对：" + args.Error); return 2; }
      return SingleInstance.Quit(args.QuitWaitSeconds, log.Write);
    }
    if (args.Error != null) log.Write("参数不对，忽略：" + args.Error);

    Native.MakeStdHandlesNonInheritable();

    SingleInstance single = SingleInstance.Acquire(!args.Autostart);
    if (single == null) {
      log.Write(args.Autostart ? "已经有一个托盘在跑（登录自启），退出" : "已经有一个托盘在跑，转给它打开");
      return 0;
    }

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
