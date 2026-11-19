// SPDX-License-Identifier: GPL-3.0-or-later
// E1 块：DotRuntime 的状态板（m2-spec 3.3）、按身份换会话（3.4、3.6）、总 Dot 的查询工具转调、日花费加上信息搜集（3.7）。
// 假模型 + 假宿主，不调用真实模型。
import { afterEach, describe, expect, test } from "vitest";
import { fauxAssistantMessage, fauxToolCall, type AssistantMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import {
  ChiefDotTools,
  SpecialistDotTools,
  TOOLSET_VERSION,
  apiModelOf,
  dotToolJsonSchemasV1,
  type BoardSnapshot,
  type Command,
  type DotMessage,
} from "@opendots/contracts";
import { ROLE_LINE_RE } from "./prompt.ts";
import { toolCommand } from "./tools.ts";
import { createDotEnv, gated, Gate, type DotEnv } from "./testing/faux.ts";

const envs: DotEnv[] = [];
async function setup(opts?: Parameters<typeof createDotEnv>[0]): Promise<DotEnv> {
  const env = await createDotEnv(opts);
  envs.push(env);
  return env;
}

afterEach(async () => {
  for (const env of envs.splice(0)) {
    expect(env.host.internalErrors).toEqual([]);
    expect(env.host.doubleDeliveries).toEqual([]);
    expect(env.effectErrors).toEqual([]);
    await env.manager.stop();
  }
});

function text(m: unknown): string {
  const msg = m as { content: string | { type: string; text?: string }[] };
  if (typeof msg.content === "string") return msg.content;
  return msg.content.map((c) => c.text ?? "").join("");
}

function live(env: DotEnv, sessionId = env.sessionId()): DotMessage[] {
  return env.host.messages(sessionId).filter((m) => !m.excluded);
}

function userBatches(env: DotEnv, sessionId = env.sessionId()): DotMessage[] {
  return live(env, sessionId).filter((m) => m.role === "user");
}

/** 请求里声明的工具：pi 把系统提示词和工具集都写在 system 消息里（toolsAdded / toolsRemoved）。 */
function declaredTools(ctx: TranscriptContext): string[] {
  const names = new Map<string, true>();
  for (const m of ctx.messages as { role: string; toolsAdded?: { name: string }[]; toolsRemoved?: { name: string }[] }[]) {
    if (m.role !== "system") continue;
    for (const t of m.toolsRemoved ?? []) names.delete(t.name);
    for (const t of m.toolsAdded ?? []) names.set(t.name, true);
  }
  return [...names.keys()];
}

/** 命令被接受时取它的结果；被拒绝就让测试失败。 */
function resultOf<T>(out: ReturnType<DotEnv["host"]["run"]>): T {
  if (out.status !== "accepted") throw new Error(out.message);
  return out.result as T;
}

function toolUse(...calls: ReturnType<typeof fauxToolCall>[]): AssistantMessage {
  return fauxAssistantMessage(calls, { stopReason: "toolUse" });
}

function openOrder(env: DotEnv, title: string): string {
  return resultOf<{ workOrderId: string }>(env.host.run("work_order.open", { dotId: env.dotId, title, description: "", plan: [] })).workOrderId;
}

function spawn(env: DotEnv, title: string): string {
  const body = toolCommand("agent_spawn", env.dotId, { title, brief: "b", workspaceId: "ws_1", preset: "read_only" });
  return resultOf<{ agentId: string }>(env.host.run(body.type, body.payload)).agentId;
}

/** 一批消息里状态板那一项的种类；没有就是 null。 */
function extraKind(batch: string): string | null {
  return /source=platform kind=(status_update|status_board)>>/.exec(batch)?.[1] ?? null;
}

function appendBoards(env: DotEnv): (BoardSnapshot | undefined)[] {
  return env.host
    .commandsOf("dot.message.append")
    .filter((p) => p.outcome.status === "accepted" && !p.outcome.duplicate && p.cmd.body.payload.deliveryIds.length > 0)
    .map((p) => p.cmd.body.payload.board);
}

describe("会话开始：按身份生成系统提示词和工具集（m2-spec 3.4、3.6）", () => {
  test("专业 Dot 的第一个会话：系统提示词最后是完整状态板（没有内容也放），快照和 toolsetVersion 存进会话", async () => {
    const env = await setup();
    const sess = env.host.state.get("dotSessions", env.sessionId())!;
    expect(sess.toolsetVersion).toBe(TOOLSET_VERSION);
    expect(sess.tools.map((t) => t.name)).toEqual(Object.keys(SpecialistDotTools));
    expect(sess.board).toEqual({ at: expect.any(String), workOrders: {}, agents: {}, dots: {}, infoTasks: {}, requests: {} });
    const lastSection = sess.systemPrompt.slice(sess.systemPrompt.lastIndexOf("\n# "));
    expect(lastSection).toContain(`# 状态板（平台在 ${sess.board!.at} 生成）`);
    expect(lastSection).toContain("没有。");
    expect(ROLE_LINE_RE.exec(sess.systemPrompt)?.[1]).toBe(env.dotId);
  });

  test("总 Dot：工具集是总 Dot 那一份，没有 agent_spawn；系统提示词用总 Dot 的写法，名册里有专业 Dot", async () => {
    const env = await setup();
    const model = env.host.dot(env.dotId).model;
    const chiefId = resultOf<{ dotId: string }>(env.host.run("dot.create", { name: "总管", charter: "统筹", model, role: "chief" })).dotId;
    await env.host.waitFor((p) => p.cmd.body.type === "dot.session.rotated" && p.outcome.status === "accepted" && p.cmd.body.payload.dotId === chiefId);
    await env.manager.whenIdle(chiefId);
    const chief = env.host.dot(chiefId);
    const sess = env.host.state.get("dotSessions", chief.currentSessionId!)!;
    expect(sess.toolsetVersion).toBe(TOOLSET_VERSION);
    expect(sess.tools.map((t) => t.name)).toEqual(Object.keys(ChiefDotTools));
    expect(sess.tools.map((t) => t.name)).not.toContain("agent_spawn");
    expect(ROLE_LINE_RE.exec(sess.systemPrompt)?.[1]).toBe(chiefId);
    expect(sess.systemPrompt).toContain(`你是 OpenDots 的总 Dot「总管」（${chiefId}）。`);
    expect(sess.systemPrompt).toContain(`- ${env.dotId}「测试 Dot」：负责测试项目`);
    expect(sess.systemPrompt).toContain("## 你下发的任务单");
    expect(sess.board!.dots).toEqual({ [env.dotId]: { health: "ok" } });
  });

  test("总 Dot 的查询工具转调 read-tools.ts，不再一律\"没有工具\"", async () => {
    const env = await setup();
    const model = env.host.dot(env.dotId).model;
    const chiefId = resultOf<{ dotId: string }>(env.host.run("dot.create", { name: "总管", charter: "统筹", model, role: "chief" })).dotId;
    await env.host.waitFor((p) => p.cmd.body.type === "dot.session.rotated" && p.outcome.status === "accepted" && p.cmd.body.payload.dotId === chiefId);
    await env.manager.whenIdle(chiefId);
    env.faux.setResponses([toolUse(fauxToolCall("capabilities", {})), fauxAssistantMessage("看过了")]);
    env.host.run("dot.message.send", { dotId: chiefId, text: "看看有什么" });
    await env.manager.whenIdle(chiefId);
    const sid = env.host.dot(chiefId).currentSessionId!;
    const result = env.host.messages(sid).find((m) => m.role === "toolResult")!.message as { isError: boolean };
    expect(result.isError).toBe(false);
    expect(text(result)).not.toContain("没有工具");
  });
});

describe("状态更新随批（m2-spec 3.3）", () => {
  test("有变化时在这批的最后加一项 status_update；没有变化不加；状态变化本身不唤醒 Dot", async () => {
    const env = await setup();
    env.faux.setResponses([fauxAssistantMessage("一"), fauxAssistantMessage("二"), fauxAssistantMessage("三")]);
    env.send("第一条");
    await env.idle();
    expect(extraKind(text(userBatches(env)[0]!.message))).toBeNull();

    const wo = openOrder(env, "做登录页");
    await env.idle();
    // 不是投递，不单独唤醒。
    expect(env.faux.state.callCount).toBe(1);
    env.send("第二条");
    await env.idle();
    const second = text(userBatches(env)[1]!.message);
    const nonce = env.host.state.get("dotSessions", env.sessionId())!.nonce;
    expect(extraKind(second)).toBe("status_update");
    expect(second).toContain(`- 新任务单 ${wo} [working] 做登录页`);
    // 状态更新是最后一项，一批还是一条消息、一个信封。
    expect(second.lastIndexOf("<<od:")).toBe(second.indexOf(`<<od:${nonce}:end>>`));
    expect(second.indexOf("第二条")).toBeLessThan(second.indexOf("kind=status_update"));
    expect(second.split(`<<od:${nonce}:batch`).length).toBe(2);

    env.send("第三条");
    await env.idle();
    expect(extraKind(text(userBatches(env)[2]!.message))).toBeNull();
    // 基线存在带它的那条 DotMessage 上；没附状态更新的消息不带。
    const boards = appendBoards(env);
    expect(boards[0]).toBeUndefined();
    expect(boards[1]!.workOrders[wo]!.title).toBe("做登录页");
    expect(boards[2]).toBeUndefined();
    expect(userBatches(env).map((m) => m.board === null)).toEqual([true, false, true]);
    expect(env.manager.inspect(env.dotId)!.baseBoard).toEqual(boards[1]);
  });

  test("held 的平台通知不唤醒，随下一批送进去（m2-spec 第 12 节第 26 题）", async () => {
    const env = await setup();
    env.faux.setResponses([fauxAssistantMessage("看到了")]);
    const notice = env.host.deliver(env.dotId, { kind: "platform_notice", source: "platform", text: "名册变了", held: true });
    await env.idle();
    expect(env.faux.state.callCount).toBe(0);
    const d = env.send("现在怎么样");
    await env.idle();
    const appended = env.host.commandsOf("dot.message.append").filter((p) => p.cmd.body.payload.deliveryIds.length > 0);
    expect(appended.map((p) => p.cmd.body.payload.deliveryIds)).toEqual([[notice.id, d]]);
    expect(env.host.state.get("deliveries", notice.id)!.status).toBe("delivered");
  });
});

describe("状态板的基线（m2-spec 3.3、D-163）", () => {
  test("重启后第一批的状态更新相对于重启前最后送达的那一份", async () => {
    const env = await setup();
    env.faux.setResponses([fauxAssistantMessage("一"), fauxAssistantMessage("二")]);
    const wo = openOrder(env, "旧的变化");
    env.send("第一条");
    await env.idle();
    const before = appendBoards(env)[0]!;
    expect(before.workOrders[wo]).toBeDefined();

    await env.restart();
    await env.idle();
    expect(env.manager.inspect(env.dotId)!.baseBoard).toEqual(before);
    const ag = spawn(env, "新的变化");
    env.send("第二条");
    await env.idle();
    const second = text(userBatches(env)[1]!.message);
    expect(second).toContain(`- 新 Agent ${ag}`);
    expect(second).not.toContain(wo);
  });

  test("在途时（pi 已取走、还没落库）拼的新一批相对于在途那批；落库后 takenBoard 清掉", async () => {
    const env = await setup();
    env.faux.setResponses([fauxAssistantMessage("一"), fauxAssistantMessage("二")]);
    const wo = openOrder(env, "第一批的变化");
    const hold = env.host.hold((c) => c.body.type === "dot.message.append" && c.body.payload.deliveryIds.length > 0);
    env.send("第一条");
    const held = (await hold.reached) as Command & { body: { type: "dot.message.append"; payload: { board?: BoardSnapshot } } };
    const taken = held.body.payload.board!;
    expect(taken.workOrders[wo]).toBeDefined();
    const mid = env.manager.inspect(env.dotId)!;
    expect(mid.takenBoard).toEqual(taken);
    expect(mid.baseBoard).toEqual(env.host.state.get("dotSessions", env.sessionId())!.board);

    const ag = spawn(env, "第二批的变化");
    env.send("第二条");
    const queued = env.manager.inspect(env.dotId)!.queuedBoard!;
    expect(queued.agents[ag]).toBeDefined();
    hold.release();
    await env.idle();

    const second = text(userBatches(env)[1]!.message);
    expect(second).toContain(`- 新 Agent ${ag}`);
    expect(second).not.toContain(wo);
    const end = env.manager.inspect(env.dotId)!;
    expect(end.takenBoard).toBeNull();
    expect(end.queuedBoard).toBeNull();
    expect(end.baseBoard).toEqual(queued);
  });

  test("在队列里、被换掉的批次不推进基线：新的一批相对于在途那批或落库的基线比", async () => {
    const env = await setup();
    const gate = new Gate();
    env.faux.setResponses([gated(gate, fauxAssistantMessage("一")), fauxAssistantMessage("二")]);
    env.send("第一条");
    await gate.entered;
    const base = env.manager.inspect(env.dotId)!.baseBoard;

    const wo = openOrder(env, "变化 A");
    env.send("第二条");
    const q1 = env.manager.inspect(env.dotId)!.queuedBoard!;
    expect(q1.workOrders[wo]).toBeDefined();

    const ag = spawn(env, "变化 B");
    env.send("第三条");
    const q2 = env.manager.inspect(env.dotId)!.queuedBoard!;
    expect(q2).not.toBe(q1);
    // 被换掉的那批里的快照没有成为基线。
    expect(env.manager.inspect(env.dotId)!.baseBoard).toEqual(base);
    expect(env.manager.inspect(env.dotId)!.takenBoard).toBeNull();
    gate.open();
    await env.idle();

    const batches = userBatches(env);
    expect(batches).toHaveLength(2);
    const second = text(batches[1]!.message);
    // 相对于落库的基线比：A 和 B 都写着（如果按被换掉那批比，A 就漏了）。
    expect(second).toContain(`- 新任务单 ${wo}`);
    expect(second).toContain(`- 新 Agent ${ag}`);
    expect(second.split("kind=status_update").length).toBe(2);
    expect(env.manager.inspect(env.dotId)!.baseBoard).toEqual(q2);
  });

  test("新开会话后基线是新系统提示词里那一份", async () => {
    const env = await setup();
    env.faux.setResponses([fauxAssistantMessage("一"), fauxAssistantMessage("二")]);
    env.send("第一条");
    await env.idle();
    const oldSid = env.sessionId();
    const wo = openOrder(env, "换会话前开的单");
    env.host.run("dot.session.start_new", { dotId: env.dotId });
    await env.host.waitFor((p) => p.cmd.body.type === "dot.session.rotated" && p.outcome.status === "accepted" && p.cmd.body.payload.oldSessionId === oldSid);
    await env.idle();
    const sess = env.host.state.get("dotSessions", env.sessionId())!;
    expect(sess.board!.workOrders[wo]).toBeDefined();
    expect(sess.systemPrompt).toContain("换会话前开的单");
    expect(sess.systemPrompt).toContain("现状");
    expect(env.manager.inspect(env.dotId)!.baseBoard).toEqual(sess.board);
    env.send("新会话的第一条");
    await env.idle();
    expect(extraKind(text(userBatches(env)[0]!.message))).toBeNull();
  });

  test("M1 留下的会话：工具集和请求不变，第一批放完整状态板，之后照常只写变化", async () => {
    const env = await setup();
    const v1 = dotToolJsonSchemasV1().map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
    const sid = env.sessionId();
    env.host.mutate((d) => {
      const s = d.get("dotSessions", sid)!;
      d.put("dotSessions", { ...s, tools: v1, toolsetVersion: 1, board: null });
    });
    await env.restart();
    await env.idle();
    expect(env.manager.inspect(env.dotId)!.baseBoard).toBeNull();

    const contexts: TranscriptContext[] = [];
    const capture = (reply: AssistantMessage) => (ctx: TranscriptContext) => {
      contexts.push(structuredClone(ctx));
      return reply;
    };
    env.faux.setResponses([capture(fauxAssistantMessage("一")), capture(fauxAssistantMessage("二"))]);
    env.send("第一条");
    await env.idle();
    expect(declaredTools(contexts[0]!)).toEqual(v1.map((t) => t.name));
    const first = text(userBatches(env)[0]!.message);
    expect(extraKind(first)).toBe("status_board");
    expect(first).toContain("# 状态板（平台在 ");
    expect(appendBoards(env)[0]).toBeDefined();

    env.send("第二条");
    await env.idle();
    expect(extraKind(text(userBatches(env)[1]!.message))).toBeNull();
    expect(declaredTools(contexts[1]!)).toEqual(v1.map((t) => t.name));
  });
});

describe("前缀缓存（m2-spec 3.6，第 11 节第 5 项）", () => {
  test("每批带状态更新时，相邻两次模型请求：前一次的内容是后一次的前缀，逐字节相同", async () => {
    const env = await setup();
    // pi 把系统提示词和工具集写在请求开头的 system 消息里，所以整份请求就是 messages。
    const reqs: string[][] = [];
    const capture = (reply: AssistantMessage) => (ctx: TranscriptContext) => {
      reqs.push(ctx.messages.map((m) => JSON.stringify(m)));
      return reply;
    };
    env.faux.setResponses([
      capture(toolUse(fauxToolCall("capabilities", {}))),
      capture(fauxAssistantMessage("一")),
      capture(fauxAssistantMessage("二")),
      capture(toolUse(fauxToolCall("agent_list", {}))),
      capture(fauxAssistantMessage("三")),
      capture(fauxAssistantMessage("四")),
    ]);
    env.send("第一条");
    await env.idle();
    const wo = openOrder(env, "做登录页");
    env.send("第二条");
    await env.idle();
    spawn(env, "读代码");
    env.host.run("work_order.open", { dotId: env.dotId, title: "第二张单", description: "", plan: [] });
    env.send("第三条");
    await env.idle();
    env.send("第四条");
    await env.idle();

    expect(reqs).toHaveLength(6);
    const kinds = userBatches(env).map((m) => extraKind(text(m.message)));
    expect(kinds).toEqual([null, "status_update", "status_update", null]);
    expect(text(userBatches(env)[1]!.message)).toContain(wo);
    const sess = env.host.state.get("dotSessions", env.sessionId())!;
    const head = JSON.parse(reqs[0]![0]!) as { role: string; content: unknown; toolsAdded?: { name: string }[] };
    expect(head.role).toBe("system");
    expect(JSON.stringify(head.content)).toContain(JSON.stringify(sess.systemPrompt).slice(1, -1));
    expect(head.toolsAdded!.map((t) => t.name)).toEqual(sess.tools.map((t) => t.name));
    for (let i = 0; i + 1 < reqs.length; i++) {
      const a = reqs[i]!;
      const b = reqs[i + 1]!;
      expect(b.length).toBeGreaterThan(a.length);
      expect(b.slice(0, a.length)).toEqual(a);
    }
  });
});

describe("日花费加上信息搜集（m2-spec 3.7）", () => {
  function putInfo(env: DotEnv, id: string, startedAt: string | null, costUsd: number): void {
    env.host.mutate((d) => {
      d.put("infoTasks", {
        id,
        dotId: env.dotId,
        workOrderId: null,
        mode: "web",
        question: "查资料",
        scope: { roots: [], workspaceIds: [], paths: [] },
        status: "running",
        approvalRequestId: null,
        model: apiModelOf(env.host.dot(env.dotId)),
        limits: {
          maxModelRequests: 10,
          maxToolCalls: 10,
          maxPages: 5,
          maxCharsRead: 1000,
          maxInputTokens: 1000,
          maxCostUsd: null,
          timeoutMin: 10,
          resultMaxChars: 8000,
          fetchMaxBytes: 1000,
        },
        result: null,
        failure: null,
        usage: { modelRequests: 1, toolCalls: 0, pagesFetched: 0, charsRead: 0, inputTokens: 0, outputTokens: 0, costUsd },
        dedupeKey: null,
        stopRequestedBy: null,
        logFile: null,
        createdAt: d.now,
        updatedAt: d.now,
        startedAt,
        completedAt: null,
      });
    });
  }

  test("今天开始的信息搜集（在跑的也算）让日花费到了上限：不发请求，暂停", async () => {
    const env = await setup();
    env.host.setSettings((s) => ({ ...s, runaway: { ...s.runaway, dailyCostUsd: 0.5 } }));
    putInfo(env, "if_today", new Date(env.host.clock.nowMs()).toISOString(), 0.6);
    env.faux.setResponses([fauxAssistantMessage("不会发出")]);
    env.send("开始");
    await env.idle();
    expect(env.host.dot(env.dotId)).toMatchObject({ status: "paused", pauseReason: "daily_cost" });
    expect(env.faux.state.callCount).toBe(0);
  });

  test("别的日子开始的、还没开始的不算", async () => {
    const env = await setup();
    env.host.setSettings((s) => ({ ...s, runaway: { ...s.runaway, dailyCostUsd: 0.5 } }));
    putInfo(env, "if_old", new Date(env.host.clock.nowMs() - 3 * 86_400_000).toISOString(), 5);
    putInfo(env, "if_queued", null, 5);
    env.faux.setResponses([fauxAssistantMessage("照常回复")]);
    env.send("开始");
    await env.idle();
    expect(env.host.dot(env.dotId).status).toBe("idle");
    expect(env.faux.state.callCount).toBe(1);
  });
});
