// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 32（9.4）：Dot 在跑的时候你点"新开会话"：先 abort，等在途的命令提交完成，再换会话；
// 之后再来的、属于旧会话的命令一律拒绝（m1-spec 3.8 第 3 条）。
import type { Command, CommandOutcome } from "@opendots/contracts";
import { afterEach, expect, test } from "vitest";
import { Scenario, allText, fauxAssistantMessage, fauxToolCall, textOf } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

/** 让出几次事件循环（只用来确认"什么都不该发生"，不是等条件）。 */
async function yieldLoop(n = 30): Promise<void> {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r));
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/**
 * 截住总线上第一条满足条件的命令：先不交给总线，等测试放行（模拟一条还在路上的提交）。
 * 别的命令照常走。返回"截住了"的信号和放行函数。
 */
function holdCommand(
  sc: Scenario,
  pred: (cmd: Command) => boolean,
): { held: Promise<Command>; landed: Promise<{ outcome: CommandOutcome; lastSequence: number }>; release: () => void; restore: () => void } {
  const bus = sc.app.bus as unknown as { submit: (cmd: Command) => Promise<CommandOutcome> };
  const original = bus.submit.bind(bus);
  const held = deferred<Command>();
  const landed = deferred<{ outcome: CommandOutcome; lastSequence: number }>();
  const gate = deferred();
  let taken = false;
  bus.submit = (cmd: Command) => {
    if (!taken && pred(cmd)) {
      taken = true;
      held.resolve(cmd);
      return gate.promise
        .then(() => original(cmd))
        .then((outcome) => {
          // 这条命令有结果的那一刻，库里最高的事件序号。
          landed.resolve({ outcome, lastSequence: sc.app.store.lastSequence() });
          return outcome;
        });
    }
    return original(cmd);
  };
  return { held: held.promise, landed: landed.promise, release: () => gate.resolve(), restore: () => void (bus.submit = original) };
}

function sessions(sc: Scenario) {
  return sc.find("dotSessions", { dotId: sc.dotId }).sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));
}

function messagesOf(sc: Scenario, sessionId: string) {
  return sc.find("dotMessages", { sessionId }).sort((a, b) => a.ordinal - b.ordinal);
}

