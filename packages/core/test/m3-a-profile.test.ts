// SPDX-License-Identifier: GPL-3.0-or-later
// A 块：用户档案（m3-spec 5.3、6.3）。你和总 Dot 能写；改了给每个 Dot 两条 held 的投递、旧的作废；总 Dot 改的通知你；
// 你确认总 Dot 改过的档案时内容不变也能保存，不投递、不通知。
import { describe, expect, it } from "vitest";
import { appendBatch, deliveriesOf, notificationsOf } from "./m2-a-helpers.ts";
import { asDot, ok, pendingCommits, setupA, writeCount } from "./m3-a-helpers.ts";

type S = ReturnType<typeof setupA>["s"];

const userSave = (s: S, body: string, baseRev: number, reason?: string) =>
  s.try("user", { type: "user_profile.update", payload: { body, baseRev, by: "user", ...(reason === undefined ? {} : { reason }) } });

const profileDeliveries = (s: S, dotId: string) => deliveriesOf(s, dotId).filter((x) => x.attrs.profile_rev !== undefined);

describe("你改用户档案（5.3、6.3）", () => {
  it("rev 加一、记一条 op=profile 的写入、排 memory.commit（scope=profile）；每个 Dot（含总 Dot）两条 held 的投递", () => {
    const { s, spec, spec2, chief } = setupA();
    const r = ok<{ rev: number; writeId: string }>(userSave(s, "我叫小王，喜欢简洁的回答", 0));
    expect(r.rev).toBe(1);
    expect(s.get("userProfile", "profile")).toMatchObject({ rev: 1, body: "我叫小王，喜欢简洁的回答", updatedBy: "user", updatedByDotId: null, lastWriteId: r.writeId, updatedAt: s.now });
    expect(s.get("memoryWrites", r.writeId)).toMatchObject({
      scope: "profile",
      rev: 1,
      memoryId: null,
      op: "profile",
      by: "user",
      byDotId: null,
      reason: "用户在网页上修改",
      prevWriteId: null,
      revertOf: null,
      after: { body: "我叫小王，喜欢简洁的回答" },
    });
    expect(s.get("memoryRepos", "profile")).toMatchObject({ headRev: 1, committedRev: 0 });
    expect(pendingCommits(s, "profile")).toHaveLength(1);
    for (const dotId of [spec, spec2, chief]) {
      const [notice, item] = profileDeliveries(s, dotId);
      expect(notice).toMatchObject({ kind: "platform_notice", source: "platform", status: "held", text: "用户档案改了（第 1 版），下一项是最新全文，取代系统提示词里那一版。", attrs: { profile_rev: "1" } });
      expect(item).toMatchObject({ kind: "user_profile", source: "user", status: "held", text: "我叫小王，喜欢简洁的回答", attrs: { profile_rev: "1" } });
      // 平台通知排在档案前面（同一时间按编号排）。
      expect(notice!.id < item!.id).toBe(true);
    }
    expect(notificationsOf(s, "user_profile_changed")).toEqual([]);
  });

  it("连改两次：还没送出去的旧的那组（held、pending 都算）作废，已经送出去的不动，别的平台通知不动", () => {
    const { s, spec, chief } = setupA();
    ok(userSave(s, "一", 0));
    // spec 的第一组已经送进会话。
    appendBatch(s, spec, profileDeliveries(s, spec));
    const other = s.get("deliveries", deliveriesOf(s, chief).find((x) => x.kind === "user_profile")!.id);
    // 把 chief 的第一份档案改成 pending（比如被别的路径排着）：照样作废。
    s.state.apply({ events: [{ type: "delivery.updated", payload: { ...other, status: "pending" } }], effects: [], cancelEffectIds: [], stopRequestedEffectIds: [], result: null } as never, "cmd:test:pend", s.now);
    s.advance(1000);
    ok(userSave(s, "二", 1));
    const specDls = profileDeliveries(s, spec);
    expect(specDls.map((x) => [x.attrs.profile_rev, x.kind, x.status])).toEqual([
      ["1", "platform_notice", "delivered"],
      ["1", "user_profile", "delivered"],
      ["2", "platform_notice", "held"],
      ["2", "user_profile", "held"],
    ]);
    const chiefDls = profileDeliveries(s, chief);
    expect(chiefDls.map((x) => [x.attrs.profile_rev, x.status])).toEqual([
      ["1", "dropped"],
      ["1", "dropped"],
      ["2", "held"],
      ["2", "held"],
    ]);
    expect(chiefDls[0]!.droppedReason).toBe("已有更新的用户档案（第 2 版）");
  });

  it("档案清空：投递里写'用户还没有填写档案。'", () => {
    const { s, spec } = setupA();
    ok(userSave(s, "一", 0));
    ok(userSave(s, "", 1));
    expect(profileDeliveries(s, spec).filter((x) => x.status === "held").map((x) => x.text)[1]).toBe("用户还没有填写档案。");
  });
});

