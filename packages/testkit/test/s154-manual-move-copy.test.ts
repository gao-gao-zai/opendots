// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 154（m5-spec 10.5、10.6）：
// - 手动复制（旧目录还在、没有标记）→ 停在 confirm_move 关口 → 选「这是搬家」→ 旧目录写 MOVED-TO.json、照常启动、做善后；
// - 手动搬（旧目录不在了）→ 自动善后，主密钥（按数据目录区分的默认位置）自动从旧目录对应的位置复制过来。
import { cpSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, normalize, relative } from "node:path";
import { afterEach, expect, test } from "vitest";
import { readMovedTo } from "../../server/src/runtime/data-dir/location.ts";
import { Scenario, git } from "../src/index.ts";
import { moveEnv, startAt, worktree, type MoveEnv } from "./m5-e2-move-helpers.ts";

const scenarios: Scenario[] = [];
let env: MoveEnv | null = null;
afterEach(async () => {
  for (const x of scenarios.splice(0).reverse()) await x.close();
  env?.cleanup();
  env = null;
});

async function putSecret(s: Scenario, name: string, value: string): Promise<void> {
  await s.run("user", { type: "secret.put", payload: { name, ...s.app.vault.encrypt(value) } });
}

/** git 认的 worktree 路径（项目目录里的记录）。 */
function worktreePaths(repo: string): string[] {
  return git(repo, "worktree", "list", "--porcelain")
    .split("\n")
    .filter((l) => l.startsWith("worktree "))
    .map((l) => normalize(l.slice("worktree ".length)));
}

test("场景 154（一）：手动复制（旧目录还在）→ confirm_move 关口 → 选「这是搬家」→ 照常", async () => {
  env = moveEnv({ perDirKey: true });
  const s = await Scenario.create({ app: { dataDirContext: env.ctx(), masterKeyFile: env.keyFor("data") } });
  scenarios.push(s);
  const ws = await worktree(s, "wip");
  writeFileSync(join(ws.path, "notes.txt"), "改到一半\n");
  await putSecret(s, "K", "s3cret");
  await s.app.stop();

  const copy = join(s.root, "copy");
  cpSync(s.dataDir, copy, { recursive: true });
  const s2 = await startAt(s, copy, { dataDirContext: env.ctx(), masterKeyFile: env.keyFor(copy) });
  scenarios.push(s2);
  expect(s2.app.gate()).toBe("confirm_move");
  expect(s2.app.dataDirService.view().confirmMove).toEqual({ from: s.dataDir });
  // 还没认：库里的路径、git 的记录都没动
  expect(s2.get("workspaces", ws.id).path).toBe(ws.path);
  expect(worktreePaths(s.repo)).toContain(ws.path);

  const r = await s2.app.dataDirService.confirmMove(true);
  await s2.app.whenOpen();
  expect(s2.app.gate()).toBe("open");
  expect(env.exits).toEqual([]);
  const newPath = join(copy, relative(s.dataDir, ws.path));
  const renamed = join(ws.path, `.git.moved-${r.moveId}`);
  expect(readMovedTo(s.dataDir)).toMatchObject({ moveId: r.moveId, to: copy, gitFilesRenamed: [renamed] });
  expect(s2.app.store.platformState("data_dir")).toMatchObject({ path: copy, moveId: r.moveId, previous: [{ moveId: r.moveId, path: s.dataDir, deletedAt: null }] });
  // 善后：库里的路径换了，git 认新位置，旧副本停用
  expect(s2.get("workspaces", ws.id)).toMatchObject({ status: "ready", path: newPath });
  expect(worktreePaths(s.repo)).toContain(newPath);
  expect(worktreePaths(s.repo)).not.toContain(ws.path);
  expect(existsSync(join(ws.path, ".git"))).toBe(false);
  expect(existsSync(renamed)).toBe(true);
  expect(git(newPath, "status", "--porcelain")).toContain("notes.txt");
  // 旧目录整个拒绝读取；密钥照常解得开（主密钥从旧目录对应的位置复制过来了）
  expect(s2.app.dataDirService.denyReadExtra()).toEqual([{ path: s.dataDir, kind: "dir" }]);
  expect(s2.app.vault.reveal("K")).toBe("s3cret");
  // 照常：再开一个 worktree
  const ws2 = await worktree(s2, "after");
  expect(ws2.path.startsWith(copy)).toBe(true);
});

test("场景 154（二）：手动搬（旧目录不在了）→ 自动善后，主密钥自动复制过来", async () => {
  env = moveEnv({ perDirKey: true });
  const s = await Scenario.create({ app: { dataDirContext: env.ctx(), masterKeyFile: env.keyFor("data") } });
  scenarios.push(s);
  const ws = await worktree(s, "wip");
  writeFileSync(join(ws.path, "notes.txt"), "改到一半\n");
  await putSecret(s, "K", "s3cret");
  await s.app.stop();

  const moved = join(s.root, "moved");
  renameSync(s.dataDir, moved);
  expect(existsSync(env.keyFor(moved))).toBe(false);
  const s2 = await startAt(s, moved, { dataDirContext: env.ctx(), masterKeyFile: env.keyFor(moved) });
  scenarios.push(s2);
  expect(s2.app.gate()).toBe("open");
  expect(readFileSync(env.keyFor(moved))).toEqual(readFileSync(env.keyFor(s.dataDir)));
  expect(s2.app.vault.reveal("K")).toBe("s3cret");
  const st = s2.app.store.platformState("data_dir");
  expect(st).toMatchObject({ path: moved, previous: [{ path: s.dataDir, deletedAt: null }] });
  const newPath = join(moved, relative(s.dataDir, ws.path));
  expect(s2.get("workspaces", ws.id)).toMatchObject({ status: "ready", path: newPath });
  expect(worktreePaths(s.repo)).toEqual(expect.arrayContaining([newPath]));
  expect(worktreePaths(s.repo)).not.toContain(ws.path);
  expect(git(newPath, "status", "--porcelain")).toContain("notes.txt");
  // 旧目录不在了：不用拒绝读取
  expect(s2.app.dataDirService.denyReadExtra()).toEqual([]);
  const ws2 = await worktree(s2, "after");
  expect(ws2.path.startsWith(moved)).toBe(true);
});