test("场景 32：Dot 正在等模型回复时点新开会话：先中止这次请求，再换会话；被中止的回复不算数，新会话带新 nonce 和现状", async () => {
  s = await Scenario.create();
  const sc = s;
  const oldSid = sc.get("dots", sc.dotId).currentSessionId!;
  const oldNonce = sc.get("dotSessions", oldSid).nonce;

  // 模型一直不回，直到这次请求被中止（FauxDotModel 的脚本拿不到请求的 abort 信号，从 pi 的 Agent 上取）。
  const started = deferred();
  const aborted = deferred();
  sc.model.script(async () => {
    const signal = sc.app.dots.inspect(sc.dotId)!.agent!.signal!;
    started.resolve();
    await new Promise<void>((r) => (signal.aborted ? r() : signal.addEventListener("abort", () => r(), { once: true })));
    aborted.resolve();
    return fauxAssistantMessage("这句不该算数");
  });
  await sc.tell("帮我看看项目");
  await started.promise;
  expect(sc.get("dots", sc.dotId).status).toBe("running");

  // 你点新开会话。
  await sc.run("user", { type: "dot.session.start_new", payload: { dotId: sc.dotId } });
  await aborted.promise;
  await sc.settle();

  const dot = sc.get("dots", sc.dotId);
  expect(dot.status).toBe("idle");
  expect(dot.rotating).toBe(false);
  expect(dot.currentSessionId).not.toBe(oldSid);
  // 中止之后没有再发请求。
  expect(sc.model.requests).toHaveLength(1);
  // 旧会话结束了，消息保留（只读可查）；被中止的那条回复不进入上下文。
  const [oldS, newS] = sessions(sc);
  expect(oldS!.id).toBe(oldSid);
  expect(oldS!.endedAt).not.toBeNull();
  expect(newS!.id).toBe(dot.currentSessionId);
  expect(newS!.endedAt).toBeNull();
  const oldMsgs = messagesOf(sc, oldSid);
  expect(oldMsgs.some((m) => m.role === "user" && textOf(m.message).includes("帮我看看项目"))).toBe(true);
  expect(oldMsgs.filter((m) => !m.excluded && textOf(m.message).includes("这句不该算数"))).toEqual([]);
  // 那一轮记为被中止。
  const turns = sc.find("dotTurns", { dotId: sc.dotId });
  expect(turns).toHaveLength(1);
  expect(turns[0]!.errorKind).toBe("aborted");
  expect(turns[0]!.endedAt).not.toBeNull();
  // 换会话在中止那一轮结束之后。
  const seqOf = (type: string, pred: (p: Record<string, unknown>) => boolean = () => true) =>
    sc.events(type).find((e) => pred(e.payload as Record<string, unknown>))?.sequence ?? -1;
  expect(seqOf("dot_session.ended", (p) => p.id === oldSid)).toBeGreaterThan(seqOf("dot_turn.updated", (p) => p.endedAt !== null));

  // 新会话：新的 nonce，系统提示词按当前配置重新生成，并带一份"现状"。
  expect(newS!.nonce).not.toBe(oldNonce);
  expect(newS!.systemPrompt).toContain(newS!.nonce);
  expect(newS!.systemPrompt).not.toContain(oldNonce);
  expect(newS!.systemPrompt).toContain("现状");

  // 之后你说的话进新会话；已经送达旧会话的那条不重复送。
  sc.model.script(fauxAssistantMessage("新会话里收到了"));
  await sc.tell("重新开始吧");
  await sc.until("新会话里回答了", () => sc.model.requests.length === 2 && sc.get("dots", sc.dotId).status === "idle");
  const second = allText(sc.model.requests[1]!);
  expect(second).toContain("重新开始吧");
  expect(second).not.toContain("帮我看看项目");
  expect(second).not.toContain("这句不该算数");
  expect(second).toContain(newS!.nonce);
  expect(messagesOf(sc, oldSid)).toHaveLength(oldMsgs.length);
});

test("场景 32：在途的命令没提交完之前不换会话；它落在旧会话里，换会话期间来的投递送进新会话的第一批", async () => {
  s = await Scenario.create();
  const sc = s;
  const oldSid = sc.get("dots", sc.dotId).currentSessionId!;

  // Dot 调 work_order_open：这条工具命令在路上被截住。
  const hold = holdCommand(sc, (c) => c.actor === "dot" && c.body.type === "work_order.open");
  sc.model.script(fauxAssistantMessage(fauxToolCall("work_order_open", { title: "整理文档", description: "把文档理一理" })), fauxAssistantMessage("开好了"));
  await sc.tell("开个任务单整理文档");
  const cmd = await hold.held;
  expect(cmd.commandId.startsWith(`cmd:dot:${oldSid}:`)).toBe(true);

  // 你点新开会话；同时又发来一句。
  await sc.run("user", { type: "dot.session.start_new", payload: { dotId: sc.dotId } });
  await sc.tell("顺便说一句");
  await yieldLoop();
  // 在途的命令还没提交完：还没换会话；正在换会话时，投递不往这个 Dot 送。
  expect(sc.get("dots", sc.dotId).rotating).toBe(true);
  expect(sc.get("dots", sc.dotId).currentSessionId).toBe(oldSid);
  expect(sc.events("dot_session.ended")).toHaveLength(0);
  const late = sc.deliveries({ kind: "user_message" }).at(-1)!;
  expect(late.text).toContain("顺便说一句");
  expect(late.status).toBe("pending");
  expect(sc.model.requests).toHaveLength(1);

  // 放行：这条命令先有结果（落在旧会话），然后才换会话。
  hold.release();
  await sc.settle();
  hold.restore();
  const dot = sc.get("dots", sc.dotId);
  expect(dot.rotating).toBe(false);
  expect(dot.currentSessionId).not.toBe(oldSid);
  // 在途的那条命令先有了结果，然后才结束旧会话、开新会话。
  const { outcome, lastSequence } = await hold.landed;
  expect(sc.app.store.receipt(cmd.commandId)).not.toBeNull();
  const ended = sc.events("dot_session.ended").find((e) => (e.payload as { id: string }).id === oldSid)!;
  expect(ended).toBeDefined();
  expect(lastSequence).toBeLessThan(ended.sequence);
  const started = sc.events("dot_session.started").find((e) => (e.payload as { id: string }).id === dot.currentSessionId)!;
  expect(lastSequence).toBeLessThan(started.sequence);
  // 它是旧会话的命令，不会在新会话里生效：新会话里没有它的工具结果，新会话的上下文里也没有。
  expect(messagesOf(sc, dot.currentSessionId!).some((m) => m.role === "toolResult")).toBe(false);
  if (outcome.status === "accepted") expect(sc.find("workOrders").map((w) => w.title)).toEqual(["整理文档"]);
  else expect(sc.find("workOrders")).toEqual([]);
  // 换会话期间来的那句进了新会话的第一批。
  await sc.until("新会话处理了投递", () => sc.deliveries({ kind: "user_message" }).at(-1)!.status === "delivered");
  expect(sc.deliveries({ kind: "user_message" }).at(-1)!.sessionId).toBe(dot.currentSessionId);
  const first = sc.model.requests.find((r) => allText(r).includes("顺便说一句"))!;
  expect(first).toBeDefined();
  expect(allText(first)).not.toContain("开个任务单整理文档");
  expect(allText(first)).not.toContain("把文档理一理");
  expect(sc.model.requests.filter((r) => allText(r).includes(sc.get("dotSessions", oldSid).nonce))).toHaveLength(1);
});

