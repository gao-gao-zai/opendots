// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 86（m3-spec 10.2，3.7）：清除泄露管到记忆。走真实的 HTTP 接口（POST /maintenance/purge-leak）。
// 记忆正文、标题、描述、理由、档案、MemoryWrite 里的泄露值都换成占位；memory_fts 搜不到原值；
// 清除后 memory_fts_data 的内容和在同样的正文上新建的索引逐字节一样（没有残留的旧段），整个库文件里也搜不到原值；
// git 仓库重建，所有对象（含不可达的）里也没有原值；重建完才发布 leak.purged。
// "摘要里的值、清除时正在做的压缩换会话后新会话里没有原值"要等压缩运行时（D2 块），记为 todo。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { openDatabase } from "../../server/src/db/database.ts";
import { Scenario, dotSubmit, gitObjectsContain, memoryGitLog, memoryRepoDir, repoFile, repoHistoryMismatch, webClient } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

// 不像密钥的样子（cleanText 的疑似密钥规则不会先把它换掉），只能靠清除泄露换掉
const LEAK = "LEAKVALUE-7f3a9c21b4zq";
const PLACEHOLDER = "‹secret:leaked›";

function fileHas(file: string, needle: string): boolean {
  return existsSync(file) && readFileSync(file).includes(Buffer.from(needle, "utf8"));
}

/** 数据库里所有表的所有行（二进制列按十六进制）。 */
function dbText(sc: Scenario): string {
  const raw = sc.app.db.raw;
  const tables = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
  let out = "";
  for (const t of tables) {
    for (const row of raw.prepare(`SELECT * FROM "${t}"`).all() as Record<string, unknown>[]) {
      out += `${t} ${JSON.stringify(row, (_k, v: unknown) => (v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v))}\n`;
    }
  }
  return out;
}

