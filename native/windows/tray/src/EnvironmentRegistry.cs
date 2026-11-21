// SPDX-License-Identifier: GPL-3.0-or-later
// 真的注册表（m6-spec 5.7）：IEnvironmentRegistry 在 Windows 上的实现，起服务之前读最新的 Path（PathRefresh.cs）。
// 只读：只读打开两个写死的键，只读名叫 Path 的值，键名、值名都是下面的常量，不从外面接收。不写、不建、不删。
// 和 AutostartRegistry.cs 一样只编进 OpenDots.exe，不编进 mono 的单测（build.sh 的 PURE 里没有它）。
// 出错（没有权限等）时照样抛出去，由 PathRefresh.Compute 接住、照原样起服务。
// 只用 C# 5 语法。
using System;
using Microsoft.Win32;

sealed class WindowsEnvironmentRegistry : IEnvironmentRegistry {
  const string MachineKeyPath = @"SYSTEM\CurrentControlSet\Control\Session Manager\Environment";
  const string UserKeyPath = "Environment";
  const string ValueName = "Path";

  public RegRead ReadPath(EnvScope scope) {
    RegistryKey root = scope == EnvScope.Machine ? Registry.LocalMachine : Registry.CurrentUser;
    string path = scope == EnvScope.Machine ? MachineKeyPath : UserKeyPath;
    using (RegistryKey k = root.OpenSubKey(path, false)) {
      if (k == null) return RegRead.Missing;
      // 不展开：REG_EXPAND_SZ 由 PathRefresh 用 Environment.ExpandEnvironmentVariables 展开
      object v = k.GetValue(ValueName, null, RegistryValueOptions.DoNotExpandEnvironmentNames);
      if (v == null) return RegRead.Missing;
      RegRead r = new RegRead();
      switch (k.GetValueKind(ValueName)) {
        case RegistryValueKind.String: r.Kind = RegKind.String; r.Text = v as string; break;
        case RegistryValueKind.ExpandString: r.Kind = RegKind.ExpandString; r.Text = v as string; break;
        default: r.Kind = RegKind.Other; break;
      }
      if (r.Text == null) r.Kind = RegKind.Other;
      return r;
    }
  }
}
