// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 2（9.4）：Agent 运行中你插话、Dot 插话；你的操作唤醒 Dot（D-146、D-50、D-120、4.4、4.9、3.2）。
import { afterEach, expect, test } from "vitest";
import { Scenario, allText, fauxAssistantMessage, fauxToolCall, textOf, type TurnScript } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

/** 每一轮只说一句话，不结束这一轮：Agent 一直停在 running，由测试推进。 */
const stayRunning: TurnScript = (sess, turn) => {
  sess.message(turn.index === 0 ? "我先看看目录结构" : `收到新一轮：${turn.text.slice(0, 20)}`);
};

/** Dot 派一个只读 Agent 到项目目录，等它跑起来。 */
async function spawnAgent(sc: Scenario, title: string): Promise<string> {
  const root = sc.find("workspaces", { kind: "project_root" })[0]!;
  sc.model.script(
    fauxAssistantMessage(
      fauxToolCall("agent_spawn", { title, brief: "读一下仓库，弄清结构。完成后用 submit_report 汇报。", workspaceId: root.id, preset: "read_only" }),
    ),
    fauxAssistantMessage("派出去了。"),
  );
  await sc.tell(`派个 Agent 去${title}`);
  await sc.until("Agent 在跑", () => sc.find("agents", { title })[0]?.status === "running");
  return sc.find("agents", { title })[0]!.id;
}

/** 某次模型请求里最后一条消息的文字（这一批投递）。 */
function lastMessageText(sc: Scenario, requestIndex: number): string {
  return textOf(sc.model.requests[requestIndex]!.messages.at(-1));
}

/** 从第 from 次请求（从 0 数）起，最后一条消息里含有 needle 的请求。 */
function requestsWith(sc: Scenario, needle: string, from = 0): number[] {
  const out: number[] = [];
  for (let i = from; i < sc.model.requests.length; i++) if (lastMessageText(sc, i).includes(needle)) out.push(i);
  return out;
}

function nonce(sc: Scenario): string {
  const dot = sc.get("dots", sc.dotId);
  return sc.get("dotSessions", dot.currentSessionId!).nonce;
}

test("场景 2：你插话，合并窗口过后才送进 Codex；这次操作唤醒 Dot，攒着的中间消息一起送进去", async () => {
  s = await Scenario.create({ script: stayRunning });
  const sc = s;
  const agentId = await spawnAgent(sc, "查代码");
  const sess = sc.codex.session(agentId)!;
  const agent = sc.get("agents", agentId);
  expect(sess.turns).toHaveLength(1);

  // Agent 的中间消息不单独唤醒 Dot（D-146 第 2 点、D-29）：攒成 held 的投递。
  const interim = sc.deliveries({ kind: "interim", agentId });
  expect(interim).toHaveLength(1);
  expect(interim[0]!.status).toBe("held");
  const before = sc.model.requests.length;
  await sc.settle();
  expect(sc.model.requests.length).toBe(before);

  // 你插话。
  await sc.run("user", { type: "agent.message.send", payload: { agentId, text: "先看 README，再看 docs", mode: "steer", from: "user" } });
  await sc.settle();
  // 合并窗口（默认 300 毫秒，4.4）还没过：消息在待发列表里，还没发出 turn/steer。
  expect(sess.steers).toHaveLength(0);
  expect(sc.get("agents", agentId).outbox.map((m) => m.text)).toEqual(["先看 README，再看 docs"]);

  // 你的操作立刻唤醒了 Dot（D-146 第 1 点）：一条来源为 user 的"你操作了 Agent"投递，已经送进上下文。
  const acts = sc.deliveries({ kind: "user_agent_action", agentId });
  expect(acts).toHaveLength(1);
  expect(acts[0]!.source).toBe("user");
  expect(acts[0]!.status).toBe("delivered");
  expect(acts[0]!.text).toContain("插话");
  expect(acts[0]!.text).toContain("先看 README，再看 docs");
  const woke = requestsWith(sc, "先看 README，再看 docs", before);
  expect(woke).toHaveLength(1);
  const batch = lastMessageText(sc, woke[0]!);
  expect(batch).toContain(`<<od:${nonce(sc)}:item source=user kind=user_agent_action agent=${agentId}`);
  // 攒着的中间消息随这次唤醒一起送进去，拼在同一条消息里（D-146 第 2 点、D-143 第 3 点）。
  expect(batch).toContain("我先看看目录结构");
  expect(batch).toContain(`source=agent kind=interim agent=${agentId}`);
  expect(batch.split(`<<od:${nonce(sc)}:batch`)).toHaveLength(2);
  expect(sc.get("deliveries", interim[0]!.id).status).toBe("delivered");

  // 过了合并窗口：插话送进当前这一轮，不开新的一轮（4.9：running 时立即插话）。
  await sc.advance(400);
  expect(sess.steers).toHaveLength(1);
  expect(sess.steers[0]!.turnId).toBe(agent.currentTurnId);
  expect(sess.steers[0]!.text).toContain("先看 README，再看 docs");
  expect(sess.turns).toHaveLength(1);
  expect(sc.get("agents", agentId).outbox).toEqual([]);
  expect(sc.get("agents", agentId).status).toBe("running");
});

