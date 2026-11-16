// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 70（m3-spec 10.2）：搜索和使用次数。
// 中文三字以上走 FTS5、两个字走逐条扫描，结果一样（FakeHost 的逐条扫描实现和 SQLite 的结果也一样：逐条扫描的顺序和片段都一样）；
// 查询里带 "、*、NEAR 不出错；memory_view 后这一轮结束 useCount+1，同一轮读两次只算一次；重放 memory.usage 不重复计数；搜索不计数。
import { afterEach, expect, test } from "vitest";
import type { Memory } from "@opendots/contracts";
import { scanMemorySearch } from "../../server/src/dot/testing/fake-host.ts";
import { scanMemories, searchTerms } from "../../server/src/memory/search.ts";
import { Scenario, dotSubmit } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const NOTES = [
  { type: "procedure", title: "部署流程", description: "怎么部署到测试环境", body: "先跑 pnpm build，再执行 deploy 脚本部署到测试环境。" },
  { type: "preference", title: "提交信息", description: "用户要求提交信息写中文", body: "所有提交信息用中文写，第一行不超过五十字。" },
  { type: "fact", title: "数据库地址", description: "测试环境的数据库", body: "测试环境的数据库在 db.internal:5432，部署前要先迁移。" },
  { type: "lesson", title: "NEAR 查询踩过的坑", description: "FTS 的 NEAR 语法", body: 'SQLite 的 NEAR("a" "b") 写法和 * 前缀查询，要原样当成字来找。' },
  { type: "reference", title: "查询语法备忘", description: "原样写在笔记里的特殊写法", body: '命令 pnpm* build 和 title:配置 "引号"" 都按字找。' },
] as const;

type Hits = { hits: { memory: { id: string }; snippet: string }[] };
const ids = (r: Hits) => r.hits.map((h) => h.memory.id).sort();
/** 按顺序的命中：编号和片段。 */
const ordered = (r: Hits) => r.hits.map((h) => [h.memory.id, h.snippet]);
/** 每条命中的片段（FTS5 按 bm25 排，FakeHost 按更新时间排，顺序不比，只比每条的片段）。 */
const snippets = (r: Hits) => Object.fromEntries(r.hits.map((h) => [h.memory.id, h.snippet]));

