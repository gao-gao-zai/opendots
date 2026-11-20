// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createIdGen, ensurePaths, resolvePaths } from "./basics.ts";

it("同一毫秒内的编号也按生成顺序递增", () => {
  const ids = createIdGen({ now: () => "2026-01-01T00:00:00.000Z", nowMs: () => 1_767_225_600_000 });
  const list = Array.from({ length: 5000 }, () => ids.newId("agent"));
  expect(new Set(list).size).toBe(list.length);
  expect([...list].sort()).toEqual(list);
});

it("时钟回拨时编号仍然单调", () => {
  let t = 1_767_225_600_000;
  const ids = createIdGen({ now: () => new Date(t).toISOString(), nowMs: () => t });
  const a = ids.newId("agent");
  t -= 10_000;
  const b = ids.newId("agent");
  expect(b > a).toBe(true);
});

it("ensurePaths 建好记忆仓库的目录（m3-spec 3.2），POSIX 上只给自己读写", () => {
  const root = mkdtempSync(join(tmpdir(), "od-paths-"));
  try {
    const p = resolvePaths(join(root, "data"), join(root, "keys", "master.key"));
    expect(p.memoryDir).toBe(join(root, "data", "memory"));
    ensurePaths(p);
    const st = statSync(p.memoryDir);
    expect(st.isDirectory()).toBe(true);
    if (process.platform !== "win32") expect(st.mode & 0o777).toBe(0o700);
    // 私有临时目录也建好：Codex 的 debug models、探测拿它当工作目录，没有它起进程报 ENOENT
    const tmp = statSync(p.tmpDir);
    expect(tmp.isDirectory()).toBe(true);
    if (process.platform !== "win32") expect(tmp.mode & 0o777).toBe(0o700);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
