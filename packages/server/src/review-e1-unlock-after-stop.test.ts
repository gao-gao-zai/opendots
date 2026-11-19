// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createOpenDots, type OpenDots } from "./app.ts";
import { createProcessManager } from "./process/index.ts";
import { nodeArgon2id, type Argon2Fn } from "./secrets/key-file.ts";
import { TEST_KDF, TEST_KDF_LIMITS } from "./secrets/testing.ts";

const PASS = "seven walnut trees beside the lake";
const apps: OpenDots[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.stop().catch(() => {});
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function make(root: string, argon2?: Argon2Fn): OpenDots {
  const a = createOpenDots({
    dataDir: join(root, "data"), masterKeyFile: join(root, "keys", "master.key"),
    hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(root, "home"), USERPROFILE: join(root, "home") },
    logger: { info: () => {}, warn: () => {}, error: () => {} }, watchdog: false, createDriver: () => ({}) as never,
    processManager: (deps) => createProcessManager({ ...deps, linux: { force: "pgroup" } }),
    vault: { kdf: { params: TEST_KDF, limits: TEST_KDF_LIMITS, ...(argon2 ? { argon2 } : {}) } },
  });
  apps.push(a);
  return a;
}
describe("review-e1: unlock finishing after stop()", () => {
  it("a closed vault stays locked and holds no DEK", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "od-review-e1u-")));
    dirs.push(root);
    const a = make(root);
    await a.start();
    await a.run("user", { type: "secret.put", payload: { name: "A", ...a.vault.encrypt("sk-review-aaaa") } });
    await a.vault.enablePassphrase(PASS);
    await a.stop();
    apps.splice(apps.indexOf(a), 1);
    let release!: () => void;
    let reachedHold!: () => void;
    const reached = new Promise<void>((r) => (reachedHold = r));
    let hold = false;
    const gated: Argon2Fn = async (p) => {
      if (!hold) return nodeArgon2id(p);
      reachedHold();
      await new Promise<void>((r) => (release = r));
      return nodeArgon2id(p);
    };
    const b = make(root, gated);
    await b.startLocked();
    expect(b.gate()).toBe("locked");
    hold = true;
    const unlocking = b.vault.unlock(PASS).then(() => "ok", (e: Error) => `err ${e.name}`);
    await reached;
    await b.stop();
    apps.splice(apps.indexOf(b), 1);
    release();
    console.log("late unlock result:", await unlocking);
    console.log("vault status after stop:", b.vault.status(), "handoverKey:", b.vault.handoverKey()?.toString("hex"));
    expect(b.vault.isLocked()).toBe(true);
    expect(b.vault.handoverKey()).toBeNull();
  }, 30_000);
});
