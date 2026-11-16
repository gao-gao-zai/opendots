// SPDX-License-Identifier: GPL-3.0-or-later
// DotRuntime 的场景测试（m1-spec 9.4）：pi 的假模型 + 假宿主，按脚本给出文字和工具调用，延迟由闸门控制。
import { afterEach, describe, expect, test } from "vitest";
import { fauxAssistantMessage, fauxToolCall, type AssistantMessage, type Message } from "@earendil-works/pi-ai";
import { ids, type DotMessage } from "@opendots/contracts";
import { PURGE_ABORT_TEXT, PURGE_TOOL_TEXT, RESTART_TOOL_TEXT } from "./runtime.ts";
import { NO_CHANGE_TEXT, formatCommandResult } from "./tools.ts";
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

function batchAppends(env: DotEnv): string[][] {
  return env.host
    .commandsOf("dot.message.append")
    .filter((p) => p.outcome.status === "accepted" && !p.outcome.duplicate && p.cmd.body.payload.deliveryIds.length > 0)
    .map((p) => p.cmd.body.payload.deliveryIds);
}

function liveMessages(env: DotEnv, sessionId = env.sessionId()): DotMessage[] {
  return env.host.messages(sessionId).filter((m) => !m.excluded);
}

function toolUse(...calls: ReturnType<typeof fauxToolCall>[]): AssistantMessage {
  return fauxAssistantMessage(calls, { stopReason: "toolUse" });
}

describe("投递和抽水（3.2）", () => {
  test("运行中先后到达的两条投递拼成一条消息", async () => {
    const env = await setup();
    const gate = new Gate();
    const contexts: Message[][] = [];
    env.faux.setResponses([
      gated(gate, fauxAssistantMessage("收到第一条")),
      (ctx) => {
        contexts.push(ctx.messages);
        return fauxAssistantMessage("后两条也看到了");
      },
    ]);
    const d1 = env.send("第一条");
    await gate.entered;
    const d2 = env.send("第二条");
    const d3 = env.send("第三条");
    gate.open();
    await env.idle();

    expect(batchAppends(env)).toEqual([[d1], [d2, d3]]);
    expect(env.faux.state.callCount).toBe(2);
    const msgs = liveMessages(env);
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    const batch = text(msgs[2]!.message);
    expect(batch).toContain("第二条");
    expect(batch).toContain("第三条");
    // 一条消息、一个信封。
    const nonce = env.host.state.get("dotSessions", env.sessionId())!.nonce;
    expect(batch.split(`<<od:${nonce}:batch`).length).toBe(2);
    expect(text(contexts[0]!.at(-1))).toBe(batch);
    for (const id of [d1, d2, d3]) expect(env.host.state.get("deliveries", id)!.status).toBe("delivered");
    expect(env.host.dot(env.dotId).status).toBe("idle");
  });

  test("pi 已取走那一批、还没发出 message_end 时到达的投递只送一次（D-163）", async () => {
    const env = await setup();
    env.faux.setResponses([fauxAssistantMessage("一"), fauxAssistantMessage("二")]);
    const agent = env.manager.inspect(env.dotId)!.agent!;
    let d2 = "";
    // 在第一批的 message_start 和 message_end 之间插进一条新投递。
    agent.subscribe((e) => {
      if (!d2 && e.type === "message_start" && e.message.role === "user") {
        d2 = env.send("插进来的");
        // pi 已经把第一批取出队列：它在途，新到的投递单独成一批排进队列。
        expect(env.manager.inspect(env.dotId)).toMatchObject({ inFlight: [d1], queuedDeliveryIds: [d2] });
      }
    });
    const d1 = env.send("第一条");
    await env.idle();

    expect(batchAppends(env)).toEqual([[d1], [d2]]);
    expect(env.host.state.get("deliveries", d1)!.status).toBe("delivered");
    expect(env.host.state.get("deliveries", d2)!.status).toBe("delivered");
    const users = liveMessages(env).filter((m) => m.role === "user").map((m) => text(m.message));
    expect(users).toHaveLength(2);
    expect(users[0]).toContain("第一条");
    expect(users[0]).not.toContain("插进来的");
    expect(users[1]).toContain("插进来的");
  });

  test("落库命令还没提交完时到达的投递不重复拼", async () => {
    const env = await setup();
    env.faux.setResponses([fauxAssistantMessage("一"), fauxAssistantMessage("二")]);
    const hold = env.host.hold((c) => c.body.type === "dot.message.append" && c.body.payload.deliveryIds.length > 0);
    const d1 = env.send("第一条");
    await hold.reached;
    const d2 = env.send("第二条");
    hold.release();
    await env.idle();
    expect(batchAppends(env)).toEqual([[d1], [d2]]);
  });

  test("只有 held 的中间消息不唤醒，下一批里一起送进去", async () => {
    const env = await setup();
    env.faux.setResponses([fauxAssistantMessage("看到了")]);
    const interim = env.host.deliver(env.dotId, { kind: "interim", source: "agent", text: "进行到一半", held: true, attrs: { agent: "ag_x" } });
    await env.idle();
    expect(env.faux.state.callCount).toBe(0);
    const d = env.send("现在怎么样");
    await env.idle();
    expect(batchAppends(env)).toEqual([[interim.id, d]]);
    expect(text(liveMessages(env)[0]!.message)).toContain("source=agent kind=interim agent=ag_x");
  });
});

