// SPDX-License-Identifier: GPL-3.0-or-later
// review-e2：复制来的数据目录在 confirm_move 关口选「这是搬家」时，原来的目录 X 还有一个 OpenDots 在用（实例锁拿着）。
// 必须拒绝确认，不写 X 的 MOVED-TO.json、不改 worktree；X 关闭以后才允许搬家。
import { cpSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { readMovedTo } from "../../server/src/runtime/data-dir/location.ts";
import { Scenario } from "../src/index.ts";
import { moveEnv, startAt, worktree, type MoveEnv } from "./m5-e2-move-helpers.ts";

const scenarios: Scenario[] = [];
let env: MoveEnv | null = null;
afterEach(async () => {
  const closing = scenarios.splice(0).reverse();
  // startAt 把同一临时根目录交给最后一个场景。先关掉两份服务的数据库和句柄，再由它删目录。
  for (const x of closing) await x.app.stop();
  for (const x of closing) await x.close();
  env?.cleanup();
  env = null;
});

test("review-e2: X 还有 OpenDots 在跑时确认「这是搬家」应当拒绝，不去改 X", async () => {
  env = moveEnv({ perDirKey: true });
  const s = await Scenario.create({ app: { dataDirContext: env.ctx(), masterKeyFile: env.keyFor("data") } });
  scenarios.push(s);
  const ws = await worktree(s, "wip");
  writeFileSync(join(ws.path, "notes.txt"), "改到一半\n");
  await s.app.stop();

  const copy = join(s.root, "copy");
  cpSync(s.dataDir, copy, { recursive: true });
  // X（原来的目录）又起了一个 OpenDots，正在用
  const live = await startAt(s, s.dataDir, { dataDirContext: env.ctx(), masterKeyFile: env.keyFor(s.dataDir) });
  scenarios.push(live);
  expect(live.app.gate()).toBe("open");

  const s2 = await startAt(live, copy, { dataDirContext: env.ctx(), masterKeyFile: env.keyFor(copy) });
  scenarios.push(s2);
  expect(s2.app.gate()).toBe("confirm_move");
  let refused = false;
  try {
    await s2.app.dataDirService.confirmMove(true);
    await s2.app.whenOpen();
  } catch {
    refused = true;
  }
  const state = {
    refused,
    movedToWrittenInLiveDir: readMovedTo(s.dataDir) !== null,
    liveWorktreeGitStillThere: existsSync(join(ws.path, ".git")),
  };
  expect(state).toEqual({ refused: true, movedToWrittenInLiveDir: false, liveWorktreeGitStillThere: true });
});

test("review-e2: 拒绝以后关口还是 confirm_move；X 上的 OpenDots 关掉以后再确认就能接着搬", async () => {
  env = moveEnv({ perDirKey: true });
  const s = await Scenario.create({ app: { dataDirContext: env.ctx(), masterKeyFile: env.keyFor("data") } });
  scenarios.push(s);
  const ws = await worktree(s, "wip");
  await s.app.stop();
  const copy = join(s.root, "copy");
  cpSync(s.dataDir, copy, { recursive: true });
  const live = await startAt(s, s.dataDir, { dataDirContext: env.ctx(), masterKeyFile: env.keyFor(s.dataDir) });
  scenarios.push(live);
  const s2 = await startAt(live, copy, { dataDirContext: env.ctx(), masterKeyFile: env.keyFor(copy) });
  scenarios.push(s2);
  await expect(s2.app.dataDirService.confirmMove(true)).rejects.toMatchObject({ code: "conflict", message: expect.stringMatching(/还有 OpenDots 在用.*什么都没有改/) });
  expect(s2.app.gate()).toBe("confirm_move");
  expect(readMovedTo(s.dataDir)).toBeNull();
  await live.app.stop();
  const r = await s2.app.dataDirService.confirmMove(true);
  expect(r.moved).toBe(true);
  await s2.app.whenOpen();
  expect(s2.app.gate()).toBe("open");
  expect(readMovedTo(s.dataDir)?.moveId).toBe(r.moveId);
  expect(existsSync(join(ws.path, ".git"))).toBe(false);
});
