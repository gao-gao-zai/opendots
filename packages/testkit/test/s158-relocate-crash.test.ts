// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 158（m5-spec 10.6"没做完的搬家"）：
// - 第 7 步写完指针、还没删 RELOCATING.json 时进程被杀 → 两边都不肯启动；重启时按搬家记录补完切换，在新目录启动，善后照做；
// - 复制完（记录还是 copying）时进程被杀 → 重启时删掉新目录，在旧目录启动。
// 启动走 main.ts 的同一个函数（resolveStartupDataDir）：先补完或回滚，再按指针定数据目录。
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, normalize, relative } from "node:path";
import { afterEach, expect, test } from "vitest";
import { assertStartable, readMovedTo, readPointer, readRelocating, writePointer } from "../../server/src/runtime/data-dir/location.ts";
import { readRecord } from "../../server/src/runtime/data-dir/records.ts";
import { SimulatedCrash, type CrashPoint } from "../../server/src/runtime/data-dir/relocate.ts";
import { resolveStartupDataDir } from "../../server/src/runtime/data-dir/startup.ts";
import { Scenario, git } from "../src/index.ts";
import { moveEnv, startAt, worktree, type MoveEnv } from "./m5-e2-move-helpers.ts";

const scenarios: Scenario[] = [];
let env: MoveEnv | null = null;
afterEach(async () => {
  for (const x of scenarios.splice(0).reverse()) await x.close();
  env?.cleanup();
  env = null;
});

/** 起服务、建一个有改动的 worktree、写好指向它的指针（之前从别处搬来过）；搬家在 crashAt 那一步"进程被杀"。 */
async function crashedMove(crashAt: CrashPoint) {
  env = moveEnv();
  const s = await Scenario.create({
    app: {
      dataDirContext: env.ctx({
        source: "pointer",
        hooks: {
          relocate: {
            crash: (p) => {
              if (p === crashAt) throw new SimulatedCrash(p);
            },
          },
        },
      }),
    },
  });
  scenarios.push(s);
  writePointer(env.configDir, { version: 1, dataDir: s.dataDir, moveId: null, updatedAt: "2026-11-19T00:00:00.000Z" });
  const ws = await worktree(s, "wip");
  writeFileSync(join(ws.path, "notes.txt"), "改到一半\n");
  const target = join(s.root, "moved");
  // 目标是临时 HOME 的兄弟目录，Windows 只会提示继承用户目录外的 ACL。
  const expectedWarnings = process.platform === "win32" ? ["outside_profile"] : [];
  expect(s.app.dataDirService.check(target).warnings.map((w) => w.code)).toEqual(expectedWarnings);
  const { moveId } = s.app.dataDirService.startRelocation({ target, acceptWarnings: expectedWarnings });
  await s.app.dataDirService.relocationSettled();
  expect(s.app.dataDirService.view().relocation).toMatchObject({ active: true, moveId, phase: "crashed" });
  // 进程被杀：不收拾
  await s.app.stop({ crash: true });
  return { s, ws, target, moveId, env };
}

function worktreePaths(repo: string): string[] {
  return git(repo, "worktree", "list", "--porcelain")
    .split("\n")
    .filter((l) => l.startsWith("worktree "))
    .map((l) => normalize(l.slice("worktree ".length)));
}

test("场景 158（一）：写完指针、没删 RELOCATING.json 时被杀 → 重启补完切换，在新目录启动，善后照做", async () => {
  const { s, ws, target, moveId, env } = await crashedMove("after_switch_2");
  // 被杀时：指针指着带 RELOCATING.json 的新目录，旧目录有 MOVED-TO.json，两边都不肯直接启动
  expect(readPointer(env.configDir)).toMatchObject({ dataDir: target, moveId });
  expect(readRelocating(target)?.moveId).toBe(moveId);
  expect(readMovedTo(s.dataDir)?.moveId).toBe(moveId);
  expect(() => assertStartable(target, "pointer")).toThrow();
  expect(() => assertStartable(s.dataDir, "pointer")).toThrow();
  expect(readRecord(env.configDir, moveId)?.state).toBe("verified");

  const r = resolveStartupDataDir({ env: {}, home: join(s.root, "home"), configDir: env.configDir });
  expect(r).toMatchObject({ dataDir: target, source: "pointer", recovery: { switched: [moveId], rolledBack: [] } });
  expect(readRelocating(target)).toBeNull();
  expect(readRecord(env.configDir, moveId)?.state).toBe("switched");
  // 再来一次结果一样
  expect(resolveStartupDataDir({ env: {}, home: join(s.root, "home"), configDir: env.configDir }).dataDir).toBe(target);

  const s2 = await startAt(s, r.dataDir, { dataDirContext: env.ctx({ source: r.source }) });
  scenarios.push(s2);
  expect(s2.app.gate()).toBe("open");
  expect(readRecord(env.configDir, moveId)?.state).toBe("done");
  expect(s2.app.store.platformState("data_dir")).toMatchObject({ path: target, moveId, previous: [{ moveId, path: s.dataDir, deletedAt: null }] });
  const newPath = join(target, relative(s.dataDir, ws.path));
  expect(s2.get("workspaces", ws.id)).toMatchObject({ status: "ready", path: newPath });
  expect(worktreePaths(s.repo)).toContain(newPath);
  expect(worktreePaths(s.repo)).not.toContain(ws.path);
  expect(readFileSync(join(newPath, "notes.txt"), "utf8")).toBe("改到一半\n");
  expect(git(newPath, "status", "--porcelain")).toContain("notes.txt");
  // 旧副本停用，改的文件记进 MOVED-TO.json；旧目录整个拒绝读取
  const renamed = join(ws.path, `.git.moved-${moveId}`);
  expect(existsSync(renamed)).toBe(true);
  expect(readMovedTo(s.dataDir)?.gitFilesRenamed).toEqual([renamed]);
  expect(s2.app.dataDirService.denyReadExtra()).toEqual([{ path: s.dataDir, kind: "dir" }]);
  const ws2 = await worktree(s2, "after");
  expect(ws2.path.startsWith(target)).toBe(true);
});

test("场景 158（二）：复制时被杀（记录 copying）→ 重启删掉新目录，在旧目录启动", async () => {
  const { s, ws, target, moveId, env } = await crashedMove("after_copy");
  expect(readRecord(env.configDir, moveId)?.state).toBe("copying");
  expect(readRelocating(target)?.moveId).toBe(moveId);

  const r = resolveStartupDataDir({ env: {}, home: join(s.root, "home"), configDir: env.configDir });
  expect(r).toMatchObject({ dataDir: s.dataDir, source: "pointer", recovery: { switched: [], rolledBack: [moveId] } });
  expect(existsSync(target)).toBe(false);
  expect(readRecord(env.configDir, moveId)?.state).toBe("failed");
  expect(readMovedTo(s.dataDir)).toBeNull();

  const s2 = await startAt(s, r.dataDir, { dataDirContext: env.ctx({ source: r.source }) });
  scenarios.push(s2);
  expect(s2.app.gate()).toBe("open");
  expect(s2.app.store.platformState("data_dir")).toMatchObject({ path: s.dataDir, previous: [] });
  expect(s2.get("workspaces", ws.id)).toMatchObject({ status: "ready", path: ws.path });
  expect(git(ws.path, "status", "--porcelain")).toContain("notes.txt");
  const ws2 = await worktree(s2, "after");
  expect(ws2.path.startsWith(s.dataDir)).toBe(true);
});
