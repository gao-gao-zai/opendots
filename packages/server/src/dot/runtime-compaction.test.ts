// SPDX-License-Identifier: GPL-3.0-or-later
// DotRuntime 的压缩（m3-spec 第 7 节，10.2 场景 75～85 在运行时这一层的部分）：假宿主 + 假模型。
// 假模型的用量读数换成平台自己的估算（estimateContextTokens），触发点、切点、新上下文的估算用的是同一套数。
import { afterEach, describe, expect, test, vi } from "vitest";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxToolCall,
  type AssistantMessage,
  type Message,
} from "@earendil-works/pi-ai";
import { TOOLSET_VERSION, ids, type DotMessage } from "@opendots/contracts";
import { COMPACTION_FAILED_RESUME_TEXT, FLUSH_TOOL_BLOCK_TEXT, SERIALIZED_REQUEST_NOTE } from "./runtime.ts";
import { estimateContextTokens } from "./stream.ts";
import { addInfoTask } from "./testing/e2-fixtures.ts";
import { createDotEnv, Gate, gated, type DotEnv, type DotEnvOptions } from "./testing/faux.ts";

interface Call {
  context: string;
  options: Record<string, unknown>;
  shadow: boolean;
}

interface Env extends DotEnv {
  calls: Call[];
  /** 下一次请求的读数改成这个数（静默超长用），用一次就清掉。 */
  nextReading: number | null;
  /** 每次请求记的花费（美元）。 */
  costPerRequest: number;
}

const envs: DotEnv[] = [];
afterEach(async () => {
  for (const env of envs.splice(0)) {
    await env.manager.stop();
    expect(env.host.internalErrors).toEqual([]);
    expect(env.host.doubleDeliveries).toEqual([]);
  }
});

/** 把内层发请求的函数包一层：记下每次请求的上下文和选项，把回复的读数换成平台的估算。 */
function recording(env: () => Env): StreamFn {
  return (model, context, options) => {
    const e = env();
    const { signal: _signal, ...rest } = (options ?? {}) as Record<string, unknown>;
    e.calls.push({ context: JSON.stringify(context), options: rest, shadow: rest.disableContinuation === true });
    const reading = e.nextReading ?? estimateContextTokens(context.messages as Message[]);
    e.nextReading = null;
    const cost = e.costPerRequest;
    const out = createAssistantMessageEventStream();
    void (async () => {
      const src = await e.streamSimple(model, context, options);
      const patch = (m: AssistantMessage) => {
        m.usage = {
          input: reading,
          output: 10,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: reading + 10,
          cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
        };
      };
      for await (const ev of src) {
        if (ev.type === "done") patch(ev.message);
        else if (ev.type === "error") patch(ev.error);
        out.push(ev);
      }
      const final = await src.result();
      patch(final);
      out.end(final);
    })();
    return out;
  };
}

async function setup(opts: DotEnvOptions = {}): Promise<Env> {
  let env: Env | null = null;
  const base = await createDotEnv({ ...opts, deps: { streamSimple: recording(() => env!), ...opts.deps } });
  env = Object.assign(base, { calls: [] as Call[], nextReading: null as number | null, costPerRequest: 0 });
  envs.push(env);
  // 保留的原文、带过去的原话都少一点，新上下文才明显比旧的小。
  env.host.setSettings((s) => ({ ...s, compaction: { ...s.compaction, keepRecentTokens: 200, userMessagesMaxChars: 200 } }));
  return env;
}

/** 触发点设在现在的读数之上 margin（m3-spec 7.1：触发点 = min(warnAbsoluteTokens, 窗口 × warnFraction)）。 */
function triggerAbove(env: Env, margin: number): number {
  const s = env.host.state.get("dotSessions", env.sessionId())!;
  const trigger = (s.lastContextTokens ?? 0) + margin;
  env.host.setSettings((x) => ({ ...x, usage: { ...x.usage, warnAbsoluteTokens: trigger } }));
  return trigger;
}

function text(m: unknown): string {
  const msg = m as { content: string | { type: string; text?: string }[] };
  if (typeof msg.content === "string") return msg.content;
  return msg.content.map((c) => (c.type === "text" ? c.text : c.type === "toolCall" ? `[call]` : "")).join("");
}

function rows(env: Env, sessionId: string): DotMessage[] {
  return env.host.messages(sessionId);
}

function live(env: Env, sessionId = env.sessionId()): DotMessage[] {
  return rows(env, sessionId).filter((m) => !m.excluded);
}

function compactions(env: Env) {
  return env.host.state.find("dotCompactions", { dotId: env.dotId }, { orderBy: "startedAt" });
}

function toolUse(...calls: ReturnType<typeof fauxToolCall>[]): AssistantMessage {
  return fauxAssistantMessage(calls, { stopReason: "toolUse" });
}

const memoryCall = (title: string) =>
  fauxToolCall("memory_create", { type: "fact", title, description: "一句话", body: "正文", reason: "压缩前存下" });

/** 摘要回复（按假模型的工厂写，顺便记下收到的上下文）。 */
const SUMMARY = "## Goal\n回答用户的问题\n\n## Progress\n### Done\n- 第一轮";