describe("总 Dot 改档案（5.3、5.4）", () => {
  it("source=dot from_dot=<总 Dot>；总 Dot 自己不收；通知你 user_profile_changed，带理由", () => {
    const { s, spec, spec2, chief } = setupA();
    const r = ok<{ rev: number; writeId: string }>(asDot(s, chief, { type: "user_profile.update", payload: { body: "用户喜欢中文", reason: "用户说过", by: "dot" } }));
    expect(s.get("userProfile", "profile")).toMatchObject({ rev: 1, updatedBy: "dot", updatedByDotId: chief });
    expect(s.get("memoryWrites", r.writeId)).toMatchObject({ by: "dot", byDotId: chief, reason: "用户说过" });
    expect(profileDeliveries(s, chief)).toEqual([]);
    for (const dotId of [spec, spec2]) {
      expect(profileDeliveries(s, dotId)[1]).toMatchObject({ kind: "user_profile", source: "dot", attrs: { from_dot: chief, profile_rev: "1" } });
    }
    const [n] = notificationsOf(s, "user_profile_changed");
    expect(n).toMatchObject({ title: "总 Dot 改了用户档案：用户说过", dotId: chief, status: "unread" });
    expect(n!.body).toContain("第 1 版");
  });

  it("总 Dot 的理由必填、一行；内容没变化拒绝（总 Dot 没有'确认'的例外）；超过上限拒绝", () => {
    const { s, chief } = setupA();
    expect(asDot(s, chief, { type: "user_profile.update", payload: { body: "一", reason: "", by: "dot" } })).toMatchObject({ ok: false, code: "bad_request" });
    expect(asDot(s, chief, { type: "user_profile.update", payload: { body: "一", reason: "a\nb", by: "dot" } })).toMatchObject({ ok: false, code: "bad_request" });
    ok(asDot(s, chief, { type: "user_profile.update", payload: { body: "一", reason: "记", by: "dot" } }));
    expect(asDot(s, chief, { type: "user_profile.update", payload: { body: "一", reason: "记", by: "dot" } })).toEqual({ ok: false, code: "bad_request", message: "档案内容没有变化" });
    expect(asDot(s, chief, { type: "user_profile.update", payload: { body: "长".repeat(4001), reason: "记", by: "dot" } })).toMatchObject({
      ok: false,
      code: "bad_request",
      message: "用户档案最多 4000 字（设置里的上限），现在 4001 字",
    });
  });

  it("专业 Dot 不能改档案（requireRole chief）", () => {
    const { s, spec } = setupA();
    expect(asDot(s, spec, { type: "user_profile.update", payload: { body: "一", reason: "记", by: "dot" } })).toEqual({ ok: false, code: "forbidden", message: "只有总 Dot 能这样做" });
    expect(writeCount(s)).toBe(0);
  });
});

