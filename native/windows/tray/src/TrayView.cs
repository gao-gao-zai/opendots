// SPDX-License-Identifier: GPL-3.0-or-later
// 图标、提示文字、菜单状态（m6-spec 5.5 的两张表，"登录时启动"照 6.2、6.3），由 TrayCore 的状态推出来。纯函数，能在 mono 上测。
// 只用 C# 5 语法，只引用 mscorlib。
using System;

public enum IconBase { Normal, Gray, Error }
public enum IconBadge { None, Pending, Paused, Locked, Question, Cross }

public sealed class TrayViewModel {
  public IconBase Base;
  public IconBadge Badge;
  public string Tooltip;
  public string OpenText;
  public bool OpenEnabled;
  public bool PairEnabled;
  public string PauseText;
  public bool PauseEnabled;
  public bool RestartEnabled;
  public string AutostartText;
  public bool AutostartChecked;
  public bool AutostartEnabled;
}

public static class TrayView {
  /// <summary>.NET Framework 的 NotifyIcon.Text 上限是 63 个字符（第 5.5 节，W5 在 Windows 上核对）。</summary>
  public const int TooltipMax = 63;

  public static TrayViewModel Compute(TrayCore core) {
    TrayViewModel v = new TrayViewModel();
    v.OpenText = "打开 OpenDots";
    v.PauseText = "暂停所有工作";
    ControlState s = core.State;
    bool running = core.Phase == SupervisorPhase.Running && core.ChildAlive;
    // "服务在跑"：子进程在跑、hello 对上了（第 5.5 节）。HTTP 还没起来时点了先记着，起来以后再发
    v.OpenEnabled = running && core.HandshakeOk;
    v.PairEnabled = v.OpenEnabled;
    v.PauseEnabled = core.PauseEnabled;
    if (s != null && s.Paused) v.PauseText = "继续";
    if (s != null && s.Phase == "locked") v.OpenText = "解锁 OpenDots…";
    v.RestartEnabled = core.Phase == SupervisorPhase.Stopped;
    v.AutostartText = AutostartText(core.AutostartStatus);
    v.AutostartChecked = core.AutostartStatus == "on";
    v.AutostartEnabled = core.AutostartMenuEnabled;

    switch (core.Phase) {
      case SupervisorPhase.Stopped: {
        v.Base = IconBase.Error;
        v.Badge = IconBadge.Cross;
        StoppedInfo st = core.Stopped;
        v.Tooltip = st != null && st.Kind == StopKind.CrashLoop ? "OpenDots：已停止"
          : st != null && st.ShutdownError ? "OpenDots：退出时出错"
          : st != null && st.UnexpectedExit ? "OpenDots：后台服务意外退出" : "OpenDots：启动失败";
        return Fit(v);
      }
      case SupervisorPhase.Quitting:
      case SupervisorPhase.Exited:
        v.Base = IconBase.Gray;
        v.Tooltip = "OpenDots：正在退出";
        v.OpenEnabled = v.PairEnabled = false;
        return Fit(v);
      case SupervisorPhase.Idle:
      case SupervisorPhase.RestartWait:
        v.Base = IconBase.Gray;
        v.Tooltip = "OpenDots：正在启动";
        return Fit(v);
    }

    if (core.VersionMismatch) {
      v.Base = IconBase.Error;
      v.Badge = IconBadge.Cross;
      v.Tooltip = "OpenDots：启动失败";
      return Fit(v);
    }
    // 收到第一条 state 之前当作 starting（C 块：第一轮启动完成之前不发 state）
    string phase = s == null ? "starting" : s.Phase;
    switch (phase) {
      case "open":
        v.Base = IconBase.Normal;
        if (s.Paused) {
          v.Badge = IconBadge.Paused;
          v.Tooltip = "OpenDots：已暂停" + PendingSuffix(s.Pending);
        } else {
          v.Badge = s.Pending > 0 ? IconBadge.Pending : IconBadge.None;
          v.Tooltip = "OpenDots：运行中" + PendingSuffix(s.Pending);
        }
        break;
      case "locked":
        v.Base = IconBase.Normal;
        v.Badge = IconBadge.Locked;
        v.Tooltip = "OpenDots：已锁定，点开解锁";
        break;
      case "confirm_move":
        v.Base = IconBase.Normal;
        v.Badge = IconBadge.Question;
        v.Tooltip = "OpenDots：等你确认数据目录";
        break;
      case "moving":
        v.Base = IconBase.Gray;
        v.Tooltip = "OpenDots：正在搬数据目录";
        break;
      case "stopping":
        v.Base = IconBase.Gray;
        v.Tooltip = "OpenDots：正在退出";
        break;
      default:
        v.Base = IconBase.Gray;
        v.Tooltip = "OpenDots：正在启动";
        break;
    }
    return Fit(v);
  }

