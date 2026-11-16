// SPDX-License-Identifier: GPL-3.0-or-later
// 集成阶段 core 补漏的审查补充：停滞检测等停止中的那一轮、总 Dot 改模型不核对巡检间隔、
// 新开会话失败时告诉总 Dot 的说法、Dot 名字的字数上限和原样写回。
import { describe, expect, it } from "vitest";
import { ids } from "@opendots/contracts";
import { CoreSim, MODEL, boot, deliveries, endTurn, setup, spawn } from "./regress/helpers.ts";
import { accept, createOrder, deliveriesOf, setupA } from "./m2-a-helpers.ts";
import { Draft } from "../src/draft.ts";

const MIN = 60_000;

let seq = 0;

function startAgent(s: CoreSim, dotId: string, ws: string, extra: Record<string, unknown> = {}): string {
  const { agentId } = spawn(s, dotId, ws, extra);
  boot(s, agentId);
  return agentId;
}

/** 登记 Agent 现在这一代的进程，返回进程编号。 */
function started(s: CoreSim, agentId: string): string {
  const a = s.get("agents", agentId);
  const processId = `prc_rv${++seq}`;
  s.run("process", {
    type: "process.started",
    payload: { processId, ownerKind: "agent", ownerId: agentId, agentId, generation: a.generation, pid: 300 + seq, startedAtOs: "x", commandLine: "codex", container: "cg" },
  });
  return processId;
}

function patrol(s: CoreSim, dotId: string) {
  const n = s.get("dots", dotId).patrol.seq;
  return s.run(
    "watchdog",
    { type: "watchdog.fire", payload: { rule: "model_patrol", objectId: dotId, version: n, repeat: null, extra: { activity: {} } } },
    `${ids.watchdog("model_patrol", dotId, n)}:rv${++seq}`,
  );
}

function worktreeNamed(s: CoreSim, dotId: string, projectId: string, name: string): string {
  const r = s.run("dot", { type: "workspace.request", payload: { dotId, projectId, kind: "worktree", shortName: name } }).result as { workspaceId: string };
  const eff = s.one("workspace.create_worktree", (e) => (e.body.payload as { workspaceId: string }).workspaceId === r.workspaceId);
  s.succeed(eff, { path: `/data/worktrees/${r.workspaceId}`, branch: `opendots/${name}`, headCommit: "base1" });
  return r.workspaceId;
}

describe("停滞检测：停止中、这一轮已经结束、停止时的检查点提交还没排上（5.3）", () => {
  it("这次不计数；进程退出、提交出来之后的下一次巡检算进展", () => {
    const { s, dotId, rootWs, projectId } = setup();
    const wo = (s.run("dot", { type: "work_order.open", payload: { dotId, title: "补齐登录接口" } }).result as { workOrderId: string }).workOrderId;
    // 另一个一直在跑的 Agent，让巡检照常到点。
    startAgent(s, dotId, rootWs, { title: "别的活", preset: "read_only" });
    const ws = worktreeNamed(s, dotId, projectId, "w1");
    const a = startAgent(s, dotId, ws, { workOrderId: wo });
    const proc = started(s, a);
    s.advance(15 * MIN);
    s.run("user", { type: "agent.stop", payload: { agentId: a, by: "user" } });
    endTurn(s, a, "interrupted");
    expect(s.get("agents", a)).toMatchObject({ status: "stopping", stopping: { timedOut: false } });
    // 进程还没退出：停止时的检查点提交还没产生。
    expect(s.pending("checkpoint.commit")).toHaveLength(0);
    patrol(s, dotId);
    expect(s.get("workOrders", wo).stall).toEqual({ count: 0, level: 0, lastCheckedAt: null, lastErrorSignature: null });
    expect(deliveries(s, dotId, "patrol").at(-1)!.text).toContain("有一轮刚结束，结果还没出来，这次不计数");

    s.run("process", { type: "process.exited", payload: { processId: proc, exitCode: null, terminateReason: "stop" } });
    s.succeed(s.one("checkpoint.commit"), { commit: "c9", skipped: null, head: "c9", excludedLarge: [], excludedArtifacts: [] });
    s.advance(15 * MIN);
    patrol(s, dotId);
    expect(deliveries(s, dotId, "patrol").at(-1)!.text).toContain("自上次巡检有新的检查点提交 1 个");
    expect(s.get("workOrders", wo).stall).toMatchObject({ count: 0, level: 0 });
  });
});

