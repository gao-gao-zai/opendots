// SPDX-License-Identifier: GPL-3.0-or-later
// 密钥库的崩溃恢复（m5-spec 9.8 那张表的每一行）和主密钥编号的启动核对（9.6），走真实的 createOpenDots → start() 顺序：
// 开库、迁移、投影 → 处理 .next → 核对 keyId → 建密钥库（9.9 第 2 步）。轮换在第 5 步（改名）注入失败后模拟崩溃。
// 只用临时目录；不起 HTTP、不起 Codex，进程隔离用进程组。
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createOpenDots, type OpenDots } from "./app.ts";
import { openDatabase } from "./db/database.ts";
import { createProcessManager } from "./process/index.ts";
import { keyIdOf, nextFileOf, nodeArgon2id, readKeyFile, serializeHeader, wrapKey } from "./secrets/key-file.ts";
import { VaultKeyMismatchError, VaultRecoveryError } from "./secrets/recovery.ts";
import { TEST_KDF, TEST_KDF_LIMITS } from "./secrets/testing.ts";

const PASS = "seven walnut trees beside the lake";

const apps: OpenDots[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.stop().catch(() => {});
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Env {
  root: string;
  dataDir: string;
  keyFile: string;
  logs: string[];
}

function env(): Env {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "od-vault-rec-")));
  dirs.push(root);
  return { root, dataDir: join(root, "data"), keyFile: join(root, "keys", "master.key"), logs: [] };
}

function make(e: Env, extra: { rename?: (from: string, to: string) => void } = {}): OpenDots {
  const log = (level: string) => (m: string, d?: unknown) => e.logs.push(`${level} ${m} ${d === undefined ? "" : JSON.stringify(d)}`);
  const a = createOpenDots({
    dataDir: e.dataDir,
    masterKeyFile: e.keyFile,
    hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(e.root, "home"), USERPROFILE: join(e.root, "home") },
    logger: { info: log("info"), warn: log("warn"), error: log("error") },
    watchdog: false,
    createDriver: () => ({}) as never,
    processManager: (deps) => createProcessManager({ ...deps, linux: { force: "pgroup" } }),
    vault: { kdf: { params: TEST_KDF, limits: TEST_KDF_LIMITS }, ...(extra.rename ? { rename: extra.rename } : {}) },
  });
  apps.push(a);
  return a;
}

async function put(a: OpenDots, name: string, value: string): Promise<void> {
  const out = await a.run("user", { type: "secret.put", payload: { name, ...a.vault.encrypt(value) } });
  if (out.status !== "accepted") throw new Error(out.message);
}

async function crash(a: OpenDots): Promise<void> {
  await a.stop({ crash: true });
  apps.splice(apps.indexOf(a), 1);
}

async function stop(a: OpenDots): Promise<void> {
  await a.stop();
  apps.splice(apps.indexOf(a), 1);
}

/** 起一个默认模式的服务，放两个密钥，正常关掉。返回库里记的 keyId。 */
async function seeded(e: Env): Promise<string> {
  const a = make(e);
  await a.start();
  await put(a, "A", "sk-recover-aaaa");
  await put(a, "B", "sk-recover-bbbb");
  const id = a.store.platformState("vault")!.keyId!;
  await stop(a);
  return id;
}

const failingRename = () => {
  throw Object.assign(new Error("模拟改名之前崩溃"), { code: "EIO" });
};

