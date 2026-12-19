// SPDX-License-Identifier: GPL-3.0-or-later
// 托盘的判断逻辑（m6-spec 5.2 的表、5.3、5.5～5.8、6.2、6.4）：看住服务进程、处理协议消息、决定弹什么。
// 不引用 WinForms、不读时钟、不起线程：时间（毫秒，单调递增）由调用方传进来，输出是一串"效果"由界面去做。
// 这样能在 Linux 的 mono 上跑表驱动的单测（第 11.3 节）。只用 C# 5 语法，只引用 mscorlib。
//
// 这一代（generation）：每起一次 node 加一。读线程投来的行、退出都带着代号，不是当前这一代的一律忽略，
// 免得上一代迟到的消息（比如 bye、pair.confirm）落到新的一代头上。
using System;
using System.Collections.Generic;
using System.Text;

public enum EffectKind {
  StartChild,           // 起服务（新的一代，代号在 Number）
  Send,                 // 往 stdin 写一行（Text），由写线程发
  CloseStdin,           // 关掉 stdin（服务读到 EOF 就正常关闭）：版本不一致时用
  KillChild,            // 关闭请求超时：TerminateProcess
  ExitTray,             // 托盘退出，退出码在 Number
  ShowStopped,          // 服务停了、不再自动重启：图标变红，弹窗（Stop）
  HideStopped,          // 重新起了：关掉停下的弹窗
  OpenUrl,              // 用系统默认浏览器打开 Text
  CopyUrl,              // 把 Text 放进剪贴板（按住 Shift 点"配对新的浏览器"，地址里不带码）
  ShowPairConfirm,      // 弹置顶的核对窗口：Id 是 requestId，Text 是 6 位数字
  ClosePairConfirm,     // 关掉 Id 的核对窗口
  CloseAllPairConfirms, // 服务退出了，核对窗口都关掉
  ShowNotice,           // 提示（Title、Text）：暂停没成、两个配对申请都作废了
  ConfirmQuit,          // 有 Agent 在跑，问你退不退（Number 是个数，Text 是问句）
  Log,                  // 记进托盘日志（Text）
  ViewChanged,          // 图标、提示文字、菜单要刷新
  ShowBalloon,          // 托盘气泡（Title、Text 已经截好）；Id 是 notify 的 id，本地的气泡（第一次启动、升级后）为 null
}

public enum StopKind { None, Fatal, CrashLoop, VersionMismatch, LaunchError }

/// <summary>停下的弹窗写什么（第 5.2 节第二、三行，第 5.7 节）。</summary>
public sealed class StoppedInfo {
  public StopKind Kind;
  public string Code;           // fatal 的 code；退出码 1、2 没有 fatal 时为 null
  public string Title;
  public string Text;
  public bool GitDownload;      // 自检没过、和 git 有关：给"下载 Git for Windows"的按钮（第 5.7 节）
  public bool ViewLog;          // "查看日志"按钮
  public bool ShutdownError;    // 这一代说过 bye 才以 1、2 退出（关闭时出错，不是启动失败）：标题、提示文字不同，别的照旧
  /// <summary>
  /// 这一代起来过（收到过 phase 不是 starting 的 state：HTTP 起来了）才以 1、2 退出，没有 fatal、没说 bye：多半是你在任务管理器里
  /// 结束了 node（TerminateProcess 的退出码是 1）。标题、提示文字换成"后台服务意外退出"，按钮、不重启都照旧（审查 proc-windows-3）。
  /// </summary>
  public bool UnexpectedExit;
}

public sealed class Effect {
  public EffectKind Kind;
  public string Text;
  public string Title;
  public string Id;
  public int Number;
  public StoppedInfo Stop;
  public override string ToString() {
    StringBuilder sb = new StringBuilder(Kind.ToString());
    if (Kind == EffectKind.ShowStopped && Stop != null) sb.Append("(").Append(Stop.Kind).Append(Stop.Code == null ? "" : ":" + Stop.Code).Append(")");
    else if (Kind == EffectKind.ExitTray || Kind == EffectKind.ConfirmQuit) sb.Append("(").Append(Number).Append(")");
    else if (Kind == EffectKind.Send || Kind == EffectKind.OpenUrl || Kind == EffectKind.CopyUrl) sb.Append("(").Append(Text).Append(")");
    else if (Kind == EffectKind.ShowPairConfirm) sb.Append("(").Append(Id).Append(",").Append(Text).Append(")");
    else if (Kind == EffectKind.ClosePairConfirm) sb.Append("(").Append(Id).Append(")");
    else if (Kind == EffectKind.ShowBalloon) sb.Append("(").Append(Id ?? "local").Append(")");
    return sb.ToString();
  }
}

/// <summary>托盘自己的信息：hello 里报给服务。</summary>
public sealed class TrayInfo {
  public string TrayVersion;
  public string ExePath;
  public string LaunchedBy;     // autostart、user、install
  public bool AutoOpen;         // 服务起来后自动"打开"一次（TrayArgs.AutoOpen）
  /// <summary>读到的 first-run.json 的 autostart（FirstRun.Take）；没读到为 null。hello 的 firstRun 照它带。</summary>
  public bool? FirstRunAutostart;
}

public enum SupervisorPhase {
  Idle,         // 还没起
  Running,      // 子进程在跑
  RestartWait,  // 崩了，等 2 秒重启
  Stopped,      // 停了，不再自动重启（启动失败、反复崩溃、版本不一致、起不来）
  Quitting,     // 托盘要退出，等服务退出
  Exited,       // 托盘该退了
}

