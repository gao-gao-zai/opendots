// SPDX-License-Identifier: GPL-3.0-or-later
// 托盘的命令行（m6-spec 5.4、5.6、7.1、7.2）：
//   （不带参数）            你双击或从开始菜单点的：launchedBy user，服务起来后自动"打开"一次
//   --autostart             登录时自启（Run 键）：launchedBy autostart，不自动打开网页
//   --after-install         安装程序装完拉起：launchedBy install，照手动启动处理（自动打开一次）
//   --after-upgrade         升级完拉起：launchedBy install，不开浏览器（只弹气泡"已升级到 <版本>"，D2）
//   --after-cancel          安装程序让托盘退出以后你取消了（或者还没拷文件就失败了），文件没动，把旧版重新拉起来：
//                           launchedBy install，不开浏览器，不弹本地气泡（不弹"已升级"，也不弹第一次启动的"在 ^ 里"、不记下标记），
//                           别的和手动启动一样。和 --after-install、--after-upgrade、--autostart、--quit 互斥
//   --quit [--wait <秒>] [--only-self]
//                           让正在跑的托盘退出，最多等这么多秒（默认 60），退出码 0 表示已经退了（给安装程序用）。
//                           带 --only-self 时只让这一份 OpenDots.exe 起的托盘退出，退出码见 SingleInstance.DecideOnlySelf
// 不认识的参数忽略（记日志）。参数不对时：--quit 模式（带了 --quit 或 --only-self）以退出码 2 结束，不是 --quit 模式记日志、照常启动
// （--after-cancel 和别的启动参数撞了：当作没给 --after-cancel）。
// 只用 C# 5 语法，只引用 mscorlib，能在 mono 上测。
using System;
using System.Collections.Generic;
using System.Globalization;

public sealed class TrayArgs {
  public const int DefaultQuitWaitSeconds = 60;
  public const int MaxQuitWaitSeconds = 3600;

  public bool Quit;
  public int QuitWaitSeconds = DefaultQuitWaitSeconds;
  public bool Autostart;
  public bool AfterInstall;
  public bool AfterUpgrade;
  public bool AfterCancel;
  /// <summary>--quit --only-self：只让这一份 OpenDots.exe 起的托盘退出（审查 F-UNINST-3）。</summary>
  public bool OnlySelf;
  public string Error;                                   // 参数不对（--quit 模式下以退出码 2 结束）
  public readonly List<string> Ignored = new List<string>();

  /// <summary>hello 里的 launchedBy。</summary>
  public string LaunchedBy {
    get {
      if (AfterInstall || AfterUpgrade || AfterCancel) return "install";
      if (Autostart) return "autostart";
      return "user";
    }
  }

  /// <summary>服务起来后要不要自动"打开"一次：手动启动和 --after-install 要，--autostart、--after-upgrade、--after-cancel 不要。</summary>
  public bool AutoOpen { get { return !Autostart && !AfterUpgrade && !AfterCancel; } }

  /// <summary>
  /// 这次是 --quit 模式（不起托盘，只让正在跑的那个退出）：带了 --quit，或者带了只能和 --quit 一起用的 --only-self。
  /// 单给 --only-self 时参数不对（Error），Program 以退出码 2 结束，不起托盘：调用的人本来要的是"退出"。
  /// </summary>
  public bool QuitMode { get { return Quit || OnlySelf; } }

  /// <summary>
  /// 已经有托盘在跑时，这次启动要不要让它打开网页（第 5.4 节）。和 AutoOpen 是同一个条件：本来就要自动打开的启动才转给它打开，
  /// 登录自启、升级完拉起来的不替你开浏览器（审查 S5：原来 Program 用的是 !Autostart，--after-upgrade 会让已有的托盘开浏览器）。
  /// Program 只从这里取，交给 TrayCore 的 AutoOpen 只从 ToTrayInfo 取，单测对照两处。
  /// </summary>
  public bool SignalOpenToRunningTray { get { return AutoOpen; } }

  /// <summary>交给 TrayCore 的启动信息。</summary>
  public TrayInfo ToTrayInfo(string trayVersion, string exePath) {
    TrayInfo info = new TrayInfo();
    info.TrayVersion = trayVersion;
    info.ExePath = exePath;
    info.LaunchedBy = LaunchedBy;
    info.AutoOpen = AutoOpen;
    return info;
  }

  public static TrayArgs Parse(string[] args) {
    TrayArgs a = new TrayArgs();
    bool sawWait = false;
    for (int i = 0; i < args.Length; i++) {
      string s = args[i];
      switch (s) {
        case "--quit": a.Quit = true; break;
        case "--wait": {
          sawWait = true;
          int n;
          if (i + 1 >= args.Length || !int.TryParse(args[i + 1], NumberStyles.None, CultureInfo.InvariantCulture, out n) || n > MaxQuitWaitSeconds) {
            a.Error = "--wait 后面要跟 0～" + MaxQuitWaitSeconds + " 的秒数";
          } else {
            a.QuitWaitSeconds = n;
            i++;
          }
          break;
        }
        case "--autostart": a.Autostart = true; break;
        case "--after-install": a.AfterInstall = true; break;
        case "--after-upgrade": a.AfterUpgrade = true; break;
        case "--after-cancel": a.AfterCancel = true; break;
        case "--only-self": a.OnlySelf = true; break;
        default: a.Ignored.Add(s); break;
      }
    }
    if (sawWait && !a.Quit && a.Error == null) a.Error = "--wait 只能和 --quit 一起用";
    if (a.OnlySelf && !a.Quit && a.Error == null) a.Error = "--only-self 只能和 --quit 一起用";
    if (a.AfterCancel) {
      List<string> clash = new List<string>();
      if (a.AfterInstall) clash.Add("--after-install");
      if (a.AfterUpgrade) clash.Add("--after-upgrade");
      if (a.Autostart) clash.Add("--autostart");
      if (a.Quit) clash.Add("--quit");
      if (clash.Count > 0) {
        if (a.Error == null) a.Error = "--after-cancel 不能和 " + string.Join("、", clash.ToArray()) + " 一起用";
        a.AfterCancel = false;   // 不是 --quit 模式时照常启动：当作没给 --after-cancel，别的参数照旧
      }
    }
    return a;
  }
}