describe("m5-spec 9.8：.next 的崩溃恢复（真实的启动顺序）", () => {
  it("库 = .next ≠ 文件（轮换已提交、改名没做）：启动时改名替换，密钥都解得开", async () => {
    const e = env();
    const k1 = await seeded(e);
    const a = make(e, { rename: failingRename });
    await a.start();
    const res = await a.vault.rotate();
    expect(res.keyId).not.toBe(k1);
    expect(a.vault.info().renamePending).toBe(true);
    await crash(a);
    // 崩溃后：文件还是 K1，.next 是 K2，库里记的是 K2
    expect(existsSync(nextFileOf(e.keyFile))).toBe(true);
    const b = make(e);
    await b.start();
    expect(b.gate()).toBe("open");
    expect(existsSync(nextFileOf(e.keyFile))).toBe(false);
    const f = readKeyFile(e.keyFile)!;
    expect(f.kind === "raw" && keyIdOf(f.key)).toBe(res.keyId);
    expect(b.vault.reveal("A")).toBe("sk-recover-aaaa");
    expect(b.vault.reveal("B")).toBe("sk-recover-bbbb");
    expect(b.vault.info().notice).toContain("换上了");
    expect(e.logs.some((l) => l.includes("已经换上"))).toBe(true);
  });

  it("同一行，目标是口令模式（默认 → 口令，改名之前崩溃）：重启后改名、锁定，口令解得开", async () => {
    const e = env();
    await seeded(e);
    const a = make(e, { rename: failingRename });
    await a.start();
    await a.vault.enablePassphrase(PASS);
    await crash(a);
    const b = make(e);
    await b.start();
    expect(b.gate()).toBe("locked");
    expect(readKeyFile(e.keyFile, TEST_KDF_LIMITS)!.kind).toBe("passphrase");
    await b.vault.unlock(PASS);
    await b.whenOpen();
    expect(b.vault.reveal("A")).toBe("sk-recover-aaaa");
  });

  it("库 = 文件（轮换写好 .next、还没提交就崩溃）：删掉 .next，口令和模式都还是原来的，网页上写明", async () => {
    const e = env();
    const k1 = await seeded(e);
    // 第 1 步写好 .next（一把新的主密钥）、第 2～3 步之间崩溃：库里还是 K1
    writeFileSync(nextFileOf(e.keyFile), Buffer.alloc(32, 9), { mode: 0o600 });
    const b = make(e);
    await b.start();
    expect(existsSync(nextFileOf(e.keyFile))).toBe(false);
    expect(b.vault.keyId()).toBe(k1);
    expect(b.vault.reveal("B")).toBe("sk-recover-bbbb");
    expect(b.vault.info().notice).toBe("上次的切换没有完成：口令和模式都还是原来的");
    expect(e.logs.some((l) => l.includes("上次的切换没有完成"))).toBe(true);
  });

  it("同一行，改口令写好 .next、改名之前崩溃：删掉 .next，旧口令照样能解锁", async () => {
    const e = env();
    await seeded(e);
    const a = make(e);
    await a.start();
    await a.vault.enablePassphrase(PASS);
    await stop(a);
    // 改口令：用新口令重新包装同一个 DEK，写到 .next（keyId 不变），改名之前崩溃
    const b0 = make(e);
    await b0.start();
    await b0.vault.unlock(PASS);
    await b0.whenOpen();
    const dek = b0.vault.handoverKey()!;
    await stop(b0);
    writeFileSync(nextFileOf(e.keyFile), serializeHeader(await wrapKey(dek, "the new passphrase here", TEST_KDF, { argon2: nodeArgon2id })), { mode: 0o600 });
    dek.fill(0);
    const b = make(e);
    await b.start();
    expect(existsSync(nextFileOf(e.keyFile))).toBe(false);
    expect(b.gate()).toBe("locked");
    await b.vault.unlock(PASS);
    await b.whenOpen();
    expect(b.vault.reveal("A")).toBe("sk-recover-aaaa");
  });

  it("库里没有 keyId（从来没提交过轮换）：删掉 .next", async () => {
    const e = env();
    // 全新的数据目录：建好之后没跑第 6 步就关了，再放一个 .next
    const a0 = make(e);
    await stop(a0);
    writeFileSync(nextFileOf(e.keyFile), Buffer.alloc(32, 5), { mode: 0o600 });
    const before = readFileSync(e.keyFile);
    const b = make(e);
    await b.start();
    expect(existsSync(nextFileOf(e.keyFile))).toBe(false);
    expect(readFileSync(e.keyFile).equals(before)).toBe(true);
    // 第 6 步记下了 keyId
    expect(b.store.platformState("vault")).toMatchObject({ keyId: keyIdOf(before), mode: "default", reason: "record" });
  });

  it("都对不上：拒绝启动，两个文件都不动，报错列出路径；实例锁放掉了", async () => {
    const e = env();
    await seeded(e);
    writeFileSync(e.keyFile, Buffer.alloc(32, 3));
    writeFileSync(nextFileOf(e.keyFile), Buffer.alloc(32, 4), { mode: 0o600 });
    const fileBefore = readFileSync(e.keyFile);
    const nextBefore = readFileSync(nextFileOf(e.keyFile));
    let err: unknown;
    try {
      make(e);
    } catch (x) {
      err = x;
    }
    expect(err).toBeInstanceOf(VaultRecoveryError);
    expect((err as Error).message).toContain(e.keyFile);
    expect((err as Error).message).toContain(nextFileOf(e.keyFile));
    expect(readFileSync(e.keyFile).equals(fileBefore)).toBe(true);
    expect(readFileSync(nextFileOf(e.keyFile)).equals(nextBefore)).toBe(true);
    // 实例锁、数据库都放掉了：换回对的文件之后能起来（这里删掉 .next、文件也不对，keyId 核对照样拒绝）
    rmSync(nextFileOf(e.keyFile));
    expect(() => make(e)).toThrow(VaultKeyMismatchError);
  });

  it("改名之后、vault.record 之前崩溃（口令 → 默认）：以文件为准，补一条 vault.record（recovered）", async () => {
    const e = env();
    await seeded(e);
    const a = make(e);
    await a.start();
    await a.vault.enablePassphrase(PASS);
    const dek = a.vault.handoverKey()!;
    await stop(a);
    // 切回默认：DEK 原样写成原始格式、改名替换之后崩溃，库里记的还是口令模式
    writeFileSync(e.keyFile, dek);
    dek.fill(0);
    const b = make(e);
    await b.start();
    expect(b.gate()).toBe("open");
    expect(b.vault.mode()).toBe("default");
    expect(b.store.platformState("vault")).toMatchObject({ mode: "default", reason: "recovered" });
    expect(b.vault.reveal("A")).toBe("sk-recover-aaaa");
  });
});