describe("工具调用（3.6）", () => {
  test("命令编号稳定，同一编号再提交返回回执里的结果", async () => {
    const env = await setup();
    env.faux.setResponses([
      toolUse(
        fauxToolCall("agent_spawn", { title: "读代码", brief: "读一遍交摘要", workspaceId: "ws_1", preset: "read_only" }, { id: "c1" }),
        fauxToolCall("ask_user", { question: "要不要合并？" }, { id: "c2" }),
      ),
      fauxAssistantMessage("派好了"),
    ]);
    env.send("去读代码");
    await env.idle();
    const sid = env.sessionId();
    const [spawn] = env.host.commandsOf("agent.spawn");
    const [ask] = env.host.commandsOf("dot.ask_user");
    // 第 0 条是那一批投递，第 1 条是带工具调用的 assistant 消息。
    expect(spawn!.cmd.commandId).toBe(ids.dotToolCommand(sid, 1, 0));
    expect(ask!.cmd.commandId).toBe(ids.dotToolCommand(sid, 1, 1));
    expect(spawn!.cmd.actor).toBe("dot");
    expect(spawn!.cmd.body.payload).toMatchObject({ dotId: env.dotId, workspaceId: "ws_1", preset: "read_only", network: false, workOrderId: null });
    const results = liveMessages(env).filter((m) => m.role === "toolResult");
    expect(text(results[0]!.message)).toBe(formatCommandResult(spawn!.outcome.status === "accepted" ? spawn!.outcome.result : null));
    expect(text(results[1]!.message)).toContain("requestId");

    const again = await env.host.submit(spawn!.cmd);
    expect(again).toMatchObject({ status: "accepted", duplicate: true });
    expect(again.status === "accepted" && again.result).toEqual(spawn!.outcome.status === "accepted" && spawn!.outcome.result);
    expect(env.host.state.find("agents", { dotId: env.dotId })).toHaveLength(1);
  });

  test("命令被拒绝时工具结果是错误，Dot 能看到原因", async () => {
    const env = await setup();
    env.host.rejectNext((c) => c.body.type === "agent.stop", "not_found", "Agent ag_nope 不存在");
    env.faux.setResponses([toolUse(fauxToolCall("agent_stop", { agentId: "ag_nope" })), fauxAssistantMessage("好")]);
    env.send("停掉它");
    await env.idle();
    const r = liveMessages(env).find((m) => m.role === "toolResult")!.message as { isError: boolean };
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("ag_nope 不存在");
  });

  test("这一批里重复查询、又没有新事件时返回\"没有变化\"（D-140）", async () => {
    const env = await setup();
    env.faux.setResponses([
      toolUse(fauxToolCall("agent_list", {}, { id: "a" })),
      toolUse(fauxToolCall("agent_list", {}, { id: "b" })),
      () => {
        // 两次查询之间有了新事件：不算"没有变化"。
        env.host.run("work_order.open", { dotId: env.dotId, title: "新任务单" });
        return toolUse(fauxToolCall("agent_list", {}, { id: "c" }));
      },
      fauxAssistantMessage("好"),
    ]);
    env.send("看看");
    await env.idle();
    const results = liveMessages(env).filter((m) => m.role === "toolResult").map((m) => text(m.message));
    expect(results[0]).toBe("没有符合条件的 Agent。");
    expect(results[1]).toBe(NO_CHANGE_TEXT);
    expect(results[2]).toBe("没有符合条件的 Agent。");
  });
});

