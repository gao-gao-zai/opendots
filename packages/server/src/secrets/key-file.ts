// SPDX-License-Identifier: GPL-3.0-or-later
// 主密钥文件（m5-spec 9.2）：正好 32 字节的是原始格式（默认模式）；别的按口令格式的 JSON 解析。
// 口令格式里存的是包装过的主密钥（DEK）：口令经 Argon2id（9.3）推导出包装密钥（KEK），用 XChaCha20-Poly1305 加密 DEK，
// 附加认证数据里有 keyId 和全部 KDF 参数，改了文件头里的哪一样，解包装都会失败。
// 另有：口令的要求（9.4）、keyId（9.6）、切换时 `<主密钥文件>.next` 的独占写入和改名替换（9.7）。
import { argon2 as nodeArgon2, createHmac, randomBytes as nodeRandomBytes } from "node:crypto";
import { closeSync, fstatSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { fsyncDir } from "../runtime/master-key.ts";
import { defaultCipher, MASTER_KEY_BYTES, readFully, type CipherFactory, type RandomBytes } from "./crypto.ts";
import { VaultStateError } from "./errors.ts";

export const KEY_FILE_FORMAT = "opendots-master-key";
export const SALT_BYTES = 16;
export const WRAP_NONCE_BYTES = 24;
/** 32 字节的 DEK 加 16 字节的认证标签。 */
export const WRAPPED_BYTES = 48;
/** 口令格式的文件最大多少字节（再大的一定不是我们写的，不去解析）。 */
const MAX_HEADER_BYTES = 64 * 1024;

export interface KdfParams {
  memoryKiB: number;
  passes: number;
  parallelism: number;
}

/** RFC 9106 的第二推荐值（m5-spec 9.3）。 */
export const KDF_DEFAULTS: KdfParams = { memoryKiB: 65536, passes: 3, parallelism: 4 };

export interface KdfLimits {
  memoryKiB: readonly [number, number];
  passes: readonly [number, number];
  parallelism: readonly [number, number];
}

/** 读文件头时的参数范围（m5-spec 9.2）：不在范围内就拒绝，不去推导。 */
export const KDF_LIMITS: KdfLimits = { memoryKiB: [19456, 1048576], passes: [2, 10], parallelism: [1, 16] };

/** Argon2id：给 KEK 推导用（测试换成小参数或计数的）。 */
export type Argon2Fn = (params: { message: Buffer; nonce: Buffer; memory: number; passes: number; parallelism: number; tagLength: number }) => Promise<Buffer>;

/** node:crypto 的异步 argon2（不卡事件循环）。Node 编译时的 OpenSSL 不到 3.2 时会报 ERR_CRYPTO_ARGON2_NOT_SUPPORTED。 */
export const nodeArgon2id: Argon2Fn = (params) =>
  new Promise((resolve, reject) => {
    if (typeof nodeArgon2 !== "function") {
      reject(Object.assign(new Error("这个 Node 没有 crypto.argon2"), { code: "ERR_CRYPTO_ARGON2_NOT_SUPPORTED" }));
      return;
    }
    try {
      nodeArgon2("argon2id", params, (err, key) => (err ? reject(err) : resolve(key)));
    } catch (e) {
      reject(e);
    }
  });

const B64 = z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/);

const PassphraseHeaderSchema = z
  .object({
    format: z.literal(KEY_FILE_FORMAT),
    version: z.literal(1),
    mode: z.literal("passphrase"),
    keyId: z.string().regex(/^[0-9a-f]{32}$/),
    kdf: z
      .object({
        alg: z.literal("argon2id"),
        memoryKiB: z.number().int(),
        passes: z.number().int(),
        parallelism: z.number().int(),
        salt: B64,
      })
      .strict(),
    wrap: z.object({ alg: z.literal("xchacha20poly1305"), nonce: B64, ciphertext: B64 }).strict(),
  })
  .strict();

/** 口令格式的主密钥文件。 */
export type PassphraseHeader = z.infer<typeof PassphraseHeaderSchema>;

export type ParsedKeyFile = { kind: "raw"; key: Buffer } | { kind: "passphrase"; header: PassphraseHeader };

/** 主密钥文件读不了、格式不对、参数超范围：拒绝启动（或拒绝这次操作），文件不动。 */
export class MasterKeyFileError extends VaultStateError {
  constructor(path: string, problem: string) {
    super("internal", `主密钥文件 ${path} ${problem}。OpenDots 没有改动这个文件。`);
    this.name = "MasterKeyFileError";
  }
}

