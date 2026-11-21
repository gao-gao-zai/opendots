// SPDX-License-Identifier: GPL-3.0-or-later
// review-e1: quiesce() while step 6 (unlock) is running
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

function makeApp(): OpenDots {
  const r = realpathSync(mkdtempSync(join(tmpdir(), "od-rev-e1-")));
  dirs.push(r);
  const a = createOpenDots({
    dataDir: join(r, "data"),
    masterKeyFile: join(r, "keys", "master.key"),
    port: 0,
    hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(r, "home"), USERPROFILE: join(r, "home") },
    logger: QUIET,
    watchdog: false,
    createDriver: () => ({}) as never,
    processManager: (deps) => createProcessManager({ ...deps, linux: { force: "pgroup" } }),
  });
  apps.push(a);
  return a;
}

const started = (a: OpenDots): boolean => (a.executor as unknown as { started: boolean }).started;

it("quiesce() during step 6: after quiesce resolves and step 6 settles, the executor must not be running", async () => {
  const a = makeApp();
  a.gateControl.hold("locked");
  await a.start();
  a.gateControl.release("locked");
  const u = a.unlock();
  await Promise.resolve();
  await Promise.resolve();
  await a.quiesce();
  const afterQuiesce = started(a);
  await u.catch(() => {});
  expect(a.gate()).toBe("maintenance");
  expect({ afterQuiesce, afterStep6: started(a) }).toEqual({ afterQuiesce: false, afterStep6: false });
});

it("stop() after quiesce-during-step-6: executor still started after stop() (DB closed)", async () => {
  const a = makeApp();
  a.gateControl.hold("locked");
  await a.start();
  a.gateControl.release("locked");
  const u = a.unlock();
  await Promise.resolve();
  await Promise.resolve();
  await a.quiesce();
  await u.catch(() => {});
  await a.stop();
  expect(started(a)).toBe(false);
});

it("stop() after quiesce-during-step-6: the Dot MCP report server is still listening after stop()", async () => {
  const { connect } = await import("node:net");
  const a = makeApp();
  a.gateControl.hold("locked");
  await a.start();
  a.gateControl.release("locked");
  const u = a.unlock();
  await Promise.resolve();
  await Promise.resolve();
  await a.quiesce();
  await u.catch(() => {});
  await a.stop();
  const port = Number(new URL(a.mcp.url).port);
  const listening =
    port > 0 &&
    (await new Promise<boolean>((res) => {
      const s = connect(port, "127.0.0.1");
      s.once("connect", () => {
        s.destroy();
        res(true);
      });
      s.once("error", () => res(false));
    }));
  await a.mcp.stop();
  await a.executor.stop({ abort: true });
  expect(listening).toBe(false);
});
