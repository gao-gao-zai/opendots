// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 68（m3-spec 10.2）：Dot 用 memory_create 记一条，再改、再删。
// 核对工具结果的文字；MemoryWrite 三条、rev 连续；memory.commit 后仓库里每次写入一个提交，提交说明带 OpenDots-Write、
// OpenDots-Rev；每次提交时的文件内容和 frontmatter；index.md；系统提示词里的索引在会话中途不变。
// "下次压缩后出现新条目"：先用手动新开会话（7.12，同样按读模型现在的样子生成系统提示词）核对新系统提示词里有新条目，
// 再单独核对压缩换会话（dot.session.compacted）的新系统提示词。
import { afterEach, expect, test } from "vitest";
import {
  Scenario,
  fauxAssistantMessage,
  fauxToolCall,
  gitShow,
  memoryGitClean,
  memoryGitLog,
  memoryRepoDir,
  memoryWritesOf,
  parseEntryFile,
  promptSection,
  promptSectionItems,
  repoFile,
  repoHistoryMismatch,
  systemPromptText,
} from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const INDEX_HEADER = "# 记忆索引\n\n平台按写入记录生成，按更新时间排。请在 OpenDots 网页上修改记忆：直接改这个目录里的文件不会被读回，下次写入或重建时会被覆盖。\n";

