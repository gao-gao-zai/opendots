// SPDX-License-Identifier: GPL-3.0-or-later
// VaultManager 的状态机（m5-spec 9.5、9.7、9.9～9.11），假时钟、小参数的 Argon2，真的命令总线和决策函数：
// 锁定时的兜底；两个解锁同时到一个回 429；等待时间 1、2、4……60 秒；口令错 403；错满 5 次记警告（已解锁时验口令连错还马上发通知）；
// 轮换、关闭后旧主密钥全是零、交给 noble 的是同一个 Buffer；改口令、切回默认、忘了口令重置；切换途中写密钥 409；
// 关闭途中的切换、解锁、重置（settle() 不等还在算 Argon2 的、等写文件那一段；算完发现已关闭就清零放弃，审查 E1-KF-1、E1-MEM-1）。
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Command, CommandBodyInput, IdKind } from "@opendots/contracts";
import { decide } from "@opendots/core";
import { afterEach, describe, expect, it } from "vitest";
import { CommandBus } from "../bus/command-bus.ts";
import { openDatabase, type Db } from "../db/database.ts";
import { ensureProjections } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { defaultCipher, type CipherFactory } from "./crypto.ts";
import { RetryLaterError, VaultBusyError, VaultLockedError, WrongPassphraseError } from "./errors.ts";
import { keyIdOf, nextFileOf, nodeArgon2id, readKeyFile, serializeHeader, wrapKey, type Argon2Fn } from "./key-file.ts";
import { VaultManager, type VaultEvent } from "./manager.ts";
import { TEST_KDF, TEST_KDF_LIMITS } from "./testing.ts";

