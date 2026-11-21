// SPDX-License-Identifier: GPL-3.0-or-later
// 托盘程序的界面部分（m6-spec 5.2～5.8、6.3）：通知区域的图标、右键菜单、几个小窗口，把 TrayCore 的"效果"落到 Windows 上。
// 判断都在 TrayCore 里；这里只做 WinForms 和进程的事。
// 线程：界面线程跑 WinForms 的消息循环；ServiceHost 的读写线程、单实例的等待线程只经 BeginInvoke 投消息过来（不用 Invoke）。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Windows.Forms;
using Microsoft.Win32;

/// <summary>Control.BeginInvoke 投给界面线程，不等它做完。</summary>
sealed class ControlPoster : IPoster {
  readonly Control control;
  public ControlPoster(Control c) { control = c; }
  public void Post(Action action) {
    try { control.BeginInvoke(action); }
    catch (InvalidOperationException) { }   // 句柄已经没了（托盘在退出）
  }
}

/// <summary>按状态画好的图标，缓存起来（每种只画一次）。</summary>
static class TrayIcons {
  static readonly Dictionary<string, Icon> cache = new Dictionary<string, Icon>();
  static Icon app;

  public static Icon Get(IconBase kind, IconBadge badge, bool dark) {
    string key = kind + "/" + badge + "/" + dark;
    Icon icon;
    if (cache.TryGetValue(key, out icon)) return icon;
    byte[] ico = IconArt.Ico(IconArt.TraySizes, kind, badge, dark);
    using (MemoryStream ms = new MemoryStream(ico)) icon = new Icon(ms, SystemInformation.SmallIconSize);
    cache[key] = icon;
    return icon;
  }

  /// <summary>窗口左上角用的图标。</summary>
  public static Icon AppIcon() {
    if (app == null) {
      byte[] ico = IconArt.Ico(IconArt.TraySizes, IconBase.Normal, IconBadge.None, false);
      using (MemoryStream ms = new MemoryStream(ico)) app = new Icon(ms, SystemInformation.SmallIconSize);
    }
    return app;
  }

  /// <summary>任务栏是不是深色（Personalize\SystemUsesLightTheme 为 0；没有这个值的老 Win10 默认是深色）。只读，不写注册表。</summary>
  public static bool DarkTaskbar() {
    try {
      using (RegistryKey k = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize")) {
        if (k == null) return true;
        object v = k.GetValue("SystemUsesLightTheme");
        if (v is int) return (int)v == 0;
        return true;
      }
    } catch (Exception) {
      return true;
    }
  }
}

/// <summary>
/// 收 WM_QUERYENDSESSION、WM_ENDSESSION 的隐藏顶层窗口（消息专用窗口收不到这两个广播）。
/// 注销、关机时托盘尽力发 shutdown {reason: "session_end"}，最多等 4 秒就放手（第 5.2 节）。
/// </summary>
sealed class SessionWindow : NativeWindow {
  const int WM_QUERYENDSESSION = 0x0011, WM_ENDSESSION = 0x0016;
  readonly Action onQuery;
  readonly Action onEnd;

  public SessionWindow(Action onQuery, Action onEnd) {
    this.onQuery = onQuery;
    this.onEnd = onEnd;
    CreateParams cp = new CreateParams();
    cp.Caption = "OpenDots session";
    CreateHandle(cp);   // 不可见的顶层窗口
  }

  protected override void WndProc(ref Message m) {
    if (m.Msg == WM_QUERYENDSESSION) {
      try { onQuery(); } catch (Exception) { }
      m.Result = new IntPtr(1);   // 不拦着注销
      return;
    }
    if (m.Msg == WM_ENDSESSION && m.WParam != IntPtr.Zero) {
      try { onEnd(); } catch (Exception) { }
      m.Result = IntPtr.Zero;
      return;
    }
    base.WndProc(ref m);
  }
}

