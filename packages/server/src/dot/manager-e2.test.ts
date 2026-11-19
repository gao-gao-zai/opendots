// SPDX-License-Identifier: GPL-3.0-or-later
// E2 块：manager 收到事件时让总 Dot 的查询缓存失效（m2-spec 3.2"总 Dot 的缓存失效"、9.3、D-140）。
// 总 Dot 的查询工具由 E1 接进运行时；这里直接看 manager 对哪些 DotRuntime 调了 noteChange。
import { afterEach, beforeEach, describe, expect, test, vi, type MockInstance } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { DotRuntime } from "./runtime.ts";
import { NO_CHANGE_TEXT } from "./tools.ts";
import { createDotEnv, type DotEnv } from "./testing/faux.ts";
import { addAgent, addDot, addInfoTask, addTurn, addWorkOrder, updateWorkOrder } from "./testing/e2-fixtures.ts";

let env: DotEnv;
let spy: MockInstance<DotRuntime["noteChange"]>;
let chief: string;

beforeEach(async () => {
  env = await createDotEnv();
  // 总 Dot 停在"换会话中"（没有会话）：运行时只对齐、不建 pi Agent，不会去调模型。
  chief = addDot(env.host, { name: "总 Dot", role: "chief", toolsetVersion: null });
  spy = vi.spyOn(DotRuntime.prototype, "noteChange");
});
afterEach(async () => {
  spy.mockRestore();
  await env.manager.stop();
});

/** 这次操作让哪些 Dot 的缓存失效了（按 Dot 去重、排序）。 */
function invalidated(fn: () => void): string[] {
  spy.mockClear();
  fn();
  return [...new Set(spy.mock.contexts.map((rt) => (rt as DotRuntime).dotId))].sort();
}

function sorted(...ids: string[]): string[] {
  return [...ids].sort();
}