const T = "2026-11-19T00:00:00.000Z";
const PASS = "a quiet river under the old bridge";
const dirs: string[] = [];
const dbs: Db[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Rig {
  dir: string;
  keyFile: string;
  db: Db;
  store: SqliteStore;
  bus: CommandBus;
  vault: VaultManager;
  clock: { ms: number };
  warns: string[];
  events: VaultEvent[];
  keysSeen: Uint8Array[];
  run(body: CommandBodyInput, actor?: Command["actor"]): ReturnType<CommandBus["submit"]>;
  put(name: string, value: string): Promise<void>;
  reopen(opts?: { unlockedKey?: Buffer | null }): VaultManager;
}

let cmdNo = 0;

/** 起一个密钥库。passphrase 给了就先写一个口令格式的主密钥文件（库里记下 keyId）。 */
async function rig(
  opts: {
    passphrase?: string;
    argon2?: Argon2Fn;
    secrets?: Record<string, string>;
    rename?: (from: string, to: string) => void;
    platform?: NodeJS.Platform;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), "od-vault-"));
  dirs.push(dir);
  const keyFile = join(dir, "keys", "master.key");
  const db = openDatabase(join(dir, "data", "opendots.db"));
  dbs.push(db);
  ensureProjections(db);
  const store = new SqliteStore(db);
  let n = 0;
  const clock = { ms: Date.parse(T) };
  const warns: string[] = [];
  const events: VaultEvent[] = [];
  const keysSeen: Uint8Array[] = [];
  const cipher: CipherFactory = (k, nonce, aad) => {
    keysSeen.push(k);
    return defaultCipher(k, nonce, aad);
  };
  let vaultRef: VaultManager | null = null;
  const bus = new CommandBus({
    db,
    store,
    decide,
    clock: { now: () => new Date(clock.ms).toISOString(), nowMs: () => clock.ms },
    ids: { newId: (k: IdKind) => `${k}_${++n}` },
    redact: (b) => vaultRef!.redact(b),
    logger: { error: () => {}, warn: () => {} },
  });
  const argon2 = opts.argon2 ?? nodeArgon2id;
  const make = (unlockedKey: Buffer | null = null) => {
    const file = readKeyFile(keyFile, TEST_KDF_LIMITS) ?? undefined;
    const v = new VaultManager({
      keyFile,
      db,
      feed: bus,
      sink: bus,
      ...(file ? { file } : {}),
      unlockedKey,
      kdf: { params: TEST_KDF, limits: TEST_KDF_LIMITS, argon2 },
      nowMs: () => clock.ms,
      nowIso: () => new Date(clock.ms).toISOString(),
      cipher,
      ...(opts.rename ? { rename: opts.rename, platform: opts.platform ?? ("linux" as const) } : {}),
      ...(opts.sleep ? { sleep: opts.sleep } : {}),
      logger: { warn: (m) => warns.push(m), info: () => {} },
    });
    v.subscribe((e) => events.push(e));
    vaultRef = v;
    return v;
  };
  // 先用默认模式建好、记下 keyId、放进密钥，再按需要换成口令格式
  let vault = make();
  const run = (body: CommandBodyInput, actor: Command["actor"] = "user") =>
    bus.submit({ commandId: `cmd:t:${++cmdNo}`, actor, issuedAt: new Date(clock.ms).toISOString(), body: body as Command["body"] });
  const r = await run({ type: "vault.record", payload: { keyId: vault.keyId(), mode: "default", reason: "record" } }, "runtime");
  if (r.status !== "accepted") throw new Error(r.message);
  const put = async (name: string, value: string) => {
    const out = await run({ type: "secret.put", payload: { name, ...vaultRef!.encrypt(value) } });
    if (out.status !== "accepted") throw new Error(out.message);
  };
  for (const [k, v] of Object.entries(opts.secrets ?? {})) await put(k, v);
  if (opts.passphrase) {
    const raw = readKeyFile(keyFile)!;
    if (raw.kind !== "raw") throw new Error("不是原始格式");
    const header = await wrapKey(raw.key, opts.passphrase, TEST_KDF, { argon2: nodeArgon2id });
    writeFileSync(keyFile, serializeHeader(header));
    await run({ type: "vault.record", payload: { keyId: header.keyId, mode: "passphrase", reason: "enable_passphrase" } }, "runtime");
    vault.close();
    vault = make();
  }
  return { dir, keyFile, db, store, bus, vault, clock, warns, events, keysSeen, run, put, reopen: (o = {}) => make(o.unlockedKey ?? null) };
}

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe("锁定状态（口令模式刚启动）", () => {
  it("redact 抛 VaultLockedError、总线拒绝命令；redactText 原样返回（只换平台令牌）、values() 为空；encrypt、reveal 抛", async () => {
    const r = await rig({ passphrase: PASS, secrets: { K: "sk-locked-secret-1" } });
    const v = r.vault;
    expect(v.status()).toBe("locked");
    expect(() => v.redact({ type: "settings.updated", payload: {} } as never)).toThrow(VaultLockedError);
    const out = await r.run({ type: "notification.read", payload: { notificationId: "ntf_x" } });
    expect(out.status).toBe("rejected");
    expect(v.values()).toEqual([]);
    expect(v.redactText("值 sk-locked-secret-1")).toBe("值 sk-locked-secret-1");
    expect(() => v.encrypt("x")).toThrow(VaultLockedError);
    expect(() => v.reveal("K")).toThrow(VaultLockedError);
    expect(v.handoverKey()).toBeNull();
    expect(v.info()).toMatchObject({ mode: "passphrase", state: "locked", secretCount: 1, undecryptable: [], kdf: { alg: "argon2id", ...TEST_KDF } });
    expect(JSON.stringify(v.info())).not.toContain("salt");
  });

  it("口令对了：解锁，通知一次，之后能解密、脱敏", async () => {
    const r = await rig({ passphrase: PASS, secrets: { K: "sk-locked-secret-1" } });
    expect(await r.vault.unlock(PASS)).toEqual({ failedAttempts: 0 });
    expect(r.vault.status()).toBe("unlocked");
    expect(r.events).toEqual([{ type: "unlocked", failedAttempts: 0, via: "passphrase" }]);
    expect(r.vault.reveal("K")).toBe("sk-locked-secret-1");
    expect(r.vault.redactText("值 sk-locked-secret-1")).toBe("值 ‹secret:K›");
    await expect(r.vault.unlock(PASS)).rejects.toMatchObject({ code: "conflict" });
  });
});