/** base64 解出来正好 n 字节，而且是规范写法（不然同一个值有两种写法，附加认证数据就不唯一了）。 */
function exactBytes(b64: string, n: number): Buffer | null {
  const buf = Buffer.from(b64, "base64");
  return buf.length === n && buf.toString("base64") === b64 ? buf : null;
}

function inRange(v: number, [lo, hi]: readonly [number, number]): boolean {
  return v >= lo && v <= hi;
}

/** 文件头的参数范围和各段的长度（m5-spec 9.2）。不通过返回问题，不去推导。 */
export function headerProblem(h: PassphraseHeader, limits: KdfLimits = KDF_LIMITS): string | null {
  if (!inRange(h.kdf.memoryKiB, limits.memoryKiB)) return `的 Argon2 内存参数 ${h.kdf.memoryKiB} KiB 不在 ${limits.memoryKiB[0]}～${limits.memoryKiB[1]} 之间`;
  if (!inRange(h.kdf.passes, limits.passes)) return `的 Argon2 遍数 ${h.kdf.passes} 不在 ${limits.passes[0]}～${limits.passes[1]} 之间`;
  if (!inRange(h.kdf.parallelism, limits.parallelism)) return `的 Argon2 并行度 ${h.kdf.parallelism} 不在 ${limits.parallelism[0]}～${limits.parallelism[1]} 之间`;
  if (!exactBytes(h.kdf.salt, SALT_BYTES)) return `的盐不是 ${SALT_BYTES} 字节`;
  if (!exactBytes(h.wrap.nonce, WRAP_NONCE_BYTES)) return `的随机数不是 ${WRAP_NONCE_BYTES} 字节`;
  if (!exactBytes(h.wrap.ciphertext, WRAPPED_BYTES)) return `的密文不是 ${WRAPPED_BYTES} 字节`;
  return null;
}

/** 解析主密钥文件的内容：正好 32 字节是原始格式（复制进专用的 Buffer），别的按口令格式解析并查参数范围。 */
export function parseKeyFile(bytes: Buffer, path: string, limits: KdfLimits = KDF_LIMITS): ParsedKeyFile {
  if (bytes.length === MASTER_KEY_BYTES) {
    const key = Buffer.alloc(MASTER_KEY_BYTES);
    key.set(bytes);
    return { kind: "raw", key };
  }
  let json: unknown;
  try {
    json = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new MasterKeyFileError(path, `既不是 32 字节的原始格式，也不是能解析的 JSON（${bytes.length} 字节）`);
  }
  const parsed = PassphraseHeaderSchema.safeParse(json);
  if (!parsed.success) throw new MasterKeyFileError(path, `不是 OpenDots 认得的格式（${parsed.error.issues.map((i) => i.path.join(".") || "(根)").join("、")}）`);
  const problem = headerProblem(parsed.data, limits);
  if (problem) throw new MasterKeyFileError(path, `${problem}，不去推导`);
  return { kind: "passphrase", header: parsed.data };
}

/** 读主密钥文件。不存在返回 null。原始格式直接读进专用的 Buffer（m5-spec 9.5，不经 Buffer 池）。 */
export function readKeyFile(path: string, limits: KdfLimits = KDF_LIMITS): ParsedKeyFile | null {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new MasterKeyFileError(path, `读不了（${(e as Error).message}）`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new MasterKeyFileError(path, "不是普通文件");
    if (st.size === MASTER_KEY_BYTES) {
      const key = Buffer.alloc(MASTER_KEY_BYTES);
      readFully(fd, key);
      return { kind: "raw", key };
    }
    if (st.size > MAX_HEADER_BYTES) throw new MasterKeyFileError(path, `太大（${st.size} 字节），不是主密钥文件`);
    const buf = Buffer.alloc(st.size);
    readFully(fd, buf);
    return parseKeyFile(buf, path, limits);
  } finally {
    closeSync(fd);
  }
}

/** 主密钥编号（m5-spec 9.6）：HMAC-SHA256（以 DEK 为密钥，消息 `opendots key id v1`）的前 16 字节，32 位十六进制。 */
export function keyIdOf(dek: Buffer): string {
  return createHmac("sha256", dek).update("opendots key id v1").digest().subarray(0, 16).toString("hex");
}

