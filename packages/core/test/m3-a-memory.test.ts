// SPDX-License-Identifier: GPL-3.0-or-later
// A 块：记忆的新建、修改、删除（m3-spec 2.4 的状态机、3.4 写入的先后、5.2 的拒绝、6.3 你改了 Dot 的记忆）。
import { describe, expect, it } from "vitest";
import { createDot, deliveriesOf, tryCreate } from "./m2-a-helpers.ts";
import { asDot, content, dotCreate, ok, pendingCommits, setupA, userCreate, writeCount, writesOf, type MemResult } from "./m3-a-helpers.ts";

const UUID = "0193a3b4-0000-7000-8000-000000000001";

it("已归档 Dot 的记忆只允许显式删除，旧会话和同名新 Dot 不得再修改或恢复", () => {
  const { s, spec, chief } = setupA();
  const oldSession = s.get("dots", spec).currentSessionId!;
  const { memoryId, writeId } = userCreate(s, spec, "约定");
  s.run("user", { type: "dot.archive", payload: { dotId: spec, confirm: true } });
  const next = createDot(s, { name: s.get("dots", spec).name });
  expect(next).not.toBe(spec);
  const fresh = userCreate(s, next, "约定");
  expect(tryCreate(s, chief, spec)).toMatchObject({ ok: false, code: "invalid_state" });
  expect(tryCreate(s, chief, next).ok).toBe(true);
  const change = { type: "memory.update", payload: { memoryId, baseRev: 1, by: "user", body: "修改前代记忆" } } as const;
  const stale = { type: "memory.delete", payload: { memoryId, by: "dot", reason: "越界" } } as const;
  expect(s.try("user", change)).toMatchObject({ ok: false, code: "invalid_state" });
  expect(s.try("user", { type: "memory.revert", payload: { writeId, baseRev: 1 } })).toMatchObject({ ok: false, code: "invalid_state" });
  expect(s.try("dot", stale, `cmd:dot:${oldSession}:9999:0`)).toMatchObject({ ok: false, code: "invalid_state" });
  expect(asDot(s, next, stale)).toMatchObject({ ok: false, code: "forbidden" });
  expect(writesOf(s, spec)).toHaveLength(1);
  const removed = ok<MemResult>(s.try("user", { type: "memory.delete", payload: { memoryId, baseRev: 1, by: "user" } }));
  expect(removed.status).toBe("deleted");
  expect(s.try("user", { type: "memory.revert", payload: { writeId: removed.writeId, baseRev: 2 } })).toMatchObject({ ok: false, code: "invalid_state" });
  expect(s.get("memories", fresh.memoryId)).toMatchObject({ dotId: next, status: "live", rev: 1 });
  expect(s.state.find("deliveries", { dotId: spec, status: ["pending", "held"] })).toHaveLength(0);
});

