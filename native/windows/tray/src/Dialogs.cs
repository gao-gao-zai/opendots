// SPDX-License-Identifier: GPL-3.0-or-later
// 托盘的几个小窗口（m6-spec 5.2、5.6、5.7）。一律不模态（Show，不用 ShowDialog、MessageBox）：
// 模态框会在界面线程上开一个嵌套的消息循环，界面的状态在里面被改来改去容易出错；读线程本来就不等界面线程（BeginInvoke），
// 不模态的窗口开着时，管道照样在读（第 5.3 节，W13 在 Windows 上核对）。
// 布局全用自动大小，跟着系统字体和 DPI 走（清单里是系统 DPI 感知）。
using System;
using System.Drawing;
using System.Windows.Forms;

/// <summary>一个标题、一段话、几个按钮的小窗口。点按钮回调按钮的序号；点右上角关掉回调 -1。按钮和默认按钮见 DialogButtons（TrayView.cs）。</summary>
sealed class PromptForm : Form {
  readonly Action<int> onAnswer;
  readonly Label heading;
  readonly Control body;
  readonly FlowLayoutPanel buttons;
  bool answered;

  public PromptForm(string title, string headingText, string bodyText, DialogButtons spec, Action<int> onAnswer, bool topMost) {
    this.onAnswer = onAnswer;
    Text = title;
    Font = SystemFonts.MessageBoxFont;
    AutoScaleMode = AutoScaleMode.Font;
    FormBorderStyle = FormBorderStyle.FixedDialog;
    MaximizeBox = false;
    MinimizeBox = false;
    ShowInTaskbar = true;           // 托盘程序没有主窗口，弹出来的窗口要能在任务栏上找到
    StartPosition = FormStartPosition.CenterScreen;
    TopMost = topMost;
    AutoSize = true;
    AutoSizeMode = AutoSizeMode.GrowAndShrink;
    Padding = new Padding(12);
    Icon = TrayIcons.AppIcon();

    int textWidth = Scale(440);
    TableLayoutPanel root = new TableLayoutPanel();
    root.AutoSize = true;
    root.AutoSizeMode = AutoSizeMode.GrowAndShrink;
    root.ColumnCount = 1;
    root.Dock = DockStyle.Fill;

    heading = new Label();
    heading.AutoSize = true;
    heading.MaximumSize = new Size(textWidth, 0);
    heading.Font = new Font(Font.FontFamily, Font.Size * 1.25f, FontStyle.Bold);
    heading.Text = headingText;
    heading.Margin = new Padding(0, 0, 0, Scale(8));
    root.Controls.Add(heading);

    body = MakeBody(bodyText, textWidth);
    root.Controls.Add(body);

    buttons = new FlowLayoutPanel();
    buttons.AutoSize = true;
    buttons.AutoSizeMode = AutoSizeMode.GrowAndShrink;
    buttons.FlowDirection = FlowDirection.RightToLeft;
    buttons.Anchor = AnchorStyles.Right;
    buttons.Margin = new Padding(0, Scale(12), 0, 0);
    // 从右往左排：最后一个按钮在最右边。Tab 顺序照序号（从左往右），不照加进去的顺序
    string[] buttonTexts = spec.Texts;
    byIndex = new Button[buttonTexts.Length];
    for (int i = buttonTexts.Length - 1; i >= 0; i--) {
      Button b = new Button();
      b.Text = buttonTexts[i];
      b.AutoSize = true;
      b.MinimumSize = new Size(Scale(84), 0);
      b.TabIndex = i;
      int index = i;
      b.Click += delegate { Answer(index); };
      buttons.Controls.Add(b);
      byIndex[i] = b;
    }
    root.Controls.Add(buttons);
    Controls.Add(root);
    // 初始焦点和回车都给默认按钮（审查 S2）。正文是只读文本框时它排在按钮前面，不让它抢初始焦点
    defaultButton = byIndex[Math.Max(0, Math.Min(spec.Default, byIndex.Length - 1))];
    AcceptButton = defaultButton;
    ActiveControl = defaultButton;
    KeepOpenButton = spec.KeepOpen;
  }

  readonly Button[] byIndex;
  readonly Button defaultButton;

  protected override void OnShown(EventArgs e) {
    base.OnShown(e);
    defaultButton.Select();
  }

  public Action<int> OnButtonWithoutClosing;   // 不关窗口的按钮（比如"查看日志"）
  public int KeepOpenButton = -1;

  Control MakeBody(string text, int width) {
    text = text ?? "";
    int lines = text.Split('\n').Length;
    if (text.Length <= 400 && lines <= 8) {
      Label l = new Label();
      l.AutoSize = true;
      l.MaximumSize = new Size(width, 0);
      l.Text = text;
      return l;
    }
    // 长的（stderr 的最后几行）放进只读文本框，能滚动、能复制给别人看
    TextBox t = new TextBox();
    t.Multiline = true;
    t.ReadOnly = true;
    t.ScrollBars = ScrollBars.Vertical;
    t.WordWrap = true;
    t.Text = text.Replace("\r\n", "\n").Replace("\n", "\r\n");
    t.Size = new Size(width, Scale(220));
    t.Font = new Font(FontFamily.GenericMonospace, Font.Size);
    return t;
  }