public sealed class TrayCore {
  // 第 5.2 节的表
  public const long RestartDelayMs = 2000;
  public const long CrashWindowMs = 10L * 60 * 1000;
  public const int CrashLimit = 4;
  public const long ShutdownTimeoutMs = 30000;
  public const long SessionEndTimeoutMs = 4000;
  /// <summary>强制结束以后再等多久就不等了（进程句柄一直不变成已退出的极端情况）。</summary>
  public const long KillGiveUpMs = 5000;
  /// <summary>同时有两个配对申请的提示，这段时间里只弹一次（两个申请各会来一条 pair.cancel）。</summary>
  public const long DuplicateNoticeQuietMs = 10000;
  /// <summary>弹窗里最多放 stderr 的最后几行。</summary>
  public const int StderrLinesInDialog = 15;
  /// <summary>一代里坏行最多记几条日志。</summary>
  const int MaxBadLineLogs = 5;
  /// <summary>Shift 复制配对页的地址失败（剪贴板被别的程序占着）以后再试几次、隔多久（毫秒）。都不成就弹窗告诉你。</summary>
  public const int CopyRetries = 2;
  public const long CopyRetryDelayMs = 400;
  public const string CopyFailedTitle = "没能复制配对页的地址";

  public const string GitDownloadUrl = "https://git-scm.com/download/win";

  readonly TrayInfo info;
  readonly Autostart autostart;   // 注册表的两个值（第 6.1、6.2 节）；null 时 autostart.query 不回、autostart.apply 回失败
  readonly List<long> crashes = new List<long>();
  readonly HashSet<string> pairDialogs = new HashSet<string>(StringComparer.Ordinal);

  SupervisorPhase phase = SupervisorPhase.Idle;
  int generation;
  bool childAlive;
  long restartAt = -1;
  long killAt = -1;
  long giveUpAt = -1;
  int restartCount;

  // 这一代的
  bool helloOk;
  bool mismatch;
  int mismatchV;
  string serviceVersion;
  string serviceNode;
  int servicePid;
  string fatalCode;
  string fatalMessage;
  string byeReason;
  ControlState state;
  int badLines;
  string autostartStatus;   // 这一代最近一条 autostart.status（菜单"登录时启动"照它显示）

  string quitReason;
  bool sessionEnd;
  long sessionEndAt = -1;   // 收到 WM_ENDSESSION（wParam 为 TRUE，会话真的要结束）的时间；WM_QUERYENDSESSION 不算
  // Shift 复制配对页的地址失败了（剪贴板被别的程序占着）：隔一会儿再试（审查 tray-clipboard-contended）
  string copyRetryUrl;
  long copyRetryAt = -1;
  int copyFailures;
  StoppedInfo stopped;

  bool autoOpenPending;
  bool openPending;
  string openNotifyId;
  bool pairingPending;
  bool pairingCopy;       // 下一条 pairing 回复放进剪贴板，不打开
  bool duplicateNoticed;  // 提示过"两个申请都作废"（不用 long.MinValue 当"从没提示过"：now 减它会溢出成负数）
  long lastDuplicateNotice;
  string lastDataDir;
  bool? firstRunPending;    // first-run.json 的值：每一代的 hello 都带上，直到收到第一条 autostart.status
  string balloonNotifyId;   // 最近弹的那条气泡的 notify id（本地的为 null），点气泡时带上
  bool serviceUp;           // 这一代收到过 phase 不是 starting 的 state（HTTP 起来过）：以 1、2 退出时不叫"启动失败"

  public TrayCore(TrayInfo info) : this(info, null) { }

  public TrayCore(TrayInfo info, Autostart autostart) {
    if (info == null) throw new ArgumentNullException("info");
    this.info = info;
    this.autostart = autostart;
    firstRunPending = info.FirstRunAutostart;
    // 手动启动（不是 --autostart）时，服务进入 open、locked 或 confirm_move 后自动"打开"一次（第 5.6 节）。--after-install 照手动启动，
    // --after-upgrade、--after-cancel 不开浏览器（第 7.1 节、5.4）。
    autoOpenPending = info.AutoOpen;
  }

  // ---------- 给界面读的 ----------

  public SupervisorPhase Phase { get { return phase; } }
  public int Generation { get { return generation; } }
  public bool ChildAlive { get { return childAlive; } }
  public bool HandshakeOk { get { return childAlive && helloOk && !mismatch; } }
  /// <summary>这一代的 hello 版本不一致，正在等它退出。</summary>
  public bool VersionMismatch { get { return childAlive && mismatch; } }
  public ControlState State { get { return state; } }
  public StoppedInfo Stopped { get { return stopped; } }
  public int CrashCount { get { return crashes.Count; } }
  public int RestartCount { get { return restartCount; } }
  public string ServiceVersion { get { return serviceVersion; } }
  public string ServiceNode { get { return serviceNode; } }
  public int ServicePid { get { return servicePid; } }
  public string QuitReason { get { return quitReason; } }
  public bool AutoOpenPending { get { return autoOpenPending; } }
  /// <summary>最近一次 state 里的数据目录（服务停了以后也留着，"打开日志文件夹"用）。</summary>
  public string LastDataDir { get { return lastDataDir; } }
  public TrayInfo Info { get { return info; } }
  /// <summary>这一代最近一条 autostart.status 的 status；还没收到、服务没在跑时为 null。</summary>
  public string AutostartStatus { get { return autostartStatus; } }
  /// <summary>下一个 hello 还带不带 firstRun（null 是不带）。</summary>
  public bool? FirstRunPending { get { return firstRunPending; } }

  /// <summary>
  /// 菜单"登录时启动"能不能点（第 5.5、6.3 节）：服务在跑、hello 对上了、这一代报过状态、状态不是 unsupported。
  /// 还没报状态、unsupported、服务没在跑时变灰。
  /// </summary>
  public bool AutostartMenuEnabled {
    get { return HandshakeOk && phase == SupervisorPhase.Running && autostartStatus != null && autostartStatus != "unsupported"; }
  }

