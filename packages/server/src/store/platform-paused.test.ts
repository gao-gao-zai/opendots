// SPDX-License-Identifier: GPL-3.0-or-later
// 全局暂停的标记（m6-spec 4.7 第 4 点）：platform.paused、platform.resumed 投影到 platform_state 的 paused 行（迁移 012 的表，
// 不用新迁移）。继续以后行留着、值是 JSON 的 null；SQLite 和内存读模型读到的一样，重建以后也一样（重启后照旧是暂停）。
import type { EventBody } from "@opendots/contracts";
import { MemoryState } from "@opendots/core";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type Db } from "../db/database.ts";
import { appendEvent } from "./event-log.ts";
import { Projector, rebuildProjections } from "./projector.ts";
import { SqliteStore } from "./sqlite-store.ts";

const T = "2026-11-20T00:00:00.000Z";
const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

function setup() {
  const db = openDatabase(":memory:");
  dbs.push(db);
  const store = new SqliteStore(db);
  const projector = new Projector(db);
  const mem = new MemoryState();
  let n = 0;
  const emit = (body: EventBody) =>
    db.tx(() => {
      const e = appendEvent(db, { eventId: `evt_${++n}`, body, commandId: `cmd_${n}`, occurredAt: T });
      projector.apply(e);
      mem.applyEvent(body, `cmd_${n}`);
    });
  const row = () => db.get<{ value_json: string }>("SELECT value_json FROM platform_state WHERE key = 'paused'")?.value_json ?? null;
  return { db, store, mem, emit, row };
}

describe("platform_state 的 paused 行", () => {
  it("没暂停过：没有这一行，读到 null", () => {
    const h = setup();
    expect(h.store.platformState("paused")).toBeNull();
    expect(h.row()).toBeNull();
  });

  it("暂停写快照，继续写 null；SQLite 和内存读模型一样，重建以后也一样", () => {
    const h = setup();
    h.emit({ type: "platform.paused", payload: { since: T, by: "tray" } });
    expect(h.store.platformState("paused")).toEqual({ since: T, by: "tray" });
    expect(h.mem.platformState("paused")).toEqual({ since: T, by: "tray" });
    rebuildProjections(h.db);
    expect(h.store.platformState("paused")).toEqual({ since: T, by: "tray" });

    h.emit({ type: "platform.resumed", payload: { at: T, by: "web" } });
    expect(h.row()).toBe("null");
    expect(h.store.platformState("paused")).toBeNull();
    expect(h.mem.platformState("paused")).toBeNull();
    rebuildProjections(h.db);
    expect(h.row()).toBe("null");
    expect(h.store.platformState("paused")).toBeNull();
  });

  it("不碰别的行（vault、data_dir）", () => {
    const h = setup();
    h.emit({ type: "vault.updated", payload: { mode: "default", keyId: "1".repeat(32), reason: "record", changedAt: T, rotatedAt: null } });
    h.emit({ type: "platform.paused", payload: { since: T, by: "web" } });
    h.emit({ type: "platform.resumed", payload: { at: T, by: "web" } });
    expect(h.store.platformState("vault")).toMatchObject({ keyId: "1".repeat(32) });
    expect(h.db.all<{ key: string }>("SELECT key FROM platform_state ORDER BY key").map((r) => r.key)).toEqual(["paused", "vault"]);
  });
});