describe("Dot 写自己的记忆：新建 → 修改 → 删除（2.4、3.4）", () => {
  it("每次写入 Memory 的 rev 加一、记一条 MemoryWrite、仓库 headRev 加一；Dot 自己写的不投递", () => {
    const { s, spec } = setupA();
    const c = dotCreate(s, spec, "提交信息用中文", { origin: "user", originRef: `dlv_${UUID}` });
    expect(c.rev).toBe(1);
    expect(c.status).toBe("live");
    const m1 = s.get("memories", c.memoryId);
    expect(m1).toMatchObject({
      dotId: spec,
      rev: 1,
      status: "live",
      type: "preference",
      title: "提交信息用中文",
      origin: "user",
      originRef: `dlv_${UUID}`,
      createdBy: "dot",
      updatedBy: "dot",
      lastWriteId: c.writeId,
      createdAt: s.now,
    });
    const w1 = s.get("memoryWrites", c.writeId);
    expect(w1).toMatchObject({
      scope: spec,
      rev: 1,
      memoryId: c.memoryId,
      op: "create",
      by: "dot",
      byDotId: spec,
      reason: "记一下",
      revertOf: null,
      prevWriteId: null,
      after: { type: "preference", title: "提交信息用中文", description: "提交信息用中文的说明", body: "提交信息用中文的正文", origin: "user", originRef: `dlv_${UUID}` },
    });
    expect(w1.commandId).toMatch(/^cmd:dot:/);
    expect(s.get("memoryRepos", spec)).toMatchObject({ headRev: 1, committedRev: 0, headOid: null, lastError: null });
    expect(pendingCommits(s, spec)).toHaveLength(1);

    s.advance(1000);
    const u = ok<MemResult>(asDot(s, spec, { type: "memory.update", payload: { memoryId: c.memoryId, body: "所有提交信息用中文、祈使句", reason: "补充", by: "dot" } }));
    expect(u).toMatchObject({ memoryId: c.memoryId, rev: 2 });
    const m2 = s.get("memories", c.memoryId);
    expect(m2).toMatchObject({ rev: 2, body: "所有提交信息用中文、祈使句", title: "提交信息用中文", createdAt: m1.createdAt, updatedAt: s.now, lastWriteId: u.writeId });
    expect(s.get("memoryWrites", u.writeId)).toMatchObject({ rev: 2, op: "update", prevWriteId: c.writeId, after: { body: "所有提交信息用中文、祈使句", origin: "user" } });

    const del = ok<MemResult>(asDot(s, spec, { type: "memory.delete", payload: { memoryId: c.memoryId, reason: "不用了", by: "dot" } }));
    expect(s.get("memories", c.memoryId)).toMatchObject({ status: "deleted", rev: 3, body: "所有提交信息用中文、祈使句" });
    expect(s.get("memoryWrites", del.writeId)).toMatchObject({ rev: 3, op: "delete", prevWriteId: u.writeId, after: null });
    expect(writesOf(s, spec).map((w) => w.rev)).toEqual([1, 2, 3]);
    expect(s.get("memoryRepos", spec).headRev).toBe(3);
    // 同一个仓库只排一个还没开始的 memory.commit（8.1）。
    expect(pendingCommits(s, spec)).toHaveLength(1);
    expect(deliveriesOf(s, spec, "memory_changed")).toEqual([]);
  });

  it("memory.commit 已经在跑时再写，另排一个；两个仓库各排各的", () => {
    const { s, spec, spec2 } = setupA();
    const c = dotCreate(s, spec, "甲");
    const eff = pendingCommits(s, spec)[0]!;
    s.state.setEffectStatus(eff.effectId, "running", s.now);
    asDot(s, spec, { type: "memory.update", payload: { memoryId: c.memoryId, title: "乙", reason: "改名", by: "dot" } });
    expect(pendingCommits(s, spec)).toHaveLength(1);
    expect(pendingCommits(s, spec)[0]!.effectId).not.toBe(eff.effectId);
    dotCreate(s, spec2, "甲");
    expect(pendingCommits(s, spec2)).toHaveLength(1);
    expect(pendingCommits(s, spec2)[0]!.queueKey).toBe(`memory:${spec2}`);
  });

  it("排着重建（memory.repo.rebuild）时不再排 memory.commit：重建会按全部写入提交", () => {
    const { s, spec } = setupA();
    dotCreate(s, spec, "甲");
    const eff = pendingCommits(s, spec)[0]!;
    s.state.effectRows.set(eff.effectId, { ...eff, body: { type: "memory.repo.rebuild", payload: { scope: spec } } });
    dotCreate(s, spec, "乙");
    expect(pendingCommits(s, spec)).toHaveLength(0);
  });

  it("origin 默认 self；originRef 空白当作没有；理由去掉首尾空白，标题、描述也是", () => {
    const { s, spec } = setupA();
    const c = ok<MemResult>(
      asDot(s, spec, { type: "memory.create", payload: { dotId: spec, type: "fact", title: "  项目用 pnpm ", description: " 不用 npm ", body: "正文", originRef: "  ", reason: " 记 ", by: "dot" } }),
    );
    expect(s.get("memories", c.memoryId)).toMatchObject({ origin: "self", originRef: null, title: "项目用 pnpm", description: "不用 npm" });
    expect(s.get("memoryWrites", c.writeId).reason).toBe("记");
  });

  it("修改时 originRef 传 null 清掉；只给要改的字段", () => {
    const { s, spec } = setupA();
    const c = dotCreate(s, spec, "甲", { origin: "agent", originRef: `ag_${UUID}` });
    ok(asDot(s, spec, { type: "memory.update", payload: { memoryId: c.memoryId, originRef: null, origin: "self", reason: "改来源", by: "dot" } }));
    expect(s.get("memories", c.memoryId)).toMatchObject({ origin: "self", originRef: null, title: "甲", body: "甲的正文" });
  });

  it("负载里的 by 不信：Dot 提交 by=user 也记成 dot，不投递", () => {
    const { s, spec } = setupA();
    const c = ok<MemResult>(asDot(s, spec, { type: "memory.create", payload: { dotId: spec, ...content("甲"), reason: "记", by: "user" } }));
    expect(s.get("memoryWrites", c.writeId)).toMatchObject({ by: "dot", byDotId: spec });
    expect(deliveriesOf(s, spec, "memory_changed")).toEqual([]);
  });
});

