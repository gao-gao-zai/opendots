// SPDX-License-Identifier: GPL-3.0-or-later
// B 块：记忆仓库的提交（m3-spec 3.2、3.3、3.4、3.7、8.5、10.3）。
// 只在 mkdtemp 的临时目录里建仓库；HOME 指向临时目录里的空目录，最后核对没人往里写（isomorphic-git 不读写主目录）。
import fs, { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { log, readCommit, resolveRef } from "isomorphic-git";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PROFILE_SCOPE, type MemoryWrite } from "@opendots/contracts";
import { commitMessage, entryText, indexText, parseTrailers, RepoFold, yamlQuote } from "./format.ts";
import { MemoryPathError, entryFile, repoDir } from "./paths.ts";
import { MemoryRepoWriter, memoryDirProblem } from "./repo.ts";
import { History, at, fakeId, isolateHome, makeEnv, type TestEnv } from "./test-helpers.ts";

const envs: TestEnv[] = [];
function env(): TestEnv {
  const e = makeEnv();
  envs.push(e);
  return e;
}
afterEach(() => {
  for (const e of envs.splice(0)) e.cleanup();
});

// 整个文件的 HOME 都指向一个临时的空目录。
const homeEnv = makeEnv();
let home: ReturnType<typeof isolateHome>;
beforeAll(() => {
  home = isolateHome(homeEnv.home);
});
afterAll(() => {
  const clean = home.untouched();
  home.restore();
  homeEnv.cleanup();
  expect(clean).toBe(true);
});

async function messages(dir: string): Promise<string[]> {
  return (await log({ fs, dir })).map((c) => c.commit.message).reverse();
}

async function treeOf(dir: string): Promise<string> {
  const oid = await resolveRef({ fs, dir, ref: "HEAD" });
  return (await readCommit({ fs, dir, oid })).commit.tree;
}

