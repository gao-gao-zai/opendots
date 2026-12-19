// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 86（m3-spec 10.2，3.7）：清除泄露管到记忆。走真实的 HTTP 接口（POST /maintenance/purge-leak）。
// 记忆正文、标题、描述、理由、档案、MemoryWrite 里的泄露值都换成占位；memory_fts 搜不到原值；
// 清除后 memory_fts_data 的内容和在同样的正文上新建的索引逐字节一样（没有残留的旧段），整个库文件里也搜不到原值；
// git 仓库重建，所有对象（含不可达的）里也没有原值；重建完才发布 leak.purged。
// 后半（压缩）：压缩摘要里的泄露值（DotCompaction.summary、新会话的种子）换成占位；清除时正在做的压缩（摘要请求已发出、
// 换会话还没做），换完会话后新会话的消息、系统提示词里都没有原值（原值也在一条记忆的标题、描述里，新会话的记忆索引要是
// 按清除前的读模型生成就会带上它）。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { openDatabase } from "../../server/src/db/database.ts";
import { StepGate, compactionsOf, replyAt, rowText, sessionRows, setTrigger } from "../src/compaction-f2b.ts";
import {
  Scenario,
  dotSubmit,
  fauxAssistantMessage,
  fauxSummary,
  gitObjectsContain,
  memoryGitLog,
  memoryRepoDir,
  promptSection,
  repoFile,
  repoHistoryMismatch,
  webClient,
} from "../src/index.ts";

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

test("归档后仍可删除记忆并清除写入历史、Git 对象中的泄露值", async () => {
  s = await Scenario.create({ http: true });
  const sc = s;
  const dotId = sc.dotId;
  const web = await webClient(sc);
  const { memoryId } = (await sc.run("user", {
    type: "memory.create",
    payload: { dotId, type: "reference", title: "旧部署记录", description: "部署", body: LEAK, by: "user" },
  })) as { memoryId: string };
  await sc.settle();
  await sc.run("user", { type: "dot.archive", payload: { dotId, confirm: true } });
  expect((await web.patch(`/memories/${memoryId}`, { baseRev: 1, title: "不允许修改" })).status).toBe(409);
  expect((await web.post(`/memories/${memoryId}/delete`, { baseRev: 1 })).status).toBe(200);
  await sc.settle();
  const dir = memoryRepoDir(sc, dotId);
  expect(gitObjectsContain(dir, LEAK)).toBe(true);
  const res = await web.post("/maintenance/purge-leak", { values: [LEAK] });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  await sc.settle();
  expect(sc.get("memories", memoryId)).toMatchObject({ body: PLACEHOLDER, status: "deleted" });
  expect(JSON.stringify(sc.find("memoryWrites", { memoryId }))).not.toContain(LEAK);
  expect(gitObjectsContain(dir, LEAK)).toBe(false);
  expect(sc.get("dots", dotId)).toMatchObject({ currentSessionId: null, archivedAt: expect.any(String) });
  expect(sc.find("deliveries", { dotId, status: ["pending", "held"] })).toHaveLength(0);
});

// ---------- 后半：压缩 ----------

/** 一轮结束时读数到触发点：自动压缩（触发点设成 40000）。 */
async function compactAfterTurn(sc: Scenario): Promise<string> {
  await setTrigger(sc, 40_000);
  const faux = sc.model.for(sc.dotId);
  faux.script(replyAt("在的", 3000));
  await sc.tell("在吗");
  await sc.settle();
  const old = sc.get("dots", sc.dotId).currentSessionId!;
  faux.script(replyAt("记下了", 40_000));
  await sc.tell("记一下部署令牌放哪");
  return old;
}

