// SPDX-License-Identifier: GPL-3.0-or-later
// 托盘图标（m6-spec 5.5）：程序自己画，不用外来的图片，许可证干净、每次画出来一模一样（可复现）。
// 不用 GDI+：自己按几何形状做 4×4 超采样，算出每个像素的覆盖率。这样同一份代码既在构建时写 exe 的图标（tools/ResGen.cs），
// 又在运行时画各个状态的托盘图标，还能在 mono 上测。
// 图案：2×2 的四个点，左上那个是空心的（"open dot"）。状态角标在右下（暂停、锁、问号、红叉），有待处理时右上加红点。
// 灰色的那一种跟随任务栏的深浅色（dark 为 true 时用浅一点的灰）。
// 只用 C# 5 语法，引用 mscorlib 和 System（PNG 用 System.IO.Compression.DeflateStream）。
using System;
using System.IO;

public static class IconArt {
  /// <summary>托盘图标画这几种尺寸（第 5.5 节：16、20、24、32 对应 100%、125%、150%、200% 缩放）。</summary>
  public static readonly int[] TraySizes = { 16, 20, 24, 32 };
  /// <summary>exe 的图标多画几种（资源管理器的各种视图）。</summary>
  // 256 像素那张写成 PNG（见 IconImage），资源管理器的大图标、超大图标视图用它；不压缩的话一张就是 260 KB。
  public static readonly int[] ExeSizes = { 16, 20, 24, 32, 40, 48, 64, 256 };

  const uint Blue = 0xFF2F6FEB;
  const uint GrayLight = 0xFF767676;    // 浅色任务栏上的灰
  const uint GrayDark = 0xFFAAAAAA;     // 深色任务栏上的灰
  const uint ErrorDots = 0xFFE06666;
  const uint Red = 0xFFD32F2F;
  const uint PendingRed = 0xFFE53935;
  const uint Amber = 0xFFE39B0B;
  const uint Slate = 0xFF546E7A;
  const uint Orange = 0xFFF57C00;
  const uint White = 0xFFFFFFFF;

  delegate bool Shape(double x, double y);

  sealed class Canvas {
    readonly int size;
    // 预乘了 alpha 的 RGBA，0～1
    readonly double[] r, g, b, a;
    public Canvas(int size) {
      this.size = size;
      int n = size * size;
      r = new double[n]; g = new double[n]; b = new double[n]; a = new double[n];
    }

    // 4×4 超采样：每个像素取 16 个点，坐标按 0～1 的单位方形（乘 size 是像素）
    double Coverage(Shape s, int px, int py) {
      int hit = 0;
      for (int j = 0; j < 4; j++) {
        for (int i = 0; i < 4; i++) {
          double x = (px + (i + 0.5) / 4.0) / size;
          double y = (py + (j + 0.5) / 4.0) / size;
          if (s(x, y)) hit++;
        }
      }
      return hit / 16.0;
    }

    public void Paint(Shape s, uint argb) {
      double sa = ((argb >> 24) & 0xFF) / 255.0;
      double sr = ((argb >> 16) & 0xFF) / 255.0 * sa, sg = ((argb >> 8) & 0xFF) / 255.0 * sa, sb = (argb & 0xFF) / 255.0 * sa;
      for (int py = 0; py < size; py++) {
        for (int px = 0; px < size; px++) {
          double c = Coverage(s, px, py);
          if (c == 0) continue;
          int k = py * size + px;
          double keep = 1 - sa * c;
          r[k] = sr * c + r[k] * keep;
          g[k] = sg * c + g[k] * keep;
          b[k] = sb * c + b[k] * keep;
          a[k] = sa * c + a[k] * keep;
        }
      }
    }

    // 挖掉：角标周围留一圈透明，和底下的点分开
    public void Clear(Shape s) {
      for (int py = 0; py < size; py++) {
        for (int px = 0; px < size; px++) {
          double c = Coverage(s, px, py);
          if (c == 0) continue;
          int k = py * size + px;
          double keep = 1 - c;
          r[k] *= keep; g[k] *= keep; b[k] *= keep; a[k] *= keep;
        }
      }
    }