  public void SetContent(string headingText, string bodyText) {
    heading.Text = headingText;
    Control old = body;
    if (old is Label) ((Label)old).Text = bodyText;
    else old.Text = (bodyText ?? "").Replace("\r\n", "\n").Replace("\n", "\r\n");
  }

  void Answer(int index) {
    if (index == KeepOpenButton) {
      if (OnButtonWithoutClosing != null) OnButtonWithoutClosing(index);
      return;
    }
    if (answered) return;
    answered = true;
    Close();
    onAnswer(index);
  }

  protected override void OnFormClosed(FormClosedEventArgs e) {
    base.OnFormClosed(e);
    if (!answered) { answered = true; onAnswer(-1); }
  }

  /// <summary>程序关掉（不算你的回答）。</summary>
  public void CloseSilently() {
    answered = true;
    Close();
  }

  public void ShowAndActivate() {
    if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
    Show();
    Activate();
  }

  int Scale(int px) {
    // 按当前字体相对 9pt 的比例放大（系统 DPI 感知下字体已经按 DPI 放大过）
    return (int)Math.Round(px * Font.Height / 15.0);
  }
}

/// <summary>
/// 配对核对窗口（第 5.6 节第 3 步）：置顶，"浏览器上显示的是 482 913 吗？"，按钮"是我""不是"。
/// 数字只显示在这里：用 Label 画，不能选中、不能复制，不进剪贴板、不进日志。关掉窗口算"不是"。
/// </summary>
sealed class PairConfirmForm : Form {
  readonly Action<bool> onAnswer;
  bool answered;

  public PairConfirmForm(string code, Action<bool> onAnswer) {
    this.onAnswer = onAnswer;
    Text = "OpenDots：核对配对";
    Font = SystemFonts.MessageBoxFont;
    AutoScaleMode = AutoScaleMode.Font;
    FormBorderStyle = FormBorderStyle.FixedDialog;
    MaximizeBox = false;
    MinimizeBox = false;
    ShowInTaskbar = true;
    StartPosition = FormStartPosition.CenterScreen;
    TopMost = true;
    AutoSize = true;
    AutoSizeMode = AutoSizeMode.GrowAndShrink;
    Padding = new Padding(16);
    Icon = TrayIcons.AppIcon();

    TableLayoutPanel root = new TableLayoutPanel();
    root.AutoSize = true;
    root.AutoSizeMode = AutoSizeMode.GrowAndShrink;
    root.ColumnCount = 1;
    root.Dock = DockStyle.Fill;   // 不 Dock 的话窗口的 Padding 不起作用，字贴着窗口上沿（wine 截图看到的）

    Label q = new Label();
    q.AutoSize = true;
    q.Text = "有一个浏览器在申请配对。浏览器上显示的是这个数字吗？";
    root.Controls.Add(q);

    Label digits = new Label();
    digits.AutoSize = true;
    digits.Font = new Font(Font.FontFamily, Font.Size * 2.6f, FontStyle.Bold);
    digits.Text = code.Length == 6 ? code.Substring(0, 3) + " " + code.Substring(3) : code;
    digits.Anchor = AnchorStyles.None;
    digits.Margin = new Padding(0, 12, 0, 12);
    root.Controls.Add(digits);

    Label hint = new Label();
    hint.AutoSize = true;
    hint.MaximumSize = new Size(420, 0);
    hint.ForeColor = SystemColors.GrayText;
    hint.Text = "是你刚打开的配对页、数字一样，就点\"是我\"。不是你开的，点\"不是\"。";
    root.Controls.Add(hint);

    FlowLayoutPanel buttons = new FlowLayoutPanel();
    buttons.AutoSize = true;
    buttons.FlowDirection = FlowDirection.RightToLeft;
    buttons.Anchor = AnchorStyles.Right;
    buttons.Margin = new Padding(0, 12, 0, 0);
    Button no = new Button();
    no.Text = "不是";
    no.AutoSize = true;
    no.Click += delegate { Answer(false); };
    Button yes = new Button();
    yes.Text = "是我";
    yes.AutoSize = true;
    yes.Click += delegate { Answer(true); };
    buttons.Controls.Add(no);
    buttons.Controls.Add(yes);
    root.Controls.Add(buttons);
    CancelButton = no;      // Esc 算"不是"；不设 AcceptButton：回车不能替你点"是我"
    Controls.Add(root);
    // 初始焦点明确给"不是"（不靠加按钮的顺序）：焦点在按钮上时回车、空格点的是它。
    // 要在按钮加进窗口以后设：之前设 ActiveControl 会抛 ArgumentException（"Invisible or disabled control cannot be activated"），窗口弹不出来
    noButton = no;
    ActiveControl = no;
  }

  readonly Button noButton;

  protected override void OnShown(EventArgs e) {
    base.OnShown(e);
    noButton.Select();
  }

  void Answer(bool ok) {
    if (answered) return;
    answered = true;
    Close();
    onAnswer(ok);
  }

  protected override void OnFormClosed(FormClosedEventArgs e) {
    base.OnFormClosed(e);
    if (!answered) { answered = true; onAnswer(false); }
  }

  /// <summary>服务作废了这次申请（pair.cancel）、服务退出了：关掉，不回答。</summary>
  public void CloseSilently() {
    answered = true;
    Close();
  }
}
