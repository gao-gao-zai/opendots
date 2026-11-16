// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 72（m3-spec 10.2）：改用户档案，其他 Dot 收到通知。
// 每个 Dot 两条 held 投递，档案那条的 source 按最后保存的人；连改两次，旧的那组 dropped；系统提示词里中途不变；
// 带档案的批次是 user 角色（模型支持中途的 system 消息时，只有平台通知的批次走 system 角色，作对照）。
// "下次压缩后系统提示词里是新版"要等压缩运行时（D2 块），记为 todo；先用手动新开会话核对新系统提示词里是新版。
import { afterEach, expect, test } from "vitest";
import { FauxDotModel, Scenario, promptSectionItems, requestBatches, systemPromptText, webClient } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const FAUX_MODEL = { provider: "faux", modelId: "faux-1" } as const;

function profileDeliveries(sc: Scenario, dotId: string) {
  return sc
    .find("deliveries", { dotId })
    .filter((d) => d.attrs.profile_rev !== undefined)
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
}

test("场景 72：改用户档案：每个 Dot 两条 held 投递、旧的作废、系统提示词中途不变、带档案的批次是 user 角色", async () => {
  const faux = new FauxDotModel({ compat: { supportsMidConvoSystemMessages: true } });
  s = await Scenario.create({ model: faux, chief: true, http: true, dots: [{ name: "前端", charter: "管前端" }, { name: "后端", charter: "管后端" }] });
  const sc = s;
  const chief = sc.chiefDotId;
  const fe = sc.dots["前端"]!;
  const be = sc.dots["后端"]!;
  const web = await webClient(sc);

  // 每个 Dot 先跑一轮，记下系统提示词：档案那一节是空档案，source=user rev=0
  for (const d of [chief, fe, be]) await sc.tell("你好", { dotId: d });
  await sc.settle();
  const sysBefore = new Map([chief, fe, be].map((d) => [d, systemPromptText(sc.model.for(d).requests.at(-1)!)]));
  expect(promptSectionItems(sysBefore.get(fe)!, "用户档案")).toEqual([
    expect.objectContaining({ source: "user", kind: "user_profile", attrs: { rev: "0" }, text: "用户还没有填写档案。" }),
  ]);

  // ---- 对照：只有平台通知的一批（你照总 Dot 的建议建了 Dot）走 system 角色 ----
  const p1 = await sc.chiefTool<{ requestId: string }>("dot_propose", { name: "数据", charter: "管数据", reason: "数据越来越多" });
  await sc.run("user", { type: "dot.create", payload: { name: "数据", charter: "管数据", model: FAUX_MODEL, projectIds: [sc.projectId], proposalRequestId: p1.requestId } });
  await sc.settle();
  const control = requestBatches(sc.model.for(chief).requests.at(-1)!).at(-1)!;
  expect(control.items.map((i) => i.kind)).toEqual(["platform_notice"]);
  expect(control.role).toBe("system");
  const data = sc.find("dots", { name: "数据" })[0]!.id;
  // 第二个建议先提好（提建议这一轮是你发的消息，user 角色），档案改了之后再照它建
  const p2 = await sc.chiefTool<{ requestId: string }>("dot_propose", { name: "运维", charter: "管部署", reason: "上线越来越频繁" });
  const dots = [chief, fe, be, data];

  // ---- 你在网页上改档案：每个 Dot 两条 held 投递，source=user ----
  const r1 = await web.patch("/user-profile", { baseRev: 0, body: "我叫小高。", reason: "" });
  expect(r1.status).toBe(200);
  for (const d of dots) {
    const ps = profileDeliveries(sc, d);
    expect(ps.map((x) => [x.kind, x.source, x.status, x.attrs.profile_rev]), d).toEqual([
      ["platform_notice", "platform", "held", "1"],
      ["user_profile", "user", "held", "1"],
    ]);
    expect(ps[0]!.text).toBe("用户档案改了（第 1 版），下一项是最新全文，取代系统提示词里那一版。");
    expect(ps[1]!.text).toBe("我叫小高。");
  }
  expect(sc.get("userProfile", "profile")).toMatchObject({ rev: 1, updatedBy: "user", body: "我叫小高。" });

  // ---- 马上又改一次：旧的那组 dropped，新的一组 held ----
  expect((await web.patch("/user-profile", { baseRev: 0, body: "过期的", reason: "" })).status).toBe(409);
  expect((await web.patch("/user-profile", { baseRev: 1, body: "我叫小高，前端工程师。", reason: "补充职业" })).status).toBe(200);
  for (const d of dots) {
    const ps = profileDeliveries(sc, d);
    expect(ps.map((x) => [x.kind, x.status, x.attrs.profile_rev]), d).toEqual([
      ["platform_notice", "dropped", "1"],
      ["user_profile", "dropped", "1"],
      ["platform_notice", "held", "2"],
      ["user_profile", "held", "2"],
    ]);
    expect(ps[0]!.droppedReason).toBe("已有更新的用户档案（第 2 版）");
  }

  // ---- 前端下一批：两条一起送进去（先通知、后全文），user 角色；系统提示词逐字节不变 ----
  await sc.tell("在吗", { dotId: fe });
  await sc.settle();
  const feReq = sc.model.for(fe).requests.at(-1)!;
  expect(systemPromptText(feReq)).toBe(sysBefore.get(fe));
  const feBatch = requestBatches(feReq).at(-1)!;
  expect(feBatch.role).toBe("user");
  const kinds = feBatch.items.map((i) => i.kind);
  expect(kinds.indexOf("platform_notice")).toBeLessThan(kinds.indexOf("user_profile"));
  expect(feBatch.items.find((i) => i.kind === "user_profile")).toMatchObject({ source: "user", attrs: { profile_rev: "2" }, text: "我叫小高，前端工程师。" });
  expect(feBatch.text).not.toContain("我叫小高。\n");
  expect(profileDeliveries(sc, fe).filter((x) => x.status === "delivered")).toHaveLength(2);

  // ---- 总 Dot：照第二个建议建 Dot，平台通知和档案的两条一起送：带档案的批次是 user 角色 ----
  await sc.run("user", { type: "dot.create", payload: { name: "运维", charter: "管部署", model: FAUX_MODEL, projectIds: [sc.projectId], proposalRequestId: p2.requestId } });
  await sc.settle();
  const chiefReq = sc.model.for(chief).requests.at(-1)!;
  const chiefBatch = requestBatches(chiefReq).at(-1)!;
  expect(chiefBatch.items.map((i) => i.kind).sort()).toEqual(["platform_notice", "platform_notice", "user_profile"]);
  expect(chiefBatch.role).toBe("user");
  expect(systemPromptText(chiefReq)).toBe(sysBefore.get(chief));

  // ---- 总 Dot 改档案：后端那组的 source 按最后保存的人（source=dot from_dot=总 Dot），旧的 rev 2 那组作废；总 Dot 自己不收 ----
  const out = await sc.chiefTool<{ text: string }>("user_profile_update", { body: "我叫小高，前端工程师，喜欢简短的回复。", reason: "用户说喜欢简短的回复" });
  expect(out.text).toBe("已更新用户档案（第 3 版）。其他 Dot 会在下一批收到新版；用户会收到通知，可以撤销。");
  const beP = profileDeliveries(sc, be);
  expect(beP.slice(-4).map((x) => [x.kind, x.source, x.status, x.attrs.profile_rev, x.attrs.from_dot])).toEqual([
    ["platform_notice", "platform", "dropped", "2", undefined],
    ["user_profile", "user", "dropped", "2", undefined],
    ["platform_notice", "platform", "held", "3", undefined],
    ["user_profile", "dot", "held", "3", chief],
  ]);
  expect(profileDeliveries(sc, chief).filter((x) => x.attrs.profile_rev === "3")).toHaveLength(0);
  await sc.tell("在吗", { dotId: be });
  await sc.settle();
  const beReq = sc.model.for(be).requests.at(-1)!;
  expect(systemPromptText(beReq)).toBe(sysBefore.get(be));
  const beBatch = requestBatches(beReq).at(-1)!;
  expect(beBatch.role).toBe("user");
  expect(beBatch.items.find((i) => i.kind === "user_profile")).toMatchObject({ source: "dot", attrs: { from_dot: chief, profile_rev: "3" } });
  expect(beBatch.items.filter((i) => i.kind === "user_profile")).toHaveLength(1);

  // ---- 新开会话（7.12）：新系统提示词里是新版，source 按最后保存的人；没送出去的旧档案投递作废 ----
  await sc.run("user", { type: "dot.session.start_new", payload: { dotId: data } });
  await sc.settle();
  expect(profileDeliveries(sc, data).filter((x) => x.status === "held" || x.status === "pending")).toHaveLength(0);
  await sc.tell("你好", { dotId: data });
  await sc.settle();
  const fresh = systemPromptText(sc.model.for(data).requests.at(-1)!);
  expect(promptSectionItems(fresh, "用户档案")).toEqual([
    expect.objectContaining({ source: "dot", kind: "user_profile", attrs: { from_dot: chief, rev: "3" }, text: "我叫小高，前端工程师，喜欢简短的回复。" }),
  ]);
});

// 待 D2 块合入后在本文件补上（负责：D2 合入时的集成清单）。上面手动新开会话的核对走 dot.session.rotated 的 dropStaleProfileDeliveries，
// 压缩换会话（dot.session.compacted）有自己的一份逻辑，要单独核对：改档案后、投递送出去之前压缩，新会话的系统提示词是新版档案（profileRev），
// profile_rev ≤ 新提示词的 rev 的未送投递作废（不再送），比它新的照送。
test.todo("场景 72 后半【D2 合入时补，本文件】：压缩后（dot.session.compacted）系统提示词是新版档案，profile_rev ≤ 新提示词 rev 的未送档案投递作废");