describe("到触发点自动压缩（场景 75）", () => {
  test("一轮结束时到触发点：存记忆（只放行记忆工具）→ 沿用前缀的摘要（请求和上一次正式请求逐字节一样）→ 新会话", async () => {
    const env = await setup();
    env.faux.setResponses([fauxAssistantMessage("第一轮")]);
    env.send("在吗");
    await env.idle();
    triggerAbove(env, 2000);
    const old = env.host.state.get("dotSessions", env.sessionId())!;
    env.faux.setResponses([
      fauxAssistantMessage("第二轮"),
      // 存记忆那一轮：记忆工具放行，别的挡回去
      toolUse(memoryCall("用户的偏好"), fauxToolCall("agent_list", {})),
      fauxAssistantMessage("存好了"),
      fauxAssistantMessage(SUMMARY),
    ]);
    env.send("长".repeat(5000));
    await env.idle();

    const [c] = compactions(env);
    expect(c).toMatchObject({ trigger: "threshold", resume: false, status: "completed", memoryFlush: "done", method: "in_prefix" });
    expect(env.host.commandsOf("dot.compact")[0]!.cmd.commandId).toBe(ids.dotCompactRequest(old.id, 3));
    // 存记忆那一轮
    const oldRows = rows(env, old.id);
    const flushMsg = oldRows.find((m) => m.ordinal === c!.flushFromOrdinal)!;
    expect(text(flushMsg.message)).toContain("kind=compaction_flush");
    expect(flushMsg.excluded).toBe(false);
    const results = oldRows.filter((m) => m.role === "toolResult").map((m) => text(m.message));
    expect(results.some((t) => t.includes(FLUSH_TOOL_BLOCK_TEXT))).toBe(true);
    expect(env.host.state.find("memories", { dotId: env.dotId }).map((m) => m.title)).toEqual(["用户的偏好"]);
    expect(env.host.commandsOf("memory.create")[0]!.cmd.commandId).toMatch(/^cmd:dot:/);
    // 轮次和花费
    const turns = env.host.state.find("dotTurns", { sessionId: old.id }, { orderBy: "startedAt" });
    expect(turns.map((t) => t.purpose)).toEqual(["batch", "batch", "memory_flush", "compaction_summary"]);
    expect(c!.turnIds).toEqual([turns[2]!.id, turns[3]!.id]);
    // 影子 Agent 的请求和回复记在旧会话末尾，excluded
    const tail = oldRows.slice(-2);
    expect(tail.map((m) => [m.role, m.excluded])).toEqual([
      ["user", true],
      ["assistant", true],
    ]);
    expect(text(tail[0]!.message)).toContain("kind=compaction_request");
    expect(text(tail[1]!.message)).toBe(SUMMARY);

    // 摘要请求和上一次正式请求（存记忆那一轮的最后一次）逐字节一样，只多末尾（上一次的回复和请求摘要那条）
    const shadowAt = env.calls.findIndex((x) => x.shadow);
    expect(shadowAt).toBeGreaterThan(0);
    const formal = env.calls[shadowAt - 1]!;
    const shadow = env.calls[shadowAt]!;
    const f = JSON.parse(formal.context) as { messages: unknown[] };
    const s = JSON.parse(shadow.context) as { messages: unknown[] };
    expect(JSON.stringify({ ...s, messages: s.messages.slice(0, f.messages.length) })).toBe(formal.context);
    expect(s.messages.slice(f.messages.length).map((m) => (m as { role: string }).role)).toEqual(["assistant", "user"]);
    const { disableContinuation, ...shadowOptions } = shadow.options;
    expect(disableContinuation).toBe(true);
    expect(JSON.stringify(shadowOptions)).toBe(JSON.stringify(formal.options));
    expect(formal.options).toMatchObject({ cacheRetention: "long", sessionId: old.id });

    // 新会话
    const sid = env.sessionId();
    expect(sid).toBe(c!.newSessionId);
    const ns = env.host.state.get("dotSessions", sid)!;
    expect(ns).toMatchObject({ nonce: old.nonce, parentSessionId: old.id, compactionId: c!.id, seedCount: 1, contextTokensEstimated: true, toolsetVersion: TOOLSET_VERSION });
    expect(env.host.state.get("dotSessions", old.id)!.status).toBe("ended");
    expect(ns.systemPrompt).toContain("用户的偏好");
    const msgs = live(env, sid);
    expect(text(msgs[0]!.message)).toContain("kind=compaction_summary");
    expect(text(msgs[0]!.message)).toContain("回答用户的问题");
    // 存记忆那一批、那一轮和影子消息都不复制
    expect(msgs.some((m) => text(m.message).includes("compaction_flush") || text(m.message).includes("存好了"))).toBe(false);
    expect(msgs.every((m) => m.board === null)).toBe(true);
    expect(c!.tokensAfter).toBe(ns.lastContextTokens);
    expect(c!.tokensAfter!).toBeLessThan(c!.tokensBefore);
    expect(env.host.dot(env.dotId)).toMatchObject({ status: "idle", compacting: false });
    // 不是 resume：新会话上没有再发请求
    expect(env.faux.state.callCount).toBe(5);
  });

  test("一轮中途到触发点：finishTurn 停在工具结果之后，压缩后在新会话上 continue() 接着做（场景 76）", async () => {
    const env = await setup();
    env.faux.setResponses([fauxAssistantMessage("第一轮")]);
    env.send("在吗");
    await env.idle();
    triggerAbove(env, 2000);
    const old = env.sessionId();
    env.faux.setResponses([
      toolUse(fauxToolCall("agent_list", {})),
      fauxAssistantMessage("没有要存的"),
      fauxAssistantMessage(SUMMARY),
      toolUse(fauxToolCall("agent_list", { status: "running" })),
      fauxAssistantMessage("做完了"),
    ]);
    env.send("长".repeat(5000));
    await env.idle();
    const [c] = compactions(env);
    expect(c).toMatchObject({ trigger: "threshold", resume: true, status: "completed", memoryFlush: "done" });
    const sid = env.sessionId();
    expect(sid).not.toBe(old);
    const msgs = live(env, sid);
    // 新会话：种子、保留的原文（以那次的工具结果结尾）、接着调的下一个工具、最后的回复
    const roles = msgs.map((m) => m.role);
    expect(roles.slice(-4)).toEqual(["toolResult", "assistant", "toolResult", "assistant"]);
    expect(text(msgs.at(-1)!.message)).toBe("做完了");
    expect(env.host.dot(env.dotId).status).toBe("idle");
  });
});

describe("压缩期间（场景 77）", () => {
  test("一轮正跑着时点现在压缩：这一轮跑完才开始；期间来的投递不进存记忆那一轮，换完会话后送进新会话；新开会话、再点压缩都是 409", async () => {
    const env = await setup();
    const gate = new Gate();
    env.faux.setResponses([gated(gate, fauxAssistantMessage("第一轮")), fauxAssistantMessage("没有要存的"), fauxAssistantMessage(SUMMARY), fauxAssistantMessage("收到第二条")]);
    env.send("第一条");
    await gate.entered;
    const old = env.sessionId();
    const r = env.host.run("dot.compact", { dotId: env.dotId, trigger: "manual" });
    expect(r.status).toBe("accepted");
    const second = env.send("第二条");
    expect(env.host.run("dot.session.start_new", { dotId: env.dotId })).toMatchObject({ status: "rejected", message: "正在压缩，等它做完再新开" });
    expect(env.host.run("dot.compact", { dotId: env.dotId, trigger: "manual" })).toMatchObject({ status: "rejected", message: "已经在压缩了" });
    gate.open();
    await env.idle();
    const [c] = compactions(env);
    expect(c).toMatchObject({ trigger: "manual", status: "completed", memoryFlush: "done" });
    const oldRows = rows(env, old);
    // 存记忆那一批只有平台通知，没有第二条
    expect(oldRows.some((m) => text(m.message).includes("第二条"))).toBe(false);
    const turns = env.host.state.find("dotTurns", { sessionId: old }, { orderBy: "startedAt" });
    expect(turns.map((t) => t.purpose)).toEqual(["batch", "memory_flush", "compaction_summary"]);
    // 第二条送进了新会话
    expect(env.host.state.get("deliveries", second)).toMatchObject({ status: "delivered", sessionId: env.sessionId() });
    expect(text(live(env).at(-1)!.message)).toBe("收到第二条");
  });

  test("你暂停：压缩照样做完、正式 Agent 中途没被拆；换完会话后仍是 paused、不唤醒", async () => {
    const env = await setup();
    env.faux.setResponses([fauxAssistantMessage("第一轮")]);
    env.send("第一条");
    await env.idle();
    const gate = new Gate();
    env.faux.setResponses([gated(gate, fauxAssistantMessage("没有要存的")), fauxAssistantMessage(SUMMARY), fauxAssistantMessage("不该发出")]);
    env.host.run("dot.compact", { dotId: env.dotId, trigger: "manual" });
    await gate.entered;
    const agent = env.manager.inspect(env.dotId)!.agent;
    env.host.run("dot.pause", { dotId: env.dotId });
    env.send("暂停期间的消息");
    await Promise.resolve();
    expect(env.manager.inspect(env.dotId)!.agent).toBe(agent);
    gate.open();
    await env.idle();
    const [c] = compactions(env);
    expect(c).toMatchObject({ status: "completed", memoryFlush: "done" });
    expect(env.host.dot(env.dotId)).toMatchObject({ status: "paused", compacting: false });
    expect(env.faux.state.callCount).toBe(3);
    expect(env.manager.inspect(env.dotId)!.agent).toBeNull();
  });
});

