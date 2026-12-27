// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { WorkOrder, type Dot } from "@opendots/contracts";
import { openDatabase } from "../db/database.ts";
import type { HttpAppDeps } from "./deps.ts";
import { manageDrafts } from "./goal-drafts.ts";
import { sessionHashOf } from "./auth.ts";

function fixture() {
  let chief = { id: "chief", role: "chief", status: "idle", currentSessionId: "session", contextGeneration: 1 } as Dot;
  let order = WorkOrder.parse({ id: "a", dotId: "worker", title: "核查", description: "private original requirement",
    status: "working", plan: [], progress: null, inputRequired: null, result: null, createdAt: "now", updatedAt: "now",
    managed: { goalId: "g", goalTitle: "原目标", revision: 2, members: ["a"], scope: { kind: "materials" },
      dependsOn: [], paused: false, history: [], criteria: [{ id: "c", title: "依据", status: "pending" }],
      coordination: { origin: { dotId: "chief", sessionId: "session" }, coordinatorId: "chief", consents: [] } } });
  const store = { get: (collection: string, id: string) => collection === "dots" && id === chief.id ? chief :
    collection === "workOrders" && id === order.id ? order : null } as unknown as HttpAppDeps["store"];
  const source = { goalId: "g", origin: { dotId: "chief", sessionId: "session" }, generation: 1 };
  const draft = { revisions: [{ workOrderId: "a", revision: 2 }], text: "剩余保密建议\n保留出处、禁止发布\n验收清单\n- 逐条核对" };
  return { store, source, draft, chief: () => chief, order: () => order,
    setChief: (value: Dot) => { chief = value; }, setOrder: (value: WorkOrder) => { order = value; } };
}
type Read = { version: string; expires: string; draft: ReturnType<typeof fixture>["draft"] | null; stale: boolean };

it("C75 encrypted continuation survives database reopen and remains isolated from pending registration drafts", () => {
  const folder = mkdtempSync(join(tmpdir(), "od-c75-")), file = join(folder, "draft.db"), f = fixture();
  let db = openDatabase(file);
  const token = "original-browser-session", now = Date.UTC(2026, 11, 20);
  db.run("INSERT INTO web_sessions(session_hash,created_at,expires_at,last_seen_at) VALUES(?,?,?,?)",
    sessionHashOf(token), new Date(now).toISOString(), new Date(now + 30 * 86400000).toISOString(), new Date(now).toISOString());
  const call = (input: unknown, paired = token) => manageDrafts(db, now, paired, input, f.store);
  try {
    const pending = { goalId: "g", revisions: f.draft.revisions, questions: [], items: [{ registered: "a" },
      { scope: null, dotId: "", title: "待安排", description: "pending secret", criteria: "原条件", duty: "", dependsOn: [] }] };
    const pendingSaved = call({ action: "save", draft: pending, version: null }) as { version: string };
    const saved = call({ action: "coordination-save", source: f.source, draft: f.draft, version: null }) as { version: string };
    const row = db.get<{ ciphertext: Uint8Array; request_hash: string }>("SELECT * FROM goal_receipts WHERE request_hash GLOB 'draft:coordination:*'")!;
    expect(row.request_hash).toMatch(/^draft:coordination:/);
    expect(Buffer.from(row.ciphertext).toString("utf8")).not.toContain(f.draft.text);
    expect(Buffer.from(row.ciphertext).toString("utf8")).not.toContain("private original requirement");
    expect(call({ action: "list" })).toMatchObject({ drafts: [{ goalId: "g", version: pendingSaved.version }] });
    db.close(); db = openDatabase(file);
    const restored = call({ action: "coordination-read", source: f.source }) as Read;
    expect(restored).toMatchObject({ draft: f.draft, version: saved.version, stale: false });
    for (const key of ["commandId", "basis", "confirmed", "consent", "runtimeId", "reserveUsd"])
      expect(restored.draft).not.toHaveProperty(key);
    expect(call({ action: "coordination-read", source: f.source }, "other-browser")).toEqual({ draft: null });
    expect(call({ action: "coordination-read", source: { ...f.source, goalId: "other-goal" } })).toEqual({ draft: null });
    expect(() => call({ action: "coordination-save", source: f.source, draft: f.draft, version: null })).toThrow();
    const updated = call({ action: "coordination-save", source: f.source, draft: { ...f.draft, text: "新编辑" }, version: saved.version }) as { version: string };
    expect(() => call({ action: "coordination-delete", source: f.source, version: saved.version })).toThrow();
    expect(call({ action: "coordination-delete", source: f.source, version: updated.version })).toEqual({ deleted: true });
    expect(call({ action: "coordination-read", source: f.source })).toEqual({ draft: null });
    expect(call({ action: "read", goalId: "g", version: pendingSaved.version })).toMatchObject({ draft: pending, stale: false });
  } finally { db.close(); rmSync(folder, { recursive: true, force: true }); }
});

it("C75 stale vectors only recover text; replaced source, approval injection and expired drafts cannot be reused", () => {
  const db = openDatabase(":memory:"), f = fixture(), now = Date.UTC(2026, 11, 20), token = "owner";
  db.run("INSERT INTO web_sessions(session_hash,created_at,expires_at,last_seen_at) VALUES(?,?,?,?)",
    sessionHashOf(token), new Date(now).toISOString(), new Date(now + 30 * 86400000).toISOString(), new Date(now).toISOString());
  const call = (input: unknown) => manageDrafts(db, now, token, input, f.store);
  try {
    const save = { action: "coordination-save", source: f.source, draft: f.draft, version: null };
    for (const extra of [{ basis: "a".repeat(64) }, { commandId: "old-adoption" }, { confirmed: true }, { consent: true }, { runtimeId: "executor" }])
      expect(() => call({ ...save, draft: { ...f.draft, ...extra } })).toThrow();
    call(save);
    const original = f.order();
    f.setOrder({ ...original, managed: { ...original.managed!, revision: 3 } });
    const restored = call({ action: "coordination-read", source: f.source }) as Read;
    expect(restored).toMatchObject({ stale: true, draft: f.draft });
    expect(() => call({ ...save, version: restored.version })).toThrow();
    f.setChief({ ...f.chief(), currentSessionId: "new-session", contextGeneration: 2 });
    expect(() => call({ action: "coordination-read", source: f.source })).toThrow();
    expect(call({ action: "coordination-read", source: { ...f.source, origin: { ...f.source.origin, sessionId: "new-session" }, generation: 2 } }))
      .toEqual({ draft: null });
    f.setChief({ ...f.chief(), currentSessionId: "session", contextGeneration: 1 });
    f.setOrder({ ...original, managed: { ...original.managed!, coordination: { ...original.managed!.coordination!, coordinatorId: "replacement" } } });
    expect(() => call({ action: "coordination-read", source: f.source })).toThrow();
    f.setOrder(original);
    expect(manageDrafts(db, now + 8 * 86400000, token, { action: "coordination-read", source: f.source }, f.store)).toEqual({ draft: null });
    expect(f.order()).toEqual(original);
  } finally { db.close(); }
});