test("场景 32：换完会话之后，属于旧会话的命令一律拒绝；新会话的照常接受", async () => {
  s = await Scenario.create();
  const sc = s;
  sc.model.script(fauxAssistantMessage("在"));
  await sc.tell("在吗");
  await sc.settle();
  const oldSid = sc.get("dots", sc.dotId).currentSessionId!;
  const oldCount = messagesOf(sc, oldSid).length;

  await sc.run("user", { type: "dot.session.start_new", payload: { dotId: sc.dotId } });
  await sc.settle();
  const newSid = sc.get("dots", sc.dotId).currentSessionId!;
  expect(newSid).not.toBe(oldSid);

  // 旧会话的工具命令（命令编号带着旧会话）迟到了：拒绝，什么都不做。
  const lateTool = await sc.try("dot", { type: "work_order.open", payload: { dotId: sc.dotId, title: "迟到的任务单" } }, `cmd:dot:${oldSid}:7:0`);
  expect(lateTool.status).toBe("rejected");
  expect(sc.find("workOrders")).toHaveLength(0);
  // 往旧会话追加消息：拒绝。
  const lateMsg = await sc.try("runtime", {
    type: "dot.message.append",
    payload: { dotId: sc.dotId, sessionId: oldSid, ordinal: 99, role: "assistant", message: fauxAssistantMessage("迟到的回复"), deliveryIds: [] },
  });
  expect(lateMsg.status).toBe("rejected");
  expect(messagesOf(sc, oldSid)).toHaveLength(oldCount);
  // 把旧会话的消息标为不进入上下文：也拒绝（旧会话只读）。
  const lateExclude = await sc.try("runtime", { type: "dot.message.exclude", payload: { dotId: sc.dotId, sessionId: oldSid, ordinal: 0 } });
  expect(lateExclude.status).toBe("rejected");
  expect(messagesOf(sc, oldSid).every((m) => !m.excluded)).toBe(true);
  expect(sc.get("dots", sc.dotId).currentSessionId).toBe(newSid);

  // 新会话的命令照常接受。
  const fresh = await sc.try("dot", { type: "work_order.open", payload: { dotId: sc.dotId, title: "新会话的任务单" } }, `cmd:dot:${newSid}:1:0`);
  expect(fresh.status).toBe("accepted");
  expect(sc.find("workOrders").map((w) => w.title)).toEqual(["新会话的任务单"]);
});
