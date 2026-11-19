// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 150（m5-spec 9.7、9.8）：轮换中途崩溃 → 重启 → 第 9.8 节的每种情况都能解开所有密钥。
// 崩溃点：.next 写完、提交之前（提交一直不回）；提交之后、改名之前（提交完一直不回）；改名一直失败（renamePending）；
// 切回默认时改名之后、vault.record 之前；库里没有 keyId 时留下的 .next；都对不上时拒绝启动、两个文件都不动。
// 崩溃用 Scenario.restart({ crash: true })：不走正常退出，卡住的轮换就此丢下。轮换走真的 VaultManager 和命令总线。
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { keyIdOf, nextFileOf, readKeyFile, TEST_KDF_LIMITS, VaultRecoveryError } from "@opendots/server";
import type { Command } from "@opendots/contracts";
import { afterEach, expect, test } from "vitest";
import { Scenario, scenarioMasterKeyFile } from "../src/index.ts";
import { PASS, vaultApp } from "./m5-vault-helpers.ts";

const open: Scenario[] = [];
afterEach(async () => {
  // 后起的先关（它们复用前面那个的临时目录）
  for (const sc of open.splice(0).reverse()) await sc.close().catch(() => {});
});

const SECRETS: Record<string, string> = {
  openai: "sk-s150-openai-aaaaaaaaaaaa",
  deepseek: "sk-s150-deepseek-bbbbbbbbbb",
  brave: "BSA-s150-brave-cccccccccccc",
};

async function seeded(app = vaultApp()): Promise<Scenario> {
  const sc = await Scenario.create({ bare: true, app });
  open.push(sc);
  for (const [k, v] of Object.entries(SECRETS)) await sc.putSecret(k, v);
  return sc;
}

async function restart(sc: Scenario, o: { crash?: boolean; beforeStart?: (dataDir: string) => void } = {}): Promise<Scenario> {
  const next = await sc.restart({ crash: o.crash ?? true, app: vaultApp(), ...(o.beforeStart ? { beforeStart: o.beforeStart } : {}) });
  open.push(next);
  return next;
}

function expectAllSecrets(sc: Scenario): void {
  for (const [k, v] of Object.entries(SECRETS)) expect(sc.app.vault.reveal(k), k).toBe(v);
  expect(sc.app.vault.info().undecryptable).toEqual([]);
}

function fileKeyId(sc: Scenario): string {
  const f = readKeyFile(scenarioMasterKeyFile(sc.root), TEST_KDF_LIMITS)!;
  return f.kind === "raw" ? keyIdOf(f.key) : f.header.keyId;
}

/** 让某种内部命令的提交一直不回（模拟崩溃前的那一刻）；after=true 时先真的提交，再不回。 */
function hangOn(sc: Scenario, type: Command["body"]["type"], after = false): Promise<void> {
  const bus = sc.app.bus;
  const real = bus.submit.bind(bus);
  let reached!: () => void;
  const p = new Promise<void>((r) => (reached = r));
  bus.submit = async (cmd: Command) => {
    if (cmd.body.type !== type) return real(cmd);
    if (after) await real(cmd);
    reached();
    return new Promise(() => {});
  };
  return p;
}

test("场景 150：轮换写完 .next、提交之前崩溃（库 = 文件）：删掉 .next，原来的主密钥解开所有密钥", async () => {
  const sc = await seeded();
  const k1 = sc.app.store.platformState("vault")!.keyId!;
  const stuck = hangOn(sc, "vault.rekey");
  void sc.app.vault.rotate().catch(() => {});
  await stuck;
  expect(existsSync(nextFileOf(scenarioMasterKeyFile(sc.root)))).toBe(true);
  const b = await restart(sc);
  expect(existsSync(nextFileOf(scenarioMasterKeyFile(b.root)))).toBe(false);
  expect(b.app.store.platformState("vault")!.keyId).toBe(k1);
  expect(fileKeyId(b)).toBe(k1);
  expect(b.app.vault.info().notice).toBe("上次的切换没有完成：口令和模式都还是原来的");
  expectAllSecrets(b);
});

test("场景 150：轮换提交之后、改名之前崩溃（库 = .next ≠ 文件）：启动时改名替换，新主密钥解开所有密钥", async () => {
  const sc = await seeded();
  const k1 = sc.app.store.platformState("vault")!.keyId!;
  // vault.rekey 提交了，接下来的改名之前崩溃：让 rekey 提交完不回
  const stuck = hangOn(sc, "vault.rekey", true);
  void sc.app.vault.rotate().catch(() => {});
  await stuck;
  const k2 = sc.app.store.platformState("vault")!.keyId!;
  expect(k2).not.toBe(k1);
  expect(fileKeyId(sc)).toBe(k1);
  const b = await restart(sc);
  expect(existsSync(nextFileOf(scenarioMasterKeyFile(b.root)))).toBe(false);
  expect(fileKeyId(b)).toBe(k2);
  expect(b.app.vault.keyId()).toBe(k2);
  expect(b.app.vault.info().notice).toContain("换上了");
  expectAllSecrets(b);
});