test("场景 70：FTS 和逐条扫描结果一样、和 FakeHost 的一样；特殊字符不出错；读记忆一轮计一次，重放、搜索不计数", async () => {
  s = await Scenario.create({ dots: [{ name: "小点", charter: "帮你管项目" }, { name: "旁人", charter: "别的 Dot" }] });
  const sc = s;
  const dot = sc.dotId;
  const other = sc.dots["旁人"]!;
  const mem: Record<string, string> = {};
  for (const n of NOTES) {
    const out = await dotSubmit(sc, dot, { type: "memory.create", payload: { ...n, dotId: dot, origin: "self", originRef: null, reason: "记下来", by: "dot" } });
    mem[n.title] = (out as { result: { memoryId: string } }).result.memoryId;
  }
  // 别的 Dot 也有一条含"部署流程"的：搜不到它的
  await dotSubmit(sc, other, {
    type: "memory.create",
    payload: { dotId: other, type: "fact", title: "别人的部署流程", description: "d", body: "部署流程", origin: "self", originRef: null, reason: "r", by: "dot" },
  });
  // 删掉的不出现在结果里
  const gone = await dotSubmit(sc, dot, {
    type: "memory.create",
    payload: { dotId: dot, type: "fact", title: "旧的部署流程", description: "d", body: "部署流程（作废）", origin: "self", originRef: null, reason: "r", by: "dot" },
  });
  expect(gone, JSON.stringify(gone)).toMatchObject({ status: "accepted" });
  await dotSubmit(sc, dot, { type: "memory.delete", payload: { memoryId: (gone as { result: { memoryId: string } }).result.memoryId, reason: "作废", by: "dot" } });
  await sc.settle();

  const store = sc.app.store;
  const live = sc.find("memories", { dotId: dot, status: "live" });
  const both = (q: string, opts: { type?: "procedure" | "fact" | "preference" | "lesson" | "reference"; limit: number } = { limit: 20 }) => ({
    sqlite: store.searchMemories(dot, q, opts),
    fake: scanMemorySearch(live, q, opts),
  });

  // ---- 三字以上走 FTS5、两个字走逐条扫描，结果一样 ----
  const fts = both("部署流程");
  expect(fts.sqlite.method).toBe("fts");
  expect(ids(fts.sqlite)).toEqual([mem["部署流程"]]);
  const scan = both("部署 流程");
  expect(scan.sqlite.method).toBe("scan");
  expect(ids(scan.sqlite)).toEqual(ids(fts.sqlite));
  expect(ids(both("测试环境").sqlite)).toEqual(ids(both("测试 环境").sqlite));
  expect(ids(both("测试环境").sqlite)).toEqual([mem["部署流程"], mem["数据库地址"]].sort());

  // ---- SQLite 和 FakeHost：办法、结果集合、每条的片段都一样；逐条扫描的还要顺序一样（都按更新时间倒序、同时按编号倒序） ----
  const queries = ["部署流程", "部署 流程", "测试环境", "测试", "中文 提交", "pnpm build", "PNPM", 'NEAR("a"', "*", '"', 'NEAR("a" "b")', "部署 前", "不存在的词", "db.internal:5432", "环境 部署", "pnpm 的"];
  let scans = 0;
  for (const q of queries) {
    const r = both(q);
    expect({ q, method: r.sqlite.method, ids: ids(r.sqlite), snippets: snippets(r.sqlite) }).toEqual({ q, method: r.fake.method, ids: ids(r.fake), snippets: snippets(r.fake) });
    if (r.sqlite.method === "scan") {
      scans++;
      expect({ q, hits: ordered(r.sqlite) }).toEqual({ q, hits: ordered(r.fake) });
    }
  }
  expect(scans).toBeGreaterThanOrEqual(6);
  // 至少有一个逐条扫描的查询命中多条，顺序的比较才有意义
  expect(both("环境 部署").sqlite.hits.length).toBeGreaterThanOrEqual(2);
  // 含控制字符的词：SQLite 走逐条扫描（canUseFts），结果和 FakeHost 一样；FakeHost 报的办法不一样，见文件末尾的 test.fails
  const ctl = both("部署\u0000流程");
  expect(ctl.sqlite.method).toBe("scan");
  expect(ordered(ctl.sqlite)).toEqual(ordered(ctl.fake));
  const typed = both("测试", { type: "fact", limit: 20 });
  expect(ids(typed.sqlite)).toEqual([mem["数据库地址"]]);
  expect(ids(typed.fake)).toEqual(ids(typed.sqlite));

  // ---- 查询里带 "、*、NEAR、冒号、减号：按字找，不报错，三字以上的照样走 FTS5（searchMemories 出错会悄悄退回扫描，所以要核对 method） ----
  const literal: [string, string[]][] = [
    ['NEAR("a" "b")', [mem["NEAR 查询踩过的坑"]!]],
    ["pnpm* build", [mem["查询语法备忘"]!]],
    ['title:配置 "引号""', [mem["查询语法备忘"]!]],
    ['"引号""', [mem["查询语法备忘"]!]],
    ["NEAR/3 部署流程", []],
    ["-部署流程", []],
    ["部署流程 AND 提交信息", []],
  ];
  for (const [q, want] of literal) {
    const r = store.searchMemories(dot, q, { limit: 20 });
    expect({ q, method: r.method, ids: ids(r) }).toEqual({ q, method: "fts", ids: [...want].sort() });
    // FakeHost 的逐条扫描按字找，命中一样
    expect(ids(scanMemorySearch(live, q, { limit: 20 })), q).toEqual(ids(r));
  }
  // 有不到三个字的词（OR）：走逐条扫描，OR 也只是字
  expect(store.searchMemories(dot, "部署流程 OR 提交信息", { limit: 20 })).toMatchObject({ method: "scan", hits: [] });
  expect(store.searchMemories(dot, 'NEAR("a"', { limit: 20 })).toMatchObject({ method: "fts" });
  expect(ids(store.searchMemories(dot, 'NEAR("a"', { limit: 20 }))).toEqual([mem["NEAR 查询踩过的坑"]]);
  expect(ids(store.searchMemories(dot, "部署流程 OR 提交信息", { limit: 20 }))).toEqual([]);

  // ---- 经过工具：输出格式；搜索不计数 ----
  const r1 = await sc.dotTool<{ text: string }>("memory_search", { query: "部署流程" });
  expect(r1.text).toContain("找到 1 条：");
  expect(r1.text).toContain(`- ${mem["部署流程"]} [procedure] 部署流程 — 怎么部署到测试环境`);
  expect(r1.text).not.toContain("逐条扫描");
  const r2 = await sc.dotTool<{ text: string }>("memory_search", { query: "部署 流程" });
  expect(r2.text).toContain("找到 1 条：");
  expect(r2.text).toContain("（有不到三个字的词，按逐条扫描找的）");
  expect((await sc.dotTool<{ text: string }>("memory_search", { query: '"*NEAR' })).text).toContain("没有找到");
  expect(sc.find("memoryUsage", {})).toEqual([]);
  expect(sc.events("memory_usage.updated")).toHaveLength(0);

  // ---- memory_view：这一轮读两次只算一次，读两条各算一次 ----
  const deploy = mem["部署流程"]!;
  const commit = mem["提交信息"]!;
  sc.model
    .for(dot)
    .call({ tool: "memory_view", args: { memoryId: deploy } }, { tool: "memory_view", args: { memoryId: deploy } })
    .call({ tool: "memory_view", args: { memoryId: commit } }, { tool: "memory_view", args: { memoryId: deploy } })
    .say("看完了");
  await sc.tell("看看部署流程");
  await sc.settle();
  expect(sc.get("memoryUsage", deploy)).toMatchObject({ useCount: 1, dotId: dot });
  expect(sc.get("memoryUsage", commit)).toMatchObject({ useCount: 1 });
  expect(sc.app.store.get("memoryUsage", mem["数据库地址"]!)).toBeFalsy();

  // 下一轮再读一次：+1
  await sc.dotTool("memory_view", { memoryId: deploy });
  expect(sc.get("memoryUsage", deploy).useCount).toBe(2);
  const lastUsed = sc.get("memoryUsage", deploy).lastUsedAt;
  expect(lastUsed).not.toBeNull();

  // ---- 重放 memory.usage（同一个命令编号）：命中回执，不重复计数 ----
  const receipts = sc.app.db.raw
    .prepare("SELECT command_id FROM command_receipts WHERE command_type = 'memory.usage' AND status = 'accepted' ORDER BY rowid")
    .all() as { command_id: string }[];
  expect(receipts).toHaveLength(2);
  expect(receipts.every((r) => r.command_id.startsWith("cmd:memuse:"))).toBe(true);
  const replay = await sc.app.run(
    "runtime",
    { type: "memory.usage", payload: { dotId: dot, memoryIds: [deploy, commit], at: "2026-11-15T09:30:00.000Z" } },
    receipts[0]!.command_id,
  );
  expect(replay).toMatchObject({ status: "accepted", duplicate: true });
  expect(sc.get("memoryUsage", deploy).useCount).toBe(2);
  expect(sc.get("memoryUsage", commit).useCount).toBe(1);

  // 搜索之后计数照旧
  await sc.dotTool("memory_search", { query: "部署流程" });
  expect(sc.get("memoryUsage", deploy).useCount).toBe(2);
  // 读别人的记忆被拒，不计数
  const others = sc.find("memories", { dotId: other })[0]!;
  expect((await sc.dotTool<{ text: string }>("memory_view", { memoryId: others.id })).text).toContain("这条记忆不是你的");
  expect(sc.app.store.get("memoryUsage", others.id)).toBeFalsy();
});