describe("你在网页上管理某个 Dot 的记忆（3.6、6.3）", () => {
  it("新建、修改、删除：by=user、理由默认'用户在网页上修改'，那个 Dot 各收到一条 held 的 memory_changed（只有编号和标题）", () => {
    const { s, spec, spec2 } = setupA();
    const c = userCreate(s, spec, "部署前先跑 lint");
    const m = s.get("memories", c.memoryId);
    expect(m).toMatchObject({ createdBy: "user", updatedBy: "user" });
    expect(s.get("memoryWrites", c.writeId)).toMatchObject({ by: "user", byDotId: null, reason: "用户在网页上修改" });
    ok(s.try("user", { type: "memory.update", payload: { memoryId: c.memoryId, baseRev: 1, body: "秘密的正文", by: "user" } }));
    ok(s.try("user", { type: "memory.delete", payload: { memoryId: c.memoryId, baseRev: 2, reason: "过时了", by: "user" } }));
    expect(s.get("memoryWrites", s.get("memories", c.memoryId).lastWriteId).reason).toBe("过时了");
    const dls = deliveriesOf(s, spec, "memory_changed");
    expect(dls.map((x) => x.text)).toEqual([
      `用户新建了你的记忆 ${c.memoryId}「部署前先跑 lint」。需要时用 memory_view 查看最新内容。`,
      `用户修改了你的记忆 ${c.memoryId}「部署前先跑 lint」。需要时用 memory_view 查看最新内容。`,
      `用户删除了你的记忆 ${c.memoryId}「部署前先跑 lint」。需要时用 memory_view 查看最新内容。`,
    ]);
    for (const x of dls) {
      expect(x).toMatchObject({ status: "held", source: "platform", attrs: { memory: c.memoryId } });
      expect(x.text).not.toContain("秘密的正文");
    }
    expect(deliveriesOf(s, spec2, "memory_changed")).toEqual([]);
  });

  it("你能给总 Dot 和任何 Dot 写；Dot 不存在的 not_found", () => {
    const { s, chief } = setupA();
    userCreate(s, chief, "甲");
    expect(deliveriesOf(s, chief, "memory_changed")).toHaveLength(1);
    expect(s.try("user", { type: "memory.create", payload: { dotId: `dot_${UUID}`, ...content("乙"), by: "user" } })).toMatchObject({ ok: false, code: "not_found" });
  });

  it("改、删要带 baseRev；和现在的版本不等返回 conflict，说明现在是第几版", () => {
    const { s, spec } = setupA();
    const c = dotCreate(s, spec, "甲");
    asDot(s, spec, { type: "memory.update", payload: { memoryId: c.memoryId, body: "新", reason: "改", by: "dot" } });
    const n = writeCount(s);
    expect(s.try("user", { type: "memory.update", payload: { memoryId: c.memoryId, body: "x", by: "user" } })).toMatchObject({ ok: false, code: "bad_request" });
    expect(s.try("user", { type: "memory.update", payload: { memoryId: c.memoryId, baseRev: 1, body: "x", by: "user" } })).toEqual({
      ok: false,
      code: "conflict",
      message: "这条记忆已经被改过（现在是第 2 版），请重新加载",
    });
    expect(s.try("user", { type: "memory.delete", payload: { memoryId: c.memoryId, by: "user" } })).toMatchObject({ ok: false, code: "bad_request" });
    expect(s.try("user", { type: "memory.delete", payload: { memoryId: c.memoryId, baseRev: 1, by: "user" } })).toMatchObject({ ok: false, code: "conflict" });
    expect(writeCount(s)).toBe(n);
    expect(s.try("user", { type: "memory.delete", payload: { memoryId: c.memoryId, baseRev: 2, by: "user" } }).ok).toBe(true);
  });

  it("Dot 带了 baseRev 也核对", () => {
    const { s, spec } = setupA();
    const c = dotCreate(s, spec, "甲");
    expect(asDot(s, spec, { type: "memory.update", payload: { memoryId: c.memoryId, baseRev: 3, body: "x", reason: "改", by: "dot" } })).toMatchObject({ ok: false, code: "conflict" });
  });
});

