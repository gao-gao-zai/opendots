// SPDX-License-Identifier: GPL-3.0-or-later
// I 块：FakeHost 和真实现对齐（m3-spec 4.2、10.1；m1-spec 3.7）——
// 记忆搜索的办法、命中和片段和 SqliteStore 用同一份规则（memory/search.ts）：含控制字符的词走逐条扫描，
// 片段逐个码点折叠大小写、截原文，一个词都找不到时取正文开头，读哪些记忆（type 先筛、扫描最多 500 条）也一样；DotRuntime 的自动暂停照 core 通知你（dot_auto_paused）。
import { describe, expect, test } from "vitest";
import type { Memory } from "@opendots/contracts";
import { memorySnippet as sqliteSnippet, scanMemories, searchTerms } from "../../memory/search.ts";
import { addDot } from "./e2-fixtures.ts";
import { FakeHost, MEMORY_SCAN_MAX, memorySearchMethod, memorySnippet, scanMemorySearch } from "./fake-host.ts";

const mem = (over: Partial<Memory> = {}): Memory => ({
  id: "mem_1",
  dotId: "dot_1",
  type: "fact",
  title: "部署流程",
  description: "怎么部署",
  body: "先构建再部署。",
  origin: "self",
  originRef: null,
  rev: 1,
  status: "live",
  createdAt: "2026-11-15T09:00:00.000Z",
  updatedAt: "2026-11-15T09:00:00.000Z",
  createdBy: "dot",
  updatedBy: "dot",
  lastWriteId: "mwr_1",
  ...over,
});

describe("FakeHost 的记忆搜索和 SQLite 的规则一样（m3-spec 4.2）", () => {
  test("办法：词都 ≥ 3 个码点、不含控制字符才报 fts；没有词时和 SqliteStore 一样报 fts", () => {
    expect(memorySearchMethod(["部署流程"])).toBe("fts");
    expect(memorySearchMethod(["部署"])).toBe("scan");
    expect(memorySearchMethod(["部署\u0000流程"])).toBe("scan");
    expect(memorySearchMethod(["部署\u0007流程", "测试环境"])).toBe("scan");
    expect(memorySearchMethod([])).toBe("fts");
    expect(scanMemorySearch([mem()], "部署\u0000流程", { limit: 5 }).method).toBe("scan");
  });

  test("片段就是 search.ts 的：大小写变长的字截原文；只在字段合起来才找得到时取正文开头", () => {
    const m = mem({ title: "İstanbul 机房", body: "İstanbul 机房的备用线路在二楼。" });
    for (const q of ["备用 线路", "机房", "istanbul"]) {
      expect(scanMemorySearch([m], q, { limit: 5 }).hits.map((h) => h.snippet), q).toEqual(scanMemories([m], searchTerms(q), { limit: 5 }).map((h) => h.snippet));
    }
    expect(memorySnippet).toBe(sqliteSnippet);
    // 一个词都找不到（FTS5 的大小写规则和这里不完全一样时会这样）：取正文开头，不是空串
    expect(memorySnippet(mem(), ["不存在"])).toBe("先构建再部署。");
  });

  test("命中、type、limit、顺序（更新时间倒序，相同时编号倒序）", () => {
    const rows = [
      mem({ id: "mem_a", updatedAt: "2026-11-15T09:00:00.000Z" }),
      mem({ id: "mem_b", updatedAt: "2026-11-15T10:00:00.000Z" }),
      mem({ id: "mem_c", updatedAt: "2026-11-15T10:00:00.000Z", type: "lesson" }),
      mem({ id: "mem_d", status: "deleted" }),
    ];
    expect(scanMemorySearch(rows, "部署", { limit: 10 }).hits.map((h) => h.memory.id)).toEqual(["mem_c", "mem_b", "mem_a"]);
    expect(scanMemorySearch(rows, "部署", { limit: 10, type: "fact" }).hits.map((h) => h.memory.id)).toEqual(["mem_b", "mem_a"]);
    expect(scanMemorySearch(rows, "部署", { limit: 1 }).hits.map((h) => h.memory.id)).toEqual(["mem_c"]);
    expect(scanMemorySearch(rows, "   ", { limit: 10 }).hits).toEqual([]);
  });
});

describe("FakeHost 读哪些记忆来搜和 SqliteStore 一样", () => {
  /** 一条旧的 lesson、500 条更新的 fact，都含"部署流程"。 */
  function many(): { host: FakeHost; dotId: string } {
    const host = new FakeHost();
    const dotId = addDot(host, { name: "前端 Dot" });
    host.mutate((d) => {
      d.put("memories", mem({ id: "mem_old", dotId, type: "lesson", updatedAt: "2026-11-01T00:00:00.000Z" }));
      for (let i = 0; i < MEMORY_SCAN_MAX; i++) {
        d.put("memories", mem({ id: `mem_f${String(i).padStart(3, "0")}`, dotId, updatedAt: `2026-11-15T09:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z` }));
      }
    });
    return { host, dotId };
  }

  test("逐条扫描：先按 type 筛再取最新的 500 条，旧的那条 lesson 也找得到", () => {
    const { host, dotId } = many();
    const out = host.store.searchMemories(dotId, "部署", { type: "lesson", limit: 10 });
    expect(out.method).toBe("scan");
    expect(out.hits.map((h) => h.memory.id)).toEqual(["mem_old"]);
    // 不筛 type：只读最新的 500 条，旧的那条不在里面（SqliteStore 也一样）
    const all = host.store.searchMemories(dotId, "部署", { limit: 1000 });
    expect(all.hits).toHaveLength(MEMORY_SCAN_MAX);
    expect(all.hits.some((h) => h.memory.id === "mem_old")).toBe(false);
  });

  test("FTS5 那条路没有 500 条的上限：超过 500 条也都搜得到", () => {
    const { host, dotId } = many();
    const out = host.store.searchMemories(dotId, "部署流程", { limit: 1000 });
    expect(out.method).toBe("fts");
    expect(out.hits).toHaveLength(MEMORY_SCAN_MAX + 1);
    expect(host.store.searchMemories(dotId, "部署流程", { type: "lesson", limit: 10 }).hits.map((h) => h.memory.id)).toEqual(["mem_old"]);
  });
});

describe("FakeHost 的 dot.pause 照 core 通知你（m1-spec 3.7）", () => {
  test("DotRuntime 的自动暂停发 dot_auto_paused；你暂停的、已经暂停的不发", () => {
    const host = new FakeHost();
    const a = addDot(host, { name: "前端 Dot" });
    const b = addDot(host, { name: "后端 Dot" });
    expect(host.run("dot.pause", { dotId: a, reason: "daily_cost" }, "runtime").status).toBe("accepted");
    const ns = host.store.find("notifications", { kind: "dot_auto_paused" });
    expect(ns).toHaveLength(1);
    expect(ns[0]).toMatchObject({
      dotId: a,
      status: "unread",
      title: "前端 Dot 已自动暂停",
      body: "今天的花费达到上限（失控保护，3.7）。检查对话后可以恢复。",
    });
    expect(host.store.get("dots", a)).toMatchObject({ status: "paused", pauseReason: "daily_cost" });
    // 已经暂停了：不再通知
    host.run("dot.pause", { dotId: a, reason: "runaway_model_requests" }, "runtime");
    expect(host.store.find("notifications", { kind: "dot_auto_paused" })).toHaveLength(1);
    // 你暂停的不通知
    expect(host.run("dot.pause", { dotId: b }).status).toBe("accepted");
    expect(host.store.find("notifications", { kind: "dot_auto_paused" })).toHaveLength(1);
  });
});
