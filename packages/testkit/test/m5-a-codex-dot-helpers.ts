// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 108～114（m5-spec 12.4，A 块：Codex 当 Dot 的大脑）共用的小工具：带假 Codex app-server（Dot 模式，
// testkit/src/fake-codex.ts 的 FakeCodexAppServer）的场景、建一个 Codex 大脑的 Dot、发消息、连假 app-server 的脚本一起等停下来。
// 假 app-server 后面是真的 adapter-codex Dot 驱动、真的 ExternalDotRuntime、真的 /dot-mcp、核心、库。
import { CODEX_RUNTIME_ID, type Command, type DotMessage, type DotSession } from "@opendots/contracts";
import { FakeCodexAppServer, ManualClock, Scenario, type FakeCodexTurn, type ScenarioOptions } from "../src/index.ts";

export { CODEX_RUNTIME_ID };

/** OpenDotsOptions.dotBrains：Codex 换成假 app-server；外部大脑的定时器用场景的手动时钟，退避不等。 */
export function codexDotBrains(fake: FakeCodexAppServer, clock: ManualClock) {
  return { codex: fake.brainOverrides(), external: { timers: clock, retryDelaysMs: [0, 0, 0, 0, 0] } };
}

export interface CodexDotScenario {
  sc: Scenario;
  fake: FakeCodexAppServer;
  clock: ManualClock;
  dotId: string;
}

/** 一个场景加一个假 Codex app-server：等 rt:codex 探测完、dotToolCheck 记回来（m5-spec 3.3），再建一个 Codex 大脑的专业 Dot。 */
export async function codexDotScenario(o: { fake?: FakeCodexAppServer; scenario?: ScenarioOptions; name?: string } = {}): Promise<CodexDotScenario> {
  const fake = o.fake ?? new FakeCodexAppServer();
  const clock = new ManualClock();
  const base = o.scenario ?? {};
  const sc = await Scenario.create({ ...base, dots: [], clock, app: { ...base.app, dotBrains: codexDotBrains(fake, clock) } });
  fake.tracker = sc.codex;
  try {
    await sc.waitFor("rt:codex 的 dotToolCheck 记回来", () => sc.app.store.get("agentRuntimes", CODEX_RUNTIME_ID)?.status.dotToolCheck?.ok === true);
    await settleAll(sc, fake);
    const name = o.name ?? "码点";
    const r = (await sc.run("user", {
      type: "dot.create",
      payload: {
        workflowPolicy: "off",
        name,
        charter: "帮你管项目",
        model: null,
        projectIds: [sc.projectId],
        brain: { kind: "codex", runtimeId: CODEX_RUNTIME_ID, model: null, effort: null, contextWindow: null },
      },
    })) as { dotId: string };
    sc.dotId = r.dotId;
    sc.dots[name] = r.dotId;
    await settleAll(sc, fake);
    return { sc, fake, clock, dotId: r.dotId };
  } catch (e) {
    await sc.close().catch(() => {});
    fake.dispose();
    throw e;
  }
}

/**
 * 崩溃（或正常）重启 OpenDots：同一个假 app-server、同一个时钟接着用（线程在假 app-server 上，跨重启都在）。
 * 和 codexDotScenario 开头一样，等这次启动的 rt:codex 探测落库、现在的 dotToolCheck 是这个版本的、通过再返回。版本没变时
 * 启动的探测留着存着的结论（core 的 runtime.probe_result，m5-spec 3.3），探测落库就成立；版本变了的（测试换了假 Codex 的版本）
 * 要等平台在后台重跑核对再记回来，这次重跑不在 settle 等的那几样里（不是动作、不是 Agent、不是 Dot 的一轮），所以照条件等。
 */
export async function restartCodexDot(m: CodexDotScenario, crash: boolean): Promise<CodexDotScenario> {
  const since = m.sc.app.store.lastSequence();
  const sc = await m.sc.restart({ crash, app: { dotBrains: codexDotBrains(m.fake, m.clock) } });
  m.fake.tracker = sc.codex;
  try {
    await sc.waitFor("重启后 rt:codex 探测完、dotToolCheck 记回来", () => codexProbedSince(sc, since));
  } catch (e) {
    await sc.close().catch(() => {});
    throw e;
  }
  return { ...m, sc };
}

/** since 之后 rt:codex 有过探测结果（runtime.updated），而且现在的 dotToolCheck 是现在这个版本的、通过。 */
function codexProbedSince(sc: Scenario, since: number): boolean {
  const probed = sc.events("runtime.updated").some((e) => e.sequence > since && (e.payload as { id?: string }).id === CODEX_RUNTIME_ID);
  if (!probed) return false;
  const st = sc.app.store.get("agentRuntimes", CODEX_RUNTIME_ID)?.status;
  return !!st?.dotToolCheck?.ok && st.dotToolCheck.version === st.version;
}

