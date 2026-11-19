// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 143（m5-spec 7.3、12.4；不变量 19）：Dot 申请定时任务 → 卡片有接下来 3 次、粗估（POST /schedules/preview）→
// 你改了指令再批 → author 变成你，Dot 收到 held 的消息；另一个申请被你拒 → Dot 收到 pending 的消息和理由；
// Dot 撤销你改过的那个 → 被拒；Dot 撤销自己还没批的申请 → 可以。
// 管理档令牌直接建、触发时带 via_client 这一段要 D 块的令牌路由，合并前在核心测试里覆盖（m5-c-schedule.test.ts）。
import { afterEach, expect, test } from "vitest";
import { Scenario } from "../src/index.ts";
import { pairedFetch } from "./m4-rules-helpers.ts";

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

interface Requested {
  requestId: string;
  status: string;
  note: string;
}

const DAILY = { kind: "daily", times: ["18:00"] };

test("场景 143：申请 → 预览 → 改了指令再批 → author 是你、Dot 收到 held 的消息；拒绝带理由；Dot 撤不了你改过的", async () => {
  s = await Scenario.create({ http: true });
  const sc = s;
  const dot = sc.dotId;
  const r = await sc.dotTool<Requested>("schedule_request", {
    action: "create",
    title: "看 CI",
    instruction: "看一眼 CI 有没有挂",
    schedule: DAILY,
    timezone: "UTC",
    reason: "每天傍晚看一次",
  });
  expect(r.status).toBe("pending");
  // 批准前不会执行：没有任务。
  expect(sc.find("scheduledTasks", { dotId: dot })).toHaveLength(0);
  const req = sc.get("requests", r.requestId);
  expect(req).toMatchObject({ kind: "schedule_request", status: "pending", dotId: dot });
  const data = req.data as { nextRuns: string[]; nextRunsLocal: string[]; when: string };
  // 场景时钟 2026-11-15T09:00Z。
  expect(data.nextRuns).toEqual(["2026-11-15T18:00:00.000Z", "2026-11-16T18:00:00.000Z", "2026-11-17T18:00:00.000Z"]);
  expect(data.when).toBe("每天 18:00（UTC）");

  // 卡片的预览：同样的 3 次、30 天几次、粗估；什么都不写。
  const f = await pairedFetch(sc);
  const before = sc.app.store.lastSequence();
  const pv = (await (await f("POST", "/schedules/preview", { schedule: DAILY, timezone: "UTC", dotId: dot })).json()) as Record<string, unknown>;
  expect(pv).toMatchObject({ ok: true, nextRuns: data.nextRuns, runsPer30Days: 30 });
  expect(pv).toHaveProperty("estimate");
  expect(sc.app.store.lastSequence()).toBe(before);

  // 你改了指令再批。
  const ok = (await sc.run("user", { type: "schedule.create", payload: { fromRequestId: r.requestId, edits: { instruction: "看一眼 CI，挂了就告诉我" } } })) as {
    scheduleId: string;
    author: string;
    nextRunAt: string;
  };
  expect(ok).toMatchObject({ author: "user", nextRunAt: "2026-11-15T18:00:00.000Z" });
  expect(sc.get("scheduledTasks", ok.scheduleId)).toMatchObject({ dotId: dot, author: "user", createdBy: "dot", requestId: r.requestId, status: "active" });
  expect(sc.get("requests", r.requestId)).toMatchObject({ status: "resolved", answeredBy: "user" });
  await sc.settle();
  const approved = sc.deliveries({ dotId: dot, kind: "user_reply" }).filter((x) => x.attrs.schedule === ok.scheduleId);
  expect(approved).toHaveLength(1);
  // held：不专门唤醒 Dot，等它下一次醒来一起看。
  expect(approved[0]!.status).toBe("held");
  expect(approved[0]!.text).toContain("指令");
  // 同一条申请再批：已经处理过了。
  expect((await sc.try("user", { type: "schedule.create", payload: { fromRequestId: r.requestId } })).status).toBe("rejected");

  // 另一个申请，你拒绝并写理由：Dot 收到 pending 的消息（会被唤醒）。
  const r2 = await sc.dotTool<Requested>("schedule_request", {
    action: "create",
    title: "每 2 小时看日志",
    instruction: "看日志",
    schedule: { kind: "interval", everyMinutes: 120 },
    reason: "盯日志",
  });
  await sc.run("user", { type: "request.respond", payload: { requestId: r2.requestId, by: "user", optionId: "decline", text: "太频繁了" } });
  await sc.settle();
  expect(sc.get("requests", r2.requestId)).toMatchObject({ status: "resolved", response: { decision: "decline", reason: "太频繁了" } });
  const declined = sc.deliveries({ dotId: dot, kind: "user_reply" }).filter((x) => x.attrs.request === r2.requestId);
  expect(declined).toHaveLength(1);
  expect(["pending", "delivered"]).toContain(declined[0]!.status);
  expect(declined[0]!.text).toContain("太频繁了");
  expect(sc.find("scheduledTasks", { dotId: dot })).toHaveLength(1);

  // Dot 撤销你改过指令的那个：被拒，任务还在。
  const cancel = await sc.dotTool<{ text?: string; status?: string }>("schedule_request", { action: "cancel", scheduleId: ok.scheduleId, reason: "不要了" });
  expect(cancel.status).toBeUndefined();
  expect(cancel.text).toContain("用户建的");
  expect(sc.get("scheduledTasks", ok.scheduleId).status).toBe("active");

  // Dot 撤销自己还没批的申请：可以。
  const r3 = await sc.dotTool<Requested>("schedule_request", { action: "create", title: "一次", instruction: "提醒我", schedule: { kind: "once", at: "2026-11-20T09:00" }, reason: "提醒" });
  const c3 = await sc.dotTool<{ status: string }>("schedule_request", { action: "cancel", requestId: r3.requestId, reason: "想错了" });
  expect(c3.status).toBe("cancelled");
  expect(sc.get("requests", r3.requestId).status).toBe("cancelled");
  // 撤销后你再批：已经处理过了。
  expect((await sc.try("user", { type: "schedule.create", payload: { fromRequestId: r3.requestId } })).status).toBe("rejected");
});

test("场景 143：Dot 自己写的指令原样批准 → author 是 Dot，它可以自己撤；撤了之后到点不投递", async () => {
  s = await Scenario.create();
  const sc = s;
  const dot = sc.dotId;
  const r = await sc.dotTool<Requested>("schedule_request", { action: "create", title: "看 CI", instruction: "看一眼 CI", schedule: DAILY, timezone: "UTC", reason: "每天看" });
  const ok = (await sc.run("user", { type: "schedule.create", payload: { fromRequestId: r.requestId } })) as { scheduleId: string; author: string };
  expect(ok.author).toBe("dot");
  const c = await sc.dotTool<{ status: string }>("schedule_request", { action: "cancel", scheduleId: ok.scheduleId, reason: "不需要了" });
  expect(c.status).toBe("deleted");
  expect(sc.get("scheduledTasks", ok.scheduleId)).toMatchObject({ status: "deleted", nextRunAt: null });
  // 过了 18:00：看门狗不触发。
  await sc.advanceBy(9 * 3_600_000 + 60_000, 60_000);
  expect(sc.deliveries({ dotId: dot, kind: "scheduled_task" })).toHaveLength(0);
});
