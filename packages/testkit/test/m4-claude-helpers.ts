// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 93、94、105、107 共用的小工具（m4-spec 12.5）：带假 Claude runner 的场景、启用内置 Claude 条目、
// 经 Dot 的 agent_spawn 派 Claude Agent 并由你批准、连假 runner 的轮次脚本一起等系统停下来。
// 假 runner（packages/testkit/src/fake-claude-runner.ts）说的是 runner 协议，后面是真的 adapter-claude、核心、后台。
import { CLAUDE_RUNTIME_ID, ids } from "@opendots/contracts";
import { FakeClaudeRunner, Scenario, type ClaudeTurnScript, type FakeClaudeSession, type ScenarioOptions } from "../src/index.ts";

/** 场景里用的 Anthropic 密钥名和假密钥（只交给代理，测试不连外网）。 */
export const ANTHROPIC_SECRET = "anthropic-test";
export const ANTHROPIC_KEY = "sk-ant-api03-fake-key-for-scenarios-0000000000";

/** 和真的 runner 一样的说明（claude-runner/src/turns.ts 的 DROPPED_STEERS_NOTICE）。 */
export const DROPPED_STEERS_NOTICE = "这几条插话随中断一起停下，没有被处理";

/** 一个场景加一个假 Claude runner：createDrivers.claude 用假 runner 建真的 adapter-claude，检测也走假 runner。 */
export async function claudeScenario(o: { script?: ClaudeTurnScript; scenario?: ScenarioOptions } = {}): Promise<{ sc: Scenario; fake: FakeClaudeRunner }> {
  const fake = new FakeClaudeRunner(o.script ? { script: o.script } : {});
  const base = o.scenario ?? {};
  const sc = await Scenario.create({
    ...base,
    createDrivers: { ...base.createDrivers, claude: fake.factory() },
    app: { ...base.app, runtimeBindings: { ...base.app?.runtimeBindings, probeClaudeRuntime: fake.probeClaudeRuntime } },
  });
  return { sc, fake };
}

/**
 * 等系统停下来，连假 Claude runner 的轮次脚本一起等（Scenario.settle 只等 FakeCodex 的脚本）：
 * 脚本跑完又会引出新的事件、新的轮次，所以来回等到事件序号不再变。
 */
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

/** 先连假 runner 一起停下来，再断言条件成立；不成立时带上最近的事件和假 runner 的脚本错误。 */
export async function untilAll(sc: Scenario, fake: FakeClaudeRunner, what: string, cond: () => boolean): Promise<void> {
  await settleAll(sc, fake);
  if (!cond()) {
    const errs = fake.errors.map((e) => String((e as Error).stack ?? e)).join("\n");
    throw new Error(`等不到：${what}\n假 runner 脚本出错：${errs || "（没有）"}\n动作：\n${sc.openEffects()}\n最近的事件：\n${sc.recentEvents(25)}`);
  }
}

/** 你启用内置的 Claude 条目（API 密钥方式）：先存好密钥，再选密钥并打开开关；启用后检测一次（m4-spec 7.1），走假 runner。 */
export async function enableClaude(sc: Scenario, fake: FakeClaudeRunner): Promise<void> {
  await sc.putSecret(ANTHROPIC_SECRET, ANTHROPIC_KEY);
  await sc.run("user", {
    type: "runtime.update",
    payload: { runtimeId: CLAUDE_RUNTIME_ID, enabled: true, modelApi: { upstreamUrl: "https://api.anthropic.com", secretName: ANTHROPIC_SECRET, useProxy: true } },
  });
  await untilAll(sc, fake, "Claude 条目检测完、可用", () => sc.get("agentRuntimes", CLAUDE_RUNTIME_ID).status.state === "ready");
}

/** agent_spawn 的工具结果（m4-spec 8.1）。 */
export interface SpawnResult {
  agentId: string;
  status: string;
  queuedReason: string | null;
  approvalRequestId: string | null;
  agent?: string;
  level?: string;
  note?: string;
}

