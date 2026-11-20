// SPDX-License-Identifier: GPL-3.0-or-later
// 附带的官方 Node：下载和校验（m6-spec 3.2 第 2 步，第 13 节第 7 条）。这一段是供应链，集成者逐行看。
//
// 信任从哪来：
//   - 平时构建只信 scripts/package/node.json 里钉住的 SHA-256。node.json 是人在换 Node 版本时跑 pin-node.ts 写的：
//     那时用 nodejs/release-keys 的 keyring 跑 gpgv 验 SHASUMS256.txt 的分离签名（.sig），再从验过的文件里取哈希。
//   - 平时构建不验签、不读 SHASUMS256.txt，只拿下载到的文件和钉住的哈希比。
//
// 规矩（每一条都有单测）：
//   1. 缓存里已有的文件也要重新算哈希；不对就停，不自动删、不重新下（可能是被改过，留给人看），提示人确认后手动删掉。
//   2. 下载先写到同目录的 .part，边写边算哈希；全部写完、大小和 Content-Length 对得上（有这个头时）、大小不是 0、
//      哈希对得上，才改名成正式文件名。任何一步不对就删掉 .part 并停。所以缓存目录里的正式文件名一定是校验过一次的。
//   3. HTTP 状态不是 2xx、没有响应体、下载中断（流出错）都停，不重试、不换地址。
//   4. 不许联网（--offline，fetch 为 null）时缓存里没有就停。
//
// 下载用注入的 fetch（默认 globalThis.fetch），单测用假的 fetch 覆盖：哈希不对、文件缺失、大小为 0、下载中断。
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

/** 出包的目标平台（m6-spec 2.1、2.3）。 */
export type Target = "win-x64" | "linux-x64";

/** node.json 里每个目标对应的键，也是官方文件名 `node-v<版本>-<键>` 的后半段。 */
export const NODE_ARCHIVE_KEY: Record<Target, string> = {
  "win-x64": "win-x64.zip",
  "linux-x64": "linux-x64.tar.xz",
};

/** scripts/package/node.json 的内容。 */
export interface NodePin {
  version: string;
  /** 签 SHASUMS256.txt 的人（pin-node.ts 记下来给人看，构建不用）。 */
  signer?: string;
  /** 键是 NODE_ARCHIVE_KEY 的值，值是小写十六进制的 SHA-256。 */
  files: Record<string, string>;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;
const NODE_VERSION = /^\d+\.\d+\.\d+$/;

/** 解析并校验 node.json。格式不对就抛错（构建停）。 */
export function parseNodePin(json: unknown): NodePin {
  if (typeof json !== "object" || json === null) throw new Error("node.json 不是对象");
  const o = json as Record<string, unknown>;
  if (typeof o.version !== "string" || !NODE_VERSION.test(o.version)) throw new Error(`node.json 的 version 不对：${String(o.version)}`);
  if (typeof o.files !== "object" || o.files === null) throw new Error("node.json 没有 files");
  const files: Record<string, string> = {};
  for (const [k, v] of Object.entries(o.files as Record<string, unknown>)) {
    if (typeof v !== "string" || !SHA256_HEX.test(v)) throw new Error(`node.json 里 ${k} 的哈希不是 64 位小写十六进制：${String(v)}`);
    files[k] = v;
  }
  const pin: NodePin = { version: o.version, files };
  if (typeof o.signer === "string") pin.signer = o.signer;
  return pin;
}

/** 官方文件名，比如 node-v26.13.1-win-x64.zip。 */
export function nodeArchiveName(version: string, target: Target): string {
  return `node-v${version}-${NODE_ARCHIVE_KEY[target]}`;
}

/** 官方下载地址（只用 nodejs.org/dist，不换镜像）。 */
export function nodeDistUrl(version: string, file: string): string {
  return `https://nodejs.org/dist/v${version}/${file}`;
}

/** 缓存里这个文件的位置：<cacheDir>/node-v<版本>/<文件名>。 */
export function nodeCachePath(cacheDir: string, version: string, file: string): string {
  return join(cacheDir, `node-v${version}`, file);
}

/** 一个文件的大小和 SHA-256。 */
export interface Digest {
  size: number;
  sha256: string;
}

/** 读整个文件算 SHA-256（流式，不整个读进内存）。 */
export async function digestFile(path: string): Promise<Digest> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) {
    hash.update(chunk);
    size += chunk.length;
  }
  return { size, sha256: hash.digest("hex") };
}

