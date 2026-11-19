// SPDX-License-Identifier: GPL-3.0-or-later
// E 块：里程碑 3 的读写接口（m3-spec 9.1、3.6、3.7、5.3、7.12）——记忆列表的搜索、筛选、排序和使用次数，
// 写入历史分页，Dot 列表的压缩触发点，写接口的固定字段、baseRev、cleanText 计数和 409 的说法。
import type {
  CommandOutcome,
  Dot,
  DotCompaction,
  DotCompactionListItem,
  DotListItem,
  EventBody,
  Memory,
  MemoryDetail,
  MemoryIndexResponse,
  MemoryListItem,
  MemoryRepo,
  MemoryUsage,
  MemoryWrite,
  MemoryWriteDetail,
  UserProfile,
} from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { compactionTriggerOf, memoryWritesPage, searchTerms, sortMemoryItems } from "./memory-reads.ts";
import { makeHarness, type Harness } from "./test-helpers.ts";

const AT = "2026-11-15T00:00:00.000Z";
const at = (min: number) => new Date(Date.parse(AT) + min * 60_000).toISOString();
const ent = <T>(o: Record<string, unknown>): T => ({ createdAt: AT, updatedAt: AT, ...o }) as T;
type ErrorJson = { error: { code: string; message: string; details?: unknown } };

function mem(id: string, over: Partial<Memory> = {}): Memory {
  return {
    id,
    dotId: "dot_a",
    type: "fact",
    title: `标题 ${id}`,
    description: `描述 ${id}`,
    body: `正文 ${id}`,
    origin: "self",
    originRef: null,
    rev: 1,
    status: "live",
    createdAt: AT,
    updatedAt: AT,
    createdBy: "dot",
    updatedBy: "dot",
    lastWriteId: `mwr_${id}`,
    ...over,
  };
}

function write(id: string, rev: number, over: Partial<MemoryWrite> = {}): MemoryWrite {
  return {
    id,
    scope: "dot_a",
    rev,
    memoryId: "mem_1",
    op: "update",
    by: "dot",
    byDotId: "dot_a",
    reason: `第 ${rev} 次`,
    revertOf: null,
    prevWriteId: null,
    after: null,
    commandId: `cmd_${rev}`,
    at: at(rev),
    ...over,
  };
}

function seed(h: Harness): void {
  const ev = (type: string, payload: unknown) => h.store.append({ type, payload } as EventBody);
  const model = { provider: "faux", modelId: "m", reasoning: null, baseUrl: null, apiKeySecret: null, contextWindow: null };
  ev("dot.created", ent<Dot>({ id: "dot_a", name: "前端", role: "specialist", status: "idle", currentSessionId: "dss_a", model: { ...model, contextWindow: 100_000 } }));
  ev("dot.created", ent<Dot>({ id: "dot_b", name: "后端", role: "specialist", status: "idle", currentSessionId: "dss_b", model, compacting: true }));
  ev("dot.created", ent<Dot>({ id: "dot_c", name: "文档", role: "specialist", status: "idle", currentSessionId: null, model }));
  ev("memory.updated", mem("mem_1", { title: "缩进用两个空格", type: "preference", updatedAt: at(1) }));
  ev("memory.updated", mem("mem_2", { title: "部署流程", body: "先跑 pnpm build 再部署", updatedAt: at(3) }));
  ev("memory.updated", mem("mem_3", { title: "API 地址", type: "reference", updatedAt: at(2) }));
  ev("memory.updated", mem("mem_4", { title: "旧的部署办法", body: "已经不用了", status: "deleted", updatedAt: at(4) }));
  ev("memory.updated", mem("mem_9", { dotId: "dot_b", title: "别的 Dot 的部署" }));
  ev("memory_usage.updated", { id: "mem_3", dotId: "dot_a", useCount: 5, lastUsedAt: at(10) } satisfies MemoryUsage);
  ev("memory_usage.updated", { id: "mem_1", dotId: "dot_a", useCount: 5, lastUsedAt: at(20) } satisfies MemoryUsage);
  for (let rev = 1; rev <= 5; rev++) ev("memory_write.recorded", write(`mwr_${rev}`, rev, { prevWriteId: rev > 1 ? `mwr_${rev - 1}` : null, memoryId: rev % 2 ? "mem_1" : "mem_2" }));
  ev("memory_write.recorded", write("mwr_p1", 1, { scope: "profile", memoryId: null, op: "profile", by: "user", byDotId: null, after: { body: "我叫小明" } }));
  ev("memory_repo.updated", { id: "dot_a", headRev: 5, committedRev: 4, headOid: null, lastError: "磁盘满", updatedAt: AT } satisfies MemoryRepo);
}

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
const ids = (r: { items: { id: string }[] }) => r.items.map((x) => x.id);

