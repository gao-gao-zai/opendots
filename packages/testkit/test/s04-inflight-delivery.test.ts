// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 4（9.4）：pi 刚取走一批投递、还没写进上下文时，又来一条你的消息：每条投递只送进上下文一次（D-163 第 1、2 点，3.2）。
// 用 pi Agent 的监听器卡住"已被 pi 取走、还没发出 message_end"的空档（9.4"监听器里的延迟也要能控制"）。
import type { AgentEvent } from "@earendil-works/pi-agent-core";
import type { Command } from "@opendots/contracts";
import { afterEach, expect, test } from "vitest";
import { Scenario, fauxAssistantMessage, fauxToolCall, textOf } from "../src/index.ts";

let s: Scenario | null = null;
/** 测试失败时别让卡住的闸门拖住 close。 */
const gates: Gate[] = [];
afterEach(async () => {
  for (const g of gates.splice(0)) g.open();
  await s?.close();
  s = null;
});

/** 一个可以从测试里放行的闸门；被中止（pi 的 abort）时也放行。 */
class Gate {
  readonly entered: Promise<void>;
  private enter!: () => void;
  private readonly opened: Promise<void>;
  open!: () => void;
  constructor() {
    this.entered = new Promise((r) => (this.enter = r));
    this.opened = new Promise((r) => (this.open = r));
    gates.push(this);
  }
  async pass(signal?: AbortSignal): Promise<void> {
    this.enter();
    if (!signal) return this.opened;
    if (signal.aborted) return;
    await Promise.race([this.opened, new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true }))]);
  }
}

function piAgent(sc: Scenario) {
  const agent = sc.app.dots.inspect(sc.dotId)?.agent;
  if (!agent) throw new Error("Dot 的 pi Agent 还没建好");
  return agent;
}

/** 在 pi 的第一个满足条件的事件上卡住（排在 DotRuntime 自己的监听器之后）。 */
function holdAt(sc: Scenario, pred: (e: AgentEvent) => boolean): Gate {
  const gate = new Gate();
  let used = false;
  const off = piAgent(sc).subscribe(async (e, signal) => {
    if (used || !pred(e)) return;
    used = true;
    off();
    await gate.pass(signal);
  });
  return gate;
}

/** 一条 user 消息的 message_start，消息里带着 needle。 */
const userMessageStart = (needle: string) => (e: AgentEvent) =>
  e.type === "message_start" && e.message.role === "user" && textOf(e.message).includes(needle);

/** 你给 Dot 发消息，返回这条投递的编号。 */
async function tell(sc: Scenario, text: string): Promise<string> {
  await sc.tell(text);
  const d = sc.deliveries({ kind: "user_message" }).find((x) => x.text === text);
  if (!d) throw new Error(`找不到投递：${text}`);
  return d.id;
}

/** 落库的、进入上下文的 user 消息的文字。 */
function storedUserTexts(sc: Scenario): string[] {
  return sc
    .find("dotMessages", { dotId: sc.dotId })
    .filter((m) => !m.excluded && m.role === "user")
    .sort((a, b) => a.ordinal - b.ordinal)
    .map((m) => textOf(m.message));
}

/** 上下文（最后一次模型请求）里 role 为 user 的消息文字。 */
function contextUserTexts(sc: Scenario): string[] {
  return sc.model.requests.at(-1)!.messages.filter((m) => (m as { role?: string }).role === "user").map(textOf);
}

/** 每条消息在上下文和落库的对话里都只出现一次，而且各自单独成一条（没有和别的混在一起）。 */
function expectEachOnce(sc: Scenario, texts: string[]): void {
  for (const where of [contextUserTexts(sc), storedUserTexts(sc)]) {
    expect(where).toHaveLength(texts.length);
    for (const t of texts) expect(where.filter((u) => u.includes(t)), t).toHaveLength(1);
    for (let i = 0; i < texts.length; i++) expect(where[i]).toContain(texts[i]);
  }
}