/** 文件的 keyId 和模式：原始格式现算，口令格式读文件头。 */
export function describeKeyFile(f: ParsedKeyFile): { keyId: string; mode: "default" | "passphrase" } {
  return f.kind === "raw" ? { keyId: keyIdOf(f.key), mode: "default" } : { keyId: f.header.keyId, mode: "passphrase" };
}

/** 包装的附加认证数据（m5-spec 9.2）。 */
export function wrapAad(keyId: string, kdf: KdfParams & { salt: string }): Buffer {
  return Buffer.from(`${KEY_FILE_FORMAT}/1/${keyId}/argon2id/${kdf.memoryKiB}/${kdf.passes}/${kdf.parallelism}/${kdf.salt}`, "utf8");
}

/** 口令的要求（m5-spec 9.4）：NFC 之后至少 12 个码点，最多 1024 字节，不能全是同一个字符。通过返回 null。 */
export function passphraseProblem(passphrase: string): string | null {
  const n = passphrase.normalize("NFC");
  const cps = Array.from(n);
  if (cps.length < 12) return "口令至少要 12 个字符";
  if (Buffer.byteLength(n, "utf8") > 1024) return "口令最多 1024 字节";
  if (cps.every((c) => c === cps[0])) return "口令不能全是同一个字符";
  return null;
}

/** 口令按 NFC 规范化后的 UTF-8，放进专用的 Buffer（不经 Buffer 池），用完由调用方清零。 */
function passphraseBytes(passphrase: string): Buffer {
  const n = passphrase.normalize("NFC");
  const buf = Buffer.alloc(Buffer.byteLength(n, "utf8"));
  buf.write(n, "utf8");
  return buf;
}

export interface WrapDeps {
  argon2: Argon2Fn;
  randomBytes?: RandomBytes;
  cipher?: CipherFactory;
}

/** 推导包装密钥（KEK）。口令的 UTF-8 Buffer 用完清零；返回的 KEK 由调用方清零。 */
async function deriveKek(passphrase: string, salt: Buffer, params: KdfParams, argon2: Argon2Fn): Promise<Buffer> {
  const message = passphraseBytes(passphrase);
  try {
    return await argon2({ message, nonce: salt, memory: params.memoryKiB, passes: params.passes, parallelism: params.parallelism, tagLength: 32 });
  } finally {
    message.fill(0);
  }
}

/** 用口令包装 DEK，得到口令格式的文件头。DEK 本身不动。 */
export async function wrapKey(dek: Buffer, passphrase: string, params: KdfParams, deps: WrapDeps): Promise<PassphraseHeader> {
  const rnd = deps.randomBytes ?? nodeRandomBytes;
  const cipher = deps.cipher ?? defaultCipher;
  const salt = Buffer.from(rnd(SALT_BYTES));
  const nonce = Buffer.from(rnd(WRAP_NONCE_BYTES));
  const keyId = keyIdOf(dek);
  const kdf = { alg: "argon2id" as const, memoryKiB: params.memoryKiB, passes: params.passes, parallelism: params.parallelism, salt: salt.toString("base64") };
  const kek = await deriveKek(passphrase, salt, params, deps.argon2);
  try {
    const sealed = cipher(kek, nonce, wrapAad(keyId, kdf)).encrypt(dek);
    return {
      format: KEY_FILE_FORMAT,
      version: 1,
      mode: "passphrase",
      keyId,
      kdf,
      wrap: { alg: "xchacha20poly1305", nonce: nonce.toString("base64"), ciphertext: Buffer.from(sealed).toString("base64") },
    };
  } finally {
    kek.fill(0);
  }
}

/**
 * 用口令解开文件头里的 DEK。口令不对（认证失败）返回 null。解开的 DEK 放进专用的 Buffer，KEK 和临时数组清零。
 * 调用之前文件头已经查过参数范围（parseKeyFile）；这里再查一次，防止调用方拿了没查过的。
 */
