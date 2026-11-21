// SPDX-License-Identifier: GPL-3.0-or-later
// 构建时用的小工具（build.sh 调，mono 上跑）：写 OpenDots.exe 的 Win32 资源文件（.res），编译时用 -win32res 嵌进去。
// 里面有：
//   RT_ICON、RT_GROUP_ICON  exe 的图标，src/IconArt.cs 画的（16～256，每次画出来一样）
//   RT_VERSION              版本信息（任务管理器的"启动应用"、文件属性里显示的名字、发布者、版本）
//   RT_MANIFEST             app.manifest（asInvoker、Windows 10/11、系统 DPI 感知）
// 用法：mono ResGen.exe --version 0.1.0 --commit <commit> --manifest app.manifest --out OpenDots.res [--ico OpenDots.ico]
// 只用 C# 5 语法，只引用 mscorlib。
using System;
using System.Collections.Generic;
using System.IO;
using System.Text;

static class ResGen {
  const int RT_ICON = 3, RT_GROUP_ICON = 14, RT_VERSION = 16, RT_MANIFEST = 24;

  static int Main(string[] argv) {
    string version = null, commit = "unknown", manifest = null, output = null, ico = null;
    for (int i = 0; i + 1 < argv.Length; i += 2) {
      switch (argv[i]) {
        case "--version": version = argv[i + 1]; break;
        case "--commit": commit = argv[i + 1]; break;
        case "--manifest": manifest = argv[i + 1]; break;
        case "--out": output = argv[i + 1]; break;
        case "--ico": ico = argv[i + 1]; break;
        default: Console.Error.WriteLine("不认识的参数：" + argv[i]); return 2;
      }
    }
    if (version == null || manifest == null || output == null) {
      Console.Error.WriteLine("用法：ResGen --version X.Y.Z --commit C --manifest app.manifest --out OpenDots.res [--ico OpenDots.ico]");
      return 2;
    }
    int[] nums = NumericVersion(version);
    if (nums == null) { Console.Error.WriteLine("版本号不对：" + version); return 2; }

    using (MemoryStream res = new MemoryStream()) {
      BinaryWriter w = new BinaryWriter(res);
      // .res 文件以一个空的条目开头
      Entry(w, 0, 0, 0, new byte[0]);

      int[] sizes = IconArt.ExeSizes;
      byte[][] images = new byte[sizes.Length][];
      for (int i = 0; i < sizes.Length; i++) {
        images[i] = IconArt.IconImage(sizes[i], IconArt.Render(sizes[i], IconBase.Normal, IconBadge.None, false));
        Entry(w, RT_ICON, i + 1, 0x1010, images[i]);
      }
      using (MemoryStream g = new MemoryStream()) {
        BinaryWriter gw = new BinaryWriter(g);
        gw.Write((short)0); gw.Write((short)1); gw.Write((short)sizes.Length);
        for (int i = 0; i < sizes.Length; i++) {
          IconArt.WriteDirEntryHead(gw, sizes[i], images[i].Length);
          gw.Write((short)(i + 1));
        }
        gw.Flush();
        Entry(w, RT_GROUP_ICON, 1, 0x1030, g.ToArray());
      }
      Entry(w, RT_VERSION, 1, 0x0030, VersionInfo(version, commit, nums));
      Entry(w, RT_MANIFEST, 1, 0x0030, File.ReadAllBytes(manifest));
      w.Flush();
      File.WriteAllBytes(output, res.ToArray());
    }
    if (ico != null) File.WriteAllBytes(ico, IconArt.Ico(IconArt.ExeSizes, IconBase.Normal, IconBadge.None, false));
    Console.WriteLine("ResGen：" + output + "（版本 " + version + "，commit " + commit + "）");
    return 0;
  }

  /// <summary>"0.1.0"、"1.2.3-beta.1" → 4 个数字（不够补 0，后缀不算）。</summary>
  public static int[] NumericVersion(string v) {
    string core = v;
    int dash = core.IndexOfAny(new char[] { '-', '+' });
    if (dash >= 0) core = core.Substring(0, dash);
    string[] parts = core.Split('.');
    if (parts.Length < 1 || parts.Length > 4) return null;
    int[] n = new int[4];
    for (int i = 0; i < parts.Length; i++) {
      int x;
      if (!int.TryParse(parts[i], out x) || x < 0 || x > 65535) return null;
      n[i] = x;
    }
    return n;
  }