    /// <summary>不预乘的 ARGB，行从上到下。</summary>
    public uint[] ToArgb() {
      uint[] o = new uint[size * size];
      for (int k = 0; k < o.Length; k++) {
        double al = a[k];
        if (al <= 0) { o[k] = 0; continue; }
        uint A = To8(al), R = To8(r[k] / al), G = To8(g[k] / al), B = To8(b[k] / al);
        o[k] = (A << 24) | (R << 16) | (G << 8) | B;
      }
      return o;
    }

    static uint To8(double v) {
      int i = (int)Math.Round(v * 255.0, MidpointRounding.AwayFromZero);
      if (i < 0) i = 0;
      if (i > 255) i = 255;
      return (uint)i;
    }
  }

  // ---------- 形状（单位方形里的坐标） ----------

  static Shape Circle(double cx, double cy, double rad) {
    return delegate(double x, double y) { double dx = x - cx, dy = y - cy; return dx * dx + dy * dy <= rad * rad; };
  }

  static Shape Ring(double cx, double cy, double rOut, double rIn) {
    return delegate(double x, double y) {
      double dx = x - cx, dy = y - cy, d = dx * dx + dy * dy;
      return d <= rOut * rOut && d >= rIn * rIn;
    };
  }

  static Shape Rect(double x0, double y0, double x1, double y1) {
    return delegate(double x, double y) { return x >= x0 && x <= x1 && y >= y0 && y <= y1; };
  }

  // 线段加粗（两端是圆头）
  static Shape Capsule(double x0, double y0, double x1, double y1, double halfWidth) {
    return delegate(double x, double y) {
      double vx = x1 - x0, vy = y1 - y0, wx = x - x0, wy = y - y0;
      double t = (wx * vx + wy * vy) / (vx * vx + vy * vy);
      if (t < 0) t = 0; else if (t > 1) t = 1;
      double dx = x - (x0 + t * vx), dy = y - (y0 + t * vy);
      return dx * dx + dy * dy <= halfWidth * halfWidth;
    };
  }

  static Shape Union(params Shape[] shapes) {
    return delegate(double x, double y) {
      foreach (Shape s in shapes) if (s(x, y)) return true;
      return false;
    };
  }

  static Shape Where(Shape s, Shape keep) {
    return delegate(double x, double y) { return s(x, y) && keep(x, y); };
  }

  // ---------- 图案 ----------

  const double DotA = 0.27, DotB = 0.73, DotR = 0.19, HoleR = 0.095;
  const double BadgeX = 0.72, BadgeY = 0.72, BadgeR = 0.28;
  const double PendX = 0.80, PendY = 0.20, PendR = 0.17;

  /// <summary>画一个图标，返回不预乘的 ARGB（行从上到下）。</summary>
  public static uint[] Render(int size, IconBase kind, IconBadge badge, bool darkTaskbar) {
    if (size < 8 || size > 256) throw new ArgumentOutOfRangeException("size");
    Canvas c = new Canvas(size);
    uint dot = kind == IconBase.Normal ? Blue : kind == IconBase.Error ? ErrorDots : (darkTaskbar ? GrayDark : GrayLight);
    double px = 1.0 / size;   // 一个像素在单位方形里的宽度

    c.Paint(Ring(DotA, DotA, DotR, HoleR), dot);
    c.Paint(Circle(DotB, DotA, DotR), dot);
    c.Paint(Circle(DotA, DotB, DotR), dot);
    c.Paint(Circle(DotB, DotB, DotR), dot);

    if (badge == IconBadge.Pending) {
      c.Clear(Circle(PendX, PendY, PendR + Math.Max(px, 0.04)));
      c.Paint(Circle(PendX, PendY, PendR), PendingRed);
    } else if (badge != IconBadge.None) {
      double bx = BadgeX, by = BadgeY, R = BadgeR;
      c.Clear(Circle(bx, by, R + Math.Max(px, 0.04)));
      uint bg = badge == IconBadge.Paused ? Amber : badge == IconBadge.Locked ? Slate : badge == IconBadge.Question ? Orange : Red;
      c.Paint(Circle(bx, by, R), bg);
      c.Paint(Glyph(badge, bx, by, R), White);
    }
    return c.ToArgb();
  }