sealed class TrayApp : ApplicationContext {
  readonly TrayLog log;
  readonly InstallLayout layout;
  readonly TrayCore core;
  readonly Stopwatch clock = Stopwatch.StartNew();
  readonly Control ui;
  readonly ControlPoster poster;
  readonly NotifyIcon icon;
  readonly ContextMenuStrip menu;
  readonly ToolStripMenuItem miOpen, miPair, miPause, miAutostart, miLogs, miRestart, miAbout, miQuit;
  readonly Timer timer = new Timer();
  readonly SessionWindow session;
  readonly IEnvironmentRegistry envRegistry = new WindowsEnvironmentRegistry();
  readonly Dictionary<string, PairConfirmForm> pairForms = new Dictionary<string, PairConfirmForm>(StringComparer.Ordinal);
  readonly List<PromptForm> notices = new List<PromptForm>();
  PromptForm stoppedForm;
  StoppedInfo stoppedShown;
  PromptForm quitForm;
  PromptForm aboutForm;
  ServiceHost host;
  bool darkTaskbar;
  bool exiting;
  public int ExitCode;
  /// <summary>气泡显示多久（毫秒）。Vista 以后系统不认这个值，按"辅助功能"里的通知时长来；留着给老系统。</summary>
  const int BalloonTimeoutMs = 10000;