describe("m5-spec 9.6：主密钥编号的启动核对", () => {
  it("库里有密钥、主密钥文件不是那一把：拒绝启动，什么都不改", async () => {
    const e = env();
    await seeded(e);
    writeFileSync(e.keyFile, Buffer.alloc(32, 8));
    const db0 = readFileSync(join(e.dataDir, "opendots.db"));
    expect(() => make(e)).toThrow(VaultKeyMismatchError);
    expect(readFileSync(e.keyFile).equals(Buffer.alloc(32, 8))).toBe(true);
    expect(readFileSync(join(e.dataDir, "opendots.db")).equals(db0)).toBe(true);
  });

  it("库里一个密钥都没有：换成新的 keyId 记下，照常启动", async () => {
    const e = env();
    const a = make(e);
    await a.start();
    const k1 = a.store.platformState("vault")!.keyId;
    await stop(a);
    writeFileSync(e.keyFile, Buffer.alloc(32, 8));
    const b = make(e);
    await b.start();
    expect(b.store.platformState("vault")!.keyId).toBe(keyIdOf(Buffer.alloc(32, 8)));
    expect(b.store.platformState("vault")!.keyId).not.toBe(k1);
  });

  it("升级后第一次启动（库里还没有 keyId）：都解得开就记下；有解不开的只记日志、列出名字，不能轮换", async () => {
    const e = env();
    await seeded(e);
    // 模拟升级前的库：没有 vault 行；再塞一个用别的主密钥加密的密钥
    const db = openDatabase(join(e.dataDir, "opendots.db"));
    db.run("DELETE FROM platform_state WHERE key = 'vault'");
    db.run("INSERT INTO secrets (secret_id, ciphertext, nonce, updated_at) VALUES ('BAD', ?, ?, '2026-01-01T00:00:00.000Z')", Buffer.alloc(40, 1), Buffer.alloc(24, 2));
    db.close();
    const b = make(e);
    await b.start();
    expect(b.store.platformState("vault")).toBeNull();
    expect(b.vault.info().undecryptable).toEqual(["BAD"]);
    expect(e.logs.some((l) => l.includes("没有记下主密钥编号"))).toBe(true);
    await expect(b.vault.rotate()).rejects.toMatchObject({ code: "invalid_state" });
    await expect(b.vault.enablePassphrase(PASS)).rejects.toMatchObject({ code: "invalid_state" });
    // 删掉解不开的那个，下次启动就记下
    const out = await b.run("user", { type: "secret.delete", payload: { name: "BAD" } });
    expect(out.status).toBe("accepted");
    await stop(b);
    const c = make(e);
    await c.start();
    expect(c.store.platformState("vault")).toMatchObject({ keyId: c.vault.keyId(), mode: "default", reason: "record" });
  });
});
