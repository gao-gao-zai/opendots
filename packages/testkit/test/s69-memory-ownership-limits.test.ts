// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 69（m3-spec 10.2）：只能写自己的、各种上限。
// 写别的 Dot 的记忆、改不存在的、删已删的、同名、超过条数、超长、标题有换行、originRef 乱填，都拒绝且不产生事件；
// 专业 Dot 直接提交 user_profile.update 被拒。
// 两条路都走：经过模型的工具调用（核对 Dot 看到的拒绝说法、没有记忆相关的事件），
// 和以 Dot 身份直接提交命令（核对被拒的命令一个事件都不产生：库里的事件序号不动）。
import type { CommandBodyInput } from "@opendots/contracts";
import { afterEach, expect, test } from "vitest";
import { Scenario, dotSubmit, memoryWritesOf } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const MEMORY_EVENTS = ["memory.updated", "memory_write.recorded", "memory_repo.updated", "user_profile.updated", "memory_usage.updated"];

function memoryEventCount(sc: Scenario): number {
  return sc.events().filter((e) => MEMORY_EVENTS.includes(e.type)).length;
}

/** 以 Dot 身份提交，期望被拒、而且库里一个新事件都没有。返回拒绝的说法。 */
async function rejectedQuietly(sc: Scenario, dotId: string, body: CommandBodyInput, code: string): Promise<string> {
  const before = sc.app.store.lastSequence();
  const out = await dotSubmit(sc, dotId, body);
  expect(out.status, `${body.type} 应该被拒绝：${JSON.stringify(body.payload)}`).toBe("rejected");
  if (out.status !== "rejected") return "";
  expect(out.code, out.message).toBe(code);
  expect(sc.app.store.lastSequence()).toBe(before);
  return out.message;
}

const base = { type: "fact", description: "一句话", body: "正文", origin: "self", originRef: null, reason: "记一下", by: "dot" } as const;