  public TrayApp(TrayArgs args, SingleInstance single, TrayLog log, string exePath) {
    this.log = log;
    layout = InstallLayout.FromExe(exePath);
    TrayInfo info = args.ToTrayInfo(BuildInfo.Version, Path.GetFullPath(exePath));
    log.Write("托盘启动：版本 " + BuildInfo.Version + "（" + BuildInfo.Commit + "），launchedBy " + info.LaunchedBy
      + (args.AfterCancel ? "（--after-cancel：安装取消了，重新拉起）" : "")
      + (args.Ignored.Count > 0 ? "，忽略了不认识的参数 " + string.Join(" ", args.Ignored.ToArray()) : ""));
    // 安装程序的"登录时启动"勾选框（第 6.4、7.3 节）：不是 --autostart 启动时读 {app}\first-run.json、读完就删，
    // 值在 hello 的 firstRun 里交给服务（服务选动作，归 E 块）。托盘自己不照它写注册表
    info.FirstRunAutostart = FirstRun.Take(layout.InstallDir, args.Autostart, RealFileOps.Instance, log.Write);
    // 写注册表只碰两个写死的值（AutostartRegistry.cs），只在服务发 autostart.apply 时写。
    // targetExists 只查本地盘：网络盘、UNC 不查，当作在（Autostart.TargetExists）
    Autostart autostart = new Autostart(new WindowsAutostartRegistry(), info.ExePath, File.Exists, Environment.ExpandEnvironmentVariables, IsNetworkDrive);
    core = new TrayCore(info, autostart);

    // BeginInvoke 要一个有句柄的控件，在界面线程上建
    ui = new Control();
    ui.CreateControl();
    IntPtr unusedHandle = ui.Handle;
    poster = new ControlPoster(ui);

    menu = new ContextMenuStrip();
    miOpen = Item("打开 OpenDots", delegate { Apply(core.RequestOpen(Now(), null)); });
    miOpen.Font = new Font(miOpen.Font, FontStyle.Bold);
    miPair = Item("配对新的浏览器", delegate {
      bool copy = (Control.ModifierKeys & Keys.Shift) == Keys.Shift;   // 按住 Shift：复制配对页的地址（不带码）
      Apply(core.RequestPairing(Now(), copy));
    });
    miPause = Item("暂停所有工作", delegate { Apply(core.RequestPauseToggle(Now())); });
    // 登录时启动（第 5.5、6.3 节）：勾照服务最近一条 autostart.status，点了发 autostart.set，不自己改勾、不自己写注册表
    miAutostart = Item("登录时启动", delegate { Apply(core.RequestAutostartToggle(Now())); });
    miLogs = Item("打开日志文件夹", delegate { OpenLogFolder(); });
    miRestart = Item("重新启动 OpenDots", delegate { Apply(core.ManualRestart(Now())); });
    miAbout = Item("关于 OpenDots", delegate { ShowAbout(); });
    miQuit = Item("退出 OpenDots", delegate { Apply(core.RequestQuit(Now(), "user", false)); });
    menu.Items.AddRange(new ToolStripItem[] {
      miOpen, miPair, miPause, miAutostart, new ToolStripSeparator(), miLogs, miRestart, miAbout, new ToolStripSeparator(), miQuit,
    });
    menu.Opening += delegate { UpdateView(); };

    darkTaskbar = TrayIcons.DarkTaskbar();
    icon = new NotifyIcon();
    icon.ContextMenuStrip = menu;
    icon.MouseClick += delegate(object s, MouseEventArgs e) {
      // 左键单击、双击都是"打开"：双击的第二下 NotifyIcon 不再发 MouseClick，所以只开一次
      if (e.Button == MouseButtons.Left) Apply(core.RequestOpen(Now(), null));
    };
    // 点气泡：照"打开 OpenDots"，带上那条 notify 的 id（第 5.8 节）。气泡超时关掉（BalloonTipClosed）不管
    icon.BalloonTipClicked += delegate { Apply(core.BalloonClicked(Now())); };
    UpdateView();
    icon.Visible = true;
    SystemEvents.UserPreferenceChanged += OnUserPreferenceChanged;

    session = new SessionWindow(OnQueryEndSession, OnEndSession);

    timer.Interval = 200;
    timer.Tick += delegate { Apply(core.Tick(Now())); };
    timer.Start();

    single.Listen(poster,
      delegate { Apply(core.RequestOpen(Now(), null)); },
      delegate { log.Write("收到 --quit"); Apply(core.RequestQuit(Now(), "upgrade", true)); });

    // 本地气泡（图标已经显示了才弹得出来）：--after-upgrade 弹"已升级到 <版本>"；第一次启动弹"在 ^ 里"（第 5.5、7.1 节）。
    // 升级时也记下标记：升级前用过的人知道图标在哪。--after-cancel（安装取消了，把旧版重新拉起来）什么都不弹，也不记标记：
    // 没弹过"在 ^ 里"，下次正常启动照样弹
    bool firstLaunch = !args.AfterCancel && FirstLaunchHint.Take(log.Directory, BuildInfo.Version, RealFileOps.Instance, log.Write);
    Apply(core.ShowLocalBalloon(Now(), Balloons.Startup(args.AfterUpgrade, args.AfterCancel, firstLaunch, BuildInfo.Version)));
    CleanOldNode();
    Apply(core.Start(Now()));
  }

  static ToolStripMenuItem Item(string text, EventHandler onClick) {
    ToolStripMenuItem mi = new ToolStripMenuItem(text);
    mi.Click += onClick;
    return mi;
  }

  long Now() { return clock.ElapsedMilliseconds; }

  /// <summary>
  /// targetExists 用：这个盘符是不是网络盘（GetDriveType 是 DRIVE_REMOTE）。是的话不去 File.Exists（网络盘断开时会卡住界面线程）。
  /// 出错时抛出去，Autostart.TargetExists 接住、当作"在"。
  /// </summary>
  static bool IsNetworkDrive(char letter) {
    return new DriveInfo(letter.ToString()).DriveType == DriveType.Network;
  }

  // 第 7.2 节第 4 步：升级时正在跑的 node.exe 被改名成 node.exe.old-<时间> 让路，这里清掉；删不掉（MCP 桥还开着）就下次再试
  void CleanOldNode() {
    InstallLayout.CleanResult r = layout.CleanOldNode();
    if (r.Deleted > 0 || r.Skipped.Count > 0)
      log.Write("清理 node\\*.old-*：删了 " + r.Deleted + " 个" + (r.Skipped.Count > 0 ? "，删不掉 " + string.Join("、", r.Skipped.ToArray()) + "（下次启动再试）" : ""));
  }