describe("防暴力破解（9.10）", () => {
  it("两个解锁同时到：一个回 429 busy", async () => {
    const gateOpen = deferred<void>();
    const slow: Argon2Fn = async (p) => {
      await gateOpen.promise;
      return nodeArgon2id(p);
    };
    const r = await rig({ passphrase: PASS, argon2: slow });
    const first = r.vault.unlock(PASS);
    const second = r.vault.unlock(PASS);
    await expect(second).rejects.toBeInstanceOf(VaultBusyError);
    await expect(second).rejects.toMatchObject({ code: "busy" });
    gateOpen.resolve();
    await first;
    expect(r.vault.status()).toBe("unlocked");
  });

  it("口令错 403；错满 3 次以后等 1、2、4……秒，最多 60 秒；没到时间 429 带 retryAfterMs；永不锁死", async () => {
    const r = await rig({ passphrase: PASS });
    const v = r.vault;
    const fail = async () => {
      const e = await v.unlock("wrong passphrase here").catch((x: unknown) => x);
      expect(e).toBeInstanceOf(WrongPassphraseError);
      expect((e as WrongPassphraseError).code).toBe("wrong_passphrase");
      return (e as WrongPassphraseError).details as { failedAttempts: number; retryAfterMs: number };
    };
    expect(await fail()).toEqual({ failedAttempts: 1, retryAfterMs: 0 });
    expect(await fail()).toEqual({ failedAttempts: 2, retryAfterMs: 0 });
    const waits: number[] = [];
    for (let i = 3; i <= 10; i++) {
      const d = await fail();
      expect(d.failedAttempts).toBe(i);
      waits.push(d.retryAfterMs);
      // 没到时间：429，不算 Argon2，不加次数
      const early = await v.unlock(PASS).catch((x: unknown) => x);
      expect(early).toBeInstanceOf(RetryLaterError);
      expect(early).toMatchObject({ code: "busy", retryAfterMs: d.retryAfterMs });
      r.clock.ms += d.retryAfterMs - 1;
      await expect(v.unlock(PASS)).rejects.toBeInstanceOf(RetryLaterError);
      r.clock.ms += 1;
    }
    expect(waits).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
    // 错满 5 次记一条警告（不含口令），只记一次
    expect(r.warns.filter((w) => w.includes("连续错了 5 次"))).toHaveLength(1);
    expect(r.warns.join("\n")).not.toContain("wrong passphrase here");
    // 到时间了，口令对了照样能解锁；解锁时报告错了几次，计数清零
    expect(await v.unlock(PASS)).toEqual({ failedAttempts: 10 });
    expect(v.attempts()).toEqual({ failedAttempts: 0, retryAfterMs: 0 });
  });
});

