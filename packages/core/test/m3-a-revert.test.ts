// SPDX-License-Identifier: GPL-3.0-or-later
// A 块：一键撤销（m3-spec 3.6）。撤销是写一次新的写入，把内容恢复成被撤销那次之前的样子；只许你发，带 baseRev。
import { MEMORY_REASON_MAX } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { localMinute } from "../src/agent-memory/index-text.ts";
import { deliveriesOf } from "./m2-a-helpers.ts";
import { asDot, dotCreate, ok, setupA, userCreate, writeCount, type MemResult } from "./m3-a-helpers.ts";

function revert(s: ReturnType<typeof setupA>["s"], writeId: string, baseRev: number, reason?: string) {
  return s.try("user", { type: "memory.revert", payload: { writeId, baseRev, ...(reason === undefined ? {} : { reason }) } });
}

describe("撤销每一种写入（3.6）", () => {
  it("撤销 create：删掉这条；revertOf 指向被撤销的那次，理由'撤销 <写入编号>（<时间>）'，那个 Dot 收到通知", () => {
    const { s, spec } = setupA();
    const c = dotCreate(s, spec, "甲");
    s.advance(60_000);
    const r = ok<MemResult>(revert(s, c.writeId, 1));
    expect(r).toMatchObject({ memoryId: c.memoryId, rev: 2, status: "deleted" });
    const w = s.get("memoryWrites", r.writeId);
    expect(w).toMatchObject({ op: "delete", by: "user", byDotId: null, revertOf: c.writeId, prevWriteId: c.writeId, after: null, rev: 2 });
    expect(w.reason).toBe(`撤销 ${c.writeId}（${localMinute(s.get("memoryWrites", c.writeId).at)}）`);
    expect(s.get("memories", c.memoryId)).toMatchObject({ status: "deleted", updatedBy: "user", createdBy: "dot" });
    expect(deliveriesOf(s, spec, "memory_changed").map((x) => x.text)).toEqual([`用户删除了你的记忆 ${c.memoryId}「甲」。需要时用 memory_view 查看最新内容。`]);
  });

  it("撤销 update：恢复成 prevWriteId 那次的内容（op=update）；你写的说明接在'撤销 <写入编号>（<时间>）'后面", () => {
    const { s, spec } = setupA();
    const c = dotCreate(s, spec, "甲", { origin: "external" });
    const u = ok<MemResult>(asDot(s, spec, { type: "memory.update", payload: { memoryId: c.memoryId, title: "甲改", body: "改过的", origin: "self", reason: "改", by: "dot" } }));
    const r = ok<MemResult>(revert(s, u.writeId, 2, "Dot 改错了"));
    expect(s.get("memories", c.memoryId)).toMatchObject({ rev: 3, status: "live", title: "甲", body: "甲的正文", origin: "external" });
    expect(s.get("memoryWrites", r.writeId)).toMatchObject({ op: "update", revertOf: u.writeId, prevWriteId: u.writeId, reason: `撤销 ${u.writeId}（${localMinute(s.get("memoryWrites", u.writeId).at)}）：Dot 改错了`, after: { title: "甲", body: "甲的正文" } });
    expect(deliveriesOf(s, spec, "memory_changed")[0]!.text).toContain("用户修改了你的记忆");
  });

  it("撤销 delete：恢复成删除前的内容（op=restore）；再撤销那次 restore：又删掉", () => {
    const { s, spec } = setupA();
    const c = dotCreate(s, spec, "甲");
    asDot(s, spec, { type: "memory.update", payload: { memoryId: c.memoryId, body: "第二版", reason: "改", by: "dot" } });
    const del = ok<MemResult>(asDot(s, spec, { type: "memory.delete", payload: { memoryId: c.memoryId, reason: "删", by: "dot" } }));
    const rs = ok<MemResult>(revert(s, del.writeId, 3));
    expect(rs.status).toBe("live");
    expect(s.get("memories", c.memoryId)).toMatchObject({ status: "live", rev: 4, body: "第二版" });
    expect(s.get("memoryWrites", rs.writeId)).toMatchObject({ op: "restore", revertOf: del.writeId, after: { body: "第二版" } });
    const again = ok<MemResult>(revert(s, rs.writeId, 4));
    expect(s.get("memories", c.memoryId)).toMatchObject({ status: "deleted", rev: 5 });
    expect(s.get("memoryWrites", again.writeId)).toMatchObject({ op: "delete", revertOf: rs.writeId, after: null });
    expect(deliveriesOf(s, spec, "memory_changed").map((x) => x.text.slice(0, 7))).toEqual(["用户恢复了你的", "用户删除了你的"]);
  });

  it("撤销之后又改过的照样能撤销（网页先提示会覆盖），恢复成被撤销那次之前的内容", () => {
    const { s, spec } = setupA();
    const c = dotCreate(s, spec, "甲");
    const u1 = ok<MemResult>(asDot(s, spec, { type: "memory.update", payload: { memoryId: c.memoryId, body: "二", reason: "改", by: "dot" } }));
    asDot(s, spec, { type: "memory.update", payload: { memoryId: c.memoryId, body: "三", reason: "改", by: "dot" } });
    ok(revert(s, u1.writeId, 3));
    expect(s.get("memories", c.memoryId).body).toBe("甲的正文");
  });

  it("撤销 profile：档案恢复成上一版；第一次写入撤销后是空档案", () => {
    const { s } = setupA();
    const p1 = ok<{ writeId: string }>(s.try("user", { type: "user_profile.update", payload: { body: "第一版", baseRev: 0, by: "user" } }));
    const p2 = ok<{ writeId: string }>(s.try("user", { type: "user_profile.update", payload: { body: "第二版", baseRev: 1, by: "user" } }));
    const r = ok<{ writeId: string; rev: number }>(revert(s, p2.writeId, 2));
    expect(r.rev).toBe(3);
    expect(s.get("userProfile", "profile")).toMatchObject({ rev: 3, body: "第一版", updatedBy: "user" });
    expect(s.get("memoryWrites", r.writeId)).toMatchObject({ scope: "profile", op: "profile", memoryId: null, revertOf: p2.writeId, prevWriteId: p2.writeId, after: { body: "第一版" } });
    ok(revert(s, p1.writeId, 3));
    expect(s.get("userProfile", "profile").body).toBe("");
  });
});

