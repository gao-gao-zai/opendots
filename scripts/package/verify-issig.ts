// SPDX-License-Identifier: GPL-3.0-or-later
// 验 Inno Setup 安装程序的 .issig 签名（m6-spec 3.3"装 Inno 之前验签"；m6-checks F8）。构建机装 Inno 之前手动跑一次。
//
//   node scripts/package/verify-issig.ts <def02.ispublickey> <innosetup-7.1.1-x64.exe> <innosetup-7.1.1-x64.exe.issig>
//
// 公钥和 .issig 从 https://jrsoftware.org/isdl.php 取（官网和 GitHub 上的公钥一样，0 核对比过）。
// 做法见 lib/issig.ts。大小、哈希、key-id、签名四样都对才退出 0。
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { verifyIssig } from "./lib/issig.ts";

const [pub, file, sig] = process.argv.slice(2);
if (pub === undefined || file === undefined || sig === undefined) {
  console.error("用法：node scripts/package/verify-issig.ts <公钥.ispublickey> <文件> <文件.issig>");
  process.exitCode = 2;
} else {
  const r = verifyIssig(readFileSync(pub, "utf8"), readFileSync(sig, "utf8"), readFileSync(file));
  const ok = (b: boolean): string => (b ? "对" : "不对");
  console.log(`${basename(file)}：大小${ok(r.sizeOk)}，SHA-256 ${r.fileSha256}（${ok(r.hashOk)}），key-id ${ok(r.keyIdOk)}，ECDSA 签名${ok(r.sigOk)}`);
  process.exitCode = r.sizeOk && r.hashOk && r.keyIdOk && r.sigOk ? 0 : 1;
}