  /// <summary>能马上给服务发请求：子进程在跑、hello 对上了、HTTP 起来了（state.url 有值）。</summary>
  bool CanRequestNow { get { return HandshakeOk && phase == SupervisorPhase.Running && state != null && state.Url != null; } }

  // ---------- 输入 ----------

  /// <summary>托盘启动时起第一代。</summary>
  public List<Effect> Start(long now) {
    List<Effect> fx = new List<Effect>();
    if (phase != SupervisorPhase.Idle) return fx;
    StartGeneration(fx, "起服务");
    return fx;
  }

  /// <summary>你点了"重试""重新启动 OpenDots"（停下以后）。崩溃记录清零。</summary>
  public List<Effect> ManualRestart(long now) {
    List<Effect> fx = new List<Effect>();
    if (phase != SupervisorPhase.Stopped && phase != SupervisorPhase.Idle) return fx;
    crashes.Clear();
    if (stopped != null) Add(fx, EffectKind.HideStopped);
    stopped = null;
    StartGeneration(fx, "手动重新启动");
    return fx;
  }

  void StartGeneration(List<Effect> fx, string why) {
    generation++;
    phase = SupervisorPhase.Running;
    childAlive = true;
    restartAt = -1;
    killAt = -1;
    giveUpAt = -1;
    helloOk = false;
    mismatch = false;
    serviceVersion = null;
    serviceNode = null;
    servicePid = 0;
    fatalCode = null;
    fatalMessage = null;
    byeReason = null;
    serviceUp = false;        // 不跨代：重启后的这一代还没起来时以 1 退出，照旧是"启动失败"
    state = null;
    badLines = 0;
    autostartStatus = null;   // 每一代重新等服务报
    Log(fx, why + "：第 " + generation + " 代（累计重启 " + restartCount + " 次）"
      + (firstRunPending.HasValue ? "，hello 带 firstRun（autostart " + (firstRunPending.Value ? "true" : "false") + "）" : ""));
    Effect start = Add(fx, EffectKind.StartChild);
    start.Number = generation;
    Send(fx, Protocol.Hello(info.TrayVersion, info.ExePath, info.LaunchedBy, firstRunPending));
    Add(fx, EffectKind.ViewChanged);
  }

  /// <summary>起 node 失败了（node.exe 不在、没有权限……）：照启动失败处理，不重启。</summary>
  public List<Effect> OnLaunchFailed(long now, int gen, string error) {
    List<Effect> fx = new List<Effect>();
    if (gen != generation || !childAlive) return fx;
    childAlive = false;
    Log(fx, "起不来服务：" + error);
    if (phase == SupervisorPhase.Quitting) { Exit(fx, 0); return fx; }
    StoppedInfo s = new StoppedInfo();
    s.Kind = StopKind.LaunchError;
    s.Title = "OpenDots 启动失败";
    s.Text = "起不来后台服务：" + error + "\n\n安装可能不完整，请重新安装 OpenDots。";
    s.ViewLog = true;
    Stop(fx, s);
    return fx;
  }

  /// <summary>读线程投来的 stdout 的一行（已经按行切好；tooLong 表示这一行超了上限、内容已丢掉）。</summary>
  public List<Effect> OnLine(long now, int gen, string line, bool tooLong) {
    List<Effect> fx = new List<Effect>();
    if (gen != generation || !childAlive) return fx;
    Decoded d = tooLong ? TooLong() : Protocol.DecodeServiceLine(line);
    if (d.Kind == DecodeKind.Unknown) return fx;                 // 不认识的类型照规矩忽略
    if (d.Kind == DecodeKind.Invalid) {
      badLines++;
      if (badLines <= MaxBadLineLogs) Log(fx, "服务发来坏行（" + d.Reason + "），忽略");   // 不记内容
      return fx;
    }
    ServiceMsg m = d.Message;
    if (mismatch) return fx;                                     // 版本不一致：后面的一律不处理
    if (m.T == "hello") { OnHello(fx, now, m); return fx; }
    if (m.T == "fatal") {
      fatalCode = m.Code;
      fatalMessage = m.Message;
      // fatal 的 message 是给你看的原因，契约保证不带配对码、密钥；记下来，弹窗关了以后还查得到
      Log(fx, "服务报告启动失败：" + m.Code + "：" + m.Message);
      return fx;
    }
    if (m.T == "bye") { byeReason = m.Reason; Log(fx, "服务说再见：" + m.Reason); return fx; }
    if (!helloOk) return fx;                                     // 第一条应当是 hello；之前的别的消息不认
    switch (m.T) {
      case "state":
        state = m.State;
        if (state.Phase != null && state.Phase != "starting") serviceUp = true;
        if (state.DataDir != null) lastDataDir = state.DataDir;
        Add(fx, EffectKind.ViewChanged);
        Flush(fx);
        break;
      case "open.url":
        OpenOrCopy(fx, m.Url, false);
        break;
      case "pairing": {
        bool copy = pairingCopy;
        pairingCopy = false;
        OpenOrCopy(fx, m.Url, copy);
        break;
      }
      case "pair.confirm":
        if (phase != SupervisorPhase.Running) break;
        if (pairDialogs.Add(m.RequestId)) {
          Effect e = Add(fx, EffectKind.ShowPairConfirm);
          e.Id = m.RequestId;
          e.Text = m.Code;                                       // 只给核对窗口，不进日志、不进剪贴板
        }
        break;
      case "pair.cancel":
        if (pairDialogs.Remove(m.RequestId)) {
          Effect e = Add(fx, EffectKind.ClosePairConfirm);
          e.Id = m.RequestId;
        }
        if (m.Reason == "duplicate" && (!duplicateNoticed || now - lastDuplicateNotice >= DuplicateNoticeQuietMs)) {
          duplicateNoticed = true;
          lastDuplicateNotice = now;
          Notice(fx, "配对申请已作废", "同时有两个配对申请，都已作废。不是你开的话，可能有程序在冒充，请重新配对。");
        }
        break;
      case "ack":
        if (!m.Ok) Notice(fx, m.Of == "resume" ? "没能继续" : "没能暂停", m.Message ?? "服务拒绝了这个请求。");
        break;
      case "notify":
        // 托盘气泡（第 5.8 节）：收到什么弹什么，新的顶掉旧的（限流、合并、锁定时的那一条是服务的事）。内容不进日志
        if (phase != SupervisorPhase.Running) break;
        ShowBalloon(fx, Balloons.ForNotify(m.Title, m.Body), m.Id);
        break;
      case "autostart.query":
        AnswerAutostartQuery(fx, m.Id);
        break;
      case "autostart.apply":
        // 托盘写注册表只有这一处（不变量 8）：服务要求的四个固定动作之一。--autostart 启动时不自动改由服务保证（第 6.1、6.5 节）
        DoAutostartApply(fx, m.Id, m.Action);
        break;
      case "autostart.status":
        autostartStatus = m.Status;
        if (firstRunPending.HasValue) {
          // 服务报了状态，说明它处理过这一代 hello 里的 firstRun（E 块）；以后的 hello 不再带
          Log(fx, "服务报了自启状态（" + m.Status + "），以后的 hello 不再带 firstRun");
          firstRunPending = null;
        }
        Add(fx, EffectKind.ViewChanged);
        break;
    }
    return fx;
  }

