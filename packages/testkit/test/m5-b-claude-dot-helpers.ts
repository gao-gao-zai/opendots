// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 122～127、129（m5-spec 12.4，B 块：Claude 当 Dot 的大脑）共用的小工具：带假 Claude runner（协议 v2，Dot 模式，
// testkit/src/fake-claude-runner.ts）的场景、启用内置 Claude 条目、建一个 Claude 大脑的 Dot、发消息、连假 runner 的脚本一起等停下来。
// 假 runner 后面是真的 adapter-claude Dot 驱动、server 的启动参数（runtimes/claude-dot.ts）、真的 ExternalDotRuntime、
// 真的 /dot-mcp、核心、库。不调模型、不连外网、不碰 ~/.claude：假 runner 只连 127.0.0.1 上的平台。
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { CLAUDE_RUNTIME_ID, type DotMessage, type DotSession } from "@opendots/contracts";
import type { OpenDotsOptions } from "@opendots/server";
import { FakeClaudeRunner, ManualClock, Scenario, type FakeClaudeDotSession, type FakeClaudeRunnerOptions, type ScenarioOptions } from "../src/index.ts";
import { ANTHROPIC_KEY, ANTHROPIC_SECRET } from "./m4-claude-helpers.ts";

export { ANTHROPIC_KEY, ANTHROPIC_SECRET, CLAUDE_RUNTIME_ID };

export const CLAUDE_BRAIN = { kind: "claude", runtimeId: CLAUDE_RUNTIME_ID, model: null, effort: null, contextWindow: null } as const;

/** OpenDotsOptions 里和假 runner 有关的：Agent 的驱动和检测、Dot 的驱动；外部大脑的定时器用场景的手动时钟，退避不等。 */
export function claudeApp(fake: FakeClaudeRunner, clock: ManualClock): Partial<OpenDotsOptions> {
  return {
    createDrivers: { claude: fake.factory() },
    runtimeBindings: { probeClaudeRuntime: fake.probeClaudeRuntime },
    dotBrains: { claude: fake.dotOverrides(), external: { timers: clock, retryDelaysMs: [0, 0, 0, 0, 0] } },
  };
}

export interface ClaudeDotScenario {
  sc: Scenario;
  fake: FakeClaudeRunner;
  clock: ManualClock;
  dotId: string;
}

export interface ClaudeDotScenarioOptions {
  fake?: FakeClaudeRunner;
  runner?: FakeClaudeRunnerOptions;
  scenario?: ScenarioOptions;
  name?: string;
  /** 订阅登录（不走代理、花费 unmetered）；默认 API 密钥经代理。 */
  subscription?: boolean;
  /** false 时只启用条目、不建 Dot（dotId 为空串）。 */
  createDot?: boolean;
}

/** 一个场景加一个假 Claude runner：启用内置 Claude 条目（检测走假 runner），再建一个 Claude 大脑的专业 Dot。 */
export async function claudeDotScenario(o: ClaudeDotScenarioOptions = {}): Promise<ClaudeDotScenario> {
  const fake = o.fake ?? new FakeClaudeRunner(o.runner ?? {});
  const clock = new ManualClock();
  const base = o.scenario ?? {};
  const app = claudeApp(fake, clock);
  const sc = await Scenario.create({ ...base, dots: [], clock, app: { ...base.app, ...app, runtimeBindings: { ...base.app?.runtimeBindings, ...app.runtimeBindings } } });
  try {
    await enableClaudeRuntime(sc, fake, o.subscription === true);
    const m: ClaudeDotScenario = { sc, fake, clock, dotId: "" };
    if (o.createDot !== false) m.dotId = await createClaudeDot(m, o.name ?? "克点");
    return m;
  } catch (e) {
    await sc.close().catch(() => {});
    throw e;
  }
}

/** 订阅登录的条目的配置目录（场景的临时目录里，不碰 ~/.claude）。 */
export function subscriptionConfigDir(sc: Scenario): string {
  return join(sc.root, "claude-subscription");
}

/** 你启用内置的 Claude 条目：API 密钥经代理（默认），或者订阅登录（配置目录在场景的临时目录里）。启用后检测一次，走假 runner。 */
export async function enableClaudeRuntime(sc: Scenario, fake: FakeClaudeRunner, subscription = false): Promise<void> {
  if (subscription) {
    const configDir = subscriptionConfigDir(sc);
    mkdirSync(configDir, { recursive: true });
    await sc.run("user", {
      type: "runtime.update",
      payload: { runtimeId: CLAUDE_RUNTIME_ID, enabled: true, claude: { auth: "subscription", configDir, executable: null }, modelApi: null },
    });
  } else {
    await sc.putSecret(ANTHROPIC_SECRET, ANTHROPIC_KEY);
    await sc.run("user", {
      type: "runtime.update",
      payload: { runtimeId: CLAUDE_RUNTIME_ID, enabled: true, modelApi: { upstreamUrl: "https://api.anthropic.com", secretName: ANTHROPIC_SECRET, useProxy: true } },
    });
  }
  await sc.waitFor("Claude 条目检测完、可用", () => sc.get("agentRuntimes", CLAUDE_RUNTIME_ID).status.state === "ready");
  await settleAll(sc, fake);
}

