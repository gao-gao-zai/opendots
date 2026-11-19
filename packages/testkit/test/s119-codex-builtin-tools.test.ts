// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 119（m5-spec 12.4，第 2.9、3.3、3.4 节）：Codex 的自带工具。
// - 假 Codex 冒出 commandExecution 条目 → 在 item/started 时就打断（turn/interrupt）、dot.pause {builtin_tool}、给你发通知（dot_builtin_tool）；
//   规格第 2.9 节"照样记下"（对话记录里留下这次采样和平台的说明）另起一条 test.fails（产品缺陷）；
// - 假 Codex 发来 item/commandExecution/requestApproval → 驱动回拒绝（decline），同样 builtin_tool 暂停、通知；
// - dotToolCheck 不过的条目不能被选作大脑（建 Dot、改大脑都被拒）；
// - 你改了 config.toml（指纹变了）→ 开线程前先重跑核对；你开了名单外的特性 → 不开线程，Dot 进 error，写明特性名。
import { dotConfigFingerprint } from "@opendots/adapter-codex";
import { expect, test, vi } from "vitest";
import type { Scenario } from "../src/index.ts";
import { CODEX_BRAIN, FakeDotAppServer, codexDotScenario, createCodexDot, currentSession, settleAll, type FakeTurn, type Frame } from "./m5-codex-dot-s2-harness.ts";

vi.setConfig({ testTimeout: 120_000 });

const MIN = 60_000;
const IDLE_STOP_MS = 30 * MIN;

/** 第一轮：大脑先说一句，然后冒出 commandExecution 条目（只推 item/started）。等到这一轮被打断。 */
async function builtinCommandTurn(): Promise<{ sc: Scenario; h: FakeDotAppServer; dotId: string; turnA: FakeTurn }> {
  const h = new FakeDotAppServer();
  const sc = await codexDotScenario(h);
  const dotId = await createCodexDot(sc);
  let turnA: FakeTurn | null = null;
  h.onTurn((t) => {
    turnA = t;
    t.say("我先看看目录。");
    t.builtin("commandExecution", {
      command: "ls -la /",
      cwd: "/",
      processId: null,
      source: "agent",
      status: "inProgress",
      commandActions: [],
      aggregatedOutput: null,
      exitCode: null,
      durationMs: null,
    });
    // 不推 item/completed：打断只能是看到 item/started 时发的。
  });
  await sc.tell("看看根目录有什么");
  await h.until("这一轮被打断", () => turnA !== null && turnA.done);
  await settleAll(sc, h);
  return { sc, h, dotId, turnA: turnA! };
}

