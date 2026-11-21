// SPDX-License-Identifier: GPL-3.0-or-later
// review-e1: a carried (handed-over) master key is not zeroed when createOpenDots fails before the vault step
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createOpenDots, type OpenDots } from "./app.ts";
import { createProcessManager } from "./process/index.ts";

const QUIET = { info() {}, warn() {}, error() {} };
const apps: OpenDots[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.stop().catch(() => {});
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const opts = (root: string, unlockedKey: Buffer | null = null) => ({
  dataDir: join(root, "data"),
  masterKeyFile: join(root, "keys", "master.key"),
  port: 0,
  hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(root, "home"), USERPROFILE: join(root, "home") },
  logger: QUIET,
  watchdog: false as const,
  createDriver: () => ({}) as never,
  processManager: (deps: Parameters<typeof createProcessManager>[0]) => createProcessManager({ ...deps, linux: { force: "pgroup" } }),
  unlockedKey,
});

it("instance lock held: createOpenDots throws but leaves the handed-over key un-zeroed", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "od-rev-e1-")));
  dirs.push(root);
  const a = createOpenDots(opts(root));
  apps.push(a);
  await a.start();
  const carried = a.vault.handoverKey()!;
  expect(() => createOpenDots(opts(root, carried))).toThrow();
  expect(carried.equals(Buffer.alloc(32))).toBe(true);
});