  /// <summary>
  /// "登录时启动"的文字（第 6.2 节的表）：on 打勾；off、moved 不打勾；disabled_by_you、other_copy 不打勾，加一句短的说明
  /// （详细的说明和"重新打开""改成这一份"按钮在网页上）。unsupported、还没报、服务没在跑时变灰（AutostartMenuEnabled）。
  /// </summary>
  public static string AutostartText(string status) {
    if (status == "disabled_by_you") return "登录时启动（在任务管理器里关掉了）";
    if (status == "other_copy") return "登录时启动（指向另一份）";
    return "登录时启动";
  }

  static string PendingSuffix(int pending) { return pending > 0 ? "，" + pending + " 件待你处理" : ""; }

  static TrayViewModel Fit(TrayViewModel v) {
    v.Tooltip = Truncate(v.Tooltip, TooltipMax);
    return v;
  }

  /// <summary>截到 max 个 UTF-16 单元以内，不把代理对切成两半。</summary>
  public static string Truncate(string s, int max) {
    if (s == null || s.Length <= max) return s;
    int n = max;
    if (n > 0 && Char.IsHighSurrogate(s[n - 1])) n--;
    return s.Substring(0, n);
  }
}

/// <summary>
/// 一个弹窗的按钮：文字（按序号，从左往右）、默认按钮（初始焦点和回车落在它上面）、不关窗口的按钮。
/// 默认按钮一律是不会丢东西的那个：停下的窗口是"重试/重新启动"，退出确认是"不退出"
/// （审查 S2：原来焦点落在"退出"上，回车、空格就把托盘退了）。Dialogs.cs 的 PromptForm 照这里设焦点和 AcceptButton。
/// </summary>
public sealed class DialogButtons {
  public string[] Texts;
  public int Default;
  public int KeepOpen = -1;   // 点了不关窗口（"查看日志""下载 Git"）
  public int Restart = -1;    // "重试/重新启动"
  public int Quit = -1;       // "退出"

  /// <summary>停下的窗口（第 5.2 节）：[重试或重新启动, 查看日志或下载 Git, 退出]，默认"重试"。</summary>
  public static DialogButtons Stopped(StoppedInfo s) {
    DialogButtons b = new DialogButtons();
    string retry = s != null && s.Kind == StopKind.CrashLoop ? "重新启动" : "重试";
    if (s != null && s.GitDownload) { b.Texts = new string[] { retry, "下载 Git", "退出" }; b.KeepOpen = 1; }
    else if (s != null && s.ViewLog) { b.Texts = new string[] { retry, "查看日志", "退出" }; b.KeepOpen = 1; }
    else b.Texts = new string[] { retry, "退出" };
    b.Restart = 0;
    b.Quit = b.Texts.Length - 1;
    b.Default = b.Restart;
    return b;
  }

  /// <summary>有 Agent 在跑时退出前的确认（第 5.7 节）：[退出, 不退出]，默认"不退出"。</summary>
  public static DialogButtons QuitConfirm() {
    DialogButtons b = new DialogButtons();
    b.Texts = new string[] { "退出", "不退出" };
    b.Quit = 0;
    b.Default = 1;
    return b;
  }

  /// <summary>只有一个按钮的提示（"知道了""确定"）。</summary>
  public static DialogButtons Single(string text) {
    DialogButtons b = new DialogButtons();
    b.Texts = new string[] { text };
    b.Default = 0;
    return b;
  }
}
