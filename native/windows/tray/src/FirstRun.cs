// SPDX-License-Identifier: GPL-3.0-or-later
// 启动时读的两个小文件（m6-spec 5.5、6.4、7.3）：
//   - {app}\first-run.json：安装程序记下的"登录时启动"勾选框（{"autostart": true|false}）。托盘不是以 --autostart 启动时读，
//     读完马上删掉，值交给 TrayCore 在 hello 的 firstRun 里报给服务（服务照 6.4 选动作，归 E 块）。
//   - %LOCALAPPDATA%\OpenDots\tray-hint-shown：弹过"OpenDots 在任务栏右下角的 ^ 里"的标记，有它就不再弹。卸载时由安装程序删（F 块）。
// 文件操作放在 IFileOps 后面，单测用假的（删不掉、读不了这些情况造得出来）。
// 只用 C# 5 语法，只引用 mscorlib，能在 mono 上测。
using System;
using System.Collections.Generic;
using System.IO;
using System.Text;

public interface IFileOps {
  bool Exists(string path);
  /// <summary>最多读 maxBytes + 1 个字节（多读一个，好知道是不是超了）。</summary>
  byte[] ReadAtMost(string path, int maxBytes);
  void WriteAllText(string path, string text);
  void Delete(string path);
  void CreateDirectory(string path);
}

public sealed class RealFileOps : IFileOps {
  public static readonly RealFileOps Instance = new RealFileOps();
  static readonly UTF8Encoding Utf8 = new UTF8Encoding(false);

  public bool Exists(string path) { return File.Exists(path); }

  public byte[] ReadAtMost(string path, int maxBytes) {
    using (FileStream fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read)) {
      byte[] buf = new byte[maxBytes + 1];
      int n = 0, got;
      while (n < buf.Length && (got = fs.Read(buf, n, buf.Length - n)) > 0) n += got;
      byte[] o = new byte[n];
      Array.Copy(buf, o, n);
      return o;
    }
  }

  public void WriteAllText(string path, string text) { File.WriteAllText(path, text, Utf8); }
  public void Delete(string path) { File.Delete(path); }
  public void CreateDirectory(string path) { Directory.CreateDirectory(path); }
}

/// <summary>{app}\first-run.json（第 6.4、7.3 节）。</summary>
public static class FirstRun {
  public const string FileName = "first-run.json";
  /// <summary>正常的内容不到 30 字节；超过这么多就当坏的。</summary>
  public const int MaxBytes = 4096;

  /// <summary>
  /// 读、删 first-run.json，返回里面的 autostart；没有这个文件、内容不对、删不掉时返回 null（这次不带 firstRun）。
  /// - --autostart 启动：不读也不删（登录自启不是"第一次启动"，留给下次你手动、安装程序拉起时处理）。
  /// - 读不了（被占着、没有权限）：记日志，文件留着，下次启动再试。
  /// - 内容不对（不是 JSON 对象、autostart 不是 true/false、太大、编码不对）：记日志，删掉（不然每次启动都报一遍），不带。
  /// - 内容对：先删再用。删不掉就记日志、这次不带：文件还在却照它设了的话，以后每次启动都会再照它设一遍，
  ///   你在中间关掉的自启会被它改回去（"你关掉的，程序自己永远不改回去"，第 6.2 节）。
  /// </summary>
  public static bool? Take(string installDir, bool autostartLaunch, IFileOps fs, Action<string> log) {
    if (autostartLaunch) return null;
    string path = Path.Combine(installDir, FileName);
    byte[] bytes;
    try {
      if (!fs.Exists(path)) return null;
      bytes = fs.ReadAtMost(path, MaxBytes);
    } catch (Exception e) {
      log("读不了 " + FileName + "（" + e.GetType().Name + "：" + e.Message + "），留着下次启动再试");
      return null;
    }
    string why;
    bool? value = Parse(bytes, out why);
    if (!value.HasValue) {
      log(FileName + " 的内容不对（" + why + "），删掉，不照它设自启");
      try { fs.Delete(path); }
      catch (Exception e) { log("删不掉 " + FileName + "：" + e.GetType().Name + "：" + e.Message); }
      return null;
    }
    try {
      fs.Delete(path);
    } catch (Exception e) {
      log("删不掉 " + FileName + "（" + e.GetType().Name + "：" + e.Message + "），这次不照它设自启，下次启动再试");
      return null;
    }
    log(FileName + "：autostart " + (value.Value ? "true" : "false") + "，已删掉，交给服务处理");
    return value;
  }

