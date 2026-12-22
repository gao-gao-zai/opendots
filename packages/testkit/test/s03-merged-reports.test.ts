// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 3（9.4）：两个 Agent 几乎同时汇报，Dot 一轮处理，投递拼成一条消息（D-143 第 3 点、D-97、D-117、3.2）。
import { afterEach, expect, test } from "vitest";
import { Scenario, fauxAssistantMessage, fauxToolCall, textOf, type TurnScript } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

/** 一个可以从测试里放行的闸门。 */
class Gate {
  readonly entered: Promise<void>;
  private enter!: () => void;
  private readonly opened: Promise<void>;
  open!: () => void;
  constructor() {
    this.entered = new Promise((r) => (this.enter = r));
    this.opened = new Promise((r) => (this.open = r));
  }
  async pass(): Promise<void> {
    this.enter();
    await this.opened;
  }
}

/** 等某个状态出现：每提交一条事件检查一次（不 sleep、不轮询时间）。 */
function waitFor(sc: Scenario, cond: () => boolean): Promise<void> {
  if (cond()) return Promise.resolve();
  return new Promise((resolve) => {
    const off = sc.app.bus.subscribe(() => {
      if (cond()) {
        off();
        resolve();
      }
    });
  });
}

function nonce(sc: Scenario): string {
  return sc.get("dotSessions", sc.get("dots", sc.dotId).currentSessionId!).nonce;
}

/** 上下文里（按顺序）role 为 user 的消息文字。 */
function userTexts(ctx: { messages: unknown[] }): string[] {
  return ctx.messages.filter((m) => (m as { role?: string }).role === "user").map(textOf);
}

/** Dot 在同一条回复里派两个只读 Agent 到项目目录。afterSpawn 是派完之后那一步的回复。 */
function scriptSpawnTwo(sc: Scenario, afterSpawn: Parameters<Scenario["model"]["script"]>[0]): void {
  const root = sc.find("workspaces", { kind: "project_root" })[0]!;
  const spawn = (title: string) =>
    fauxToolCall("agent_spawn", { title, brief: `${title}，完成后用 submit_report 汇报。`, workspaceId: root.id, preset: "read_only" });
  sc.model.script(fauxAssistantMessage([spawn("查前端"), spawn("查后端")]), afterSpawn);
}

test("场景 3：两个 Agent 同时结束这一轮，两条汇报拼成一条消息，Dot 一次请求处理完", async () => {
  // 两个 Agent 第一轮只说一句话、不结束，由测试让它们同时汇报。
  const script: TurnScript = (sess, turn) => {
    if (turn.index === 0) sess.message("开始查");
  };
  s = await Scenario.create({ script });
  const sc = s;
  scriptSpawnTwo(sc, fauxAssistantMessage("两个 Agent 都派出去了。"));
  await sc.tell("前端和后端各派一个 Agent 去查");
  await sc.until("两个 Agent 都在跑", () => sc.find("agents", { status: "running" }).length === 2);
  const a = sc.one("agents", { title: "查前端" });
  const b = sc.one("agents", { title: "查后端" });
  const sa = sc.codex.session(a.id)!;
  const sb = sc.codex.session(b.id)!;
  const n0 = sc.model.requests.length;
  const turns0 = sc.find("dotTurns", { dotId: sc.dotId }).length;

  // 几乎同时：两边先交汇报，再紧挨着结束这一轮。
  await sa.submitReport({ summary: "前端：React 19，入口在 web/src/main.tsx" });
  await sb.submitReport({ summary: "后端：Hono 服务，入口在 server/src/main.ts" });
  sa.endTurn("completed");
  sb.endTurn("completed");
  await sc.until("两个 Agent 都交回了结果", () => sc.find("agents", { status: "completed" }).length === 2);

  const reports = sc.deliveries({ kind: "agent_report" });
  expect(reports.map((d) => d.agentId).sort()).toEqual([a.id, b.id].sort());
  for (const d of reports) {
    expect(d.source).toBe("agent");
    expect(d.status).toBe("delivered");
  }

  // Dot 只为这两条汇报发了一次模型请求（一轮处理）。
  const after = sc.model.requests.slice(n0);
  expect(after).toHaveLength(1);
  // 上下文的最后一条是一条消息、一个信封，里面依次是两条汇报（D-143 第 3 点）。
  const last = textOf(after[0]!.messages.at(-1));
  expect((after[0]!.messages.at(-1) as { role: string }).role).toBe("user");
  expect(last.split(`<<od:${nonce(sc)}:batch`)).toHaveLength(2);
  expect(last).toContain(`<<od:${nonce(sc)}:item source=agent kind=agent_report agent=${a.id}`);
  expect(last).toContain(`<<od:${nonce(sc)}:item source=agent kind=agent_report agent=${b.id}`);
  expect(last).toContain("前端：React 19");
  expect(last).toContain("后端：Hono 服务");
  expect(last.indexOf("前端：React 19")).toBeLessThan(last.indexOf("后端：Hono 服务"));
  // 两条汇报各只在上下文里出现一次。
  const users = userTexts(after[0]!);
  expect(users.filter((t) => t.includes("前端：React 19"))).toHaveLength(1);
  expect(users.filter((t) => t.includes("后端：Hono 服务"))).toHaveLength(1);
  // 落库的对话里也只多了一条 user 消息。
  const msgs = sc.find("dotMessages", { dotId: sc.dotId }).filter((m) => !m.excluded);
  const withReports = msgs.filter((m) => m.role === "user" && textOf(m.message).includes("前端：React 19"));
  expect(withReports).toHaveLength(1);
  expect(textOf(withReports[0]!.message)).toContain("后端：Hono 服务");
  expect(sc.find("dotTurns", { dotId: sc.dotId }).length).toBe(turns0 + 1);
});

