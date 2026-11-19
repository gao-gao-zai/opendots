// SPDX-License-Identifier: GPL-3.0-or-later
// 主密钥文件的两种格式（m5-spec 9.2）、Argon2id（9.3）、口令的要求（9.4）、keyId（9.6）、.next 的写入和替换（9.7），
// 以及 crypto.ts 交给 noble 的主密钥不复制（9.5）。真 Argon2 只在"默认参数真算一次"和参考向量两条里算，别的用小参数。
import { argon2Sync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decryptValue, encryptValue, type CipherFactory } from "./crypto.ts";
import {
  KDF_DEFAULTS,
  KDF_LIMITS,
  keyIdOf,
  MasterKeyFileError,
  nextFileOf,
  nodeArgon2id,
  parseKeyFile,
  passphraseProblem,
  readKeyFile,
  removeNextFile,
  replaceWithNext,
  serializeHeader,
  unwrapKey,
  wrapKey,
  writeNextFile,
  type Argon2Fn,
  type PassphraseHeader,
} from "./key-file.ts";
import { defaultCipher } from "./crypto.ts";
import { TEST_KDF, TEST_KDF_LIMITS } from "./testing.ts";

const TEST_LIMITS = TEST_KDF_LIMITS;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "od-keyfile-"));
  dirs.push(d);
  return d;
}

const DEK = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
const PASS = "correct horse battery staple";

async function wrapped(passphrase = PASS, params = TEST_KDF): Promise<PassphraseHeader> {
  return wrapKey(Buffer.from(DEK), passphrase, params, { argon2: nodeArgon2id });
}

describe("keyId", () => {
  it("固定向量：HMAC-SHA256（以 DEK 为密钥，消息 opendots key id v1）的前 16 字节", () => {
    expect(keyIdOf(DEK)).toBe("33ae74a4d0bcfc39a7679f6c930063f4");
    expect(keyIdOf(Buffer.alloc(32))).toBe("931e77b34dd0732bd01ba0a945e51229");
  });
});