describe("已解锁时验现在的口令（9.7 最后一段、9.10，审查 E1-UNLOCK-NOTICE-1）", () => {
  it("改口令、轮换、切回默认验口令也计数、也要等；错满 5 次马上发一条通知（只发一次），密钥库还是解锁的", async () => {
    const r = await rig({ passphrase: PASS, secrets: { A: "sk-guess-aaaa" } });
    await r.vault.unlock(PASS);
    const alerts = () => r.store.find("notifications", { kind: "vault_unlock_failures" });
    for (let i = 1; i <= 3; i++) {
      await expect(r.vault.changePassphrase(`wrong guess ${i} for it`, "another long passphrase")).rejects.toBeInstanceOf(WrongPassphraseError);
    }
    // 错满 3 次以后要等 1 秒：没到时间 429
    await expect(r.vault.rotate("wrong guess 4 for it")).rejects.toBeInstanceOf(RetryLaterError);
    r.clock.ms += 1000;
    await expect(r.vault.rotate("wrong guess 4 for it")).rejects.toBeInstanceOf(WrongPassphraseError);
    r.clock.ms += 2000;
    expect(alerts()).toHaveLength(0);
    await expect(r.vault.disablePassphrase("wrong guess 5 for it")).rejects.toBeInstanceOf(WrongPassphraseError);
    expect(alerts()).toHaveLength(1);
    expect(r.warns.filter((w) => w.includes("连续错了 5 次"))).toHaveLength(1);
    r.clock.ms += 4000;
    await expect(r.vault.disablePassphrase("wrong guess 6 for it")).rejects.toBeInstanceOf(WrongPassphraseError);
    expect(alerts()).toHaveLength(1);
    expect(r.vault.attempts().failedAttempts).toBe(6);
    expect(r.vault.status()).toBe("unlocked");
    expect(r.vault.reveal("A")).toBe("sk-guess-aaaa");
    // 没发 vault.unlocked：设置页"上次启动时有 N 次口令错误"只算解锁前的
    expect(r.vault.info().lastUnlockFailedAttempts).toBeNull();
  });
});

describe("主密钥清零、交给 noble 的是同一个 Buffer（9.5）", () => {
  it("关闭后，交给 noble 的主密钥全是零（就是密钥库里那个 Buffer，没有复制）", async () => {
    const r = await rig({ secrets: { K: "sk-zero-check-1" } });
    r.keysSeen.length = 0;
    r.vault.refresh();
    expect(r.vault.reveal("K")).toBe("sk-zero-check-1");
    r.vault.encrypt("another");
    const seen = [...r.keysSeen];
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen).size).toBe(1);
    expect(seen[0]!.some((b) => b !== 0)).toBe(true);
    r.vault.close();
    expect(seen[0]!.every((b) => b === 0)).toBe(true);
  });

  it("轮换以后旧主密钥全是零；新主密钥解得开所有密钥，主密钥文件换成新的", async () => {
    const r = await rig({ secrets: { A: "sk-rotate-aaaa", B: "sk-rotate-bbbb" } });
    r.keysSeen.length = 0;
    r.vault.refresh();
    r.vault.values();
    const oldKey = r.keysSeen[0]!;
    const oldId = r.vault.keyId();
    const res = await r.vault.rotate();
    expect(res.secrets).toBe(2);
    expect(res.keyId).not.toBe(oldId);
    expect(oldKey.every((b) => b === 0)).toBe(true);
    expect(r.vault.reveal("A")).toBe("sk-rotate-aaaa");
    const file = readKeyFile(r.keyFile)!;
    expect(file.kind === "raw" && keyIdOf(file.key)).toBe(res.keyId);
    expect(r.store.platformState("vault")).toMatchObject({ keyId: res.keyId, mode: "default", reason: "rotate" });
    // 换成新的主密钥以后另起一个密钥库也能解开
    r.vault.close();
    const again = r.reopen();
    expect(again.reveal("B")).toBe("sk-rotate-bbbb");
  });
});

