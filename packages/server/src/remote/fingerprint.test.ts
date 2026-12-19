// SPDX-License-Identifier: GPL-3.0-or-later
// 拿主机指纹（m7-spec 2.2、14.2）：假 ssh 照真 ssh 的样子往临时 known_hosts 里写主机密钥，认证失败退出 255。
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  confirmHostKeys,
  fetchHostKeys,
  parseHostKey,
  parseKnownHosts,
  parseSshG,
  readHostKeys,
  removeHostKeys,
  sameHostKeys,
  sha256Fingerprint,
  type HostKey,
} from "./fingerprint.ts";
import type { SshTarget } from "./ssh.ts";
import { writeExec } from "./test-fixtures.ts";

const linux = process.platform === "linux";

function sshString(b: Buffer): Buffer {
  const n = Buffer.alloc(4);
  n.writeUInt32BE(b.length);
  return Buffer.concat([n, b]);
}

function ed25519(): string {
  const { publicKey } = generateKeyPairSync("ed25519");
  const x = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url");
  return Buffer.concat([sshString(Buffer.from("ssh-ed25519")), sshString(x)]).toString("base64");
}

let dir: string;
const KEY = ed25519();
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "odr-fp-test-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("密钥", () => {
  it("指纹和 ssh-keygen -lf 的一样", async () => {
    const k = parseHostKey("ssh-ed25519", KEY);
    expect(k).not.toBeNull();
    expect(k!.fingerprint).toBe(sha256Fingerprint(Buffer.from(KEY, "base64")));
    let keygen: string | null = null;
    try {
      keygen = execFileSync("sh", ["-c", "command -v ssh-keygen"], { encoding: "utf8" }).trim();
    } catch {
      keygen = null;
    }
    if (!keygen) return;
    const file = path.join(dir, "one");
    await writeFile(file, `mch_x ssh-ed25519 ${KEY}\n`);
    const out = execFileSync(keygen, ["-lf", file, "-E", "sha256"], { encoding: "utf8" });
    expect(out).toContain(k!.fingerprint);
  });

  it("类型不认识、base64 不严格、blob 里的类型对不上都不要", () => {
    expect(parseHostKey("ssh-dss", KEY)).toBeNull();
    expect(parseHostKey("ssh-rsa", KEY)).toBeNull();
    expect(parseHostKey("ssh-ed25519", `${KEY}x`)).toBeNull();
    expect(parseHostKey("ssh-ed25519", "AAAA")).toBeNull();
  });

  it("known_hosts：只认主机名一栏正好是机器编号的行", () => {
    const other = ed25519();
    const text = [
      "# comment",
      `@cert-authority mch_a ssh-ed25519 ${other}`,
      `|1|abc=|def= ssh-ed25519 ${other}`,
      `mch_b ssh-ed25519 ${other}`,
      `mch_a,10.0.0.1 ssh-ed25519 ${KEY}`,
      `mch_a ssh-ed25519 ${other}`,
      "mch_a ssh-ed25519 garbage!!",
    ].join("\n");
    const keys = parseKnownHosts(text, "mch_a");
    expect(keys.map((k) => k.key)).toEqual([KEY]);
  });

  it("ssh -G 的输出", () => {
    expect(parseSshG("user me\nhostname 10.1.2.3\nport 2222\n")).toEqual({ hostname: "10.1.2.3", port: 2222 });
    expect(parseSshG("hostname -oProxy\nport 22\n")).toBeNull();
    expect(parseSshG("hostname a b\nport 22\n")).toBeNull();
    expect(parseSshG("hostname h\nport 0\n")).toBeNull();
  });

  it("指纹变了的判断", () => {
    const a = parseHostKey("ssh-ed25519", KEY)!;
    const b = parseHostKey("ssh-ed25519", ed25519())!;
    expect(sameHostKeys([a], [a])).toBe(true);
    expect(sameHostKeys([a], [b])).toBe(false);
    expect(sameHostKeys([], [a])).toBe(false);
  });
});