describe("GET /dots/:id/memories（m3-spec 9.1）", () => {
  it("默认只列 live 的、按更新时间新的在前；不带正文，带使用次数", async () => {
    const h = await makeHarness();
    seed(h);
    const res = await h.request("GET", "/api/v1/dots/dot_a/memories");
    expect(res.status).toBe(200);
    const body = await json<{ items: MemoryListItem[]; nextCursor: null }>(res);
    expect(ids(body)).toEqual(["mem_2", "mem_3", "mem_1"]);
    expect(body.nextCursor).toBeNull();
    expect(body.items[0]).not.toHaveProperty("body");
    expect(body.items.find((m) => m.id === "mem_3")).toMatchObject({ useCount: 5, lastUsedAt: at(10) });
    expect(body.items.find((m) => m.id === "mem_2")).toMatchObject({ useCount: 0, lastUsedAt: null });
  });

  it("type、status 筛选；sort=used 按使用次数、一样多时最近用过的在前；sort=title", async () => {
    const h = await makeHarness();
    seed(h);
    expect(ids(await json(await h.request("GET", "/api/v1/dots/dot_a/memories?type=preference,reference")))).toEqual(["mem_3", "mem_1"]);
    expect(ids(await json(await h.request("GET", "/api/v1/dots/dot_a/memories?status=deleted")))).toEqual(["mem_4"]);
    expect(ids(await json(await h.request("GET", "/api/v1/dots/dot_a/memories?status=live,deleted")))).toEqual(["mem_4", "mem_2", "mem_3", "mem_1"]);
    expect(ids(await json(await h.request("GET", "/api/v1/dots/dot_a/memories?sort=used")))).toEqual(["mem_1", "mem_3", "mem_2"]);
    const byTitle = await json<{ items: MemoryListItem[] }>(await h.request("GET", "/api/v1/dots/dot_a/memories?sort=title"));
    const titles = byTitle.items.map((m) => m.title);
    expect(titles).toEqual([...titles].sort((a, b) => a.localeCompare(b, "zh-CN")));
    expect(titles).toHaveLength(3);
  });

  it("q 走 ReadStore.searchMemories（单个类型时传过去），只搜这个 Dot；连删掉的一起搜时逐条扫描删掉的", async () => {
    const h = await makeHarness();
    seed(h);
    const live = await json<{ items: MemoryListItem[] }>(await h.request("GET", `/api/v1/dots/dot_a/memories?q=${encodeURIComponent(" 部署 ")}`));
    expect(ids(live)).toEqual(["mem_2"]);
    expect(h.store.searchCalls).toEqual([{ dotId: "dot_a", query: "部署", opts: { limit: 500 } }]);
    await h.request("GET", "/api/v1/dots/dot_a/memories?q=x&type=preference");
    expect(h.store.searchCalls[1]!.opts).toEqual({ type: "preference", limit: 500 });
    const all = await json<{ items: MemoryListItem[] }>(await h.request("GET", `/api/v1/dots/dot_a/memories?q=${encodeURIComponent("部署")}&status=live,deleted`));
    expect(ids(all)).toEqual(["mem_2", "mem_4"]);
    const onlyDeleted = await json<{ items: MemoryListItem[] }>(await h.request("GET", `/api/v1/dots/dot_a/memories?q=${encodeURIComponent("部署")}&status=deleted`));
    expect(ids(onlyDeleted)).toEqual(["mem_4"]);
    expect(h.store.searchCalls).toHaveLength(3); // 只搜删掉的不调全文搜索
  });

  it("参数校验：type、status、sort 的取值，q 太长或有控制字符，Dot 不存在", async () => {
    const h = await makeHarness();
    seed(h);
    for (const qs of ["type=nope", "status=gone", "sort=size", "sort=used,title", `q=${"字".repeat(201)}`, "q=a%01b"]) {
      const res = await h.request("GET", `/api/v1/dots/dot_a/memories?${qs}`);
      expect(res.status, qs).toBe(400);
      expect((await json<ErrorJson>(res)).error.code).toBe("bad_request");
    }
    expect((await h.request("GET", `/api/v1/dots/dot_a/memories?q=${"字".repeat(200)}`)).status).toBe(200);
    expect((await h.request("GET", "/api/v1/dots/dot_zz/memories")).status).toBe(404);
  });
});

