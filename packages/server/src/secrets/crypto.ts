// SPDX-License-Identifier: GPL-3.0-or-later
// 主密钥和加解密（D-78、D-114、D-134）：主密钥是 32 字节的随机数，单独存成一个文件（权限 0600）；
// 密钥值用 XChaCha20-Poly1305 加密（@noble/ciphers），随机数 24 字节，密文末尾带 16 字节的认证标签，对外都是 base64。
import { randomBytes as nodeRandomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";

export const MASTER_KEY_BYTES = 32;
export const NONCE_BYTES = 24;
export const TAG_BYTES = 16;

export type RandomBytes = (n: number) => Buffer;

/** 读主密钥；没有就生成一个，以 0600 权限写入。长度不对时报错，不覆盖。 */
export function loadOrCreateMasterKey(path: string, randomBytes: RandomBytes = nodeRandomBytes): Buffer {
  let key: Buffer;
  try {
    key = readFileSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const fresh = randomBytes(MASTER_KEY_BYTES);
    try {
      writeFileSync(path, fresh, { mode: 0o600, flag: "wx" });
      key = fresh;
    } catch (e) {
      // 别的进程刚好也在创建：用它写下的那个。
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      key = readFileSync(path);
    }
  }
  if (key.length !== MASTER_KEY_BYTES) throw new Error(`主密钥文件 ${path} 长度不对（${key.length} 字节，应为 ${MASTER_KEY_BYTES}）`);
  return key;
}

export function encryptValue(key: Buffer, plaintext: string, randomBytes: RandomBytes = nodeRandomBytes): { ciphertext: string; nonce: string } {
  const nonce = randomBytes(NONCE_BYTES);
  const body = xchacha20poly1305(new Uint8Array(key), new Uint8Array(nonce)).encrypt(new TextEncoder().encode(plaintext));
  return { ciphertext: Buffer.from(body).toString("base64"), nonce: nonce.toString("base64") };
}

/** 解密。认证失败（主密钥不对、密文被改）时抛错。 */
export function decryptValue(key: Buffer, ciphertext: Uint8Array | string, nonce: Uint8Array | string): string {
  const ct = typeof ciphertext === "string" ? Buffer.from(ciphertext, "base64") : Buffer.from(ciphertext);
  const iv = typeof nonce === "string" ? Buffer.from(nonce, "base64") : Buffer.from(nonce);
  if (iv.length !== NONCE_BYTES) throw new Error("随机数长度不对");
  if (ct.length < TAG_BYTES) throw new Error("密文太短");
  const plain = xchacha20poly1305(new Uint8Array(key), new Uint8Array(iv)).decrypt(new Uint8Array(ct));
  return new TextDecoder().decode(plain);
}
