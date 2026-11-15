// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 11（9.4）：同一次工具调用重放两次，只派出一个 Agent；重启后补回真实的工具结果（D-144、D-163）。
// Dot 工具调用的命令编号是 cmd:dot:<会话编号>:<消息序号>:<调用序号>（3.6），不依赖模型给的 toolCallId。
import { existsSync, readFileSync } from "node:fs";
import { afterEach, expect, test } from "vitest";
import type { Command, CommandOutcome } from "@opendots/contracts";
import { Scenario, fauxAssistantMessage, fauxToolCall, lastToolResult, textOf } from "../src/index.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const RESTART_TOOL_TEXT = "平台重启，这个工具调用没有执行，需要的话请重新调用";

const REJECTED = (cmd: Command, message: string): CommandOutcome => ({ status: "rejected", commandId: cmd.commandId, code: "internal", message, duplicate: false });

/**
 * 截住第一条满足条件的提交：不进总线、不落库，一直挂着，直到 release（模拟"进程在这一步时崩溃"）。
 */
function holdSubmit(sc: Scenario, pred: (c: Command) => boolean): { reached: Promise<Command>; release: () => void } {
  const bus = sc.app.bus;
  const orig = bus.submit.bind(bus);
  let onReached!: (c: Command) => void;
  const reached = new Promise<Command>((r) => (onReached = r));
  let held: { cmd: Command; resolve: (o: CommandOutcome) => void } | null = null;
  let taken = false;
  bus.submit = (cmd: Command) => {
    if (!taken && pred(cmd)) {
      taken = true;
      onReached(cmd);
      return new Promise<CommandOutcome>((resolve) => (held = { cmd, resolve }));
    }
    return orig(cmd);
  };
  return {
    reached,
    release: () => {
      const h = held as { cmd: Command; resolve: (o: CommandOutcome) => void } | null;
      h?.resolve(REJECTED(h.cmd, "模拟崩溃：没有写进数据库"));
    },
  };
}

/**
 * 模拟崩溃：从这一刻起旧服务的提交一律写不进数据库（进程已经死了），再不走正常退出地关掉、对同一个数据目录重新启动。
 * 截住的提交在 DotRuntime 停下之后才放开，免得它在旧服务里自己补救。
 */
async function crashRestart(sc: Scenario, release: () => void): Promise<Scenario> {
  sc.app.bus.submit = async (cmd: Command) => REJECTED(cmd, "模拟崩溃");
  const dots = sc.app.dots;
  const stop = dots.stop.bind(dots);
  dots.stop = () => {
    const p = stop();
    release();
    return p;
  };
  return sc.restart({ crash: true });
}

/** 等到某个状态出现：每发布一个事件检查一次条件（不轮询、不 sleep）。 */
function waitFor(sc: Scenario, cond: () => boolean): Promise<void> {
  if (cond()) return Promise.resolve();
  return new Promise((resolve) => {
    const off = sc.app.bus.subscribe(() => {
      if (!cond()) return;
      off();
      resolve();
    });
  });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
  const stat = `/proc/${pid}/stat`;
  if (!existsSync(stat)) return false;
  return !/^\d+ \(.*\) Z /.test(readFileSync(stat, "utf8"));
}

function sessionId(sc: Scenario): string {
  return sc.get("dots", sc.dotId).currentSessionId!;
}

function messages(sc: Scenario): { ordinal: number; role: string; excluded: boolean; message: unknown }[] {
  return sc.app.store.dotMessages(sessionId(sc), -1, 10_000);
}

/** 第 n 条（从 0 数）带工具调用的 assistant 消息的序号。 */
function assistantOrdinal(sc: Scenario, n = 0): number {
  const rows = messages(sc).filter((m) => m.role === "assistant" && JSON.stringify(m.message).includes('"toolCall"'));
  return rows[n]!.ordinal;
}

function spawnArgs(sc: Scenario, extra: Record<string, unknown> = {}) {
  const root = sc.find("workspaces", { kind: "project_root" })[0]!;
  return { title: "读 README", brief: "读一下 README.md，用 submit_report 交回摘要。", workspaceId: root.id, preset: "read_only", ...extra };
}

/** 和 Dot 的 agent_spawn 工具提交的命令一样的写法（3.6）。 */
function spawnBody(sc: Scenario) {
  const root = sc.find("workspaces", { kind: "project_root" })[0]!;
  return {
    type: "agent.spawn" as const,
    payload: { dotId: sc.dotId, workspaceId: root.id, title: "读 README", brief: "读一下 README.md，用 submit_report 交回摘要。", preset: "read_only" as const },
  };
}