describe("GET /memory-writes（m3-spec 9.1）", () => {
  it("按仓库列，新的在前；before 和 limit 分页", async () => {
    const h = await makeHarness();
    seed(h);
    const p1 = await json<{ items: MemoryWrite[]; nextCursor: string | null }>(await h.request("GET", "/api/v1/memory-writes?scope=dot_a&limit=2"));
    expect(p1.items.map((w) => w.rev)).toEqual([5, 4]);
    expect(p1.nextCursor).toBe("4");
    const p2 = await json<{ items: MemoryWrite[]; nextCursor: string | null }>(await h.request("GET", `/api/v1/memory-writes?scope=dot_a&limit=2&before=${p1.nextCursor}`));
    expect(p2.items.map((w) => w.rev)).toEqual([3, 2]);
    const p3 = await json<{ items: MemoryWrite[]; nextCursor: string | null }>(await h.request("GET", `/api/v1/memory-writes?scope=dot_a&limit=2&before=${p2.nextCursor}`));
    expect(p3.items.map((w) => w.rev)).toEqual([1]);
    expect(p3.nextCursor).toBeNull();
  });

  it("按一条记忆列；档案的仓库；scope 和 memoryId 都不给时 400；before、limit 不对时 400", async () => {
    const h = await makeHarness();
    seed(h);
    const one = await json<{ items: MemoryWrite[] }>(await h.request("GET", "/api/v1/memory-writes?memoryId=mem_2"));
    expect(one.items.map((w) => w.id)).toEqual(["mwr_4", "mwr_2"]);
    const profile = await json<{ items: MemoryWrite[] }>(await h.request("GET", "/api/v1/memory-writes?scope=profile"));
    expect(profile.items.map((w) => w.id)).toEqual(["mwr_p1"]);
    for (const qs of ["", "limit=5", "scope=dot_a&before=0", "scope=dot_a&before=x", "scope=dot_a&limit=0", "scope=a,b"]) {
      expect((await h.request("GET", `/api/v1/memory-writes?${qs}`)).status, qs).toBe(400);
    }
  });

  it("memoryWritesPage：默认 50 条，最多 500", () => {
    expect(memoryWritesPage({})).toEqual({ before: null, limit: 50 });
    expect(memoryWritesPage({ limit: "9999", before: "7" })).toEqual({ before: 7, limit: 500 });
  });
});