test("场景 2：Dot 用 agent_send 插话，送进当前这一轮；Dot 自己的操作不产生\"你操作了 Agent\"的投递", async () => {
  s = await Scenario.create({ script: stayRunning });
  const sc = s;
  const agentId = await spawnAgent(sc, "查代码");
  const sess = sc.codex.session(agentId)!;
  const turnId = sc.get("agents", agentId).currentTurnId;

  sc.model.script(
    fauxAssistantMessage(fauxToolCall("agent_send", { agentId, text: "顺便看看 package.json 里的脚本", mode: "steer" })),
    fauxAssistantMessage("已经让它顺便看看脚本。"),
  );
  await sc.tell("让它顺便看看 package.json 里的脚本");
  await sc.settle();
  expect(sess.steers).toHaveLength(0);
  expect(sc.get("agents", agentId).outbox).toMatchObject([{ text: "顺便看看 package.json 里的脚本", mode: "steer", from: "dot" }]);

  await sc.advance(400);
  expect(sess.steers).toHaveLength(1);
  expect(sess.steers[0]!.turnId).toBe(turnId);
  expect(sess.steers[0]!.text).toContain("顺便看看 package.json 里的脚本");
  expect(sess.turns).toHaveLength(1);
  expect(sc.get("agents", agentId).outbox).toEqual([]);
  // 只有你的操作才唤醒 Dot（D-146）；Dot 自己发的消息不会再投递回来。
  expect(sc.deliveries({ kind: "user_agent_action" })).toHaveLength(0);
});

test("场景 2：你插话唤醒 Dot，Dot 也插话；同一合并窗口里的两条合成一次 turn/steer", async () => {
  s = await Scenario.create({ script: stayRunning });
  const sc = s;
  const agentId = await spawnAgent(sc, "查代码");
  const sess = sc.codex.session(agentId)!;

  // Dot 被你的插话唤醒后，自己也补一句插话。
  let replied = false;
  sc.model.fallback = (ctx) => {
    if (!replied && allText(ctx).includes("kind=user_agent_action")) {
      replied = true;
      return fauxAssistantMessage(fauxToolCall("agent_send", { agentId, text: "Dot 补充：只读，不要改文件", mode: "steer" }));
    }
    return fauxAssistantMessage("好的。");
  };
  await sc.run("user", { type: "agent.message.send", payload: { agentId, text: "你插话：重点看 src", mode: "steer", from: "user" } });
  await sc.settle();
  expect(replied).toBe(true);
  expect(sess.steers).toHaveLength(0);
  expect(sc.get("agents", agentId).outbox.map((m) => m.from)).toEqual(["user", "dot"]);

  await sc.advance(400);
  // Codex 对连续插话不合并，执行器先合并再发：只发一次 turn/steer（D-120、4.4）。
  expect(sess.steers).toHaveLength(1);
  expect(sess.steers[0]!.text).toContain("你插话：重点看 src");
  expect(sess.steers[0]!.text).toContain("Dot 补充：只读，不要改文件");
  expect(sess.steers[0]!.text.indexOf("你插话")).toBeLessThan(sess.steers[0]!.text.indexOf("Dot 补充"));
  expect(sc.get("agents", agentId).outbox).toEqual([]);
});