// TODO（规格没说清，待定）：m3-spec 4.2 第 2 步只按词长选办法（每个词 ≥ 3 个码点走 FTS5），没有提控制字符；
// B 块的 server/src/memory/search.ts canUseFts 另加了"含控制字符的词走逐条扫描"（U+0000 在 FTS5 的查询里加了引号也报错，
// 就算去掉这一条，searchMemories 出错退回扫描也还是报 scan），D 块的 FakeHost（fake-host.ts 的 memorySearchMethod）照规格原文只看词长，
// 报 fts；memory_search 末尾"按逐条扫描找的"那句两边就不一样。要规格的负责人定：在 4.2 补上"含控制字符的词走逐条扫描"，
// 再由 D 块让 FakeHost 跟上（这个用例就会通过，把 test.fails 改成 test）；或者改这个用例的期望。
test.fails("FakeHost 对含控制字符的词报的搜索办法和 SQLite 一样（现在 FakeHost 报 fts、SQLite 报 scan）", () => {
  const m = {
    id: "mem_01a1de6f-52d6-7000-a0df-000000000001",
    dotId: "dot_x",
    type: "fact",
    title: "部署流程",
    description: "d",
    body: "b",
    origin: "self",
    originRef: null,
    rev: 1,
    status: "live",
    createdAt: "2026-11-15T09:00:00.000Z",
    updatedAt: "2026-11-15T09:00:00.000Z",
    createdBy: "dot",
    updatedBy: "dot",
    lastWriteId: "mwr_x",
  } as const;
  expect(scanMemorySearch([m], "部署\u0000流程", { limit: 10 }).method).toBe("scan");
});

// TODO（D 块，fake-host.ts）：片段的大小写处理和 search.ts 不一样。toLowerCase 改变长度的字（比如 İ 变成 i + U+0307）
// 在片段的范围里时，FakeHost 的 memorySnippet 在小写的那一份上截，片段变成小写的原文（"i̇stanbul"），search.ts 逐个码点折叠、
// 截原文（"İstanbul"）。没找到词时 FakeHost 返回空串，search.ts 返回正文开头。D 块改成直接用 search.ts 的 memorySnippet 后，把 test.fails 改成 test。
test.fails("FakeHost 的片段和 SQLite 的一样：含 toLowerCase 后变长的字（İ）", () => {
  const m: Memory = {
    id: "mem_01a1de6f-52d6-7000-a0df-000000000002",
    dotId: "dot_x",
    type: "fact",
    title: "İstanbul 机房",
    description: "d",
    body: "İstanbul 机房的备用线路在二楼。",
    origin: "self",
    originRef: null,
    rev: 1,
    status: "live",
    createdAt: "2026-11-15T09:00:00.000Z",
    updatedAt: "2026-11-15T09:00:00.000Z",
    createdBy: "dot",
    updatedBy: "dot",
    lastWriteId: "mwr_x",
  };
  for (const q of ["备用 线路", "机房"]) {
    const sqlite = scanMemories([m], searchTerms(q), { limit: 10 });
    const fake = scanMemorySearch([m], q, { limit: 10 }).hits;
    expect(fake.map((h) => h.snippet), q).toEqual(sqlite.map((h) => h.snippet));
  }
});
