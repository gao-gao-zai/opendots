// SPDX-License-Identifier: GPL-3.0-or-later
// 把管道里读到的字符切成行（m6-spec 5.3）。不用 StreamReader.ReadLine：它不限长度，服务写出一行特别长的东西时会把内存吃光。
// 协议的上限是 64 KB（UTF-8 字节数）；一个字符至少一个字节，所以按字符数先挡一道，超了的整行丢掉（Discard），
// 只报一次"太长"，等下一个 \n 再接着切。stderr 用 Truncate：留前面一段，后面的丢掉。
// 只用 C# 5 语法，只引用 mscorlib，能在 mono 上测。
using System;
using System.Collections.Generic;
using System.Text;

public sealed class SplitLine {
  public readonly string Text;     // 不含 \n；行尾的 \r 已去掉
  public readonly bool TooLong;    // Discard 模式下超长的行：Text 为 null
  public readonly bool Truncated;  // Truncate 模式下截断过
  public SplitLine(string text, bool tooLong, bool truncated) { Text = text; TooLong = tooLong; Truncated = truncated; }
}

public sealed class LineSplitter {
  public enum Overflow { Discard, Truncate }

  readonly int maxChars;
  readonly Overflow mode;
  readonly StringBuilder buf = new StringBuilder();
  bool overflowed;

  public LineSplitter(int maxChars, Overflow mode) {
    if (maxChars <= 0) throw new ArgumentOutOfRangeException("maxChars");
    this.maxChars = maxChars;
    this.mode = mode;
  }

  /// <summary>喂进一段字符，切出来的整行加到 output。</summary>
  public void Feed(char[] chars, int offset, int count, List<SplitLine> output) {
    int end = offset + count;
    int runStart = offset;
    for (int i = offset; i < end; i++) {
      if (chars[i] != '\n') continue;
      Append(chars, runStart, i - runStart);
      Emit(output);
      runStart = i + 1;
    }
    Append(chars, runStart, end - runStart);
  }

  /// <summary>流结束了：最后没有 \n 的半行也算一行（空的不算）。</summary>
  public void Finish(List<SplitLine> output) {
    if (buf.Length > 0 || overflowed) Emit(output);
  }

  void Append(char[] chars, int start, int n) {
    if (n <= 0) return;
    if (overflowed) return;
    int room = maxChars - buf.Length;
    // 留一个字符的余量给行尾的 \r：正好 maxChars 个字符加 \r\n 的行不算太长
    if (n <= room + 1) { buf.Append(chars, start, n); return; }
    if (mode == Overflow.Truncate && room > 0) buf.Append(chars, start, room);
    overflowed = true;
    if (mode == Overflow.Discard) buf.Length = 0;
  }

  void Emit(List<SplitLine> output) {
    if (!overflowed) {
      if (buf.Length > 0 && buf[buf.Length - 1] == '\r') buf.Length--;
      if (buf.Length > maxChars) {
        overflowed = true;
        if (mode == Overflow.Truncate) buf.Length = maxChars;
      }
    }
    if (overflowed && mode == Overflow.Discard) output.Add(new SplitLine(null, true, false));
    else output.Add(new SplitLine(buf.ToString(), false, overflowed));
    buf.Length = 0;
    overflowed = false;
  }
}
