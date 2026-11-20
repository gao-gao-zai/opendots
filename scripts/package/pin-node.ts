// SPDX-License-Identifier: GPL-3.0-or-later
// 钉附带的 Node 版本（m6-spec 3.2 第 2 步）：只在换 Node 版本时手动跑，平时构建不跑。会联网。
//
//   node scripts/package/pin-node.ts <版本> [--keyring <pubring.kbx>] [--offline]
//
// --offline：不下载，用缓存里已有的 SHASUMS256.txt、.sig 和 keyring（核对已钉的版本时用）。
//
// 做的事：
//   1. 下载 https://nodejs.org/dist/v<版本>/SHASUMS256.txt 和 SHASUMS256.txt.sig 到 release/.cache/node-v<版本>/。
//   2. 用 nodejs/release-keys 的 keyring（默认 release/.cache/release-keys/pubring.kbx；没有时从
//      https://github.com/nodejs/release-keys/raw/main/gpg/pubring.kbx 下载，并打印它的 SHA-256 给你核对）
//      跑 `gpgv --status-fd 1 --keyring <临时目录里的副本> SHASUMS256.txt.sig SHASUMS256.txt`。
//      验的是分离签名 .sig 对旁边的 SHASUMS256.txt；不用 .asc（明文签名验的是 .asc 里嵌的那份，m6-checks F5）。
//      gpgv 的 homedir 是临时目录，不建 ~/.gnupg。
//   3. 退出码是 0、状态里有 GOODSIG 和 VALIDSIG 才往下；从验过的 SHASUMS256.txt 里取两个目标的哈希，写回 node.json。
//   4. 打印新旧哈希和签名人，你看过以后提交 node.json。压缩包本身不在这里下，下次构建时按新哈希下载、校验。
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { digestFile, downloadTo, nodeCachePath, nodeDistUrl, parseGpgvStatus, parseNodePin, parseShasums, pinFromShasums, type FetchLike } from "./lib/node-dist.ts";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const NODE_JSON = join(REPO, "scripts", "package", "node.json");
const CACHE = join(REPO, "release", ".cache");
const KEYRING_URL = "https://github.com/nodejs/release-keys/raw/main/gpg/pubring.kbx";

async function main(argv: string[]): Promise<number> {
  const version = argv.find((a) => !a.startsWith("--"));
  const ki = argv.indexOf("--keyring");
  const keyring = ki >= 0 ? argv[ki + 1] : join(CACHE, "release-keys", "pubring.kbx");
  if (version === undefined || !/^\d+\.\d+\.\d+$/.test(version) || keyring === undefined) {
    console.error("用法：node scripts/package/pin-node.ts <版本，如 26.13.1> [--keyring <pubring.kbx>]");
    return 2;
  }
  const offline = argv.includes("--offline");
  const fetch = globalThis.fetch as unknown as FetchLike;

  if (!existsSync(keyring)) {
    if (offline) {
      console.error(`keyring 不在：${keyring}（--offline 不下载）`);
      return 1;
    }
    mkdirSync(join(keyring, ".."), { recursive: true });
    console.log(`keyring 不在，下载 ${KEYRING_URL}`);
    await downloadTo(fetch, KEYRING_URL, keyring);
  }
  const kd = await digestFile(keyring);
  console.log(`keyring：${keyring}（${kd.size} 字节，SHA-256 ${kd.sha256}）`);

  const sums = nodeCachePath(CACHE, version, "SHASUMS256.txt");
  const sig = `${sums}.sig`;
  mkdirSync(join(sums, ".."), { recursive: true });
  for (const [file, dest] of [["SHASUMS256.txt", sums], ["SHASUMS256.txt.sig", sig]] as const) {
    if (offline) {
      if (!existsSync(dest)) {
        console.error(`缓存里没有 ${dest}（--offline 不下载）`);
        return 1;
      }
      continue;
    }
    console.log(`下载 ${nodeDistUrl(version, file)}`);
    await downloadTo(fetch, nodeDistUrl(version, file), dest);
  }

  // gpgv：临时 homedir，keyring 拷一份进去（gpgv 按 homedir 解析不带斜杠的 keyring 名，也免得它碰原件）。
  const home = mkdtempSync(join(tmpdir(), "od-pin-gpg-"));
  try {
    copyFileSync(keyring, join(home, "pubring.kbx"));
    const r = spawnSync("gpgv", ["--homedir", home, "--status-fd", "1", "--keyring", join(home, "pubring.kbx"), sig, sums], { encoding: "utf8" });
    if (r.error) throw r.error;
    const verdict = parseGpgvStatus(r.stdout);
    process.stderr.write(r.stderr);
    if (r.status !== 0 || !verdict.ok) {
      console.error(`验签失败（gpgv 退出码 ${r.status}）：${verdict.reason ?? "退出码不是 0"}。node.json 没改。`);
      return 1;
    }
    // 记成"名字 <主钥指纹>"（不要邮箱），和 0 核对钉的格式一样
    const signer = `${(verdict.uid ?? "?").replace(/\s*<[^>]*>$/, "")} <${verdict.primaryFingerprint ?? "?"}>`;
    const pin = pinFromShasums(version, parseShasums(readFileSync(sums, "utf8")), signer);
    const old = existsSync(NODE_JSON) ? parseNodePin(JSON.parse(readFileSync(NODE_JSON, "utf8"))) : null;
    writeFileSync(NODE_JSON, `${JSON.stringify(pin, null, 2)}\n`);
    console.log(`签名人：${signer}`);
    for (const [k, v] of Object.entries(pin.files)) console.log(`  ${k}: ${old?.files[k] ?? "（没有）"} → ${v}${old?.version === version && old.files[k] === v ? "（没变）" : ""}`);
    console.log(`已写 ${NODE_JSON}（${old?.version ?? "无"} → ${version}）。看过以后提交它。`);
    return 0;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

process.exitCode = await main(process.argv.slice(2));
