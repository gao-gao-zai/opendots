// SPDX-License-Identifier: GPL-3.0-or-later
// review-e1: an unlock whose Argon2 finishes after stop() leaves the DEK in the closed vault
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createOpenDots, type OpenDots } from "./app.ts";
import { createProcessManager } from "./process/index.ts";
import { nodeArgon2id, type Argon2Fn } from "./secrets/key-file.ts";
import { TEST_KDF, TEST_KDF_LIMITS } from "./secrets/testing.ts";

const PASS = "orange kites over the harbour wall";
const QUIET = { info() {}, warn() {}, error() {} };
const apps: OpenDots[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.stop().catch(() => {});
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function make(root: string, argon2?: Argon2Fn): OpenDots {
  const a = createOpenDots({
    dataDir: join(root, "data"),
    masterKeyFile: join(root, "keys", "master.key"),
    port: 0,
    hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(root, "home"), USERPROFILE: join(root, "home") },
    logger: QUIET,
    watchdog: false,
    createDriver: () => ({}) as never,
    processManager: (deps) => createProcessManager({ ...deps, linux: { force: "pgroup" } }),
    vault: { kdf: { params: TEST_KDF, limits: TEST_KDF_LIMITS, ...(argon2 ? { argon2 } : {}) } },
  });
  apps.push(a);
  return a;
}

it("unlock() whose Argon2 finishes after stop(): the closed vault must not end up holding the DEK", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "od-rev-e1-")));
  dirs.push(root);
  const a = make(root);
  await a.start();
  await a.vault.enablePassphrase(PASS);
  await a.stop();
  apps.splice(apps.indexOf(a), 1);

  let gateArgon = false;
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  const slow: Argon2Fn = async (p) => {
    if (gateArgon) await released;
    return nodeArgon2id(p);
  };
  const b = make(root, slow);
  await b.start();
  expect(b.gate()).toBe("locked");
  gateArgon = true;
  const unlocking = b.vault.unlock(PASS);
  await new Promise((r) => setTimeout(r, 20));
  await b.stop();
  apps.splice(apps.indexOf(b), 1);
  release();
  await unlocking.catch(() => {});
  const leaked = b.vault.handoverKey();
  expect({ isLocked: b.vault.isLocked(), leakedKeyBytes: leaked?.length ?? 0 }).toEqual({ isLocked: true, leakedKeyBytes: 0 });
});