describe("提交说明、作者和时间（3.3）", () => {
  it("新建、更新、删除、恢复各一次提交，说明照格式写，作者和提交者是 OpenDots，时间是写入的 at", async () => {
    const e = env();
    const h = new History(e);
    const dot = fakeId("dot");
    const id = h.create(dot, { title: "提交信息用中文" });
    h.update(id, { body: "改过的正文" });
    h.delete(id, { by: "user", byDotId: null, reason: "用户在网页上修改" });
    h.restore(id, { by: "user", byDotId: null, reason: "撤销 mwr_x（2026-11-17 09:00）" });
    const w = new MemoryRepoWriter({ memoryDir: e.memoryDir, store: e.store });
    const r = await w.commit(dot);
    const dir = repoDir(e.memoryDir, dot);
    expect(r).toEqual({ committedRev: 4, headOid: await resolveRef({ fs, dir, ref: "HEAD" }) });
    const msgs = await messages(dir);
    expect(msgs).toEqual([
      `新建 ${id}：提交信息用中文\n\n第 1 次写入的理由\n\nOpenDots-Write: ${h.writes[0]!.id}\nOpenDots-Rev: 1\nOpenDots-By: dot ${dot}\n`,
      `更新 ${id}：提交信息用中文\n\n第 2 次写入的理由\n\nOpenDots-Write: ${h.writes[1]!.id}\nOpenDots-Rev: 2\nOpenDots-By: dot ${dot}\n`,
      `删除 ${id}：提交信息用中文\n\n用户在网页上修改\n\nOpenDots-Write: ${h.writes[2]!.id}\nOpenDots-Rev: 3\nOpenDots-By: user\n`,
      `恢复 ${id}：提交信息用中文\n\n撤销 mwr_x（2026-11-17 09:00）\n\nOpenDots-Write: ${h.writes[3]!.id}\nOpenDots-Rev: 4\nOpenDots-By: user\n`,
    ]);
    const commits = (await log({ fs, dir })).reverse();
    commits.forEach((c, i) => {
      const ts = Math.floor(Date.parse(h.writes[i]!.at) / 1000);
      expect(c.commit.author).toEqual({ name: "OpenDots", email: "opendots@localhost", timestamp: ts, timezoneOffset: 0 });
      expect(c.commit.committer).toEqual(c.commit.author);
    });
    // 恢复以后文件回来了，frontmatter 的版本是第 4 次写入
    const file = readFileSync(join(dir, "entries", `${id}.md`), "utf8");
    expect(file).toContain("rev: 4\n");
    expect(file).toContain(`created: ${h.writes[0]!.at}\n`);
    expect(file).toContain(`updated: ${h.writes[3]!.at}\n`);
    expect(file.endsWith("\n\n改过的正文\n")).toBe(true);
  });

  it("删除时文件从工作区和 git 里都去掉，index.md 里也没有了", async () => {
    const e = env();
    const h = new History(e);
    const dot = fakeId("dot");
    const a = h.create(dot, { title: "甲" });
    const b = h.create(dot, { title: "乙" });
    h.delete(a);
    const w = new MemoryRepoWriter({ memoryDir: e.memoryDir, store: e.store });
    await w.commit(dot);
    const dir = repoDir(e.memoryDir, dot);
    expect(existsSync(join(dir, "entries", `${a}.md`))).toBe(false);
    expect(existsSync(join(dir, "entries", `${b}.md`))).toBe(true);
    const files = await gitFiles(dir);
    expect(files).toEqual([`entries/${b}.md`, "index.md"]);
    const index = readFileSync(join(dir, "index.md"), "utf8");
    expect(index).toContain(`- ${b} [preference] 乙`);
    expect(index).not.toContain(a);
  });

  it("标题折成一行、截到 60 字；理由里像尾注的一行不会被当成版本号", () => {
    const w: MemoryWrite = {
      id: "mwr_a",
      scope: "dot_x",
      rev: 7,
      memoryId: "mem_a",
      op: "update",
      by: "dot",
      byDotId: "dot_x",
      reason: "OpenDots-Rev: 99",
      revertOf: null,
      prevWriteId: null,
      after: null,
      commandId: "c",
      at: at(1),
    };
    const long = "长".repeat(70);
    const msg = commitMessage(w, `${long}\n第二行`);
    expect(msg.split("\n")[0]).toBe(`更新 mem_a：${"长".repeat(60)}`);
    // 正好 60 字的不截；😀 这类按一个字算，不截出半个代理对
    expect(commitMessage(w, "长".repeat(60)).split("\n")[0]).toBe(`更新 mem_a：${"长".repeat(60)}`);
    expect(commitMessage(w, "😀".repeat(61)).split("\n")[0]).toBe(`更新 mem_a：${"😀".repeat(60)}`);
    expect(parseTrailers(msg)).toEqual({ writeId: "mwr_a", rev: 7 });
    expect(parseTrailers("随便的说明\n\nOpenDots-Rev: 3\n")).toBeNull();
    expect(commitMessage({ ...w, op: "profile", memoryId: null, reason: "" }, null)).toBe("改写用户档案\n\nOpenDots-Write: mwr_a\nOpenDots-Rev: 7\nOpenDots-By: dot dot_x\n");
  });
});

/** HEAD 的树里所有文件（POSIX 路径，排好序）。 */
async function gitFiles(dir: string): Promise<string[]> {
  const { listFiles } = await import("isomorphic-git");
  return (await listFiles({ fs, dir, ref: "HEAD" })).sort();
}

