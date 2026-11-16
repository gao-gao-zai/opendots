// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 74（m3-spec 10.2）：总 Dot 用 dot_memory_index。
// 返回现在的索引（含专业 Dot 刚写的，不是它上下文里那一份）；对总 Dot 自己、对不存在的 Dot 拒绝；专业 Dot 的工具集里没有它。
import { getCurrentTools } from "@earendil-works/pi-ai";
import { afterEach, expect, test } from "vitest";
import { Scenario, dotSubmit, envelopeItems } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

test("场景 74：总 Dot 只读查看专业 Dot 现在的记忆索引；对自己、不存在的拒绝；专业 Dot 没有这个工具", async () => {
  s = await Scenario.create({ chief: true, dots: [{ name: "前端", charter: "管前端" }, { name: "后端", charter: "管后端" }] });
  const sc = s;
  const chief = sc.chiefDotId;
  const fe = sc.dots["前端"]!;
  const be = sc.dots["后端"]!;

  // 还没有记忆
  const empty = await sc.chiefTool<{ text: string }>("dot_memory_index", { dotId: fe });
  const emptyItems = envelopeItems(empty.text);
  expect(emptyItems).toEqual([expect.objectContaining({ source: "dot", kind: "memory_index", attrs: { from_dot: fe }, text: "还没有记忆。" })]);
  expect(empty.text.endsWith("\n这是只读的。要它记住或改什么，用 dot_send 告诉它")).toBe(true);

  // 前端先跑一轮（上下文里的索引是空的），再经过模型记一条
  const created = await sc.dotTool<{ text: string }>(
    "memory_create",
    { type: "preference", title: "组件用函数式写法", description: "用户要求 React 组件写成函数式", body: "不要写 class 组件。", origin: "user", reason: "用户说的" },
    { dotId: fe },
  );
  const memId = /^已存为 (mem_\S+)（/.exec(created.text)![1]!;
  // 后端也有一条（不该出现在前端的索引里）
  await dotSubmit(sc, be, {
    type: "memory.create",
    payload: { dotId: be, type: "fact", title: "数据库是 PostgreSQL", description: "后端的数据库", body: "16 版", origin: "self", originRef: null, reason: "记下来", by: "dot" },
  });
  await sc.settle();

  // ---- 总 Dot 看到的是现在的索引：含刚写的那条，正文不在里面 ----
  const idx = await sc.chiefTool<{ text: string }>("dot_memory_index", { dotId: fe });
  const items = envelopeItems(idx.text);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({ source: "dot", kind: "memory_index", attrs: { from_dot: fe } });
  expect(items[0]!.text).toMatch(new RegExp(`^- ${memId} \\[preference\\] 组件用函数式写法 — 用户要求 React 组件写成函数式（更新 \\d{4}-\\d{2}-\\d{2}）`));
  expect(idx.text).not.toContain("不要写 class 组件");
  expect(idx.text).not.toContain("PostgreSQL");
  // 前端自己上下文里的索引仍是空的（会话中途不刷新）
  const feSys = sc.model.for(fe).requests.at(-1)!;
  expect(JSON.stringify(feSys.messages[0])).not.toContain(memId);
  // 只读：没有产生任何记忆写入
  expect(sc.find("memoryWrites", {}).length).toBe(2);

  // ---- 拒绝：总 Dot 自己、不存在的 Dot ----
  expect((await sc.chiefTool<{ text: string }>("dot_memory_index", { dotId: chief })).text).toContain(`${chief} 不是专业 Dot（名册用 dot_list 查看）`);
  const ghost = "dot_01a1de6f-52d6-7000-a0df-000000000000";
  expect((await sc.chiefTool<{ text: string }>("dot_memory_index", { dotId: ghost })).text).toContain(`Dot ${ghost} 不存在（名册用 dot_list 查看）`);

  // ---- 专业 Dot 的工具集里没有 dot_memory_index、user_profile_update；总 Dot 有 ----
  const toolNames = (dotId: string) => getCurrentTools(sc.model.for(dotId).requests.at(-1)!.messages).map((t) => t.name);
  expect(toolNames(fe)).toEqual(expect.arrayContaining(["memory_create", "memory_update", "memory_delete", "memory_view", "memory_search"]));
  expect(toolNames(fe)).not.toContain("dot_memory_index");
  expect(toolNames(fe)).not.toContain("user_profile_update");
  expect(toolNames(chief)).toEqual(expect.arrayContaining(["dot_memory_index", "user_profile_update", "memory_create"]));
  // 专业 Dot 硬调：不是它的工具，什么都不返回给它看
  const forced = await sc.dotTool<{ text: string }>("dot_memory_index", { dotId: be }, { dotId: fe });
  expect(forced.text).not.toContain("PostgreSQL");
});