  // ---------- 效果 ----------

  void Apply(List<Effect> fx) {
    foreach (Effect e in fx) {
      if (exiting && e.Kind != EffectKind.Log) continue;
      try { ApplyOne(e); }
      catch (Exception ex) { log.Write("处理 " + e.Kind + " 出错：" + ex.GetType().Name + "：" + ex.Message); }
    }
  }

  void ApplyOne(Effect e) {
    switch (e.Kind) {
      case EffectKind.Log: log.Write(e.Text); break;
      case EffectKind.ViewChanged: UpdateView(); break;
      case EffectKind.StartChild: StartChild(e.Number); break;
      case EffectKind.Send: if (host != null && host.Generation == core.Generation) host.Send(e.Text); break;
      case EffectKind.CloseStdin: if (host != null) host.CloseStdin(); break;
      case EffectKind.KillChild: if (host != null) host.Kill(); break;
      case EffectKind.ExitTray: Exit(e.Number); break;
      case EffectKind.ShowStopped: ShowStopped(e.Stop); break;
      case EffectKind.HideStopped: if (stoppedForm != null) { stoppedForm.CloseSilently(); stoppedForm = null; } break;
      case EffectKind.OpenUrl: ShellOpen(e.Text); break;
      case EffectKind.CopyUrl: Clipboard.SetText(e.Text); break;
      case EffectKind.ShowPairConfirm: ShowPairConfirm(e.Id, e.Text); break;
      case EffectKind.ClosePairConfirm: ClosePair(e.Id); break;
      case EffectKind.CloseAllPairConfirms: foreach (string id in new List<string>(pairForms.Keys)) ClosePair(id); break;
      case EffectKind.ShowNotice: ShowNotice(e.Title, e.Text); break;
      case EffectKind.ConfirmQuit: ConfirmQuit(e.Text); break;
      case EffectKind.ShowBalloon: icon.ShowBalloonTip(BalloonTimeoutMs, e.Title, e.Text, ToolTipIcon.None); break;
    }
  }

  void StartChild(int gen) {
    host = null;
    try {
      if (!File.Exists(layout.NodeExe)) throw new FileNotFoundException("找不到 " + layout.NodeExe);
      if (!File.Exists(layout.ServerMjs)) throw new FileNotFoundException("找不到 " + layout.ServerMjs);
      ServiceHost h = new ServiceHost(gen, layout.NodeExe, layout.ServerArguments, layout.InstallDir, poster,
        delegate(int g, string line, bool tooLong) { Apply(core.OnLine(Now(), g, line, tooLong)); },
        delegate(int g, int code, string[] tail) {
          if (host != null && host.Generation == g) host = null;
          Apply(core.OnChildExit(Now(), g, code, tail));
        },
        BackgroundLog);
      // 服务继承托盘启动时的环境：你在托盘跑着时装了 Git 再点"重试"，要把注册表里新加的 PATH 补上（第 5.7 节、7.3 第 4 步）。
      // 只读注册表；读不了、超长都照原样起（PathRefresh 记日志）
      h.SetEnvironment("PATH", PathRefresh.Compute(Environment.GetEnvironmentVariable("PATH"), envRegistry, Environment.ExpandEnvironmentVariables, log.Write));
      h.Start();
      host = h;
      log.Write("服务进程已起：pid " + h.Pid);
    } catch (Exception ex) {
      Apply(core.OnLaunchFailed(Now(), gen, ex.Message));
    }
  }

  // 后台线程上的日志（TrayLog 自己是线程安全的）
  void BackgroundLog(string s) { log.Write(s); }