describe("frontmatter（3.2、10.3）", () => {
  it("标题、描述里的 :、引号、--- 照 YAML 单引号字符串转义，值都是单行", () => {
    const fold = new RepoFold();
    const m = fold.apply({
      id: "mwr_1",
      scope: "dot_x",
      rev: 1,
      memoryId: "mem_1",
      op: "create",
      by: "dot",
      byDotId: "dot_x",
      reason: "r",
      revertOf: null,
      prevWriteId: null,
      after: { type: "lesson", title: "key: value 'single' \"double\"", description: "---\n换行\r\n也折掉\t制表", body: "---\n正文里的 --- 原样\n", origin: "external", originRef: "inf_1'x" },
      commandId: "c",
      at: "2026-11-17T01:00:00.000Z",
    })!;
    expect(entryText(m)).toBe(
      [
        "---",
        "id: mem_1",
        "type: lesson",
        "title: 'key: value ''single'' \"double\"'",
        "description: '--- 换行 也折掉 制表'",
        "origin: external",
        "origin_ref: 'inf_1''x'",
        "created: 2026-11-17T01:00:00.000Z",
        "updated: 2026-11-17T01:00:00.000Z",
        "rev: 1",
        "---",
        "",
        "---",
        "正文里的 --- 原样",
        "",
      ].join("\n"),
    );
    expect(yamlQuote("a b\u0000c")).toBe("'a b c'");
  });

  it("来源编号是平台编号的样子时照 3.2 的例子不加引号", () => {
    const fold = new RepoFold();
    const base = {
      id: "mwr_1",
      scope: "dot_x",
      rev: 1,
      memoryId: "mem_1",
      op: "create" as const,
      by: "dot" as const,
      byDotId: "dot_x",
      reason: "r",
      revertOf: null,
      prevWriteId: null,
      commandId: "c",
      at: "2026-11-17T01:00:00.000Z",
    };
    const m = fold.apply({ ...base, after: { type: "fact", title: "t", description: "d", body: "b", origin: "user", originRef: "dlv_0193aaaa-bbbb-7ccc-8ddd-000000000001" } })!;
    expect(entryText(m)).toContain("\norigin_ref: dlv_0193aaaa-bbbb-7ccc-8ddd-000000000001\n");
    const n = fold.apply({ ...base, memoryId: "mem_2", after: { type: "fact", title: "t", description: "d", body: "b", origin: "user", originRef: "dlv_1: x" } })!;
    expect(entryText(n)).toContain("\norigin_ref: 'dlv_1: x'\n");
  });

  it("没有来源编号写 null；奇怪的时间也加引号", () => {
    const fold = new RepoFold();
    const m = fold.apply({
      id: "mwr_1",
      scope: "dot_x",
      rev: 1,
      memoryId: "mem_1",
      op: "create",
      by: "user",
      byDotId: null,
      reason: "",
      revertOf: null,
      prevWriteId: null,
      after: { type: "fact", title: "t", description: "d", body: "b", origin: "self", originRef: null },
      commandId: "c",
      at: "昨天\n: x",
    })!;
    const t = entryText(m);
    expect(t).toContain("origin_ref: null\n");
    expect(t).toContain("created: '昨天 : x'\n");
  });
});