export async function unwrapKey(header: PassphraseHeader, passphrase: string, deps: WrapDeps & { limits?: KdfLimits; path?: string }): Promise<Buffer | null> {
  const problem = headerProblem(header, deps.limits ?? KDF_LIMITS);
  if (problem) throw new MasterKeyFileError(deps.path ?? "（内存里的）", `${problem}，不去推导`);
  const cipher = deps.cipher ?? defaultCipher;
  const salt = Buffer.from(header.kdf.salt, "base64");
  const kek = await deriveKek(passphrase, salt, header.kdf, deps.argon2);
  let plain: Uint8Array;
  try {
    plain = cipher(kek, Buffer.from(header.wrap.nonce, "base64"), wrapAad(header.keyId, header.kdf)).decrypt(Buffer.from(header.wrap.ciphertext, "base64"));
  } catch {
    return null;
  } finally {
    kek.fill(0);
  }
  const dek = Buffer.alloc(MASTER_KEY_BYTES);
  try {
    if (plain.length !== MASTER_KEY_BYTES) throw new MasterKeyFileError(deps.path ?? "（内存里的）", "包装的主密钥长度不对");
    dek.set(plain);
  } finally {
    plain.fill(0);
  }
  if (keyIdOf(dek) !== header.keyId) {
    dek.fill(0);
    throw new MasterKeyFileError(deps.path ?? "（内存里的）", "解开的主密钥和文件头里的编号对不上");
  }
  return dek;
}

/** 口令格式的文件内容（UTF-8 的 JSON）。 */
export function serializeHeader(h: PassphraseHeader): Buffer {
  return Buffer.from(`${JSON.stringify(h, null, 2)}\n`, "utf8");
}

// ---------- .next（m5-spec 9.7、9.8） ----------

export function nextFileOf(keyFile: string): string {
  return `${keyFile}.next`;
}

/**
 * 独占写 `<主密钥文件>.next`（权限 0600），fsync 文件和目录。已经有了（上次的切换还没收尾）抛 conflict，不覆盖。
 * 写到一半失败时删掉写了一半的文件。
 */
export function writeNextFile(keyFile: string, data: Buffer): void {
  const next = nextFileOf(keyFile);
  mkdirSync(dirname(next), { recursive: true, mode: 0o700 });
  let fd: number;
  try {
    fd = openSync(next, "wx", 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new VaultStateError("conflict", `上次的切换还没收尾（${next} 还在），重启 OpenDots 后再试`);
    throw e;
  }
  let ok = false;
  try {
    let off = 0;
    while (off < data.length) off += writeSync(fd, data, off, data.length - off);
    fsyncSync(fd);
    ok = true;
  } finally {
    closeSync(fd);
    if (!ok) removeNextFile(keyFile);
  }
  fsyncDir(dirname(next));
}

/** 删掉 `.next`；本来就没有返回 false。 */
export function removeNextFile(keyFile: string): boolean {
  try {
    unlinkSync(nextFileOf(keyFile));
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}

/** Windows 上改名被杀毒软件之类占用时报的错（m5-spec 9.7 第 5 步、10.9）。 */
const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

export interface ReplaceDeps {
  platform?: NodeJS.Platform;
  rename?: (from: string, to: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

/** 把 `.next` 改名替换成主密钥文件，fsync 目录。Windows 上 EPERM、EBUSY、EACCES 重试 5 次，间隔从 100 毫秒起翻倍。 */
export async function replaceWithNext(keyFile: string, deps: ReplaceDeps = {}): Promise<void> {
  const rename = deps.rename ?? renameSync;
  const platform = deps.platform ?? process.platform;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let delay = 100;
  for (let attempt = 0; ; attempt++) {
    try {
      rename(nextFileOf(keyFile), keyFile);
      break;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "";
      if (platform !== "win32" || !RENAME_RETRY_CODES.has(code) || attempt >= 5) throw e;
      await sleep(delay);
      delay *= 2;
    }
  }
  fsyncDir(dirname(keyFile));
}

/** 同步版（启动时的崩溃恢复用，那时还没有事件循环上的活）：Windows 上同样重试，用 Atomics.wait 等。 */
export function replaceWithNextSync(keyFile: string, deps: Omit<ReplaceDeps, "sleep"> = {}): void {
  const rename = deps.rename ?? renameSync;
  const platform = deps.platform ?? process.platform;
  let delay = 100;
  for (let attempt = 0; ; attempt++) {
    try {
      rename(nextFileOf(keyFile), keyFile);
      break;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "";
      if (platform !== "win32" || !RENAME_RETRY_CODES.has(code) || attempt >= 5) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
      delay *= 2;
    }
  }
  fsyncDir(dirname(keyFile));
}