test("119 commandExecution 条目在 item/started 时就打断、builtin_tool 暂停、通知你；审批请求回拒绝，同样暂停", async () => {
  const { sc, h, dotId, turnA } = await builtinCommandTurn();
  try {
    // 在 item/started 时就打断：turn/interrupt 指名这一轮（暂停时关会话可能再发一次，至少一次）。
    const p1 = h.procs[0]!;
    const interrupts = p1.requests("turn/interrupt");
    expect(interrupts.length).toBeGreaterThanOrEqual(1);
    expect(interrupts[0]!.params).toMatchObject({ threadId: turnA.threadId, turnId: turnA.id });
    // builtin_tool 暂停，单独一种通知，写明工具类型。
    let dot = sc.get("dots", dotId);
    expect(dot).toMatchObject({ status: "paused", pauseReason: "builtin_tool" });
    const n1 = sc.find("notifications", { kind: "dot_builtin_tool" });
    expect(n1).toHaveLength(1);
    expect(n1[0]!.dotId).toBe(dotId);
    expect(n1[0]!.title).toContain("commandExecution");
    // 这一轮记 aborted；暂停后进程停掉。
    const s = currentSession(sc, dotId);
    expect(sc.find("dotTurns", { sessionId: s.id }).map((t) => t.errorKind)).toEqual(["aborted"]);
    await h.until("暂停后进程结束", () => p1.exited);

    // 你检查过后恢复；下一条消息来了，大脑又发来一个命令审批请求。
    await sc.run("user", { type: "dot.resume", payload: { dotId } });
    await settleAll(sc, h);
    expect(sc.get("dots", dotId).status).toBe("idle");
    let approval: Frame | null = null;
    let turnB: FakeTurn | null = null;
    h.onTurn(async (t) => {
      turnB = t;
      approval = await t.approval("item/commandExecution/requestApproval", { itemId: "call-rm-1", command: "rm -rf build", cwd: "/", reason: null });
    });
    await sc.tell("清一下 build 目录");
    await h.until("审批请求有了回应、这一轮被打断", () => approval !== null && turnB !== null && turnB.done);
    await settleAll(sc, h);
    // 驱动一律回拒绝。
    expect(approval!.result).toEqual({ decision: "decline" });
    expect(approval!.error).toBeUndefined();
    const p2 = h.procs[1]!;
    expect(p2.requests("turn/interrupt")[0]!.params).toMatchObject({ turnId: turnB!.id });
    dot = sc.get("dots", dotId);
    expect(dot).toMatchObject({ status: "paused", pauseReason: "builtin_tool" });
    const n2 = sc.find("notifications", { kind: "dot_builtin_tool" });
    expect(n2).toHaveLength(2);
    expect(n2.some((n) => n.title.includes("item/commandExecution/requestApproval"))).toBe(true);
  } finally {
    await sc.close();
  }
});

test.fails("119 自带工具的条目照样记进对话记录（m5-spec 2.9：照样记下）", async () => {
  // 产品缺陷：builtin_tool 暂停后 closeLive 清掉了攒着的采样（afterTurnGone 的 this.sample = []），平台的说明和这次采样都没落库
  const { sc, dotId } = await builtinCommandTurn();
  try {
    const s = currentSession(sc, dotId);
    const texts = sc.app.store.dotMessages(s.id, -1, 100).map((m) => JSON.stringify(m.message));
    expect(texts.some((t) => t.includes("[平台] Codex 自带的 commandExecution 工具被调用了，平台已打断这一轮。"))).toBe(true);
    expect(texts.some((t) => t.includes("我先看看目录。"))).toBe(true);
  } finally {
    await sc.close();
  }
});

test("119 dotToolCheck 不过的条目不能被选作大脑：建 Dot、改大脑都被拒", async () => {
  const h = new FakeDotAppServer();
  h.toolCheckOk = false;
  const sc = await codexDotScenario(h);
  try {
    const check = sc.get("agentRuntimes", CODEX_BRAIN.runtimeId).status.dotToolCheck;
    expect(check).toMatchObject({ ok: false, message: "多了一个自带工具 shell" });
    const created = await sc.try("user", {
      type: "dot.create",
      payload: { name: "码点", charter: "", model: null, brain: { ...CODEX_BRAIN }, projectIds: [sc.projectId] },
    } as never);
    expect(created.status).toBe("rejected");
    expect(created.status === "rejected" ? created.message : "").toContain("自带工具关不干净");
    // API 大脑的 Dot 改成 Codex 也不行。
    const api = (await sc.run("user", {
      type: "dot.create",
      payload: { name: "小点", charter: "", model: { provider: "faux", modelId: "faux-1" }, projectIds: [sc.projectId] },
    })) as { dotId: string };
    const updated = await sc.try("user", { type: "dot.update", payload: { dotId: api.dotId, brain: { ...CODEX_BRAIN }, model: null } } as never);
    expect(updated.status).toBe("rejected");
    expect(updated.status === "rejected" ? updated.message : "").toContain("自带工具关不干净");
    expect(sc.get("dots", api.dotId).brain).toEqual({ kind: "api" });
    expect(sc.find("dots", {}).filter((d) => d.brain.kind === "codex")).toHaveLength(0);
    expect(h.procs).toHaveLength(0);
  } finally {
    await sc.close();
  }
});