describe("总 Dot 改模型不核对巡检间隔（5.2）", () => {
  it("默认间隔比 OpenAI 的缓存长：总 Dot 换成 OpenAI 的模型照样放行，专业 Dot 拒绝", () => {
    const OPENAI = { provider: "openai", modelId: "gpt-x" };
    const s = new CoreSim();
    s.run("user", { type: "settings.update", payload: { patch: { patrol: { intervalMin: 28 } } } });
    const chiefId = (s.run("user", { type: "dot.create", payload: { name: "总管", model: MODEL, role: "chief", projectIds: [] } as never }).result as { dotId: string })
      .dotId;
    const specId = (s.run("user", { type: "dot.create", payload: { name: "前端", model: MODEL, projectIds: [] } as never }).result as { dotId: string }).dotId;
    expect(s.try("user", { type: "dot.update", payload: { dotId: chiefId, model: OPENAI } as never }).ok).toBe(true);
    expect(s.get("dots", chiefId).model).toMatchObject(OPENAI);
    expect(s.try("user", { type: "dot.update", payload: { dotId: specId, model: OPENAI } as never })).toMatchObject({ ok: false, code: "bad_request" });
  });
});

describe("专业 Dot 新开会话失败：告诉总 Dot 的说法（3.5）", () => {
  it("写新开会话失败，不写成模型调用失败，也不引用执行器的错误原文", () => {
    const a = setupA();
    const wo = createOrder(a.s, a.chief, a.spec);
    accept(a.s, a.spec, wo);
    a.s.run("user", { type: "dot.session.start_new", payload: { dotId: a.spec } });
    const rot = a.s.one("dot.session.rotate", (e) => (e.body.payload as { dotId: string }).dotId === a.spec);
    a.s.fail(rot, "磁盘满了 secret-ish");
    const health = deliveriesOf(a.s, a.chief, "platform_notice").filter((x) => x.attrs.dot === a.spec && x.attrs.work_orders);
    expect(health).toHaveLength(1);
    expect(health[0]!.text).toContain("出错：新开会话失败");
    expect(health[0]!.text).not.toContain("模型调用失败");
    expect(health[0]!.text).not.toContain("磁盘满了");
  });

  it("模型调用失败转 error 的说法不变", () => {
    const a = setupA();
    const wo = createOrder(a.s, a.chief, a.spec);
    accept(a.s, a.spec, wo);
    const sessionId = a.s.get("dots", a.spec).currentSessionId!;
    a.s.run("runtime", { type: "dot.turn.record", payload: { dotId: a.spec, sessionId, dotTurnId: "dtn_rv1", phase: "start" } });
    a.s.run("runtime", {
      type: "dot.turn.record",
      payload: { dotId: a.spec, sessionId, dotTurnId: "dtn_rv1", phase: "end", errorKind: "retry_exhausted", errorMessage: "provider exploded" } as never,
    });
    expect(a.s.get("dots", a.spec).status).toBe("error");
    const health = deliveriesOf(a.s, a.chief, "platform_notice").filter((x) => x.attrs.dot === a.spec && x.attrs.work_orders);
    expect(health).toHaveLength(1);
    expect(health[0]!.text).toContain("出错：模型调用失败");
    expect(health[0]!.text).not.toContain("provider exploded");
  });
});

describe("Dot 的名字：字数上限，没改的名字原样写回不核对", () => {
  it("超过 100 字的拒绝，正好 100 字的可以", () => {
    const s = new CoreSim();
    const create = (name: string) => s.try("user", { type: "dot.create", payload: { name, model: MODEL, projectIds: [] } as never });
    expect(create("长".repeat(101))).toMatchObject({ ok: false, code: "bad_request", message: expect.stringContaining("不能超过 100 字") });
    expect(create("长".repeat(100)).ok).toBe(true);
  });

  it("总 Dot 建议的名字太长也拒绝", () => {
    const a = setupA();
    const r = a.s.try("dot", { type: "dot.propose", payload: { dotId: a.chief, name: "名".repeat(101), charter: "做测试", projectIds: [], reason: "缺人" } as never });
    expect(r).toMatchObject({ ok: false, code: "bad_request" });
  });

  it("里程碑 1 留下的名字不合现在的规则：原样写回能改别的设置，改成不合规则的新名字照样拒绝", () => {
    const { s, dotId } = setup();
    const legacy = `旧名\t${"x".repeat(120)}`;
    const d = new Draft(s.state, { now: s.now, newId: (k) => s.newId(k) });
    d.update("dots", dotId, { name: legacy });
    s.state.apply(d.output(), "cmd:mutate:core-rv:1", s.now);
    expect(s.try("user", { type: "dot.update", payload: { dotId, name: legacy, charter: "新职责" } as never }).ok).toBe(true);
    expect(s.get("dots", dotId)).toMatchObject({ name: legacy, charter: "新职责" });
    expect(s.try("user", { type: "dot.update", payload: { dotId, name: `${legacy}y` } as never })).toMatchObject({ ok: false, code: "bad_request" });
  });
});
