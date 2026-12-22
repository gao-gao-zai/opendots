// SPDX-License-Identifier: GPL-3.0-or-later
import { fauxAssistantMessage, type Message } from "@earendil-works/pi-ai";
import { afterEach, expect, test, vi } from "vitest";
import { fx } from "../store/fixtures.ts";
import { ReportBatcher } from "./report-batcher.ts";
import { createDotEnv, type DotEnv } from "./testing/faux.ts";

function gate() {
  let open!: () => void;
  const done = new Promise<void>((resolve) => { open = resolve; });
  return { done, open };
}

const report = () => fx.delivery({ kind: "agent_report", source: "agent" });

test("仅汇报等待一次固定边界；held 通知随批，连续通知不续期", async () => {
  const boundary = gate();
  const pendingCallbacksSettled = vi.fn(() => boundary.done);
  const ready = vi.fn();
  const batcher = new ReportBatcher({ submit: vi.fn(), pendingCallbacksSettled }, ready);
  expect(batcher.hold([report(), fx.delivery({ status: "held" })])).toBe(true);
  expect(batcher.hold([report(), report()])).toBe(true);
  expect(pendingCallbacksSettled).toHaveBeenCalledTimes(1);
  expect(ready).not.toHaveBeenCalled();
  boundary.open();
  await batcher.pending;
  expect(ready).toHaveBeenCalledTimes(1);
  expect(batcher.pending).toBeNull();
});

test.each(["user_message", "platform_notice", "forwarded_report"] as const)("%s 旁路旧等待，迟到的边界不会再唤醒", async (kind) => {
  const boundary = gate();
  const ready = vi.fn();
  const batcher = new ReportBatcher({ submit: vi.fn(), pendingCallbacksSettled: () => boundary.done }, ready);
  batcher.hold([report()]);
  const waiting = batcher.pending;
  expect(batcher.hold([report(), fx.delivery({ kind })])).toBe(false);
  await waiting;
  boundary.open();
  await boundary.done;
  expect(ready).not.toHaveBeenCalled();
});

test("取消旧会话等待后，新会话的等待不受旧边界影响；无待回调与仅 held 不等待", async () => {
  const old = gate(), fresh = gate();
  const pendingCallbacksSettled = vi.fn().mockReturnValueOnce(old.done).mockReturnValueOnce(fresh.done).mockReturnValue(null);
  const ready = vi.fn();
  const batcher = new ReportBatcher({ submit: vi.fn(), pendingCallbacksSettled }, ready);
  expect(batcher.hold([fx.delivery({ status: "held" })])).toBe(false);
  batcher.hold([report()]);
  const waiting = batcher.pending;
  batcher.cancel();
  await waiting;
  batcher.hold([report()]);
  old.open();
  await old.done;
  expect(ready).not.toHaveBeenCalled();
  fresh.open();
  await batcher.pending;
  expect(ready).toHaveBeenCalledTimes(1);
  expect(batcher.hold([report()])).toBe(false);
});

const envs: DotEnv[] = [];
afterEach(async () => {
  for (const env of envs.splice(0)) {
    await env.manager.stop();
    expect(env.host.internalErrors).toEqual([]);
    expect(env.host.doubleDeliveries).toEqual([]);
    expect(env.effectErrors).toEqual([]);
  }
});

test("API Dot 在固定边界重新取全部汇报，只请求一次，送达各一次", async () => {
  const env = await createDotEnv();
  envs.push(env);
  const boundary = gate();
  env.deps.sink.pendingCallbacksSettled = vi.fn(() => boundary.done);
  const contexts: Message[][] = [];
  env.faux.setResponses([(ctx) => { contexts.push(ctx.messages); return fauxAssistantMessage("已收到"); }]);
  const put = (id: string) => env.host.mutate((d) => d.emit({ type: "delivery.updated", payload: fx.delivery({
    id, dotId: env.dotId, kind: "agent_report", source: "agent", text: id,
  }) }));
  put("report_a");
  await Promise.resolve();
  expect(contexts).toHaveLength(0);
  put("report_b");
  boundary.open();
  await env.idle();
  expect(contexts).toHaveLength(1);
  const appends = env.host.commandsOf("dot.message.append").filter((p) => p.cmd.body.payload.deliveryIds.length > 0);
  expect(appends.map((p) => p.cmd.body.payload.deliveryIds)).toEqual([["report_a", "report_b"]]);
  expect(JSON.stringify(contexts[0]!.at(-1))).toContain("report_a");
  expect(JSON.stringify(contexts[0]!.at(-1))).toContain("report_b");
  expect(env.deps.sink.pendingCallbacksSettled).toHaveBeenCalledTimes(1);
});

test("等待汇报期间暂停会取消等待，恢复后按当前状态只送一次", async () => {
  const env = await createDotEnv();
  envs.push(env);
  const boundary = gate();
  env.deps.sink.pendingCallbacksSettled = () => boundary.done;
  env.host.mutate((d) => d.emit({ type: "delivery.updated", payload: fx.delivery({
    id: "report_pause", dotId: env.dotId, kind: "agent_report", source: "agent",
  }) }));
  env.host.run("dot.pause", { dotId: env.dotId, reason: "user" });
  await env.idle();
  expect(env.faux.state.callCount).toBe(0);
  boundary.open();
  await env.idle();
  expect(env.faux.state.callCount).toBe(0);
  env.faux.setResponses([fauxAssistantMessage("恢复后收到了")]);
  env.host.run("dot.resume", { dotId: env.dotId });
  await env.idle();
  expect(env.faux.state.callCount).toBe(1);
  expect(env.host.state.get("deliveries", "report_pause")?.status).toBe("delivered");
});

test("固定边界完成后重新检查花费上限，不为已超预算的汇报发模型请求", async () => {
  const env = await createDotEnv();
  envs.push(env);
  const boundary = gate();
  env.deps.sink.pendingCallbacksSettled = () => boundary.done;
  env.host.mutate((d) => d.emit({ type: "delivery.updated", payload: fx.delivery({
    id: "report_budget", dotId: env.dotId, kind: "agent_report", source: "agent",
  }) }));
  // 等待期间别的工作产生花费，不能沿用汇报首次到达时的余额。
  env.host.mutate((d) => d.put("dotTurns", fx.dotTurn({
    id: "dtn:spent", dotId: env.dotId, sessionId: env.sessionId(), costUsd: 1,
    startedAt: env.host.clock.now(), endedAt: env.host.clock.now(),
  })));
  env.host.setSettings((settings) => ({ ...settings, runaway: { ...settings.runaway, dailyCostUsd: 0.5 } }));
  boundary.open();
  await env.idle();
  expect(env.faux.state.callCount).toBe(0);
  expect(env.host.dot(env.dotId)).toMatchObject({ status: "paused", pauseReason: "daily_cost" });
});