/** 比对实际的和钉住的：返回出错说明，对得上返回 null。大小为 0 单独报（多半是下载失败留下的空文件）。 */
export function checkDigest(file: string, actual: Digest, expectedSha256: string): string | null {
  if (actual.size === 0) return `${file} 的大小是 0`;
  if (actual.sha256 !== expectedSha256) return `${file} 的 SHA-256 不对：期望 ${expectedSha256}，实际 ${actual.sha256}（${actual.size} 字节）`;
  return null;
}

/** 注入的 fetch：只用到状态、Content-Length 和响应体。 */
export type FetchLike = (url: string) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  body: ReadableStream<Uint8Array> | null;
}>;

export interface EnsureNodeOptions {
  pin: NodePin;
  target: Target;
  /** release/.cache。 */
  cacheDir: string;
  /** null = 不许联网（--offline）。 */
  fetch: FetchLike | null;
  log?: (line: string) => void;
}

/**
 * 保证缓存里有校验过的官方 Node 压缩包，返回它的路径。规则见文件头。
 * 抛出的错误都以"Node 校验失败："或"Node 下载失败："开头，构建脚本原样打出来并以非 0 退出。
 */
export async function ensureNodeArchive(opts: EnsureNodeOptions): Promise<string> {
  const { pin, target, cacheDir } = opts;
  const log = opts.log ?? (() => {});
  const key = NODE_ARCHIVE_KEY[target];
  const expected = pin.files[key];
  if (expected === undefined) throw new Error(`Node 校验失败：node.json 里没有 ${key} 的哈希`);
  if (!SHA256_HEX.test(expected)) throw new Error(`Node 校验失败：node.json 里 ${key} 的哈希格式不对`);
  const file = nodeArchiveName(pin.version, target);
  const dest = nodeCachePath(cacheDir, pin.version, file);

  // 规矩 1：缓存里有就重新算，不对就停（不删、不重下）。
  if (await exists(dest)) {
    const problem = checkDigest(file, await digestFile(dest), expected);
    if (problem !== null) {
      throw new Error(`Node 校验失败：缓存里的 ${problem}。可能被改过或者是旧的残留；确认后手动删掉 ${dest} 再构建。`);
    }
    log(`Node：用缓存里的 ${file}（SHA-256 对得上）`);
    return dest;
  }

  // 规矩 4：不许联网。
  if (opts.fetch === null) throw new Error(`Node 下载失败：缓存里没有 ${dest}，又不许联网（--offline）`);

  // 规矩 2、3：下载到 .part，边写边算，全对了才改名。
  const url = nodeDistUrl(pin.version, file);
  const part = `${dest}.part`;
  await mkdir(dirname(dest), { recursive: true });
  await rm(part, { force: true });
  log(`Node：下载 ${url}`);
  let got: Digest;
  try {
    got = await downloadTo(opts.fetch, url, part);
  } catch (err) {
    await rm(part, { force: true });
    throw new Error(`Node 下载失败：${url}：${err instanceof Error ? err.message : String(err)}`);
  }
  const problem = checkDigest(file, got, expected);
  if (problem !== null) {
    await rm(part, { force: true });
    throw new Error(`Node 校验失败：下载的 ${problem}。没有放进缓存。`);
  }
  await rename(part, dest);
  log(`Node：${file} 下载完成，SHA-256 对得上（${got.size} 字节）`);
  return dest;
}

