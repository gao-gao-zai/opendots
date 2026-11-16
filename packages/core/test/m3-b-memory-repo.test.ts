// SPDX-License-Identifier: GPL-3.0-or-later
// B 块：记忆仓库的动作结果和重启对账（m3-spec 3.3、8.2、8.8 第 1 条）。
// memory.commit / memory.repo.rebuild 的结果写回 MemoryRepo；重启时 git 落后、又没有排着的提交的仓库补排一个 memory.commit。
import type { EffectRecord, MemoryRepo } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { mutate } from "./m2-d-helpers.ts";
import { CoreSim } from "./regress/helpers.ts";

const T = "2026-01-01T00:00:00.000Z";

function repo(s: CoreSim, o: Partial<MemoryRepo> & { id: string }): void {
  mutate(s, (d) => d.put("memoryRepos", { headRev: 3, committedRev: 1, headOid: null, lastError: null, updatedAt: T, ...o }));
}

/** 直接排一个记忆仓库的动作（正常由 A 块的写入命令排）。 */
function enqueue(s: CoreSim, type: "memory.commit" | "memory.repo.rebuild", scope: string): EffectRecord {
  mutate(s, (d) => d.effect({ type, payload: { scope } }));
  return s.one(type, (e) => (e.body.payload as { scope: string }).scope === scope);
}

function restart(s: CoreSim) {
  return s.run("startup", { type: "runtime.reconcile", payload: { startedAt: s.now, firstStart: false } });
}

const commits = (s: CoreSim, scope: string) => s.pending("memory.commit", (e) => (e.body.payload as { scope: string }).scope === scope);

describe("memory.commit / memory.repo.rebuild 的结果（3.3）", () => {
  it("成功：写回 committedRev、headOid，清掉 lastError", () => {
    const s = new CoreSim();
    repo(s, { id: "dot_a", lastError: "磁盘满了" });
    const e = enqueue(s, "memory.commit", "dot_a");
    s.succeed<"memory.commit">(e, { committedRev: 3, headOid: "abc123" });
    expect(s.get("memoryRepos", "dot_a")).toMatchObject({ headRev: 3, committedRev: 3, headOid: "abc123", lastError: null });
  });

  it("重建的结果一样写回；版本比已经记下的旧的不往回改", () => {
    const s = new CoreSim();
    repo(s, { id: "profile", headRev: 5, committedRev: 5, headOid: "new" });
    const e = enqueue(s, "memory.repo.rebuild", "profile");
    s.succeed<"memory.repo.rebuild">(e, { committedRev: 4, headOid: "old" });
    expect(s.get("memoryRepos", "profile")).toMatchObject({ committedRev: 5, headOid: "new" });
  });

  it("同一个版本、HEAD 不同（清除泄露重建前算出来的旧结果）：不改；记下的 HEAD 是空的时照常写", () => {
    const s = new CoreSim();
    repo(s, { id: "dot_a", headRev: 3, committedRev: 3, headOid: "after-purge" });
    const e = enqueue(s, "memory.commit", "dot_a");
    s.succeed<"memory.commit">(e, { committedRev: 3, headOid: "before-purge" });
    expect(s.get("memoryRepos", "dot_a")).toMatchObject({ committedRev: 3, headOid: "after-purge" });
    const rb = enqueue(s, "memory.repo.rebuild", "dot_a");
    s.succeed<"memory.repo.rebuild">(rb, { committedRev: 3, headOid: "before-purge" });
    expect(s.get("memoryRepos", "dot_a")).toMatchObject({ headOid: "after-purge" });
    // 版本更高的照常写（清除之后又提交了新的写入）
    mutate(s, (d) => d.update("memoryRepos", "dot_a", { headRev: 4 }));
    const e2 = enqueue(s, "memory.commit", "dot_a");
    s.succeed<"memory.commit">(e2, { committedRev: 4, headOid: "next" });
    expect(s.get("memoryRepos", "dot_a")).toMatchObject({ committedRev: 4, headOid: "next" });
    repo(s, { id: "dot_b", headRev: 2, committedRev: 2, headOid: null });
    const e3 = enqueue(s, "memory.commit", "dot_b");
    s.succeed<"memory.commit">(e3, { committedRev: 2, headOid: "filled" });
    expect(s.get("memoryRepos", "dot_b")).toMatchObject({ headOid: "filled" });
  });

  it("重试用尽还失败：记 lastError，版本不动", () => {
    const s = new CoreSim();
    repo(s, { id: "dot_a" });
    const e = enqueue(s, "memory.commit", "dot_a");
    s.fail(e, "ENOSPC: no space left on device");
    expect(s.get("memoryRepos", "dot_a")).toMatchObject({ committedRev: 1, lastError: expect.stringContaining("ENOSPC") });
  });

  it("仓库不存在：只记一笔，不建", () => {
    const s = new CoreSim();
    const e = enqueue(s, "memory.commit", "dot_zzz");
    s.succeed<"memory.commit">(e, { committedRev: 1, headOid: "x" });
    expect(s.state.find("memoryRepos", {})).toEqual([]);
  });
});

describe("重启对账：记忆仓库（8.8 第 1 条）", () => {
  it("committedRev < headRev、又没有排着的：补排一个 memory.commit；已经对齐的不排", () => {
    const s = new CoreSim();
    repo(s, { id: "dot_a", headRev: 3, committedRev: 1 });
    repo(s, { id: "dot_b", headRev: 2, committedRev: 2 });
    repo(s, { id: "profile", headRev: 1, committedRev: 0 });
    restart(s);
    expect(commits(s, "dot_a")).toHaveLength(1);
    expect(commits(s, "dot_b")).toHaveLength(0);
    expect(commits(s, "profile")).toHaveLength(1);
    expect(commits(s, "dot_a")[0]!.queueKey).toBe("memory:dot_a");
  });

  it("已经排着 memory.commit 或 memory.repo.rebuild（含正在跑的）：不重复排", () => {
    const s = new CoreSim();
    repo(s, { id: "dot_a" });
    repo(s, { id: "dot_b" });
    enqueue(s, "memory.commit", "dot_a");
    const rb = enqueue(s, "memory.repo.rebuild", "dot_b");
    s.state.setEffectStatus(rb.effectId, "running", s.now);
    restart(s);
    expect(commits(s, "dot_a")).toHaveLength(1);
    expect(commits(s, "dot_b")).toHaveLength(0);
    // 它们不绑定进程，对账不取消
    expect(s.state.effectRows.get(rb.effectId)!.status).toBe("running");
  });
});
