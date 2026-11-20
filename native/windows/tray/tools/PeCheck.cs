// SPDX-License-Identifier: GPL-3.0-or-later
// 构建时用的小工具（build.sh 调，mono 上跑）：读 PE 头和资源目录，断言 OpenDots.exe 的子系统和资源对不对。
// 用法：mono PeCheck.exe <exe> [--subsystem 2] [--resources 3,14,16,24]
// 输出 machine、子系统、CLR 运行时版本、资源类型；不符合要求时以退出码 1 结束。
// 只用 C# 5 语法，只引用 mscorlib。
using System;
using System.Collections.Generic;
using System.IO;
using System.Text;

static class PeCheck {
  static int Main(string[] argv) {
    if (argv.Length < 1) { Console.Error.WriteLine("用法：PeCheck <exe> [--subsystem N] [--resources a,b,c]"); return 2; }
    string path = argv[0];
    int wantSubsystem = -1;
    List<int> wantResources = new List<int>();
    for (int i = 1; i + 1 < argv.Length; i += 2) {
      if (argv[i] == "--subsystem") wantSubsystem = int.Parse(argv[i + 1]);
      else if (argv[i] == "--resources") foreach (string s in argv[i + 1].Split(',')) wantResources.Add(int.Parse(s));
      else { Console.Error.WriteLine("不认识的参数：" + argv[i]); return 2; }
    }
    byte[] b = File.ReadAllBytes(path);
    int pe = BitConverter.ToInt32(b, 0x3C);
    if (b[pe] != 'P' || b[pe + 1] != 'E' || b[pe + 2] != 0 || b[pe + 3] != 0) { Console.Error.WriteLine("不是 PE 文件"); return 1; }
    int machine = BitConverter.ToUInt16(b, pe + 4);
    int nsec = BitConverter.ToUInt16(b, pe + 6);
    int optSize = BitConverter.ToUInt16(b, pe + 20);
    int opt = pe + 24;
    int magic = BitConverter.ToUInt16(b, opt);
    int subsystem = BitConverter.ToUInt16(b, opt + 68);
    int dd = opt + (magic == 0x10b ? 96 : 112);
    int rsrcRva = BitConverter.ToInt32(b, dd + 2 * 8);
    int clrRva = BitConverter.ToInt32(b, dd + 14 * 8);
    int sh = opt + optSize;
    int[][] secs = new int[nsec][];
    for (int i = 0; i < nsec; i++) {
      int o = sh + i * 40;
      secs[i] = new int[] { BitConverter.ToInt32(b, o + 12), Math.Max(BitConverter.ToInt32(b, o + 8), BitConverter.ToInt32(b, o + 16)), BitConverter.ToInt32(b, o + 20) };
    }
    Func<int, int> off = delegate(int rva) {
      foreach (int[] s in secs) if (rva >= s[0] && rva < s[0] + s[1]) return rva - s[0] + s[2];
      return -1;
    };

    string runtime = null;
    if (clrRva != 0) {
      int c = off(clrRva);
      int md = off(BitConverter.ToInt32(b, c + 8));
      int vlen = BitConverter.ToInt32(b, md + 12);
      runtime = Encoding.ASCII.GetString(b, md + 16, vlen).TrimEnd('\0');
    }

    List<int> types = new List<int>();
    Dictionary<int, int> counts = new Dictionary<int, int>();
    if (rsrcRva != 0) {
      int root = off(rsrcRva);
      int named = BitConverter.ToUInt16(b, root + 12), ids = BitConverter.ToUInt16(b, root + 14);
      for (int i = 0; i < named + ids; i++) {
        int e = root + 16 + i * 8;
        uint name = BitConverter.ToUInt32(b, e);
        uint data = BitConverter.ToUInt32(b, e + 4);
        if ((name & 0x80000000) != 0) continue;   // 按名字的类型不看
        int t = (int)name;
        types.Add(t);
        int n = 0;
        if ((data & 0x80000000) != 0) {
          int sub = root + (int)(data & 0x7FFFFFFF);
          n = BitConverter.ToUInt16(b, sub + 12) + BitConverter.ToUInt16(b, sub + 14);
        }
        counts[t] = n;
      }
    }

    StringBuilder sb = new StringBuilder();
    sb.Append(Path.GetFileName(path)).Append("：machine 0x").Append(machine.ToString("x")).Append("，")
      .Append(magic == 0x20b ? "PE32+" : "PE32").Append("，子系统 ").Append(subsystem)
      .Append(subsystem == 2 ? "（WINDOWS_GUI）" : subsystem == 3 ? "（WINDOWS_CUI）" : "")
      .Append("，运行时 ").Append(runtime ?? "（不是 .NET）").Append("，资源类型");
    foreach (int t in types) sb.Append(" ").Append(t).Append("×").Append(counts[t]);
    Console.WriteLine(sb.ToString());

    int bad = 0;
    if (wantSubsystem >= 0 && subsystem != wantSubsystem) { Console.Error.WriteLine("子系统应为 " + wantSubsystem + "，实际是 " + subsystem); bad++; }
    foreach (int t in wantResources) if (!types.Contains(t)) { Console.Error.WriteLine("缺资源类型 " + t); bad++; }
    return bad == 0 ? 0 : 1;
  }
}
