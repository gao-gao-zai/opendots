// SPDX-License-Identifier: GPL-3.0-or-later
// 安装目录里的路径（m6-spec 2.1）和启动时清掉升级留下的 node\*.old-*（第 7.2 节第 4 步）。
// 安装目录就是 OpenDots.exe 所在的目录；node\node.exe 和 app\server.mjs 按它拼。
// 只用 C# 5 语法，只引用 mscorlib，能在 mono 上测。
using System;
using System.Collections.Generic;
using System.IO;

public sealed class InstallLayout {
  public readonly string InstallDir;

  public InstallLayout(string installDir) { InstallDir = installDir; }

  public static InstallLayout FromExe(string exePath) {
    return new InstallLayout(Path.GetDirectoryName(Path.GetFullPath(exePath)));
  }

  public string NodeDir { get { return Path.Combine(InstallDir, "node"); } }
  public string NodeExe { get { return Path.Combine(NodeDir, "node.exe"); } }
  public string ServerMjs { get { return Path.Combine(Path.Combine(InstallDir, "app"), "server.mjs"); } }

  /// <summary>node 的命令行参数：server.mjs 的路径加引号（路径里可能有空格；Windows 的路径里不会有引号）和 --control-stdio。</summary>
  public string ServerArguments { get { return QuoteArg(ServerMjs) + " --control-stdio"; } }

  /// <summary>按 CommandLineToArgvW 的规则给一个参数加引号。</summary>
  public static string QuoteArg(string arg) {
    if (arg.Length > 0 && arg.IndexOfAny(new char[] { ' ', '\t', '"', '\n', '\v' }) < 0) return arg;
    System.Text.StringBuilder sb = new System.Text.StringBuilder("\"");
    int backslashes = 0;
    foreach (char c in arg) {
      if (c == '\\') { backslashes++; continue; }
      if (c == '"') { sb.Append('\\', backslashes * 2 + 1); sb.Append('"'); backslashes = 0; continue; }
      sb.Append('\\', backslashes);
      backslashes = 0;
      sb.Append(c);
    }
    sb.Append('\\', backslashes * 2);
    sb.Append('"');
    return sb.ToString();
  }

  public sealed class CleanResult {
    public int Deleted;
    public readonly List<string> Skipped = new List<string>();   // 删不掉的（MCP 桥还开着），下次启动再试
  }

  /// <summary>
  /// 删掉 node 目录下一层的 *.old-*（升级时正在跑的 node.exe 被改名成 node.exe.old-&lt;时间&gt; 让路）。
  /// 只看 node 目录这一层、只删文件；删不掉的跳过。
  /// </summary>
  public CleanResult CleanOldNode() {
    CleanResult r = new CleanResult();
    string[] files;
    try {
      if (!Directory.Exists(NodeDir)) return r;
      files = Directory.GetFiles(NodeDir);
    } catch (Exception) {
      return r;
    }
    foreach (string f in files) {
      string name = Path.GetFileName(f);
      if (!IsOldName(name)) continue;
      try {
        FileAttributes a = File.GetAttributes(f);
        if ((a & FileAttributes.ReparsePoint) != 0) continue;     // 不碰链接
        if ((a & FileAttributes.ReadOnly) != 0) File.SetAttributes(f, a & ~FileAttributes.ReadOnly);
        File.Delete(f);
        r.Deleted++;
      } catch (Exception) {
        r.Skipped.Add(name);
      }
    }
    return r;
  }

  /// <summary>文件名形如 X.old-Y（X、Y 都不为空）。不用 GetFiles 的通配符：Windows 上它还会匹配 8.3 短名。</summary>
  public static bool IsOldName(string name) {
    int i = name.IndexOf(".old-", StringComparison.OrdinalIgnoreCase);
    return i > 0 && i + 5 < name.Length;
  }
}