describe("index.md（3.3）", () => {
  it("按更新时间倒序、不截断，行格式同系统提示词的索引；没有记忆时写“还没有记忆。”", async () => {
    const e = env();
    const h = new History(e);
    const dot = fakeId("dot");
    const ids = Array.from({ length: 5 }, (_, i) => h.create(dot, { title: `第${i}条`, origin: i === 0 ? "external" : "self" }));
    h.update(ids[0]!, { description: "改过了" });
    const w = new MemoryRepoWriter({ memoryDir: e.memoryDir, store: e.store });
    await w.commit(dot);
    const lines = readFileSync(join(repoDir(e.memoryDir, dot), "index.md"), "utf8").split("\n").filter((l) => l.startsWith("- "));
    expect(lines.map((l) => l.split(" ")[1])).toEqual([ids[0], ids[4], ids[3], ids[2], ids[1]]);
    expect(lines[0]).toBe(`- ${ids[0]} [preference] 第0条 — 改过了（更新 ${h.writes[5]!.at.slice(0, 10)}）（来源：外部内容）`);
    const empty = new RepoFold();
    expect(indexText(empty)).toContain("\n还没有记忆。\n");
  });

  it("逐次提交和整个重建写出一样的历史：每个版本的提交（含树）都相同", async () => {
    const e = env();
    const h = new History(e);
    const dot = fakeId("dot");
    const a = h.create(dot, { title: "甲" });
    const inc = new MemoryRepoWriter({ memoryDir: join(e.root, "inc"), store: e.store });
    const oids: string[] = [];
    oids.push((await inc.commit(dot)).headOid!);
    const b = h.create(dot, { title: "乙" });
    oids.push((await inc.commit(dot)).headOid!);
    h.update(a, { title: "甲改" });
    h.delete(b);
    oids.push((await inc.commit(dot)).headOid!);
    h.restore(b);
    h.update(b, { body: "乙的新正文" });
    oids.push((await inc.commit(dot)).headOid!);
    const reb = new MemoryRepoWriter({ memoryDir: join(e.root, "reb"), store: e.store });
    const r = await reb.rebuild(dot);
    expect(r).toEqual({ committedRev: 6, headOid: oids[3] });
    const dirInc = repoDir(join(e.root, "inc"), dot);
    const dirReb = repoDir(join(e.root, "reb"), dot);
    expect((await log({ fs, dir: dirReb })).map((c) => c.oid)).toEqual((await log({ fs, dir: dirInc })).map((c) => c.oid));
    expect(await treeOf(dirReb)).toBe(await treeOf(dirInc));
  });
});