test("场景 4：pi 在一轮结束后取走插话、还没写进上下文时你又发一条：每条投递只送进上下文一次", async () => {
  s = await Scenario.create();
  const sc = s;
  sc.model.say("收到一");
  const d1 = await tell(sc, "第一条消息");
  await sc.settle();

  // 第二条的模型请求卡住，期间你发第三条：它排进 pi 的插话队列。
  const modelGate = new Gate();
  sc.model.script(
    async () => {
      await modelGate.pass();
      return fauxAssistantMessage("收到二");
    },
    fauxAssistantMessage("收到三"),
    fauxAssistantMessage("收到四"),
  );
  const d2 = await tell(sc, "第二条消息");
  await modelGate.entered;
  const d3 = await tell(sc, "第三条消息");
  expect(sc.app.dots.inspect(sc.dotId)).toMatchObject({ queuedDeliveryIds: [d3], inFlight: [] });

  // pi 在 turn_end 之后取走第三条，卡在它的 message_start 和 message_end 之间。
  const gap = holdAt(sc, userMessageStart("第三条消息"));
  modelGate.open();
  await gap.entered;
  expect(piAgent(sc).peekQueuedMessages()).toHaveLength(0);
  expect(sc.get("deliveries", d3).status).toBe("pending");

  // 空档里你又发一条：第三条算"在途"，不再拼进新的一批；新的一批只有第四条（D-163 第 1 点）。
  const d4 = await tell(sc, "第四条消息");
  expect(sc.app.dots.inspect(sc.dotId)).toMatchObject({ queuedDeliveryIds: [d4], inFlight: [d3] });
  gap.open();
  await sc.settle();

  for (const id of [d1, d2, d3, d4]) expect(sc.get("deliveries", id).status).toBe("delivered");
  expect(sc.model.requests).toHaveLength(4);
  expectEachOnce(sc, ["第一条消息", "第二条消息", "第三条消息", "第四条消息"]);
  // 第三次请求看到第三条、还没有第四条；第四次请求才看到第四条。
  expect(textOf(sc.model.requests[2]!.messages.at(-1))).toContain("第三条消息");
  expect(textOf(sc.model.requests[2]!.messages.at(-1))).not.toContain("第四条消息");
  expect(textOf(sc.model.requests[3]!.messages.at(-1))).toContain("第四条消息");
  expect(sc.get("dots", sc.dotId).status).toBe("idle");
});

test("场景 4：新会话的第一批被取走、还没写进上下文时你又发一条：两条各送一次", async () => {
  s = await Scenario.create();
  const sc = s;
  sc.model.script(fauxAssistantMessage("收到一"), fauxAssistantMessage("收到二"));
  const gap = holdAt(sc, userMessageStart("最早的一条"));
  const told = tell(sc, "最早的一条");
  await gap.entered;
  const d1 = await told;
  expect(sc.get("deliveries", d1).status).toBe("pending");
  const d2 = await tell(sc, "紧跟着的一条");
  expect(sc.app.dots.inspect(sc.dotId)).toMatchObject({ queuedDeliveryIds: [d2], inFlight: [d1] });
  gap.open();
  await sc.settle();

  for (const id of [d1, d2]) expect(sc.get("deliveries", id).status).toBe("delivered");
  // 两批各自是一条 user 消息（第二条在途期间才到，单独成一批），各送一次。
  expectEachOnce(sc, ["最早的一条", "紧跟着的一条"]);
});

test("场景 4：Dot 空闲时被唤醒，continue() 已取走那一批、轮次开始的监听器还没跑完时又来一条：各送一次", async () => {
  s = await Scenario.create();
  const sc = s;
  sc.model.say("收到一");
  await tell(sc, "第一条消息");
  await sc.settle();

  sc.model.script(fauxAssistantMessage("收到 X"), fauxAssistantMessage("收到 Y"));
  // continue() 在 agent_start 之前就把队列里那条取走了；卡在 agent_start 的监听器里。
  const gap = holdAt(sc, (e) => e.type === "agent_start");
  const told = tell(sc, "消息 X");
  await gap.entered;
  const dx = await told;
  expect(piAgent(sc).peekQueuedMessages()).toHaveLength(0);
  const dy = await tell(sc, "消息 Y");
  expect(sc.app.dots.inspect(sc.dotId)).toMatchObject({ queuedDeliveryIds: [dy], inFlight: [dx] });
  gap.open();
  await sc.settle();

  for (const id of [dx, dy]) expect(sc.get("deliveries", id).status).toBe("delivered");
  expect(sc.model.requests).toHaveLength(3);
  expectEachOnce(sc, ["第一条消息", "消息 X", "消息 Y"]);
});