describe("其余的里程碑 3 读接口", () => {
  it("一条记忆的全文和使用次数；一次写入和上一次；仓库；档案（没有时给空档案）；索引", async () => {
    const h = await makeHarness();
    seed(h);
    const d = await json<MemoryDetail>(await h.request("GET", "/api/v1/memories/mem_3"));
    expect(d.memory.body).toBe("正文 mem_3");
    expect(d.usage?.useCount).toBe(5);
    expect((await json<MemoryDetail>(await h.request("GET", "/api/v1/memories/mem_2"))).usage).toBeNull();
    expect((await h.request("GET", "/api/v1/memories/mem_zz")).status).toBe(404);
    const w = await json<MemoryWriteDetail>(await h.request("GET", "/api/v1/memory-writes/mwr_3"));
    expect(w.write.id).toBe("mwr_3");
    expect(w.previous?.id).toBe("mwr_2");
    expect((await json<MemoryWriteDetail>(await h.request("GET", "/api/v1/memory-writes/mwr_1"))).previous).toBeNull();
    const repos = await json<{ items: MemoryRepo[] }>(await h.request("GET", "/api/v1/memory-repos"));
    expect(repos.items[0]).toMatchObject({ id: "dot_a", headRev: 5, committedRev: 4, lastError: "磁盘满" });
    const empty = await json<UserProfile>(await h.request("GET", "/api/v1/user-profile"));
    expect(empty).toMatchObject({ id: "profile", rev: 0, body: "" });
    h.store.append({ type: "user_profile.updated", payload: { id: "profile", rev: 2, body: "我叫小明", updatedAt: AT, updatedBy: "dot", updatedByDotId: "dot_c", lastWriteId: "mwr_p2" } } as EventBody);
    expect(await json<UserProfile>(await h.request("GET", "/api/v1/user-profile"))).toMatchObject({ rev: 2, updatedBy: "dot" });
    const idx = await json<MemoryIndexResponse>(await h.request("GET", "/api/v1/dots/dot_a/memory-index"));
    expect(idx.total).toBe(3);
    expect(idx.text).toContain("缩进用两个空格");
    expect(idx.text).not.toContain("旧的部署办法");
  });

  it("压缩记录：列表新的在前、不带摘要；详情带摘要", async () => {
    const h = await makeHarness();
    seed(h);
    const cp = (id: string, startedAt: string): DotCompaction => ({
      id,
      dotId: "dot_a",
      sessionId: "dss_0",
      newSessionId: "dss_a",
      trigger: "threshold",
      resume: false,
      status: "completed",
      memoryFlush: "done",
      flushFromOrdinal: 10,
      method: "in_prefix",
      tokensBefore: 120_000,
      tokensAfter: 30_000,
      cutOrdinal: 20,
      summary: `摘要 ${id}`,
      coveredFrom: null,
      costUsd: 0.12,
      turnIds: [],
      error: null,
      startedAt,
      endedAt: startedAt,
      by: "opendots",
    });
    h.store.append({ type: "dot_compaction.updated", payload: cp("dcp_1", at(1)) } as EventBody);
    h.store.append({ type: "dot_compaction.updated", payload: cp("dcp_2", at(2)) } as EventBody);
    const list = await json<{ items: DotCompactionListItem[] }>(await h.request("GET", "/api/v1/dots/dot_a/compactions"));
    expect(ids(list)).toEqual(["dcp_2", "dcp_1"]);
    expect(list.items[0]).not.toHaveProperty("summary");
    expect((await json<DotCompaction>(await h.request("GET", "/api/v1/dot-compactions/dcp_1"))).summary).toBe("摘要 dcp_1");
    expect((await h.request("GET", "/api/v1/dot-compactions/dcp_x")).status).toBe(404);
  });
});

