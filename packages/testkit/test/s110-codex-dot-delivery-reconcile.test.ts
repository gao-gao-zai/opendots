// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 110（m5-spec 12.4，A 块）：送达确认：RPC 确认后、item/completed 之前崩溃 → 重启后对账，对不上就重发；投递只记一次送达。
// 对应 m5-spec 2.8（送达只看 userMessage；恢复后先用 thread/turns/list 对账，对不上就重发，至少送达一次）、2.14（重启：
// 上一轮没结束的记 aborted、起进程、恢复、对账）、3.10（thread/resume 带新凭据）。假的只有 codex app-server，线程（rollout）
// 记在假 app-server 上，跨 OpenDots 重启都在；崩溃时 OpenDots 不收尾，残留的 app-server 由重启后的清理结束。
import { afterEach, expect, test } from "vitest";
import { parseEnvelope } from "../../server/src/dot/compaction/envelope-items.ts";
import { expectSkillContext } from "./m5-dot-context-assertions.ts";
import { codexDotScenario, messagesOf, restartCodexDot, sessionOf, tellNow, textOf, untilAll, type CodexDotScenario } from "./m5-a-codex-dot-helpers.ts";

let m: CodexDotScenario | null = null;
afterEach(async () => {
  await m?.sc.close();
  m?.fake.dispose();
  m = null;
});

/** 下一次 turn/start：RPC 照常确认、推 turn/started，但不推 userMessage 的 item/completed（inRollout 时 Codex 已经记进 rollout）。 */
function confirmWithoutUserMessage(c: CodexDotScenario, inRollout: boolean): void {
  const { fake } = c;
  fake.overrideOnce("turn/start", async (req, next) => {
    const out = await next();
    const thread = fake.threads.get(String(req.params.threadId))!;
    const t = thread.active!;
    req.after.splice(0);
    req.after.push(() => {
      req.proc.send({ method: "turn/started", params: { threadId: thread.id, turn: { id: t.id, status: "inProgress", items: [], error: null } } });
      if (inRollout) t.userMessage(t.input, { emit: false });
    });
    return out;
  });
}

function deliveredCount(c: CodexDotScenario, deliveryId: string): number {
  return c.sc.events("delivery.updated").filter((e) => {
    const p = e.payload as { id: string; status: string };
    return p.id === deliveryId && p.status === "delivered";
  }).length;
}

/** 发第一条、让 turn/start 被确认但没推 userMessage，然后 OpenDots 崩溃重启。返回崩溃前的现场。 */
async function crashAfterConfirm(inRollout: boolean) {
  m = await codexDotScenario();
  const { sc, fake } = m;
  confirmWithoutUserMessage(m, inRollout);
  const d1 = await tellNow(m, "把上周的周报整理一下");
  const session = sessionOf(m);
  await untilAll(m, "这一轮开始了", () => sc.find("dotTurns", { sessionId: session.id }).length === 1);

  // RPC 确认了（turn/start 的响应回了、这一轮开始了），但没看到 userMessage：不算送达，也不记消息。
  expect(fake.turnInputs()).toHaveLength(1);
  const firstInput = fake.turnInputs()[0]!;
  expect(sc.get("deliveries", d1).status).toBe("pending");
  expect(messagesOf(m, session.id)).toEqual([]);
  expect(sc.find("dotTurns", { sessionId: session.id })[0]).toMatchObject({ endedAt: null });
  const thread = fake.dotThreads()[0]!;
  const oldToken = thread.mcp!.token;
  const oldProc = fake.processes[0]!;

  // OpenDots 崩溃（不收尾、不结束子进程），重启：残留的 app-server 被清理掉，恢复同一个线程再对账。
  const spawned = fake.waitSpawn();
  m = await restartCodexDot(m, true);
  const newProc = await spawned;
  return { d1, session, firstInput, thread, oldToken, oldProc, newProc };
}