describe("状态机（2.4）：只有表里的转换", () => {
  it("deleted 的不能改、不能再删；live 的不能'撤销删除'", () => {
    const { s, spec } = setupA();
    const c = dotCreate(s, spec, "甲");
    asDot(s, spec, { type: "memory.delete", payload: { memoryId: c.memoryId, reason: "删", by: "dot" } });
    expect(asDot(s, spec, { type: "memory.update", payload: { memoryId: c.memoryId, body: "x", reason: "改", by: "dot" } })).toEqual({
      ok: false,
      code: "invalid_state",
      message: "这条记忆已经删除了，要用就新建一条",
    });
    expect(s.try("user", { type: "memory.update", payload: { memoryId: c.memoryId, baseRev: 2, body: "x", by: "user" } })).toEqual({
      ok: false,
      code: "invalid_state",
      message: "这条记忆已经删除了，先撤销那次删除",
    });
    expect(asDot(s, spec, { type: "memory.delete", payload: { memoryId: c.memoryId, reason: "删", by: "dot" } })).toMatchObject({ ok: false, code: "invalid_state" });
    // 删掉的不占名字：同名可以再建。
    const again = dotCreate(s, spec, "甲");
    expect(again.memoryId).not.toBe(c.memoryId);
  });
});

describe("拒绝的情况（5.2）：都不产生写入", () => {
  const cases: [string, Record<string, unknown>, string, RegExp][] = [
    ["标题有换行", { title: "甲\n乙" }, "bad_request", /标题只能占一行/],
    ["标题有控制字符", { title: "甲\u0007" }, "bad_request", /标题只能占一行/],
    ["标题有行分隔符", { title: "甲\u2028乙" }, "bad_request", /标题只能占一行/],
    ["标题为空", { title: "   " }, "bad_request", /标题不能为空/],
    ["标题超长", { title: "长".repeat(81) }, "bad_request", /标题最多 80 字，现在 81 字/],
    ["描述有换行", { description: "a\r\nb" }, "bad_request", /描述只能占一行/],
    ["描述为空", { description: "" }, "bad_request", /描述不能为空/],
    ["描述超长", { description: "长".repeat(201) }, "bad_request", /描述最多 200 字/],
    ["理由没写", { reason: "" }, "bad_request", /理由不能为空/],
    ["理由有换行", { reason: "一\n二" }, "bad_request", /理由只能占一行/],
    ["理由超长", { reason: "长".repeat(201) }, "bad_request", /理由最多 200 字/],
    ["originRef 乱填", { originRef: "https://example.com" }, "bad_request", /originRef 只收平台编号/],
    ["originRef 是记忆编号", { originRef: `mem_${UUID}` }, "bad_request", /originRef/],
    ["originRef 是确定性的写法", { originRef: "itm:codex:ag_x:1" }, "bad_request", /originRef/],
    ["正文超过设置的上限", { body: "长".repeat(8001) }, "bad_request", /正文最多 8000 字（设置里的上限），现在 8001 字/],
  ];
  for (const [name, patch, code, msg] of cases) {
    it(`memory.create：${name}`, () => {
      const { s, spec } = setupA();
      const r = asDot(s, spec, { type: "memory.create", payload: { dotId: spec, ...content("甲"), reason: "记", by: "dot", ...patch } as never });
      expect(r).toMatchObject({ ok: false, code });
      expect(r.ok ? "" : r.message).toMatch(msg);
      expect(writeCount(s)).toBe(0);
      expect(s.state.count("memories", {})).toBe(0);
    });
  }

  it("合法的来源编号都收：ag_、wo_、inf_、dot_、dlv_", () => {
    const { s, spec } = setupA();
    for (const p of ["ag", "wo", "inf", "dot", "dlv"]) dotCreate(s, spec, `来源 ${p}`, { originRef: `${p}_${UUID}` });
    expect(s.state.count("memories", { dotId: spec })).toBe(5);
  });

  it("正文上限按设置：调小后新写的超了拒绝，说明当前上限；已有的长记忆只改标题照样能改", () => {
    const { s, spec } = setupA();
    const c = dotCreate(s, spec, "甲", { body: "正文正文正文正文正文正文" });
    s.run("user", { type: "settings.update", payload: { patch: { memory: { entryMaxChars: 10 } } } });
    expect(asDot(s, spec, { type: "memory.create", payload: { dotId: spec, ...content("乙"), body: "x".repeat(11), reason: "记", by: "dot" } })).toMatchObject({
      ok: false,
      message: "正文最多 10 字（设置里的上限），现在 11 字",
    });
    expect(asDot(s, spec, { type: "memory.update", payload: { memoryId: c.memoryId, body: "y".repeat(11), reason: "改", by: "dot" } })).toMatchObject({ ok: false, code: "bad_request" });
    expect(asDot(s, spec, { type: "memory.update", payload: { memoryId: c.memoryId, title: "甲二", reason: "改名", by: "dot" } }).ok).toBe(true);
  });

  it("同名（去掉首尾空白、不分大小写）的 live 记忆已经有了：拒绝并给出那条的编号", () => {
    const { s, spec, spec2 } = setupA();
    const c = dotCreate(s, spec, "Use PNPM");
    const r = asDot(s, spec, { type: "memory.create", payload: { dotId: spec, ...content("  use pnpm "), reason: "记", by: "dot" } });
    expect(r).toEqual({ ok: false, code: "invalid_state", message: `已有同名的记忆 ${c.memoryId}，用 memory_update 修改它` });
    expect(s.try("user", { type: "memory.create", payload: { dotId: spec, ...content("USE pnpm"), by: "user" } })).toMatchObject({ ok: false, code: "invalid_state" });
    // 别的 Dot 的不算。
    dotCreate(s, spec2, "Use PNPM");
  });

  it("改名撞上别的 live 记忆拒绝；改成自己原来的名字（大小写不同）不算撞", () => {
    const { s, spec } = setupA();
    const a = dotCreate(s, spec, "甲");
    const b = dotCreate(s, spec, "Beta");
    expect(asDot(s, spec, { type: "memory.update", payload: { memoryId: b.memoryId, title: " 甲 ", reason: "改名", by: "dot" } })).toEqual({
      ok: false,
      code: "invalid_state",
      message: `已有同名的记忆 ${a.memoryId}，换一个标题`,
    });
    expect(asDot(s, spec, { type: "memory.update", payload: { memoryId: b.memoryId, title: "BETA", reason: "改大小写", by: "dot" } }).ok).toBe(true);
  });

  it("条数到了 maxEntriesPerDot：拒绝并说明上限；删掉一条后又能建", () => {
    const { s, spec } = setupA();
    s.run("user", { type: "settings.update", payload: { patch: { memory: { maxEntriesPerDot: 2 } } } });
    const a = dotCreate(s, spec, "甲");
    dotCreate(s, spec, "乙");
    const r = asDot(s, spec, { type: "memory.create", payload: { dotId: spec, ...content("丙"), reason: "记", by: "dot" } });
    expect(r).toMatchObject({ ok: false, code: "limit_exceeded" });
    expect(r.ok ? "" : r.message).toContain("上限 2 条");
    asDot(s, spec, { type: "memory.delete", payload: { memoryId: a.memoryId, reason: "删", by: "dot" } });
    dotCreate(s, spec, "丙");
  });

  it("什么都没改：拒绝（只给了一样的值也算没改）", () => {
    const { s, spec } = setupA();
    const c = dotCreate(s, spec, "甲");
    expect(asDot(s, spec, { type: "memory.update", payload: { memoryId: c.memoryId, reason: "改", by: "dot" } })).toMatchObject({ ok: false, code: "bad_request", message: "什么都没改：至少改一个字段" });
    expect(asDot(s, spec, { type: "memory.update", payload: { memoryId: c.memoryId, title: " 甲 ", body: "甲的正文", type: "preference", reason: "改", by: "dot" } })).toMatchObject({
      ok: false,
      code: "bad_request",
    });
    expect(s.try("user", { type: "memory.update", payload: { memoryId: c.memoryId, baseRev: 1, by: "user" } })).toMatchObject({ ok: false, code: "bad_request" });
  });

  it("改、删不存在的记忆：not_found", () => {
    const { s, spec } = setupA();
    expect(asDot(s, spec, { type: "memory.update", payload: { memoryId: `mem_${UUID}`, body: "x", reason: "改", by: "dot" } })).toMatchObject({ ok: false, code: "not_found" });
    expect(asDot(s, spec, { type: "memory.delete", payload: { memoryId: `mem_${UUID}`, reason: "删", by: "dot" } })).toMatchObject({ ok: false, code: "not_found" });
  });

  it("只能写自己的（callerDot）：给别的 Dot 建、改别的 Dot 的、删别的 Dot 的都 forbidden", () => {
    const { s, spec, spec2, chief } = setupA();
    const c = dotCreate(s, spec2, "后端的");
    expect(asDot(s, spec, { type: "memory.create", payload: { dotId: spec2, ...content("甲"), reason: "记", by: "dot" } })).toMatchObject({ ok: false, code: "forbidden" });
    expect(asDot(s, spec, { type: "memory.update", payload: { memoryId: c.memoryId, body: "x", reason: "改", by: "dot" } })).toEqual({
      ok: false,
      code: "forbidden",
      message: "这条记忆不是你的",
    });
    expect(asDot(s, spec, { type: "memory.delete", payload: { memoryId: c.memoryId, reason: "删", by: "dot" } })).toMatchObject({ ok: false, code: "forbidden" });
    // 总 Dot 也一样只能写自己的。
    expect(asDot(s, chief, { type: "memory.delete", payload: { memoryId: c.memoryId, reason: "删", by: "dot" } })).toMatchObject({ ok: false, code: "forbidden" });
    expect(s.get("memories", c.memoryId).status).toBe("live");
  });

  it("命令编号不是 Dot 会话的、不是 Dot 也不是你的身份：拒绝", () => {
    const { s, spec } = setupA();
    expect(s.try("dot", { type: "memory.create", payload: { dotId: spec, ...content("甲"), reason: "记", by: "dot" } }, "cmd:test:x")).toMatchObject({ ok: false, code: "forbidden" });
    expect(s.try("runtime", { type: "memory.create", payload: { dotId: spec, ...content("甲"), reason: "记", by: "dot" } })).toMatchObject({ ok: false, code: "forbidden" });
    expect(s.try("executor", { type: "memory.delete", payload: { memoryId: `mem_${UUID}`, reason: "删", by: "user" } })).toMatchObject({ ok: false, code: "forbidden" });
  });

  it("Dot 不能提交 memory.revert、memory.usage", () => {
    const { s, spec } = setupA();
    const c = dotCreate(s, spec, "甲");
    expect(asDot(s, spec, { type: "memory.revert", payload: { writeId: c.writeId, baseRev: 1 } })).toMatchObject({ ok: false, code: "forbidden" });
    expect(asDot(s, spec, { type: "memory.usage", payload: { dotId: spec, memoryIds: [c.memoryId], at: s.now } })).toMatchObject({ ok: false, code: "forbidden" });
  });
});
