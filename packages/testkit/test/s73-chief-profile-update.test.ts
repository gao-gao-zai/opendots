// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 73（m3-spec 10.2）：总 Dot 用 user_profile_update。
// 你收到 user_profile_changed；你在网页上"确认档案"（内容不变）被接受，rev 加一、updatedBy = user、有 MemoryWrite 和 git 提交、
// 不给 Dot 投递，再点一次因"内容没有变化"被拒；之后新会话的系统提示词里标 source=user；
// 你撤销后恢复上一版，其他 Dot 再收到一组通知。
// "新会话"用手动新开会话（7.12）；压缩后的新会话同样按 profileItemSource 标，等压缩运行时（D2 块）后由场景 75 一并核对。
import { afterEach, expect, test } from "vitest";
import {
  Scenario,
  gitShow,
  memoryGitLog,
  memoryRepoDir,
  memoryWritesOf,
  promptSectionItems,
  repoFile,
  repoHistoryMismatch,
  systemPromptText,
  webClient,
} from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

function profileDeliveries(sc: Scenario, dotId: string) {
  return sc
    .find("deliveries", { dotId })
    .filter((d) => d.attrs.profile_rev !== undefined)
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
}

test("场景 73：总 Dot 改档案：通知你；确认档案只接受一次、不投递；新会话标 source=user；撤销后其他 Dot 再收到一组", async () => {
  s = await Scenario.create({ chief: true, http: true, dots: [{ name: "前端", charter: "管前端" }, { name: "后端", charter: "管后端" }] });
  const sc = s;
  const chief = sc.chiefDotId;
  const fe = sc.dots["前端"]!;
  const be = sc.dots["后端"]!;
  const web = await webClient(sc);

  // 你先写了第 1 版
  expect((await web.patch("/user-profile", { baseRev: 0, body: "我叫小高。", reason: "" })).status).toBe(200);

  // ---- 总 Dot 改档案：你收到 user_profile_changed ----
  const out = await sc.chiefTool<{ text: string }>("user_profile_update", { body: "我叫小高，喜欢简短的回复。", reason: "用户在消息里说喜欢简短的回复" });
  expect(out.text).toBe("已更新用户档案（第 2 版）。其他 Dot 会在下一批收到新版；用户会收到通知，可以撤销。");
  const profile = sc.get("userProfile", "profile");
  expect(profile).toMatchObject({ rev: 2, updatedBy: "dot", updatedByDotId: chief, body: "我叫小高，喜欢简短的回复。" });
  const ntf = sc.find("notifications", { kind: "user_profile_changed" });
  expect(ntf).toHaveLength(1);
  expect(ntf[0]).toMatchObject({ title: "总 Dot 改了用户档案：用户在消息里说喜欢简短的回复", dotId: chief, status: "unread" });
  expect(ntf[0]!.body).toContain("第 2 版");
  const chiefWrite = memoryWritesOf(sc, "profile").at(-1)!;
  expect(chiefWrite).toMatchObject({ op: "profile", by: "dot", byDotId: chief, rev: 2, reason: "用户在消息里说喜欢简短的回复" });
  // 两个专业 Dot 各一组 held，source=dot from_dot=总 Dot
  for (const d of [fe, be]) {
    const held = profileDeliveries(sc, d).filter((x) => x.status === "held");
    expect(held.map((x) => [x.kind, x.source, x.attrs.profile_rev, x.attrs.from_dot])).toEqual([
      ["platform_notice", "platform", "2", undefined],
      ["user_profile", "dot", "2", chief],
    ]);
  }
  const deliveriesBefore = sc.find("deliveries", {}).length;

  // ---- 你在网页上"确认档案"：内容不变，被接受 ----
  const confirm = await web.patch("/user-profile", { baseRev: 2, body: profile.body, reason: "" });
  expect(confirm.status, JSON.stringify(confirm.body)).toBe(200);
  expect(sc.get("userProfile", "profile")).toMatchObject({ rev: 3, updatedBy: "user", updatedByDotId: null, body: profile.body });
  const confirmWrite = memoryWritesOf(sc, "profile").at(-1)!;
  expect(confirmWrite).toMatchObject({ rev: 3, op: "profile", by: "user", reason: "用户确认档案", prevWriteId: chiefWrite.id, after: { body: profile.body } });
  // 不给 Dot 投递，也不通知；总 Dot 改的那组照旧在（内容一样，source 仍是那时的）
  expect(sc.find("deliveries", {}).length).toBe(deliveriesBefore);
  expect(sc.find("notifications", { kind: "user_profile_changed" })).toHaveLength(1);

  // ---- 再点一次：你已经是最后保存的人，内容没有变化，拒绝 ----
  const again = await web.patch<{ error: { message: string } }>("/user-profile", { baseRev: 3, body: profile.body, reason: "" });
  expect(again.status).toBe(400);
  expect(again.body.error.message).toBe("档案内容没有变化");
  expect(sc.get("userProfile", "profile").rev).toBe(3);

  // ---- git：每次写入一个提交，确认那次也有 ----
  await sc.settle();
  expect(repoHistoryMismatch(sc, "profile")).toBeNull();
  const log = memoryGitLog(memoryRepoDir(sc, "profile"));
  expect(log.map((c) => [c.subject, c.by])).toEqual([
    ["改写用户档案", "user"],
    ["改写用户档案", `dot ${chief}`],
    ["改写用户档案", "user"],
  ]);
  expect(log[2]!.message).toContain("用户确认档案");
  expect(gitShow(memoryRepoDir(sc, "profile"), log[2]!.oid, "profile.md")).toBe("我叫小高，喜欢简短的回复。\n");

  // ---- 之后新会话的系统提示词里标 source=user ----
  await sc.run("user", { type: "dot.session.start_new", payload: { dotId: fe } });
  await sc.settle();
  await sc.tell("你好", { dotId: fe });
  await sc.settle();
  expect(promptSectionItems(systemPromptText(sc.model.for(fe).requests.at(-1)!), "用户档案")).toEqual([
    expect.objectContaining({ source: "user", kind: "user_profile", attrs: { rev: "3" }, text: "我叫小高，喜欢简短的回复。" }),
  ]);

  // ---- 你撤销总 Dot 那次：恢复成第 1 版；除了总 Dot 以外的 Dot 再收到一组（你撤销的，总 Dot 也收到） ----
  const stale = await web.post("/memory-writes/" + chiefWrite.id + "/revert", { baseRev: 2 });
  expect(stale.status).toBe(409);
  const rev = await web.post<{ result: { rev: number; writeId: string } }>(`/memory-writes/${chiefWrite.id}/revert`, { baseRev: 3 });
  expect(rev.status, JSON.stringify(rev.body)).toBe(200);
  expect(sc.get("userProfile", "profile")).toMatchObject({ rev: 4, body: "我叫小高。", updatedBy: "user" });
  expect(sc.get("memoryWrites", rev.body.result.writeId)).toMatchObject({ op: "profile", by: "user", revertOf: chiefWrite.id });
  for (const d of [chief, fe, be]) {
    const held = profileDeliveries(sc, d).filter((x) => x.status === "held");
    expect(held.map((x) => [x.kind, x.source, x.attrs.profile_rev]), d).toEqual([
      ["platform_notice", "platform", "4"],
      ["user_profile", "user", "4"],
    ]);
    expect(held[1]!.text).toBe("我叫小高。");
  }
  // 后端还没送出去的第 2 版那组作废
  expect(profileDeliveries(sc, be).filter((x) => x.attrs.profile_rev === "2").map((x) => x.status)).toEqual(["dropped", "dropped"]);
  await sc.settle();
  expect(repoFile(sc, "profile", "profile.md")).toBe("我叫小高。\n");
  expect(repoHistoryMismatch(sc, "profile")).toBeNull();
});