test("110a RPC 确认后、item/completed 之前崩溃，rollout 里没有这一批：重启后对账对不上，同一个投递重发一次，只记一次送达", async () => {
  const { d1, session, firstInput, thread, oldToken, oldProc, newProc } = await crashAfterConfirm(false);
  const c = m!;
  const { sc, fake, dotId } = c;
  await untilAll(c, "重发后送达", () => sc.get("deliveries", d1).status === "delivered");

  // 旧进程被清理掉；新进程恢复同一个线程（不是新开），带新凭据；恢复后先用 thread/turns/list 对账。
  expect(oldProc.alive).toBe(false);
  expect(fake.processes).toEqual([oldProc, newProc]);
  expect(fake.dotThreads()).toEqual([thread]);
  expect(newProc.requests.map((r) => r.method)).toEqual([
    "initialize",
    "config/read",
    "thread/resume",
    "mcpServerStatus/list",
    "account/read",
    "thread/turns/list",
    "turn/start",
  ]);
  expect(thread.resumes).toHaveLength(1);
  expect(thread.resumes[0]).toMatchObject({ threadId: thread.id, excludeTurns: true, developerInstructions: session.systemPrompt });
  expect(thread.mcp!.token).not.toBe(oldToken);
  expect(sessionOf(c)).toMatchObject({ id: session.id, nativeThreadId: thread.id, brainGeneration: 2 });

  // 对不上：同一个投递重发（又是这个会话的第一次送达，开头内容照样在最前面），这次送达了。
  const inputs = fake.turnInputs();
  expect(inputs).toHaveLength(2);
  const env = parseEnvelope(inputs[1]!, session.nonce);
  expect(env.items.map((i) => i.kind)).toEqual(["platform_notice", "platform_notice", "user_profile", "memory_index", "status_board", "user_message"]);
  expectSkillContext(env.items, session);
  expect(env.items.at(-1)).toMatchObject({ attrs: { delivery: d1 }, body: "把上周的周报整理一下" });
  const initialItems = parseEnvelope(firstInput, session.nonce).items;
  expectSkillContext(initialItems, session);
  expect(initialItems.at(-1)).toMatchObject({ attrs: { delivery: d1 } });
  // rollout 里 d1 只有重发的那一次；平台只记一条 user 消息（重发的那段），只送达一次。
  expect(thread.userMessages()).toEqual([inputs[1]]);
  const users = messagesOf(c, session.id).filter((x) => x.role === "user");
  expect(users.map(textOf)).toEqual([inputs[1]]);
  expect(deliveredCount(c, d1)).toBe(1);

  // 上一轮没做完的记 aborted（平台重启），重发开的那一轮正常结束；Dot 回到 idle。
  const turns = sc.find("dotTurns", { sessionId: session.id }).sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));
  expect(turns.map((t) => t.errorKind)).toEqual(["aborted", null]);
  expect(turns[0]!.errorMessage).toMatch(/^平台重启/);
  expect(turns[0]!.endedAt).not.toBeNull();
  await untilAll(c, "Dot 回到 idle", () => sc.get("dots", dotId).status === "idle");
  expect(fake.errors).toEqual([]);
});

test("110b RPC 确认后、item/completed 之前崩溃，Codex 已经记进 rollout：重启后对账认出来，补记送达，不重发", async () => {
  const { d1, session, firstInput, thread, newProc } = await crashAfterConfirm(true);
  const c = m!;
  const { sc, fake, dotId } = c;
  await untilAll(c, "对账后送达", () => sc.get("deliveries", d1).status === "delivered");

  // 恢复同一个线程、对账；对上了就不再 turn/start。
  expect(newProc.requests.map((r) => r.method)).toEqual(["initialize", "config/read", "thread/resume", "mcpServerStatus/list", "account/read", "thread/turns/list"]);
  expect(fake.turnInputs()).toEqual([firstInput]);
  expect(thread.userMessages()).toEqual([firstInput]);

  // 对账补记：第 0 条 user 消息就是 rollout 里那段原文；投递只送达一次。
  const msgs = messagesOf(c, session.id);
  expect(msgs.map((x) => x.role)).toEqual(["user"]);
  expect(textOf(msgs[0]!)).toBe(firstInput);
  expect(sc.get("deliveries", d1)).toMatchObject({ status: "delivered", sessionId: session.id });
  expect(deliveredCount(c, d1)).toBe(1);

  // 上一轮记 aborted；没有新的一轮；Dot 回到 idle。
  const turns = sc.find("dotTurns", { sessionId: session.id });
  expect(turns.map((t) => t.errorKind)).toEqual(["aborted"]);
  expect(turns[0]!.errorMessage).toMatch(/^平台重启/);
  await untilAll(c, "Dot 回到 idle", () => sc.get("dots", dotId).status === "idle");
  expect(fake.errors).toEqual([]);
});