  void Exit(int code) {
    if (exiting) return;
    exiting = true;
    ExitCode = code;
    log.Write("托盘退出：退出码 " + code);
    timer.Stop();
    SystemEvents.UserPreferenceChanged -= OnUserPreferenceChanged;
    foreach (PairConfirmForm f in new List<PairConfirmForm>(pairForms.Values)) f.CloseSilently();
    pairForms.Clear();
    foreach (PromptForm f in new List<PromptForm>(notices)) f.CloseSilently();
    if (stoppedForm != null) stoppedForm.CloseSilently();
    if (quitForm != null) quitForm.CloseSilently();
    if (aboutForm != null) aboutForm.CloseSilently();
    icon.Visible = false;
    icon.Dispose();
    try { session.DestroyHandle(); } catch (Exception) { }
    ExitThread();
  }

  // ---------- 图标和菜单 ----------

  void UpdateView() {
    if (exiting) return;
    TrayViewModel v = TrayView.Compute(core);
    icon.Icon = TrayIcons.Get(v.Base, v.Badge, darkTaskbar);
    icon.Text = v.Tooltip;
    miOpen.Text = v.OpenText;
    miOpen.Enabled = v.OpenEnabled;
    miPair.Enabled = v.PairEnabled;
    miPause.Text = v.PauseText;
    miPause.Enabled = v.PauseEnabled;
    miRestart.Enabled = v.RestartEnabled;
    miAutostart.Text = v.AutostartText;
    miAutostart.Checked = v.AutostartChecked;
    miAutostart.Enabled = v.AutostartEnabled;
  }

  void OnUserPreferenceChanged(object sender, UserPreferenceChangedEventArgs e) {
    // 这个事件可能在别的线程上来，投回界面线程
    poster.Post(delegate {
      bool d = TrayIcons.DarkTaskbar();
      if (d != darkTaskbar) { darkTaskbar = d; UpdateView(); }
    });
  }

  // ---------- 打开 ----------

  void ShellOpen(string target) {
    ProcessStartInfo psi = new ProcessStartInfo(target);
    psi.UseShellExecute = true;    // ShellExecute：系统默认浏览器、资源管理器
    psi.ErrorDialog = false;
    using (Process.Start(psi)) { }
  }

  void OpenLogFolder() {
    // 服务的日志在 <数据目录>\logs（第 4.6 节）；服务没起来过、还不知道数据目录时打开托盘自己的日志目录
    string dir = null;
    string dataDir = core.LastDataDir;
    if (dataDir != null) {
      string logs = Path.Combine(dataDir, "logs");
      if (Directory.Exists(logs)) dir = logs;
    }
    if (dir == null) {
      dir = log.Directory;
      try { Directory.CreateDirectory(dir); } catch (Exception) { }
    }
    try { ShellOpen(dir); } catch (Exception ex) { log.Write("打开日志文件夹失败：" + ex.Message); }
  }

  // ---------- 窗口 ----------

  void ShowStopped(StoppedInfo s) {
    if (s == null) return;
    if (stoppedForm != null && !stoppedForm.IsDisposed) {
      if (stoppedShown == s) { stoppedForm.ShowAndActivate(); return; }
      stoppedForm.CloseSilently();
      stoppedForm = null;
    }
    stoppedShown = s;
    DialogButtons buttons = DialogButtons.Stopped(s);   // 默认按钮是"重试/重新启动"
    PromptForm f = null;
    f = new PromptForm("OpenDots", s.Title, s.Text, buttons, delegate(int i) {
      if (stoppedForm == f) stoppedForm = null;
      if (i == buttons.Restart) Apply(core.ManualRestart(Now()));
      else if (i == buttons.Quit) Apply(core.RequestQuit(Now(), "user", true));
      // 点右上角关掉（-1）：图标照旧是红的，菜单里可以"重新启动"
    }, false);
    f.OnButtonWithoutClosing = delegate {
      if (s.GitDownload) { try { ShellOpen(TrayCore.GitDownloadUrl); } catch (Exception ex) { log.Write("打开下载页失败：" + ex.Message); } }
      else OpenLogFolder();
    };
    stoppedForm = f;
    f.Show();
    f.Activate();
  }