test("场景 86 后半：压缩摘要里的泄露值：DotCompaction 的摘要、新会话的种子、旧会话里的摘要回复都换成占位，之后的请求里也没有原值", async () => {
  s = await Scenario.create({ http: true });
  const sc = s;
  const dot = sc.dotId;
  const web = await webClient(sc);
  const faux = sc.model.for(dot);
  faux.onSummary(fauxSummary({ extra: `- 部署令牌是 ${LEAK}` }));
  const old = await compactAfterTurn(sc);
  await sc.settle();

  const [c] = compactionsOf(sc, dot);
  expect(c).toMatchObject({ status: "completed", method: "in_prefix" });
  expect(c!.summary).toContain(LEAK);
  const fresh = c!.newSessionId!;
  expect(rowText(sessionRows(sc, fresh)[0]!)).toContain(LEAK);
  expect(sessionRows(sc, old).some((r) => r.excluded && rowText(r).includes(LEAK))).toBe(true);
  expect(dbText(sc)).toContain(LEAK);

  const res = await web.post("/maintenance/purge-leak", { values: [LEAK] });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  await sc.settle();

  const after = sc.get("dotCompactions", c!.id);
  expect(after.summary).not.toContain(LEAK);
  expect(after.summary).toContain(`部署令牌是 ${PLACEHOLDER}`);
  const seed = rowText(sessionRows(sc, fresh)[0]!);
  expect(seed).not.toContain(LEAK);
  expect(seed).toContain(`部署令牌是 ${PLACEHOLDER}`);
  expect(sessionRows(sc, old).some((r) => r.excluded && rowText(r).includes(`部署令牌是 ${PLACEHOLDER}`))).toBe(true);
  // 整个库（含事件日志、读模型）里都没有原值
  expect(dbText(sc)).not.toContain(LEAK);
  // GET /dots/:id/compactions 的列表、对话页读到的也没有
  const list = await web.get(`/dots/${dot}/compactions`);
  expect(list.status).toBe(200);
  expect(JSON.stringify(list.body)).not.toContain(LEAK);
  const page = await web.get(`/dots/${dot}/sessions/${fresh}/messages?limit=200`);
  expect(JSON.stringify(page.body)).not.toContain(LEAK);
  expect(JSON.stringify(page.body)).toContain(PLACEHOLDER);

  // 之后新会话上的请求：种子里是占位，没有原值
  faux.script(fauxAssistantMessage("好的"));
  await sc.tell("令牌在哪");
  await sc.settle();
  const req = faux.payloadsOf("batch").at(-1)!;
  expect(req.options.sessionId).toBe(fresh);
  expect(JSON.stringify(req.context)).not.toContain(LEAK);
  expect(JSON.stringify(req.context)).toContain(PLACEHOLDER);
});

