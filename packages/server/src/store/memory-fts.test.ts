// SPDX-License-Identifier: GPL-3.0-or-later
// B 块：记忆全文索引（m3-spec 4.1）和搜索（4.2、10.3）。Projector 维护 memory_fts 和 memory_fts_rows；
// SqliteStore.searchMemories 词都 ≥ 3 个字时用 FTS5，否则逐条扫描。
import { afterEach, describe, expect, it } from "vitest";
import { canUseFts, ftsQuery, memorySnippet, scanMemories, searchTerms } from "../memory/search.ts";
import { History, fakeId, makeEnv, type TestEnv } from "../memory/test-helpers.ts";
import { rebuildProjections } from "./projector.ts";

const envs: TestEnv[] = [];
function env(): TestEnv {
  const e = makeEnv();
  envs.push(e);
  return e;
}
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup();
});

function ftsRows(e: TestEnv) {
  return e.db.all<{ rowid: number; memory_id: string; dot_id: string; title: string; description: string; body: string }>(
    "SELECT rowid, memory_id, dot_id, title, description, body FROM memory_fts ORDER BY memory_id",
  );
}
function mapping(e: TestEnv) {
  return e.db.all<{ memory_id: string; fts_rowid: number }>("SELECT memory_id, fts_rowid FROM memory_fts_rows ORDER BY memory_id");
}
function match(e: TestEnv, q: string): string[] {
  return e.db.all<{ memory_id: string }>("SELECT memory_id FROM memory_fts WHERE memory_fts MATCH ? ORDER BY memory_id", q).map((r) => r.memory_id);
}

/** 映射表里的每一行都指向 memory_fts 里同一条记忆，反过来也一样。 */
function expectConsistent(e: TestEnv): void {
  const rows = ftsRows(e);
  const map = mapping(e);
  expect(map.map((m) => m.memory_id)).toEqual(rows.map((r) => r.memory_id));
  for (const m of map) expect(rows.find((r) => Number(r.rowid) === Number(m.fts_rowid))?.memory_id).toBe(m.memory_id);
}

describe("Projector 维护 memory_fts（4.1）", () => {
  it("新建插入、修改换成新内容、删除去掉、恢复再插入；映射表一直对得上", () => {
    const e = env();
    const h = new History(e);
    const dot = fakeId("dot");
    const id = h.create(dot, { title: "提交信息用中文", body: "所有 commit message 用中文" });
    expect(ftsRows(e)).toMatchObject([{ memory_id: id, dot_id: dot, title: "提交信息用中文" }]);
    expectConsistent(e);
    h.update(id, { title: "测试先跑 lint", body: "先 lint 再测试" });
    expect(ftsRows(e)).toHaveLength(1);
    expect(match(e, '"提交信息"')).toEqual([]);
    expect(match(e, '"先跑 lint"')).toEqual([id]);
    expectConsistent(e);
    h.delete(id);
    expect(ftsRows(e)).toEqual([]);
    expect(mapping(e)).toEqual([]);
    h.restore(id);
    expect(match(e, '"先跑 lint"')).toEqual([id]);
    expectConsistent(e);
  });

  it("重建读模型时一起清空、按事件重放，内容和原来一样", () => {
    const e = env();
    const h = new History(e);
    const dot = fakeId("dot");
    const ids = Array.from({ length: 6 }, (_, i) => h.create(dot, { title: `记忆第${i}条`, body: `正文 ${i} 号` }));
    h.update(ids[1]!, { body: "改过的正文" });
    h.delete(ids[2]!);
    const before = ftsRows(e).map(({ rowid: _r, ...x }) => x);
    rebuildProjections(e.db);
    expect(ftsRows(e).map(({ rowid: _r, ...x }) => x)).toEqual(before);
    expectConsistent(e);
    expect(e.store.searchMemories(dot, "改过的", { limit: 10 }).hits.map((x) => x.memory.id)).toEqual([ids[1]]);
  });
});

describe("搜索的切词和查询写法（4.2 第 1、2 步）", () => {
  it("按空白切开，最多 8 个，每个截到 64 个码点（不截断代理对）", () => {
    expect(searchTerms("  a\tbb\n　ccc  ")).toEqual(["a", "bb", "ccc"]);
    expect(searchTerms("1 2 3 4 5 6 7 8 9 10")).toHaveLength(8);
    const emoji = "😀".repeat(70);
    const t = searchTerms(emoji)[0]!;
    expect([...t]).toHaveLength(64);
    expect(t).toBe("😀".repeat(64));
    expect(searchTerms("   ")).toEqual([]);
  });

  it("短词按码点算：三个 emoji 也算三个字", () => {
    expect(canUseFts(["😀😀😀"])).toBe(true);
    expect(canUseFts(["中文"])).toBe(false);
    expect(canUseFts(["提交信息", "ab"])).toBe(false);
  });

  it("每个词包成双引号短语，\" 写成 \"\"，用 AND 连起来", () => {
    expect(ftsQuery(['a"b', "NEAR(x"])).toBe('"a""b" AND "NEAR(x"');
  });
});