test("场景 11：同一次工具调用的命令编号再提交两次，命中回执，只派出一个 Agent", async () => {
  s = await Scenario.create();
  const sc = s;
  sc.model.script(fauxAssistantMessage(fauxToolCall("agent_spawn", spawnArgs(sc))), fauxAssistantMessage("已经派出去了。"));
  await sc.tell("帮我看看 README 讲了什么");
  await sc.until("派出一个 Agent", () => sc.find("agents").length === 1);

  const agent = sc.one("agents");
  const sid = sessionId(sc);
  const ord = assistantOrdinal(sc);
  const cmdId = `cmd:dot:${sid}:${ord}:0`;
  // 命令编号由平台按"会话编号 + 消息序号 + 调用序号"生成（3.6、D-163），回执里是真实的结果。
  const receipt = sc.app.store.receipt(cmdId);
  expect(receipt?.status).toBe("accepted");
  expect(receipt?.commandType).toBe("agent.spawn");
  expect((receipt!.result as { agentId: string }).agentId).toBe(agent.id);
  // Dot 拿到的工具结果就是回执里的结果。
  const seen = sc.model.requests.at(-1)!;
  expect(lastToolResult<{ agentId: string }>(seen, "agent_spawn").agentId).toBe(agent.id);

  // 同一个编号重放两次：都按原结果返回（duplicate），不再执行。
  const starts = sc.codex.sessions.length;
  for (let i = 0; i < 2; i++) {
    const out = await sc.try("dot", spawnBody(sc), cmdId);
    expect(out.status).toBe("accepted");
    if (out.status !== "accepted") continue;
    expect(out.duplicate).toBe(true);
    expect(out.result).toEqual(receipt!.result);
  }
  await sc.settle();
  expect(sc.find("agents")).toHaveLength(1);
  expect(sc.codex.sessions.length).toBe(starts);
  expect(sc.events("agent.updated").filter((e) => (e.payload as { id: string }).id !== agent.id)).toHaveLength(0);
});

test("场景 11：toolCallId 不唯一也不会互相去重：编号按消息序号和调用序号区分（D-163）", async () => {
  s = await Scenario.create();
  const sc = s;
  // 有的供应商不给 toolCallId（pi 用空串），有的只在一条消息里唯一：两条消息、同一条消息里都用同一个 id。
  sc.model.script(
    fauxAssistantMessage([
      fauxToolCall("agent_spawn", spawnArgs(sc, { title: "甲" }), { id: "" }),
      fauxToolCall("agent_spawn", spawnArgs(sc, { title: "乙" }), { id: "" }),
    ]),
    fauxAssistantMessage(fauxToolCall("agent_spawn", spawnArgs(sc, { title: "丙" }), { id: "" })),
    fauxAssistantMessage("派了三个。"),
  );
  await sc.tell("派三个 Agent 分头看");
  await sc.until("派出三个 Agent", () => sc.find("agents").length === 3);

  const sid = sessionId(sc);
  const o1 = assistantOrdinal(sc, 0);
  const o2 = assistantOrdinal(sc, 1);
  const titleOf = (id: string) => sc.get("agents", (sc.app.store.receipt(id)!.result as { agentId: string }).agentId).title;
  expect(titleOf(`cmd:dot:${sid}:${o1}:0`)).toBe("甲");
  expect(titleOf(`cmd:dot:${sid}:${o1}:1`)).toBe("乙");
  expect(titleOf(`cmd:dot:${sid}:${o2}:0`)).toBe("丙");
  expect(new Set(sc.find("agents").map((a) => a.title))).toEqual(new Set(["甲", "乙", "丙"]));
});

test("场景 11：带相同 dedupeKey 的派活返回原来那个 Agent（语义去重，3.6）", async () => {
  s = await Scenario.create();
  const sc = s;
  sc.model.script(
    fauxAssistantMessage(fauxToolCall("agent_spawn", spawnArgs(sc, { dedupeKey: "readme-summary" }))),
    fauxAssistantMessage(fauxToolCall("agent_spawn", spawnArgs(sc, { dedupeKey: "readme-summary", title: "再读一次 README" }))),
    fauxAssistantMessage("好的。"),
  );
  await sc.tell("帮我看看 README");
  await sc.until("两次派活都返回了", () => sc.model.requests.length >= 3);
  const agents = sc.find("agents");
  expect(agents).toHaveLength(1);
  const second = lastToolResult<{ agentId: string; deduplicated?: boolean }>(sc.model.requests[2]!, "agent_spawn");
  expect(second.agentId).toBe(agents[0]!.id);
  expect(second.deduplicated).toBe(true);
});

