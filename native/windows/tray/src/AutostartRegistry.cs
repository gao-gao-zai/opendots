// SPDX-License-Identifier: GPL-3.0-or-later
// 真的注册表（m6-spec 6.1）：IAutostartRegistry 在 Windows 上的实现。只碰 HKCU 下两个写死的键里名叫 OpenDots 的那个值，
// 键名、值名都是下面的常量，不从外面接收（接口里没有这两个参数）。用 mscorlib 里的 Microsoft.Win32 注册表类，不起外部的命令行工具。
// 这个文件只编进 OpenDots.exe，不编进 mono 的单测（build.sh 的 PURE 里没有它）：mono 在 Linux 上会把注册表模拟写到 ~/.mono，
// 单测一律用内存里的假实现。真注册表只在 wine 冒烟里测（scratch 的 WINEPREFIX，tests/SmokeWine.cs 的 L 场景）。
// 出错（没有权限、IO）时照样抛出去，由 Autostart.Query、Autostart.Apply 接住、回 ok:false。
// 只用 C# 5 语法。
using System;
using System.IO;
using Microsoft.Win32;

sealed class WindowsAutostartRegistry : IAutostartRegistry {
  const string RunKeyPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
  const string ApprovedKeyPath = @"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
  const string ValueName = "OpenDots";

  static string PathOf(AutostartKey key) {
    switch (key) {
      case AutostartKey.Run: return RunKeyPath;
      case AutostartKey.StartupApproved: return ApprovedKeyPath;
    }
    throw new ArgumentOutOfRangeException("key");
  }

  public RegRead Read(AutostartKey key) {
    using (RegistryKey k = Registry.CurrentUser.OpenSubKey(PathOf(key), false)) {
      if (k == null) return RegRead.Missing;
      // 不展开环境变量：原样报给服务（REG_EXPAND_SZ 的展开只用来查 targetExists，在 Autostart 里做）
      object v = k.GetValue(ValueName, null, RegistryValueOptions.DoNotExpandEnvironmentNames);
      if (v == null) return RegRead.Missing;
      RegRead r = new RegRead();
      switch (k.GetValueKind(ValueName)) {
        case RegistryValueKind.String: r.Kind = RegKind.String; r.Text = v as string; break;
        case RegistryValueKind.ExpandString: r.Kind = RegKind.ExpandString; r.Text = v as string; break;
        case RegistryValueKind.Binary: r.Kind = RegKind.Binary; r.Bytes = v as byte[]; break;
        default: r.Kind = RegKind.Other; break;
      }
      if ((r.Kind == RegKind.String || r.Kind == RegKind.ExpandString) && r.Text == null) r.Kind = RegKind.Other;
      if (r.Kind == RegKind.Binary && r.Bytes == null) r.Kind = RegKind.Other;
      return r;
    }
  }

  public bool KeyExists(AutostartKey key) {
    using (RegistryKey k = Registry.CurrentUser.OpenSubKey(PathOf(key), false)) return k != null;
  }

  public void WriteRun(string command) {
    // Run 键在每个用户的配置里本来就有；万一没有就建（CreateSubKey 已有时只是打开）
    using (RegistryKey k = Registry.CurrentUser.CreateSubKey(RunKeyPath)) {
      if (k == null) throw new IOException("打不开 HKCU\\" + RunKeyPath);
      k.SetValue(ValueName, command, RegistryValueKind.String);
    }
  }

  public bool WriteApproved(byte[] data) {
    // 键不在时不建：没有这个键说明任务管理器没关过任何启动项，也就没有"重新打开"可言
    using (RegistryKey k = Registry.CurrentUser.OpenSubKey(ApprovedKeyPath, true)) {
      if (k == null) return false;
      k.SetValue(ValueName, data, RegistryValueKind.Binary);
      return true;
    }
  }

  public void Delete(AutostartKey key) {
    using (RegistryKey k = Registry.CurrentUser.OpenSubKey(PathOf(key), true)) {
      if (k == null) return;
      k.DeleteValue(ValueName, false);
    }
  }
}
