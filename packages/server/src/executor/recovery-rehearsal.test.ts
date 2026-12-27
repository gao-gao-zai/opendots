// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openDatabase } from "../db/database.ts";
import { SqliteEffectStore } from "./store.ts";
import { rehearseRestart } from "./recovery-rehearsal-testing.ts";

it("C80 recovery reconciles abandoned process actions before a real queue drains twice", async () => {
  const root = mkdtempSync(join(tmpdir(), "od-recovery-"));
  const file = join(root, "restart.sqlite");
  const now = "2026-11-15T00:00:00.000Z";
  try {
    const db = openDatabase(file);
    try {
      const effects = new SqliteEffectStore(db.raw);
      for (const effectId of ["queued", "sent", "unknown"]) {
        effects.insert({ effectId, commandId: "cmd_3", queueKey: "agent:ag_1",
          body: { type: "agent.start", payload: { agentId: "ag_1", generation: 1, turnId: "agt_1", text: "offline" } },
          availableAt: now, createdAt: now });
        if (effectId !== "queued") effects.claim(effectId, now);
        if (effectId === "sent") effects.finish(effectId, "succeeded", null, now);
      }
    } finally { db.close(); }
    expect(await rehearseRestart(file)).toEqual(["safe_wake"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