  void AnswerAutostartQuery(List<Effect> fx, string id) {
    if (autostart == null) { Log(fx, "自启：这个托盘没有注册表可查，不回 autostart.facts"); return; }
    string error;
    AutostartFacts f = autostart.Query(out error);
    // 读不了（没有权限等）：不回，服务 2 秒等不到回答就当 unsupported，不拿一份读错的事实去判断、去改
    if (f == null) { Log(fx, "自启：" + error + "，不回 autostart.facts"); return; }
    string line = Protocol.AutostartFacts(id, f.RunValue, f.Approved, f.SelfCommand, f.TargetExists);
    if (!Protocol.FitsLine(line)) { Log(fx, "自启：Run 里的值太长，autostart.facts 超过一行的上限，不回"); return; }
    Send(fx, line);
  }

  void DoAutostartApply(List<Effect> fx, string id, string action) {
    if (autostart == null) {
      Log(fx, "自启：这个托盘没有注册表可写，" + action + " 没做");
      Send(fx, Protocol.AutostartDone(id, false, "这个托盘不能设登录时启动"));
      return;
    }
    AutostartResult r = autostart.Apply(action);
    Log(fx, r.Log);
    string line = Protocol.AutostartDone(id, r.Ok, r.Error);
    if (!Protocol.FitsLine(line)) line = Protocol.AutostartDone(id, r.Ok, r.Ok ? null : "出错的原因太长，见托盘日志 tray.log");
    Send(fx, line);
  }

  void ShowBalloon(List<Effect> fx, Balloon b, string notifyId) {
    balloonNotifyId = notifyId;
    Effect e = Add(fx, EffectKind.ShowBalloon);
    e.Title = b.Title;
    e.Text = b.Text;
    e.Id = notifyId;
  }

  /// <summary>本地的气泡（第一次启动的"在 ^ 里"、升级后的"已升级到 &lt;版本&gt;"）：点它照"打开 OpenDots"，不带 notifyId。</summary>
  public List<Effect> ShowLocalBalloon(long now, Balloon b) {
    List<Effect> fx = new List<Effect>();
    if (b == null || phase == SupervisorPhase.Quitting || phase == SupervisorPhase.Exited) return fx;
    ShowBalloon(fx, b, null);
    return fx;
  }

  /// <summary>
  /// 你点了气泡：照"打开 OpenDots"处理，带上最近弹的那条的 notify id（第 5.8 节）。同一时刻只有一条气泡，新的顶掉旧的，
  /// 所以点到的就是最近弹的那条。气泡超时消失（BalloonTipClosed）时不清：Win10 上它还留在通知中心里，之后点它还是这一条。
  /// </summary>
  public List<Effect> BalloonClicked(long now) {
    string id = balloonNotifyId;
    balloonNotifyId = null;
    return RequestOpen(now, id);
  }

  /// <summary>
  /// 你点了菜单的"登录时启动"：发 autostart.set {on: 现在没勾上}，服务按当前状态选动作（E 块），做完再报 autostart.status。
  /// 托盘不自己改勾，也不自己写注册表。
  /// </summary>
  public List<Effect> RequestAutostartToggle(long now) {
    List<Effect> fx = new List<Effect>();
    if (!AutostartMenuEnabled) return fx;
    Send(fx, Protocol.AutostartSet(autostartStatus != "on"));
    return fx;
  }

  static Decoded TooLong() {
    Decoded d = new Decoded();
    d.Kind = DecodeKind.Invalid;
    d.Reason = "too_long";
    return d;
  }

  void OnHello(List<Effect> fx, long now, ServiceMsg m) {
    if (helloOk) return;
    servicePid = m.Pid;
    serviceVersion = m.Version;
    serviceNode = m.Node;
    if (m.V != Protocol.Version) {
      // 版本不一致：不继续（第 5.3 节）。关掉 stdin，服务读到 EOF 就正常关闭（C 块：版本不一致以后只认 shutdown 和 EOF）；
      // 30 秒没退照样强制结束。退出以后弹"托盘和服务的版本不一致，请重新安装"，不重启。
      mismatch = true;
      mismatchV = m.V;
      Log(fx, "协议版本不一致：托盘 " + Protocol.Version + "，服务 " + m.V + "（服务 " + m.Version + "），关掉服务");
      Add(fx, EffectKind.CloseStdin);
      killAt = now + ShutdownTimeoutMs;
      Add(fx, EffectKind.ViewChanged);
      return;
    }
    helloOk = true;
    Log(fx, "服务已连上：版本 " + m.Version + "，进程 " + m.Pid + "，Node " + m.Node
      + (m.Version != info.TrayVersion ? "（和托盘的 " + info.TrayVersion + " 不同）" : ""));
    Add(fx, EffectKind.ViewChanged);
  }

