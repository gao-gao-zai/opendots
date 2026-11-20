// SPDX-License-Identifier: GPL-3.0-or-later
// 假托盘的端口检查：照 main.ts 的解析拦 7787（不设、空串、Number() 以后是 7787 的写法都算），而且在建临时目录之前就拦。
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { FakeTray } from "./fake-tray.ts";

const savedTmp = process.env.TMPDIR;
let scratch: string | null = null;
afterEach(() => {
  if (savedTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmp;
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  scratch = null;
});

it("7787 的各种写法、空串都拒绝，拒绝时不留临时目录；0 照常", async () => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "od-fake-tray-port-")));
  // 只在这个文件的工作进程里改：os.tmpdir() 每次都读 TMPDIR
  process.env.TMPDIR = scratch;
  for (const port of [7787, "7787", " 7787", "7787.0", "0x1e6b", ""]) {
    expect(() => new FakeTray({ port }), String(port)).toThrow(/7787/);
    expect(() => new FakeTray({ env: { OPENDOTS_PORT: String(port) } }), `env ${String(port)}`).toThrow(/7787/);
  }
  expect(readdirSync(scratch)).toEqual([]);
  const ok = new FakeTray({ port: 0 });
  expect(ok.root.startsWith(scratch)).toBe(true);
  await ok.close();
  expect(readdirSync(scratch)).toEqual([]);
});