describe("崩溃后的一致性（3.4、场景 89）", () => {
  async function setup() {
    const e = env();
    const h = new History(e);
    const dot = fakeId("dot");
    const a = h.create(dot, { title: "甲" });
    h.create(dot, { title: "乙" });
    const w = new MemoryRepoWriter({ memoryDir: e.memoryDir, store: e.store });
    await w.commit(dot);
    return { e, h, dot, a, w, dir: repoDir(e.memoryDir, dot) };
  }

  async function expectSameAsRebuild(e: TestEnv, dot: string, dir: string): Promise<void> {
    const ref = new MemoryRepoWriter({ memoryDir: join(e.root, "ref"), store: e.store });
    const r = await ref.rebuild(dot);
    expect(await resolveRef({ fs, dir, ref: "HEAD" })).toBe(r.headOid);
  }

  it("文件写了、还没提交就崩溃：下一次整份覆盖再提交，历史和重建的一样", async () => {
    const { e, h, dot, a, w, dir } = await setup();
    h.update(a, { body: "新正文" });
    // 上次写到一半：条目只写了半截，index.md 被截断，还多了一个没人认的文件
    writeFileSync(join(dir, "entries", `${a}.md`), "---\nid: 半截");
    writeFileSync(join(dir, "index.md"), "# 记");
    writeFileSync(join(dir, "entries", "junk.md"), "x");
    const r = await w.commit(dot);
    expect(r.committedRev).toBe(3);
    expect(readFileSync(join(dir, "entries", `${a}.md`), "utf8")).toContain("新正文");
    expect(await gitFiles(dir)).not.toContain("entries/junk.md");
    await expectSameAsRebuild(e, dot, dir);
  });

  it("提交了、结果没回来就崩溃：重跑按 HEAD 的 OpenDots-Rev 跳过，不重复提交", async () => {
    const { e, dot, w, dir } = await setup();
    const before = (await log({ fs, dir })).length;
    const r1 = await w.commit(dot);
    const r2 = await w.commit(dot);
    expect(r2).toEqual(r1);
    expect((await log({ fs, dir })).length).toBe(before);
    await expectSameAsRebuild(e, dot, dir);
  });

  it(".git 被删了：重建，提交和写入一一对应，时间和版本号都对", async () => {
    const { e, h, dot, a, w, dir } = await setup();
    h.update(a, { title: "甲改" });
    rmSync(join(dir, ".git"), { recursive: true, force: true });
    const r = await w.commit(dot);
    expect(r.committedRev).toBe(3);
    const commits = (await log({ fs, dir })).reverse();
    expect(commits.map((c) => parseTrailers(c.commit.message))).toEqual(h.writes.map((x) => ({ writeId: x.id, rev: x.rev })));
    expect(commits.map((c) => c.commit.author.timestamp)).toEqual(h.writes.map((x) => Math.floor(Date.parse(x.at) / 1000)));
    await expectSameAsRebuild(e, dot, dir);
  });

  it("整个目录没了、HEAD 指向坏掉的提交、HEAD 不是读模型里的那次写入：都重建", async () => {
    const { e, dot, w, dir } = await setup();
    rmSync(dir, { recursive: true, force: true });
    expect((await w.commit(dot)).committedRev).toBe(2);
    await expectSameAsRebuild(e, dot, dir);
    writeFileSync(join(dir, ".git", "refs", "heads", "main"), "0123456789012345678901234567890123456789\n");
    expect((await w.commit(dot)).committedRev).toBe(2);
    await expectSameAsRebuild(e, dot, dir);
    // 另一个库里同一个 Dot 的写入（编号都不同）：HEAD 的 OpenDots-Write 对不上，重建
    const other = env();
    const h2 = new History(other);
    h2.create(dot, { title: "别的库" });
    h2.create(dot, { title: "别的库2" });
    const w2 = new MemoryRepoWriter({ memoryDir: e.memoryDir, store: other.store });
    const r = await w2.commit(dot);
    expect(r.committedRev).toBe(2);
    expect((await messages(dir)).every((m) => !m.includes("：甲\n"))).toBe(true);
  });

  it("刚 init、还没有提交（重建在第一次提交前崩溃）：从第 1 版提交", async () => {
    const { e, dot, w, dir } = await setup();
    rmSync(join(dir, ".git", "refs", "heads", "main"));
    expect((await w.commit(dot)).committedRev).toBe(2);
    await expectSameAsRebuild(e, dot, dir);
  });

  it("没有任何写入：不建目录，返回 0", async () => {
    const e = env();
    const dot = fakeId("dot");
    const w = new MemoryRepoWriter({ memoryDir: e.memoryDir, store: e.store });
    expect(await w.commit(dot)).toEqual({ committedRev: 0, headOid: null });
    expect(existsSync(repoDir(e.memoryDir, dot))).toBe(false);
  });

  it(".git/index 被截断（写到一半断电）：当仓库坏了，重建一次，之后照常提交", async () => {
    for (const cut of [0, 20]) {
      const { e, h, dot, a, w, dir } = await setup();
      const index = join(dir, ".git", "index");
      writeFileSync(index, readFileSync(index).subarray(0, cut));
      h.update(a, { body: `截到 ${cut} 字节后的新正文` });
      const r = await w.commit(dot);
      expect(r.committedRev).toBe(3);
      expect((await log({ fs, dir })).length).toBe(3);
      await expectSameAsRebuild(e, dot, dir);
      h.update(a, { body: "再改一次" });
      expect((await w.commit(dot)).committedRev).toBe(4);
      await expectSameAsRebuild(e, dot, dir);
    }
  });

  it("磁盘满这类环境问题：照常抛出（执行器重试），不删仓库重建", async () => {
    const { h, dot, a, w, dir } = await setup();
    const oid = await resolveRef({ fs, dir, ref: "HEAD" });
    h.update(a, { body: "写不进去" });
    const real = fs.writeFileSync;
    const spy = vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, opts) => {
      if (String(file).endsWith(".md")) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      return real(file, data, opts);
    });
    try {
      await expect(w.commit(dot)).rejects.toMatchObject({ code: "ENOSPC" });
    } finally {
      spy.mockRestore();
    }
    expect(await resolveRef({ fs, dir, ref: "HEAD" })).toBe(oid);
    expect((await log({ fs, dir })).length).toBe(2);
    expect((await w.commit(dot)).committedRev).toBe(3);
  });

  it("提交和重建并发：按 scope 的锁一个接一个，历史不乱", async () => {
    const { e, h, dot, a, w, dir } = await setup();
    h.update(a, { body: "x" });
    const rs = await Promise.all([w.commit(dot), w.rebuild(dot), w.commit(dot), w.rebuild(dot)]);
    for (const r of rs) expect(r.committedRev).toBe(3);
    expect((await log({ fs, dir })).length).toBe(3);
    await expectSameAsRebuild(e, dot, dir);
  });
});