describe("撤销的拒绝（3.6）：都不产生写入", () => {
  it("baseRev 过期：conflict，说明现在是第几版（记忆和档案）", () => {
    const { s, spec } = setupA();
    const c = dotCreate(s, spec, "甲");
    asDot(s, spec, { type: "memory.update", payload: { memoryId: c.memoryId, body: "二", reason: "改", by: "dot" } });
    const n = writeCount(s);
    expect(revert(s, c.writeId, 1)).toEqual({ ok: false, code: "conflict", message: "这条记忆已经被改过（现在是第 2 版），请重新加载" });
    const p = ok<{ writeId: string }>(s.try("user", { type: "user_profile.update", payload: { body: "一", baseRev: 0, by: "user" } }));
    expect(revert(s, p.writeId, 0)).toEqual({ ok: false, code: "conflict", message: "用户档案已经被改过（现在是第 1 版），请重新加载" });
    expect(writeCount(s)).toBe(n + 1);
  });

  it("撤销 update 而那条已经删除：拒绝，先撤销那次删除", () => {
    const { s, spec } = setupA();
    const c = dotCreate(s, spec, "甲");
    const u = ok<MemResult>(asDot(s, spec, { type: "memory.update", payload: { memoryId: c.memoryId, body: "二", reason: "改", by: "dot" } }));
    asDot(s, spec, { type: "memory.delete", payload: { memoryId: c.memoryId, reason: "删", by: "dot" } });
    expect(revert(s, u.writeId, 3)).toEqual({ ok: false, code: "invalid_state", message: "这条记忆已经删除了，先撤销那次删除" });
  });

  it("撤销 create 或 restore 而它已经删除了、撤销 delete 而它现在是 live：拒绝", () => {
    const { s, spec } = setupA();
    const c = dotCreate(s, spec, "甲");
    const del = ok<MemResult>(asDot(s, spec, { type: "memory.delete", payload: { memoryId: c.memoryId, reason: "删", by: "dot" } }));
    expect(revert(s, c.writeId, 2)).toMatchObject({ ok: false, code: "invalid_state" });
    const rs = ok<MemResult>(revert(s, del.writeId, 2));
    expect(revert(s, del.writeId, 3)).toMatchObject({ ok: false, code: "invalid_state", message: "这条记忆现在没有删除，不用撤销那次删除" });
    asDot(s, spec, { type: "memory.delete", payload: { memoryId: c.memoryId, reason: "又删", by: "dot" } });
    expect(revert(s, rs.writeId, 4)).toMatchObject({ ok: false, code: "invalid_state" });
  });

  it("恢复出来的标题撞上别的 live 记忆：拒绝，提示先改那一条（撤销 delete 和撤销 update 都是）", () => {
    const { s, spec } = setupA();
    const a = dotCreate(s, spec, "甲");
    const del = ok<MemResult>(asDot(s, spec, { type: "memory.delete", payload: { memoryId: a.memoryId, reason: "删", by: "dot" } }));
    const b = dotCreate(s, spec, "甲");
    expect(revert(s, del.writeId, 2)).toEqual({ ok: false, code: "invalid_state", message: `已有同名的记忆 ${b.memoryId}，先改那一条的标题` });

    const c = dotCreate(s, spec, "丙");
    const u = ok<MemResult>(asDot(s, spec, { type: "memory.update", payload: { memoryId: c.memoryId, title: "丁", reason: "改名", by: "dot" } }));
    dotCreate(s, spec, "丙");
    expect(revert(s, u.writeId, 2)).toMatchObject({ ok: false, code: "invalid_state" });
  });

  it("撤销 delete 时条数已经到上限：拒绝", () => {
    const { s, spec } = setupA();
    s.run("user", { type: "settings.update", payload: { patch: { memory: { maxEntriesPerDot: 1 } } } });
    const a = dotCreate(s, spec, "甲");
    const del = ok<MemResult>(asDot(s, spec, { type: "memory.delete", payload: { memoryId: a.memoryId, reason: "删", by: "dot" } }));
    dotCreate(s, spec, "乙");
    expect(revert(s, del.writeId, 2)).toMatchObject({ ok: false, code: "limit_exceeded" });
  });

  it("撤销后和现在一样（记忆、档案）：拒绝", () => {
    const { s, spec } = setupA();
    const c = dotCreate(s, spec, "甲");
    const u1 = ok<MemResult>(asDot(s, spec, { type: "memory.update", payload: { memoryId: c.memoryId, body: "二", reason: "改", by: "dot" } }));
    asDot(s, spec, { type: "memory.update", payload: { memoryId: c.memoryId, body: "甲的正文", reason: "改回", by: "dot" } });
    expect(revert(s, u1.writeId, 3)).toMatchObject({ ok: false, code: "bad_request" });

    // "确认档案"那次内容没变，撤销它恢复出来的和现在一样。
    const chief = setupA();
    asDot(chief.s, chief.chief, { type: "user_profile.update", payload: { body: "总 Dot 写的", reason: "记", by: "dot" } });
    const conf = ok<{ writeId: string }>(chief.s.try("user", { type: "user_profile.update", payload: { body: "总 Dot 写的", baseRev: 1, by: "user" } }));
    expect(revert(chief.s, conf.writeId, 2)).toMatchObject({ ok: false, code: "bad_request" });
  });

  it("写入不存在：not_found；理由有换行：bad_request；Dot、运行时不能发", () => {
    const { s, spec } = setupA();
    const c = dotCreate(s, spec, "甲");
    expect(revert(s, "mwr_00000000-0000-7000-8000-999999999999", 1)).toMatchObject({ ok: false, code: "not_found" });
    expect(revert(s, c.writeId, 1, "一\n二")).toMatchObject({ ok: false, code: "bad_request" });
    expect(s.try("runtime", { type: "memory.revert", payload: { writeId: c.writeId, baseRev: 1 } })).toMatchObject({ ok: false, code: "forbidden" });
  });

  it("说明太长：截短接在后面，合起来不超过理由的上限，撤销标记保留", () => {
    const { s, spec } = setupA();
    const c = dotCreate(s, spec, "甲");
    const r = ok<MemResult>(revert(s, c.writeId, 1, "长".repeat(MEMORY_REASON_MAX)));
    const reason = s.get("memoryWrites", r.writeId).reason;
    const head = `撤销 ${c.writeId}（${localMinute(s.get("memoryWrites", c.writeId).at)}）：`;
    expect(reason.startsWith(head)).toBe(true);
    expect(reason.endsWith("长…")).toBe(true);
    expect(reason.length).toBe(MEMORY_REASON_MAX);
    // 只有空白的说明当没填。
    const c2 = dotCreate(s, spec, "乙");
    const r2 = ok<MemResult>(revert(s, c2.writeId, 1, "   "));
    expect(s.get("memoryWrites", r2.writeId).reason).toBe(`撤销 ${c2.writeId}（${localMinute(s.get("memoryWrites", c2.writeId).at)}）`);
  });

  it("调小 entryMaxChars 后：撤销旧长记忆的改名、撤销它的删除照样接受（恢复的是写入时核对过的内容，8.6）", () => {
    const { s, spec } = setupA();
    const c = dotCreate(s, spec, "甲", { body: "长".repeat(3000) });
    const u = ok<MemResult>(asDot(s, spec, { type: "memory.update", payload: { memoryId: c.memoryId, title: "甲二", reason: "改名", by: "dot" } }));
    s.run("user", { type: "settings.update", payload: { patch: { memory: { entryMaxChars: 1000 } } } });
    // 往前改名照样能改，撤销改名也一样。
    ok(asDot(s, spec, { type: "memory.update", payload: { memoryId: c.memoryId, title: "甲三", reason: "改名", by: "dot" } }));
    const back = ok<MemResult>(asDot(s, spec, { type: "memory.update", payload: { memoryId: c.memoryId, title: "甲二", reason: "改回", by: "dot" } }));
    expect(back.rev).toBe(4);
    ok(revert(s, u.writeId, 4));
    expect(s.get("memories", c.memoryId)).toMatchObject({ title: "甲", body: "长".repeat(3000), rev: 5 });
    const del = ok<MemResult>(asDot(s, spec, { type: "memory.delete", payload: { memoryId: c.memoryId, reason: "删", by: "dot" } }));
    expect(ok<MemResult>(revert(s, del.writeId, 6))).toMatchObject({ status: "live", rev: 7 });
    expect(s.get("memories", c.memoryId).body).toHaveLength(3000);
  });

  it("调小 profileMaxChars 后：撤销总 Dot 的改动、恢复出较长的上一版照样接受", () => {
    const { s, chief } = setupA();
    ok(s.try("user", { type: "user_profile.update", payload: { body: "长".repeat(100), baseRev: 0, by: "user" } }));
    const w = ok<{ writeId: string }>(asDot(s, chief, { type: "user_profile.update", payload: { body: "短", reason: "精简", by: "dot" } }));
    s.run("user", { type: "settings.update", payload: { patch: { memory: { profileMaxChars: 10 } } } });
    expect(ok<{ rev: number }>(revert(s, w.writeId, 2)).rev).toBe(3);
    expect(s.get("userProfile", "profile").body).toBe("长".repeat(100));
  });

  it("你撤销你自己新建的也可以；撤销产生的写入照样排 memory.commit", () => {
    const { s, spec } = setupA();
    const c = userCreate(s, spec, "甲");
    ok(revert(s, c.writeId, 1));
    expect(s.get("memoryRepos", spec).headRev).toBe(2);
    expect(s.pending("memory.commit")).toHaveLength(1);
  });
});