describe("摘要失败和退路（场景 80）", () => {
  test("沿用前缀的摘要调了工具：再试一次，再改用序列化的办法（cacheRetention none）成功", async () => {
    const env = await setup();
    env.faux.setResponses([fauxAssistantMessage("第一轮")]);
    env.send("在吗");
    await env.idle();
    env.faux.setResponses([
      fauxAssistantMessage("没有要存的"),
      toolUse(fauxToolCall("agent_list", {})),
      toolUse(fauxToolCall("agent_list", {})),
      fauxAssistantMessage(SUMMARY),
    ]);
    env.host.run("dot.compact", { dotId: env.dotId, trigger: "manual" });
    await env.idle();
    const [c] = compactions(env);
    expect(c).toMatchObject({ error: null, status: "completed", method: "serialized" });
    const shadows = env.calls.filter((x) => x.shadow);
    expect(shadows).toHaveLength(2);
    // 第二次的提示词末尾多一句
    expect(shadows[1]!.context).toContain("不要调用任何工具");
    const serialized = env.calls.at(-1)!;
    expect(serialized.options).toMatchObject({ cacheRetention: "none" });
    const oldRows = rows(env, c!.sessionId);
    expect(oldRows.some((m) => m.excluded && text(m.message) === SERIALIZED_REQUEST_NOTE)).toBe(true);
  });

  test("三次都失败：compaction_failed 通知、Dot 在旧会话上继续、没进 error；下一次追加的序号正确；自动失败到上限后不再自动压缩", async () => {
    const env = await setup();
    env.host.setSettings((s) => ({ ...s, compaction: { ...s.compaction, autoFailuresMax: 1 } }));
    env.faux.setResponses([fauxAssistantMessage("第一轮")]);
    env.send("在吗");
    await env.idle();
    triggerAbove(env, 2000);
    const old = env.sessionId();
    const bad = () => toolUse(fauxToolCall("agent_list", {}));
    env.faux.setResponses([fauxAssistantMessage("第二轮"), fauxAssistantMessage("没有要存的"), bad(), bad(), bad()]);
    env.send("长".repeat(5000));
    await env.idle();
    const [c] = compactions(env);
    expect(c).toMatchObject({ status: "failed", error: "摘要请求调用了工具" });
    expect(env.host.state.find("notifications", { kind: "compaction_failed" })).toHaveLength(1);
    expect(env.sessionId()).toBe(old);
    expect(env.host.dot(env.dotId)).toMatchObject({ status: "idle", compacting: false });
    expect(env.host.state.get("dotSessions", old)!.compactFailures).toBe(1);
    // 旧会话的上下文没有多出摘要请求；下一批照常
    env.faux.setResponses([fauxAssistantMessage("第三轮")]);
    env.send("第三条");
    await env.idle();
    expect(text(live(env).at(-1)!.message)).toBe("第三轮");
    expect(live(env).some((m) => text(m.message).includes("compaction_request"))).toBe(false);
    expect(env.logger.lines.filter((l) => l.includes("落库被拒绝"))).toEqual([]);
    // 失败到了上限：到触发点也不再自动压缩
    expect(compactions(env)).toHaveLength(1);
    expect(env.host.commandsOf("dot.compact").filter((p) => p.outcome.status === "rejected").length).toBeGreaterThan(0);
  });
});

describe("紧急压缩（场景 81、82）", () => {
  test("静默超长（带工具调用）：回复照常保留，finishTurn 停下，紧急压缩，换会话后接着做", async () => {
    const env = await setup({ model: { contextWindow: 60_000 } });
    env.faux.setResponses([fauxAssistantMessage("第一轮")]);
    env.send("在吗");
    await env.idle();
    const old = env.sessionId();
    env.faux.setResponses([toolUse(fauxToolCall("agent_list", {})), fauxAssistantMessage(SUMMARY), fauxAssistantMessage("接着做完了")]);
    // 这一次请求的读数超过窗口（供应商没报错）
    env.nextReading = 70_000;
    env.send("第二条");
    await env.idle();
    const [c] = compactions(env);
    expect(c).toMatchObject({ error: null, trigger: "emergency", resume: true, status: "completed", memoryFlush: "skipped", method: "serialized" });
    // 那条回复保留在旧会话里
    expect(rows(env, old).some((m) => m.role === "assistant" && !m.excluded && text(m.message) === "[call]")).toBe(true);
    expect(text(live(env).at(-1)!.message)).toBe("接着做完了");
    expect(env.host.dot(env.dotId).status).toBe("idle");
  });

  test("静默超长（停止原因 stop）：回复保留，紧急压缩，不接着做", async () => {
    const env = await setup({ model: { contextWindow: 60_000 } });
    env.faux.setResponses([fauxAssistantMessage("第一轮")]);
    env.send("在吗");
    await env.idle();
    const old = env.sessionId();
    env.faux.setResponses([fauxAssistantMessage("第二轮"), fauxAssistantMessage(SUMMARY), fauxAssistantMessage("不该发出")]);
    env.nextReading = 70_000;
    env.send("第二条");
    await env.idle();
    const [c] = compactions(env);
    expect(c).toMatchObject({ trigger: "emergency", resume: false, status: "completed", method: "serialized" });
    expect(rows(env, old).some((m) => m.role === "assistant" && !m.excluded && text(m.message) === "第二轮")).toBe(true);
    expect(env.faux.state.callCount).toBe(3);
    expect(env.host.dot(env.dotId).status).toBe("idle");
  });

  test("预算 ≤ 0 的窗口直接 context_full，通知里写原因；新开会话后恢复", async () => {
    const env = await setup({ model: { contextWindow: 20_000 } });
    // 给摘要留的输出空间几乎占满窗口：预算 ≤ 0
    env.host.setSettings((s) => ({ ...s, compaction: { ...s.compaction, reserveTokens: 18_000 } }));
    env.faux.setResponses([fauxAssistantMessage("第一轮")]);
    env.send("在吗");
    await env.idle();
    env.faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long: 21000 tokens > 20000 maximum" })]);
    env.send("第二条");
    await env.idle();
    const [c] = compactions(env);
    expect(c).toMatchObject({ trigger: "emergency", status: "failed" });
    expect(c!.error).toContain("放不下摘要请求");
    expect(env.host.dot(env.dotId).status).toBe("context_full");
    expect(env.host.state.find("notifications", { kind: "context_full" })).toHaveLength(1);
    env.faux.setResponses([fauxAssistantMessage("新会话")]);
    env.host.run("dot.session.start_new", { dotId: env.dotId });
    env.send("第三条");
    await env.idle();
    expect(env.host.dot(env.dotId).status).toBe("idle");
    expect(text(live(env).at(-1)!.message)).toBe("新会话");
  });
});