describe("切换（9.7）", () => {
  it("默认 → 口令：新主密钥用口令包装；重开后锁定，口令解得开；切换前就有的密钥列为还没换", async () => {
    const r = await rig({ secrets: { A: "sk-enable-aaaa" } });
    await expect(r.vault.enablePassphrase("short")).rejects.toMatchObject({ code: "bad_request" });
    const res = await r.vault.enablePassphrase(PASS);
    expect(r.vault.mode()).toBe("passphrase");
    expect(readFileSync(r.keyFile, "utf8")).toContain('"mode": "passphrase"');
    expect(r.store.platformState("vault")).toMatchObject({ keyId: res.keyId, mode: "passphrase", reason: "enable_passphrase" });
    expect(r.vault.info()).toMatchObject({ notReplaced: ["A"], replaced: [] });
    await r.put("A", "sk-enable-new-aaaa");
    // 切换以后新加的不算"切换前就有"，两边都不列；更新过的 A 标"已换"（审查 F-05）
    await r.put("C", "sk-enable-cccc");
    expect(r.vault.info()).toMatchObject({ notReplaced: [], replaced: ["A"] });
    r.vault.close();
    const v2 = r.reopen();
    expect(v2.status()).toBe("locked");
    await v2.unlock(PASS);
    expect(v2.reveal("A")).toBe("sk-enable-new-aaaa");
  });

  it("切换途中（busy）：写密钥抛 409，另一个切换也 409；做完恢复", async () => {
    const hold = deferred<void>();
    let holding = true;
    const slow: Argon2Fn = async (p) => {
      if (holding) await hold.promise;
      return nodeArgon2id(p);
    };
    const r = await rig({ secrets: { A: "sk-busy-aaaa" }, argon2: slow });
    const p = r.vault.enablePassphrase(PASS);
    expect(r.vault.status()).toBe("busy");
    expect(() => r.vault.encrypt("x")).toThrow(VaultBusyError);
    await expect(r.vault.rotate()).rejects.toMatchObject({ code: "conflict" });
    holding = false;
    hold.resolve();
    await p;
    expect(r.vault.status()).toBe("unlocked");
    expect(() => r.vault.encrypt("x")).not.toThrow();
  });

  it("改口令要现在的口令；不换主密钥、不动密文；旧口令再也解不开", async () => {
    const r = await rig({ passphrase: PASS, secrets: { A: "sk-change-aaaa" } });
    await r.vault.unlock(PASS);
    const id = r.vault.keyId();
    const ctBefore = r.db.get<{ c: Uint8Array }>("SELECT ciphertext AS c FROM secrets WHERE secret_id = 'A'")!.c;
    await expect(r.vault.changePassphrase("not the passphrase", "another long passphrase")).rejects.toBeInstanceOf(WrongPassphraseError);
    await r.vault.changePassphrase(PASS, "another long passphrase");
    expect(r.vault.keyId()).toBe(id);
    expect(Buffer.from(r.db.get<{ c: Uint8Array }>("SELECT ciphertext AS c FROM secrets WHERE secret_id = 'A'")!.c).equals(Buffer.from(ctBefore))).toBe(true);
    expect(r.store.platformState("vault")).toMatchObject({ keyId: id, reason: "change_passphrase" });
    r.vault.close();
    const v2 = r.reopen();
    await expect(v2.unlock(PASS)).rejects.toBeInstanceOf(WrongPassphraseError);
    await v2.unlock("another long passphrase");
    expect(v2.reveal("A")).toBe("sk-change-aaaa");
  });

  it("口令 → 默认：主密钥原样写成原始格式，不轮换", async () => {
    const r = await rig({ passphrase: PASS, secrets: { A: "sk-disable-aaaa" } });
    await r.vault.unlock(PASS);
    const id = r.vault.keyId();
    await r.vault.disablePassphrase(PASS);
    const f = readKeyFile(r.keyFile)!;
    expect(f.kind).toBe("raw");
    expect(f.kind === "raw" && keyIdOf(f.key)).toBe(id);
    expect(r.store.platformState("vault")).toMatchObject({ keyId: id, mode: "default", reason: "disable_passphrase" });
  });

  it("口令模式下轮换要输现在的口令", async () => {
    const r = await rig({ passphrase: PASS, secrets: { A: "sk-prot-aaaa" } });
    await r.vault.unlock(PASS);
    await expect(r.vault.rotate()).rejects.toMatchObject({ code: "bad_request" });
    await expect(r.vault.rotate("not the passphrase")).rejects.toBeInstanceOf(WrongPassphraseError);
    const res = await r.vault.rotate(PASS);
    expect(r.store.platformState("vault")).toMatchObject({ keyId: res.keyId, mode: "passphrase", reason: "rotate" });
    r.vault.close();
    const v2 = r.reopen();
    await v2.unlock(PASS);
    expect(v2.reveal("A")).toBe("sk-prot-aaaa");
  });

  it("第 5 步改名一直不成：内存里已经是新的，照常运行；不能再切换，.next 留给重启时补做", async () => {
    const r = await rig({
      secrets: { A: "sk-rename-aaaa" },
      rename: () => {
        throw Object.assign(new Error("占用"), { code: "EBUSY" });
      },
    });
    const res = await r.vault.rotate();
    expect(r.vault.info().renamePending).toBe(true);
    expect(r.vault.keyId()).toBe(res.keyId);
    expect(r.vault.reveal("A")).toBe("sk-rename-aaaa");
    const next = readKeyFile(nextFileOf(r.keyFile))!;
    expect(next.kind === "raw" && keyIdOf(next.key)).toBe(res.keyId);
    await expect(r.vault.rotate()).rejects.toMatchObject({ code: "conflict" });
    expect(r.warns.some((w) => w.includes("主密钥文件没换成"))).toBe(true);
  });
});

