// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { decide, MemoryState } from "@opendots/core";
import { CommandBody, type Command } from "@opendots/contracts";
import { CommandBus } from "./command-bus.ts";
import { openDatabase } from "../db/database.ts";
import { fx } from "../store/fixtures.ts";
import { Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";

it("T03/T08/T20 同一命令序列的内存和 SQLite 决策、版本、拒绝原因与动作一致", async () => {
  const db = openDatabase(":memory:");
  try {
    const store = new SqliteStore(db);
    const memory = new MemoryState();
    const dot = fx.dot({ currentSessionId: null });
    new Projector(db).upsert("dots", dot);
    memory.applyEvent({ type: "dot.updated", payload: dot });
    const now = "2026-11-01T00:00:00.000Z";
    const clock = { now: () => now, nowMs: () => Date.parse(now) };
    let n = 0;
    let calls = 0;
    const bus = new CommandBus({ db, store, clock, ids: { newId: kind => kind + ++n },
      decide(view, command, ctx) {
        calls++;
        let seq = n;
        const mirror = () => decide(memory, command, { now, newId: kind => kind + ++seq });
        let result;
        try { result = decide(view, command, ctx); }
        catch (e) {
          expect(mirror).toThrow((e as Error).message);
          throw e;
        }
        const expected = mirror();
        expect(result).toEqual(expected);
        memory.apply(expected, command.commandId, now);
        return result;
      },
    });
    const submit = async (key: string, body: unknown, status = "accepted") => {
      const cmd: Command = { actor: "user", issuedAt: now, commandId: key, body: CommandBody.parse(body) };
      const before = calls;
      const outcome = await bus.submit(cmd);
      expect(outcome.status).toBe(status);
      expect(calls).toBe(before + 1);
      expect(store.find("workOrders", {})).toEqual(memory.find("workOrders", {}));
      expect(store.effects({})).toEqual(memory.effects({}));
      expect(await bus.submit(cmd)).toMatchObject({ status, duplicate: true });
      expect(calls).toBe(before + 1);
    };
    const item = { dotId: dot.id, title: "版本核对", description: "整理事实", scope: { kind: "materials" }, criteria: ["有依据"] };
    await submit("create", { type: "goal.create", payload: { title: "准备", items: [item] } });
    const workOrderId = store.find("workOrders", {})[0]!.id;
    const control = (revision: number, action: string) => ({ type: "work_order.control",
      payload: { workOrderId, revision, action, ...(action === "revise" ? { description: "只打包", criteria: ["已打包"] } : {}) } });
    await submit("change", control(1, "revise"));
    await submit("old", control(1, "revise"), "rejected");
    await submit("stop", control(1, "pause"));
    await submit("stale", control(2, "resume"), "rejected");
    await submit("resume", control(3, "resume"));
  } finally { db.close(); }
});