describe("重启（场景 83）", () => {
  test("摘要时重启：重跑 dot.compact 接着做完，换会话只生效一次；重启时不自动续跑", async () => {
    const env = await setup();
    env.faux.setResponses([fauxAssistantMessage("第一轮")]);
    env.send("在吗");
    await env.idle();
    const gate = new Gate();
    env.faux.setResponses([fauxAssistantMessage("没有要存的"), gated(gate, fauxAssistantMessage("不会用到"))]);
    const r = env.host.run("dot.compact", { dotId: env.dotId, trigger: "manual" });
    const id = (r.status === "accepted" && (r.result as { compactionId: string }).compactionId) as string;
    await gate.entered;
    expect(env.host.state.get("dotCompactions", id)!.status).toBe("summarizing");
    const m = await env.restart();
    gate.open();
    env.faux.setResponses([fauxAssistantMessage(SUMMARY)]);
    // 执行器重启后重跑没做完的 dot.compact（这里没有执行器，直接调）
    await m.compact(env.dotId, id);
    await env.idle();
    expect(env.host.state.get("dotCompactions", id)).toMatchObject({ status: "completed", memoryFlush: "done" });
    expect(env.host.commandsOf("dot.session.compacted").filter((p) => p.outcome.status === "accepted")).toHaveLength(1);
    expect(env.host.dot(env.dotId)).toMatchObject({ status: "idle", compacting: false });
  });

  test("存记忆时重启：不重做存记忆（cut_short），旧会话以工具结果结尾也不自动续跑", async () => {
    const env = await setup();
    env.faux.setResponses([fauxAssistantMessage("第一轮")]);
    env.send("在吗");
    await env.idle();
    const gate = new Gate();
    env.faux.setResponses([toolUse(memoryCall("一条")), gated(gate, fauxAssistantMessage("不会用到"))]);
    const r = env.host.run("dot.compact", { dotId: env.dotId, trigger: "manual" });
    const id = (r.status === "accepted" && (r.result as { compactionId: string }).compactionId) as string;
    await gate.entered;
    const old = env.sessionId();
    const before = env.faux.state.callCount;
    const m = await env.restart();
    gate.open();
    await env.idle();
    // 重启后对齐：重建、补结果，但不续跑
    expect(env.faux.state.callCount).toBe(before);
    env.faux.setResponses([fauxAssistantMessage(SUMMARY)]);
    await m.compact(env.dotId, id);
    await env.idle();
    const c = env.host.state.get("dotCompactions", id)!;
    expect(c).toMatchObject({ status: "completed", memoryFlush: "cut_short" });
    expect(env.host.state.find("memories", { dotId: env.dotId })).toHaveLength(1);
    expect(env.sessionId()).not.toBe(old);
  });
});

describe("花费（场景 84）和第 2 版工具集（场景 85）", () => {
  test("存记忆那一轮和摘要的花费记在旧会话的轮次上，汇总到 DotCompaction；压缩期间不因每批的请求上限暂停", async () => {
    const env = await setup();
    env.costPerRequest = 0.01;
    env.host.setSettings((s) => ({ ...s, runaway: { ...s.runaway, modelRequestsPerBatch: 1 } }));
    env.faux.setResponses([fauxAssistantMessage("第一轮")]);
    env.send("在吗");
    await env.idle();
    env.faux.setResponses([toolUse(memoryCall("一条")), fauxAssistantMessage("存好了"), fauxAssistantMessage(SUMMARY)]);
    env.host.run("dot.compact", { dotId: env.dotId, trigger: "manual" });
    await env.idle();
    const [c] = compactions(env);
    expect(c).toMatchObject({ status: "completed", memoryFlush: "done" });
    expect(c!.costUsd).toBeCloseTo(0.03, 6);
    const turns = env.host.state.find("dotTurns", { sessionId: c!.sessionId }, { orderBy: "startedAt" });
    expect(turns.map((t) => [t.purpose, t.modelRequests])).toEqual([
      ["batch", 1],
      ["memory_flush", 2],
      ["compaction_summary", 1],
    ]);
    expect(env.host.dot(env.dotId).status).toBe("idle");
  });

  test("第 2 版工具集的会话：跳过存记忆，新会话是当前版本", async () => {
    const env = await setup();
    env.faux.setResponses([fauxAssistantMessage("第一轮")]);
    env.send("在吗");
    await env.idle();
    const sid = env.sessionId();
    env.host.mutate((d) => {
      d.put("dotSessions", { ...d.get("dotSessions", sid)!, toolsetVersion: 2 });
    });
    env.faux.setResponses([fauxAssistantMessage(SUMMARY)]);
    env.host.run("dot.compact", { dotId: env.dotId, trigger: "manual" });
    await env.idle();
    const [c] = compactions(env);
    expect(c).toMatchObject({ status: "completed", memoryFlush: "skipped" });
    expect(env.host.state.get("dotSessions", env.sessionId())!.toolsetVersion).toBe(TOOLSET_VERSION);
  });
});