test("119 改了 config.toml（指纹变了）→ 开线程前先重跑核对；开了名单外的特性 → 不开线程，Dot 进 error", async () => {
  const h = new FakeDotAppServer();
  const sc = await codexDotScenario(h);
  try {
    const dotId = await createCodexDot(sc);
    await sc.tell("第一条");
    await settleAll(sc, h);
    expect(h.turns).toHaveLength(1);
    const fp1 = dotConfigFingerprint(h.config);
    expect(sc.get("agentRuntimes", CODEX_BRAIN.runtimeId).status.dotToolCheck?.configFingerprint).toBe(fp1);
    const checks1 = h.toolChecks.length;
    // 空闲 30 分钟，进程停掉。
    await sc.advance(IDLE_STOP_MS);
    await settleAll(sc, h);
    expect(h.procs[0]!.exited).toBe(true);

    // 你在 config.toml 里加了一个 MCP 服务：指纹变了。下一批来时，开线程（恢复）之前先重跑核对。
    h.config = { ...h.config, mcp_servers: { github: { url: "https://example.invalid/mcp" }, notes: { command: "notes-mcp" } } };
    const fp2 = dotConfigFingerprint(h.config);
    expect(fp2).not.toBe(fp1);
    await sc.tell("第二条");
    await settleAll(sc, h);
    expect(h.toolChecks).toHaveLength(checks1 + 1);
    const rerun = h.toolChecks.at(-1)!;
    expect(rerun.fingerprint).toBe(fp2);
    // 重跑发生在这个进程的 config/read 之后、thread/resume 之前。
    expect(rerun.procMethods).toContain("config/read");
    expect(rerun.procMethods).not.toContain("thread/resume");
    expect(sc.get("agentRuntimes", CODEX_BRAIN.runtimeId).status.dotToolCheck?.configFingerprint).toBe(fp2);
    const p2 = h.procs[1]!;
    const resume = p2.requests("thread/resume")[0]!;
    // 你的两个 MCP 服务都在线程里关掉。
    expect((resume.params!.config as { mcp_servers: Record<string, unknown> }).mcp_servers).toMatchObject({ github: { enabled: false }, notes: { enabled: false } });
    expect(h.turns).toHaveLength(2);
    expect(sc.get("dots", dotId).status).toBe("idle");

    // 你开了名单外的特性：开线程之前查出来，不开，Dot 进 error，写明特性名。
    await sc.advance(IDLE_STOP_MS);
    await settleAll(sc, h);
    expect(h.procs[1]!.exited).toBe(true);
    h.config = { ...h.config, features: { made_up_feature: true } };
    h.origins = { "features.made_up_feature": { name: { type: "user", file: "/nonexistent/config.toml" }, version: "1" } };
    const checks2 = h.toolChecks.length;
    await sc.tell("第三条");
    await settleAll(sc, h);
    expect(h.procs).toHaveLength(3);
    const p3 = h.procs[2]!;
    expect(p3.methods()).toContain("config/read");
    expect(p3.requests("thread/start")).toHaveLength(0);
    expect(p3.requests("thread/resume")).toHaveLength(0);
    await h.until("第三个进程结束", () => p3.exited);
    expect(h.toolChecks).toHaveLength(checks2);
    const dot = sc.get("dots", dotId);
    expect(dot.status).toBe("error");
    expect(dot.errorMessage).toContain("made_up_feature");
    expect(dot.errorMessage).toContain("Dot 不能跑在这个配置上");
    expect(sc.find("notifications", { kind: "dot_error" }).filter((n) => n.dotId === dotId)).toHaveLength(1);
    expect(h.turns).toHaveLength(2);
    expect(sc.deliveries().at(-1)!.status).toBe("pending");
  } finally {
    await sc.close();
  }
});