  void OpenOrCopy(List<Effect> fx, string url, bool copy) {
    if (!IsLocalUrl(url)) { Log(fx, "服务给的地址不是本机的 http 地址，不打开"); return; }
    if (copy) {
      // 新的一次复制：之前没复制成、还在等着再试的那一次作废，重新计数
      copyFailures = 0;
      copyRetryAt = -1;
      copyRetryUrl = null;
    }
    Effect e = Add(fx, copy ? EffectKind.CopyUrl : EffectKind.OpenUrl);
    e.Text = url;
  }

  /// <summary>TrayApp 把配对页的地址放进了剪贴板：弹一条气泡告诉你已复制（审查 tray-clipboard-contended：不然按住 Shift 以后看不出复制了没有）。</summary>
  public List<Effect> CopyDone(long now) {
    List<Effect> fx = new List<Effect>();
    bool retried = copyFailures > 0;
    copyFailures = 0;
    copyRetryAt = -1;
    copyRetryUrl = null;
    Log(fx, "配对页的地址已复制到剪贴板" + (retried ? "（再试以后）" : ""));
    if (phase != SupervisorPhase.Quitting && phase != SupervisorPhase.Exited) ShowBalloon(fx, Balloons.Copied(), null);
    return fx;
  }

  /// <summary>
  /// 放进剪贴板失败了（.NET 自己已经重试过一轮；多半是剪贴板被别的程序占着：远程桌面的 rdpclip、远程控制软件、剪贴板工具）。
  /// 隔 CopyRetryDelayMs 再试，最多再试 CopyRetries 次（Tick 发 CopyUrl）；都不成就弹托盘自己的窗口告诉你，不只记日志
  /// （气泡在勿扰模式、关了通知时看不到）。error 只进日志。
  /// </summary>
  public List<Effect> CopyFailed(long now, string url, string error) {
    List<Effect> fx = new List<Effect>();
    copyFailures++;
    if (copyFailures <= CopyRetries && phase != SupervisorPhase.Exited) {
      copyRetryUrl = url;
      copyRetryAt = now + CopyRetryDelayMs;
      Log(fx, "复制配对页的地址失败（第 " + copyFailures + " 次）：" + error + "，" + CopyRetryDelayMs + " 毫秒后再试");
      return fx;
    }
    Log(fx, "复制配对页的地址失败（第 " + copyFailures + " 次）：" + error + "，不再试，弹窗告诉你");
    copyFailures = 0;
    copyRetryAt = -1;
    copyRetryUrl = null;
    if (phase != SupervisorPhase.Quitting && phase != SupervisorPhase.Exited) Notice(fx, CopyFailedTitle, CopyFailedText(url));
    return fx;
  }

  /// <summary>复制失败的弹窗正文。地址不带码（第 5.6 节），可以照着在要配对的浏览器里打开。</summary>
  public static string CopyFailedText(string url) {
    return "剪贴板正被别的程序占着（比如远程桌面、剪贴板工具），地址没有复制进去，剪贴板里还是原来的内容。\n\n"
      + "请再按住 Shift 点一次\"配对新的浏览器\"；也可以在要配对的浏览器里打开 " + url;
  }

  /// <summary>
  /// 只打开本机的 http 地址：ShellExecute 什么都能起，服务出了错也不能让它起别的程序、开外部网站。两道检查都要过：
  /// 1. 照原文查 authority（"http://" 后面到第一个 / ? # 之前）：只能是 127.0.0.1、localhost、[::1]，后面可以跟 :端口。
  ///    userinfo（http://127.0.0.1:80@evil.example/）、%40、127.0.0.1.evil.com 都过不了这一道。
  /// 2. Uri.TryCreate 解析：Scheme 是 http、UserInfo 为空、Host 和端口跟第 1 步看到的一样（防 .NET 和浏览器理解不一样）。
  /// 另外整串不许有空白、引号、控制字符和反斜杠（浏览器把反斜杠当 /，.NET 的 Uri 不一定）。
  /// </summary>
  public static bool IsLocalUrl(string url) {
    if (string.IsNullOrEmpty(url) || url.Length > 4096) return false;
    for (int i = 0; i < url.Length; i++) {
      char c = url[i];
      if (c <= 0x20 || c == '"' || c == '\\' || c == 0x7f || (c >= 0x80 && c <= 0x9f)) return false;
    }
    const string scheme = "http://";
    if (!url.StartsWith(scheme, StringComparison.Ordinal)) return false;
    int end = url.Length;
    foreach (char stop in new char[] { '/', '?', '#' }) {
      int at = url.IndexOf(stop, scheme.Length);
      if (at >= 0 && at < end) end = at;
    }
    string authority = url.Substring(scheme.Length, end - scheme.Length);
    string host = null;
    foreach (string h in new string[] { "127.0.0.1", "localhost", "[::1]" }) {
      if (authority.StartsWith(h, StringComparison.Ordinal)) { host = h; break; }
    }
    if (host == null) return false;
    string rest = authority.Substring(host.Length);
    int port = 80;
    if (rest.Length > 0) {
      if (rest[0] != ':' || rest.Length < 2 || rest.Length > 6) return false;
      port = 0;
      for (int i = 1; i < rest.Length; i++) {
        if (rest[i] < '0' || rest[i] > '9') return false;
        port = port * 10 + (rest[i] - '0');
      }
      if (port < 1 || port > 65535) return false;
    }
    Uri u;
    if (!Uri.TryCreate(url, UriKind.Absolute, out u)) return false;
    if (u.Scheme != Uri.UriSchemeHttp || u.UserInfo.Length != 0 || u.Port != port) return false;
    // .NET Framework 可能把 [::1] 展开为八组。原文仍须严格匹配上面的 [::1]。
    if (host == "[::1]") {
      System.Net.IPAddress address;
      return u.HostNameType == UriHostNameType.IPv6
        && System.Net.IPAddress.TryParse(u.DnsSafeHost, out address)
        && System.Net.IPAddress.IPv6Loopback.Equals(address);
    }
    return u.Host == host;
  }