describe("手动压缩时还在跑的那一轮（审查修正）", () => {
  test("照常受失控保护：每批的请求上限到了就自动暂停，存记忆那一轮截停，压缩做完后仍是 paused", async () => {
    const env = await setup();
    env.host.setSettings((s) => ({ ...s, runaway: { ...s.runaway, modelRequestsPerBatch: 3 } }));
    const gate = new Gate();
    const call = () => toolUse(fauxToolCall("agent_list", {}));
    env.faux.setResponses([gated(gate, call()), call(), call(), fauxAssistantMessage(SUMMARY), call(), call()]);
    env.send("第一条");
    await gate.entered;
    const old = env.sessionId();
    expect(env.host.run("dot.compact", { dotId: env.dotId, trigger: "manual" }).status).toBe("accepted");
    gate.open();
    await env.idle();
    const [c] = compactions(env);
    expect(c).toMatchObject({ status: "completed", memoryFlush: "cut_short" });
    expect(env.host.dot(env.dotId)).toMatchObject({ status: "paused", pauseReason: "runaway_model_requests", compacting: false });
    const turns = env.host.state.find("dotTurns", { sessionId: old }, { orderBy: "startedAt" });
    expect(turns.map((t) => [t.purpose, t.modelRequests])).toEqual([
      ["batch", 3],
      ["compaction_summary", 1],
    ]);
    // 第 4 次请求被挡下，接着就是摘要请求
    expect(env.faux.state.callCount).toBe(4);
  });

  test("你暂停：正在跑的那一轮中止（压缩期间不拆 Agent），存记忆那一轮截停；恢复后在新会话上接着回复那条没回复的输入", async () => {
    const env = await setup();
    const gate = new Gate();
    env.faux.setResponses([gated(gate, toolUse(fauxToolCall("agent_list", {}))), fauxAssistantMessage(SUMMARY), fauxAssistantMessage("收到第一条")]);
    const first = env.send("第一条");
    await gate.entered;
    const old = env.sessionId();
    env.host.run("dot.compact", { dotId: env.dotId, trigger: "manual" });
    env.host.run("dot.pause", { dotId: env.dotId });
    await env.idle();
    expect(gate.aborted).toBe(true);
    const [c] = compactions(env);
    expect(c).toMatchObject({ status: "completed", memoryFlush: "cut_short" });
    expect(env.host.dot(env.dotId)).toMatchObject({ status: "paused", pauseReason: "user", compacting: false });
    const turns = env.host.state.find("dotTurns", { sessionId: old }, { orderBy: "startedAt" });
    expect(turns.map((t) => [t.purpose, t.modelRequests, t.errorKind])).toEqual([
      ["batch", 1, "aborted"],
      ["compaction_summary", 1, null],
    ]);
    expect(env.faux.state.callCount).toBe(2);
    // 新会话保留了那条没有回复的输入：恢复后接着回复它
    expect(c!.cutOrdinal).not.toBeNull();
    env.host.run("dot.resume", { dotId: env.dotId });
    await env.idle();
    expect(env.faux.state.callCount).toBe(3);
    expect(text(live(env).at(-1)!.message)).toBe("收到第一条");
    expect(env.host.state.get("deliveries", first)).toMatchObject({ status: "delivered", sessionId: old });
  });

  test("退避重试中点现在压缩：不再重试，那一轮记 aborted，存记忆那一轮另开一轮；新会话上接着回复那条输入", async () => {
    const env = await setup();
    env.faux.setResponses([fauxAssistantMessage("第一轮")]);
    env.send("在吗");
    await env.idle();
    const old = env.sessionId();
    env.faux.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable: overloaded" }),
      fauxAssistantMessage("没有要存的"),
      fauxAssistantMessage(SUMMARY),
      fauxAssistantMessage("收到第二条"),
    ]);
    const second = env.send("第二条");
    await env.timers.nextTimer();
    env.host.run("dot.compact", { dotId: env.dotId, trigger: "manual" });
    await env.idle();
    expect(env.timers.size).toBe(0);
    const [c] = compactions(env);
    expect(c).toMatchObject({ status: "completed", memoryFlush: "done" });
    const turns = env.host.state.find("dotTurns", { sessionId: old }, { orderBy: "startedAt" });
    expect(turns.map((t) => [t.purpose, t.modelRequests, t.errorKind])).toEqual([
      ["batch", 1, null],
      ["batch", 1, "aborted"],
      ["memory_flush", 1, null],
      ["compaction_summary", 1, null],
    ]);
    expect(c!.turnIds).toEqual([turns[2]!.id, turns[3]!.id]);
    expect(env.sessionId()).not.toBe(old);
    expect(text(live(env).at(-1)!.message)).toBe("收到第二条");
    expect(env.host.state.get("deliveries", second)).toMatchObject({ status: "delivered", sessionId: old });
    expect(env.host.dot(env.dotId)).toMatchObject({ status: "idle", compacting: false });
    expect(env.faux.state.callCount).toBe(5);
  });

  test("已经塞进插话队列的那一批：命令一提交就拿回来，不进旧会话，换完会话后送进新会话", async () => {
    const env = await setup();
    const gate = new Gate();
    env.faux.setResponses([
      gated(gate, toolUse(fauxToolCall("agent_list", {}))),
      fauxAssistantMessage("第一轮做完"),
      fauxAssistantMessage("没有要存的"),
      fauxAssistantMessage(SUMMARY),
      fauxAssistantMessage("收到第二条"),
    ]);
    env.send("第一条");
    await gate.entered;
    const old = env.sessionId();
    const second = env.send("第二条");
    expect(env.manager.inspect(env.dotId)!.queuedDeliveryIds).toEqual([second]);
    env.host.run("dot.compact", { dotId: env.dotId, trigger: "manual" });
    await vi.waitFor(() => expect(env.manager.inspect(env.dotId)!.queuedDeliveryIds).toBeNull());
    gate.open();
    await env.idle();
    expect(rows(env, old).some((m) => text(m.message).includes("第二条"))).toBe(false);
    expect(env.host.state.get("deliveries", second)).toMatchObject({ status: "delivered", sessionId: env.sessionId() });
    expect(env.sessionId()).not.toBe(old);
    expect(text(live(env).at(-1)!.message)).toBe("收到第二条");
  });

  test("执行器关停（signal 中止）时不再等这一轮跑完：马上抛错，之后重跑照常做完", async () => {
    const env = await setup();
    const dispatch = env.host.onEffect!;
    // 不让测试环境自动执行 dot.compact，这里自己带 signal 调
    env.host.onEffect = (e) => {
      if (e.type !== "dot.compact") dispatch(e);
    };
    const gate = new Gate();
    env.faux.setResponses([gated(gate, fauxAssistantMessage("第一轮")), fauxAssistantMessage("没有要存的"), fauxAssistantMessage(SUMMARY)]);
    env.send("第一条");
    await gate.entered;
    const r = env.host.run("dot.compact", { dotId: env.dotId, trigger: "manual" });
    const id = (r.status === "accepted" && (r.result as { compactionId: string }).compactionId) as string;
    const ac = new AbortController();
    const running = env.manager.compact(env.dotId, id, ac.signal);
    ac.abort();
    await expect(running).rejects.toThrow("DotRuntime 已经停止");
    expect(gate.aborted).toBe(false);
    expect(env.host.state.get("dotCompactions", id)!.status).toBe("saving_memory");
    gate.open();
    await env.manager.compact(env.dotId, id);
    await env.idle();
    expect(env.host.state.get("dotCompactions", id)).toMatchObject({ status: "completed", memoryFlush: "done" });
  });
});

describe("要接着做的压缩失败（审查修正）", () => {
  test("存记忆那一轮之后失败：追加一条平台通知，在旧会话上接着做被打断的事", async () => {
    const env = await setup();
    env.host.setSettings((s) => ({ ...s, compaction: { ...s.compaction, autoFailuresMax: 1 } }));
    env.faux.setResponses([fauxAssistantMessage("第一轮")]);
    env.send("在吗");
    await env.idle();
    triggerAbove(env, 2000);
    const old = env.sessionId();
    const bad = () => toolUse(fauxToolCall("agent_list", {}));
    env.faux.setResponses([toolUse(fauxToolCall("agent_list", {})), fauxAssistantMessage("没有要存的"), bad(), bad(), bad(), fauxAssistantMessage("接着做完了")]);
    env.send("长".repeat(5000));
    await env.idle();
    const [c] = compactions(env);
    expect(c).toMatchObject({ status: "failed", resume: true, error: "摘要请求调用了工具" });
    expect(env.sessionId()).toBe(old);
    const msgs = live(env);
    expect(text(msgs.at(-2)!.message)).toContain(COMPACTION_FAILED_RESUME_TEXT);
    expect(text(msgs.at(-2)!.message)).toContain("kind=compaction");
    // 不是投递
    const notice = env.host.commandsOf("dot.message.append").find((x) => x.cmd.commandId === ids.dotMessageAppend(old, msgs.at(-2)!.ordinal))!;
    expect((notice.cmd.body.payload as { deliveryIds: string[] }).deliveryIds).toEqual([]);
    expect(text(msgs.at(-1)!.message)).toBe("接着做完了");
    // 第一轮、这一批、存记忆、三次摘要、接着做
    expect(env.faux.state.callCount).toBe(7);
    expect(env.host.dot(env.dotId)).toMatchObject({ status: "idle", compacting: false });
    expect(env.logger.lines.filter((l) => l.includes("落库被拒绝"))).toEqual([]);
  });

  test("存记忆那一轮被截停、以记忆工具的结果结尾：同样追加通知，不接着存记忆的对话", async () => {
    const env = await setup();
    env.host.setSettings((s) => ({ ...s, compaction: { ...s.compaction, autoFailuresMax: 1, flushMaxModelRequests: 1 } }));
    env.faux.setResponses([fauxAssistantMessage("第一轮")]);
    env.send("在吗");
    await env.idle();
    triggerAbove(env, 2000);
    const bad = () => toolUse(fauxToolCall("agent_list", {}));
    env.faux.setResponses([toolUse(fauxToolCall("agent_list", {})), toolUse(memoryCall("一条")), bad(), bad(), bad(), fauxAssistantMessage("接着做完了")]);
    env.send("长".repeat(5000));
    await env.idle();
    const [c] = compactions(env);
    expect(c).toMatchObject({ status: "failed", resume: true, memoryFlush: "cut_short" });
    const msgs = live(env);
    expect(msgs.at(-3)!.role).toBe("toolResult");
    expect(text(msgs.at(-2)!.message)).toContain(COMPACTION_FAILED_RESUME_TEXT);
    expect(text(msgs.at(-1)!.message)).toBe("接着做完了");
    expect(env.host.dot(env.dotId)).toMatchObject({ status: "idle", compacting: false });
  });
});