describe("清除泄露还没重建完的仓库（3.7）", () => {
  it("记下以后，这个仓库的下一次提交先整个重建、再划掉；别的仓库照常接着提交", async () => {
    const e = env();
    const h = new History(e);
    const a = fakeId("dot");
    const b = fakeId("dot");
    h.create(a, { title: "甲" });
    h.create(b, { title: "乙" });
    const w = new MemoryRepoWriter({ memoryDir: e.memoryDir, store: e.store });
    await w.commit(a);
    await w.commit(b);
    // 盘上的历史里有库里已经没有的东西（模拟清除改写了库、git 还没重建）：多一个没人认的提交文件
    const dirA = repoDir(e.memoryDir, a);
    writeFileSync(join(dirA, "entries", "leak.md"), "泄露值");
    const { add, commit } = await import("isomorphic-git");
    await add({ fs, dir: dirA, filepath: "entries/leak.md" });
    const head = (await log({ fs, dir: dirA, depth: 1 }))[0]!;
    await commit({ fs, dir: dirA, message: head.commit.message, author: head.commit.author });
    w.markPurgePending([a, "../evil"]);
    expect(w.purgePending()).toEqual([a]);
    // 再记一次是合并，不是覆盖
    w.markPurgePending([b]);
    expect(w.purgePending()).toEqual([a, b].sort());
    const r = await w.commit(a);
    expect(r.committedRev).toBe(1);
    expect(existsSync(join(dirA, "entries", "leak.md"))).toBe(false);
    expect((await log({ fs, dir: dirA })).length).toBe(1);
    expect(w.purgePending()).toEqual([b]);
    await w.rebuild(b);
    expect(w.purgePending()).toEqual([]);
    expect(existsSync(join(e.memoryDir, "purge-pending.json"))).toBe(false);
  });

  it("记录文件坏了：盘上所有仓库都算", async () => {
    const e = env();
    const h = new History(e);
    const a = fakeId("dot");
    h.create(a, { title: "甲" });
    h.profile("档案");
    const w = new MemoryRepoWriter({ memoryDir: e.memoryDir, store: e.store });
    await w.commit(a);
    await w.commit(PROFILE_SCOPE);
    mkdirSync(join(e.memoryDir, "dots", "weird"), { recursive: true });
    writeFileSync(join(e.memoryDir, "purge-pending.json"), "{坏");
    expect(w.purgePending()).toEqual([a, PROFILE_SCOPE].sort());
  });
});

describe("路径（3.2、10.3）", () => {
  it("仓库编号、记忆编号格式不对的拒绝拼路径，盘上什么都不建", async () => {
    const e = env();
    const w = new MemoryRepoWriter({ memoryDir: e.memoryDir, store: e.store });
    for (const bad of ["../evil", "dot_1", "dot_0193AAAA-BBBB-7CCC-8DDD-000000000001", "dot:x", "dot_0193aaaa-bbbb-7ccc-8ddd-00000000000/", ""]) {
      await expect(w.commit(bad)).rejects.toBeInstanceOf(MemoryPathError);
      await expect(w.rebuild(bad)).rejects.toBeInstanceOf(MemoryPathError);
    }
    expect(() => entryFile("mem_../../x")).toThrow(MemoryPathError);
    expect(() => entryFile("mem_1")).toThrow(MemoryPathError);
    // 写入记录里的记忆编号不对：一条都不写
    const h = new History(e);
    const dot = fakeId("dot");
    h.create(dot, { title: "好的" });
    h.create(dot, {}, { memoryId: "mem_../../../etc/x" });
    await expect(w.commit(dot)).rejects.toBeInstanceOf(MemoryPathError);
    expect(existsSync(e.memoryDir)).toBe(false);
    expect(repoDir(e.memoryDir, PROFILE_SCOPE)).toBe(join(e.memoryDir, "profile"));
  });
});