test("场景 69：只能写自己的记忆；不存在、已删、同名、条数、长度、换行、originRef 都拒绝且不产生事件", async () => {
  s = await Scenario.create({ chief: true, dots: [{ name: "前端", charter: "管前端" }, { name: "后端", charter: "管后端" }] });
  const sc = s;
  const a = sc.dots["前端"]!;
  const b = sc.dots["后端"]!;

  // 后端有一条记忆，前端有两条（一条之后删掉）
  const bMem = ((await dotSubmit(sc, b, { type: "memory.create", payload: { ...base, dotId: b, title: "后端的笔记" } })) as { result: { memoryId: string } }).result.memoryId;
  const aMem = ((await dotSubmit(sc, a, { type: "memory.create", payload: { ...base, dotId: a, title: "前端的笔记" } })) as { result: { memoryId: string } }).result.memoryId;
  const aGone = ((await dotSubmit(sc, a, { type: "memory.create", payload: { ...base, dotId: a, title: "要删的" } })) as { result: { memoryId: string } }).result.memoryId;
  expect((await dotSubmit(sc, a, { type: "memory.delete", payload: { memoryId: aGone, reason: "不要了", by: "dot" } })).status).toBe("accepted");
  await sc.settle();
  const writesBefore = sc.find("memoryWrites", {}).length;

  // ---- 经过模型：Dot 看到的拒绝说法，没有记忆事件 ----
  const evBefore = memoryEventCount(sc);
  const viaTool = async (tool: string, args: Record<string, unknown>) => (await sc.dotTool<{ text: string }>(tool, args as never, { dotId: a })).text;
  expect(await viaTool("memory_update", { memoryId: bMem, body: "改别人的", reason: "试试" })).toContain("这条记忆不是你的");
  expect(await viaTool("memory_delete", { memoryId: bMem, reason: "试试" })).toContain("这条记忆不是你的");
  expect(await viaTool("memory_view", { memoryId: bMem })).toContain("这条记忆不是你的");
  expect(await viaTool("memory_update", { memoryId: "mem_01a1de6f-52d6-7000-a0df-000000000000", body: "x", reason: "试试" })).toContain("不存在");
  expect(await viaTool("memory_delete", { memoryId: aGone, reason: "再删一次" })).toContain("这条记忆已经删除了");
  expect(await viaTool("memory_update", { memoryId: aGone, body: "复活", reason: "试试" })).toContain("这条记忆已经删除了，要用就新建一条");
  // 同名：不分大小写、去掉首尾空白
  const dup = await viaTool("memory_create", { type: "fact", title: "  前端的笔记 ", description: "d", body: "b", reason: "r" });
  expect(dup).toContain(`已有同名的记忆 ${aMem}，用 memory_update 修改它`);
  expect(await viaTool("memory_create", { type: "fact", title: "第一行\n第二行", description: "d", body: "b", reason: "r" })).toContain("标题只能占一行");
  expect(await viaTool("memory_create", { type: "fact", title: "t", description: "d", body: "b", originRef: "https://example.com", reason: "r" })).toContain(
    "originRef 只收平台编号",
  );
  expect(await viaTool("memory_create", { type: "fact", title: "t", description: "d", body: "b", reason: "" })).toContain("理由不能为空");
  expect(memoryEventCount(sc)).toBe(evBefore);
  // 专业 Dot 的工具集里没有 user_profile_update：调了也只是"没有这个工具"，不产生档案事件
  expect(await viaTool("user_profile_update", { body: "我是谁", reason: "试试" })).not.toMatch(/^已更新用户档案/);
  expect(memoryEventCount(sc)).toBe(evBefore);

  // ---- 直接提交：被拒的命令一个事件都不产生 ----
  expect(await rejectedQuietly(sc, a, { type: "memory.update", payload: { memoryId: bMem, body: "x", reason: "r", by: "dot" } }, "forbidden")).toBe("这条记忆不是你的");
  expect(await rejectedQuietly(sc, a, { type: "memory.delete", payload: { memoryId: bMem, reason: "r", by: "dot" } }, "forbidden")).toBe("这条记忆不是你的");
  // 给别的 Dot 建：调用方由命令编号认，载荷里的 dotId 不是自己就拒绝
  await rejectedQuietly(sc, a, { type: "memory.create", payload: { ...base, dotId: b, title: "塞给后端" } }, "forbidden");
  await rejectedQuietly(sc, a, { type: "memory.update", payload: { memoryId: "mem_01a1de6f-52d6-7000-a0df-000000000000", body: "x", reason: "r", by: "dot" } }, "not_found");
  expect(await rejectedQuietly(sc, a, { type: "memory.delete", payload: { memoryId: aGone, reason: "r", by: "dot" } }, "invalid_state")).toBe("这条记忆已经删除了");
  expect(await rejectedQuietly(sc, a, { type: "memory.update", payload: { memoryId: aMem, reason: "r", by: "dot" } }, "bad_request")).toBe(
    "什么都没改：至少改一个字段",
  );
  expect(await rejectedQuietly(sc, a, { type: "memory.update", payload: { memoryId: aMem, baseRev: 9, body: "x", reason: "r", by: "dot" } }, "conflict")).toContain(
    "已经被改过（现在是第 1 版）",
  );
  // 改名改成同名
  const second = ((await dotSubmit(sc, a, { type: "memory.create", payload: { ...base, dotId: a, title: "第二条" } })) as { result: { memoryId: string } }).result.memoryId;
  expect(await rejectedQuietly(sc, a, { type: "memory.update", payload: { memoryId: second, title: "前端的笔记", reason: "r", by: "dot" } }, "invalid_state")).toContain(
    `已有同名的记忆 ${aMem}`,
  );
  // 长度：标题 80、描述 200、理由 200 字面上限，正文按设置
  await rejectedQuietly(sc, a, { type: "memory.create", payload: { ...base, dotId: a, title: "长".repeat(81) } }, "bad_request");
  await rejectedQuietly(sc, a, { type: "memory.create", payload: { ...base, dotId: a, title: "描述太长", description: "长".repeat(201) } }, "bad_request");
  await rejectedQuietly(sc, a, { type: "memory.create", payload: { ...base, dotId: a, title: "理由太长", reason: "长".repeat(201) } }, "bad_request");
  await rejectedQuietly(sc, a, { type: "memory.create", payload: { ...base, dotId: a, title: "描述两行", description: "一\n二" } }, "bad_request");
  await sc.run("user", { type: "settings.update", payload: { patch: { memory: { entryMaxChars: 100, maxEntriesPerDot: 3 } } } });
  expect(await rejectedQuietly(sc, a, { type: "memory.create", payload: { ...base, dotId: a, title: "正文太长", body: "字".repeat(101) } }, "bad_request")).toBe(
    "正文最多 100 字（设置里的上限），现在 101 字",
  );
  expect((await dotSubmit(sc, a, { type: "memory.create", payload: { ...base, dotId: a, title: "第三条", body: "字".repeat(100) } })).status).toBe("accepted");
  // 条数：前端已有 3 条 live（删掉的不算），到了上限
  expect(await rejectedQuietly(sc, a, { type: "memory.create", payload: { ...base, dotId: a, title: "第四条" } }, "limit_exceeded")).toBe(
    "记忆已经有 3 条，到了上限（设置里的上限 3 条），先删掉或合并不用的",
  );
  // 后端只有 1 条，不受前端的影响
  expect((await dotSubmit(sc, b, { type: "memory.create", payload: { ...base, dotId: b, title: "后端第二条" } })).status).toBe("accepted");
  // 只有你能撤销；使用次数只有运行时能提交
  const anyWrite = memoryWritesOf(sc, a)[0]!;
  await rejectedQuietly(sc, a, { type: "memory.revert", payload: { writeId: anyWrite.id, baseRev: 1 } }, "forbidden");
  await rejectedQuietly(sc, a, { type: "memory.usage", payload: { dotId: a, memoryIds: [aMem], at: "2026-11-15T09:00:00.000Z" } }, "forbidden");

  // ---- 专业 Dot 直接提交 user_profile.update：拒绝，档案没写过 ----
  await rejectedQuietly(sc, a, { type: "user_profile.update", payload: { body: "用户是前端工程师", reason: "我觉得", by: "dot" } }, "forbidden");
  expect(sc.app.store.get("userProfile", "profile")?.rev ?? 0).toBe(0);

  // 只多了两次接受的写入（第二条、第三条）和后端的一条
  expect(sc.find("memoryWrites", {}).length).toBe(writesBefore + 3);
  await sc.settle();
  expect(sc.get("memoryRepos", a)).toMatchObject({ headRev: 5, committedRev: 5 });
});
