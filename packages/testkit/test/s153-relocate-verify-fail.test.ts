// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 153（m5-spec 10.3 第 4 步、10.4）：网页搬家时核对失败（复制完以后在目标里改一个字节）→ 删掉目标目录、搬家记录 failed、
// 在原地重启照常运行；旧目录、指针都没动过。
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, expect, test } from "vitest";
import { readMovedTo, readPointer } from "../../server/src/runtime/data-dir/location.ts";
import { readRecord } from "../../server/src/runtime/data-dir/records.ts";
import { Scenario, git } from "../src/index.ts";
import { moveEnv, worktree, type MoveEnv } from "./m5-e2-move-helpers.ts";

let s: Scenario | null = null;
let env: MoveEnv | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
  env?.cleanup();
  env = null;
});

test("场景 153：核对失败（改一个字节）→ 回到原地照常运行，目标目录删掉，搬家记录 failed", async () => {
  env = moveEnv();
  let tamper = (): void => {};
  s = await Scenario.create({ app: { dataDirContext: env.ctx({ hooks: { relocate: { copy: { afterCopy: () => tamper() } } } }) } });
  const target = join(s.root, "moved");
  const ws = await worktree(s, "wip");
  writeFileSync(join(ws.path, "notes.txt"), "改到一半\n");
  // 复制完、核对之前：目标里 worktree 的 README.md 改一个字节
  const rel = relative(s.dataDir, ws.path);
  tamper = () => writeFileSync(join(target, rel, "README.md"), "# dem0\n");

  // 目标是临时 HOME 的兄弟目录，Windows 只会提示继承用户目录外的 ACL。
  const expectedWarnings = process.platform === "win32" ? ["outside_profile"] : [];
  expect(s.app.dataDirService.check(target).warnings.map((w) => w.code)).toEqual(expectedWarnings);
  const { moveId } = s.app.dataDirService.startRelocation({ target, acceptWarnings: expectedWarnings });
  await s.app.dataDirService.relocationSettled();
  const req = await s.app.restartRequested;
  // 在原地重启
  expect(req.dataDir).toBe(s.dataDir);
  expect(existsSync(target)).toBe(false);
  const rec = readRecord(env.configDir, moveId);
  expect(rec?.state).toBe("failed");
  expect(rec?.reason).toMatch(/README\.md/);
  expect(readMovedTo(s.dataDir)).toBeNull();
  expect(readPointer(env.configDir)).toBeNull();
  expect(s.app.dataDirService.view().relocation).toMatchObject({ active: true, moveId, phase: "failed" });

  const wsPath = ws.path;
  s = await s.restart({ app: { dataDirContext: env.ctx(), unlockedKey: req.unlockedKey } });
  expect(s.app.gate()).toBe("open");
  expect(s.app.dataDirService.openKind).toBe("same");
  expect(s.app.store.platformState("data_dir")).toMatchObject({ path: s.dataDir, moveId: null, previous: [] });
  expect(s.app.db.get<{ n: number }>("SELECT count(*) AS n FROM events WHERE event_type = 'data_dir.moved'")?.n).toBe(0);
  // 工作区原样：路径没变，改动还在，git 照常
  expect(s.get("workspaces", ws.id)).toMatchObject({ status: "ready", path: wsPath });
  expect(readFileSync(join(wsPath, "README.md"), "utf8")).toBe("# demo\n");
  expect(git(wsPath, "status", "--porcelain")).toContain("notes.txt");
  // 照常运行：再开一个 worktree
  const ws2 = await worktree(s, "after");
  expect(existsSync(ws2.path)).toBe(true);
  // 网页上看得到这次失败的记录
  expect(s.app.dataDirService.view().relocation).toMatchObject({ active: false, moveId, state: "failed" });
});