describe("主密钥文件的两种格式", () => {
  it("正好 32 字节是原始格式；读进来的是专用 Buffer（不在 Buffer 池里）", () => {
    const d = tmp();
    const f = join(d, "master.key");
    writeFileSync(f, DEK);
    const r = readKeyFile(f)!;
    expect(r.kind).toBe("raw");
    if (r.kind !== "raw") return;
    expect(r.key.equals(DEK)).toBe(true);
    expect(r.key.byteOffset).toBe(0);
    expect(r.key.buffer.byteLength).toBe(32);
  });

  it("不存在返回 null；不是 32 字节、也不是 JSON 的拒绝", () => {
    const d = tmp();
    expect(readKeyFile(join(d, "nope"))).toBeNull();
    writeFileSync(join(d, "short"), Buffer.alloc(31));
    expect(() => readKeyFile(join(d, "short"))).toThrow(MasterKeyFileError);
    writeFileSync(join(d, "json"), '{"format":"something-else"}');
    expect(() => readKeyFile(join(d, "json"))).toThrow(/不是 OpenDots 认得的格式/);
  });

  it("口令格式：写出去再读回来一样，用口令解得开", async () => {
    const h = await wrapped();
    expect(h).toMatchObject({ format: "opendots-master-key", version: 1, mode: "passphrase", keyId: keyIdOf(DEK), kdf: { alg: "argon2id", ...TEST_KDF } });
    expect(Buffer.from(h.kdf.salt, "base64")).toHaveLength(16);
    expect(Buffer.from(h.wrap.nonce, "base64")).toHaveLength(24);
    expect(Buffer.from(h.wrap.ciphertext, "base64")).toHaveLength(48);
    const d = tmp();
    const f = join(d, "master.key");
    writeFileSync(f, serializeHeader(h));
    const r = readKeyFile(f, TEST_LIMITS)!;
    expect(r).toEqual({ kind: "passphrase", header: h });
    const dek = await unwrapKey(h, PASS, { argon2: nodeArgon2id, limits: TEST_LIMITS });
    expect(dek?.equals(DEK)).toBe(true);
    expect(await unwrapKey(h, "wrong passphrase!!", { argon2: nodeArgon2id, limits: TEST_LIMITS })).toBeNull();
  });

  it("NFC 和 NFD 写法的同一个口令都能解开", async () => {
    const nfc = "café crème brûlée façade".normalize("NFC");
    const nfd = nfc.normalize("NFD");
    expect(nfd).not.toBe(nfc);
    const h = await wrapped(nfd);
    expect((await unwrapKey(h, nfc, { argon2: nodeArgon2id, limits: TEST_LIMITS }))?.equals(DEK)).toBe(true);
    expect((await unwrapKey(h, nfd, { argon2: nodeArgon2id, limits: TEST_LIMITS }))?.equals(DEK)).toBe(true);
  });

  it("改文件头里的每个字段，解包装都失败（参数、盐、keyId 在附加认证数据里）", async () => {
    const h = await wrapped();
    const other = (b64: string) => {
      const b = Buffer.from(b64, "base64");
      b[0] = b[0]! ^ 1;
      return b.toString("base64");
    };
    const tampered: PassphraseHeader[] = [
      { ...h, keyId: "0".repeat(32) },
      { ...h, kdf: { ...h.kdf, memoryKiB: h.kdf.memoryKiB + 8 } },
      { ...h, kdf: { ...h.kdf, passes: h.kdf.passes + 1 } },
      { ...h, kdf: { ...h.kdf, parallelism: h.kdf.parallelism + 1 } },
      { ...h, kdf: { ...h.kdf, salt: other(h.kdf.salt) } },
      { ...h, wrap: { ...h.wrap, nonce: other(h.wrap.nonce) } },
      { ...h, wrap: { ...h.wrap, ciphertext: other(h.wrap.ciphertext) } },
    ];
    for (const t of tampered) expect(await unwrapKey(t, PASS, { argon2: nodeArgon2id, limits: TEST_LIMITS })).toBeNull();
    // 文本字段（format、version、mode、alg）改了，连解析都过不了
    for (const patch of [{ format: "x" }, { version: 2 }, { mode: "default" }, { kdf: { ...h.kdf, alg: "argon2i" } }, { wrap: { ...h.wrap, alg: "aes" } }, { extra: 1 }]) {
      expect(() => parseKeyFile(serializeHeader({ ...h, ...patch } as PassphraseHeader), "/k", TEST_LIMITS)).toThrow(MasterKeyFileError);
    }
  });

  it("参数超范围（默认的范围）：不调 Argon2 就拒绝", async () => {
    const h = await wrapped(PASS, { memoryKiB: 65536, passes: 3, parallelism: 4 });
    const argon2 = vi.fn<Argon2Fn>(nodeArgon2id);
    const bad: PassphraseHeader[] = [
      { ...h, kdf: { ...h.kdf, memoryKiB: 19455 } },
      { ...h, kdf: { ...h.kdf, memoryKiB: 1048577 } },
      { ...h, kdf: { ...h.kdf, passes: 1 } },
      { ...h, kdf: { ...h.kdf, passes: 11 } },
      { ...h, kdf: { ...h.kdf, parallelism: 0 } },
      { ...h, kdf: { ...h.kdf, parallelism: 17 } },
      { ...h, kdf: { ...h.kdf, salt: Buffer.alloc(15).toString("base64") } },
    ];
    for (const b of bad) {
      expect(() => parseKeyFile(serializeHeader(b), "/k")).toThrow(/不去推导/);
      await expect(unwrapKey(b, PASS, { argon2 })).rejects.toThrow(/不去推导/);
    }
    expect(argon2).not.toHaveBeenCalled();
    // 边界值本身可以
    expect(() => parseKeyFile(serializeHeader({ ...h, kdf: { ...h.kdf, memoryKiB: 19456, passes: 2, parallelism: 1 } }), "/k")).not.toThrow();
    expect(KDF_LIMITS).toEqual({ memoryKiB: [19456, 1048576], passes: [2, 10], parallelism: [1, 16] });
  });

  it("默认参数真算一次（64 MiB、3 遍、并行 4）", async () => {
    expect(KDF_DEFAULTS).toEqual({ memoryKiB: 65536, passes: 3, parallelism: 4 });
    const t0 = performance.now();
    const h = await wrapKey(Buffer.from(DEK), PASS, KDF_DEFAULTS, { argon2: nodeArgon2id });
    const ms = performance.now() - t0;
    expect((await unwrapKey(h, PASS, { argon2: nodeArgon2id }))?.equals(DEK)).toBe(true);
    // 只记下来，不按时间断言（机器不同）
    console.info(`Argon2id 默认参数包装一次 ${ms.toFixed(0)} 毫秒`);
  }, 30_000);

  it("Node 的 argon2id 对得上 RFC 9106 的参考向量", () => {
    const tag = argon2Sync("argon2id", {
      message: Buffer.alloc(32, 1),
      nonce: Buffer.alloc(16, 2),
      secret: Buffer.alloc(8, 3),
      associatedData: Buffer.alloc(12, 4),
      memory: 32,
      passes: 3,
      parallelism: 4,
      tagLength: 32,
    });
    expect(tag.toString("hex")).toBe("0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659");
  });
});

