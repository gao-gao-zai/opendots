// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 71（m3-spec 10.2）：你在网页上改 Dot 的记忆。
// baseRev 不对返回 409；新建、修改成功后那个 Dot 收到 held 的 memory_changed，正文不在通知里；
// 撤销 update / delete / create / restore 各一次，内容恢复，revertOf 正确，git 多一次提交；撤销时 baseRev 过期返回 409；
// 撤销一次 update 而那条已经删除的被拒。
import { afterEach, expect, test } from "vitest";
import { Scenario, dotSubmit, memoryGitLog, memoryRepoDir, memoryWritesOf, repoHistoryMismatch, webClient, type WebClient } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

type Result = { result: { memoryId: string; rev: number; writeId: string; status: string } };
type ErrorBody = { error: { code: string; message: string } };

const SECRET_BODY = "正文里的细节：先跑 pnpm build 再部署";

async function ok(p: Promise<{ status: number; body: unknown }>): Promise<Result["result"]> {
  const r = await p;
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return (r.body as Result).result;
}

function memoryChanged(sc: Scenario, dotId: string) {
  return sc.find("deliveries", { dotId, kind: "memory_changed" }).sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
}

test("场景 71：网页上改记忆：409、held 的 memory_changed、四种撤销和 git 历史", async () => {
  s = await Scenario.create({ http: true });
  const sc = s;
  const dot = sc.dotId;
  const web: WebClient = await webClient(sc);

  // Dot 自己记了一条（Dot 自己写的不给它投 memory_changed）
  const a = (
    (await dotSubmit(sc, dot, {
      type: "memory.create",
      payload: { dotId: dot, type: "procedure", title: "部署流程", description: "怎么部署", body: SECRET_BODY, origin: "self", originRef: null, reason: "记下来", by: "dot" },
    })) as unknown as Result
  ).result.memoryId;
  await sc.settle();
  expect(memoryChanged(sc, dot)).toHaveLength(0);

  // ---- baseRev 不对：409，什么都没写 ----
  const stale = await web.patch<ErrorBody>(`/memories/${a}`, { baseRev: 2, title: "改个名", reason: "" });
  expect(stale.status).toBe(409);
  expect(stale.body.error.message).toBe("这条记忆已经被改过（现在是第 1 版），请重新加载");
  const noBase = await web.patch<ErrorBody>(`/memories/${a}`, { title: "改个名", reason: "" });
  expect(noBase.status).toBe(400);
  expect(memoryWritesOf(sc, dot)).toHaveLength(1);

  // ---- 修改：rev 2，理由补成"用户在网页上修改"，Dot 收到 held 的 memory_changed，里面没有正文 ----
  const upd = await ok(web.patch(`/memories/${a}`, { baseRev: 1, title: "部署流程（新）", body: "改过的正文：先跑测试", reason: "" }));
  expect(upd).toMatchObject({ memoryId: a, rev: 2, status: "live" });
  expect(sc.get("memoryWrites", upd.writeId)).toMatchObject({ op: "update", by: "user", byDotId: null, reason: "用户在网页上修改", revertOf: null });
  let changed = memoryChanged(sc, dot);
  expect(changed).toHaveLength(1);
  expect(changed[0]).toMatchObject({ status: "held", source: "platform", attrs: { memory: a } });
  expect(changed[0]!.text).toBe(`用户修改了你的记忆 ${a}「部署流程（新）」。需要时用 memory_view 查看最新内容。`);
  expect(changed[0]!.text).not.toContain("改过的正文");

  // ---- 新建：给 Dot 建一条 ----
  const b = await ok(web.post(`/dots/${dot}/memories`, { type: "preference", title: "提交信息用中文", description: "用户的要求", body: "提交信息写中文，不超过五十字。" }));
  expect(b).toMatchObject({ rev: 1, status: "live" });
  expect(sc.get("memories", b.memoryId)).toMatchObject({ createdBy: "user", dotId: dot });
  changed = memoryChanged(sc, dot);
  expect(changed.map((d) => d.text)).toEqual([
    `用户修改了你的记忆 ${a}「部署流程（新）」。需要时用 memory_view 查看最新内容。`,
    `用户新建了你的记忆 ${b.memoryId}「提交信息用中文」。需要时用 memory_view 查看最新内容。`,
  ]);
  expect(changed.every((d) => d.status === "held" && !d.text.includes("五十字"))).toBe(true);

  // held 的投递跟着下一批送进去
  await sc.tell("你好");
  await sc.settle();
  const last = sc.model.for(dot).lastInputText();
  expect(last).toContain(`kind=memory_changed memory=${a}`);
  expect(last).toContain(`kind=memory_changed memory=${b.memoryId}`);
  expect(last).not.toContain("改过的正文");
  expect(memoryChanged(sc, dot).every((d) => d.status === "delivered")).toBe(true);

  // ---- 撤销 update：恢复成第 1 版的内容 ----
  const staleRevert = await web.post<ErrorBody>(`/memory-writes/${upd.writeId}/revert`, { baseRev: 1 });
  expect(staleRevert.status).toBe(409);
  expect(staleRevert.body.error.message).toContain("现在是第 2 版");
  const r1 = await ok(web.post(`/memory-writes/${upd.writeId}/revert`, { baseRev: 2 }));
  expect(sc.get("memories", a)).toMatchObject({ rev: 3, title: "部署流程", body: SECRET_BODY, status: "live", updatedBy: "user" });
  const w1 = sc.get("memoryWrites", r1.writeId);
  expect(w1).toMatchObject({ op: "update", by: "user", revertOf: upd.writeId, prevWriteId: upd.writeId });
  expect(w1.reason).toMatch(new RegExp(`^撤销 ${upd.writeId}（\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}）$`));
  // 再撤销同一次：内容已经一样，不用撤销
  const same = await web.post<ErrorBody>(`/memory-writes/${upd.writeId}/revert`, { baseRev: 3 });
  expect(same.status).toBe(400);
  expect(same.body.error.message).toBe("撤销后的内容和现在一样，不用撤销");

  // ---- 网页上删，再撤销 delete：恢复 ----
  const del = await ok(web.post(`/memories/${a}/delete`, { baseRev: 3, reason: "" }));
  expect(del).toMatchObject({ rev: 4, status: "deleted" });
  // 已经删除的：撤销那次 update 被拒，要先撤销删除
  const onDeleted = await web.post<ErrorBody>(`/memory-writes/${upd.writeId}/revert`, { baseRev: 4 });
  expect(onDeleted.status).toBeGreaterThanOrEqual(400);
  expect(onDeleted.body.error.message).toBe("这条记忆已经删除了，先撤销那次删除");
  const r2 = await ok(web.post(`/memory-writes/${del.writeId}/revert`, { baseRev: 4 }));
  expect(r2).toMatchObject({ rev: 5, status: "live" });
  expect(sc.get("memoryWrites", r2.writeId)).toMatchObject({ op: "restore", revertOf: del.writeId });
  expect(sc.get("memories", a)).toMatchObject({ title: "部署流程", body: SECRET_BODY, status: "live" });

  // ---- 撤销 restore：再删掉 ----
  const r3 = await ok(web.post(`/memory-writes/${r2.writeId}/revert`, { baseRev: 5 }));
  expect(r3).toMatchObject({ rev: 6, status: "deleted" });
  expect(sc.get("memoryWrites", r3.writeId)).toMatchObject({ op: "delete", revertOf: r2.writeId, after: null });

  // ---- 撤销 create：删掉 b ----
  const createWrite = sc.get("memories", b.memoryId).lastWriteId;
  expect(createWrite).toBe(b.writeId);
  const r4 = await ok(web.post(`/memory-writes/${b.writeId}/revert`, { baseRev: 1 }));
  expect(r4).toMatchObject({ memoryId: b.memoryId, rev: 2, status: "deleted" });
  expect(sc.get("memoryWrites", r4.writeId)).toMatchObject({ op: "delete", revertOf: b.writeId });

  // ---- 每次撤销都给 Dot 投了 held 的 memory_changed（动词按撤销出来的操作） ----
  const after = memoryChanged(sc, dot).slice(2);
  expect(after.map((d) => d.text.slice(0, d.text.indexOf(" ")))).toEqual(["用户修改了你的记忆", "用户删除了你的记忆", "用户恢复了你的记忆", "用户删除了你的记忆", "用户删除了你的记忆"]);
  expect(after.every((d) => d.status === "held")).toBe(true);

  // ---- git：每次写入一个提交（含撤销），和写入记录一一对应 ----
  await sc.settle();
  const writes = memoryWritesOf(sc, dot);
  expect(writes.map((w) => w.op)).toEqual(["create", "update", "create", "update", "delete", "restore", "delete", "delete"]);
  expect(repoHistoryMismatch(sc, dot)).toBeNull();
  const log = memoryGitLog(memoryRepoDir(sc, dot));
  expect(log).toHaveLength(8);
  expect(log[3]!.by).toBe("user");
  expect(log[3]!.message).toContain(`撤销 ${upd.writeId}（`);
  expect(log[5]!.subject).toBe(`恢复 ${a}：部署流程`);
});