  /// <summary>服务进程退出了（读线程读完 stdout 以后投来的，所以这一代的消息都已经处理过）。</summary>
  public List<Effect> OnChildExit(long now, int gen, int exitCode, string[] stderrTail) {
    List<Effect> fx = new List<Effect>();
    if (gen != generation || !childAlive) return fx;
    childAlive = false;
    killAt = -1;
    giveUpAt = -1;
    if (state != null && state.DataDir != null) lastDataDir = state.DataDir;
    state = null;
    autostartStatus = null;
    openPending = false;
    pairingPending = false;
    pairingCopy = false;
    if (pairDialogs.Count > 0) { pairDialogs.Clear(); Add(fx, EffectKind.CloseAllPairConfirms); }
    Log(fx, "服务退出：退出码 " + exitCode + (byeReason != null ? "，bye " + byeReason : ""));

    if (phase == SupervisorPhase.Quitting) { Exit(fx, 0); return fx; }

    if (mismatch) {
      StoppedInfo s = new StoppedInfo();
      s.Kind = StopKind.VersionMismatch;
      s.Title = "托盘和服务的版本不一致，请重新安装";
      s.Text = "托盘 " + info.TrayVersion + "（协议 " + Protocol.Version + "），服务 " + (serviceVersion ?? "?") + "（协议 " + mismatchV + "）。\n请重新安装 OpenDots。";
      s.ViewLog = true;
      Stop(fx, s);
      return fx;
    }
    if (fatalCode != null || exitCode == 1 || exitCode == 2) {
      Stop(fx, FatalInfo(fatalCode, fatalMessage, exitCode, stderrTail, byeReason, serviceUp));
      return fx;
    }
    if (exitCode == 0) {
      // 你在网页上选了退出、确认搬家时选"不是"：托盘跟着退出
      Exit(fx, 0);
      return fx;
    }
    // 崩溃（70 或别的）：10 分钟内第 4 次就停下，不然 2 秒后重启
    long cutoff = now - CrashWindowMs;
    crashes.RemoveAll(delegate(long t) { return t <= cutoff; });
    crashes.Add(now);
    if (crashes.Count >= CrashLimit) {
      StoppedInfo s = new StoppedInfo();
      s.Kind = StopKind.CrashLoop;
      s.Title = "OpenDots 反复崩溃，已停下";
      s.Text = "10 分钟内崩溃了 " + crashes.Count + " 次（最后一次退出码 " + exitCode + "）。可以查看日志，或者点\"重新启动\"再试。"
        + Tail(stderrTail);
      s.ViewLog = true;
      Log(fx, "10 分钟内第 " + crashes.Count + " 次崩溃，不再重启");
      Stop(fx, s);
      return fx;
    }
    restartAt = now + RestartDelayMs;
    phase = SupervisorPhase.RestartWait;
    Log(fx, "服务崩溃（10 分钟内第 " + crashes.Count + " 次），" + (RestartDelayMs / 1000) + " 秒后重启");
    Add(fx, EffectKind.ViewChanged);
    return fx;
  }

  static StoppedInfo FatalInfo(string code, string message, int exitCode, string[] stderrTail, string byeReason, bool serviceUp) {
    StoppedInfo s = new StoppedInfo();
    s.Kind = StopKind.Fatal;
    s.Code = code;
    s.ViewLog = true;
    string reason = !string.IsNullOrEmpty(message) ? message : null;
    if (code == "self_check" && message != null && message.IndexOf("git", StringComparison.OrdinalIgnoreCase) >= 0) {
      // 第 5.7 节：没装 git 或低于 2.38
      s.Title = "OpenDots 需要 Git for Windows 2.38 以上";
      s.Text = message + "\n\n装好以后点\"重试\"。下载地址：" + GitDownloadUrl;
      s.GitDownload = true;
      s.ViewLog = false;
      return s;
    }
    // 这一代说过再见（bye）才以 1、2 退出：不是启动失败，是关闭时出错（比如你在网页上选了退出、stop() 出错，C 块发 bye 后退出码 1）。
    // 只改标题和说明，不重启、按钮照旧（第 5.2 节的表不变）
    s.ShutdownError = code == null && byeReason != null;
    // 这一代起来过、没有 fatal、没说 bye 就以 1、2 退出：不是启动失败，是运行中意外退出（任务管理器结束 node 的退出码是 1）。
    // 也只改标题和说明（审查 proc-windows-3）
    s.UnexpectedExit = code == null && byeReason == null && serviceUp;
    s.Title = s.ShutdownError ? "OpenDots 退出时出错" : s.UnexpectedExit ? UnexpectedExitTitle : "OpenDots 启动失败";
    if (reason != null) s.Text = reason;
    else {
      // 没有 fatal（未知的启动失败、关闭时出错、运行中意外退出）：用 stderr 的最后几行
      string tail = Tail(stderrTail);
      s.Text = (byeReason != null ? "后台服务关闭时出错，以退出码 " + exitCode + " 退出。"
          : s.UnexpectedExit ? "后台服务在运行中以退出码 " + exitCode + " 退出，可能是在任务管理器里被结束了。"
          : "后台服务以退出码 " + exitCode + " 退出。")
        + (tail.Length > 0 ? tail : "没有更多信息，可以查看日志。");
    }
    return s;
  }

  /// <summary>运行中意外退出时弹窗的标题（提示文字是"OpenDots：后台服务意外退出"，TrayView）。</summary>
  public const string UnexpectedExitTitle = "OpenDots 后台服务意外退出";