describe("整体审查的修正（races、restart、cost）", () => {
  test("races-1：退避重试中点现在压缩、一条原文都不保留：那条没回复的输入带进新会话，接着回复它", async () => {
    const env = await setup();
    env.host.setSettings((s) => ({ ...s, compaction: { ...s.compaction, keepRecentTokens: 0 } }));
    env.faux.setResponses([fauxAssistantMessage("第一轮")]);
    env.send("在吗");
    await env.idle();
    const old = env.sessionId();
    env.faux.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable: overloaded" }),
      fauxAssistantMessage("没有要存的"),
      fauxAssistantMessage(SUMMARY),
      fauxAssistantMessage("收到第二条"),
    ]);
    env.send("第二条");
    await env.timers.nextTimer();
    env.host.run("dot.compact", { dotId: env.dotId, trigger: "manual" });
    await env.idle();
    const [c] = compactions(env);
    expect(c).toMatchObject({ status: "completed", memoryFlush: "done" });
    expect(c!.cutOrdinal).not.toBeNull();
    expect(env.sessionId()).not.toBe(old);
    const msgs = live(env);
    // 种子合进了那条输入（一条用户消息）；不是紧急压缩，没有紧急压缩的那句话
    expect(text(msgs[0]!.message)).toContain("第二条");
    expect(text(msgs[0]!.message)).not.toContain("紧急压缩");
    expect(text(msgs.at(-1)!.message)).toBe("收到第二条");
    expect(env.faux.state.callCount).toBe(5);
    expect(env.host.dot(env.dotId)).toMatchObject({ status: "idle", compacting: false });
  });

  test("races-1：手动压缩时你暂停了正在跑的一轮、那条输入大到带上就到触发点：不带原文，恢复后照样接着回复它", async () => {
    const env = await setup();
    env.faux.setResponses([fauxAssistantMessage("第一轮")]);
    env.send("在吗");
    await env.idle();
    const gate = new Gate();
    env.faux.setResponses([gated(gate, fauxAssistantMessage("不会用到")), fauxAssistantMessage(SUMMARY), fauxAssistantMessage("收到长消息")]);
    env.send("长".repeat(5000));
    await gate.entered;
    triggerAbove(env, 2000);
    env.host.run("dot.compact", { dotId: env.dotId, trigger: "manual" });
    env.host.run("dot.pause", { dotId: env.dotId });
    await env.idle();
    expect(gate.aborted).toBe(true);
    const [c] = compactions(env);
    expect(c).toMatchObject({ status: "completed", memoryFlush: "cut_short" });
    // 带上它就到触发点：照平常选原文（一条都不保留），新会话只有种子
    expect(c!.cutOrdinal).toBeNull();
    expect(c!.tokensAfter!).toBeLessThan(env.host.state.settings().usage.warnAbsoluteTokens);
    expect(env.host.dot(env.dotId)).toMatchObject({ status: "paused", compacting: false });
    expect(live(env)).toHaveLength(1);
    env.host.run("dot.resume", { dotId: env.dotId });
    await env.idle();
    // 那条输入已经标为送达，没有回复：接着做，不等下一条投递
    expect(text(live(env).at(-1)!.message)).toBe("收到长消息");
    expect(env.faux.state.callCount).toBe(4);
  });

  test("races-1：连同保留的原文会到触发点：只把那条没回复的输入带进新会话，接着回复它", async () => {
    const env = await setup();
    env.host.setSettings((s) => ({ ...s, compaction: { ...s.compaction, keepRecentTokens: 20_000 } }));
    env.faux.setResponses([fauxAssistantMessage("第一轮")]);
    env.send("中".repeat(1500));
    await env.idle();
    // 触发点只比现在高一点：保留的原文（第一轮）加上种子就到，只带这条输入到不了
    triggerAbove(env, 50);
    const old = env.sessionId();
    env.faux.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable: overloaded" }),
      fauxAssistantMessage("没有要存的"),
      fauxAssistantMessage(SUMMARY),
      fauxAssistantMessage("收到第二条"),
    ]);
    env.send("第二条");
    await env.timers.nextTimer();
    env.host.run("dot.compact", { dotId: env.dotId, trigger: "manual" });
    await env.idle();
    const [c] = compactions(env);
    expect(c).toMatchObject({ status: "completed" });
    const input = rows(env, old).find((m) => m.role === "user" && text(m.message).includes("第二条"))!;
    expect(c!.cutOrdinal).toBe(input.ordinal);
    const msgs = live(env);
    expect(msgs.some((m) => text(m.message).includes("中".repeat(1500)))).toBe(false);
    expect(text(msgs[0]!.message)).toContain("第二条");
    expect(text(msgs.at(-1)!.message)).toBe("收到第二条");
    expect(env.faux.state.callCount).toBe(5);
  });

  test("races-2：退避重试中点现在压缩、存记忆之后失败：追加平台通知，在旧会话上回复那条输入", async () => {
    const env = await setup();
    env.faux.setResponses([fauxAssistantMessage("第一轮")]);
    env.send("在吗");
    await env.idle();
    const old = env.sessionId();
    const bad = () => toolUse(fauxToolCall("agent_list", {}));
    env.faux.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable: overloaded" }),
      fauxAssistantMessage("没有要存的"),
      bad(),
      bad(),
      bad(),
      fauxAssistantMessage("收到第二条"),
    ]);
    env.send("第二条");
    await env.timers.nextTimer();
    env.host.run("dot.compact", { dotId: env.dotId, trigger: "manual" });
    await env.idle();
    const [c] = compactions(env);
    expect(c).toMatchObject({ status: "failed", resume: false });
    expect(env.sessionId()).toBe(old);
    const msgs = live(env);
    expect(text(msgs.at(-2)!.message)).toContain(COMPACTION_FAILED_RESUME_TEXT);
    expect(text(msgs.at(-1)!.message)).toBe("收到第二条");
    expect(env.faux.state.callCount).toBe(7);
    expect(env.host.dot(env.dotId)).toMatchObject({ status: "idle", compacting: false });
  });

  test("races-3：压缩期间信息搜集花到了日花费上限：压缩结束后补查，暂停并通知", async () => {
    const env = await setup();
    env.host.setSettings((s) => ({ ...s, runaway: { ...s.runaway, dailyCostUsd: 1 } }));
    env.faux.setResponses([fauxAssistantMessage("第一轮")]);
    env.send("在吗");
    await env.idle();
    const sid = env.sessionId();
    env.host.mutate((d) => {
      d.put("dotSessions", { ...d.get("dotSessions", sid)!, toolsetVersion: 2 });
    });
    const startedAt = new Date(env.host.clock.nowMs()).toISOString();
    const usage = (costUsd: number) => ({ modelRequests: 1, toolCalls: 0, pagesFetched: 0, charsRead: 0, inputTokens: 0, outputTokens: 0, costUsd });
    addInfoTask(env.host, { id: "it_run", dotId: env.dotId, status: "running", completedAt: null, startedAt, usage: usage(0.1) });
    addInfoTask(env.host, { id: "it_q", dotId: env.dotId, status: "queued", completedAt: null, startedAt: null, usage: usage(0) });
    await env.idle();
    const gate = new Gate();
    env.faux.setResponses([gated(gate, fauxAssistantMessage(SUMMARY))]);
    env.host.run("dot.compact", { dotId: env.dotId, trigger: "manual" });
    await gate.entered;
    env.host.mutate((d) => d.update("infoTasks", "it_run", { status: "completed", completedAt: startedAt, usage: usage(1.5) }));
    await Promise.resolve();
    gate.open();
    await env.idle();
    await env.idle();
    expect(compactions(env)[0]).toMatchObject({ status: "completed" });
    expect(env.host.dot(env.dotId)).toMatchObject({ status: "paused", pauseReason: "daily_cost", compacting: false });
    expect(env.host.state.get("infoTasks", "it_q")!.status).toBe("queued");
  });

  test("restart-resume-notice-lost：要接着做的压缩失败、通知还没追加就崩溃：重启后补上通知并接着做", async () => {
    const env = await setup();
    env.host.setSettings((s) => ({ ...s, compaction: { ...s.compaction, autoFailuresMax: 1 } }));
    env.faux.setResponses([fauxAssistantMessage("第一轮")]);
    env.send("在吗");
    await env.idle();
    triggerAbove(env, 2000);
    const old = env.sessionId();
    const bad = () => toolUse(fauxToolCall("agent_list", {}));
    env.faux.setResponses([toolUse(fauxToolCall("agent_list", {})), fauxAssistantMessage("没有要存的"), bad(), bad(), bad()]);
    const hold = env.host.hold((cmd) => cmd.body.type === "dot.message.append" && JSON.stringify(cmd.body.payload).includes(COMPACTION_FAILED_RESUME_TEXT));
    env.send("长".repeat(5000));
    await hold.reached;
    expect(compactions(env)[0]).toMatchObject({ status: "failed", resume: true });
    env.faux.setResponses([fauxAssistantMessage("接着做完了")]);
    await env.restart();
    hold.release();
    await env.idle();
    expect(env.sessionId()).toBe(old);
    const msgs = live(env);
    expect(text(msgs.at(-2)!.message)).toContain(COMPACTION_FAILED_RESUME_TEXT);
    expect(text(msgs.at(-1)!.message)).toBe("接着做完了");
    // 再对齐一次也不重复追加
    await env.manager.wake(env.dotId);
    await env.idle();
    expect(live(env).filter((m) => text(m.message).includes(COMPACTION_FAILED_RESUME_TEXT))).toHaveLength(1);
  });

  test("restart-resume-notice-lost：dot.compact 动作失败、由决策函数记失败（结果处理）：同样补上通知并接着做", async () => {
    const env = await setup();
    env.host.setSettings((s) => ({ ...s, compaction: { ...s.compaction, autoFailuresMax: 1 } }));
    env.faux.setResponses([fauxAssistantMessage("第一轮")]);
    env.send("在吗");
    await env.idle();
    triggerAbove(env, 2000);
    const old = env.sessionId();
    const bad = () => toolUse(fauxToolCall("agent_list", {}));
    env.faux.setResponses([toolUse(fauxToolCall("agent_list", {})), fauxAssistantMessage("没有要存的"), bad(), bad(), bad(), fauxAssistantMessage("接着做完了")]);
    // runtime 自己记失败被拒：动作抛错（执行器之后由结果处理记失败）
    env.host.rejectNext((cmd) => cmd.body.type === "dot.compaction.fail", "internal", "数据库忙");
    env.send("长".repeat(5000));
    await env.idle();
    const [c] = compactions(env);
    expect(c).toMatchObject({ status: "summarizing" });
    expect(env.effectErrors.length).toBeGreaterThan(0);
    expect(env.host.run("dot.compaction.fail", { compactionId: c!.id, error: "压缩动作失败：数据库忙", toContextFull: false }, "runtime").status).toBe("accepted");
    await env.idle();
    expect(env.sessionId()).toBe(old);
    const msgs = live(env);
    expect(text(msgs.at(-2)!.message)).toContain(COMPACTION_FAILED_RESUME_TEXT);
    expect(text(msgs.at(-1)!.message)).toBe("接着做完了");
    expect(env.host.dot(env.dotId)).toMatchObject({ status: "idle", compacting: false });
  });

  test("restart-emergency-coveredfrom-lost：紧急压缩在换会话时重启：种子照样写摘要覆盖的起点", async () => {
    const env = await setup({ model: { contextWindow: 60_000 } });
    env.faux.setResponses([fauxAssistantMessage("第一轮")]);
    env.send("在吗");
    await env.idle();
    env.faux.setResponses([toolUse(fauxToolCall("agent_list", {})), fauxAssistantMessage(SUMMARY)]);
    env.nextReading = 70_000;
    const hold = env.host.hold((cmd) => cmd.body.type === "dot.session.compacted");
    env.send("第二条");
    await hold.reached;
    const [c] = compactions(env);
    expect(c).toMatchObject({ trigger: "emergency", status: "swapping" });
    env.faux.setResponses([fauxAssistantMessage("接着做完了")]);
    const m = await env.restart();
    hold.release();
    await m.compact(env.dotId, c!.id);
    await env.idle();
    expect(env.host.state.get("dotCompactions", c!.id)).toMatchObject({ status: "completed" });
    const seed = text(live(env)[0]!.message);
    expect(seed).toContain("摘要只覆盖了从");
    expect(seed).not.toContain("摘要没有覆盖新的原文");
  });

  test("cost-1：要接着做的压缩之后，这一批的请求计数接着算，不清零", async () => {
    const env = await setup();
    env.host.setSettings((s) => ({ ...s, runaway: { ...s.runaway, modelRequestsPerBatch: 2 } }));
    env.faux.setResponses([fauxAssistantMessage("第一轮")]);
    env.send("在吗");
    await env.idle();
    triggerAbove(env, 2000);
    env.faux.setResponses([
      toolUse(fauxToolCall("agent_list", {})),
      fauxAssistantMessage("没有要存的"),
      fauxAssistantMessage(SUMMARY),
      toolUse(fauxToolCall("agent_list", { status: "running" })),
      toolUse(fauxToolCall("agent_list", {})),
      fauxAssistantMessage("不该发出"),
    ]);
    env.send("长".repeat(5000));
    await env.idle();
    const [c] = compactions(env);
    expect(c).toMatchObject({ trigger: "threshold", resume: true, status: "completed" });
    expect(env.host.dot(env.dotId)).toMatchObject({ status: "paused", pauseReason: "runaway_model_requests" });
    // 第一轮、这一批的第 1 次、存记忆、摘要、新会话上的第 2 次；第 3 次被挡下
    expect(env.faux.state.callCount).toBe(5);
  });

  test("cost-2：紧急压缩出来的新会话第一次请求就静默超长：不再紧急压缩，进 context_full（一次输入只试一次）", async () => {
    const env = await setup({ model: { contextWindow: 60_000 } });
    env.faux.setResponses([fauxAssistantMessage("第一轮")]);
    env.send("在吗");
    await env.idle();
    // 摘要请求的回复工厂里设下一次的读数：换会话后第一次正式请求也超过窗口
    const again = () => {
      env.nextReading = 70_000;
      return fauxAssistantMessage(SUMMARY);
    };
    env.faux.setResponses([toolUse(fauxToolCall("agent_list", {})), again, toolUse(fauxToolCall("agent_list", {})), again, fauxAssistantMessage("不该发出")]);
    env.nextReading = 70_000;
    env.send("第二条");
    await env.idle();
    expect(compactions(env)).toHaveLength(1);
    expect(env.host.dot(env.dotId)).toMatchObject({ status: "context_full", compacting: false });
    expect(env.host.state.find("notifications", { kind: "context_full" })).toHaveLength(1);
    expect(env.faux.state.callCount).toBe(4);
  });
});