/** 把 url 的响应体写到 path，同时算大小和哈希。状态不对、没有响应体、流中断、长度和 Content-Length 不符都抛错。 */
export async function downloadTo(fetch: FetchLike, url: string, path: string): Promise<Digest> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (res.body === null) throw new Error("响应没有内容");
  const declared = res.headers.get("content-length");
  const hash = createHash("sha256");
  let size = 0;
  const tap = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      hash.update(chunk);
      size += chunk.length;
      cb(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream<Uint8Array>), tap, createWriteStream(path));
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) !== size) {
    throw new Error(`下载中断：Content-Length 是 ${declared}，只收到 ${size} 字节`);
  }
  return { size, sha256: hash.digest("hex") };
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

// ---------- 钉版本时用（pin-node.ts），平时构建不用 ----------

/**
 * 解析 SHASUMS256.txt：每行"<64 位十六进制>  <文件名>"。格式不对的行直接报错（这份文件验过签，不该有怪行）。
 * 同一个文件名出现两次也报错。
 */
export function parseShasums(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const [i, raw] of text.split("\n").entries()) {
    const line = raw.replace(/\r$/, "");
    if (line.trim() === "") continue;
    const m = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line);
    if (m === null) throw new Error(`SHASUMS256.txt 第 ${i + 1} 行格式不对：${line}`);
    const [, hash, name] = m as unknown as [string, string, string];
    if (out.has(name)) throw new Error(`SHASUMS256.txt 里 ${name} 出现了两次`);
    out.set(name, hash);
  }
  return out;
}

/** gpgv --status-fd 的结果里我们要的部分。 */
export interface GpgvVerdict {
  ok: boolean;
  /** VALIDSIG 里主钥的指纹（大写十六进制）；没有时 null。 */
  primaryFingerprint: string | null;
  /** GOODSIG 里的用户 ID；没有时 null。 */
  uid: string | null;
  /** 不通过的原因。 */
  reason: string | null;
}

/**
 * 解析 `gpgv --status-fd 1` 的输出（GnuPG 的 doc/DETAILS）。只有同时有 GOODSIG 和 VALIDSIG、
 * 没有 BADSIG/ERRSIG/EXPKEYSIG/REVKEYSIG/NO_PUBKEY 时才算通过。退出码由调用方另外要求是 0。
 */
export function parseGpgvStatus(status: string): GpgvVerdict {
  const lines = status.split("\n").filter((l) => l.startsWith("[GNUPG:] "));
  const bad = lines.find((l) => /^\[GNUPG:\] (BADSIG|ERRSIG|EXPSIG|EXPKEYSIG|REVKEYSIG|NO_PUBKEY|NODATA|FAILURE)\b/.test(l));
  const good = lines.find((l) => l.startsWith("[GNUPG:] GOODSIG "));
  const valid = lines.find((l) => l.startsWith("[GNUPG:] VALIDSIG "));
  const uid = good ? good.split(" ").slice(3).join(" ") : null;
  // VALIDSIG <签名子钥指纹> <日期> <时间戳> <过期> <版本> <保留> <公钥算法> <散列算法> <类别> <主钥指纹>
  const primary = valid ? (valid.split(" ")[11] ?? valid.split(" ")[2] ?? null) : null;
  if (bad) return { ok: false, primaryFingerprint: primary, uid, reason: bad.slice(9) };
  if (!good || !valid) return { ok: false, primaryFingerprint: primary, uid, reason: "没有 GOODSIG 和 VALIDSIG" };
  return { ok: true, primaryFingerprint: primary, uid, reason: null };
}

/** 从验过签的 SHASUMS256.txt 里取出两个目标的哈希，拼成新的 node.json。缺任何一个就报错。 */
export function pinFromShasums(version: string, shasums: Map<string, string>, signer: string): NodePin {
  const files: Record<string, string> = {};
  for (const target of Object.keys(NODE_ARCHIVE_KEY) as Target[]) {
    const name = nodeArchiveName(version, target);
    const hash = shasums.get(name);
    if (hash === undefined) throw new Error(`SHASUMS256.txt 里没有 ${name}`);
    files[NODE_ARCHIVE_KEY[target]] = hash;
  }
  return { version, signer, files };
}
