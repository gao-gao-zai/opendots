// SPDX-License-Identifier: GPL-3.0-or-later
// read_file 的流式读取（m2-spec 4.3 第 3 条"二进制文件""流式读、按字节截断"）。
// 一块一块读、边解码边切行，从不把整个文件读进内存：每次最多 2000 行或 6 万字；为了跳到 offset 扫过 64 MB 还没到就停下。
// 一行特别长（压缩过的 JS、几 GB 的单行文件）时，凑够字数就截断这一行，不会接着读到行尾。
import type { FileHandle } from "node:fs/promises";
import { PemTracker, SECRET_PLACEHOLDER } from "./scan.ts";

export interface ReadLimits {
  maxLines: number;
  maxChars: number;
  /** 为了跳到 offset 最多扫多少字节。 */
  skipMaxBytes: number;
  /** 前多少字节里有 NUL 就算二进制。 */
  sniffBytes: number;
}

export const DEFAULT_READ_LIMITS: ReadLimits = { maxLines: 2000, maxChars: 60_000, skipMaxBytes: 64 * 1024 * 1024, sniffBytes: 8192 };

const CHUNK = 64 * 1024;
/** 跳过的行只留开头这么多字符，用来认私钥块的标记。 */
const HEAD_CHARS = 200;
/**
 * 太长被截断的那一行，末尾再去掉这么多字：截断处正好落在一个令牌或已知密钥值中间时，露出来的前半截
 * 内容扫描和 createRedactor 都认不出（只认完整的值），去掉一段就不会把前半截交给模型。
 */
export const CUT_TAIL_CHARS = 512;

export type ReadPage =
  | { kind: "binary"; size: number }
  | { kind: "too_large"; size: number; scannedBytes: number }
  | {
      kind: "text";
      size: number;
      /** 带行号的文字（`行号\t内容`）。私钥块已换成占位符。 */
      text: string;
      from: number;
      /** 最后一行的行号；一行都没有时为 from - 1。 */
      to: number;
      /** 还有后续时下一次的 offset，读完了为 null。 */
      nextOffset: number | null;
      /** 最后一行太长被截断了。 */
      lineCut: boolean;
      /** offset 超出了文件的行数。 */
      pastEnd: boolean;
      totalLines: number | null;
    };

export function isBinary(buf: Uint8Array, n: number, sniff: number): boolean {
  const end = Math.min(n, sniff);
  for (let i = 0; i < end; i++) if (buf[i] === 0) return true;
  return false;
}

/** 从第 offset 行（从 1 开始）读最多 limit 行。fh 由调用方打开和关闭。 */
export async function readFilePage(
  fh: FileHandle,
  size: number,
  offset: number,
  limit: number,
  limits: ReadLimits,
  signal: AbortSignal,
): Promise<ReadPage> {
  const maxLines = Math.max(1, Math.min(limit, limits.maxLines));
  // 每块不超过跳读上限，免得一块就读过了上限才发现
  const chunk = Math.min(CHUNK, Math.max(1024, limits.skipMaxBytes));
  const buf = Buffer.allocUnsafe(chunk);
  const dec = new TextDecoder("utf-8");
  const pem = new PemTracker();
  const out: string[] = [];
  let chars = 0;
  let lineNo = 1;
  let head = "";
  let cur = "";
  let pending = false; // 上一个换行之后还有字符
  let cut = false;
  let bytes = 0;
  let first = true;
  let done = false;
  let nextOffset: number | null = null;
  let startedInsideKey = false;
  let leftover = false; // 读满时这一块里还剩没处理的字符

  const finishLine = (): void => {
    if (lineNo < offset) {
      pem.feed(head);
    } else {
      if (lineNo === offset && pem.insideKey) startedInsideKey = true;
      const line = cur.endsWith("\r") ? cur.slice(0, -1) : cur;
      const st = pem.feed(line);
      if (startedInsideKey && out.length === 0 && st === "inside") {
        out.push(`${lineNo}\t${SECRET_PLACEHOLDER}（这一段在私钥块里）`);
      } else if (st === "normal") {
        const shown = cut ? line.slice(0, Math.max(0, line.length - CUT_TAIL_CHARS)) : line;
        out.push(`${lineNo}\t${shown}${cut ? "…（这一行太长，已截断）" : ""}`);
        chars += shown.length + 1;
      } else if (st === "begin") {
        out.push(`${lineNo}\t${SECRET_PLACEHOLDER}`);
      }
    }
    lineNo++;
    head = "";
    cur = "";
    pending = false;
    if (lineNo > offset && (lineNo - offset >= maxLines || chars >= limits.maxChars || cut)) {
      done = true;
      nextOffset = lineNo;
    }
  };

  const consume = (text: string): void => {
    let i = 0;
    while (!done && i <= text.length) {
      const nl = text.indexOf("\n", i);
      const end = nl < 0 ? text.length : nl;
      if (end > i) {
        pending = true;
        if (lineNo < offset) {
          if (head.length < HEAD_CHARS) head += text.slice(i, Math.min(end, i + HEAD_CHARS - head.length));
        } else {
          const room = limits.maxChars - chars - cur.length;
          if (end - i > room) {
            cur += text.slice(i, i + Math.max(0, room));
            cut = true;
          } else cur += text.slice(i, end);
        }
      }
      if (cut) {
        finishLine();
        return;
      }
      if (nl < 0) return;
      finishLine();
      i = nl + 1;
      if (done) leftover = i < text.length;
    }
  };

  while (!done) {
    if (signal.aborted) throw signal.reason ?? new Error("已停止");
    const { bytesRead } = await fh.read(buf, 0, chunk, null);
    if (first) {
      first = false;
      if (bytesRead > 0 && isBinary(buf, bytesRead, limits.sniffBytes)) return { kind: "binary", size };
    }
    if (bytesRead === 0) {
      consume(dec.decode());
      if (!done && pending) finishLine();
      break;
    }
    bytes += bytesRead;
    consume(dec.decode(buf.subarray(0, bytesRead), { stream: true }));
    if (!done && lineNo < offset && bytes > limits.skipMaxBytes) return { kind: "too_large", size, scannedBytes: bytes };
  }
  // 读满时正好也读到了文件末尾（最后一行带换行），就不再提示接着读
  if (done && nextOffset !== null && !cut && !leftover) {
    const rest = await fh.read(buf, 0, 1, null);
    if (rest.bytesRead === 0) nextOffset = null;
  }
  const pastEnd = lineNo <= offset && out.length === 0;
  return {
    kind: "text",
    size,
    text: out.join("\n"),
    from: offset,
    to: Math.max(offset - 1, (nextOffset ?? lineNo) - 1),
    nextOffset,
    lineCut: cut,
    pastEnd,
    totalLines: nextOffset === null ? lineNo - 1 : null,
  };
}
