// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Command, CommandBodyInput, IdKind } from "@opendots/contracts";
import { decide } from "@opendots/core";
import { afterEach, expect, it } from "vitest";
import { CommandBus } from "./bus/command-bus.ts";
import { openDatabase, type Db } from "./db/database.ts";
import { ensureProjections } from "./store/projector.ts";
import { SqliteStore } from "./store/sqlite-store.ts";
import { WrongPassphraseError } from "./secrets/errors.ts";
import { nodeArgon2id, readKeyFile, serializeHeader, wrapKey } from "./secrets/key-file.ts";
import { VaultManager } from "./secrets/manager.ts";
import { TEST_KDF, TEST_KDF_LIMITS } from "./secrets/testing.ts";

const PASS = "a quiet river under the old bridge";
const dirs: string[] = [];
const dbs: Db[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function rig() {
  const dir = mkdtempSync(join(tmpdir(), "od-review-e1-"));
  dirs.push(dir);
  const keyFile = join(dir, "keys", "master.key");
  const db = openDatabase(join(dir, "data", "opendots.db"));
  dbs.push(db);
  ensureProjections(db);
  const store = new SqliteStore(db);
  let n = 0;
  let c = 0;
  const clock = { ms: Date.parse("2026-11-19T00:00:00.000Z") };
  let vaultRef: VaultManager | null = null;
  const warns: string[] = [];
  const bus = new CommandBus({
    db, store, decide,
    clock: { now: () => new Date(clock.ms).toISOString(), nowMs: () => clock.ms },
    ids: { newId: (k: IdKind) => `${k}_${++n}` },
    redact: (b) => vaultRef!.redact(b),
    logger: { error: () => {}, warn: () => {} },
  });
  const make = () => {
    const file = readKeyFile(keyFile, TEST_KDF_LIMITS) ?? undefined;
    const v = new VaultManager({
      keyFile, db, feed: bus, sink: bus, ...(file ? { file } : {}),
      kdf: { params: TEST_KDF, limits: TEST_KDF_LIMITS, argon2: nodeArgon2id },
      nowMs: () => clock.ms, nowIso: () => new Date(clock.ms).toISOString(),
      logger: { warn: (m: string) => { warns.push(m); }, info: () => {} },
    });
    vaultRef = v;
    return v;
  };
  const run = (body: CommandBodyInput, actor: Command["actor"] = "user") =>
    bus.submit({ commandId: `cmd:t:${++c}`, actor, issuedAt: new Date(clock.ms).toISOString(), body: body as Command["body"] });
  let vault = make();
  await run({ type: "vault.record", payload: { keyId: vault.keyId(), mode: "default", reason: "record" } }, "runtime");
  const raw = readKeyFile(keyFile)!;
  if (raw.kind !== "raw") throw new Error("not raw");
  const header = await wrapKey(raw.key, PASS, TEST_KDF, { argon2: nodeArgon2id });
  writeFileSync(keyFile, serializeHeader(header));
  await run({ type: "vault.record", payload: { keyId: header.keyId, mode: "passphrase", reason: "enable_passphrase" } }, "runtime");
  vault.close();
  vault = make();
  return { vault, store, clock, run, warns };
}

it("unlocked: 5 wrong current-passphrase checks must produce a system notice (9.10)", async () => {
  const r = await rig();
  await r.vault.unlock(PASS);
  for (let i = 1; i <= 6; i++) {
    const e = await r.vault.disablePassphrase(`guess number ${i} for the passphrase`).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(WrongPassphraseError);
    r.clock.ms += 120_000;
  }
  expect(r.vault.attempts().failedAttempts).toBe(6);
  console.log("warns:", r.warns);
  const all = r.store.find("notifications", {});
  console.log("all notifications:", all.map((x) => x.kind));
  const alerts = all.filter((x) => x.kind === "vault_unlock_failures");
  expect(alerts).toHaveLength(1);
});

it("control: a locked-path 5 failures then unlock does produce the notice via vault.unlocked", async () => {
  const r = await rig();
  for (let i = 1; i <= 5; i++) {
    await r.vault.unlock(`guess number ${i} for the passphrase`).catch(() => {});
    r.clock.ms += 120_000;
  }
  const res = await r.vault.unlock(PASS);
  await r.run({ type: "vault.unlocked", payload: { failedAttempts: res.failedAttempts } } as CommandBodyInput, "runtime");
  const alerts = r.store.find("notifications", {}).filter((x) => x.kind === "vault_unlock_failures");
  expect(alerts).toHaveLength(1);
});