test("场景 2：你处理审批、排队发消息、中断、停止，每一次都唤醒所属的 Dot（D-146 第 1 点）", async () => {
  s = await Scenario.create({
    script: (sess, turn) => {
      if (turn.index === 0) {
        sess.message("要先装依赖");
        sess.request({ kind: "agent_approval", title: "运行 npm install", body: "npm install" });
      } else sess.message(`新一轮：${turn.text.slice(0, 20)}`);
    },
  });
  const sc = s;
  const root = sc.find("workspaces", { kind: "project_root" })[0]!;
  sc.model.script(
    fauxAssistantMessage(fauxToolCall("agent_spawn", { title: "装依赖", brief: "装依赖并汇报。", workspaceId: root.id, preset: "read_only" })),
    fauxAssistantMessage("派出去了。"),
  );
  await sc.tell("派个 Agent 去装依赖");
  await sc.until("Agent 在等审批", () => sc.find("agents", { title: "装依赖" })[0]?.status === "waiting");
  const agentId = sc.find("agents", { title: "装依赖" })[0]!.id;
  const sess = sc.codex.session(agentId)!;
  const approval = sc.one("requests", { kind: "agent_approval", agentId, status: "pending" });
  // 审批只进收件箱，不唤醒 Dot（只有你的处理才唤醒）。
  let n = sc.model.requests.length;

  /** 你做了一个操作之后：多了一条"你操作了 Agent"的投递，Dot 被唤醒、在上下文里看到了它。 */
  const expectWoken = async (needle: string): Promise<void> => {
    await sc.settle();
    const acts = sc.deliveries({ kind: "user_agent_action", agentId }).filter((d) => d.text.includes(needle));
    expect(acts, needle).toHaveLength(1);
    expect(acts[0]!.source).toBe("user");
    expect(acts[0]!.status).toBe("delivered");
    const hits = requestsWith(sc, needle, n);
    expect(hits, `Dot 没有因为"${needle}"被唤醒`).toHaveLength(1);
    expect(lastMessageText(sc, hits[0]!)).toContain(`source=user kind=user_agent_action agent=${agentId}`);
    n = sc.model.requests.length;
  };

  // 1. 处理审批。
  await sc.run("user", { type: "request.respond", payload: { requestId: approval.id, by: "user", optionId: "accept", text: null } });
  await expectWoken("的审批「运行 npm install」");
  expect(sess.responses).toHaveLength(1);
  expect(sess.responses[0]!.requestId).toBe(approval.id);
  await sc.until("审批处理完，Agent 回到 running", () => sc.get("agents", agentId).status === "running");

  // 2. 排队发消息（running 时存着，这一轮收尾后发，4.9）。
  await sc.run("user", { type: "agent.message.send", payload: { agentId, text: "装完顺便跑一下 lint", mode: "queue", from: "user" } });
  await expectWoken("装完顺便跑一下 lint");
  expect(sc.get("agents", agentId).outbox.map((m) => m.text)).toEqual(["装完顺便跑一下 lint"]);
  expect(sess.steers).toHaveLength(0);

  // 3. 中断。
  const turnId = sc.get("agents", agentId).currentTurnId!;
  await sc.run("user", { type: "agent.interrupt", payload: { agentId } });
  await expectWoken("你中断了 Agent「装依赖」");
  expect(sess.interrupts).toEqual([turnId]);
  // 中断后，存着的那条排队消息开新一轮发出去（4.8 第 6 步）。
  await sc.until("排队的消息开了新一轮", () => sess.turns.length === 2);
  expect(sess.turns[1]!.text).toContain("装完顺便跑一下 lint");

  // 4. 停止。
  await sc.run("user", { type: "agent.stop", payload: { agentId, by: "user", reason: "" } });
  await expectWoken("你停止了 Agent「装依赖」");
  await sc.until("Agent 已停止", () => sc.get("agents", agentId).status === "stopped");
});

test("场景 2：插话还在合并窗口里时平台崩溃：重启后不补发，列进给 Dot 的重启投递（4.4、5.8）", async () => {
  s = await Scenario.create({ script: stayRunning });
  const sc = s;
  const agentId = await spawnAgent(sc, "查代码");
  const sess = sc.codex.session(agentId)!;
  await sc.run("user", { type: "agent.message.send", payload: { agentId, text: "先看 README，再看 docs", mode: "steer", from: "user" } });
  await sc.settle();
  expect(sess.steers).toHaveLength(0);

  const s2 = await sc.restart({ crash: true });
  s = s2;
  await s2.advance(400);
  // 插话没有补发给任何会话。
  expect(s2.codex.sessions.flatMap((x) => x.steers)).toEqual([]);
  expect(sess.steers).toEqual([]);
  const a = s2.get("agents", agentId);
  expect(a.status).toBe("interrupted");
  expect(a.outbox).toEqual([]);
  // 重启投递里逐条列出没送达的消息，由 Dot 决定要不要重发（D-151）。
  const notice = s2.deliveries({ kind: "platform_notice" }).filter((d) => d.text.includes("没有送达"));
  expect(notice).toHaveLength(1);
  expect(notice[0]!.text).toContain("先看 README，再看 docs");
  expect(notice[0]!.status).toBe("delivered");
  expect(textOf(s2.model.requests.at(-1)!.messages.at(-1))).toContain("先看 README，再看 docs");
});