describe("用户档案的仓库（3.5）", () => {
  it("profile.md 原地改写，每次一个提交，说明是“改写用户档案”", async () => {
    const e = env();
    const h = new History(e);
    h.profile("我是后端工程师。");
    h.profile("我是后端工程师。\n喜欢简洁的回答。\n", { by: "dot", byDotId: "dot_chief", reason: "用户说的" });
    h.profile("我是后端工程师。\n喜欢简洁的回答。\n", { reason: "用户确认档案" });
    const w = new MemoryRepoWriter({ memoryDir: e.memoryDir, store: e.store });
    const r = await w.commit(PROFILE_SCOPE);
    expect(r.committedRev).toBe(3);
    const dir = repoDir(e.memoryDir, PROFILE_SCOPE);
    expect(readFileSync(join(dir, "profile.md"), "utf8")).toBe("我是后端工程师。\n喜欢简洁的回答。\n");
    const msgs = await messages(dir);
    expect(msgs[1]).toBe(`改写用户档案\n\n用户说的\n\nOpenDots-Write: ${h.writes[1]!.id}\nOpenDots-Rev: 2\nOpenDots-By: dot dot_chief\n`);
    expect(msgs[2]!.endsWith("OpenDots-By: user\n")).toBe(true);
    expect(await gitFiles(dir)).toEqual(["profile.md"]);
  });
});

describe("记忆目录可写（8.8 第 3 条）", () => {
  it("可写返回 null；是个文件时返回说明", () => {
    const e = env();
    expect(memoryDirProblem(e.memoryDir)).toBeNull();
    const file = join(e.root, "not-a-dir");
    writeFileSync(file, "");
    expect(memoryDirProblem(file)).toMatch(/不可写/);
  });

  it("读模型里没有的仓库目录列出来（不动）", () => {
    const e = env();
    const w = new MemoryRepoWriter({ memoryDir: e.memoryDir, store: e.store });
    const known = fakeId("dot");
    const unknown = fakeId("dot");
    for (const d of [known, unknown, "weird"]) mkdirSync(join(e.memoryDir, "dots", d), { recursive: true });
    expect(w.orphanDirs(new Set([known]))).toEqual([unknown, "weird"].sort());
    expect(existsSync(join(e.memoryDir, "dots", unknown))).toBe(true);
  });
});

describe("500 个文件的仓库里提交一次（第 12 节第 1 项）", () => {
  it("量一下时间", async () => {
    const e = env();
    const h = new History(e);
    const dot = fakeId("dot");
    const ids: string[] = [];
    for (let i = 0; i < 500; i++) ids.push(h.create(dot, { title: `记忆 ${i}`, body: `第 ${i} 条的正文。`.repeat(40) }));
    const w = new MemoryRepoWriter({ memoryDir: e.memoryDir, store: e.store });
    const t0 = performance.now();
    await w.commit(dot);
    const tBuild = performance.now() - t0;
    h.update(ids[250]!, { body: "改了一条" });
    const t1 = performance.now();
    const r = await w.commit(dot);
    const tOne = performance.now() - t1;
    expect(r.committedRev).toBe(501);
    // 结果打在测试输出里，写进实现报告
    console.log(`[memory-repo] 500 个文件：从头提交 500 次 ${tBuild.toFixed(0)} ms，再提交一次 ${tOne.toFixed(0)} ms`);
    expect(tOne).toBeLessThan(10_000);
  }, 300_000);
});
