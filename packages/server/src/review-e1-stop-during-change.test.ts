// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createOpenDots, type OpenDots } from "./app.ts";
import { createProcessManager } from "./process/index.ts";
import { nodeArgon2id, readKeyFile, type Argon2Fn } from "./secrets/key-file.ts";
import { TEST_KDF, TEST_KDF_LIMITS } from "./secrets/testing.ts";

const PASS = "seven walnut trees beside the lake";
const NEW_PASS = "a brand new passphrase for review";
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
describe("review-e1: stop() during change-passphrase Argon2", () => {
  it("the master key file must still unwrap to the real DEK after a graceful stop mid-change", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "od-review-e1-")));
    dirs.push(root);
    const keyFile = join(root, "keys", "master.key");
    const a = make(root);
    await a.start();
    const put = await a.run("user", { type: "secret.put", payload: { name: "A", ...a.vault.encrypt("sk-review-aaaa") } });
    expect(put.status).toBe("accepted");
    await a.vault.enablePassphrase(PASS);
    await a.stop();
    apps.splice(apps.indexOf(a), 1);
    let hold = false;
    let release!: () => void;
    let reachedHold!: () => void;
    const reached = new Promise<void>((r) => (reachedHold = r));
    const gated: Argon2Fn = async (p) => {
      if (hold) { reachedHold(); await new Promise<void>((r) => (release = r)); }
      return nodeArgon2id(p);
    };
    const b = make(root, gated);
    await b.start();
    await b.vault.unlock(PASS);
    await b.whenOpen();
    expect(b.vault.reveal("A")).toBe("sk-review-aaaa");
    const changing = b.vault.changePassphrase(PASS, NEW_PASS);
    hold = true;
    await reached;
    await b.stop();
    apps.splice(apps.indexOf(b), 1);
    release();
    console.log("change result:", await changing.then(() => "ok", (e: Error) => `err ${e.name}: ${e.message}`));
    const f = readKeyFile(keyFile, TEST_KDF_LIMITS)!;
    expect(f.kind).toBe("passphrase");
    const c = make(root);
    await c.start();
    expect(c.gate()).toBe("locked");
    let unlockedWith: string | null = null;
    for (const p of [PASS, NEW_PASS]) {
      try { await c.vault.unlock(p); unlockedWith = p; break; }
      catch (e) { console.log(`unlock with ${p === PASS ? "old" : "new"} passphrase failed: ${(e as Error).name}: ${(e as Error).message}`); }
    }
    expect(unlockedWith).not.toBeNull();
    await c.whenOpen();
    expect(c.vault.reveal("A")).toBe("sk-review-aaaa");
  }, 30_000);
});
