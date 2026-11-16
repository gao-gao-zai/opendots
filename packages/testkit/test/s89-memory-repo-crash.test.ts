// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 89（m3-spec 10.2，3.3、3.4）：记忆仓库的崩溃一致性。
// 写文件后、提交前崩溃；提交后、结果回写前崩溃；.git 被删：重跑后 git 历史和 MemoryWrite 一一对应，提交时间和版本号都对。
// 造法：memory.commit 动作照常写文件、提交 git，它的结果（effect.result）在总线上被吞掉（不进库），动作在库里还是 running，
// 这就是"提交后、结果回写前"；再在重启前把 git 的那次提交撤回（git reset --soft，文件和暂存区留着，文件再写坏一半），
// 就是"写文件后、提交前"。崩溃重启后 running 的动作重跑（m1-spec 5.8）。
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Command, CommandOutcome } from "@opendots/contracts";
import { afterEach, expect, test } from "vitest";
import {
  Scenario,
  dotSubmit,
  git,
  gitShow,
  memoryGitClean,
  memoryGitLog,
  memoryRepoDir,
  memoryWritesOf,
  parseEntryFile,
  repoFile,
  repoHistoryMismatch,
} from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

/**
 * 吞掉下一条 memory.commit 动作的结果：不交给总线，假装提交成功。返回"吞掉了"的信号（带那条命令）。
 * 动作在库里一直是 running；之后不要 settle（它会等这个动作），直接崩溃重启。
 */
function swallowNextCommitResult(sc: Scenario): Promise<Command> {
  const bus = sc.app.bus as unknown as { submit: (cmd: Command) => Promise<CommandOutcome> };
  const orig = bus.submit.bind(bus);
  return new Promise((resolve) => {
    let used = false;
    bus.submit = async (cmd: Command) => {
      const p = cmd.body.payload as { effectType?: string };
      if (!used && cmd.body.type === "effect.result" && p.effectType === "memory.commit") {
        used = true;
        resolve(cmd);
        return { status: "accepted", commandId: cmd.commandId, sequence: 0, result: null, duplicate: false } as CommandOutcome;
      }
      return orig(cmd);
    };
  });
}

function effectStatus(sc: Scenario, effectId: string): string {
  return (sc.app.db.raw.prepare("SELECT status FROM effects WHERE effect_id = ?").get(effectId) as { status: string }).status;
}

async function setup(): Promise<{ sc: Scenario; dot: string; memId: string }> {
  s = await Scenario.create();
  const sc = s;
  const dot = sc.dotId;
  const out = await dotSubmit(sc, dot, {
    type: "memory.create",
    payload: { dotId: dot, type: "procedure", title: "部署流程", description: "怎么部署", body: "第一版正文", origin: "self", originRef: null, reason: "记下来", by: "dot" },
  });
  const memId = (out as unknown as { result: { memoryId: string } }).result.memoryId;
  await sc.settle();
  expect(sc.get("memoryRepos", dot)).toMatchObject({ headRev: 1, committedRev: 1 });
  return { sc, dot, memId };
}

async function update(sc: Scenario, dot: string, memId: string, body: string): Promise<void> {
  const out = await dotSubmit(sc, dot, { type: "memory.update", payload: { memoryId: memId, body, reason: `改成${body}`, by: "dot" } });
  expect(out.status).toBe("accepted");
}

test("场景 89：提交后、结果回写前崩溃：重跑不重复提交，committedRev 和 headOid 补上", async () => {
  const { sc, dot, memId } = await setup();
  const dir = memoryRepoDir(sc, dot);
  const swallowed = swallowNextCommitResult(sc);
  await update(sc, dot, memId, "第二版正文");
  const cmd = await swallowed;
  const effectId = (cmd.body.payload as { effectId: string }).effectId;
  // git 里已经有第 2 版，库里还没记下
  expect(memoryGitLog(dir).map((c) => c.rev)).toEqual([1, 2]);
  expect(sc.get("memoryRepos", dot)).toMatchObject({ headRev: 2, committedRev: 1 });
  expect(effectStatus(sc, effectId)).toBe("running");

  const sc2 = await sc.restart({ crash: true });
  s = sc2;
  await sc2.settle();
  expect(effectStatus(sc2, effectId)).toBe("succeeded");
  const log = memoryGitLog(dir);
  expect(log.map((c) => c.rev)).toEqual([1, 2]);
  expect(repoHistoryMismatch(sc2, dot)).toBeNull();
  expect(sc2.get("memoryRepos", dot)).toMatchObject({ headRev: 2, committedRev: 2, headOid: log[1]!.oid, lastError: null });
  expect(memoryGitClean(dir)).toBe(true);
  expect(parseEntryFile(repoFile(sc2, dot, `entries/${memId}.md`)!).body).toBe("第二版正文\n");
});