describe("GET /dots 的 compacting 和 compactionTrigger（m3-spec 7.1、9.1）", () => {
  it("min(warnAbsoluteTokens, 窗口 × warnFraction)；窗口为 0 时是 warnAbsoluteTokens；没有会话时 null", async () => {
    const windows: Record<string, number> = { dot_a: 100_000, dot_b: 0 };
    const h = await makeHarness({ contextWindowOf: async (d) => windows[d.id] ?? 1_000_000 });
    seed(h);
    const body = await json<{ items: DotListItem[] }>(await h.request("GET", "/api/v1/dots"));
    const by = new Map(body.items.map((d) => [d.id, d] as const));
    expect(by.get("dot_a")).toMatchObject({ compactionTrigger: 80_000, compacting: false, contextWindow: 100_000 });
    expect(by.get("dot_b")).toMatchObject({ compactionTrigger: 150_000, compacting: true, contextWindow: 0 });
    expect(by.get("dot_c")?.compactionTrigger).toBeNull();
    // 没有会话也带窗口（网页按它提示"没有上下文窗口信息"，m3-spec 7.1、9.2）
    expect(by.get("dot_c")?.contextWindow).toBe(1_000_000);
  });

  it("不注入时按内置目录查：模型配置里写了窗口的优先，认不出的模型当成不知道窗口；查窗口出错不影响列表", async () => {
    const h = await makeHarness();
    seed(h);
    const body = await json<{ items: DotListItem[] }>(await h.request("GET", "/api/v1/dots"));
    const by = new Map(body.items.map((d) => [d.id, d] as const));
    expect(by.get("dot_a")?.compactionTrigger).toBe(80_000);
    expect(by.get("dot_b")?.compactionTrigger).toBe(150_000);
    const broken = await makeHarness({ contextWindowOf: async () => Promise.reject(new Error("坏了")) });
    seed(broken);
    const res = await broken.request("GET", "/api/v1/dots");
    expect(res.status).toBe(200);
    expect((await json<{ items: DotListItem[] }>(res)).items.find((d) => d.id === "dot_a")?.compactionTrigger).toBe(150_000);
  });

  it("compactionTriggerOf", () => {
    const usage = { warnAbsoluteTokens: 150_000, warnFraction: 0.8, hardFraction: 0.95 } as Parameters<typeof compactionTriggerOf>[0];
    expect(compactionTriggerOf(usage, 128_000)).toBe(102_400);
    expect(compactionTriggerOf(usage, 1_000_000)).toBe(150_000);
    expect(compactionTriggerOf(usage, 0)).toBe(150_000);
  });
});