  void ShowPairConfirm(string requestId, string code) {
    PairConfirmForm old;
    if (pairForms.TryGetValue(requestId, out old)) old.CloseSilently();
    PairConfirmForm f = new PairConfirmForm(code, delegate(bool ok) {
      pairForms.Remove(requestId);
      Apply(core.AnswerPair(Now(), requestId, ok));
    });
    pairForms[requestId] = f;
    f.Show();
    f.Activate();
  }

  void ClosePair(string requestId) {
    PairConfirmForm f;
    if (!pairForms.TryGetValue(requestId, out f)) return;
    pairForms.Remove(requestId);
    f.CloseSilently();
  }

  void ShowNotice(string title, string text) {
    PromptForm f = null;
    f = new PromptForm("OpenDots", title, text, DialogButtons.Single("知道了"), delegate(int i) { notices.Remove(f); }, true);
    notices.Add(f);
    f.Show();
    f.Activate();
  }

  void ConfirmQuit(string question) {
    if (quitForm != null && !quitForm.IsDisposed) { quitForm.ShowAndActivate(); return; }
    PromptForm f = null;
    DialogButtons buttons = DialogButtons.QuitConfirm();   // 默认按钮是"不退出"
    f = new PromptForm("OpenDots", "退出 OpenDots", question, buttons, delegate(int i) {
      if (quitForm == f) quitForm = null;
      if (i == buttons.Quit) Apply(core.RequestQuit(Now(), "user", true));
    }, false);
    quitForm = f;
    f.Show();
    f.Activate();
  }

  void ShowAbout() {
    if (aboutForm != null && !aboutForm.IsDisposed) { aboutForm.ShowAndActivate(); return; }
    ControlState st = core.State;
    string text =
      "托盘：" + BuildInfo.Version + "（commit " + BuildInfo.Commit + "）\n" +
      "服务：" + (core.ServiceVersion ?? "没在跑") + (core.ServiceNode != null ? "，Node " + core.ServiceNode : "") + "\n" +
      "安装位置：" + layout.InstallDir + "\n" +
      "数据目录：" + (core.LastDataDir ?? "（服务还没报告）") + "\n" +
      "托盘日志：" + log.Path + "\n\n" +
      "OpenDots 是自由软件，按 GNU GPL 3.0 或更新版本发布。许可证和对应源码在安装目录的 licenses、source 里。";
    PromptForm f = null;
    f = new PromptForm("关于 OpenDots", "OpenDots " + BuildInfo.Version, text, DialogButtons.Single("确定"), delegate(int i) {
      if (aboutForm == f) aboutForm = null;
    }, false);
    aboutForm = f;
    f.Show();
    f.Activate();
  }

  // ---------- 注销、关机 ----------

  void OnQueryEndSession() {
    log.Write("注销、关机（WM_QUERYENDSESSION）");
    Apply(core.SessionEnding(Now()));
  }

  void OnEndSession() {
    // 会话真的要结束了。前面没有 WM_QUERYENDSESSION 时，TrayCore.SessionEnded 先照它处理（发 shutdown session_end）；
    // 然后在这里最多等到第一次收到注销之后的 4 秒，就放手（之后系统随时会结束托盘）
    List<Effect> fx = core.SessionEnded(Now());
    if (fx.Count > 0) {
      log.Write("注销、关机：没收到 WM_QUERYENDSESSION 就来了 WM_ENDSESSION");
      Apply(fx);
    }
    ServiceHost h = host;
    bool exited = h == null || h.WaitForExit(core.SessionEndRemainingMs(Now()));
    log.Write("注销、关机（WM_ENDSESSION）：服务" + (exited ? "已退出" : "在 4 秒内没退出，不等了"));
  }
}