test("场景 89：写文件后、提交前崩溃（文件写坏一半、暂存区里是半截的改动）：重跑整份覆盖再提交，历史和写入记录一一对应", async () => {
  const { sc, dot, memId } = await setup();
  const dir = memoryRepoDir(sc, dot);
  const swallowed = swallowNextCommitResult(sc);
  await update(sc, dot, memId, "第二版正文");
  await swallowed;
  // 再来一次写入：它的 memory.commit 排在后面（同一个仓库的队列），崩溃时还没开始
  await update(sc, dot, memId, "第三版正文");
  expect(sc.get("memoryRepos", dot)).toMatchObject({ headRev: 3, committedRev: 1 });
  // 同一个仓库的队列里前一个动作还是 running：后一个不开始
  for (let i = 0; i < 50; i++) await new Promise<void>((r) => setImmediate(r));
  expect(memoryGitLog(dir).map((c) => c.rev)).toEqual([1, 2]);

  const sc2 = await sc.restart({
    crash: true,
    beforeStart: () => {
      // 撤回第 2 版那次提交：文件和暂存区留着（文件写了、还没提交），再把文件和索引写坏一半
      git(dir, "reset", "--soft", "HEAD~1");
      writeFileSync(join(dir, "entries", `${memId}.md`), "---\nid: mem_写到一半");
      writeFileSync(join(dir, "index.md"), "# 记忆索");
    },
  });
  s = sc2;
  await sc2.settle();
  const writes = memoryWritesOf(sc2, dot);
  expect(writes.map((w) => w.rev)).toEqual([1, 2, 3]);
  expect(repoHistoryMismatch(sc2, dot)).toBeNull();
  const log = memoryGitLog(dir);
  expect(log.map((c) => [c.rev, c.writeId])).toEqual(writes.map((w) => [w.rev, w.id]));
  // 每个提交里的文件就是那一版
  expect(parseEntryFile(gitShow(dir, log[1]!.oid, `entries/${memId}.md`)).body).toBe("第二版正文\n");
  expect(parseEntryFile(gitShow(dir, log[1]!.oid, `entries/${memId}.md`)).front.rev).toBe("2");
  expect(parseEntryFile(gitShow(dir, log[2]!.oid, `entries/${memId}.md`)).body).toBe("第三版正文\n");
  expect(gitShow(dir, log[2]!.oid, "index.md")).toContain(`- ${memId} [procedure] 部署流程 — 怎么部署`);
  expect(memoryGitClean(dir)).toBe(true);
  expect(sc2.get("memoryRepos", dot)).toMatchObject({ headRev: 3, committedRev: 3, headOid: log[2]!.oid });
});

test("场景 89：.git 被删：下一次提交整个重建，历史和写入记录一一对应，提交时间是当时的写入时间", async () => {
  const { sc, dot, memId } = await setup();
  const dir = memoryRepoDir(sc, dot);
  await update(sc, dot, memId, "第二版正文");
  await sc.settle();
  const firstTimes = memoryGitLog(dir).map((c) => c.authorTime);

  const sc2 = await sc.restart({
    beforeStart: () => {
      rmSync(join(dir, ".git"), { recursive: true, force: true });
      // 工作区里留着用户手改的文件：重建时整份覆盖
      writeFileSync(join(dir, "entries", `${memId}.md`), "用户手改的内容，不会被读回");
    },
  });
  s = sc2;
  await sc2.settle();
  // 读模型里已经全部提交过：启动时不重建，下一次写入时发现仓库坏了才重建
  expect(memoryGitLog(dir)).toEqual([]);
  // 推一点时间：重建发生在很久以后，提交时间仍是当时的写入时间
  await sc2.advance(3_600_000);
  await update(sc2, dot, memId, "第三版正文");
  await sc2.settle();
  const log = memoryGitLog(dir);
  expect(log.map((c) => c.rev)).toEqual([1, 2, 3]);
  expect(log.slice(0, 2).map((c) => c.authorTime)).toEqual(firstTimes);
  expect(repoHistoryMismatch(sc2, dot)).toBeNull();
  expect(parseEntryFile(repoFile(sc2, dot, `entries/${memId}.md`)!).body).toBe("第三版正文\n");
  expect(memoryGitClean(dir)).toBe(true);
  expect(sc2.get("memoryRepos", dot)).toMatchObject({ headRev: 3, committedRev: 3, headOid: log[2]!.oid, lastError: null });
});