  static string Tail(string[] lines) {
    if (lines == null || lines.Length == 0) return "";
    int from = Math.Max(0, lines.Length - StderrLinesInDialog);
    StringBuilder sb = new StringBuilder("\n\n最后的输出：\n");
    for (int i = from; i < lines.Length; i++) sb.Append(lines[i]).Append('\n');
    return sb.ToString().TrimEnd('\n');
  }

  /// <summary>界面的定时器（每 200 毫秒左右）调一次。</summary>
  public List<Effect> Tick(long now) {
    List<Effect> fx = new List<Effect>();
    if (copyRetryAt >= 0 && now >= copyRetryAt) {
      // 复制配对页的地址再试一次（CopyFailed）。和服务无关，退出时不试
      copyRetryAt = -1;
      string url = copyRetryUrl;
      copyRetryUrl = null;
      if (url != null && phase != SupervisorPhase.Quitting && phase != SupervisorPhase.Exited) {
        Effect c = Add(fx, EffectKind.CopyUrl);
        c.Text = url;
      }
    }
    if (phase == SupervisorPhase.RestartWait && restartAt >= 0 && now >= restartAt) {
      restartAt = -1;
      restartCount++;
      StartGeneration(fx, "崩溃后重启");
      return fx;
    }
    if (killAt >= 0 && childAlive && now >= killAt) {
      killAt = -1;
      if (sessionEnd) {
        // 注销、关机：最多等 4 秒就放手（第 5.2 节），不保证那时 node 还在
        Log(fx, "注销、关机：服务 " + (SessionEndTimeoutMs / 1000) + " 秒内没退，托盘不等了");
        Exit(fx, 0);
        return fx;
      }
      Log(fx, "服务 " + (ShutdownTimeoutMs / 1000) + " 秒内没退出，强制结束（TerminateProcess）");
      Add(fx, EffectKind.KillChild);
      giveUpAt = now + KillGiveUpMs;
      return fx;
    }
    if (giveUpAt >= 0 && childAlive && now >= giveUpAt) {
      giveUpAt = -1;
      Log(fx, "强制结束以后 " + (KillGiveUpMs / 1000) + " 秒还没退出");
      if (phase == SupervisorPhase.Quitting) { childAlive = false; Exit(fx, 0); }
    }
    return fx;
  }

  /// <summary>
  /// 要求退出：user 是你点了"退出 OpenDots"，upgrade 是安装程序的 --quit（第 7.2 节），session_end 是注销、关机。
  /// 只有 user 会在有 Agent 在跑时先问（第 5.7 节）；confirmed 表示你已经在确认框里点了"退出"。
  /// </summary>
  public List<Effect> RequestQuit(long now, string reason, bool confirmed) {
    List<Effect> fx = new List<Effect>();
    if (phase == SupervisorPhase.Exited) return fx;
    if (phase == SupervisorPhase.Quitting) {
      // 已经在退了。注销来了就把等待缩到 4 秒；再发一次 shutdown 不会让服务强退（C 块），发了也无妨
      if (reason == "session_end" && !sessionEnd) {
        sessionEnd = true;
        Send(fx, Protocol.Shutdown("session_end"));
        long deadline = now + SessionEndTimeoutMs;
        if (killAt < 0 || deadline < killAt) killAt = deadline;
      }
      return fx;
    }
    if (reason == "user" && !confirmed) {
      string q = QuitPrompt(childAlive && state != null ? state.RunningAgents : 0);
      if (q != null) {
        Effect e = Add(fx, EffectKind.ConfirmQuit);
        e.Number = state.RunningAgents;
        e.Text = q;
        return fx;
      }
    }
    quitReason = reason;
    sessionEnd = reason == "session_end";
    restartAt = -1;
    openPending = false;
    pairingPending = false;
    Log(fx, "开始退出（" + reason + "）");
    if (pairDialogs.Count > 0) { pairDialogs.Clear(); Add(fx, EffectKind.CloseAllPairConfirms); }
    if (!childAlive) { Exit(fx, 0); return fx; }
    phase = SupervisorPhase.Quitting;
    Send(fx, Protocol.Shutdown(reason));
    killAt = now + (sessionEnd ? SessionEndTimeoutMs : ShutdownTimeoutMs);
    Add(fx, EffectKind.ViewChanged);
    return fx;
  }

  /// <summary>退出前的提醒（第 5.7 节）：有正在跑的 Agent 时返回问句，没有时返回 null。</summary>
  public static string QuitPrompt(int runningAgents) {
    if (runningAgents <= 0) return null;
    return "有 " + runningAgents + " 个 Agent 正在跑，退出会停下它们，下次启动接着跑。退出吗？";
  }

  /// <summary>你点了"打开 OpenDots"、单击图标、第二个实例转来的"打开"、点了气泡（notifyId）。</summary>
  public List<Effect> RequestOpen(long now, string notifyId) {
    List<Effect> fx = new List<Effect>();
    if (phase == SupervisorPhase.Stopped) { ReShowStopped(fx); return fx; }
    if (phase == SupervisorPhase.Quitting || phase == SupervisorPhase.Exited) return fx;
    autoOpenPending = false;   // 你自己打开过了，就不再自动打开
    openPending = true;
    openNotifyId = notifyId;
    Flush(fx);
    return fx;
  }

  /// <summary>你点了"配对新的浏览器"；copy 是按住了 Shift（复制配对页的地址，不打开）。</summary>
  public List<Effect> RequestPairing(long now, bool copy) {
    List<Effect> fx = new List<Effect>();
    if (phase == SupervisorPhase.Stopped) { ReShowStopped(fx); return fx; }
    if (phase == SupervisorPhase.Quitting || phase == SupervisorPhase.Exited) return fx;
    pairingPending = true;
    pairingCopy = copy;
    Flush(fx);
    return fx;
  }