test("场景 68：Dot 记一条、改、删：工具结果、写入记录、git 提交、文件和索引；系统提示词里的索引中途不变", async () => {
  s = await Scenario.create();
  const sc = s;
  const dot = sc.dotId;

  // ---- 新建 ----
  const created = await sc.dotTool<{ text: string }>("memory_create", {
    type: "procedure",
    title: "部署流程: 'staging'",
    description: "怎么部署到测试环境",
    body: "先跑 pnpm build，\n再执行 ./deploy.sh staging。",
    origin: "user",
    reason: "用户讲了部署办法",
  });
  const m = /^已存为 (mem_[0-9a-f-]+)（第 1 版）。记忆索引在会话中途不刷新，下次压缩时并入。$/.exec(created.text);
  expect(m, created.text).not.toBeNull();
  const memId = m![1]!;
  expect(sc.get("memories", memId)).toMatchObject({ dotId: dot, rev: 1, status: "live", createdBy: "dot", origin: "user", title: "部署流程: 'staging'" });

  // ---- 修改 ----
  const updated = await sc.dotTool<{ text: string }>("memory_update", {
    memoryId: memId,
    body: "先跑 pnpm build，再跑 pnpm test，\n最后 ./deploy.sh staging。",
    reason: "用户补充：部署前要先跑测试",
  });
  expect(updated.text).toBe(`已更新 ${memId}（第 2 版）。`);

  // ---- 删除 ----
  const deleted = await sc.dotTool<{ text: string }>("memory_delete", { memoryId: memId, reason: "改成用 CI 部署，这条用不上了" });
  expect(deleted.text).toBe(`已删除 ${memId}。用户可以在网页上恢复。`);
  expect(sc.get("memories", memId)).toMatchObject({ rev: 3, status: "deleted", updatedBy: "dot" });

  // ---- 写入记录：三条，rev 连续，前后相连 ----
  const writes = memoryWritesOf(sc, dot);
  expect(writes.map((w) => [w.rev, w.op, w.by, w.byDotId, w.memoryId])).toEqual([
    [1, "create", "dot", dot, memId],
    [2, "update", "dot", dot, memId],
    [3, "delete", "dot", dot, memId],
  ]);
  expect(writes[0]!.prevWriteId).toBeNull();
  expect(writes[1]!.prevWriteId).toBe(writes[0]!.id);
  expect(writes[2]!.prevWriteId).toBe(writes[1]!.id);
  expect(writes[2]!.after).toBeNull();
  expect(writes.map((w) => w.reason)).toEqual(["用户讲了部署办法", "用户补充：部署前要先跑测试", "改成用 CI 部署，这条用不上了"]);
  expect(sc.get("memoryRepos", dot)).toMatchObject({ headRev: 3, committedRev: 3, lastError: null });

  // ---- git：三个提交，说明和尾注、时间、作者 ----
  const dir = memoryRepoDir(sc, dot);
  expect(repoHistoryMismatch(sc, dot)).toBeNull();
  const log = memoryGitLog(dir);
  expect(log.map((c) => c.subject)).toEqual([`新建 ${memId}：部署流程: 'staging'`, `更新 ${memId}：部署流程: 'staging'`, `删除 ${memId}：部署流程: 'staging'`]);
  expect(log[1]!.message).toBe(
    `更新 ${memId}：部署流程: 'staging'\n\n用户补充：部署前要先跑测试\n\nOpenDots-Write: ${writes[1]!.id}\nOpenDots-Rev: 2\nOpenDots-By: dot ${dot}`,
  );
  expect(sc.get("memoryRepos", dot).headOid).toBe(log[2]!.oid);
  expect(memoryGitClean(dir)).toBe(true);

  // ---- 每次提交时的文件：frontmatter 和正文 ----
  const file = `entries/${memId}.md`;
  const v1 = parseEntryFile(gitShow(dir, log[0]!.oid, file));
  expect(v1.front).toEqual({
    id: memId,
    type: "procedure",
    title: "'部署流程: ''staging'''",
    description: "'怎么部署到测试环境'",
    origin: "user",
    origin_ref: "null",
    created: writes[0]!.at,
    updated: writes[0]!.at,
    rev: "1",
  });
  expect(v1.body).toBe("先跑 pnpm build，\n再执行 ./deploy.sh staging。\n");
  const v2 = parseEntryFile(gitShow(dir, log[1]!.oid, file));
  expect(v2.front).toMatchObject({ rev: "2", created: writes[0]!.at, updated: writes[1]!.at });
  expect(v2.body).toBe("先跑 pnpm build，再跑 pnpm test，\n最后 ./deploy.sh staging。\n");
  // 删除后文件不在了，索引回到"还没有记忆"
  expect(repoFile(sc, dot, file)).toBeNull();
  expect(() => gitShow(dir, log[2]!.oid, file)).toThrow();

  // index.md：第一次提交里有这一条（和系统提示词的索引同一个行格式），删除后空
  const idx1 = gitShow(dir, log[0]!.oid, "index.md");
  expect(idx1.startsWith(`${INDEX_HEADER}\n- ${memId} [procedure] 部署流程: 'staging' — 怎么部署到测试环境（更新 `)).toBe(true);
  expect(repoFile(sc, dot, "index.md")).toBe(`${INDEX_HEADER}\n还没有记忆。\n`);

  // ---- 系统提示词里的索引中途不变：这个会话的每次请求，系统提示词逐字节一样，索引是"还没有记忆" ----
  const reqs = sc.model.for(dot).requests;
  expect(reqs.length).toBeGreaterThanOrEqual(6);
  const prompt0 = systemPromptText(reqs[0]!);
  for (const r of reqs) expect(systemPromptText(r)).toBe(prompt0);
  expect(promptSectionItems(prompt0, "你的记忆索引")).toEqual([
    expect.objectContaining({ source: "dot", kind: "memory_index", attrs: { from_dot: dot }, text: "还没有记忆。" }),
  ]);

  // ---- 再记一条还留着的，然后新开会话：新系统提示词按读模型现在的样子，索引里有它（压缩后的一半见下面的 todo） ----
  const kept = await sc.dotTool<{ text: string }>("memory_create", {
    type: "preference",
    title: "提交信息用中文",
    description: "用户要求提交信息写中文",
    body: "所有提交信息用中文写。",
    origin: "user",
    reason: "用户说的",
  });
  const keptId = /^已存为 (mem_\S+)（第 1 版）/.exec(kept.text)![1]!;
  expect(systemPromptText(sc.model.for(dot).requests.at(-1)!)).toBe(prompt0);
  await sc.run("user", { type: "dot.session.start_new", payload: { dotId: dot } });
  await sc.settle();
  await sc.tell("在吗");
  await sc.settle();
  const fresh = systemPromptText(sc.model.for(dot).requests.at(-1)!);
  expect(fresh).not.toBe(prompt0);
  const idx = promptSection(fresh, "你的记忆索引")!;
  expect(idx).toContain(`- ${keptId} [preference] 提交信息用中文 — 用户要求提交信息写中文`);
  expect(idx).not.toContain(memId);
  expect(memoryGitLog(dir)).toHaveLength(4);
  expect(repoHistoryMismatch(sc, dot)).toBeNull();
});

