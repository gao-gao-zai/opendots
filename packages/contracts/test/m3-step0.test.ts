// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 3 第 0 步的契约（m3-spec 第 2、5、8 节）：工具集版本、新实体和命令的默认值、动作的排队键、设置的新分组、编号规则。
import { describe, expect, it } from "vitest";
import {
  COMMAND_ROUTES,
  CommandBody,
  DOT_WORK_MIN_TOOLSET,
  DotSession,
  DotTurn,
  ID_PREFIX,
  PROCESS_BOUND_EFFECTS,
  READ_ROUTES,
  SpecialistDotTools,
  TOOLSET_VERSION,
  UserProfile,
  effectQueueKey,
  emptyUserProfile,
  eventStream,
  ids,
} from "../src/index.ts";

describe("工具集版本（m3-spec 5.1，C9）", () => {
  it("当前是第 5 版（m5-spec 13.3）；能接活、能被接管的最低是第 2 版", () => {
    expect(TOOLSET_VERSION).toBe(5);
    expect(DOT_WORK_MIN_TOOLSET).toBe(2);
  });

  it("记忆工具的字面上限写在参数里", () => {
    const create = SpecialistDotTools.memory_create.parameters;
    const ok = { type: "fact", title: "标题", description: "一句话", body: "正文", reason: "为什么" };
    expect(create.safeParse(ok).success).toBe(true);
    expect(create.safeParse({ ...ok, title: "字".repeat(81) }).success).toBe(false);
    expect(create.safeParse({ ...ok, body: "字".repeat(20_001) }).success).toBe(false);
    expect(SpecialistDotTools.memory_search.parameters.safeParse({ query: "x", limit: 21 }).success).toBe(false);
  });
});

describe("新字段和新命令的默认值（m3-spec 2.2、8.2）", () => {
  it("DotSession、DotTurn 的新字段", () => {
    const s = DotSession.parse({
      id: "dss_1",
      dotId: "dot_1",
      status: "active",
      nonce: "n",
      systemPrompt: "",
      tools: [],
      startedAt: "2026-11-17T00:00:00.000Z",
      endedAt: null,
      lastContextTokens: null,
    });
    expect(s).toMatchObject({ compactionId: null, parentSessionId: null, seedCount: 0, contextTokensEstimated: false, compactFailures: 0 });
    const t = DotTurn.parse({
      id: "dtn_1",
      sessionId: "dss_1",
      dotId: "dot_1",
      startedAt: "2026-11-17T00:00:00.000Z",
      endedAt: null,
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      costUsd: null,
      toolCalls: 0,
      modelRequests: 0,
      errorKind: null,
      errorMessage: null,
    });
    expect(t.purpose).toBe("batch");
  });

  it("dot.message.append 的 excluded、dot.turn.record 的 purpose、换会话的 profileRev 默认值", () => {
    const append = CommandBody.parse({ type: "dot.message.append", payload: { dotId: "d", sessionId: "s", ordinal: 0, role: "user", message: {} } });
    expect(append.type === "dot.message.append" && append.payload.excluded).toBe(false);
    const rotated = CommandBody.parse({
      type: "dot.session.rotated",
      payload: { dotId: "d", oldSessionId: null, newSession: { nonce: "n", systemPrompt: "", tools: [] } },
    });
    expect(rotated.type === "dot.session.rotated" && rotated.payload.newSession.profileRev).toBe(0);
  });

  it("没有写过的用户档案", () => {
    expect(UserProfile.parse(emptyUserProfile())).toEqual({ id: "profile", rev: 0, body: "", updatedAt: null, updatedBy: null, updatedByDotId: null, lastWriteId: null });
  });
});

describe("动作和事件流（m3-spec 8.3、8.5）", () => {
  it("记忆的两个动作按仓库排队，压缩按 Dot 排队，都不绑进程", () => {
    expect(effectQueueKey({ type: "memory.commit", payload: { scope: "dot_1" } }, "eff_1")).toBe("memory:dot_1");
    expect(effectQueueKey({ type: "memory.repo.rebuild", payload: { scope: "profile" } }, "eff_1")).toBe("memory:profile");
    expect(effectQueueKey({ type: "dot.compact", payload: { dotId: "dot_1", compactionId: "dcp_1" } }, "eff_1")).toBe("dot:dot_1");
    for (const t of ["memory.commit", "memory.repo.rebuild", "dot.compact"] as const) expect(PROCESS_BOUND_EFFECTS).not.toContain(t);
  });

  it("用户档案的事件进 system 流，Dot 的记忆进它自己的流", () => {
    expect(eventStream({ type: "user_profile.updated", payload: emptyUserProfile() })).toEqual({ kind: "system", id: "profile" });
  });
});

describe("编号和路由（m3-spec 8.1、9.1）", () => {
  it("新前缀和命令编号", () => {
    expect(ID_PREFIX.memory).toBe("mem");
    expect(ID_PREFIX.memoryWrite).toBe("mwr");
    expect(ID_PREFIX.dotCompaction).toBe("dcp");
    expect(ids.memoryUsage("dtn_1")).toBe("cmd:memuse:dtn_1");
    expect(ids.dotCompactionSwap("dcp_1")).toBe("cmd:dotcmp:dcp_1:swap");
  });

  it("手动压缩的路由固定 trigger=manual，不信负载", () => {
    const r = COMMAND_ROUTES.find((x) => x.command === "dot.compact");
    expect(r?.path).toBe("/dots/:id/compact");
    expect(r?.fixed).toMatchObject({ trigger: "manual" });
    expect(READ_ROUTES).toContain("/user-profile");
  });
});