test("场景 86 后半：清除时压缩正在生成摘要（摘要里有泄露值）：清除等这一步做完、在换会话之前改写，换完会话后新会话的消息、系统提示词里都没有原值", async () => {
  s = await Scenario.create({ http: true });
  const sc = s;
  const dot = sc.dotId;
  const web = await webClient(sc);
  const faux = sc.model.for(dot);
  const gate = new StepGate();
  faux.onSummary(gate.step(fauxSummary({ extra: `- 部署令牌是 ${LEAK}` })));
  // 摘要一推进到 swapping（事件发布时）记下当时的摘要：清除之前，原值确实在压缩里
  // 之后发布的事件按顺序记下（类型、当时有没有原值）：看换会话是不是在 leak.purged 之后、发布时就已经没有原值
  const atSwapping: string[] = [];
  const later: { type: string; leaked: boolean }[] = [];
  const off = sc.app.bus.subscribe((e) => {
    if (atSwapping.length > 0) later.push({ type: e.body.type, leaked: JSON.stringify(e.body.payload).includes(LEAK) });
    if (e.body.type !== "dot_compaction.updated") return;
    const p = e.body.payload as { status: string; summary: string | null };
    if (p.status === "swapping") atSwapping.push(p.summary ?? "");
  });
  // 知道清除什么时候开始（manager 的 purgeLeak 被调用）：它先让每个 Dot 的运行时停下，排在正在做的那一步后面
  let purgeStarted!: () => void;
  const started = new Promise<void>((r) => (purgeStarted = r));
  const dots = sc.app.dots as unknown as { purgeLeak: (...a: unknown[]) => unknown };
  const realPurge = dots.purgeLeak.bind(dots);
  dots.purgeLeak = (...a: unknown[]) => {
    const out = realPurge(...a);
    purgeStarted();
    return out;
  };

  // 原值也放进一条记忆的标题、描述（压缩前、旧会话开始之后记的）：新会话的系统提示词里的记忆索引按换会话时的读模型生成，
  // 要是用的是清除之前的样子，原值就会进新会话的系统提示词
  const mem = await dotSubmit(sc, dot, {
    type: "memory.create",
    payload: { dotId: dot, type: "reference", title: `部署令牌 ${LEAK}`, description: `令牌 ${LEAK} 放在保险柜`, body: "见保险柜", origin: "self", originRef: null, reason: "记下来", by: "dot" },
  });
  expect(mem.status, JSON.stringify(mem)).toBe("accepted");
  await sc.settle();
  expect(sc.get("dotSessions", sc.get("dots", dot).currentSessionId!).systemPrompt).not.toContain(LEAK);

  try {
    const old = await compactAfterTurn(sc);
    // 不能用 sc.settle 等：它等压缩做完，而压缩停在闸门上
    await gate.entered;
    const [c] = compactionsOf(sc, dot);
    expect(c).toMatchObject({ status: "summarizing" });
    const purge = web.post("/maintenance/purge-leak", { values: [LEAK] });
    await started;
    // 让 suspend 排进运行时的串行队列（在 purgeLeak 的 then 里），再放行摘要请求
    for (let i = 0; i < 3; i++) await new Promise<void>((r) => setImmediate(r));
    gate.open();
    const res = await purge;
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await sc.settle();
    off();

    // 摘要那一步是在清除之前做完的：推进到 swapping 时摘要里还是原值
    expect(atSwapping).toHaveLength(1);
    expect(atSwapping[0]).toContain(LEAK);
    const done = sc.get("dotCompactions", c!.id);
    expect(done).toMatchObject({ status: "completed" });
    expect(done.summary).not.toContain(LEAK);
    expect(done.summary).toContain(`部署令牌是 ${PLACEHOLDER}`);
    // 换会话在改写之后：换会话那几条事件（新会话开始、种子消息、压缩完成）发布时就已经没有原值。
    // leak.purged 在 secret.purge_leak 命令提交时发布，那时改写、恢复运行时都做完了，排在换会话之后也正常。
    const types = later.map((x) => x.type);
    expect(types.slice(0, 3)).toEqual(["dot_session.ended", "dot_session.started", "dot.message.appended"]);
    expect(types).toContain("leak.purged");
    expect(later.filter((x) => x.leaked)).toEqual([]);
    // 新会话的消息（种子）和系统提示词里都没有原值
    const fresh = sc.get("dotSessions", done.newSessionId!);
    expect(sc.get("dots", dot)).toMatchObject({ status: "idle", compacting: false, currentSessionId: fresh.id });
    expect(fresh.parentSessionId).toBe(old);
    const rows = sessionRows(sc, fresh.id);
    expect(JSON.stringify(rows.map((r) => r.message))).not.toContain(LEAK);
    expect(rowText(rows[0]!)).toContain(`部署令牌是 ${PLACEHOLDER}`);
    expect(fresh.systemPrompt).not.toContain(LEAK);
    // 那条记忆确实在新会话的记忆索引里，标题、描述里的原值换成了占位
    const index = promptSection(fresh.systemPrompt, "你的记忆索引")!;
    expect(index).toContain(`部署令牌 ${PLACEHOLDER}`);
    expect(index).toContain(`令牌 ${PLACEHOLDER} 放在保险柜`);
    expect(dbText(sc)).not.toContain(LEAK);
    // 新会话上的请求里也没有
    faux.script(fauxAssistantMessage("好的"));
    await sc.tell("令牌在哪");
    await sc.settle();
    const req = faux.payloadsOf("batch").at(-1)!;
    expect(req.options.sessionId).toBe(fresh.id);
    expect(JSON.stringify(req.context)).not.toContain(LEAK);
  } finally {
    gate.open();
    off();
  }
});
