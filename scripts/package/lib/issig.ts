// SPDX-License-Identifier: GPL-3.0-or-later
// 验 Inno Setup 安装程序的 .issig 签名（纯函数；命令行在 scripts/package/verify-issig.ts）。
// 做法照 issrc 的 Components/ISSigFunc.pas（0 核对的 issig-verify.py 也是照它写的）：
//   - 公钥文件：format issig-public-key、key-id、public-x、public-y（P-256 的坐标）；key-id = SHA-256(x || y)。
//   - .issig：format issig-v2、file-name、file-size、file-hash（文件的 SHA-256）、file-tag、key-id、sig-r、sig-s。
//   - 签的是 SHA-256( u32le(len(name)) name u32le(len(tag)) tag i64le(size) filehash )，ECDSA P-256。
import { createHash, createPublicKey, verify } from "node:crypto";

/** 解析 "键 值" 一行一个的文件；值带引号时去掉引号。 */
export function parseKv(text: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    const at = line.indexOf(" ");
    const k = at < 0 ? line : line.slice(0, at);
    let v = at < 0 ? "" : line.slice(at + 1);
    if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) v = v.slice(1, -1);
    m.set(k, v);
  }
  return m;
}

export interface IssigResult {
  sizeOk: boolean;
  hashOk: boolean;
  keyIdOk: boolean;
  sigOk: boolean;
  fileSha256: string;
}

/** 验一个文件。公钥、.issig 的内容和文件本身都由调用方读好传进来。 */
export function verifyIssig(publicKey: string, issig: string, file: Uint8Array): IssigResult {
  const K = parseKv(publicKey);
  const S = parseKv(issig);
  const need = (m: Map<string, string>, k: string): string => {
    const v = m.get(k);
    if (v === undefined) throw new Error(`缺字段 ${k}`);
    return v;
  };
  if (need(K, "format") !== "issig-public-key") throw new Error("公钥文件的 format 不对");
  if (need(S, "format") !== "issig-v2") throw new Error(`.issig 的 format 不认识：${S.get("format")}`);
  const x = Buffer.from(need(K, "public-x"), "hex");
  const y = Buffer.from(need(K, "public-y"), "hex");
  if (x.length !== 32 || y.length !== 32) throw new Error("公钥坐标不是 32 字节");
  const keyId = createHash("sha256").update(Buffer.concat([x, y])).digest("hex");
  const keyIdOk = keyId === need(K, "key-id") && keyId === need(S, "key-id");

  const fileSha256 = createHash("sha256").update(file).digest("hex");
  const size = BigInt(need(S, "file-size"));
  const sizeOk = BigInt(file.byteLength) === size;
  const hashOk = fileSha256 === need(S, "file-hash");

  const name = Buffer.from(need(S, "file-name"), "utf8");
  const tag = Buffer.from(need(S, "file-tag"), "utf8");
  const u32 = (n: number): Buffer => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n);
    return b;
  };
  const i64 = Buffer.alloc(8);
  i64.writeBigInt64LE(size);
  const signed = Buffer.concat([u32(name.length), name, u32(tag.length), tag, i64, Buffer.from(need(S, "file-hash"), "hex")]);
  const b64u = (b: Buffer): string => b.toString("base64url");
  const key = createPublicKey({ key: { kty: "EC", crv: "P-256", x: b64u(x), y: b64u(y) }, format: "jwk" });
  // ECDSA 的签名对象是 SHA-256(signed)：verify 用 sha256 自己算这一步；r、s 各 32 字节拼起来是 IEEE P1363 格式
  const sig = Buffer.concat([Buffer.from(need(S, "sig-r").padStart(64, "0"), "hex"), Buffer.from(need(S, "sig-s").padStart(64, "0"), "hex")]);
  const sigOk = verify("sha256", signed, { key, dsaEncoding: "ieee-p1363" }, sig);
  return { sizeOk, hashOk, keyIdOk, sigOk, fileSha256 };
}