  static Shape Glyph(IconBadge badge, double bx, double by, double R) {
    switch (badge) {
      case IconBadge.Paused:
        return Union(Rect(bx - 0.42 * R, by - 0.45 * R, bx - 0.12 * R, by + 0.45 * R),
                     Rect(bx + 0.12 * R, by - 0.45 * R, bx + 0.42 * R, by + 0.45 * R));
      case IconBadge.Cross:
        return Union(Capsule(bx - 0.40 * R, by - 0.40 * R, bx + 0.40 * R, by + 0.40 * R, 0.15 * R),
                     Capsule(bx - 0.40 * R, by + 0.40 * R, bx + 0.40 * R, by - 0.40 * R, 0.15 * R));
      case IconBadge.Locked: {
        double cy = by - 0.12 * R;
        Shape shackleTop = Where(Ring(bx, cy, 0.34 * R, 0.17 * R), delegate(double x, double y) { return y <= cy; });
        Shape legs = Union(Rect(bx - 0.34 * R, cy, bx - 0.17 * R, by), Rect(bx + 0.17 * R, cy, bx + 0.34 * R, by));
        Shape body = Rect(bx - 0.48 * R, by - 0.06 * R, bx + 0.48 * R, by + 0.52 * R);
        return Union(shackleTop, legs, body);
      }
      case IconBadge.Question: {
        double acx = bx, acy = by - 0.22 * R;
        Shape arc = Where(Ring(acx, acy, 0.38 * R, 0.17 * R), delegate(double x, double y) { return y <= acy || x >= acx; });
        Shape stem = Rect(bx - 0.10 * R, acy + 0.17 * R, bx + 0.10 * R, by + 0.24 * R);
        Shape dot = Circle(bx, by + 0.47 * R, 0.12 * R);
        return Union(arc, stem, dot);
      }
    }
    return delegate(double x, double y) { return false; };
  }

  // ---------- 编码 ----------

  /// <summary>
  /// 一张图在 .ico 和 RT_ICON 资源里的样子：BITMAPINFOHEADER（高度写两倍）、32 位 BGRA（从下往上）、1 位的 AND 掩码。
  /// 256 像素的写成 PNG（Vista 起支持；不压缩一张就是 260 KB），别的写成 BMP。
  /// </summary>
  public static byte[] IconImage(int size, uint[] argb) {
    if (size >= PngFromSize) return Png(size, argb);
    int maskStride = ((size + 31) / 32) * 4;
    int xorBytes = size * size * 4, andBytes = maskStride * size;
    using (MemoryStream ms = new MemoryStream(40 + xorBytes + andBytes)) {
      BinaryWriter w = new BinaryWriter(ms);
      w.Write(40); w.Write(size); w.Write(size * 2); w.Write((short)1); w.Write((short)32);
      w.Write(0); w.Write(xorBytes + andBytes); w.Write(0); w.Write(0); w.Write(0); w.Write(0);
      for (int y = size - 1; y >= 0; y--) {
        for (int x = 0; x < size; x++) {
          uint p = argb[y * size + x];
          w.Write((byte)(p & 0xFF)); w.Write((byte)((p >> 8) & 0xFF)); w.Write((byte)((p >> 16) & 0xFF)); w.Write((byte)(p >> 24));
        }
      }
      for (int y = size - 1; y >= 0; y--) {
        byte[] row = new byte[maskStride];
        for (int x = 0; x < size; x++) {
          if ((argb[y * size + x] >> 24) == 0) row[x >> 3] |= (byte)(0x80 >> (x & 7));
        }
        w.Write(row);
      }
      w.Flush();
      return ms.ToArray();
    }
  }

  /// <summary>一个完整的 .ico 文件（ICONDIR 加每张图）。</summary>
  public static byte[] Ico(int[] sizes, IconBase kind, IconBadge badge, bool darkTaskbar) {
    byte[][] images = new byte[sizes.Length][];
    for (int i = 0; i < sizes.Length; i++) images[i] = IconImage(sizes[i], Render(sizes[i], kind, badge, darkTaskbar));
    using (MemoryStream ms = new MemoryStream()) {
      BinaryWriter w = new BinaryWriter(ms);
      w.Write((short)0); w.Write((short)1); w.Write((short)sizes.Length);
      int offset = 6 + 16 * sizes.Length;
      for (int i = 0; i < sizes.Length; i++) {
        WriteDirEntryHead(w, sizes[i], images[i].Length);
        w.Write(offset);
        offset += images[i].Length;
      }
      foreach (byte[] img in images) w.Write(img);
      w.Flush();
      return ms.ToArray();
    }
  }