describe("重启恢复（3.10）", () => {
  test("缺的工具结果按回执补上，没有回执的补\"平台重启\"", async () => {
    const env = await setup();
    env.faux.setResponses([
      toolUse(
        fauxToolCall("agent_spawn", { title: "改 bug", brief: "修好", workspaceId: "ws_1", preset: "workspace_write" }, { id: "s" }),
        fauxToolCall("capabilities", {}, { id: "q" }),
      ),
    ]);
    // 两个工具都执行了，但第一条工具结果落库前"崩溃"。
    const hold = env.host.hold((c) => c.body.type === "dot.message.append" && c.body.payload.role === "toolResult");
    env.send("去改");
    await hold.reached;
    const sid = env.sessionId();
    const spawnReceipt = env.host.store.receipt(ids.dotToolCommand(sid, 1, 0));
    expect(spawnReceipt?.status).toBe("accepted");

    env.faux.setResponses([fauxAssistantMessage("接着来")]);
    const m2 = await env.restart();
    await m2.whenIdle(env.dotId);

    const msgs = liveMessages(env);
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "toolResult", "assistant"]);
    const [r0, r1] = [msgs[2]!.message as { isError: boolean }, msgs[3]!.message as { isError: boolean }];
    expect(text(r0)).toBe(formatCommandResult(spawnReceipt!.result));
    expect(r0.isError).toBe(false);
    expect(text(r1)).toBe(RESTART_TOOL_TEXT);
    expect(r1.isError).toBe(true);
    // 没有重复派活；最后一条是工具结果，所以不等新投递直接续跑（D-144）。
    expect(env.host.state.find("agents", { dotId: env.dotId })).toHaveLength(1);
    expect(text(msgs[4]!.message)).toBe("接着来");
    expect(env.host.dot(env.dotId).status).toBe("idle");
  });

  test("重启时没送达的投递重新入队，最后一条是用户消息时直接续跑", async () => {
    const env = await setup();
    const gate = new Gate();
    env.faux.setResponses([gated(gate, fauxAssistantMessage("不会落库"))]);
    env.send("第一条");
    await gate.entered;
    // 请求在途时"崩溃"：用户消息已经落库，回答没有。
    env.faux.setResponses([fauxAssistantMessage("重启后回答")]);
    const pending = env.host.state.get("deliveries", env.host.state.find("deliveries", { dotId: env.dotId })[0]!.id)!;
    expect(pending.status).toBe("delivered");
    const later = env.host.run("dot.message.send", { dotId: env.dotId, text: "重启前又来一条" });
    expect(later.status).toBe("accepted");
    const m2 = await env.restart();
    gate.open();
    await m2.whenIdle(env.dotId);
    const msgs = liveMessages(env);
    expect(msgs.map((m) => m.role)).toEqual(["user", "user", "assistant"]);
    expect(text(msgs[1]!.message)).toContain("重启前又来一条");
    expect(text(msgs[2]!.message)).toBe("重启后回答");
  });
});

const LEAK = "ghp_leakedTOKEN_abcdef123456";
const PLACEHOLDER = "‹secret:leaked›";

/**
 * 模拟清除泄露内容对数据库的改写（真的改写在 secrets/purge.ts）：Dot 的消息和投递里的泄露值原地换成占位符。
 * 和真的一样只改读模型，不追加事件，也不推给订阅方。
 */
function rewriteHost(env: DotEnv): void {
  const scrub = <T>(row: T): T | null => {
    const json = JSON.stringify(row);
    return json.includes(LEAK) ? (JSON.parse(json.split(LEAK).join(PLACEHOLDER)) as T) : null;
  };
  for (const m of env.host.state.find("dotMessages", {})) {
    const after = scrub(m);
    if (after) env.host.state.applyEvent({ type: "dot.message.appended", payload: after });
  }
  for (const dl of env.host.state.find("deliveries", {})) {
    const after = scrub(dl);
    if (after) env.host.state.applyEvent({ type: "delivery.updated", payload: after });
  }
}

/** 发布一条 leak.purged；commandId 是它所属的 secret.purge_leak 命令（不给就是不经 purgeLeak 来的）。 */
function purgedEvent(env: DotEnv, commandId: string | null = null): void {
  env.host.mutate((d) => d.emit({ type: "leak.purged", payload: { secretNames: [], valueCount: 1, rewrittenEvents: 1, rewrittenFiles: 0 } }), commandId);
}

const PURGE_CMD = "cmd:purge:1";

