// SPDX-License-Identifier: GPL-3.0-or-later
// Review of m5 block C: scheduled tasks.
import { ids, type CommandBodyInput, type ScheduledTask } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import type { CoreSim } from "../src/testing.ts";
import { DAY_MS, fire } from "./m5-c-helpers.ts";
import { setup } from "./regress/helpers.ts";

function world() {
  const x = setup();
  x.s.advance(Date.parse("2026-11-15T00:00:00.000Z") - Date.parse(x.s.now));
  return x;
}
const DAILY_9 = { kind: "daily", times: ["09:00"] };
const TZ = "Asia/Shanghai";
const task = (s: CoreSim, id: string): ScheduledTask => s.get("scheduledTasks", id);
const scheduled = (s: CoreSim, dotId: string) => s.state.find("deliveries", { dotId }, { orderBy: "createdAt" }).filter((x) => x.kind === "scheduled_task");

describe("review-c: catchUp survives edits", () => {
  it("control: skip task without rename does not deliver after 2-day downtime", () => {
    const { s, dotId } = world();
    const r = s.run("user", { type: "schedule.create", payload: { dotId, title: "t", instruction: "i", schedule: DAILY_9, timezone: TZ, catchUp: "skip" } } as CommandBodyInput);
    const id = (r.result as { scheduleId: string }).scheduleId;
    const t = task(s, id);
    s.advance(Date.parse(t.nextRunAt!) + 2 * DAY_MS - Date.parse(s.now));
    fire(s, "schedule_due", id, t.seq, null, ids.watchdog("schedule_due", id, t.seq));
    expect(scheduled(s, dotId)).toHaveLength(0);
    expect(task(s, id).missedCount).toBeGreaterThan(0);
  });

  it("schedule.update that only renames a skip task keeps catchUp=skip", () => {
    const { s, dotId } = world();
    const r = s.run("user", { type: "schedule.create", payload: { dotId, title: "t", instruction: "i", schedule: DAILY_9, timezone: TZ, catchUp: "skip" } } as CommandBodyInput);
    const id = (r.result as { scheduleId: string }).scheduleId;
    expect(task(s, id).catchUp).toBe("skip");
    s.run("user", { type: "schedule.update", payload: { scheduleId: id, title: "renamed" } } as CommandBodyInput);
    expect(task(s, id).catchUp).toBe("skip");
  });

  it("after a rename, a 2-day downtime on a skip task must not deliver", () => {
    const { s, dotId } = world();
    const r = s.run("user", { type: "schedule.create", payload: { dotId, title: "t", instruction: "i", schedule: DAILY_9, timezone: TZ, catchUp: "skip" } } as CommandBodyInput);
    const id = (r.result as { scheduleId: string }).scheduleId;
    s.run("user", { type: "schedule.update", payload: { scheduleId: id, title: "renamed" } } as CommandBodyInput);
    const t = task(s, id);
    s.advance(Date.parse(t.nextRunAt!) + 2 * DAY_MS - Date.parse(s.now));
    fire(s, "schedule_due", id, t.seq, null, ids.watchdog("schedule_due", id, t.seq));
    expect(scheduled(s, dotId)).toHaveLength(0);
  });

  it("approving a Dot's skip request with only a title edit keeps catchUp=skip", () => {
    const { s, dotId } = world();
    const req = s.run("dot", {
      type: "schedule.request",
      payload: { dotId, title: "t", instruction: "i", schedule: DAILY_9, timezone: TZ, catchUp: "skip", reason: "r" },
    } as CommandBodyInput);
    const requestId = (req.result as { requestId: string }).requestId;
    const out = s.run("user", { type: "schedule.create", payload: { fromRequestId: requestId, edits: { title: "better title" } } } as CommandBodyInput);
    const id = (out.result as { scheduleId: string }).scheduleId;
    expect(task(s, id).catchUp).toBe("skip");
  });

  it("control: approving without edits keeps skip", () => {
    const { s, dotId } = world();
    const req = s.run("dot", {
      type: "schedule.request",
      payload: { dotId, title: "t", instruction: "i", schedule: DAILY_9, timezone: TZ, catchUp: "skip", reason: "r" },
    } as CommandBodyInput);
    const requestId = (req.result as { requestId: string }).requestId;
    const out = s.run("user", { type: "schedule.create", payload: { fromRequestId: requestId } } as CommandBodyInput);
    const id = (out.result as { scheduleId: string }).scheduleId;
    expect(task(s, id).catchUp).toBe("skip");
  });

  it("approving a Dot's skip request with empty edits {} keeps catchUp=skip and reports no changes", () => {
    const { s, dotId } = world();
    const req = s.run("dot", {
      type: "schedule.request",
      payload: { dotId, title: "t", instruction: "i", schedule: DAILY_9, timezone: TZ, catchUp: "skip", reason: "r" },
    } as CommandBodyInput);
    const requestId = (req.result as { requestId: string }).requestId;
    const out = s.run("user", { type: "schedule.create", payload: { fromRequestId: requestId, edits: {} } } as CommandBodyInput);
    const id = (out.result as { scheduleId: string }).scheduleId;
    expect(s.get("requests", requestId).response).toMatchObject({ edited: [] });
    expect(task(s, id).catchUp).toBe("skip");
  });
});
