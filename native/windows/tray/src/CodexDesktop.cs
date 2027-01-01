// SPDX-License-Identifier: GPL-3.0-or-later
// 只查询当前用户已注册的官方 Desktop 包；不用 PATH、注册表、外部程序或目录遍历。
// 两阶段 Win32 查询都只试一次，包数和缓冲区有上限；升级竞争或旧系统没有 API 时不提供提示。
// C# 5 / .NET Framework 4.8；离线测试注入 API，不调用本机包管理器。
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public interface ICodexDesktopPackages {
  int GetPackages(ref uint count, IntPtr[] names, ref uint chars, IntPtr buffer);
  int GetPath(string fullName, ref uint chars, StringBuilder buffer);
}

public static class CodexDesktop {
  public const string PackageFamily = "OpenAI.Codex_2p2nqsd0c76g0";
  public const string ExecutableHint = "OPENDOTS_CODEX_DESKTOP_EXE";
  public const int MaxPackages = 64, MaxNameChars = 65536, MaxPathChars = 32768;
  const int Success = 0, InsufficientBuffer = 122, MaxFullNameChars = 512;

  sealed class WindowsPackages : ICodexDesktopPackages {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int GetPackagesByPackageFamily(string family, ref uint count,
      [Out] IntPtr[] names, ref uint chars, IntPtr buffer);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern int GetPackagePathByFullName(string fullName, ref uint chars, StringBuilder buffer);

    public int GetPackages(ref uint count, IntPtr[] names, ref uint chars, IntPtr buffer) {
      return GetPackagesByPackageFamily(PackageFamily, ref count, names, ref chars, buffer);
    }
    public int GetPath(string fullName, ref uint chars, StringBuilder buffer) {
      return GetPackagePathByFullName(fullName, ref chars, buffer);
    }
  }

  // 只在 StartChild 调用，不在托盘初始化时触发本机 API。
  public static string Find(Action<string> log) {
    return Find(new WindowsPackages(), File.Exists, log);
  }

  public static string Find(ICodexDesktopPackages api, Func<string, bool> exists, Action<string> log) {
    try {
      uint count = 0, chars = 0;
      int result = api.GetPackages(ref count, null, ref chars, IntPtr.Zero);
      if (result != InsufficientBuffer || count == 0 || count > MaxPackages || chars == 0 || chars > MaxNameChars) return null;
      int countCapacity = (int)count, charCapacity = (int)chars;
      IntPtr[] names = new IntPtr[countCapacity];
      IntPtr buffer = Marshal.AllocHGlobal(charCapacity * 2);
      try {
        result = api.GetPackages(ref count, names, ref chars, buffer);
        if (result != Success || count > countCapacity || chars == 0 || chars > charCapacity) return null;
        string selected = null, selectedName = null;
        Version selectedVersion = null;
        for (int i = 0; i < (int)count; i++) {
          string name = ReadName(names[i], buffer, (int)chars);
          Version version = PackageVersion(name);
          if (version == null) continue;
          string root = ReadPath(api, name);
          if (!LocalAbsolutePath(root)) continue;
          string candidate = root.TrimEnd('\\', '/') + @"\app\resources\codex.exe";
          if (candidate.Length >= MaxPathChars || !exists(candidate)) continue;
          if (selectedVersion == null || version.CompareTo(selectedVersion) > 0 ||
              (version.Equals(selectedVersion) && StringComparer.Ordinal.Compare(name, selectedName) > 0)) {
            selected = candidate;
            selectedName = name;
            selectedVersion = version;
          }
        }
        return selected;
      } finally { Marshal.FreeHGlobal(buffer); }
    } catch (Exception e) {
      // 包不存在、Wine/旧系统缺少 DLL 或入口，以及安装状态在查询中改变，都不能挡住服务。
      if (log != null) log("读取 Codex Desktop 备用程序路径失败（" + e.GetType().Name + "），照常起服务");
      return null;
    }
  }

  // API 返回的是共享缓冲区内的指针；验证范围并限长读取，绝不追随缓冲区外的指针。
  static string ReadName(IntPtr name, IntPtr buffer, int chars) {
    long offset = name.ToInt64() - buffer.ToInt64();
    if (name == IntPtr.Zero || offset < 0 || offset >= chars * 2L || (offset & 1) != 0) return null;
    int remaining = Math.Min(chars - (int)(offset / 2), MaxFullNameChars + 1);
    string value = Marshal.PtrToStringUni(name, remaining);
    int end = value.IndexOf('\0');
    return end > 0 && end <= MaxFullNameChars ? value.Substring(0, end) : null;
  }

  static Version PackageVersion(string name) {
    if (name == null) return null;
    string[] parts = name.Split('_');
    Version version;
    if (parts.Length != 5 || parts[0] != "OpenAI.Codex" || parts[4] != "2p2nqsd0c76g0" ||
        !Version.TryParse(parts[1], out version) || version.Build < 0 || version.Revision < 0 ||
        version.Major > 65535 || version.Minor > 65535 || version.Build > 65535 || version.Revision > 65535) return null;
    return version;
  }

  static string ReadPath(ICodexDesktopPackages api, string name) {
    uint chars = 0;
    if (api.GetPath(name, ref chars, null) != InsufficientBuffer || chars < 4 || chars > MaxPathChars) return null;
    int capacity = (int)chars;
    StringBuilder buffer = new StringBuilder(capacity);
    if (api.GetPath(name, ref chars, buffer) != Success || chars == 0 || chars > capacity || buffer.Length >= capacity) return null;
    return buffer.ToString();
  }

  static bool LocalAbsolutePath(string value) {
    return value != null && value.Length >= 3 && value.Length < MaxPathChars &&
      ((value[0] >= 'A' && value[0] <= 'Z') || (value[0] >= 'a' && value[0] <= 'z')) &&
      value[1] == ':' && (value[2] == '\\' || value[2] == '/') &&
      value.IndexOf('\0') < 0 && value.IndexOf('\r') < 0 && value.IndexOf('\n') < 0;
  }
}