describe("清除泄露内容（D-134 第 5 点）", () => {
  test("运行中：中止这次运行，按改写后的消息重建，下一次请求里没有泄露值，没送进去的投递照样送一次", async () => {
    const env = await setup();
    const gate = new Gate();
    const contexts: Message[][] = [];
    env.faux.setResponses([
      fauxAssistantMessage(`记下了 ${LEAK}`),
      gated(gate, fauxAssistantMessage("不会落库")),
      (ctx) => {
        contexts.push(ctx.messages);
        return fauxAssistantMessage("接着来");
      },
    ]);
    env.send(`密钥是 ${LEAK}`);
    await env.idle();
    env.send("第二条");
    await gate.entered;
    const before = env.manager.inspect(env.dotId)!.agent!;
    expect(JSON.stringify(before.state.messages)).toContain(LEAK);

    // 请求在途时清除；中止后又来一条投递，停下期间不拼进去，重建后送。
    await env.manager.purgeLeak(PURGE_CMD, () => {
      expect(env.manager.inspect(env.dotId)!.agent).toBeNull();
      env.send("清除中又来一条");
      rewriteHost(env);
    });
    gate.open();
    await env.idle();

    expect(gate.aborted).toBe(true);
    // 内存里的上下文是新建的，不含泄露值；发给模型的那次请求里也没有。
    const after = env.manager.inspect(env.dotId)!.agent!;
    expect(after).not.toBe(before);
    expect(JSON.stringify(after.state.messages)).not.toContain(LEAK);
    expect(contexts).toHaveLength(1);
    expect(JSON.stringify(contexts[0])).not.toContain(LEAK);
    expect(JSON.stringify(contexts[0])).toContain(PLACEHOLDER);
    expect(text(contexts[0]!.at(-1))).toContain("清除中又来一条");
    // 被中止的那一轮记成 aborted，Dot 照常回到 idle。
    const turns = env.host.commandsOf("dot.turn.record").map((p) => p.cmd.body.payload).filter((t) => t.phase === "end");
    expect(turns.some((t) => t.errorKind === "aborted" && t.errorMessage === PURGE_ABORT_TEXT)).toBe(true);
    const msgs = liveMessages(env);
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant", "user", "user", "assistant"]);
    expect(text(msgs[4]!.message)).toBe("接着来");
    for (const d of env.host.state.find("deliveries", { dotId: env.dotId })) expect(d.status).toBe("delivered");
    expect(env.host.dot(env.dotId).status).toBe("idle");

    // 随后到达的同一命令的 leak.purged 不再重建一遍。
    purgedEvent(env, PURGE_CMD);
    await env.idle();
    expect(env.manager.inspect(env.dotId)!.agent).toBe(after);
  });

  test("工具调用中途清除：已经提交的命令按回执补结果，不重复执行；没执行的补清除的说法", async () => {
    const env = await setup();
    env.faux.setResponses([
      toolUse(
        fauxToolCall("agent_spawn", { title: `用 ${LEAK}`, brief: "修好", workspaceId: "ws_1", preset: "workspace_write" }, { id: "s" }),
        fauxToolCall("capabilities", {}, { id: "q" }),
      ),
    ]);
    // 工具命令提交到一半时开始清除：清除要等它提交完。
    const hold = env.host.hold((c) => c.body.type === "agent.spawn");
    env.send("去改");
    await hold.reached;
    const contexts: Message[][] = [];
    env.faux.setResponses([
      (ctx) => {
        contexts.push(ctx.messages);
        return fauxAssistantMessage("接着来");
      },
    ]);
    let rewritten = false;
    const purge = env.manager.purgeLeak(PURGE_CMD, () => {
      rewriteHost(env);
      rewritten = true;
    });
    await Promise.resolve();
    expect(rewritten).toBe(false);
    hold.release();
    await purge;
    await env.idle();

    const sid = env.sessionId();
    const spawnReceipt = env.host.store.receipt(ids.dotToolCommand(sid, 1, 0));
    expect(spawnReceipt?.status).toBe("accepted");
    expect(env.host.commandsOf("agent.spawn")).toHaveLength(1);
    expect(env.host.state.find("agents", { dotId: env.dotId })).toHaveLength(1);
    const msgs = liveMessages(env);
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "toolResult", "assistant"]);
    expect(text(msgs[2]!.message)).toBe(formatCommandResult(spawnReceipt!.result));
    // 只读工具的结果在中止时丢了：补"清除泄露内容时运行被中止"，不是"平台重启"。
    expect(text(msgs[3]!.message)).toBe(PURGE_TOOL_TEXT);
    expect(contexts).toHaveLength(1);
    expect(JSON.stringify(contexts[0])).not.toContain(LEAK);
    expect(JSON.stringify(contexts[0])).toContain(PLACEHOLDER);
  });

  test("不经 purgeLeak 到达的 leak.purged：空闲的 Dot 也按数据库重建", async () => {
    const env = await setup();
    const contexts: Message[][] = [];
    env.faux.setResponses([
      fauxAssistantMessage(`记下了 ${LEAK}`),
      (ctx) => {
        contexts.push(ctx.messages);
        return fauxAssistantMessage("好的");
      },
    ]);
    env.send(`密钥是 ${LEAK}`);
    await env.idle();
    const before = env.manager.inspect(env.dotId)!.agent!;
    rewriteHost(env);
    purgedEvent(env);
    await env.idle();
    const after = env.manager.inspect(env.dotId)!.agent!;
    expect(after).not.toBe(before);
    expect(JSON.stringify(after.state.messages)).not.toContain(LEAK);
    // 空闲时重建不续跑、不记轮次；下一条投递照常处理。
    expect(env.faux.state.callCount).toBe(1);
    env.send("还在吗");
    await env.idle();
    expect(JSON.stringify(contexts[0])).not.toContain(LEAK);
    expect(text(liveMessages(env).at(-1)!.message)).toBe("好的");
  });
});