/** 连假 app-server 的脚本、请求处理一起等系统停下来（来回等到事件序号不再变）。 */
export async function settleAll(sc: Scenario, fake: FakeCodexAppServer): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const before = sc.app.store.lastSequence();
    await fake.idle();
    await sc.settle();
    await fake.idle();
    if (sc.app.store.lastSequence() === before) return;
  }
  throw new Error("系统一直没有停下来（假 app-server 的脚本还在引出新事件）");
}

/** 先一起停下来，再断言条件成立；不成立时带上最近的事件、在跑的动作和假 app-server 的脚本错误。 */
export async function untilAll(m: CodexDotScenario, what: string, cond: () => boolean): Promise<void> {
  await settleAll(m.sc, m.fake);
  if (!cond()) {
    const errs = m.fake.errors.map((e) => String((e as Error).stack ?? e)).join("\n");
    throw new Error(`等不到：${what}\n假 app-server 脚本出错：${errs || "（没有）"}\n动作：\n${m.sc.openEffects()}\n最近的事件：\n${m.sc.recentEvents(30)}`);
  }
}

/** 你给 Dot 发一条消息，推过合并窗口（executor.steerMergeWindowMs），不等停下来。返回投递编号。 */
export async function tellNow(m: CodexDotScenario, text: string): Promise<string> {
  const r = (await m.sc.run("user", { type: "dot.message.send", payload: { dotId: m.dotId, text } })) as { deliveryId: string };
  m.clock.advance(m.sc.app.store.settings().executor.steerMergeWindowMs);
  return r.deliveryId;
}

/** 你给 Dot 发一条消息，等它处理完。返回投递编号。 */
export async function tell(m: CodexDotScenario, text: string): Promise<string> {
  const id = await tellNow(m, text);
  await settleAll(m.sc, m.fake);
  return id;
}

/**
 * 发一条消息，让它开的那一轮停在进行中（先把 fake.script 设成 null）：等到这一批送达，返回这一轮和投递编号。
 */
export async function tellAndHold(m: CodexDotScenario, text: string): Promise<{ turn: FakeCodexTurn; deliveryId: string }> {
  const next = m.fake.waitTurn((t) => t.kind === "turn");
  const deliveryId = await tellNow(m, text);
  const turn = await next;
  await untilAll(m, `「${text}」送达`, () => m.sc.get("deliveries", deliveryId).status === "delivered");
  return { turn, deliveryId };
}

/** Dot 现在的会话。 */
export function sessionOf(m: CodexDotScenario): DotSession {
  const dot = m.sc.get("dots", m.dotId);
  if (!dot.currentSessionId) throw new Error("Dot 还没有会话");
  return m.sc.get("dotSessions", dot.currentSessionId);
}

/** 一个会话的全部消息（按序号）。 */
export function messagesOf(m: CodexDotScenario, sessionId: string): DotMessage[] {
  return m.sc.app.store.dotMessages(sessionId, -1, 10_000);
}

/** 一条消息里的文字（user 的文字段按换行连起来，toolResult 的文字段，system 的 content）。 */
export function textOf(msg: DotMessage): string {
  const m = msg.message as { content?: unknown };
  if (typeof m.content === "string") return m.content;
  if (!Array.isArray(m.content)) return "";
  return (m.content as { type?: string; text?: string }[])
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text!)
    .join("\n");
}

/**
 * 把某一类命令挡在总线门口（包一层 bus.submit），直到 release：用来让一次 MCP 工具调用停在执行中。
 * entered 在第一次被挡住时兑现。release 之后恢复原来的 submit。
 */
export function holdCommand(sc: Scenario, type: string): { entered: Promise<void>; release: () => void } {
  const bus = sc.app.bus;
  const orig = bus.submit;
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  let enter!: () => void;
  const entered = new Promise<void>((r) => (enter = r));
  bus.submit = async (cmd: Command) => {
    if (cmd.body.type === type) {
      enter();
      await gate;
    }
    return orig.call(bus, cmd);
  };
  return {
    entered,
    release: () => {
      bus.submit = orig;
      open();
    },
  };
}

/** 这个命令类型被接受的回执（命令编号按先后）。 */
export function acceptedCommands(sc: Scenario, type: string): string[] {
  return (
    sc.app.db.raw.prepare("SELECT command_id FROM command_receipts WHERE command_type = ? AND status = 'accepted' ORDER BY rowid").all(type) as { command_id: string }[]
  ).map((r) => r.command_id);
}