describe("确认档案（5.3）", () => {
  it("总 Dot 改过、你一个字不改保存：接受，rev 加一、updatedBy=user、理由'用户确认档案'、记写入；不投递、不通知；再点一次拒绝", () => {
    const { s, spec, chief } = setupA();
    ok(asDot(s, chief, { type: "user_profile.update", payload: { body: "用户喜欢中文", reason: "用户说过", by: "dot" } }));
    const before = deliveriesOf(s, spec).length;
    const notes = notificationsOf(s, "user_profile_changed").length;
    const r = ok<{ rev: number; writeId: string }>(userSave(s, "用户喜欢中文", 1));
    expect(r.rev).toBe(2);
    expect(s.get("userProfile", "profile")).toMatchObject({ rev: 2, body: "用户喜欢中文", updatedBy: "user", updatedByDotId: null });
    expect(s.get("memoryWrites", r.writeId)).toMatchObject({ op: "profile", by: "user", reason: "用户确认档案", after: { body: "用户喜欢中文" } });
    expect(s.get("memoryRepos", "profile").headRev).toBe(2);
    expect(deliveriesOf(s, spec).length).toBe(before);
    expect(deliveriesOf(s, chief).length).toBe(0);
    expect(notificationsOf(s, "user_profile_changed").length).toBe(notes);
    expect(userSave(s, "用户喜欢中文", 2)).toEqual({ ok: false, code: "bad_request", message: "档案内容没有变化" });
  });

  it("还没人写过的空档案、你自己最后保存的：内容没变化照样拒绝", () => {
    const { s } = setupA();
    expect(userSave(s, "", 0)).toMatchObject({ ok: false, code: "bad_request" });
    ok(userSave(s, "一", 0));
    expect(userSave(s, "一", 1)).toMatchObject({ ok: false, code: "bad_request" });
  });

  it("调低上限后确认原样的旧档案：照样接受，上限只管改了的内容（审查 api-2）", () => {
    const { s, chief } = setupA();
    ok(asDot(s, chief, { type: "user_profile.update", payload: { body: "用户喜欢中文，回答要简短。", reason: "用户说过", by: "dot" } }));
    s.run("user", { type: "settings.update", payload: { patch: { memory: { profileMaxChars: 5 } } } });
    const r = ok<{ rev: number }>(userSave(s, "用户喜欢中文，回答要简短。", 1));
    expect(r.rev).toBe(2);
    expect(s.get("userProfile", "profile")).toMatchObject({ rev: 2, updatedBy: "user" });
    // 改了内容的照样按上限
    expect(userSave(s, "用户喜欢中文，回答要简短！", 2)).toMatchObject({ ok: false, message: "用户档案最多 5 字（设置里的上限），现在 13 字" });
    // 你自己最后保存的、原样再存：内容没变化
    expect(userSave(s, "用户喜欢中文，回答要简短。", 2)).toEqual({ ok: false, code: "bad_request", message: "档案内容没有变化" });
  });

  it("确认时你写了理由：用你的", () => {
    const { s, chief } = setupA();
    ok(asDot(s, chief, { type: "user_profile.update", payload: { body: "一", reason: "记", by: "dot" } }));
    const r = ok<{ writeId: string }>(userSave(s, "一", 1, "看过了"));
    expect(s.get("memoryWrites", r.writeId).reason).toBe("看过了");
  });
});

describe("总 Dot 自己改档案时它手上的旧档案投递（6.3）", () => {
  it("你改了（第 1 版）、总 Dot 还没收到就又改（第 2 版）：总 Dot 那组第 1 版作废、不给它新的；专业 Dot 换成第 2 版", () => {
    const { s, spec, chief } = setupA();
    ok(userSave(s, "v1 by user", 0));
    s.advance(1000);
    ok(asDot(s, chief, { type: "user_profile.update", payload: { body: "v2 by chief", reason: "补充", by: "dot", baseRev: 1 } }));
    const chiefDls = profileDeliveries(s, chief);
    expect(chiefDls.map((x) => [x.attrs.profile_rev, x.kind, x.status])).toEqual([
      ["1", "platform_notice", "dropped"],
      ["1", "user_profile", "dropped"],
    ]);
    expect(chiefDls[0]!.droppedReason).toBe("已有更新的用户档案（第 2 版）");
    expect(profileDeliveries(s, spec).map((x) => [x.attrs.profile_rev, x.status])).toEqual([
      ["1", "dropped"],
      ["1", "dropped"],
      ["2", "held"],
      ["2", "held"],
    ]);
  });

  it("已经送出去的旧档案投递不动", () => {
    const { s, chief } = setupA();
    ok(userSave(s, "v1", 0));
    appendBatch(s, chief, profileDeliveries(s, chief));
    ok(asDot(s, chief, { type: "user_profile.update", payload: { body: "v2", reason: "补充", by: "dot" } }));
    expect(profileDeliveries(s, chief).map((x) => x.status)).toEqual(["delivered", "delivered"]);
  });
});

describe("你改档案的冲突和上限", () => {
  it("要带 baseRev；过期返回 conflict；上限按设置", () => {
    const { s } = setupA();
    expect(s.try("user", { type: "user_profile.update", payload: { body: "一", by: "user" } })).toMatchObject({ ok: false, code: "bad_request" });
    ok(userSave(s, "一", 0));
    expect(userSave(s, "二", 0)).toEqual({ ok: false, code: "conflict", message: "用户档案已经被改过（现在是第 1 版），请重新加载" });
    s.run("user", { type: "settings.update", payload: { patch: { memory: { profileMaxChars: 5 } } } });
    expect(userSave(s, "六个字六个", 1).ok).toBe(true);
    expect(userSave(s, "超过五个字了", 2)).toMatchObject({ ok: false, message: "用户档案最多 5 字（设置里的上限），现在 6 字" });
  });

  it("运行时、执行器不能改档案", () => {
    const { s } = setupA();
    expect(s.try("runtime", { type: "user_profile.update", payload: { body: "一", baseRev: 0, by: "user" } })).toMatchObject({ ok: false, code: "forbidden" });
  });
});