describe("关闭途中的切换、解锁、重置（审查 E1-KF-1、E1-MEM-1）", () => {
  /** 布防以后第 n 次调 Argon2 时停住，等放开。 */
  function holdingArgon2() {
    let armed = 0;
    let calls = 0;
    const reached = deferred<void>();
    const release = deferred<void>();
    const fn: Argon2Fn = async (p) => {
      if (armed > 0 && ++calls === armed) {
        reached.resolve();
        await release.promise;
      }
      return nodeArgon2id(p);
    };
    return {
      fn,
      arm: (n: number) => {
        armed = n;
        calls = 0;
      },
      reached: reached.promise,
      release: () => release.resolve(),
    };
  }

  const NEW_PASS = "another long passphrase";
  const cases: { name: string; passphrase: boolean; at: number; op: (v: VaultManager) => Promise<unknown> }[] = [
    { name: "开启口令（包装新主密钥时）", passphrase: false, at: 1, op: (v) => v.enablePassphrase(PASS) },
    { name: "口令模式下轮换（核对口令时）", passphrase: true, at: 1, op: (v) => v.rotate(PASS) },
    { name: "口令模式下轮换（包装新主密钥时）", passphrase: true, at: 2, op: (v) => v.rotate(PASS) },
    { name: "改口令（核对口令时）", passphrase: true, at: 1, op: (v) => v.changePassphrase(PASS, NEW_PASS) },
    { name: "改口令（用新口令包装时）", passphrase: true, at: 2, op: (v) => v.changePassphrase(PASS, NEW_PASS) },
    { name: "关闭口令（核对口令时）", passphrase: true, at: 1, op: (v) => v.disablePassphrase(PASS) },
  ];
  for (const c of cases) {
    it(`${c.name}：settle() 不等它；算完发现已经关闭就放弃，主密钥文件、库里的记录都不动`, async () => {
      const h = holdingArgon2();
      const r = await rig({ secrets: { A: "sk-closing-aaaa" }, argon2: h.fn, ...(c.passphrase ? { passphrase: PASS } : {}) });
      if (c.passphrase) await r.vault.unlock(PASS);
      const fileBefore = readFileSync(r.keyFile);
      const stateBefore = r.store.platformState("vault");
      h.arm(c.at);
      const op = c.op(r.vault).then(
        () => null,
        (e: unknown) => e,
      );
      await h.reached;
      // 正常关闭的顺序：settle()（不等还在算 Argon2 的），再 close()（主密钥清零）
      await r.vault.settle();
      r.vault.close();
      h.release();
      expect(await op).toMatchObject({ code: "maintenance" });
      expect(readFileSync(r.keyFile).equals(fileBefore)).toBe(true);
      expect(existsSync(nextFileOf(r.keyFile))).toBe(false);
      expect(r.store.platformState("vault")).toEqual(stateBefore);
      expect(r.vault.isLocked()).toBe(true);
      expect(r.vault.handoverKey()).toBeNull();
      // 主密钥文件还是原来那个：原来的口令（或原始格式）照样解得开
      const v2 = r.reopen();
      if (c.passphrase) await v2.unlock(PASS);
      expect(v2.reveal("A")).toBe("sk-closing-aaaa");
    });
  }

  it("已经开始写 .next 的那一段：settle() 等它提交完、改名完；之后不再开始新的切换（maintenance）", async () => {
    const sleeping = deferred<void>();
    const wake = deferred<void>();
    let renames = 0;
    const r = await rig({
      secrets: { A: "sk-settle-aaaa" },
      platform: "win32",
      // 第一次改名被占用：replaceWithNext 睡一会儿再试，睡在这里停住
      rename: (from, to) => {
        if (++renames === 1) throw Object.assign(new Error("占用"), { code: "EBUSY" });
        renameSync(from, to);
      },
      sleep: async () => {
        sleeping.resolve();
        await wake.promise;
      },
    });
    const rotating = r.vault.rotate();
    await sleeping.promise;
    let settled = false;
    const s = r.vault.settle().then(() => {
      settled = true;
    });
    await new Promise((res) => setTimeout(res, 20));
    expect(settled).toBe(false);
    wake.resolve();
    const res = await rotating;
    await s;
    const f = readKeyFile(r.keyFile)!;
    expect(f.kind === "raw" && keyIdOf(f.key)).toBe(res.keyId);
    expect(existsSync(nextFileOf(r.keyFile))).toBe(false);
    expect(r.store.platformState("vault")).toMatchObject({ keyId: res.keyId, reason: "rotate" });
    expect(r.vault.reveal("A")).toBe("sk-settle-aaaa");
    await expect(r.vault.rotate()).rejects.toMatchObject({ code: "maintenance" });
    await expect(r.vault.enablePassphrase(PASS)).rejects.toMatchObject({ code: "maintenance" });
  });

  it("解锁算 Argon2 期间关闭：算完把主密钥清零、抛 maintenance；关闭的密钥库还是锁着，不通知解锁", async () => {
    const h = holdingArgon2();
    const r = await rig({ passphrase: PASS, secrets: { A: "sk-late-unlock" }, argon2: h.fn });
    h.arm(1);
    const op = r.vault.unlock(PASS).then(
      () => null,
      (e: unknown) => e,
    );
    await h.reached;
    await r.vault.settle();
    r.vault.close();
    h.release();
    expect(await op).toMatchObject({ code: "maintenance" });
    expect(r.vault.isLocked()).toBe(true);
    expect(r.vault.status()).toBe("locked");
    expect(r.vault.handoverKey()).toBeNull();
    expect(r.events).toEqual([]);
  });

  it("重置成口令模式、算 Argon2 期间关闭：新主密钥清零、抛 maintenance；主密钥文件和密钥都不动", async () => {
    const h = holdingArgon2();
    const r = await rig({ passphrase: PASS, secrets: { A: "sk-late-reset" }, argon2: h.fn });
    const fileBefore = readFileSync(r.keyFile);
    const stateBefore = r.store.platformState("vault");
    h.arm(1);
    const op = r.vault.reset({ confirmText: "放弃 1 个密钥", mode: "passphrase", passphrase: "a brand new passphrase" }).then(
      () => null,
      (e: unknown) => e,
    );
    await h.reached;
    await r.vault.settle();
    r.vault.close();
    h.release();
    expect(await op).toMatchObject({ code: "maintenance" });
    expect(r.vault.isLocked()).toBe(true);
    expect(r.events).toEqual([]);
    expect(readFileSync(r.keyFile).equals(fileBefore)).toBe(true);
    expect(existsSync(nextFileOf(r.keyFile))).toBe(false);
    expect(r.store.platformState("vault")).toEqual(stateBefore);
    expect(r.db.get<{ n: number }>("SELECT count(*) AS n FROM secrets")!.n).toBe(1);
  });

  it("settle() 之后（静默）：新的解锁、重置都回 maintenance，不去算 Argon2", async () => {
    let argonCalls = 0;
    const counting: Argon2Fn = async (p) => {
      argonCalls += 1;
      return nodeArgon2id(p);
    };
    const r = await rig({ passphrase: PASS, secrets: { A: "sk-settled" }, argon2: counting });
    await r.vault.settle();
    await expect(r.vault.unlock(PASS)).rejects.toMatchObject({ code: "maintenance" });
    await expect(r.vault.reset({ confirmText: "放弃 1 个密钥", mode: "default" })).rejects.toMatchObject({ code: "maintenance" });
    expect(argonCalls).toBe(0);
    expect(r.vault.isLocked()).toBe(true);
  });
});