describe("记忆和档案的写接口（m3-spec 3.6、3.7、5.3、7.12）", () => {
  it("固定字段不能被请求体改：by=user、手动压缩的 trigger/resume/估算", async () => {
    const h = await makeHarness();
    await h.request("POST", "/api/v1/dots/dot_a/memories", {
      body: { commandId: "c1", dotId: "dot_x", by: "dot", type: "preference", title: "t", description: "d", body: "b" },
    });
    expect(h.sink.last?.body).toEqual({
      type: "memory.create",
      payload: { dotId: "dot_a", by: "user", type: "preference", title: "t", description: "d", body: "b", origin: "self", originRef: null, reason: "" },
    });
    await h.request("PATCH", "/api/v1/memories/mem_1", { body: { commandId: "c2", memoryId: "mem_x", by: "chief", baseRev: 3, title: "新", reason: "" } });
    expect(h.sink.last?.body).toMatchObject({ type: "memory.update", payload: { memoryId: "mem_1", by: "user", baseRev: 3, title: "新" } });
    await h.request("POST", "/api/v1/memories/mem_1/delete", { body: { commandId: "c3", by: "dot", baseRev: 2, reason: "没用了" } });
    expect(h.sink.last?.body).toEqual({ type: "memory.delete", payload: { memoryId: "mem_1", by: "user", baseRev: 2, reason: "没用了" } });
    await h.request("POST", "/api/v1/memory-writes/mwr_9/revert", { body: { commandId: "c4", writeId: "mwr_x", baseRev: 4 } });
    expect(h.sink.last?.body).toMatchObject({ type: "memory.revert", payload: { writeId: "mwr_9", baseRev: 4 } });
    await h.request("PATCH", "/api/v1/user-profile", { body: { commandId: "c5", body: "档案", baseRev: 0, by: "dot", reason: "" } });
    expect(h.sink.last?.body).toEqual({ type: "user_profile.update", payload: { body: "档案", baseRev: 0, by: "user", reason: "" } });
    await h.request("POST", "/api/v1/dots/dot_a/compact", {
      body: { commandId: "c6", trigger: "emergency", resume: true, tokensEstimate: 99, contextWindow: 5 },
    });
    expect(h.sink.last?.body).toEqual({
      type: "dot.compact",
      payload: { dotId: "dot_a", trigger: "manual", resume: false, tokensEstimate: null, contextWindow: null },
    });
  });

  it("改、删、撤销、改档案都要带 baseRev", async () => {
    const h = await makeHarness();
    const cases: [string, string, Record<string, unknown>][] = [
      ["PATCH", "/api/v1/memories/mem_1", { title: "x", reason: "" }],
      ["POST", "/api/v1/memories/mem_1/delete", { reason: "" }],
      ["POST", "/api/v1/memory-writes/mwr_1/revert", {}],
      ["PATCH", "/api/v1/user-profile", { body: "x", reason: "" }],
    ];
    for (const [method, path, body] of cases) {
      const res = await h.request(method, path, { body: { commandId: `c-${path}`, ...body } });
      expect(res.status, path).toBe(400);
      expect((await json<ErrorJson>(res)).error.message).toContain("baseRev");
    }
    expect(h.sink.commands).toHaveLength(0);
  });

  it("记忆和档案的文字过 cleanText：已知密钥和疑似密钥换掉，result 里报换了几处", async () => {
    const h = await makeHarness();
    h.vault.secretValues = [{ name: "gh", value: "super-secret-value" }];
    h.sink.respond = (cmd) => ({ status: "accepted", commandId: cmd.commandId, sequence: 9, result: { memoryId: "mem_n" }, duplicate: false });
    const pem = "-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----";
    const res = await h.request("POST", "/api/v1/dots/dot_a/memories", {
      body: { commandId: "c1", type: "reference", title: "令牌 super-secret-value", description: "d", body: `钥匙：\n${pem}\n完`, reason: "记下 super-secret-value" },
    });
    expect(res.status).toBe(200);
    expect((await json<{ result: unknown }>(res)).result).toEqual({ memoryId: "mem_n", secretsHidden: 3 });
    const p = (h.sink.last!.body as { payload: Record<string, string> }).payload;
    expect(p.title).toBe("令牌 ‹secret:gh›");
    expect(p.body).toBe("钥匙：\n[已隐去：疑似密钥]\n完");
    expect(p.reason).not.toContain("super-secret-value");

    h.sink.respond = (cmd) => ({ status: "accepted", commandId: cmd.commandId, sequence: 10, result: null, duplicate: false });
    const prof = await h.request("PATCH", "/api/v1/user-profile", { body: { commandId: "c2", body: "我的 key super-secret-value", baseRev: 1, reason: "" } });
    expect((await json<{ result: unknown }>(prof)).result).toEqual({ value: null, secretsHidden: 1 });
    const clean = await h.request("POST", "/api/v1/dots/dot_a/memories", { body: { commandId: "c3", type: "preference", title: "t", description: "d", body: "没有密钥" } });
    expect((await json<{ result: unknown }>(clean)).result).toEqual({ value: null, secretsHidden: 0 });
    // 原本就有占位符的不重复计数
    const again = await h.request("PATCH", "/api/v1/memories/mem_1", { body: { commandId: "c4", baseRev: 1, body: "[已隐去：疑似密钥]", reason: "" } });
    expect((await json<{ result: { secretsHidden: number } }>(again)).result.secretsHidden).toBe(0);
  });

  it("版本对不上的 conflict：409，说法是「已经被改过（现在是第 N 版）」，details 带 currentRev", async () => {
    const h = await makeHarness();
    seed(h);
    h.store.append({ type: "memory.updated", payload: mem("mem_1", { rev: 4 }) } as EventBody);
    h.store.append({ type: "user_profile.updated", payload: { id: "profile", rev: 3, body: "x", updatedAt: AT, updatedBy: "dot", updatedByDotId: "dot_c", lastWriteId: "mwr_p1" } } as EventBody);
    const reject = (message: string) => (cmd: { commandId: string }): CommandOutcome => ({ status: "rejected", commandId: cmd.commandId, code: "conflict", message, duplicate: false });
    h.sink.respond = reject("baseRev 不对");
    const res = await h.request("PATCH", "/api/v1/memories/mem_1", { body: { commandId: "c1", baseRev: 2, title: "x", reason: "" } });
    expect(res.status).toBe(409);
    expect((await json<ErrorJson>(res)).error).toMatchObject({
      code: "conflict",
      message: "这条记忆已经被改过（现在是第 4 版），请重新加载",
      details: { currentRev: 4 },
    });
    const del = await h.request("POST", "/api/v1/memories/mem_1/delete", { body: { commandId: "c2", baseRev: 1, reason: "" } });
    expect((await json<ErrorJson>(del)).error.message).toBe("这条记忆已经被改过（现在是第 4 版），请重新加载");
    const rv = await h.request("POST", "/api/v1/memory-writes/mwr_3/revert", { body: { commandId: "c3", baseRev: 1 } });
    expect((await json<ErrorJson>(rv)).error.message).toBe("这条记忆已经被改过（现在是第 4 版），请重新加载");
    const prv = await h.request("POST", "/api/v1/memory-writes/mwr_p1/revert", { body: { commandId: "c4", baseRev: 1 } });
    expect((await json<ErrorJson>(prv)).error.message).toBe("用户档案已经被改过（现在是第 3 版），请重新加载");
    const prof = await h.request("PATCH", "/api/v1/user-profile", { body: { commandId: "c5", body: "y", baseRev: 2, reason: "" } });
    expect(prof.status).toBe(409);
    expect((await json<ErrorJson>(prof)).error.message).toBe("用户档案已经被改过（现在是第 3 版），请重新加载");
    // 版本对得上的冲突（比如标题撞上别的记忆）照决策函数的说法
    h.sink.respond = reject("已经有一条叫「部署流程」的记忆了");
    const same = await h.request("PATCH", "/api/v1/memories/mem_1", { body: { commandId: "c6", baseRev: 4, title: "部署流程", reason: "" } });
    expect(same.status).toBe(409);
    expect((await json<ErrorJson>(same)).error.message).toBe("已经有一条叫「部署流程」的记忆了");
  });
});

describe("memory-reads 的纯函数", () => {
  it("searchTerms：按空白切，最多 8 个词、每个 64 字", () => {
    expect(searchTerms("  a  b\tc ")).toEqual(["a", "b", "c"]);
    expect(searchTerms(Array.from({ length: 10 }, (_, i) => `w${i}`).join(" "))).toHaveLength(8);
    expect(searchTerms("字".repeat(70))[0]).toHaveLength(64);
  });

  it("sortMemoryItems：used 一样多时最近用过的在前，没用过的排后", () => {
    const item = (id: string, useCount: number, lastUsedAt: string | null): MemoryListItem => {
      const { body: _b, ...m } = mem(id);
      return { ...m, useCount, lastUsedAt };
    };
    const sorted = sortMemoryItems([item("a", 1, null), item("b", 1, at(5)), item("c", 3, at(1))], "used");
    expect(sorted.map((m) => m.id)).toEqual(["c", "b", "a"]);
  });
});
