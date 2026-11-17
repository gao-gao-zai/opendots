// SPDX-License-Identifier: GPL-3.0-or-later
// B 块：清除泄露管到记忆（m3-spec 3.7、场景 86 的存储部分）。
// 记忆正文、理由、档案里的泄露值都换掉；memory_fts 搜不到原值，memory_fts_data 和在同样内容上新建的索引逐字节一样；
// 整个库文件里搜不到原值；git 仓库重建，所有对象里都没有原值；MemoryRepo.headOid 跟着改。
import fs, { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { log, resolveRef } from "isomorphic-git";
import { afterEach, describe, expect, it } from "vitest";
import { PROFILE_SCOPE } from "@opendots/contracts";
import { purgeLeakEverywhere } from "../app.ts";
import { openDatabase } from "../db/database.ts";
import { rebuildProjections } from "../store/projector.ts";
import { rebuildReposAfterPurge } from "./purge-rebuild.ts";
import { MemoryRepoWriter, type RepoCommitResult } from "./repo.ts";
import { repoDir } from "./paths.ts";
import { History, fakeId, isolateHome, makeEnv, type TestEnv } from "./test-helpers.ts";

const envs: TestEnv[] = [];
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup();
});

const NO_VAULT = { reveal: () => null, values: () => [] };
const LEAK = "sk-LEAKVALUE-7f3a9c21b4";

/** 仓库 .git 里所有对象（松散对象解压后）里有没有这段文字；打包文件和其他文件按原样查。 */
function gitContains(dir: string, needle: string): boolean {
  const walk = (p: string): boolean => {
    for (const ent of readdirSync(p, { withFileTypes: true })) {
      const q = join(p, ent.name);
      if (ent.isDirectory()) {
        if (walk(q)) return true;
        continue;
      }
      const buf = readFileSync(q);
      if (buf.includes(needle)) return true;
      if (q.includes(`${join(".git", "objects")}`) && !q.includes("pack")) {
        try {
          if (inflateSync(buf).includes(needle)) return true;
        } catch {
          // 不是 zlib 的（info 之类）
        }
      }
    }
    return false;
  };
  return walk(dir);
}

function fileContains(file: string, needle: string): boolean {
  return existsSync(file) && readFileSync(file).includes(needle);
}

