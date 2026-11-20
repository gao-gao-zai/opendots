// SPDX-License-Identifier: GPL-3.0-or-later
// 起服务之前补上注册表里最新的 PATH（m6-spec 5.7、7.3 第 4 步）：服务进程继承的是托盘启动时的环境，
// 你在托盘跑着的时候装了 Git，再点"重试"，PATH 里还是没有 git，自检照样过不去。所以每次起服务之前，
// 读系统的（HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment）和你的（HKCU\Environment）Path，
// 把当前 PATH 里没有的项追加到后面，再交给服务进程。只读注册表，不写。
// - 当前 PATH 的项和顺序一律不动、不删；只追加没有的（比较时不分大小写、去掉末尾的 \、去掉头尾的空白，空项跳过）。
//   先系统的、后你的（和 Windows 登录时拼 PATH 的顺序一样）；REG_EXPAND_SZ 展开环境变量，REG_SZ 照原文。
// - 合并后超过 32767 个字符（环境变量的上限）就一项也不追加，照原样起，记日志。
// - 读失败（没有权限、类型不对、展开出错）就照原样起，记一行 tray.log，不弹窗。
// 注册表放在 IEnvironmentRegistry 后面：Windows 上是 EnvironmentRegistry.cs 的 WindowsEnvironmentRegistry（只读、写死的键和值名），
// 不编进 mono 的单测（build.sh 的 PURE 里没有它），单测用内存里的假实现。
// 只用 C# 5 语法，只引用 mscorlib，能在 mono 上测。
using System;
using System.Collections.Generic;
using System.Text;

/// <summary>读哪一份 Path：系统的（HKLM）还是你的（HKCU）。</summary>
public enum EnvScope { Machine, User }

/// <summary>
/// 只读两个写死的位置里的 Path 值：Machine 是 HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment，
/// User 是 HKCU\Environment。键或值不在时返回 RegRead.Missing（Text 是原文，不展开）；出错时抛出去，由 PathRefresh 接住。
/// </summary>
public interface IEnvironmentRegistry {
  RegRead ReadPath(EnvScope scope);
}

public static class PathRefresh {
  /// <summary>环境变量值的上限（字符数）。</summary>
  public const int MaxChars = 32767;

  /// <summary>
  /// 给服务进程的 PATH：current 加上注册表里有、current 里没有的项。没有要加的、读失败、超长时原样返回 current（可能是 null）。
  /// log 只在加了、读失败、超长时各记一行。
  /// </summary>
  public static string Compute(string current, IEnvironmentRegistry reg, Func<string, string> expand, Action<string> log) {
    List<string> lists = new List<string>();
    try {
      foreach (EnvScope scope in new EnvScope[] { EnvScope.Machine, EnvScope.User }) {
        RegRead r = reg.ReadPath(scope);
        if (r == null || r.Kind == RegKind.Missing) continue;
        if (r.Kind == RegKind.String && r.Text != null) lists.Add(r.Text);
        else if (r.Kind == RegKind.ExpandString && r.Text != null) lists.Add(expand(r.Text));
        else {
          log("注册表里" + Where(scope) + "的 Path 不是字符串（" + r.Kind + "），照原样起服务");
          return current;
        }
      }
    } catch (Exception e) {
      log("读注册表里的 Path 出错（" + e.GetType().Name + "：" + e.Message + "），照原样起服务");
      return current;
    }
    List<string> added;
    string merged = Merge(current, lists, out added);
    if (added.Count == 0) return current;
    if (merged.Length > MaxChars) {
      log("注册表里有 " + added.Count + " 项 PATH 是新加的，但补上以后有 " + merged.Length + " 个字符，超过上限 " + MaxChars + "，照原样起服务");
      return current;
    }
    log("起服务前给 PATH 补上注册表里新加的 " + added.Count + " 项：" + string.Join("；", added.ToArray()));
    return merged;
  }

  /// <summary>把 lists（每个是 ; 分隔的一串）里 current 没有的项按顺序追加到 current 后面；added 是追加的项。没有要加的时返回 current 本身。</summary>
  public static string Merge(string current, IList<string> lists, out List<string> added) {
    added = new List<string>();
    HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    if (current != null) foreach (string item in current.Split(';')) { string k = Key(item); if (k.Length > 0) seen.Add(k); }
    foreach (string list in lists) {
      if (list == null) continue;
      foreach (string item in list.Split(';')) {
        string k = Key(item);
        if (k.Length == 0 || !seen.Add(k)) continue;
        added.Add(item.Trim());
      }
    }
    if (added.Count == 0) return current;
    StringBuilder sb = new StringBuilder(current ?? "");
    if (sb.Length > 0 && sb[sb.Length - 1] != ';') sb.Append(';');
    sb.Append(string.Join(";", added.ToArray()));
    return sb.ToString();
  }

  /// <summary>比较用的键：去掉头尾的空白和末尾的 \（C:\Git\cmd\ 和 c:\git\CMD 算同一项，HashSet 不分大小写）。</summary>
  static string Key(string item) { return item.Trim().TrimEnd('\\'); }

  static string Where(EnvScope scope) { return scope == EnvScope.Machine ? "系统" : "你自己"; }
}
