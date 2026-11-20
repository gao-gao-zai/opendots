# SPDX-License-Identifier: GPL-3.0-or-later
# 把 xwd -root 截的图（ZPixmap、24/32 位）转成 PNG，给 tests/smoke-wine.sh 用。只用标准库。
# 用法：python3 -I xwd2png.py <in.xwd> <out.png>
import struct
import sys
import zlib


def main(src, dst):
    data = open(src, "rb").read()
    h = struct.unpack(">25I", data[:100])
    header_size, version, fmt, depth, width, height = h[0], h[1], h[2], h[3], h[4], h[5]
    byte_order, bpp, bpl, ncolors = h[7], h[11], h[12], h[19]
    if version != 7 or fmt != 2 or bpp not in (24, 32):
        raise SystemExit("不支持的 xwd：version %d format %d bpp %d" % (version, fmt, bpp))
    red_mask, green_mask, blue_mask = h[14], h[15], h[16]   # h[13] 是 visual_class
    off = header_size + ncolors * 12
    step = bpp // 8
    rows = []
    for y in range(height):
        line = data[off + y * bpl: off + y * bpl + width * step]
        out = bytearray(b"\x00")
        for x in range(width):
            px = line[x * step: x * step + step]
            v = int.from_bytes(px, "little" if byte_order == 0 else "big")
            out += bytes((_chan(v, red_mask), _chan(v, green_mask), _chan(v, blue_mask)))
        rows.append(bytes(out))
    raw = b"".join(rows)

    def chunk(tag, body):
        return struct.pack(">I", len(body)) + tag + body + struct.pack(">I", zlib.crc32(tag + body) & 0xFFFFFFFF)

    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b"")
    open(dst, "wb").write(png)


def _chan(v, mask):
    if mask == 0:
        return 0
    shift = (mask & -mask).bit_length() - 1
    return ((v & mask) >> shift) & 0xFF


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