  // RESOURCEHEADER：类型和名字都用序号，所以头固定 32 字节
  static void Entry(BinaryWriter w, int type, int id, int flags, byte[] data) {
    w.Write(data.Length);
    w.Write(32);
    w.Write((ushort)0xFFFF); w.Write((ushort)type);
    w.Write((ushort)0xFFFF); w.Write((ushort)id);
    w.Write(0);                 // DataVersion
    w.Write((ushort)flags);     // MemoryFlags
    w.Write((ushort)0);         // LanguageId：中性
    w.Write(0);                 // Version
    w.Write(0);                 // Characteristics
    w.Write(data);
    Pad4(w);
  }

  static void Pad4(BinaryWriter w) {
    w.Flush();
    while (w.BaseStream.Position % 4 != 0) w.Write((byte)0);
  }

  // ---------- VS_VERSIONINFO ----------

  static byte[] VersionInfo(string version, string commit, int[] n) {
    byte[] fixedInfo;
    using (MemoryStream ms = new MemoryStream()) {
      BinaryWriter w = new BinaryWriter(ms);
      w.Write(0xFEEF04BDu);                          // dwSignature
      w.Write(0x00010000u);                          // dwStrucVersion
      w.Write((uint)((n[0] << 16) | n[1]));          // dwFileVersionMS
      w.Write((uint)((n[2] << 16) | n[3]));          // dwFileVersionLS
      w.Write((uint)((n[0] << 16) | n[1]));          // dwProductVersionMS
      w.Write((uint)((n[2] << 16) | n[3]));          // dwProductVersionLS
      w.Write(0x3Fu);                                // dwFileFlagsMask
      w.Write(version.IndexOf('-') >= 0 ? 0x2u : 0u); // dwFileFlags：带后缀的是预发布版（VS_FF_PRERELEASE）
      w.Write(0x00040004u);                          // dwFileOS：VOS_NT_WINDOWS32
      w.Write(0x1u);                                 // dwFileType：VFT_APP
      w.Write(0u);                                   // dwFileSubtype
      w.Write(0u); w.Write(0u);                      // dwFileDate：不写（可复现）
      w.Flush();
      fixedInfo = ms.ToArray();
    }
    string fileVersion = n[0] + "." + n[1] + "." + n[2] + "." + n[3];
    string[][] strings = {
      new string[] { "CompanyName", "OpenDots" },
      new string[] { "FileDescription", "OpenDots" },
      new string[] { "FileVersion", fileVersion },
      new string[] { "InternalName", "OpenDots" },
      new string[] { "LegalCopyright", "Copyright (C) 2026 gao-gao-zai (GPL-3.0-or-later)" },
      new string[] { "OriginalFilename", "OpenDots.exe" },
      new string[] { "ProductName", "OpenDots" },
      new string[] { "ProductVersion", version + "+" + commit },
      new string[] { "Comments", "OpenDots 的托盘和启动器" },
    };
    List<byte[]> stringNodes = new List<byte[]>();
    foreach (string[] kv in strings) {
      byte[] val = Encoding.Unicode.GetBytes(kv[1] + "\0");
      stringNodes.Add(Node(kv[0], 1, val, kv[1].Length + 1, null));
    }
    byte[] table = Node("040904B0", 1, null, 0, stringNodes);       // 英语（美国）、Unicode
    byte[] sfi = Node("StringFileInfo", 1, null, 0, new List<byte[]> { table });
    byte[] var = Node("Translation", 0, new byte[] { 0x09, 0x04, 0xB0, 0x04 }, 4, null);
    byte[] vfi = Node("VarFileInfo", 1, null, 0, new List<byte[]> { var });
    return Node("VS_VERSION_INFO", 0, fixedInfo, fixedInfo.Length, new List<byte[]> { sfi, vfi });
  }

  // 一个版本信息块：wLength、wValueLength、wType、键（UTF-16 带结尾的 0）、对齐、值、对齐、子块
  static byte[] Node(string key, int type, byte[] value, int valueLength, List<byte[]> children) {
    using (MemoryStream ms = new MemoryStream()) {
      BinaryWriter w = new BinaryWriter(ms);
      w.Write((ushort)0);
      w.Write((ushort)valueLength);
      w.Write((ushort)type);
      w.Write(Encoding.Unicode.GetBytes(key + "\0"));
      Pad4(w);
      if (value != null) w.Write(value);
      if (children != null) {
        foreach (byte[] c in children) { Pad4(w); w.Write(c); }
      }
      w.Flush();
      byte[] b = ms.ToArray();
      b[0] = (byte)(b.Length & 0xFF);
      b[1] = (byte)(b.Length >> 8);
      return b;
    }
  }
}
