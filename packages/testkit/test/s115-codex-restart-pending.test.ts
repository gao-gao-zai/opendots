// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 115（m5-spec 12.4，第 2.2、2.5、2.10、2.11、2.14 节）：平台重启时，有会话和线程的 Codex Dot 有 pending 投递 →
// 起进程、恢复线程（thread/resume，excludeTurns，带新凭据）；读数标估计；上一轮记 aborted；下一批开头有补说明；
// 重启前第一次 MCP 调用和重启后第一次 MCP 调用的 JSON-RPC 编号一样 → 命令编号不同（大脑代数落库了），后一次真的执行了。
// 工具名对照：规格表里写的 work_order_create、agent_create，专业 Dot 的工具集里对应的是 work_order_open（把用户交代的事登记成任务单）
// 和 agent_spawn（派 Agent）；总 Dot 没有派 Agent 的工具，所以用专业 Dot。
// 假 app-server 见 m5-codex-dot-s2-harness.ts：工具调用走真的 MCP SDK 客户端、真的 /dot-mcp。
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { McpClientStandIn, type Scenario } from "../src/index.ts";
import { rootWs } from "./m4-rules-helpers.ts";
import {
  FakeDotAppServer,
  codexDotScenario,
  createCodexDot,
  currentSession,
  dotMcpReceipts,
  restartCodex,
  settleAll,
  type FakeTurn,
  type ToolCallOutcome,
} from "./m5-codex-dot-s2-harness.ts";

vi.setConfig({ testTimeout: 120_000 });

interface Run {
  sc: Scenario;
  h: FakeDotAppServer;
  dotId: string;
  before: ToolCallOutcome;
  turnB: FakeTurn;
  /** 放行重启后那一轮（调 agent_spawn、说一句、读数、结束）。 */
  release(): void;
  afterCall(): ToolCallOutcome | null;
  m1: string;
  m2: string;
  oldToken: string;
  sessionId: string;
}

/**
 * 重启前：第一批送达，这一轮里大脑调 work_order_open（第一次 MCP 调用，平台已经执行），工具结果的条目还没推出来平台就崩了；
 * 这时你又发了一条，插话发出去了，Codex 还没并进这一轮（送达确认没来，投递还是 pending）。崩溃重启，回到重启后那一轮开始。
 */
async function crashWithPending(): Promise<Run> {
  const h = new FakeDotAppServer();
  let sc = await codexDotScenario(h);
  const dotId = await createCodexDot(sc);
  let before: ToolCallOutcome | null = null;
  h.onTurn(async (t) => {
    before = await t.callTool("work_order_open", { title: "整理发布说明" }, { complete: false });
  });
  await sc.tell("帮我把整理发布说明这件事登记成一张单");
  await h.until("work_order_open 执行完", () => before !== null);
  await settleAll(sc, h);
  h.steerMode = "drop";
  await sc.tell("再派一个 Agent 去读一下 README");
  await h.waitRequest("turn/steer");
  await settleAll(sc, h);

  const s1 = currentSession(sc, dotId);
  expect(s1).toMatchObject({ nativeThreadId: "thr-1", nativeThreadPending: false, brainGeneration: 1 });
  const [d1, d2] = sc.deliveries();
  expect(d1!.status).toBe("delivered");
  expect(d2!.status).toBe("pending");
  expect(sc.find("workOrders", {}).map((w) => w.title)).toEqual(["整理发布说明"]);
  const oldToken = h.lastProc.token!;

  let releaseFn: () => void = () => {};
  const gate = new Promise<void>((r) => (releaseFn = r));
  let after: ToolCallOutcome | null = null;
  h.onTurn(async (t) => {
    await gate;
    after = await t.callTool("agent_spawn", { title: "读 README", brief: "读一下 README，用 submit_report 汇报。", target: { kind: "workspace", workspaceId: rootWs(sc) }, preset: "read_only" });
    t.say("派好了。");
    t.usage(3_000);
    t.end();
  });
  sc = await restartCodex(sc, h, { crash: true });
  const turnB = await h.waitTurn(2);
  await sc.settle();
  return {
    sc,
    h,
    dotId,
    before: before!,
    turnB,
    release: releaseFn,
    afterCall: () => after,
    m1: d1!.id,
    m2: d2!.id,
    oldToken,
    sessionId: s1.id,
  };
}