  /// <summary>
  /// 解析内容：{"autostart": true|false}，多出来的键不管。编码认 UTF-8（带不带 BOM 都行，Inno 的 SaveStringsToUTF8File 带 BOM）
  /// 和带 BOM 的 UTF-16；不合法的 UTF-8 算坏的。
  /// </summary>
  public static bool? Parse(byte[] bytes, out string why) {
    why = null;
    if (bytes == null || bytes.Length == 0) { why = "空文件"; return null; }
    if (bytes.Length > MaxBytes) { why = "超过 " + MaxBytes + " 字节"; return null; }
    string text;
    try {
      if (bytes.Length >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE) text = new UnicodeEncoding(false, false, true).GetString(bytes, 2, bytes.Length - 2);
      else if (bytes.Length >= 2 && bytes[0] == 0xFE && bytes[1] == 0xFF) text = new UnicodeEncoding(true, false, true).GetString(bytes, 2, bytes.Length - 2);
      else {
        int skip = bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF ? 3 : 0;
        text = new UTF8Encoding(false, true).GetString(bytes, skip, bytes.Length - skip);
      }
    } catch (ArgumentException) {   // DecoderFallbackException 是它的子类
      why = "编码不对";
      return null;
    }
    object raw;
    try { raw = Json.Parse(text); }
    catch (JsonException) { why = "不是 JSON"; return null; }
    Dictionary<string, object> o = raw as Dictionary<string, object>;
    if (o == null) { why = "不是 JSON 对象"; return null; }
    object v;
    if (!o.TryGetValue("autostart", out v)) { why = "没有 autostart"; return null; }
    if (!(v is bool)) { why = "autostart 不是 true/false"; return null; }
    return (bool)v;
  }
}

/// <summary>"OpenDots 在任务栏右下角的 ^ 里"只在第一次启动时弹（第 5.5 节）：看 %LOCALAPPDATA%\OpenDots\ 下的标记文件。</summary>
public static class FirstLaunchHint {
  /// <summary>标记文件名。卸载时安装程序删它（F 块），和 tray.log 在同一个目录。</summary>
  public const string MarkerName = "tray-hint-shown";

  /// <summary>
  /// 这次是不是第一次启动（标记不在）；是的话顺手记下标记。记不下（目录不能写）时记日志，照样算第一次（宁可下次再弹一次，不能一次都不弹）。
  /// 查标记出错时不算第一次（不弹）。
  /// </summary>
  public static bool Take(string dir, string version, IFileOps fs, Action<string> log) {
    string path = Path.Combine(dir, MarkerName);
    try {
      if (fs.Exists(path)) return false;
    } catch (Exception e) {
      log("查不了 " + MarkerName + "（" + e.GetType().Name + "：" + e.Message + "），不弹第一次启动的气泡");
      return false;
    }
    try {
      fs.CreateDirectory(dir);
      fs.WriteAllText(path, "OpenDots " + version + " 弹过\"在任务栏右下角的 ^ 里\"的气泡。删掉这个文件，下次启动会再弹一次。\n");
    } catch (Exception e) {
      log("记不下 " + MarkerName + "（" + e.GetType().Name + "：" + e.Message + "），下次启动还会弹");
    }
    return true;
  }
}