describe("口令的要求", () => {
  it("至少 12 个码点（NFC 之后）、最多 1024 字节、不能全是同一个字符", () => {
    expect(passphraseProblem("short")).toMatch(/至少/);
    expect(passphraseProblem("一二三四五六七八九十十一")).toBeNull();
    expect(passphraseProblem("一二三四五六七八九十十")).toMatch(/至少/);
    expect(passphraseProblem("aaaaaaaaaaaaaaaa")).toMatch(/同一个字符/);
    expect(passphraseProblem("字文".repeat(171))).toMatch(/1024/);
    expect(passphraseProblem("字文".repeat(170) + "字")).toBeNull();
    // NFD 写法的 é 是两个码点，NFC 之后是一个：按 NFC 算
    expect(passphraseProblem("é".normalize("NFD").repeat(6) + "abcde")).toMatch(/至少/);
  });
});

describe(".next", () => {
  it("独占写（0600），已有的不覆盖；改名替换", async () => {
    const d = tmp();
    const f = join(d, "keys", "master.key");
    writeNextFile(f, Buffer.from("first"));
    expect(readFileSync(nextFileOf(f), "utf8")).toBe("first");
    if (process.platform !== "win32") expect(statSync(nextFileOf(f)).mode & 0o777).toBe(0o600);
    expect(() => writeNextFile(f, Buffer.from("second"))).toThrow(/上次的切换还没收尾/);
    await replaceWithNext(f);
    expect(readFileSync(f, "utf8")).toBe("first");
    expect(existsSync(nextFileOf(f))).toBe(false);
    expect(removeNextFile(f)).toBe(false);
  });

  it("Windows 上改名被占用时重试 5 次，间隔从 100 毫秒起翻倍；别的平台不重试", async () => {
    const waits: number[] = [];
    let calls = 0;
    const busy = Object.assign(new Error("busy"), { code: "EBUSY" });
    await replaceWithNext("/x/master.key", {
      platform: "win32",
      rename: () => {
        calls += 1;
        if (calls < 4) throw busy;
      },
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect(waits).toEqual([100, 200, 400]);
    calls = 0;
    waits.length = 0;
    await expect(
      replaceWithNext("/x/master.key", {
        platform: "win32",
        rename: () => {
          calls += 1;
          throw busy;
        },
        sleep: async (ms) => {
          waits.push(ms);
        },
      }),
    ).rejects.toThrow("busy");
    expect(waits).toEqual([100, 200, 400, 800, 1600]);
    expect(calls).toBe(6);
    await expect(replaceWithNext("/x/master.key", { platform: "linux", rename: () => { throw busy; } })).rejects.toThrow("busy");
  });
});

describe("crypto.ts：交给 noble 的是主密钥本身", () => {
  it("加密、解密都直接传这个 Buffer，不复制", () => {
    const key = Buffer.from(DEK);
    const seen: Uint8Array[] = [];
    const cipher: CipherFactory = (k, n, a) => {
      seen.push(k);
      return defaultCipher(k, n, a);
    };
    const { ciphertext, nonce } = encryptValue(key, "v-123456", undefined, cipher);
    expect(decryptValue(key, ciphertext, nonce, cipher)).toBe("v-123456");
    expect(seen).toHaveLength(2);
    expect(seen.every((k) => k === key)).toBe(true);
  });
});