describe("清除泄露：记忆、全文索引、git 历史（3.7）", () => {
  it("改写、重建索引和仓库，处处搜不到原值；headOid 跟着改", async () => {
    const e = makeEnv({ fileDb: true });
    envs.push(e);
    const home = isolateHome(e.home);
    try {
      const h = new History(e);
      const dot = fakeId("dot");
      const clean = h.create(dot, { title: "部署方式", body: "用 docker compose 部署" });
      const leaky = h.create(dot, { title: "部署密钥放哪", body: `部署用的令牌是 ${LEAK}，放在 CI 里` }, { reason: `记下 ${LEAK} 的位置` });
      // 早先删掉的记忆：读模型里还有那一行（status=deleted），FTS5 的旧段里还有它的词条
      const old = h.create(dot, { title: "旧的", body: `旧令牌 ${LEAK} 已经作废` });
      h.delete(old);
      h.update(clean, { description: "compose 文件在仓库根目录" });
      h.profile(`我的 token 是 ${LEAK}`);
      // 让 FTS5 多几段：一条条地加，再删一些
      for (let i = 0; i < 30; i++) h.create(dot, { title: `填充 ${i}`, body: `填充正文 ${i}` });

      const writer = new MemoryRepoWriter({ memoryDir: e.memoryDir, store: e.store });
      await writer.commit(dot);
      await writer.commit(PROFILE_SCOPE);
      const dotDir = repoDir(e.memoryDir, dot);
      const profDir = repoDir(e.memoryDir, PROFILE_SCOPE);
      const oldOid = await resolveRef({ fs, dir: dotDir, ref: "HEAD" });
      // 投影里记下现在的 headOid（正常由 memory.commit 的结果写回）
      const repoBefore = e.store.get("memoryRepos", dot)!;
      e.emit({ type: "memory_repo.updated", payload: { ...repoBefore, committedRev: repoBefore.headRev, headOid: oldOid } });
      expect(gitContains(dotDir, LEAK)).toBe(true);
      expect(gitContains(profDir, LEAK)).toBe(true);
      expect(e.store.searchMemories(dot, "LEAKVALUE", { limit: 10 }).hits).toHaveLength(1);

      const report = await purgeLeakEverywhere(
        e.db,
        NO_VAULT,
        { outputsDir: join(e.root, "outputs"), reportsDir: join(e.root, "reports"), dataDir: e.root },
        { values: [LEAK], secretNames: [] },
        writer,
      );
      expect(report.rebuiltMemoryRepos).toBe(2);

      // 读模型和全文索引
      expect(e.store.searchMemories(dot, "LEAKVALUE", { limit: 10 }).hits).toEqual([]);
      expect(e.store.searchMemories(dot, "7f3a9c21b4", { limit: 10 }).hits).toEqual([]);
      expect(e.store.get("memories", leaky)!.body).not.toContain(LEAK);
      expect(e.store.searchMemories(dot, "部署用的令牌", { limit: 10 }).hits.map((x) => x.memory.id)).toEqual([leaky]);
      for (const w of e.store.find("memoryWrites", {})) expect(JSON.stringify(w)).not.toContain(LEAK);

      // memory_fts_data 和在同样内容上新建的索引逐字节一样（没有残留的旧段）
      const rows = e.db.all<{ rowid: number; memory_id: string; dot_id: string; title: string; description: string; body: string }>(
        "SELECT rowid, memory_id, dot_id, title, description, body FROM memory_fts ORDER BY rowid",
      );
      const fresh = openDatabase(":memory:");
      try {
        for (const r of rows) {
          fresh.run("INSERT INTO memory_fts (rowid, memory_id, dot_id, title, description, body) VALUES (?, ?, ?, ?, ?, ?)", r.rowid, r.memory_id, r.dot_id, r.title, r.description, r.body);
        }
        fresh.exec("INSERT INTO memory_fts(memory_fts) VALUES('rebuild')");
        const data = (db: typeof fresh) => db.all<{ id: number; block: Uint8Array }>("SELECT id, block FROM memory_fts_data ORDER BY id").map((x) => [x.id, Buffer.from(x.block).toString("hex")]);
        expect(data(e.db)).toEqual(data(fresh));
      } finally {
        fresh.close();
      }

      // 整个库文件（和 WAL）里都没有原值
      expect(fileContains(join(e.root, "opendots.db"), LEAK)).toBe(false);
      expect(fileContains(join(e.root, "opendots.db-wal"), LEAK)).toBe(false);

      // git：两个仓库都重建了，所有对象里都没有原值；提交和写入一一对应
      expect(gitContains(dotDir, LEAK)).toBe(false);
      expect(gitContains(profDir, LEAK)).toBe(false);
      expect(readFileSync(join(profDir, "profile.md"), "utf8")).not.toContain(LEAK);
      const commits = (await log({ fs, dir: dotDir })).reverse();
      expect(commits).toHaveLength(h.writes.filter((w) => w.scope === dot).length);
      expect(commits[1]!.commit.message).toContain("记下 ‹secret:leaked› 的位置");
      const newOid = await resolveRef({ fs, dir: dotDir, ref: "HEAD" });
      expect(newOid).not.toBe(oldOid);
      expect(e.store.get("memoryRepos", dot)).toMatchObject({ headOid: newOid, committedRev: commits.length, lastError: null });
      // 新的 headOid 也改写进了最后一条 memory_repo.updated：按事件重建读模型还是它，不回到已经不存在的提交
      rebuildProjections(e.db);
      expect(e.store.get("memoryRepos", dot)).toMatchObject({ headOid: newOid, committedRev: commits.length });
      expect(existsSync(join(e.memoryDir, "purge-pending.json"))).toBe(false);
      // 之后的 memory.commit 照常：没有落后的，不再提交
      expect(await writer.commit(dot)).toEqual({ committedRev: commits.length, headOid: newOid });
    } finally {
      const untouched = home.untouched();
      home.restore();
      expect(untouched).toBe(true);
    }
  });

  it("这次没改到记忆：不重建仓库，报告里也没有这一项；全文索引照样重建", async () => {
    const e = makeEnv();
    envs.push(e);
    const h = new History(e);
    const dot = fakeId("dot");
    h.create(dot, { title: "无关的", body: "没有密钥" });
    const writer = new MemoryRepoWriter({ memoryDir: e.memoryDir, store: e.store });
    await writer.commit(dot);
    const oid = await resolveRef({ fs, dir: repoDir(e.memoryDir, dot), ref: "HEAD" });
    const report = await purgeLeakEverywhere(
      e.db,
      NO_VAULT,
      { outputsDir: join(e.root, "outputs"), reportsDir: join(e.root, "reports"), dataDir: e.root },
      { values: ["some-other-leak-123456"], secretNames: [] },
      writer,
    );
    expect(report.rebuiltMemoryRepos).toBeUndefined();
    expect(await resolveRef({ fs, dir: repoDir(e.memoryDir, dot), ref: "HEAD" })).toBe(oid);
    expect(e.store.searchMemories(dot, "没有密钥", { limit: 5 }).hits).toHaveLength(1);
  });

  it("清除时仓库正在提交：重建等那次提交做完（同一把锁），最后的历史是脱敏的", async () => {
    const e = makeEnv();
    envs.push(e);
    const h = new History(e);
    const dot = fakeId("dot");
    for (let i = 0; i < 5; i++) h.create(dot, { title: `第${i}条`, body: i === 3 ? `含 ${LEAK}` : "干净" });
    const writer = new MemoryRepoWriter({ memoryDir: e.memoryDir, store: e.store });
    const committing = writer.commit(dot);
    // 让这次提交先读到（还没脱敏的）写入、开始写盘
    await new Promise((r) => setImmediate(r));
    const report = await purgeLeakEverywhere(
      e.db,
      NO_VAULT,
      { outputsDir: join(e.root, "outputs"), reportsDir: join(e.root, "reports"), dataDir: e.root },
      { values: [LEAK], secretNames: [] },
      writer,
    );
    await committing;
    expect(report.rebuiltMemoryRepos).toBe(1);
    expect(gitContains(repoDir(e.memoryDir, dot), LEAK)).toBe(false);
    expect((await log({ fs, dir: repoDir(e.memoryDir, dot) })).length).toBe(5);
  });

  /** 第一次（或指定 scope 的）重建抛错的写入器：模拟 Windows 上 rmSync 的 EBUSY、磁盘满。 */
  class FlakyWriter extends MemoryRepoWriter {
    failures: string[] = [];
    override async rebuild(scope: string): Promise<RepoCommitResult> {
      const i = this.failures.indexOf(scope);
      if (i >= 0) {
        this.failures.splice(i, 1);
        throw Object.assign(new Error("EBUSY: resource busy or locked, rmdir"), { code: "EBUSY" });
      }
      return super.rebuild(scope);
    }
  }

  function twoLeakyDots(e: TestEnv) {
    const h = new History(e);
    const a = fakeId("dot");
    const b = fakeId("dot");
    h.create(a, { title: "甲", body: `令牌 ${LEAK}` });
    h.create(b, { title: "乙", body: `令牌 ${LEAK}` });
    return { h, a, b };
  }
  const purge = (e: TestEnv, w: MemoryRepoWriter) =>
    purgeLeakEverywhere(e.db, NO_VAULT, { outputsDir: join(e.root, "outputs"), reportsDir: join(e.root, "reports"), dataDir: e.root }, { values: [LEAK], secretNames: [] }, w);

  it("一个仓库重建失败：其余的照样重建，清除报错；再清除一次（库里已经没有原值）接着把它重建完", async () => {
    const e = makeEnv();
    envs.push(e);
    const { a, b } = twoLeakyDots(e);
    const flaky = new FlakyWriter({ memoryDir: e.memoryDir, store: e.store });
    await flaky.commit(a);
    await flaky.commit(b);
    const [first, second] = [a, b].sort();
    flaky.failures.push(first!);
    await expect(purge(e, flaky)).rejects.toThrow(/记忆仓库的 git 历史没有清干净/);
    // 报的是 HttpError（invalid_state）：HTTP 层原话转给网页，不变成笼统的"内部错误"
    flaky.failures.push(first!);
    // 失败的原因记进日志（HttpError 不经 app.onError 的日志，审查补充）
    const warns: { message: string; data?: Record<string, unknown> }[] = [];
    const logger = { warn: (message: string, data?: Record<string, unknown>) => void warns.push({ message, ...(data ? { data } : {}) }) };
    await expect(
      purgeLeakEverywhere(e.db, NO_VAULT, { outputsDir: join(e.root, "outputs"), reportsDir: join(e.root, "reports"), dataDir: e.root }, { values: [LEAK], secretNames: [] }, flaky, logger),
    ).rejects.toMatchObject({ name: "HttpError", code: "invalid_state", details: { failedScopes: [first] } });
    expect(warns).toEqual([
      { message: "清除泄露：记忆仓库的 git 历史没有重建完，等再清除一次", data: { failed: [{ scope: first, error: "EBUSY: resource busy or locked, rmdir" }], rebuilt: 0 } },
    ]);
    expect(gitContains(repoDir(e.memoryDir, first!), LEAK)).toBe(true);
    expect(gitContains(repoDir(e.memoryDir, second!), LEAK)).toBe(false);
    expect(flaky.purgePending()).toEqual([first]);
    // 重试：库里搜不到原值了，这次改写的记录是空的，按 purge-pending 接着重建
    const report = await purge(e, flaky);
    expect(report.rewrittenEvents).toBe(0);
    expect(report.rebuiltMemoryRepos).toBe(1);
    expect(gitContains(repoDir(e.memoryDir, first!), LEAK)).toBe(false);
    expect(flaky.purgePending()).toEqual([]);
  });

  it("清除失败后没人重试：这个仓库的下一次提交先重建，不在带着原值的历史上接着提交", async () => {
    const e = makeEnv();
    envs.push(e);
    const { h, a } = twoLeakyDots(e);
    const flaky = new FlakyWriter({ memoryDir: e.memoryDir, store: e.store });
    await flaky.commit(a);
    flaky.failures.push(a);
    await expect(purge(e, flaky)).rejects.toThrow();
    expect(gitContains(repoDir(e.memoryDir, a), LEAK)).toBe(true);
    h.create(a, { title: "新的一条" });
    const r = await flaky.commit(a);
    expect(r.committedRev).toBe(2);
    expect(gitContains(repoDir(e.memoryDir, a), LEAK)).toBe(false);
    expect((await log({ fs, dir: repoDir(e.memoryDir, a) })).length).toBe(2);
    expect(flaky.purgePending()).toEqual([]);
  });

  it("重建中途进程退出（库已改写、purge-pending 还在）：下次启动时重建完，headOid 记进读模型和事件", async () => {
    const e = makeEnv();
    envs.push(e);
    const { a, b } = twoLeakyDots(e);
    const flaky = new FlakyWriter({ memoryDir: e.memoryDir, store: e.store });
    await flaky.commit(a);
    await flaky.commit(b);
    flaky.failures.push(a, b);
    await expect(purge(e, flaky)).rejects.toThrow();
    // "重启"：新的写入器，同一个记忆目录（app.ts 的 start 在执行器启动前调它）
    const w = new MemoryRepoWriter({ memoryDir: e.memoryDir, store: e.store });
    expect(w.purgePending()).toEqual([a, b].sort());
    const out = await rebuildReposAfterPurge(e.db, w, new Set());
    expect(out).toEqual({ rebuilt: 2, failed: [] });
    for (const d of [a, b]) {
      const dir = repoDir(e.memoryDir, d);
      expect(gitContains(dir, LEAK)).toBe(false);
      const oid = await resolveRef({ fs, dir, ref: "HEAD" });
      expect(e.store.get("memoryRepos", d)).toMatchObject({ committedRev: 1, headOid: oid, lastError: null });
    }
    rebuildProjections(e.db);
    expect(e.store.get("memoryRepos", a)!.headOid).toBe(await resolveRef({ fs, dir: repoDir(e.memoryDir, a), ref: "HEAD" }));
    expect(w.purgePending()).toEqual([]);
  });

  it("记 purge-pending 失败：改写数据库的事务回滚，库里还是原样，清除报错", async () => {
    const e = makeEnv();
    envs.push(e);
    const { a } = twoLeakyDots(e);
    const w = new MemoryRepoWriter({ memoryDir: e.memoryDir, store: e.store });
    await w.commit(a);
    w.markPurgePending = () => {
      throw Object.assign(new Error("EROFS: read-only file system"), { code: "EROFS" });
    };
    await expect(purge(e, w)).rejects.toThrow(/EROFS/);
    expect(e.store.get("memories", e.store.find("memories", { dotId: a })[0]!.id)!.body).toContain(LEAK);
  });
});