test("115 平台重启：pending 投递 → 起进程、恢复线程带新凭据，读数标估计，上一轮记 aborted；同一个 JSON-RPC 编号的新调用命令编号不同、真的执行", async () => {
  const r = await crashWithPending();
  const { h, dotId, sc } = r;
  try {
    // 起进程：经进程管理器，归这个 Dot；app-server 禁用 plugins 和 apps。
    expect(h.procs).toHaveLength(2);
    const [p1, p2] = h.procs;
    expect(p2!.spec.owner).toEqual({ kind: "dot", id: dotId });
    expect(p2!.spec.args).toEqual(["app-server", ...(process.platform === "win32" ? ["-c", 'windows.sandbox="mxc"'] : []), "--disable", "plugins", "--disable", "apps"]);
    expect(p2!.spec.env.TMPDIR).toBe(join(sc.dataDir, "dots", dotId, "codex", "tmp"));
    expect(p1!.requests("thread/start")).toHaveLength(1);
    // 恢复：thread/resume 原来的线程，excludeTurns，整套参数重发，带新凭据。
    expect(p2!.requests("thread/start")).toHaveLength(0);
    const resume = p2!.requests("thread/resume");
    expect(resume).toHaveLength(1);
    expect(resume[0]!.params).toMatchObject({ threadId: "thr-1", excludeTurns: true, approvalPolicy: "untrusted" });
    expect(p2!.token).toBeTruthy();
    expect(p2!.token).not.toBe(r.oldToken);
    // 开线程前的先后：initialize → config/read → thread/resume → 自检 → account/read → 对账（thread/turns/list）→ 新的一轮。
    const order = p2!.methods().filter((m) => ["initialize", "config/read", "thread/resume", "mcpServerStatus/list", "account/read", "thread/turns/list", "turn/start"].includes(m));
    expect(order).toEqual(["initialize", "config/read", "thread/resume", "mcpServerStatus/list", "account/read", "thread/turns/list", "turn/start"]);
    // 旧凭据作废：打 /dot-mcp 被拒（会话已结束）。
    const stale = new McpClientStandIn({ url: sc.app.mcp.url.replace(/\/mcp$/, "/dot-mcp"), bearerToken: r.oldToken });
    await expect(stale.connect()).rejects.toThrow();
    await stale.close();

    // 大脑代数加一落库，线程编号不变；重启后、第一次读数之前读数是估计。
    const s = currentSession(sc, dotId);
    expect(s.id).toBe(r.sessionId);
    expect(s).toMatchObject({ nativeThreadId: "thr-1", nativeThreadPending: false, brainGeneration: 2 });
    expect(s.usage?.quality).toBe("estimate");
    // 上一轮记 aborted。
    const aborted = sc.find("dotTurns", { sessionId: s.id }).filter((t) => t.errorKind === "aborted");
    expect(aborted).toHaveLength(1);
    expect(aborted[0]!.errorMessage).toContain("平台重启");
    // 对账后只重发没确认的那一批：第一条已经送达，不再出现；第二条在新的一轮里。
    expect(r.turnB.text).toContain(`delivery=${r.m2}`);
    expect(r.turnB.text).toContain("再派一个 Agent 去读一下 README");
    expect(r.turnB.text).not.toContain(`delivery=${r.m1}`);

    // 重启后第一次 MCP 调用：agent_spawn，JSON-RPC 编号和重启前那次 work_order_open 一样。
    r.release();
    await h.until("agent_spawn 返回", () => r.afterCall() !== null);
    await settleAll(sc, h);
    const after = r.afterCall()!;
    expect(r.before.isError).toBe(false);
    expect(after.isError).toBe(false);
    expect(r.before.rpcId).not.toBeNull();
    expect(after.rpcId).toBe(r.before.rpcId);
    const receipts = dotMcpReceipts(sc);
    expect(receipts.map((x) => [x.commandType, x.status])).toEqual([
      ["work_order.open", "accepted"],
      ["agent.spawn", "accepted"],
    ]);
    const [c1, c2] = receipts.map((x) => x.commandId.split(":"));
    // cmd:dot:<会话>:mcp:<代数>:<MCP 会话序号>:<编号散列>：散列一样（同一个编号），代数不同。
    expect(c1![2]).toBe(s.id);
    expect(c2![2]).toBe(s.id);
    expect(c1!.at(-1)).toBe(c2!.at(-1));
    expect([c1![4], c2![4]]).toEqual(["1", "2"]);
    expect(receipts[0]!.commandId).not.toBe(receipts[1]!.commandId);
    // agent_spawn 真的执行了：Agent 派出去了。
    const agents = sc.find("agents", {}).filter((a) => a.title === "读 README");
    expect(agents).toHaveLength(1);
    expect(agents[0]!.dotId).toBe(dotId);
    expect(after.text).toContain(agents[0]!.id);
    // 第二条投递送达，重启后那一轮正常结束，读数又是真实的。
    expect(sc.get("deliveries", r.m2).status).toBe("delivered");
    expect(currentSession(sc, dotId).usage?.quality).toBe("exact");
  } finally {
    await sc.close();
  }
});

test("115 平台重启后，下一批开头有补说明：重启前执行了、结果没送到大脑的 work_order_open", async () => {
  const r = await crashWithPending();
  try {
    expect(r.turnB.text).toContain("下面这些操作平台已经执行了");
    expect(r.turnB.text).toContain("- work_order_open：");
    // 补说明是这一批的第一项。
    expect(r.turnB.text.indexOf("下面这些操作平台已经执行了")).toBeLessThan(r.turnB.text.indexOf(`delivery=${r.m2}`));
  } finally {
    r.release();
    await settleAll(r.sc, r.h).catch(() => {});
    await r.sc.close();
  }
});
