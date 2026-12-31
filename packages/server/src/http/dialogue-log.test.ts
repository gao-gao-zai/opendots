// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it } from "vitest";
import { openDatabase } from "../db/database.ts";
import { sessionHashOf } from "./auth.ts";
import { GoalReceipts } from "./goal-receipts.ts";

it("S1 bounds long answer history and never resurrects purged or expired receipts", () => {
  const db = openDatabase(":memory:");
  let now = Date.UTC(2026, 11, 31);
  const token = "owner-fixture";
  const scope = { sessionId: null, contextGeneration: 1 };
  try {
    db.run("INSERT INTO web_sessions(session_hash,created_at,expires_at,last_seen_at) VALUES(?,?,?,?)",
      sessionHashOf(token), new Date(now).toISOString(), new Date(now + 172800000).toISOString(), new Date(now).toISOString());
    const receipts = new GoalReceipts(db, { nowMs: () => now });
    const log = receipts.dialogue(token, "a", scope);
    for (let i = 0; i < 500; i++) {
      log.put({ id: String(i), text: "合成问题", answer: "历史".repeat(3000),
        createdAt: now, updatedAt: now, state: "answered" }, true);
    }
    const page = log.list();
    expect(page).toHaveLength(60);
    expect(page.at(0)?.id).toBe("440");
    expect(page.at(-1)?.id).toBe("499");
    expect(receipts.dialogue(token, "b", scope).list()).toEqual([]);
    expect(receipts.dialogue(token, "a", { ...scope, contextGeneration: 2 }).list()).toEqual([]);
    expect(receipts.dialogue(token, "a", { ...scope, sessionId: "new" }).list()).toEqual([]);
    now += 86400000;
    expect(log.get("499")).toBeFalsy();
    expect(log.list()).toEqual([]);
    receipts.prune();
    const late = log.put({ ...page[0]!, id: "late", state: "answering", createdAt: now, updatedAt: now }, true);
    receipts.invalidate();
    log.put({ ...late, state: "answered" });
    expect(db.all("SELECT * FROM goal_receipts")).toEqual([]);
  } finally { db.close(); }
});