test("场景 4：在空档里崩溃重启，在途的投递还是 pending，重启后重新入队、只送一次；已送达的不重复送（D-163 第 2 点）", async () => {
  s = await Scenario.create();
  const sc = s;
  sc.model.say("收到一");
  const d1 = await tell(sc, "第一条消息");
  await sc.settle();

  const gap = holdAt(sc, userMessageStart("第二条消息"));
  const told = tell(sc, "第二条消息");
  await gap.entered;
  const d2 = await told;
  // pi 已经取走第二条（不在它的队列里），数据库里它还是 pending。
  expect(piAgent(sc).peekQueuedMessages()).toHaveLength(0);
  expect(sc.get("deliveries", d2).status).toBe("pending");

  // 模拟崩溃：DotRuntime 中止 pi（监听器随之放行），数据库直接关掉。
  sc.model.say("收到二");
  const s2 = await sc.restart({ crash: true });
  s = s2;
  await s2.settle();

  expect(s2.get("deliveries", d1).status).toBe("delivered");
  expect(s2.get("deliveries", d2).status).toBe("delivered");
  expectEachOnce(s2, ["第一条消息", "第二条消息"]);
  // 第一条只在重启前送过一次：重启后的请求里它是历史，不是新的一批。
  expect(textOf(s2.model.requests.at(-1)!.messages.at(-1))).toContain("第二条消息");
  expect(textOf(s2.model.requests.at(-1)!.messages.at(-1))).not.toContain("第一条消息");
});

/** 卡住第一条满足条件的命令提交（在命令进总线之前）。 */
function holdCommand(sc: Scenario, pred: (cmd: Command) => boolean): Gate {
  const bus = sc.app.bus;
  const orig = bus.submit.bind(bus);
  const gate = new Gate();
  let used = false;
  bus.submit = async (cmd: Command) => {
    if (!used && pred(cmd)) {
      used = true;
      await gate.pass();
    }
    return orig(cmd);
  };
  return gate;
}

test("场景 4：message_end 之后、送达命令还没提交完时又来一条：在途的不重复拼，各送一次（3.2 第 5 步）", async () => {
  s = await Scenario.create();
  const sc = s;
  sc.model.say("收到一");
  await tell(sc, "第一条消息");
  await sc.settle();

  sc.model.script(fauxAssistantMessage("收到二"), fauxAssistantMessage("收到三"));
  const hold = holdCommand(
    sc,
    (c) => c.body.type === "dot.message.append" && c.body.payload.role === "user" && textOf(c.body.payload.message).includes("第二条消息"),
  );
  const told = tell(sc, "第二条消息");
  await hold.entered;
  const d2 = await told;
  expect(sc.get("deliveries", d2).status).toBe("pending");
  const d3 = await tell(sc, "第三条消息");
  expect(sc.app.dots.inspect(sc.dotId)).toMatchObject({ queuedDeliveryIds: [d3], inFlight: [d2] });
  hold.open();
  await sc.settle();

  for (const id of [d2, d3]) expect(sc.get("deliveries", id).status).toBe("delivered");
  expectEachOnce(sc, ["第一条消息", "第二条消息", "第三条消息"]);
});

test("场景 4：在途的那一批里有 Agent 的中间消息（held）：空档里新拼的一批不再带上它（3.2 第 3 步）", async () => {
  s = await Scenario.create({
    script: (sess, turn) => {
      if (turn.index === 0) sess.message("中间进度：已经读完 README");
    },
  });
  const sc = s;
  const root = sc.find("workspaces", { kind: "project_root" })[0]!;
  sc.model.script(
    fauxAssistantMessage(fauxToolCall("agent_spawn", { title: "读仓库", brief: "读一下仓库。", workspaceId: root.id, preset: "read_only" })),
    fauxAssistantMessage("派出去了。"),
  );
  await tell(sc, "派个 Agent 读仓库");
  await sc.until("Agent 在跑、中间消息攒着", () => sc.deliveries({ kind: "interim" }).length === 1);
  const interim = sc.deliveries({ kind: "interim" })[0]!;
  expect(interim.status).toBe("held");

  sc.model.script(fauxAssistantMessage("进度看到了"), fauxAssistantMessage("第二个问题也看到了"));
  const gap = holdAt(sc, userMessageStart("中间进度：已经读完 README"));
  const told = tell(sc, "现在进度怎么样");
  await gap.entered;
  const d1 = await told;
  const d2 = await tell(sc, "另外 docs 里有什么");
  // 在途的投递不论 pending 还是 held 都不再拼进新的一批。
  const peek = sc.app.dots.inspect(sc.dotId)!;
  expect(peek.queuedDeliveryIds).toEqual([d2]);
  expect([...peek.inFlight].sort()).toEqual([interim.id, d1].sort());
  gap.open();
  await sc.settle();

  for (const id of [interim.id, d1, d2]) expect(sc.get("deliveries", id).status).toBe("delivered");
  const users = contextUserTexts(sc);
  expect(users.filter((u) => u.includes("中间进度：已经读完 README"))).toHaveLength(1);
  expect(users.filter((u) => u.includes("现在进度怎么样"))).toHaveLength(1);
  expect(users.filter((u) => u.includes("另外 docs 里有什么"))).toHaveLength(1);
  expect(users.find((u) => u.includes("另外 docs 里有什么"))).not.toContain("中间进度");
});