describe("清除泄露内容：同一命令只改写一次、和换会话错开（D-134 第 5 点）", () => {
  function abortedTurns(env: DotEnv): number {
    return env.host
      .commandsOf("dot.turn.record")
      .map((p) => p.cmd.body.payload)
      .filter((t) => t.phase === "end" && t.errorKind === "aborted" && t.errorMessage === PURGE_ABORT_TEXT).length;
  }

  test("同一命令并发重试：只中止、改写一次；第二次直接返回 null；之后不经 purgeLeak 的 leak.purged 照样重建", async () => {
    const env = await setup();
    const gate = new Gate();
    env.faux.setResponses([gated(gate, fauxAssistantMessage("不会落库")), fauxAssistantMessage("接着来"), fauxAssistantMessage("又来")]);
    env.send(`密钥是 ${LEAK}`);
    await gate.entered;
    let rewrites = 0;
    const rewrite = () => {
      rewrites++;
      rewriteHost(env);
      return { rewritten: rewrites };
    };
    // 第一次还在停下（等运行中止）时，带同一个 Idempotency-Key 的重试也排进来了。
    const first = env.manager.purgeLeak(PURGE_CMD, rewrite);
    const second = env.manager.purgeLeak(PURGE_CMD, rewrite);
    gate.open();
    expect(await first).toEqual({ rewritten: 1 });
    expect(await second).toBeNull();
    await env.idle();
    expect(rewrites).toBe(1);
    expect(abortedTurns(env)).toBe(1);
    const after = env.manager.inspect(env.dotId)!.agent!;

    // 命令提交了：对应的 leak.purged 不再重建；两个请求都了结。
    purgedEvent(env, PURGE_CMD);
    env.manager.purgeSettled(PURGE_CMD);
    env.manager.purgeSettled(PURGE_CMD);
    await env.idle();
    expect(env.manager.inspect(env.dotId)!.agent).toBe(after);

    // 已经有回执的命令：排上队后直接返回 null，不中止。
    const receipted = env.host.processed.find((p) => p.outcome.status === "accepted")!.cmd.commandId;
    expect(await env.manager.purgeLeak(receipted, rewrite)).toBeNull();
    expect(rewrites).toBe(1);
    expect(env.manager.inspect(env.dotId)!.agent).toBe(after);

    // 没有残留的计数：不经 purgeLeak 来的 leak.purged 照样让 Dot 重建。
    purgedEvent(env);
    await env.idle();
    expect(env.manager.inspect(env.dotId)!.agent).not.toBe(after);
  });

  test("改写过但命令没提交成（purgeSettled 了结）：不会吞掉后面的 leak.purged", async () => {
    const env = await setup();
    env.faux.setResponses([fauxAssistantMessage("好")]);
    env.send("你好");
    await env.idle();
    expect(await env.manager.purgeLeak(PURGE_CMD, () => "ok")).toBe("ok");
    await env.idle();
    const after = env.manager.inspect(env.dotId)!.agent!;
    // 命令被拒绝：没有 leak.purged，请求了结。
    env.manager.purgeSettled(PURGE_CMD);
    purgedEvent(env, "cmd:purge:other");
    await env.idle();
    expect(env.manager.inspect(env.dotId)!.agent).not.toBe(after);
  });

  test("停下期间到达的换会话等改写完、各 Dot 重建之后才做：系统提示词按改写后的数据库算", async () => {
    const env = await setup();
    env.faux.setResponses([fauxAssistantMessage("好")]);
    env.send("你好");
    await env.idle();
    const oldSession = env.sessionId();
    const rotatedBefore = env.host.commandsOf("dot.session.rotated").length;
    let rotate: Promise<void> | null = null;
    let rewritten = false;
    const rotatedAt: boolean[] = [];
    // 换会话必须落在改写之后。
    env.host.onCommand = (cmd) => {
      if (cmd.body.type === "dot.session.rotated") rotatedAt.push(rewritten);
    };
    await env.manager.purgeLeak(PURGE_CMD, async () => {
      rotate = env.manager.rotate(env.dotId, oldSession);
      // 给换会话足够的时间：修之前它会在这里算好提示词、提交。
      for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 1));
      expect(env.host.commandsOf("dot.session.rotated")).toHaveLength(rotatedBefore);
      rewriteHost(env);
      rewritten = true;
    });
    await rotate;
    await env.idle();
    env.host.onCommand = null;
    expect(rotatedAt).toEqual([true]);
    expect(env.host.commandsOf("dot.session.rotated")).toHaveLength(rotatedBefore + 1);
    expect(env.sessionId()).not.toBe(oldSession);
  });
});

