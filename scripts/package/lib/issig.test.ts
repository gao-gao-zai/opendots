// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyIssig } from "./issig.ts";

/** 照 ISSigFunc.pas 的格式造一对公钥文件和 .issig。 */
function make(file: Buffer, name = "innosetup-test.exe", tag = "") {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const x = Buffer.from(jwk.x, "base64url");
  const y = Buffer.from(jwk.y, "base64url");
  const keyId = createHash("sha256").update(Buffer.concat([x, y])).digest("hex");
  const hash = createHash("sha256").update(file).digest("hex");
  const u32 = (n: number): Buffer => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n);
    return b;
  };
  const i64 = Buffer.alloc(8);
  i64.writeBigInt64LE(BigInt(file.length));
  const n = Buffer.from(name);
  const t = Buffer.from(tag);
  const sig = sign("sha256", Buffer.concat([u32(n.length), n, u32(t.length), t, i64, Buffer.from(hash, "hex")]), { key: privateKey, dsaEncoding: "ieee-p1363" });
  const pub = `format issig-public-key\nkey-id ${keyId}\npublic-x ${x.toString("hex")}\npublic-y ${y.toString("hex")}\n`;
  const issig = `format issig-v2\nfile-name "${name}"\nfile-size ${file.length}\nfile-hash ${hash}\nfile-tag "${tag}"\nkey-id ${keyId}\nsig-r ${sig.subarray(0, 32).toString("hex")}\nsig-s ${sig.subarray(32).toString("hex")}\n`;
  return { pub, issig };
}

describe("verifyIssig", () => {
  const file = Buffer.from("假的 Inno 安装程序".repeat(100));

  it("签名、大小、哈希、key-id 都对", () => {
    const { pub, issig } = make(file);
    expect(verifyIssig(pub, issig, file)).toMatchObject({ sizeOk: true, hashOk: true, keyIdOk: true, sigOk: true });
  });

  it("文件被换了：大小、哈希不对", () => {
    const { pub, issig } = make(file);
    const r = verifyIssig(pub, issig, Buffer.concat([file, Buffer.from("x")]));
    expect(r.sizeOk).toBe(false);
    expect(r.hashOk).toBe(false);
  });

  it(".issig 里的哈希被改了：签名不对", () => {
    const { pub, issig } = make(file);
    const forged = issig.replace(/file-name "[^"]*"/, 'file-name "other.exe"');
    expect(verifyIssig(pub, forged, file).sigOk).toBe(false);
  });

  it("换了一把钥匙：key-id 和签名都不对", () => {
    const a = make(file);
    const b = make(file);
    const r = verifyIssig(b.pub, a.issig, file);
    expect(r.keyIdOk).toBe(false);
    expect(r.sigOk).toBe(false);
  });

  it("不认识的格式报错", () => {
    const { pub, issig } = make(file);
    expect(() => verifyIssig(pub, issig.replace("issig-v2", "issig-v9"), file)).toThrow(/不认识/);
  });
});
