// SPDX-License-Identifier: GPL-3.0-or-later
// 托盘自己的日志（m6-spec 4.6 第 3 点）：%LOCALAPPDATA%\OpenDots\tray.log，只记进程起停、退出码、重启次数这类事，
// 最多 1 MB，超了把现在的改名成 tray.log.1（只留一份旧的）再接着写。
// 不放数据目录：数据目录由服务解析，托盘不知道。配对码、核对用的数字、网页地址都不记（不变量 1）。
// 打开文件不带 FileShare.Inheritable，句柄不可继承，不会跟着进 node（第 11 条）。
// 只用 C# 5 语法，只引用 mscorlib，能在 mono 上测。
using System;
using System.Globalization;
using System.IO;
using System.Text;

public sealed class TrayLog {
  public const long DefaultMaxBytes = 1024 * 1024;
  static readonly UTF8Encoding Utf8 = new UTF8Encoding(false);

  readonly string path;
  readonly long maxBytes;
  readonly object gate = new object();
  bool broken;

  public TrayLog(string path, long maxBytes) {
    this.path = path;
    this.maxBytes = maxBytes;
  }

  public string Path { get { return path; } }
  public string Directory { get { return System.IO.Path.GetDirectoryName(path); } }

  /// <summary>%LOCALAPPDATA%\OpenDots\tray.log</summary>
  public static string DefaultPath() {
    string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
    if (string.IsNullOrEmpty(local)) local = System.IO.Path.GetTempPath();
    return System.IO.Path.Combine(System.IO.Path.Combine(local, "OpenDots"), "tray.log");
  }

  /// <summary>写一行（线程安全）。写不进去就算了：日志出错不能让托盘停下。</summary>
  public void Write(string message) {
    string line = DateTimeOffset.Now.ToString("yyyy-MM-dd'T'HH:mm:ss.fffzzz", CultureInfo.InvariantCulture) + " " + OneLine(message) + "\n";
    byte[] bytes = Utf8.GetBytes(line);
    lock (gate) {
      try {
        System.IO.Directory.CreateDirectory(Directory);
        FileInfo fi = new FileInfo(path);
        if (fi.Exists && fi.Length + bytes.Length > maxBytes) Rotate();
        using (FileStream fs = new FileStream(path, FileMode.Append, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete)) {
          fs.Write(bytes, 0, bytes.Length);
        }
        broken = false;
      } catch (Exception) {
        broken = true;
      }
    }
  }

  /// <summary>上一次写成功了没有（测试和"关于"用）。</summary>
  public bool LastWriteFailed { get { lock (gate) { return broken; } } }

  void Rotate() {
    string old = path + ".1";
    try { if (File.Exists(old)) File.Delete(old); } catch (Exception) { }
    try { File.Move(path, old); }
    catch (Exception) {
      // 改不了名（别的程序开着），就截断重写，不让它无限长
      try { using (new FileStream(path, FileMode.Truncate, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete)) { } } catch (Exception) { }
    }
  }

  static string OneLine(string s) {
    if (s == null) return "";
    return s.Replace("\r\n", " ⏎ ").Replace('\n', ' ').Replace('\r', ' ');
  }
}