/** 你建一个 Claude 大脑的专业 Dot。返回编号（也记进 sc.dotId、sc.dots）。 */
export async function createClaudeDot(m: Omit<ClaudeDotScenario, "dotId">, name: string): Promise<string> {
  const r = (await m.sc.run("user", {
    type: "dot.create",
    payload: { workflowPolicy: "off", name, charter: "帮你管项目", model: null, projectIds: [m.sc.projectId], brain: CLAUDE_BRAIN },
  })) as { dotId: string };
  m.sc.dotId ??= r.dotId;
  m.sc.dots[name] = r.dotId;
  await settleAll(m.sc, m.fake);
  return r.dotId;
}

/** 崩溃（或正常）重启 OpenDots：同一个假 runner、同一个时钟接着用（会话记录在假 runner 上，跨重启都在）。 */
export async function restartClaudeDot(m: ClaudeDotScenario, crash: boolean): Promise<ClaudeDotScenario> {
  const sc = await m.sc.restart({ crash, app: claudeApp(m.fake, m.clock) });
  return { ...m, sc };
}

/** 连假 runner 的脚本一起等系统停下来（来回等到事件序号不再变）。 */
export async function settleAll(sc: Scenario, fake: FakeClaudeRunner): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const before = sc.app.store.lastSequence();
    await fake.idle();
    await sc.settle();
    await fake.idle();
    if (sc.app.store.lastSequence() === before) return;
  }
  throw new Error("系统一直没有停下来（假 Claude runner 的脚本还在引出新事件）");
}

/** 先一起停下来，再断言条件成立；不成立时带上最近的事件、在跑的动作和假 runner 的脚本错误。 */
export async function untilAll(m: Pick<ClaudeDotScenario, "sc" | "fake">, what: string, cond: () => boolean): Promise<void> {
  await settleAll(m.sc, m.fake);
  if (!cond()) {
    const errs = m.fake.errors.map((e) => String((e as Error).stack ?? e)).join("\n");
    throw new Error(`等不到：${what}\n假 runner 脚本出错：${errs || "（没有）"}\n动作：\n${m.sc.openEffects()}\n最近的事件：\n${m.sc.recentEvents(30)}`);
  }
}

/** 你给 Dot 发一条消息，推过合并窗口（executor.steerMergeWindowMs），不等停下来。返回投递编号。 */
export async function tellNow(m: ClaudeDotScenario, text: string, dotId = m.dotId): Promise<string> {
  const r = (await m.sc.run("user", { type: "dot.message.send", payload: { dotId, text } })) as { deliveryId: string };
  m.clock.advance(m.sc.app.store.settings().executor.steerMergeWindowMs);
  return r.deliveryId;
}

/** 你给 Dot 发一条消息，等它处理完。返回投递编号。 */
export async function tell(m: ClaudeDotScenario, text: string, dotId = m.dotId): Promise<string> {
  const id = await tellNow(m, text, dotId);
  await settleAll(m.sc, m.fake);
  return id;
}

/** 这个 Dot 在假 runner 上最近的会话（没有就报错）。 */
export function runnerSession(m: ClaudeDotScenario, dotId = m.dotId): FakeClaudeDotSession {
  const s = m.fake.dotSession(dotId);
  if (!s) throw new Error(`Dot ${dotId} 在假 runner 上还没有会话`);
  return s;
}

/** Dot 现在的会话。 */
export function sessionOf(m: Pick<ClaudeDotScenario, "sc" | "dotId">, dotId = m.dotId): DotSession {
  const dot = m.sc.get("dots", dotId);
  if (!dot.currentSessionId) throw new Error("Dot 还没有会话");
  return m.sc.get("dotSessions", dot.currentSessionId);
}

/** 一个会话的全部消息（按序号）。 */
export function messagesOf(m: Pick<ClaudeDotScenario, "sc">, sessionId: string): DotMessage[] {
  return m.sc.app.store.dotMessages(sessionId, -1, 10_000);
}

/** 一条消息里的文字（user 的文字段按换行连起来，toolResult 的文字段，system 的 content）。 */
export function textOf(msg: DotMessage): string {
  const x = msg.message as { content?: unknown };
  if (typeof x.content === "string") return x.content;
  if (!Array.isArray(x.content)) return "";
  return (x.content as { type?: string; text?: string }[])
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text!)
    .join("\n");
}

/** 推给 CLI 的一条消息的文字（content 是字符串或文字段）。 */
export function sdkText(message: { message: { content: unknown } }): string {
  const c = message.message.content;
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return (c as { type?: string; text?: string }[])
    .filter((b) => b.type === "text")
    .map((b) => b.text ?? "")
    .join("\n");
}