describe.skipIf(!linux)("经假 ssh 拿指纹", () => {
  function target(program: string): SshTarget {
    return { program, alias: "gpu1", port: null, machineId: "mch_fp", knownHostsPath: path.join(dir, "real_known_hosts"), platform: "linux" };
  }
  const opts = () => ({ platform: "linux" as const, hostEnv: { PATH: process.env.PATH }, tmpDir: path.join(dir, "tmp") });

  it("accept-new 写进临时文件的密钥拿出来，认证失败不要紧；临时文件删掉", async () => {
    const ssh = await writeExec(
      path.join(dir, "ssh-fp"),
      `#!/bin/sh
kh=""; alias=""; mode=""
while [ $# -gt 0 ]; do
  case $1 in
    -o) shift; case $1 in UserKnownHostsFile=*) kh=\${1#UserKnownHostsFile=};; HostKeyAlias=*) alias=\${1#HostKeyAlias=};; StrictHostKeyChecking=*) mode=\${1#StrictHostKeyChecking=};; esac;;
  esac
  shift
done
[ "$mode" = accept-new ] || exit 91
printf '%s ssh-ed25519 %s\\n' "$alias" '${KEY}' >> "$kh"
echo 'me@gpu1: Permission denied (none).' >&2
exit 255
`,
    );
    const r = await fetchHostKeys(target(ssh), opts());
    expect(r.source).toBe("ssh");
    expect(r.failure).toBeNull();
    expect(r.keys).toEqual([parseHostKey("ssh-ed25519", KEY)]);
    expect(await readdir(path.join(dir, "tmp"))).toEqual([]);
    expect(existsSync(path.join(dir, "real_known_hosts"))).toBe(false);
  });

  it("一个都没拿到：报原因；允许时退回 ssh -G 加 ssh-keyscan", async () => {
    const sub = path.join(dir, "kbin");
    const ssh = await writeExec(
      path.join(sub, "ssh"),
      `#!/bin/sh
if [ "$1" = -G ]; then printf 'user me\\nhostname 127.0.0.1\\nport 2201\\n'; exit 0; fi
echo 'ssh: connect to host gpu1 port 22: Connection refused' >&2
exit 255
`,
    );
    await writeExec(path.join(sub, "ssh-keyscan"), `#!/bin/sh\n[ "$*" = "-T 10 -p 2201 -- 127.0.0.1" ] || exit 9\nprintf '# 127.0.0.1:2201 SSH-2.0\\n127.0.0.1 ssh-ed25519 %s\\n' '${KEY}'\n`);
    const r1 = await fetchHostKeys(target(ssh), opts());
    expect(r1).toMatchObject({ keys: [], source: "ssh", failure: "unreachable" });
    const r2 = await fetchHostKeys(target(ssh), { ...opts(), allowKeyscan: true });
    expect(r2.source).toBe("keyscan");
    expect(r2.keys.map((k) => k.key)).toEqual([KEY]);
  });
});

describe("正式的 known_hosts", () => {
  it("确认时换掉这台机器的行，别的机器不动；删机器时去掉", async () => {
    const file = path.join(dir, "remote", "known_hosts");
    const other = ed25519();
    const k1 = parseHostKey("ssh-ed25519", KEY)!;
    const k2 = parseHostKey("ssh-ed25519", other)!;
    await confirmHostKeys(file, "mch_a", [k1]);
    await confirmHostKeys(file, "mch_b", [k2]);
    await confirmHostKeys(file, "mch_a", [k2]);
    expect(await readHostKeys(file, "mch_a")).toEqual([k2]);
    expect(await readHostKeys(file, "mch_b")).toEqual([k2]);
    expect((await readFile(file, "utf8")).trim().split("\n")).toHaveLength(2);
    await removeHostKeys(file, "mch_a");
    expect(await readHostKeys(file, "mch_a")).toEqual([]);
    expect(await readHostKeys(file, "mch_b")).toEqual([k2]);
  });

  it("写入失败只拒绝原调用，后续确认仍可重试", async () => {
    const parent = path.join(dir, "blocked");
    const file = path.join(parent, "known_hosts");
    const key = parseHostKey("ssh-ed25519", KEY)!;
    await writeFile(parent, "not a directory");
    await expect(confirmHostKeys(file, "mch_a", [key])).rejects.toThrow();
    await rm(parent);
    await confirmHostKeys(file, "mch_a", [key]);
    expect(await readHostKeys(file, "mch_a")).toEqual([key]);
  });

  it("并发确认不互相覆盖", async () => {
    const file = path.join(dir, "remote2", "known_hosts");
    const keys: HostKey[] = Array.from({ length: 5 }, () => parseHostKey("ssh-ed25519", ed25519())!);
    await Promise.all(keys.map((k, i) => confirmHostKeys(file, `mch_${i}`, [k])));
    for (let i = 0; i < 5; i++) expect(await readHostKeys(file, `mch_${i}`)).toEqual([keys[i]]);
  });

  it("不合格的不写", async () => {
    const file = path.join(dir, "remote3", "known_hosts");
    await expect(confirmHostKeys(file, "mch a", [parseHostKey("ssh-ed25519", KEY)!])).rejects.toThrow();
    await expect(confirmHostKeys(file, "mch_a", [])).rejects.toThrow();
    await expect(confirmHostKeys(file, "mch_a", [{ type: "ssh-ed25519", key: KEY, fingerprint: "SHA256:forged" }])).rejects.toThrow();
  });
});