describe("整体审查之后的修正（早先失败的存记忆、只有种子的新会话）", () => {
  const bad = () => toolUse(fauxToolCall("agent_list", {}));

  /** "在吗"答完以后手动压缩一次：存记忆那一请求出错（截停），摘要三次都失败，压缩失败、不接着做。 */
  async function failedFlushFirst(env: Env): Promise<void> {
    env.faux.setResponses([fauxAssistantMessage("第一轮")]);
    env.send("在吗");
    await env.idle();
    env.faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable: overloaded" }), bad(), bad(), bad()]);
    env.host.run("dot.compact", { dotId: env.dotId, trigger: "manual" });
    await env.idle();
    expect(compactions(env)[0]).toMatchObject({ status: "failed", resume: false, memoryFlush: "cut_short" });
    expect(env.faux.state.callCount).toBe(5);
  }

  test("早先失败的压缩被截停的存记忆不算没回复的输入：再压缩一次成功，新会话只有种子，不多发请求", async () => {
    const env = await setup();
    env.host.setSettings((s) => ({ ...s, compaction: { ...s.compaction, keepRecentTokens: 0 } }));
    await failedFlushFirst(env);
    env.faux.setResponses([fauxAssistantMessage("没有要存的"), fauxAssistantMessage(SUMMARY), fauxAssistantMessage("不该发出")]);
    env.host.run("dot.compact", { dotId: env.dotId, trigger: "manual" });
    await env.idle();
    const c = compactions(env)[1]!;
    expect(c).toMatchObject({ status: "completed", cutOrdinal: null });
    expect(live(env)).toHaveLength(1);
    expect(text(live(env)[0]!.message)).not.toContain("这一轮只能用记忆工具");
    expect(env.faux.state.callCount).toBe(7);
  });

  test("早先失败的压缩被截停的存记忆不算没回复的输入：再压缩一次也失败，不追加通知、不接着做", async () => {
    const env = await setup();
    await failedFlushFirst(env);
    const old = env.sessionId();
    env.faux.setResponses([fauxAssistantMessage("没有要存的"), bad(), bad(), bad(), fauxAssistantMessage("不该发出")]);
    env.host.run("dot.compact", { dotId: env.dotId, trigger: "manual" });
    await env.idle();
    expect(compactions(env)[1]).toMatchObject({ status: "failed", resume: false });
    expect(env.sessionId()).toBe(old);
    expect(live(env).some((m) => text(m.message).includes(COMPACTION_FAILED_RESUME_TEXT))).toBe(false);
    expect(env.faux.state.callCount).toBe(9);
  });

  test("以失败的压缩被截停的存记忆结尾：暂停再恢复（重建）不 continue()", async () => {
    const env = await setup();
    await failedFlushFirst(env);
    env.faux.setResponses([fauxAssistantMessage("不该发出")]);
    env.host.run("dot.pause", { dotId: env.dotId });
    await env.idle();
    env.host.run("dot.resume", { dotId: env.dotId });
    await env.idle();
    expect(env.faux.state.callCount).toBe(5);
    // 下一条投递照常回复
    env.send("还在吗");
    await env.idle();
    expect(text(live(env).at(-1)!.message)).toBe("不该发出");
    expect(env.faux.state.callCount).toBe(6);
  });

  /** 手动压缩、一条原文都不保留：新会话只有种子，不 continue()。 */
  async function seedOnly(env: Env): Promise<void> {
    env.host.setSettings((s) => ({ ...s, compaction: { ...s.compaction, keepRecentTokens: 0 } }));
    env.faux.setResponses([fauxAssistantMessage("第一轮")]);
    env.send("在吗");
    await env.idle();
    env.faux.setResponses([fauxAssistantMessage("没有要存的"), fauxAssistantMessage(SUMMARY)]);
    env.host.run("dot.compact", { dotId: env.dotId, trigger: "manual" });
    await env.idle();
    expect(compactions(env)[0]).toMatchObject({ status: "completed", cutOrdinal: null });
    expect(live(env)).toHaveLength(1);
    expect(env.faux.state.callCount).toBe(3);
  }

  test("只有种子的新会话收到投递、第一个请求时你暂停了：恢复后接着回复它", async () => {
    const env = await setup();
    await seedOnly(env);
    const gate = new Gate();
    env.faux.setResponses([gated(gate, fauxAssistantMessage("不会用到")), fauxAssistantMessage("收到Y")]);
    env.send("Y消息");
    await gate.entered;
    env.host.run("dot.pause", { dotId: env.dotId });
    await env.idle();
    expect(gate.aborted).toBe(true);
    env.host.run("dot.resume", { dotId: env.dotId });
    await env.idle();
    expect(text(live(env).at(-1)!.message)).toBe("收到Y");
    expect(env.faux.state.callCount).toBe(5);
  });

  test("只有种子的新会话收到投递、第一个请求时重启：重启后接着回复它", async () => {
    const env = await setup();
    await seedOnly(env);
    const gate = new Gate();
    env.faux.setResponses([gated(gate, fauxAssistantMessage("不会用到"))]);
    env.send("Y消息");
    await gate.entered;
    env.faux.setResponses([fauxAssistantMessage("收到Y")]);
    await env.restart();
    await env.idle();
    expect(text(live(env).at(-1)!.message)).toBe("收到Y");
  });
});