describe("总 Dot 的缓存失效", () => {
  test("work_order.updated：办理的 Dot、下单的总 Dot 都失效，每个只调一次", () => {
    addWorkOrder(env.host, { id: "wo_1", dotId: env.dotId, origin: "dot", issuerDotId: chief, status: "submitted" });
    spy.mockClear();
    updateWorkOrder(env.host, "wo_1", { status: "working" });
    const ids = spy.mock.contexts.map((rt) => (rt as DotRuntime).dotId).sort();
    expect(ids).toEqual(sorted(env.dotId, chief));
  });

  test("你交代的单（没有下单方）也让总 Dot 失效：它的 work_order_list 列全部", () => {
    expect(invalidated(() => addWorkOrder(env.host, { id: "wo_u", dotId: env.dotId }))).toEqual(sorted(env.dotId, chief));
  });

  test("没有 Dot 的 Agent（你直接建的）：只让总 Dot 失效，manager 不出错", () => {
    expect(invalidated(() => addAgent(env.host, { id: "ag_u", dotId: null, status: "idle" }))).toEqual([chief]);
    expect(invalidated(() => addTurn(env.host, { id: "tu_u", agentId: "ag_u", ordinal: 1 }))).toEqual([chief]);
    expect(
      invalidated(() =>
        env.host.mutate((d) => {
          d.put("items", {
            id: "it_u",
            agentId: "ag_u",
            turnId: "tu_u",
            ordinal: 0,
            type: "assistant_message",
            status: "completed",
            nativeId: null,
            text: "好了",
            command: null,
            cwd: null,
            exitCode: null,
            outputTail: null,
            outputFile: null,
            files: null,
            requestId: null,
            createdAt: d.now,
            updatedAt: d.now,
            tool: null,
          });
        }),
      ),
    ).toEqual([chief]);
    expect(env.logger.lines.filter((l) => l.startsWith("error"))).toEqual([]);
    expect(env.host.internalErrors).toEqual([]);
  });

  test("专业 Dot 的 Agent、请求、信息搜集任务：它自己和总 Dot 都失效", () => {
    expect(invalidated(() => addAgent(env.host, { id: "ag_1", dotId: env.dotId }))).toEqual(sorted(env.dotId, chief));
    expect(invalidated(() => addTurn(env.host, { id: "tu_1", agentId: "ag_1", ordinal: 1 }))).toEqual(sorted(env.dotId, chief));
    expect(invalidated(() => env.host.run("dot.ask_user", { dotId: env.dotId, question: "选哪个？" }))).toEqual(sorted(env.dotId, chief));
    expect(invalidated(() => addInfoTask(env.host, { id: "info_1", dotId: env.dotId, status: "running" }))).toEqual(sorted(env.dotId, chief));
  });

  test("Dot 之间的消息、专业 Dot 的状态和会话：总 Dot 失效", () => {
    const mail = () =>
      env.host.mutate((d) => {
        d.put("dotMails", {
          id: "mail_1",
          fromDotId: env.dotId,
          toDotId: chief,
          kind: "help",
          workOrderId: null,
          replyToMailId: null,
          depth: 0,
          title: "求助",
          body: "帮我看看",
          decisionsNeeded: [],
          refs: { branches: [], commits: [], paths: [], agentIds: [] },
          forwardedReports: [],
          deliveryId: "dlv_1",
          createdAt: d.now,
        });
      });
    expect(invalidated(mail)).toContain(chief);
    expect(invalidated(() => env.host.mutate((d) => d.update("dots", env.dotId, { charter: "新职责" })))).toContain(chief);
    const sess = env.host.dot(env.dotId).currentSessionId!;
    expect(invalidated(() => env.host.mutate((d) => d.update("dotSessions", sess, { lastContextTokens: 1234 })))).toEqual([chief]);
  });

  test("新建专业 Dot：名册变了，总 Dot 失效", () => {
    let s2 = "";
    const ids = invalidated(() => {
      s2 = addDot(env.host, { name: "后端 Dot", toolsetVersion: null });
    });
    expect(s2).not.toBe("");
    expect(ids).toContain(chief);
  });

  test("引用链：原单变了，引用它的单的办理 Dot 也失效（最多 3 层）", () => {
    const s2 = addDot(env.host, { name: "后端 Dot", toolsetVersion: null });
    const s3 = addDot(env.host, { name: "测试 Dot 3", toolsetVersion: null });
    addWorkOrder(env.host, { id: "wo_o", dotId: s2, origin: "dot", issuerDotId: chief });
    addWorkOrder(env.host, { id: "wo_r", dotId: env.dotId, origin: "dot", issuerDotId: chief, basedOnWorkOrderId: "wo_o" });
    addWorkOrder(env.host, { id: "wo_rr", dotId: s3, origin: "dot", issuerDotId: chief, basedOnWorkOrderId: "wo_r" });
    expect(invalidated(() => updateWorkOrder(env.host, "wo_o", { result: "第一版" }))).toEqual(sorted(s2, env.dotId, s3, chief));
    // 引用它的单变了，原单的办理 Dot 不受影响。
    expect(invalidated(() => updateWorkOrder(env.host, "wo_rr", { progress: "p" }))).toEqual(sorted(s3, chief));
  });

  test("总 Dot 自己的会话和轮次不让它自己失效（免得每一轮都失效）", () => {
    const chiefTurn = () =>
      env.host.mutate((d) => {
        d.put("dotTurns", {
          id: "dturn_c",
          sessionId: "sess_c",
          dotId: chief,
          startedAt: d.now,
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
          purpose: "batch",
          costSource: null,
        });
      });
    expect(invalidated(chiefTurn)).toEqual([]);
  });

  test("重启后从数据库认出总 Dot", async () => {
    await env.restart();
    expect(invalidated(() => addAgent(env.host, { id: "ag_r", dotId: null }))).toEqual([chief]);
  });

  test("没有总 Dot 时照 M1：只让对应的专业 Dot 失效", async () => {
    const solo = await createDotEnv();
    try {
      spy.mockClear();
      addWorkOrder(solo.host, { id: "wo_s", dotId: solo.dotId });
      addAgent(solo.host, { id: "ag_s", dotId: null });
      expect([...new Set(spy.mock.contexts.map((rt) => (rt as DotRuntime).dotId))]).toEqual([solo.dotId]);
    } finally {
      await solo.manager.stop();
    }
  });

  test("noteChange 真的推进总 Dot 运行时的变化计数（D-140 的缓存按它判断）", () => {
    spy.mockRestore();
    const rt = (env.manager as unknown as { runtimes: Map<string, DotRuntime> }).runtimes.get(chief)!;
    const before = (rt as unknown as { changeSeq: number }).changeSeq;
    addAgent(env.host, { id: "ag_c", dotId: null });
    expect((rt as unknown as { changeSeq: number }).changeSeq).toBe(before + 1);
    spy = vi.spyOn(DotRuntime.prototype, "noteChange");
  });
});

describe("经过运行时的查询缓存（D-140、m2-spec 9.3）", () => {
  test("专业 Dot 查自己办理的单引用的原单：原单被别的 Dot 改了之后再查，返回全文而不是\"没有变化\"", async () => {
    spy.mockRestore();
    const s2 = addDot(env.host, { name: "后端 Dot", toolsetVersion: null });
    addWorkOrder(env.host, { id: "wo_o", dotId: s2, origin: "dot", issuerDotId: chief, status: "completed", result: "第一版" });
    addWorkOrder(env.host, { id: "wo_r", dotId: env.dotId, origin: "dot", issuerDotId: chief, basedOnWorkOrderId: "wo_o" });
    const toolUse = (id: string) =>
      fauxAssistantMessage([fauxToolCall("work_order_read", { workOrderId: "wo_o" }, { id })], { stopReason: "toolUse" });
    env.faux.setResponses([
      toolUse("a"),
      toolUse("b"),
      () => {
        // 两次查询之间，办理原单的 Dot 改了它（这里直接改读模型，代替 A 块的命令）。
        updateWorkOrder(env.host, "wo_o", { result: "第二版" });
        return toolUse("c");
      },
      fauxAssistantMessage("好"),
    ]);
    env.send("看看原单");
    await env.idle();
    const results = env.host
      .messages(env.sessionId())
      .filter((m) => !m.excluded && m.role === "toolResult")
      .map((m) => (m.message as { content: { text?: string }[] }).content.map((c) => c.text ?? "").join(""));
    expect(results).toHaveLength(3);
    expect(results[0]).toContain("结果：第一版");
    expect(results[1]).toBe(NO_CHANGE_TEXT);
    expect(results[2]).toContain("结果：第二版");
    spy = vi.spyOn(DotRuntime.prototype, "noteChange");
  });
});