test("场景 86：清除泄露：记忆、档案、写入记录、全文索引、库文件、git 历史都没有原值；leak.purged 在重建之后", async () => {
  s = await Scenario.create({ http: true });
  const sc = s;
  const dot = sc.dotId;
  const web = await webClient(sc);
  const create = async (title: string, body: string, extra: Record<string, string> = {}) => {
    const out = await dotSubmit(sc, dot, {
      type: "memory.create",
      payload: { dotId: dot, type: "reference", title, description: extra.description ?? "说明", body, origin: "self", originRef: null, reason: extra.reason ?? "记下来", by: "dot" },
    });
    expect(out.status, JSON.stringify(out)).toBe("accepted");
    return (out as unknown as { result: { memoryId: string } }).result.memoryId;
  };
  const clean = await create("部署方式", "用 docker compose 部署");
  const leaky = await create("部署令牌放哪", `部署用的令牌是 ${LEAK}，放在 CI 里`, { reason: `记下 ${LEAK} 的位置`, description: `令牌 ${LEAK}` });
  const old = await create(`旧令牌 ${LEAK}`, `旧令牌 ${LEAK} 已经作废`);
  await dotSubmit(sc, dot, { type: "memory.delete", payload: { memoryId: old, reason: "作废了", by: "dot" } });
  await dotSubmit(sc, dot, { type: "memory.update", payload: { memoryId: clean, description: "compose 文件在仓库根目录", reason: "补充", by: "dot" } });
  // 让 FTS5 多几段：一条条地加
  for (let i = 0; i < 20; i++) await create(`填充 ${i}`, `填充正文 ${i}`);
  // 档案：直接提交（网页接口的 cleanText 不认它，结果一样；这里不经过网页，省一次往返）
  await sc.run("user", { type: "user_profile.update", payload: { body: `我的 token 是 ${LEAK}`, baseRev: 0, reason: "", by: "user" } });
  await sc.settle();

  const dotDir = memoryRepoDir(sc, dot);
  const profDir = memoryRepoDir(sc, "profile");
  expect(gitObjectsContain(dotDir, LEAK)).toBe(true);
  expect(gitObjectsContain(profDir, LEAK)).toBe(true);
  expect(sc.app.store.searchMemories(dot, "LEAKVALUE", { limit: 10 }).hits).toHaveLength(1);
  const oldHead = sc.get("memoryRepos", dot).headOid;

  // leak.purged 发布的那一刻：git 仓库已经重建好、没有原值
  const atPurged: { dot: boolean; profile: boolean }[] = [];
  const off = sc.app.bus.subscribe((e) => {
    if ((e as { body: { type: string } }).body.type === "leak.purged") atPurged.push({ dot: gitObjectsContain(dotDir, LEAK), profile: gitObjectsContain(profDir, LEAK) });
  });
  const res = await web.post("/maintenance/purge-leak", { values: [LEAK] });
  off();
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  await sc.settle();
  expect(atPurged).toEqual([{ dot: false, profile: false }]);

  // ---- 读模型：都换成了占位 ----
  const m = sc.get("memories", leaky);
  expect(m.body).toBe(`部署用的令牌是 ${PLACEHOLDER}，放在 CI 里`);
  expect(m.description).toBe(`令牌 ${PLACEHOLDER}`);
  expect(sc.get("memories", old).title).toBe(`旧令牌 ${PLACEHOLDER}`);
  expect(sc.get("userProfile", "profile").body).toBe(`我的 token 是 ${PLACEHOLDER}`);
  for (const w of sc.find("memoryWrites", {})) expect(JSON.stringify(w)).not.toContain(LEAK);
  expect(sc.find("memoryWrites", { memoryId: leaky })[0]!.reason).toBe(`记下 ${PLACEHOLDER} 的位置`);

  // ---- 全文索引：原值搜不到，别的词照样搜得到 ----
  const store = sc.app.store;
  expect(store.searchMemories(dot, "LEAKVALUE", { limit: 10 }).hits).toEqual([]);
  expect(store.searchMemories(dot, "7f3a9c21b4zq", { limit: 10 }).hits).toEqual([]);
  expect(store.searchMemories(dot, "部署用的令牌", { limit: 10 }).hits.map((h) => h.memory.id)).toEqual([leaky]);
  expect(store.searchMemories(dot, "compose", { limit: 10 }).hits.map((h) => h.memory.id)).toEqual([clean]);

  // memory_fts_data 和在同样内容上新建的索引逐字节一样（没有残留的旧段）
  const raw = sc.app.db.raw;
  const rows = raw.prepare("SELECT rowid, memory_id, dot_id, title, description, body FROM memory_fts ORDER BY rowid").all() as {
    rowid: number;
    memory_id: string;
    dot_id: string;
    title: string;
    description: string;
    body: string;
  }[];
  expect(rows.length).toBeGreaterThan(20);
  const fresh = openDatabase(":memory:");
  try {
    for (const r of rows) {
      fresh.run("INSERT INTO memory_fts (rowid, memory_id, dot_id, title, description, body) VALUES (?, ?, ?, ?, ?, ?)", r.rowid, r.memory_id, r.dot_id, r.title, r.description, r.body);
    }
    fresh.exec("INSERT INTO memory_fts(memory_fts) VALUES('rebuild')");
    const ours = (raw.prepare("SELECT id, block FROM memory_fts_data ORDER BY id").all() as { id: number; block: Uint8Array }[]).map((x) => [x.id, Buffer.from(x.block).toString("hex")]);
    const theirs = fresh.all<{ id: number; block: Uint8Array }>("SELECT id, block FROM memory_fts_data ORDER BY id").map((x) => [x.id, Buffer.from(x.block).toString("hex")]);
    expect(ours).toEqual(theirs);
  } finally {
    fresh.close();
  }

  // ---- 整个库：每张表每一行、库文件和 WAL 里都没有原值 ----
  expect(dbText(sc)).not.toContain(LEAK);
  const dbFile = join(sc.app.paths.dataDir, "opendots.db");
  expect(existsSync(dbFile)).toBe(true);
  expect(fileHas(dbFile, LEAK)).toBe(false);
  expect(fileHas(`${dbFile}-wal`, LEAK)).toBe(false);

  // ---- git：重建，所有对象里都没有原值；提交和写入记录一一对应；headOid 换了 ----
  expect(gitObjectsContain(dotDir, LEAK)).toBe(false);
  expect(gitObjectsContain(profDir, LEAK)).toBe(false);
  expect(repoHistoryMismatch(sc, dot)).toBeNull();
  expect(repoHistoryMismatch(sc, "profile")).toBeNull();
  const log = memoryGitLog(dotDir);
  expect(log.find((c) => c.writeId === sc.find("memoryWrites", { memoryId: leaky })[0]!.id)!.message).toContain(`记下 ${PLACEHOLDER} 的位置`);
  expect(sc.get("memoryRepos", dot).headOid).toBe(log.at(-1)!.oid);
  expect(sc.get("memoryRepos", dot).headOid).not.toBe(oldHead);
  expect(repoFile(sc, "profile", "profile.md")).toBe(`我的 token 是 ${PLACEHOLDER}\n`);
  expect(repoFile(sc, dot, `entries/${leaky}.md`)).toContain(PLACEHOLDER);
  expect(existsSync(join(sc.app.paths.memoryDir, "purge-pending.json"))).toBe(false);

  // ---- 之后照常写记忆、提交 ----
  await create("清除之后", "照常能写");
  await sc.settle();
  expect(repoHistoryMismatch(sc, dot)).toBeNull();
  const found = await sc.dotTool<{ text: string }>("memory_search", { query: "部署用的令牌" });
  expect(found.text).toContain(leaky);
  expect(found.text).not.toContain(LEAK);
});

// 待 D2 块合入后在本文件补上（负责：D2 合入时的集成清单）：摘要里带着泄露的值时清除，DotCompaction 的摘要和新会话的种子里换成占位；
// 清除时压缩正在 summarizing（摘要请求已发出、换会话还没做），换完会话后新会话的消息、系统提示词里都没有原值。
test.todo("场景 86 后半【D2 合入时补，本文件】：压缩摘要里的泄露值换成占位；清除时正在做的压缩，换会话后新会话里没有原值");