// 后半：压缩换会话走 dot.session.compacted（上面新开会话走的是 dot.session.rotated），要单独核对：
// 会话中途记的、存记忆那一轮记的都出现在新会话系统提示词的索引里，记了又删的不出现；旧会话（含存记忆那一轮、摘要请求）的系统提示词不变。
test("场景 68 后半：压缩后（dot.session.compacted）新会话系统提示词的索引里出现新条目、没有删掉的条目", async () => {
  s = await Scenario.create();
  const sc = s;
  const dot = sc.dotId;
  const q = sc.model.for(dot);
  const idOf = (text: string) => /^已存为 (mem_\S+)（第 1 版）/.exec(text)![1]!;

  // 会话中途：记一条留着的、一条记了又删的
  const keptId = idOf(
    (await sc.dotTool<{ text: string }>("memory_create", { type: "preference", title: "提交信息用中文", description: "用户要求提交信息写中文", body: "所有提交信息用中文写。", origin: "user", reason: "用户说的" })).text,
  );
  const goneId = idOf(
    (await sc.dotTool<{ text: string }>("memory_create", { type: "fact", title: "临时端口", description: "测试服务器用 7000 端口", body: "测试服务器用 7000 端口。", origin: "self", reason: "看到的" })).text,
  );
  await sc.dotTool("memory_delete", { memoryId: goneId, reason: "端口改了，作废" });
  const oldSid = sc.get("dots", dot).currentSessionId!;
  const prompt0 = sc.get("dotSessions", oldSid).systemPrompt;
  expect(promptSectionItems(prompt0, "你的记忆索引")).toEqual([
    expect.objectContaining({ source: "dot", kind: "memory_index", attrs: { from_dot: dot }, text: "还没有记忆。" }),
  ]);

  // 手动压缩：存记忆那一轮再记一条
  q.onFlush(
    fauxAssistantMessage(fauxToolCall("memory_create", { type: "procedure", title: "部署前跑测试", description: "部署前先跑 pnpm test", body: "部署前先跑 pnpm test。", origin: "user", reason: "压缩前存下" })),
    fauxAssistantMessage("存好了。"),
  );
  await sc.run("user", { type: "dot.compact", payload: { dotId: dot, trigger: "manual", resume: false, tokensEstimate: null, contextWindow: null } });
  await sc.settle();
  const c = sc.one("dotCompactions", { dotId: dot });
  expect(c).toMatchObject({ status: "completed", memoryFlush: "done" });
  const flushId = sc.one("memories", { dotId: dot, title: "部署前跑测试" }).id;
  expect(sc.get("memories", goneId).status).toBe("deleted");
  expect(sc.events("dot_session.started").some((e) => (e.payload as { id: string }).id === c.newSessionId)).toBe(true);

  // 旧会话的每次请求（含存记忆那一轮、摘要请求）系统提示词都是原来那份
  const oldReqs = q.payloads.filter((p) => p.options.sessionId === oldSid);
  expect(oldReqs.map((p) => p.kind)).toContain("summary_in_prefix");
  for (const p of oldReqs) expect(systemPromptText(p.context)).toBe(prompt0);

  // 新会话：系统提示词的索引里有两条新条目，没有删掉的那条；下一次请求用的就是它
  const ns = sc.get("dotSessions", c.newSessionId!);
  expect(ns.parentSessionId).toBe(oldSid);
  const idx = promptSection(ns.systemPrompt, "你的记忆索引")!;
  expect(idx).toContain(`- ${keptId} [preference] 提交信息用中文 — 用户要求提交信息写中文`);
  expect(idx).toContain(`- ${flushId} [procedure] 部署前跑测试 — 部署前先跑 pnpm test`);
  expect(idx).not.toContain(goneId);
  expect(idx).not.toContain("临时端口");
  expect(promptSectionItems(ns.systemPrompt, "你的记忆索引")).toEqual([expect.objectContaining({ source: "dot", kind: "memory_index", attrs: { from_dot: dot } })]);
  await sc.tell("在吗");
  await sc.settle();
  expect(systemPromptText(q.requests.at(-1)!)).toBe(ns.systemPrompt);
  expect(repoHistoryMismatch(sc, dot)).toBeNull();
});