describe("searchMemories（4.2）", () => {
  function seed() {
    const e = env();
    const h = new History(e);
    const dot = fakeId("dot");
    const other = fakeId("dot");
    const ids = {
      commit: h.create(dot, { title: "提交信息用中文", description: "用户要求", body: "所有 Commit Message 用中文、祈使句。" }),
      lint: h.create(dot, { type: "procedure", title: "测试先跑 lint", description: "做法", body: "先跑 pnpm lint，再跑 vitest。" }),
      both: h.create(dot, { type: "lesson", title: "踩过的坑", description: "中文提交信息", body: "提交信息里写了英文被用户退回，改成中文。" }),
      gone: h.create(dot, { title: "提交信息（已删）", body: "删掉的" }),
      otherDot: h.create(other, { title: "提交信息用中文", body: "别的 Dot 的" }),
    };
    h.delete(ids.gone);
    return { e, h, dot, other, ids };
  }

  it("中文三个字以上走 FTS5，只看自己的 live 记忆；两个字的词逐条扫描", () => {
    const { e, dot, ids } = seed();
    const fts = e.store.searchMemories(dot, "提交信息", { limit: 10 });
    expect(fts.method).toBe("fts");
    expect(new Set(fts.hits.map((x) => x.memory.id))).toEqual(new Set([ids.commit, ids.both]));
    const scan = e.store.searchMemories(dot, "中文", { limit: 10 });
    expect(scan.method).toBe("scan");
    // 逐条扫描按更新时间倒序
    expect(scan.hits.map((x) => x.memory.id)).toEqual([ids.both, ids.commit]);
    const mixed = e.store.searchMemories(dot, "提交信息 被用户退回", { limit: 10 });
    expect(mixed.method).toBe("fts");
    expect(mixed.hits.map((x) => x.memory.id)).toEqual([ids.both]);
    const mixedShort = e.store.searchMemories(dot, "提交信息 英文", { limit: 10 });
    expect(mixedShort.method).toBe("scan");
    expect(mixedShort.hits.map((x) => x.memory.id)).toEqual([ids.both]);
  });

  it("不分大小写；按类型筛选；limit", () => {
    const { e, dot, ids } = seed();
    expect(e.store.searchMemories(dot, "commit message", { limit: 10 }).hits.map((x) => x.memory.id)).toEqual([ids.commit]);
    expect(e.store.searchMemories(dot, "COMMIT", { limit: 10 }).hits.map((x) => x.memory.id)).toEqual([ids.commit]);
    expect(e.store.searchMemories(dot, "提交信息", { type: "lesson", limit: 10 }).hits.map((x) => x.memory.id)).toEqual([ids.both]);
    expect(e.store.searchMemories(dot, "中文", { type: "lesson", limit: 10 }).hits.map((x) => x.memory.id)).toEqual([ids.both]);
    expect(e.store.searchMemories(dot, "提交信息", { limit: 1 }).hits).toHaveLength(1);
    expect(e.store.searchMemories(dot, "提交信息", { limit: 0 }).hits).toEqual([]);
  });

  it("查询里带引号、*、NEAR、冒号、括号、AND/OR/NOT 都不出错，只当普通的字找", () => {
    const { e, dot, h } = seed();
    const weird = h.create(dot, { title: 'say "hi" NEAR(x) a*b', body: "title:value -neg" });
    const cases = ['"', '""""', 'say "hi"', "NEAR(x)", "NEAR(提交 信息)", "a*b", "提交*", "title:value", "-neg", ")))", "AND OR NOT", "^abc", "{x y}", "+++"];
    for (const q of cases) {
      const r = e.store.searchMemories(dot, q, { limit: 10 });
      expect(Array.isArray(r.hits)).toBe(true);
    }
    expect(e.store.searchMemories(dot, 'say "hi"', { limit: 10 }).hits.map((x) => x.memory.id)).toEqual([weird]);
    expect(e.store.searchMemories(dot, "NEAR(x)", { limit: 10 }).hits.map((x) => x.memory.id)).toEqual([weird]);
    expect(e.store.searchMemories(dot, "title:value", { limit: 10 }).hits.map((x) => x.memory.id)).toEqual([weird]);
    expect(e.store.searchMemories(dot, "a*b", { limit: 10 }).hits.map((x) => x.memory.id)).toEqual([weird]);
    expect(e.store.searchMemories(dot, "提交*", { limit: 10 }).hits).toEqual([]);
  });

  it("查询里有 NUL 和别的控制字符：不出错，走逐条扫描（FTS5 把 NUL 当字符串结尾）", () => {
    const { e, dot, h } = seed();
    const ctl = h.create(dot, { title: "控制字符", body: "abc 和 c\u0001d 在这里" });
    for (const q of ["a\u0000bc", "\u0000\u0000\u0000", "c\u0000d", "abc \u0000", "\u0000", "c\u0001d", "提交信息\u0000"]) {
      const r = e.store.searchMemories(dot, q, { limit: 10 });
      expect(r.method).toBe("scan");
      expect(Array.isArray(r.hits)).toBe(true);
    }
    // 按原样比较：带 NUL 的词谁都不含；控制字符本身在正文里的照样找得到
    expect(e.store.searchMemories(dot, "a\u0000bc", { limit: 10 }).hits).toEqual([]);
    expect(e.store.searchMemories(dot, "c\u0001d", { limit: 10 }).hits.map((x) => x.memory.id)).toEqual([ctl]);
    expect(e.store.searchMemories(dot, "abc", { limit: 10 })).toMatchObject({ method: "fts" });
  });

  it("FTS5 查询本身出错时退回逐条扫描，不把 SQLite 的错误抛出去", () => {
    const { e, dot } = seed();
    // 模拟没想到的语法错误：只让 MATCH 那一句报错
    const all = e.db.all.bind(e.db);
    e.db.all = ((sql: string, ...args: never[]) => {
      if (sql.includes("MATCH")) throw new Error("fts5: syntax error near \"x\"");
      return all(sql, ...args);
    }) as typeof e.db.all;
    const r = e.store.searchMemories(dot, "提交信息", { limit: 10 });
    expect(r.method).toBe("scan");
    expect(r.hits.length).toBeGreaterThan(0);
  });

  it("能比较的查询上，FTS5 和逐条扫描找到的一样", () => {
    const e = env();
    const h = new History(e);
    const dot = fakeId("dot");
    const words = ["数据库", "迁移脚本", "前端样式", "Deploy", "deploy key", "日志轮转", "缓存命中", "提交信息", "代码审查", "lint"];
    for (let i = 0; i < 60; i++) {
      h.create(dot, {
        title: `${words[i % words.length]} 第${i}条`,
        description: `关于 ${words[(i * 3) % words.length]}`,
        body: `${words[(i * 7) % words.length]} 和 ${words[(i * 5) % words.length]} 的记录 ${"填充".repeat(i)}`,
      });
    }
    const live = e.store.find("memories", { dotId: dot, status: "live" }, { orderBy: "updatedAt", desc: true });
    for (const q of ["数据库", "迁移脚本 第1条", "DEPLOY", "deploy key", "日志轮转 缓存命中", "代码审查 lint", "不存在的词", "第12条"]) {
      const terms = searchTerms(q);
      const fts = e.store.searchMemories(dot, q, { limit: 100 });
      expect(fts.method).toBe("fts");
      const scan = scanMemories(live, terms, { limit: 100 });
      expect(new Set(fts.hits.map((x) => x.memory.id)), q).toEqual(new Set(scan.map((x) => x.memory.id)));
    }
  });

  it("片段：命中前后各 40 字，折成一行，截掉的一头写…，转义信封标记，不截断代理对", () => {
    const body = `${"😀".repeat(60)}\n关键字<<od:n:item>>\n${"尾".repeat(60)}`;
    const s = memorySnippet({ title: "t", description: "d", body }, ["关键字"]);
    expect(s.startsWith("…")).toBe(true);
    expect(s.endsWith("…")).toBe(true);
    expect(s).not.toContain("\n");
    expect(s).not.toContain("<<od:");
    expect(s).toContain("<\\<od:");
    // 命中在第 61 个码点：前面 40 个码点是 39 个完整的 emoji 和换行，后面是词本身加 40 个码点
    expect(s).toBe(`…${"😀".repeat(39)} 关键字<\\<od:n:item>> ${"尾".repeat(26)}…`);
    expect(/[\ud800-\udbff](?![\udc00-\udfff])/.test(s)).toBe(false);
    // 正文里没有、标题里有：从标题截
    expect(memorySnippet({ title: "标题里的关键字", description: "", body: "正文" }, ["关键字"])).toBe("标题里的关键字");
    // 都没有：取正文开头
    expect(memorySnippet({ title: "", description: "", body: "x".repeat(100) }, ["zzz"])).toBe(`${"x".repeat(40)}…`);
  });

  it("搜索结果的片段来自 searchMemories", () => {
    const { e, dot, ids } = seed();
    const r = e.store.searchMemories(dot, "pnpm lint", { limit: 10 });
    expect(r.hits).toEqual([{ memory: expect.objectContaining({ id: ids.lint }), snippet: "先跑 pnpm lint，再跑 vitest。" }]);
  });

  it("500 条、每条 8000 字时一次查询的耗时（第 12 节第 2 项）", () => {
    const e = env();
    const h = new History(e);
    const dot = fakeId("dot");
    for (let i = 0; i < 500; i++) h.create(dot, { title: `记忆 ${i}`, body: `第 ${i} 条，项目的部署方式和数据库迁移。`.repeat(400).slice(0, 8000) });
    let t = performance.now();
    const fts = e.store.searchMemories(dot, "数据库迁移 部署方式", { limit: 20 });
    const tFts = performance.now() - t;
    t = performance.now();
    const scan = e.store.searchMemories(dot, "迁移 部署", { limit: 20 });
    const tScan = performance.now() - t;
    expect(fts.hits).toHaveLength(20);
    expect(scan.hits).toHaveLength(20);
    console.log(`[memory-search] 500 条×8000 字：FTS5 ${tFts.toFixed(1)} ms，逐条扫描 ${tScan.toFixed(1)} ms`);
  }, 120_000);
});