test("场景 3：Dot 还在说话时两个 Agent 先后汇报，攒到下一个空档一次送进去，拼成一条消息", async () => {
  // 两个 Agent 一启动就交汇报、结束这一轮。
  const script: TurnScript = async (sess, turn) => {
    if (turn.index !== 0) return;
    const who = sess.input.agentId;
    await sess.submitReport({ summary: `汇报来自 ${who}` });
    sess.endTurn("completed");
  };
  s = await Scenario.create({ script });
  const sc = s;
  // 派完之后那一步回复卡住：Dot 正在运行，期间到达的投递只入队、不单独唤醒。
  const gate = new Gate();
  const seen: string[] = [];
  scriptSpawnTwo(sc, async () => {
    await gate.pass();
    return fauxAssistantMessage("两个 Agent 都派出去了。");
  });
  sc.model.fallback = (ctx) => {
    seen.push(textOf(ctx.messages.at(-1)));
    return fauxAssistantMessage("两边的结果都看到了。");
  };
  const told = sc.tell("前端和后端各派一个 Agent 去查");
  await gate.entered;
  await told;
  const n0 = sc.model.requests.length;

  // Dot 卡在模型请求里的时候，两个 Agent 跑完、交回汇报。
  await waitFor(sc, () => sc.deliveries({ kind: "agent_report" }).length === 2);
  const reports = sc.deliveries({ kind: "agent_report" });
  expect(reports.every((d) => d.status === "pending")).toBe(true);
  // 两条投递拼成了 pi 队列里的同一条消息（后到的替换先到的那条，3.2 第 3 步）。
  const peek = sc.app.dots.inspect(sc.dotId)!;
  expect([...(peek.queuedDeliveryIds ?? [])].sort()).toEqual(expect.arrayContaining(reports.map((d) => d.id).sort()));
  expect(peek.agent!.peekQueuedMessages()).toHaveLength(1);

  gate.open();
  await sc.until("两条汇报都送进了上下文", () => sc.deliveries({ kind: "agent_report" }).every((d) => d.status === "delivered"));

  // 派完那一步之后，只多了一次模型请求，它的最后一条消息同时带着两条汇报。
  expect(sc.model.requests.length).toBe(n0 + 1);
  expect(seen).toHaveLength(1);
  const [ra, rb] = reports.map((d) => d.agentId!);
  expect(seen[0]).toContain(`汇报来自 ${ra}`);
  expect(seen[0]).toContain(`汇报来自 ${rb}`);
  expect(seen[0]!.split(`<<od:${nonce(sc)}:batch`)).toHaveLength(2);
  // 整个上下文里每条汇报只出现一次。
  const users = userTexts(sc.model.requests.at(-1)!);
  expect(users.filter((t) => t.includes(`汇报来自 ${ra}`))).toHaveLength(1);
  expect(users.filter((t) => t.includes(`汇报来自 ${rb}`))).toHaveLength(1);
  expect(sc.find("agents", { status: "completed" })).toHaveLength(2);
});

test("场景 3：同波汇报夹杂五种内部回调，每条都让出后仍只有一次模型请求", async () => {
  s = await Scenario.create({ script: (sess, turn) => { if (turn.index === 0) sess.message("开始查"); } });
  const sc = s;
  scriptSpawnTwo(sc, fauxAssistantMessage("都派出去了"));
  await sc.tell("查前后端");
  await sc.until("两个 Agent 都在跑", () => sc.find("agents", { status: "running" }).length === 2);
  const a = sc.codex.session(sc.one("agents", { title: "查前端" }).id)!;
  const b = sc.codex.session(sc.one("agents", { title: "查后端" }).id)!;
  await a.submitReport({ summary: "混合回调前的汇报" });
  await b.submitReport({ summary: "混合回调后的汇报" });
  const n0 = sc.model.requests.length;
  // 只替换测试实例的调度时钟：每次检查都超预算，实际写盘快慢不影响复现。
  let tick = 0;
  const scheduling = (sc.app.bus as unknown as { deps: { monotonicNow?: () => number } }).deps;
  scheduling.monotonicNow = () => (tick += 10);
  a.endTurn("completed");
  const callbacks = (["runtime", "executor", "process", "timer", "watchdog"] as const).map((actor, i) => sc.app.bus.submit({
    commandId: `s03-mixed-${i}`, actor, issuedAt: "2026-11-15T00:00:00.000Z",
    body: { type: "notification.read", payload: { notificationId: `s03-absent-${i}` } },
  }));
  b.endTurn("completed");
  await Promise.all(callbacks);
  await sc.until("两条汇报都送达", () => sc.deliveries({ kind: "agent_report" }).filter((d) => d.status === "delivered").length === 2);
  const after = sc.model.requests.slice(n0);
  expect(after).toHaveLength(1);
  const last = textOf(after[0]!.messages.at(-1));
  expect(last).toContain("混合回调前的汇报");
  expect(last).toContain("混合回调后的汇报");
  expect(last.split(`<<od:${nonce(sc)}:batch`)).toHaveLength(2);
  expect(last.indexOf("混合回调前的汇报")).toBeLessThan(last.indexOf("混合回调后的汇报"));
});
