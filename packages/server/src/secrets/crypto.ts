// SPDX-License-Identifier: GPL-3.0-or-later
// 主密钥和加解密（D-78、D-114、D-134）：主密钥是 32 字节的随机数，单独存成一个文件（权限 0600）；
// 密钥值用 XChaCha20-Poly1305 加密（@noble/ciphers），随机数 24 字节，密文末尾带 16 字节的认证标签，对外都是 base64。
// 里程碑 5（m5-spec 9.5）：主密钥放在专用的 Buffer.alloc(32) 里，原始格式的文件用 openSync + readSync 直接读进去
// （readFileSync 会读进共享的 Buffer 池）；交给 noble 时直接传这个 Buffer，不复制（复制品清不掉）。
import { randomBytes as nodeRandomBytes } from "node:crypto";
import { closeSync, fstatSync, mkdirSync, openSync, readSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";

export const MASTER_KEY_BYTES = 32;
export const NONCE_BYTES = 24;
export const TAG_BYTES = 16;

export type RandomBytes = (n: number) => Buffer;

/** XChaCha20-Poly1305 的构造函数（测试换成记录参数的，核对交给 noble 的是不是同一个 Buffer）。 */
export type CipherFactory = (key: Uint8Array, nonce: Uint8Array, aad?: Uint8Array) => { encrypt(data: Uint8Array): Uint8Array; decrypt(data: Uint8Array): Uint8Array };

export const defaultCipher: CipherFactory = (key, nonce, aad) => (aad ? xchacha20poly1305(key, nonce, aad) : xchacha20poly1305(key, nonce));

/** 从已打开的文件读满 buf（短读时接着读）。 */
export function readFully(fd: number, buf: Buffer): void {
  let off = 0;
  while (off < buf.length) {
    const n = readSync(fd, buf, off, buf.length - off, off);
    if (n === 0) throw new Error("文件比预期的短");
    off += n;
  }
}

/** 读原始格式的主密钥文件（正好 32 字节）进一个专用的 Buffer；不存在返回 null，长度不对抛错。 */
export function readRawMasterKey(path: string): Buffer | null {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  try {
    const size = fstatSync(fd).size;
    if (size !== MASTER_KEY_BYTES) throw new Error(`主密钥文件 ${path} 长度不对（${size} 字节，应为 ${MASTER_KEY_BYTES}）`);
    const key = Buffer.alloc(MASTER_KEY_BYTES);
    readFully(fd, key);
    return key;
  } finally {
    closeSync(fd);
  }
}

/** 生成一把新的主密钥，放进专用的 Buffer（randomBytes 给的那份清零）。 */
export function freshMasterKey(randomBytes: RandomBytes = nodeRandomBytes): Buffer {
  const src = randomBytes(MASTER_KEY_BYTES);
  if (src.length !== MASTER_KEY_BYTES) throw new Error("随机数长度不对");
  const key = Buffer.alloc(MASTER_KEY_BYTES);
  key.set(src);
  src.fill(0);
  return key;
}

/** 读主密钥；没有就生成一个，以 0600 权限写入。长度不对时报错，不覆盖。 */
export function loadOrCreateMasterKey(path: string, randomBytes: RandomBytes = nodeRandomBytes): Buffer {
  const existing = readRawMasterKey(path);
  if (existing) return existing;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fresh = freshMasterKey(randomBytes);
  try {
    writeFileSync(path, fresh, { mode: 0o600, flag: "wx" });
    return fresh;
  } catch (e) {
    fresh.fill(0);
    // 别的进程刚好也在创建：用它写下的那个。
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    const other = readRawMasterKey(path);
    if (!other) throw e;
    return other;
  }
}

export function encryptValue(
  key: Buffer,
  plaintext: string,
  randomBytes: RandomBytes = nodeRandomBytes,
  cipher: CipherFactory = defaultCipher,
): { ciphertext: string; nonce: string } {
  const nonce = randomBytes(NONCE_BYTES);
  const body = cipher(key, new Uint8Array(nonce)).encrypt(new TextEncoder().encode(plaintext));
  return { ciphertext: Buffer.from(body).toString("base64"), nonce: nonce.toString("base64") };
}

/** 解密。认证失败（主密钥不对、密文被改）时抛错。 */
export function decryptValue(key: Buffer, ciphertext: Uint8Array | string, nonce: Uint8Array | string, cipher: CipherFactory = defaultCipher): string {
  const ct = typeof ciphertext === "string" ? Buffer.from(ciphertext, "base64") : Buffer.from(ciphertext);
  const iv = typeof nonce === "string" ? Buffer.from(nonce, "base64") : Buffer.from(nonce);
  if (iv.length !== NONCE_BYTES) throw new Error("随机数长度不对");
  if (ct.length < TAG_BYTES) throw new Error("密文太短");
  const plain = cipher(key, new Uint8Array(iv)).decrypt(new Uint8Array(ct));
  return new TextDecoder().decode(plain);
}