test("场景 150：口令模式下轮换、改名一直失败：照常运行、不能再切换；崩溃重启后改名替换、锁定，口令解锁后解开所有密钥", async () => {
  const sc = await seeded(
    vaultApp({
      rename: () => {
        throw Object.assign(new Error("模拟文件被占用"), { code: "EBUSY" });
      },
    }),
  );
  // 先切到口令模式（这一次改名也失败：先正常重启一次，让 .next 换上）
  await sc.app.vault.enablePassphrase(PASS);
  const mid = await restart(sc, { crash: false });
  expect(mid.app.gate()).toBe("locked");
  await mid.app.vault.unlock(PASS);
  await mid.app.whenOpen();
  expectAllSecrets(mid);
  // 这个服务的改名正常；再起一个改名失败的来轮换
  const failing = await mid.restart({
    crash: false,
    app: vaultApp({
      rename: () => {
        throw Object.assign(new Error("模拟文件被占用"), { code: "EBUSY" });
      },
    }),
  });
  open.push(failing);
  await failing.app.vault.unlock(PASS);
  await failing.app.whenOpen();
  const res = await failing.app.vault.rotate(PASS);
  expect(failing.app.vault.info().renamePending).toBe(true);
  expectAllSecrets(failing);
  await expect(failing.app.vault.rotate(PASS)).rejects.toMatchObject({ code: "conflict" });
  const b = await restart(failing);
  expect(b.app.gate()).toBe("locked");
  expect(existsSync(nextFileOf(scenarioMasterKeyFile(b.root)))).toBe(false);
  expect(fileKeyId(b)).toBe(res.keyId);
  await b.app.vault.unlock(PASS);
  await b.app.whenOpen();
  expectAllSecrets(b);
});

test("场景 150：切回默认时改名之后、vault.record 之前崩溃：以文件为准，补一条 vault.record（recovered），解开所有密钥", async () => {
  const sc = await seeded();
  await sc.app.vault.enablePassphrase(PASS);
  const k = sc.app.vault.keyId();
  const stuck = hangOn(sc, "vault.record");
  void sc.app.vault.disablePassphrase(PASS).catch(() => {});
  await stuck;
  // 文件已经是原始格式，库里记的还是口令模式
  expect(readKeyFile(scenarioMasterKeyFile(sc.root))!.kind).toBe("raw");
  expect(sc.app.store.platformState("vault")!.mode).toBe("passphrase");
  const b = await restart(sc);
  expect(b.app.gate()).toBe("open");
  expect(b.app.store.platformState("vault")).toMatchObject({ mode: "default", keyId: k, reason: "recovered" });
  expectAllSecrets(b);
});

test("场景 150：库里没有 keyId（升级前的库）时留下的 .next：删掉，原来的主密钥解开所有密钥，补记 keyId", async () => {
  const sc = await seeded();
  const keyFile = scenarioMasterKeyFile(sc.root);
  const before = readFileSync(keyFile);
  const b = await restart(sc, {
    crash: false,
    beforeStart: (dataDir) => {
      const db = new DatabaseSync(join(dataDir, "opendots.db"));
      db.exec("DELETE FROM platform_state WHERE key = 'vault'");
      db.close();
      writeFileSync(nextFileOf(keyFile), Buffer.alloc(32, 7), { mode: 0o600 });
    },
  });
  expect(existsSync(nextFileOf(keyFile))).toBe(false);
  expect(readFileSync(keyFile).equals(before)).toBe(true);
  expect(b.app.store.platformState("vault")).toMatchObject({ keyId: keyIdOf(before), mode: "default" });
  expectAllSecrets(b);
});

test("场景 150：都对不上：拒绝启动，报错列出两个文件，两个文件都不动；换回原来的文件后照常启动、解开所有密钥", async () => {
  const sc = await seeded();
  const keyFile = scenarioMasterKeyFile(sc.root);
  const original = readFileSync(keyFile);
  await sc.app.stop();
  writeFileSync(keyFile, Buffer.alloc(32, 3));
  writeFileSync(nextFileOf(keyFile), Buffer.alloc(32, 4), { mode: 0o600 });
  let err: unknown;
  try {
    open.push(await Scenario.create({ dataDir: sc.dataDir, repo: sc.repo, app: vaultApp() }));
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(VaultRecoveryError);
  expect(String((err as Error).message)).toContain(keyFile);
  expect(String((err as Error).message)).toContain(nextFileOf(keyFile));
  expect(readFileSync(keyFile).equals(Buffer.alloc(32, 3))).toBe(true);
  expect(readFileSync(nextFileOf(keyFile)).equals(Buffer.alloc(32, 4))).toBe(true);
  // 你把原来的主密钥文件放回去、清空 .next（空的 .next 一律删掉）：照常启动
  writeFileSync(keyFile, original);
  writeFileSync(nextFileOf(keyFile), "");
  const b = await Scenario.create({ dataDir: sc.dataDir, repo: sc.repo, app: vaultApp() });
  open.push(b);
  expect(existsSync(nextFileOf(keyFile))).toBe(false);
  expectAllSecrets(b);
});