test("场景 11：命令已提交、工具结果还没落库就崩溃：重启后按回执补上真实结果，不重复派活（D-144 第 1 点）", async () => {
  s = await Scenario.create();
  const sc = s;
  sc.model.script(fauxAssistantMessage(fauxToolCall("agent_spawn", spawnArgs(sc))));
  const hold = holdSubmit(sc, (c) => c.body.type === "dot.message.append" && c.body.payload.role === "toolResult");
  await sc.tell("帮我看看 README 讲了什么");
  await hold.reached;

  // 此刻：agent.spawn 已经提交（有回执、Agent 已建好），工具结果还没进 dot_messages。
  const sid = sessionId(sc);
  const ord = assistantOrdinal(sc);
  const cmdId = `cmd:dot:${sid}:${ord}:0`;
  const receipt = sc.app.store.receipt(cmdId);
  expect(receipt?.status).toBe("accepted");
  const agent = sc.one("agents");
  expect(messages(sc).map((m) => m.role)).toEqual(["user", "assistant"]);
  // Agent 已经启动（进程在、任务简报已发出），崩溃时它还在跑。
  const oldSess = await sc.codex.waitSession(agent.id);
  await waitFor(sc, () => sc.get("agents", agent.id).status === "running");
  const before = sc.model.requests.length;

  let restartRequests = 0;
  sc.model.fallback = (ctx) => {
    restartRequests++;
    return fauxAssistantMessage(textOf(ctx.messages.at(-1)).includes("平台重启") ? "知道了，Agent 被中断了。" : "好的。");
  };
  const s2 = await crashRestart(sc, hold.release);
  s = s2;
  await s2.settle();

  // 3.10 第 2 步：查到回执，补上回执里的真实结果（不是"平台重启，没有执行"）。
  const rows = messages(s2).filter((m) => !m.excluded);
  expect(rows.map((m) => m.role).slice(0, 3)).toEqual(["user", "assistant", "toolResult"]);
  const filled = rows[2]!.message as { toolName: string; isError: boolean; content: { text: string }[] };
  expect(filled.toolName).toBe("agent_spawn");
  expect(filled.isError).toBe(false);
  expect(JSON.parse(filled.content[0]!.text)).toEqual(receipt!.result);
  expect(JSON.stringify(rows)).not.toContain(RESTART_TOOL_TEXT);

  // 没有重复派活；重启后 Dot 直接开始新的一轮，看到的是真实的工具结果。
  expect(s2.find("agents")).toHaveLength(1);
  expect(restartRequests).toBeGreaterThan(0);
  const after = s2.model.requests.slice(before);
  expect(after.length).toBeGreaterThan(0);
  expect(lastToolResult<{ agentId: string }>(after[0]!, "agent_spawn").agentId).toBe(agent.id);
  for (const ctx of after) expect(JSON.stringify(ctx.messages)).not.toContain(RESTART_TOOL_TEXT);

  // 再重放一次同一个编号（比如重启后 pi 又执行了一次）：命中回执，还是那一个 Agent。
  const out = await s2.try("dot", spawnBody(s2), cmdId);
  expect(out.status === "accepted" && out.duplicate).toBe(true);
  await s2.settle();
  expect(s2.find("agents")).toHaveLength(1);

  // 崩溃时在跑的 Agent：被中断，旧进程已清理（5.8）。
  expect(s2.get("agents", agent.id).status).toBe("interrupted");
  expect(alive(oldSess.child.pid)).toBe(false);
});

test("场景 11：命令还没提交就崩溃：重启后补\"平台重启，这个工具调用没有执行\"，直接续跑，Dot 重新派活（3.10）", async () => {
  s = await Scenario.create();
  const sc = s;
  sc.model.script(fauxAssistantMessage(fauxToolCall("agent_spawn", spawnArgs(sc))));
  const hold = holdSubmit(sc, (c) => c.body.type === "agent.spawn");
  await sc.tell("帮我看看 README 讲了什么");
  const held = await hold.reached;
  const sid = sessionId(sc);
  const ord = assistantOrdinal(sc);
  expect(held.commandId).toBe(`cmd:dot:${sid}:${ord}:0`);
  expect(sc.app.store.receipt(held.commandId)).toBeNull();
  const before = sc.model.requests.length;

  // 重启后：看到"没有执行"的工具结果，就重新调用一次。
  const again = spawnArgs(sc);
  sc.model.script((ctx) => {
    const last = ctx.messages.at(-1) as { role?: string };
    expect(last.role).toBe("toolResult");
    expect(textOf(last)).toBe(RESTART_TOOL_TEXT);
    return fauxAssistantMessage(fauxToolCall("agent_spawn", again));
  }, fauxAssistantMessage("重新派出去了。"));
  const s2 = await crashRestart(sc, hold.release);
  s = s2;
  await s2.until("重新派出一个 Agent", () => s2.find("agents").length === 1);

  const rows = messages(s2).filter((m) => !m.excluded);
  const filled = rows[2]!.message as { toolName: string; isError: boolean; content: { text: string }[] };
  expect(rows[2]!.role).toBe("toolResult");
  expect(filled.toolName).toBe("agent_spawn");
  expect(filled.isError).toBe(true);
  expect(filled.content[0]!.text).toBe(RESTART_TOOL_TEXT);
  // 最后一条是工具结果：不等新的投递，直接开始新的一轮（D-144 第 2 点）。
  expect(s2.model.requests.length).toBeGreaterThan(before);
  expect(s2.deliveries({ status: "pending" })).toHaveLength(0);
  expect(s2.model.pending()).toBe(0);
  // 重新调用的是新的一条消息，编号不同；原来那个编号从没提交过。
  expect(s2.app.store.receipt(held.commandId)).toBeNull();
  expect(s2.app.store.receipt(`cmd:dot:${sid}:${assistantOrdinal(s2, 1)}:0`)?.status).toBe("accepted");
});