describe("忘了口令（9.11）", () => {
  it("只在锁定时；确认文字要对；放弃所有密钥，换新主密钥，通知一次", async () => {
    const r = await rig({ passphrase: PASS, secrets: { A: "sk-reset-aaaa", B: "sk-reset-bbbb" } });
    await expect(r.vault.reset({ confirmText: "放弃 1 个密钥", mode: "default" })).rejects.toMatchObject({ code: "bad_request" });
    const res = await r.vault.reset({ confirmText: "放弃 2 个密钥", mode: "default" });
    expect(res.deleted).toEqual(["A", "B"]);
    expect(r.vault.status()).toBe("unlocked");
    expect(r.vault.mode()).toBe("default");
    expect(r.events.at(-1)).toEqual({ type: "unlocked", failedAttempts: 0, via: "reset" });
    expect(r.store.platformState("vault")).toMatchObject({ keyId: res.keyId, mode: "default", reason: "reset" });
    expect(r.db.get<{ n: number }>("SELECT count(*) AS n FROM secrets")!.n).toBe(0);
    expect(r.store.find("notifications", { kind: "vault_reset" })).toHaveLength(1);
    expect(readKeyFile(r.keyFile)!.kind).toBe("raw");
    expect(() => readFileSync(nextFileOf(r.keyFile))).toThrow();
    await expect(r.vault.reset({ confirmText: "放弃 0 个密钥", mode: "default" })).rejects.toMatchObject({ code: "conflict" });
  });

  it("重置成口令模式：新口令要合要求；重开后用新口令解锁", async () => {
    const r = await rig({ passphrase: PASS, secrets: { A: "sk-reset-aaaa" } });
    await expect(r.vault.reset({ confirmText: "放弃 1 个密钥", mode: "passphrase", passphrase: "short" })).rejects.toMatchObject({ code: "bad_request" });
    await r.vault.reset({ confirmText: "放弃 1 个密钥", mode: "passphrase", passphrase: "a brand new passphrase" });
    r.vault.close();
    const v2 = r.reopen();
    expect(v2.status()).toBe("locked");
    await v2.unlock("a brand new passphrase");
  });
});

describe("同进程重启交过来的主密钥", () => {
  it("和口令格式文件头的 keyId 对得上：直接是解锁状态；对不上：清零，照常锁定", async () => {
    const r = await rig({ passphrase: PASS, secrets: { A: "sk-handover-a" } });
    await r.vault.unlock(PASS);
    const key = r.vault.handoverKey()!;
    r.vault.close();
    const v2 = r.reopen({ unlockedKey: key });
    expect(v2.status()).toBe("unlocked");
    expect(v2.reveal("A")).toBe("sk-handover-a");
    v2.close();
    expect(key.every((b) => b === 0)).toBe(true);
    const wrong = Buffer.alloc(32, 7);
    const v3 = r.reopen({ unlockedKey: wrong });
    expect(v3.status()).toBe("locked");
    expect(wrong.every((b) => b === 0)).toBe(true);
  });
});