  /// <summary>ICONDIRENTRY 和 GRPICONDIRENTRY 共有的前 12 个字节。</summary>
  public static void WriteDirEntryHead(BinaryWriter w, int size, int bytes) {
    w.Write((byte)(size >= 256 ? 0 : size)); w.Write((byte)(size >= 256 ? 0 : size));
    w.Write((byte)0); w.Write((byte)0); w.Write((short)1); w.Write((short)32); w.Write(bytes);
  }

  // ---------- PNG（只给 256 像素那张用） ----------

  /// <summary>从这个尺寸起写成 PNG。</summary>
  public const int PngFromSize = 256;

  /// <summary>
  /// RGBA 8 位、不隔行的 PNG。每行的过滤方式是 0（None），zlib 流用 DeflateStream（System.dll）压，前后补 zlib 头和 Adler-32。
  /// 同一个运行时、同样的输入写出来的字节一样。
  /// </summary>
  public static byte[] Png(int size, uint[] argb) {
    byte[] raw = new byte[size * (1 + size * 4)];
    int k = 0;
    for (int y = 0; y < size; y++) {
      raw[k++] = 0;
      for (int x = 0; x < size; x++) {
        uint p = argb[y * size + x];
        raw[k++] = (byte)((p >> 16) & 0xFF); raw[k++] = (byte)((p >> 8) & 0xFF); raw[k++] = (byte)(p & 0xFF); raw[k++] = (byte)(p >> 24);
      }
    }
    byte[] deflated;
    using (MemoryStream ms = new MemoryStream()) {
      using (System.IO.Compression.DeflateStream z = new System.IO.Compression.DeflateStream(ms, System.IO.Compression.CompressionLevel.Optimal, true)) {
        z.Write(raw, 0, raw.Length);
      }
      deflated = ms.ToArray();
    }
    using (MemoryStream zlib = new MemoryStream()) {
      zlib.WriteByte(0x78); zlib.WriteByte(0xDA);
      zlib.Write(deflated, 0, deflated.Length);
      WriteBE(zlib, Adler32(raw));
      using (MemoryStream png = new MemoryStream()) {
        png.Write(new byte[] { 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A }, 0, 8);
        using (MemoryStream ihdr = new MemoryStream()) {
          WriteBE(ihdr, (uint)size); WriteBE(ihdr, (uint)size);
          ihdr.WriteByte(8); ihdr.WriteByte(6); ihdr.WriteByte(0); ihdr.WriteByte(0); ihdr.WriteByte(0);
          Chunk(png, "IHDR", ihdr.ToArray());
        }
        Chunk(png, "IDAT", zlib.ToArray());
        Chunk(png, "IEND", new byte[0]);
        return png.ToArray();
      }
    }
  }

  static void Chunk(Stream s, string type, byte[] data) {
    WriteBE(s, (uint)data.Length);
    byte[] t = System.Text.Encoding.ASCII.GetBytes(type);
    s.Write(t, 0, 4);
    s.Write(data, 0, data.Length);
    uint crc = Crc32(Crc32(0xFFFFFFFF, t), data) ^ 0xFFFFFFFF;
    WriteBE(s, crc);
  }

  static void WriteBE(Stream s, uint v) {
    s.WriteByte((byte)(v >> 24)); s.WriteByte((byte)(v >> 16)); s.WriteByte((byte)(v >> 8)); s.WriteByte((byte)v);
  }

  static uint[] crcTable;

  /// <summary>PNG 的 CRC-32（多项式 0xEDB88320），c 是上一段的中间值（第一段传 0xFFFFFFFF，最后异或 0xFFFFFFFF）。</summary>
  public static uint Crc32(uint c, byte[] data) {
    if (crcTable == null) {
      uint[] t = new uint[256];
      for (uint n = 0; n < 256; n++) {
        uint v = n;
        for (int i = 0; i < 8; i++) v = (v & 1) != 0 ? 0xEDB88320 ^ (v >> 1) : v >> 1;
        t[n] = v;
      }
      crcTable = t;
    }
    foreach (byte b in data) c = crcTable[(c ^ b) & 0xFF] ^ (c >> 8);
    return c;
  }

  static uint Adler32(byte[] data) {
    uint a = 1, b = 0;
    foreach (byte x in data) { a = (a + x) % 65521; b = (b + a) % 65521; }
    return (b << 16) | a;
  }
}