/**
 * Dot 用 agent_spawn 派一个 Claude Agent（agent 参数填 claude）。Claude 的所有档位派活都要你批准（m4-spec 3.5），
 * 你批准后等它开出会话、跑起第一轮。返回工具结果、Agent 编号和假 runner 里的会话。
 */
export async function spawnClaude(
  sc: Scenario,
  fake: FakeClaudeRunner,
  o: { title: string; brief?: string; preset?: "read_only" | "ask" | "workspace_write" | "full_access"; workspaceId?: string },
): Promise<{ spawn: SpawnResult; agentId: string; sess: FakeClaudeSession }> {
  const workspaceId = o.workspaceId ?? sc.find("workspaces", { kind: "project_root" })[0]!.id;
  const spawn = await sc.dotTool<SpawnResult>("agent_spawn", {
    title: o.title,
    brief: o.brief ?? `${o.title}。完成后用 submit_report 汇报。`,
    workspaceId,
    preset: o.preset ?? "workspace_write",
    agent: "claude",
  });
  if (!spawn.agentId) throw new Error(`Dot 没有派出「${o.title}」：${JSON.stringify(spawn)}`);
  if (!spawn.approvalRequestId) throw new Error(`派 Claude Agent 没有要你批准：${JSON.stringify(spawn)}`);
  await sc.run("user", { type: "request.respond", payload: { requestId: spawn.approvalRequestId, by: "user", optionId: "approve", text: null } });
  const sess = await fake.waitSession(spawn.agentId);
  await untilAll(sc, fake, `「${o.title}」跑起第一轮`, () => sess.turns.length >= 1 && sc.get("agents", spawn.agentId).status !== "starting");
  return { spawn, agentId: spawn.agentId, sess };
}

/** 假 runner 会话里的一条统一事件条目（编号照真的 runner：itm:claude:<agentId>:<原生编号>）。 */
export function claudeItemId(agentId: string, nativeId: string): string {
  return ids.driverItem("claude", agentId, nativeId);
}

/**
 * 照真的 runner（claude-runner/src/session.ts 的 apply）发"随中断一起停下的插话"那条 notice 条目（m4-spec 5.8）：
 * 列出插话原文，编号照 mapper.notice（od-notice-g<代次>-<序号>）。真的 runner 在 turn.terminal 之前发它。
 */
export function droppedSteersNotice(sess: FakeClaudeSession, turnId: string, dropped: string[], seq = 1): string {
  const list = dropped.map((t) => `- ${t.length > 200 ? `${t.slice(0, 200)}…` : t}`).join("\n");
  const nativeId = `od-notice-g${sess.params.generation}-${seq}`;
  sess.event({
    type: "item.updated",
    turnId,
    item: {
      id: claudeItemId(sess.agentId, nativeId),
      nativeId,
      type: "notice",
      status: "completed",
      text: `${DROPPED_STEERS_NOTICE}：\n${list}`,
      command: null,
      cwd: null,
      exitCode: null,
      output: null,
      files: null,
      requestId: null,
    },
  });
  return nativeId;
}

/**
 * 假 runner 收到 turn.interrupt 时先跑 `before`，再照它原来的样子结束这一轮（下一拍发 turn.terminal interrupted）。
 * 假 runner 的中断不会停下正在跑的命令、也没有"随中断一起停下的插话"这一步；场景在 `before` 里照真的 runner 补上
 * （命令条目转为失败、发 notice），事件顺序和真的一样：都在 turn.terminal 之前。只换这个会话对象上的 onInterrupt，假 runner 本身不改。
 */
export function beforeInterruptEnds(sess: FakeClaudeSession, before: (turnId: string) => void): void {
  const orig = sess.onInterrupt.bind(sess);
  sess.onInterrupt = (p: { turnId: string }) => {
    if (sess.activeTurnId === p.turnId) before(p.turnId);
    return orig(p);
  };
}
