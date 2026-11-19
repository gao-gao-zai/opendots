// SPDX-License-Identifier: GPL-3.0-or-later
// review-e2：复制来的数据目录（10.6）在你确认之前就把主密钥复制到了新位置；选「不是，退出」以后这份主密钥留着。
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createOpenDots, type OpenDots } from "../../app.ts";
import { createProcessManager } from "../../process/index.ts";
import type { DataDirContext } from "./service.ts";

const QUIET = { info() {}, warn() {}, error() {} };
const apps: OpenDots[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.stop().catch(() => {});
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeApp(root: string, dataDir: string, exits: string[]): OpenDots {
  const keyFor = (dir: string) => join(root, "keys", basename(dir), "master.key");
  const ctx: DataDirContext = {
    configDir: join(root, "config"),
    source: "default",
    masterKeyFileFor: keyFor,
    masterKeyFromEnv: false,
    requestExit: (r) => exits.push(r),
  };
  const a = createOpenDots({
    dataDir,
    masterKeyFile: keyFor(dataDir),
    port: 0,
    hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(root, "home"), USERPROFILE: join(root, "home") },
    logger: QUIET,
    watchdog: false,
    createDriver: () => ({}) as never,
    processManager: (deps) => createProcessManager({ ...deps, linux: { force: "pgroup" } }),
    unlockedKey: null,
    dataDirContext: ctx,
  });
  apps.push(a);
  return a;
}

it("review-e2: 复制来的目录选「不是，退出」：新位置不该多出一份主密钥", { timeout: 30_000 }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "od-rev-e2-")));
  dirs.push(root);
  mkdirSync(join(root, "home"));
  const exits: string[] = [];
  const A = join(root, "a");
  const B = join(root, "b");
  const a = makeApp(root, A, exits);
  await a.start();
  const put = await a.run("user", { type: "secret.put", payload: { name: "K", ...a.vault.encrypt("s3cret") } });
  expect(put.status).toBe("accepted");
  await a.stop();
  cpSync(A, B, { recursive: true });

  const b = makeApp(root, B, exits);
  expect(b.dataDirService.needsConfirm).toBe(true);
  await b.start();
  expect(b.gate()).toBe("confirm_move");
  const r = await b.dataDirService.confirmMove(false);
  expect(r.moved).toBe(false);
  expect(exits).toHaveLength(1);
  // 你说了"不是搬家"：不该在新位置留下一份主密钥（10.5 第 2 点的复制属于"认了以后"的善后）
  expect(existsSync(join(root, "keys", "b", "master.key"))).toBe(false);
});

it("review-e2: 选「这是搬家」时放过去的主密钥留着；新位置事先就有的主密钥，选「不是」也不碰", { timeout: 30_000 }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "od-rev-e2-")));
  dirs.push(root);
  mkdirSync(join(root, "home"));
  const exits: string[] = [];
  const A = join(root, "a");
  const a = makeApp(root, A, exits);
  await a.start();
  const put = await a.run("user", { type: "secret.put", payload: { name: "K", ...a.vault.encrypt("s3cret") } });
  expect(put.status).toBe("accepted");
  await a.stop();
  // 选"这是搬家"：放过去的那一份留着（新目录要用）
  const B = join(root, "b");
  cpSync(A, B, { recursive: true });
  const b = makeApp(root, B, exits);
  await b.start();
  expect(b.gate()).toBe("confirm_move");
  expect((await b.dataDirService.confirmMove(true)).moved).toBe(true);
  expect(existsSync(join(root, "keys", "b", "master.key"))).toBe(true);
  await b.stop();
  // 新位置事先就有一份（不是这次放的）：选"不是"也不删
  const C = join(root, "c");
  cpSync(B, C, { recursive: true });
  mkdirSync(join(root, "keys", "c"), { recursive: true });
  copyFileSync(join(root, "keys", "b", "master.key"), join(root, "keys", "c", "master.key"));
  const c = makeApp(root, C, exits);
  await c.start();
  expect(c.gate()).toBe("confirm_move");
  expect((await c.dataDirService.confirmMove(false)).moved).toBe(false);
  expect(existsSync(join(root, "keys", "c", "master.key"))).toBe(true);
});