  // 等着的"打开""配对"在 HTTP 起来以后（state.url 有值）发；手动启动的自动"打开"在 open、locked 或 confirm_move 时发一次（第 5.6 节）。
  // confirm_move（等你确认数据目录）只有网页能答，所以也开（D2 审查 S2，你定的）；只开一次：确认以后进 open 不再开
  void Flush(List<Effect> fx) {
    if (!CanRequestNow) return;
    if (pairingPending) { pairingPending = false; Send(fx, Protocol.Pairing()); }
    if (openPending) {
      openPending = false;
      autoOpenPending = false;
      Send(fx, Protocol.Open(openNotifyId));
      openNotifyId = null;
    } else if (autoOpenPending && (state.Phase == "open" || state.Phase == "locked" || state.Phase == "confirm_move")) {
      autoOpenPending = false;
      Send(fx, Protocol.Open(null));
    }
  }

  void ReShowStopped(List<Effect> fx) {
    if (stopped == null) return;
    Effect e = Add(fx, EffectKind.ShowStopped);
    e.Stop = stopped;
  }

  /// <summary>你在核对窗口里点了"是我"（ok）或"不是"，或者关掉了窗口（算"不是"）。</summary>
  public List<Effect> AnswerPair(long now, string requestId, bool ok) {
    List<Effect> fx = new List<Effect>();
    if (!pairDialogs.Remove(requestId)) return fx;   // 已经作废了（pair.cancel）或者服务换了一代
    if (HandshakeOk && phase == SupervisorPhase.Running) Send(fx, Protocol.PairAnswer(requestId, ok));
    return fx;
  }

  /// <summary>"暂停所有工作" / "继续"（第 4.7 节）。只有 state.phase 是 open 时能点。</summary>
  public List<Effect> RequestPauseToggle(long now) {
    List<Effect> fx = new List<Effect>();
    if (!PauseEnabled) return fx;
    Send(fx, state.Paused ? Protocol.Resume() : Protocol.Pause());
    return fx;
  }

  public bool PauseEnabled {
    get { return HandshakeOk && phase == SupervisorPhase.Running && state != null && state.Phase == "open"; }
  }

  /// <summary>
  /// 注销、关机的询问（WM_QUERYENDSESSION）：只答"可以"，什么都不停，也不发 shutdown（审查 tray-endsession-cancel）。
  /// 微软的文档要求收到它马上回答，清理留到 WM_ENDSESSION：答了"可以"以后，注销还可能被别的程序挡住、你在"这些应用阻止注销"里点了"取消"，
  /// 这时来的是 wParam 为 FALSE 的 WM_ENDSESSION（SessionCancelled），服务和托盘都得照常在。服务的关闭撤不回，所以 shutdown 挪到 SessionEnded 里发。
  /// </summary>
  public List<Effect> SessionQuery(long now) {
    List<Effect> fx = new List<Effect>();
    Log(fx, "注销、关机（WM_QUERYENDSESSION）：答应，先不停服务，等 WM_ENDSESSION");
    return fx;
  }

  /// <summary>注销、关机被取消了（WM_ENDSESSION，wParam 为 FALSE）：前面什么都没停，照常运行。</summary>
  public List<Effect> SessionCancelled(long now) {
    List<Effect> fx = new List<Effect>();
    Log(fx, sessionEndAt >= 0 ? "注销、关机被取消（WM_ENDSESSION 的 wParam 为 FALSE），可是已经在退了"
      : "注销、关机被取消（WM_ENDSESSION 的 wParam 为 FALSE）：照常运行");
    return fx;
  }

  /// <summary>
  /// 会话真的要结束了（WM_ENDSESSION，wParam 为 TRUE）：发 shutdown session_end，从这时起最多等 4 秒，有 Agent 也不问（第 5.2 节）。
  /// 系统要等所有程序从 WM_ENDSESSION 返回才结束会话，TrayApp 就在消息处理里等（SessionEndRemainingMs）。幂等：再来一次什么也不做。
  /// </summary>
  public List<Effect> SessionEnded(long now) {
    if (sessionEndAt >= 0) return new List<Effect>();
    sessionEndAt = now;
    return RequestQuit(now, "session_end", true);
  }

  /// <summary>从收到 WM_ENDSESSION（wParam 为 TRUE）算起，还能等服务多少毫秒（0～4000）；还没收到时按现在算。</summary>
  public int SessionEndRemainingMs(long now) {
    long start = sessionEndAt >= 0 ? sessionEndAt : now;
    long left = SessionEndTimeoutMs - (now - start);
    return (int)Math.Max(0, Math.Min(SessionEndTimeoutMs, left));
  }

  // ---------- 小工具 ----------

  void Stop(List<Effect> fx, StoppedInfo s) {
    phase = SupervisorPhase.Stopped;
    stopped = s;
    restartAt = -1;
    Effect e = Add(fx, EffectKind.ShowStopped);
    e.Stop = s;
    Add(fx, EffectKind.ViewChanged);
  }

  void Exit(List<Effect> fx, int code) {
    phase = SupervisorPhase.Exited;
    Effect e = Add(fx, EffectKind.ExitTray);
    e.Number = code;
  }

  void Notice(List<Effect> fx, string title, string text) {
    Effect e = Add(fx, EffectKind.ShowNotice);
    e.Title = title;
    e.Text = text;
  }

  static void Send(List<Effect> fx, string line) {
    Effect e = Add(fx, EffectKind.Send);
    e.Text = line;
  }

  static void Log(List<Effect> fx, string text) {
    Effect e = Add(fx, EffectKind.Log);
    e.Text = text;
  }

  static Effect Add(List<Effect> fx, EffectKind kind) {
    Effect e = new Effect();
    e.Kind = kind;
    fx.Add(e);
    return e;
  }
}