describe("失控保护和错误（3.7）", () => {
  test("这一批的工具调用到了上限：不再执行，abort，再暂停", async () => {
    const env = await setup();
    env.host.setSettings((s) => ({ ...s, runaway: { ...s.runaway, toolCallsPerBatch: 3 } }));
    env.faux.setResponses(
      ["1", "2", "3", "4", "5"].map((i) => toolUse(fauxToolCall("ask_user", { question: `问题 ${i}` }, { id: `q${i}` }))),
    );
    env.send("开始");
    await env.idle();

    const dot = env.host.dot(env.dotId);
    expect(dot.status).toBe("paused");
    expect(dot.pauseReason).toBe("runaway_tool_calls");
    expect(env.host.commandsOf("dot.ask_user")).toHaveLength(3);
    // 第 4 次请求的调用被拦下；第 5 次请求没有发出去。
    expect(env.faux.state.callCount).toBe(4);
    const [pause] = env.host.commandsOf("dot.pause");
    const turn = env.host.state.find("dotTurns", { dotId: env.dotId })[0]!;
    expect(pause!.cmd.commandId).toBe(ids.dotPause(turn.id));
    expect(pause!.cmd.body.payload).toMatchObject({ reason: "runaway_tool_calls", dotTurnId: turn.id });
    expect(turn).toMatchObject({ errorKind: "aborted", toolCalls: 3, modelRequests: 4 });
    const results = liveMessages(env).filter((m) => m.role === "toolResult").map((m) => text(m.message));
    expect(results[3]).toContain("失控保护");
    expect(liveMessages(env).at(-1)!.role).toBe("toolResult");

    // 恢复后计数清零，从工具结果直接续跑。
    env.faux.setResponses([fauxAssistantMessage("我停下了，等你确认")]);
    env.host.run("dot.resume", { dotId: env.dotId });
    await env.idle();
    expect(env.host.dot(env.dotId).status).toBe("idle");
    expect(text(liveMessages(env).at(-1)!.message)).toBe("我停下了，等你确认");
  });

  test("这一批的模型请求到了上限时暂停", async () => {
    const env = await setup();
    env.host.setSettings((s) => ({ ...s, runaway: { ...s.runaway, modelRequestsPerBatch: 2 } }));
    env.faux.setResponses([1, 2, 3].map((i) => toolUse(fauxToolCall("capabilities", {}, { id: `c${i}` }))));
    env.send("开始");
    await env.idle();
    expect(env.host.dot(env.dotId)).toMatchObject({ status: "paused", pauseReason: "runaway_model_requests" });
    expect(env.faux.state.callCount).toBe(2);
  });

  test("今天的花费到了上限时暂停", async () => {
    const env = await setup({ models: [{ id: "pricey", cost: { input: 1000, output: 1000, cacheRead: 1000, cacheWrite: 1000 }, contextWindow: 128000 }] });
    env.host.setSettings((s) => ({ ...s, runaway: { ...s.runaway, dailyCostUsd: 0.5 } }));
    env.faux.setResponses([toolUse(fauxToolCall("capabilities", {})), fauxAssistantMessage("不会发出")]);
    env.send("开始");
    await env.idle();
    expect(env.host.dot(env.dotId)).toMatchObject({ status: "paused", pauseReason: "daily_cost" });
    expect(env.faux.state.callCount).toBe(1);
  });

  test("供应商临时错误：退避重试后成功", async () => {
    const env = await setup();
    env.faux.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable: overloaded" }),
      fauxAssistantMessage("重试成功"),
    ]);
    env.send("你好");
    const t = await env.timers.nextTimer();
    expect(t.ms).toBe(10);
    t.fire();
    await env.idle();

    const all = env.host.messages(env.sessionId());
    expect(all.map((m) => [m.role, m.excluded])).toEqual([
      ["user", false],
      ["assistant", true],
      ["assistant", false],
    ]);
    expect(env.host.commandsOf("dot.message.exclude")[0]!.cmd.commandId).toBe(ids.dotMessageExclude(env.sessionId(), 1));
    const turns = env.host.state.find("dotTurns", { dotId: env.dotId });
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ errorKind: null, modelRequests: 2 });
    expect(env.host.dot(env.dotId).status).toBe("idle");
  });

  test("重试用完进入 error，点重试后接着跑", async () => {
    const env = await setup({ retryDelaysMs: [10, 20] });
    const err = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 rate limit" });
    env.faux.setResponses([err(), err(), err()]);
    env.send("你好");
    for (const ms of [10, 20]) {
      const t = await env.timers.nextTimer();
      expect(t.ms).toBe(ms);
      t.fire();
    }
    await env.idle();
    expect(env.host.dot(env.dotId).status).toBe("error");
    expect(env.host.state.find("dotTurns", { dotId: env.dotId })[0]!.errorKind).toBe("retry_exhausted");

    env.faux.setResponses([fauxAssistantMessage("好了")]);
    env.host.run("dot.retry", { dotId: env.dotId });
    await env.idle();
    expect(env.host.dot(env.dotId).status).toBe("idle");
    expect(liveMessages(env).map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  test("供应商报上下文超长：不重试，不进 context_full，提交紧急压缩，换会话后接着做（m3-spec 7.9）", async () => {
    const env = await setup();
    env.faux.setResponses([
      fauxAssistantMessage("第一轮"),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long: 213462 tokens > 200000 maximum" }),
      fauxAssistantMessage("## Goal\n回答用户的问候"),
      fauxAssistantMessage("你好呀"),
    ]);
    const old = env.sessionId();
    env.send("在吗");
    await env.idle();
    env.send("你好");
    await env.idle();
    expect(env.timers.size).toBe(0);
    const turns = env.host.state.find("dotTurns", { sessionId: old }, { orderBy: "startedAt" });
    expect(turns.map((t) => [t.purpose, t.errorKind])).toEqual([
      ["batch", null],
      ["batch", "context_overflow"],
      ["compaction_summary", null],
    ]);
    const req = env.host.commandsOf("dot.compact")[0]!;
    expect(req.cmd.commandId).toBe(ids.dotCompactRequest(old, 3));
    expect(req.cmd.body.payload).toMatchObject({ dotId: env.dotId, trigger: "emergency", resume: true });
    expect(env.host.state.find("dotCompactions", { dotId: env.dotId })[0]).toMatchObject({
      status: "completed",
      memoryFlush: "skipped",
      method: "serialized",
    });
    expect(env.sessionId()).not.toBe(old);
    expect(env.host.dot(env.dotId)).toMatchObject({ status: "idle", compacting: false });
    // 触发它的那一批原样带进新会话，新会话上接着做
    const live = liveMessages(env);
    expect(live.some((m) => m.role === "user" && text(m.message).includes("你好"))).toBe(true);
    expect(text(live.at(-1)!.message)).toBe("你好呀");
    expect(env.host.state.find("notifications", { kind: "context_full" })).toHaveLength(0);
  });

  test("请求前估算超过上限的九成五：不发请求，提交紧急压缩；新会话第一次请求前仍超过才进 context_full（3.8、m3-spec 7.9）", async () => {
    const env = await setup({ model: { contextWindow: 20_000 } });
    env.host.setSettings((s) => ({ ...s, compaction: { ...s.compaction, reserveTokens: 1000 } }));
    env.faux.setResponses([fauxAssistantMessage("第一轮"), fauxAssistantMessage("## Goal\n摘要"), fauxAssistantMessage("不会发出")]);
    env.send("你好");
    await env.idle();
    expect(env.faux.state.callCount).toBe(1);
    const old = env.sessionId();
    env.send("x".repeat(60_000));
    await env.idle();
    // 只多了一次摘要请求：那一批的请求两次都没发出
    expect(env.faux.state.callCount).toBe(2);
    const turns = env.host.state.find("dotTurns", { sessionId: old }, { orderBy: "startedAt" });
    expect(turns[1]).toMatchObject({ errorKind: "context_overflow", endedAt: expect.any(String) });
    const records = env.host.commandsOf("dot.turn.record").filter((p) => p.cmd.body.payload.errorKind === "context_overflow");
    expect(records[0]!.cmd.body.payload).toMatchObject({ contextWindow: 20_000 });
    expect(env.host.commandsOf("dot.compact").map((p) => p.cmd.body.payload.trigger)).toEqual(["emergency", "emergency"]);
    expect(env.host.state.find("dotCompactions", { dotId: env.dotId })).toHaveLength(1);
    expect(env.host.dot(env.dotId).status).toBe("context_full");
    // 那一批在新会话里，对话页能看到
    expect(liveMessages(env).some((m) => text(m.message).includes("xxxxxxxx"))).toBe(true);
  });
});

describe("换会话（3.8）", () => {
  test("先 abort，再提交 rotated；旧会话之后不再有命令；新会话用新的 nonce", async () => {
    const env = await setup();
    const order: string[] = [];
    env.host.onCommand = (c) => order.push(c.body.type);
    const gate = new Gate();
    env.faux.setResponses([gated(gate, toolUse(fauxToolCall("ask_user", { question: "不该执行" })), () => order.push("aborted"))]);
    env.send("做点事");
    await gate.entered;
    const oldSid = env.sessionId();
    const oldNonce = env.host.state.get("dotSessions", oldSid)!.nonce;
    env.host.run("work_order.open", { dotId: env.dotId, title: "在办的任务" });
    env.host.run("dot.session.start_new", { dotId: env.dotId });
    await env.host.waitFor((p) => p.cmd.body.type === "dot.session.rotated" && p.outcome.status === "accepted" && p.cmd.body.payload.oldSessionId === oldSid);
    await env.idle();

    expect(gate.aborted).toBe(true);
    expect(order.indexOf("aborted")).toBeLessThan(order.lastIndexOf("dot.session.rotated"));
    expect(env.host.commandsOf("dot.ask_user")).toHaveLength(0);
    const rotatedAt = env.host.processed.findIndex((p) => p.cmd.body.type === "dot.session.rotated" && p.cmd.body.payload.oldSessionId === oldSid);
    const rotated = env.host.processed[rotatedAt]!;
    expect(rotated.cmd.commandId).toBe(ids.dotRotate(oldSid));
    const after = env.host.processed.slice(rotatedAt + 1);
    expect(after.filter((p) => JSON.stringify(p.cmd).includes(oldSid))).toEqual([]);
    // 旧会话的轮次在换会话之前已经结束。
    expect(env.host.state.find("dotTurns", { sessionId: oldSid }).every((t) => t.endedAt !== null && t.errorKind === "aborted")).toBe(true);

    const newSid = env.sessionId();
    expect(newSid).not.toBe(oldSid);
    const sess = env.host.state.get("dotSessions", newSid)!;
    expect(sess.nonce).not.toBe(oldNonce);
    expect(sess.systemPrompt).toContain(`<<od:${sess.nonce}:batch`);
    expect(sess.systemPrompt).toContain("在办的任务");
    expect(env.host.state.get("dotSessions", oldSid)!.status).toBe("ended");

    env.faux.setResponses([fauxAssistantMessage("新会话你好")]);
    env.send("新会话里的消息");
    await env.idle();
    const msgs = liveMessages(env, newSid);
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(text(msgs[0]!.message)).toContain(`<<od:${sess.nonce}:batch`);
  });

  test("换会话动作重放：已经换过就什么都不做", async () => {
    const env = await setup();
    const sid = env.sessionId();
    const before = env.host.processed.length;
    await env.manager.rotate(env.dotId, null);
    await env.idle();
    expect(env.sessionId()).toBe(sid);
    expect(env.host.processed.slice(before).filter((p) => p.cmd.body.type === "dot.session.rotated")).toEqual([]);
  });
});

describe("暂停", () => {
  test("用户暂停时中止当前运行，投递留在数据库里，恢复后再送", async () => {
    const env = await setup();
    const gate = new Gate();
    env.faux.setResponses([gated(gate, fauxAssistantMessage("不会落库"))]);
    env.send("第一条");
    await gate.entered;
    env.host.run("dot.pause", { dotId: env.dotId, reason: "user" });
    await env.idle();
    expect(gate.aborted).toBe(true);
    const d2 = env.send("暂停时发的");
    await env.idle();
    expect(env.host.state.get("deliveries", d2)!.status).toBe("pending");
    expect(liveMessages(env).map((m) => m.role)).toEqual(["user"]);

    env.faux.setResponses([fauxAssistantMessage("恢复了")]);
    env.host.run("dot.resume", { dotId: env.dotId });
    await env.idle();
    const msgs = liveMessages(env);
    expect(msgs.map((m) => m.role)).toEqual(["user", "user", "assistant"]);
    expect(env.host.state.get("deliveries", d2)!.status).toBe("delivered");
    expect(env.faux.state.callCount).toBe(2);
  });
});
