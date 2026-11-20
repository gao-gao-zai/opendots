// SPDX-License-Identifier: GPL-3.0-or-later
// 图标、提示文字、菜单状态（m6-spec 5.5 的两张表），由 TrayCore 的状态推出来。纯函数，能在 mono 上测。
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

    switch (core.Phase) {
      case SupervisorPhase.Stopped: {
        v.Base = IconBase.Error;
        v.Badge = IconBadge.Cross;
        StoppedInfo st = core.Stopped;
        v.Tooltip = st != null && st.Kind == StopKind.CrashLoop ? "OpenDots：已停止" : "OpenDots：启动失败";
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
