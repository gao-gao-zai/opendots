// SPDX-License-Identifier: GPL-3.0-or-later
import { afterEach, expect, it } from "vitest";
import { openDatabase, type Db } from "../db/database.ts";
import { ExperienceService } from "../experience/service.ts";
import { fx } from "../store/fixtures.ts";
import { Projector } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { tokenHarness } from "./m5-d-harness.ts";

let db: Db;
afterEach(() => db.close());
it("主控预览和来源删除可管理；普通 API token 无权读取或作出决定", async () => {
  db = openDatabase(":memory:");
  const store = new SqliteStore(db), projector = new Projector(db);
  projector.upsert("dots", fx.dot({ projectIds: [] }));
  projector.upsert("dotSessions", fx.dotSession());
  const service = new ExperienceService({ db, store, clock: { nowMs: Date.now }, redact: text => text });
  const h = await tokenHarness({ experiences: service });
  const address = { sessionId: "dss_1", contextGeneration: 1 }, endpoint = "/api/v1/dots/dot_1/experiences";
  const created = await h.request("POST", endpoint + "/preview", { body: { address, scope: { kind: "personal" }, title: "方法", body: "离线方法", sourceText: "以后先核对结果" } });
  expect(created.status).toBe(200);
  const draft = await created.json() as import("@opendots/contracts").ExperienceRecord;
  expect((await h.request("POST", endpoint + "/" + draft.id + "/decide", { body: { address, commandId: "save", version: draft.version, action: "save" } })).status).toBe(200);
  const token = await h.activeToken("admin");
  expect((await h.bearer("GET", endpoint + "?sessionId=dss_1&contextGeneration=1", token.token)).status).toBeGreaterThanOrEqual(400);
  expect((await h.bearer("POST", endpoint + "/preview", token.token, { body: { address, scope: { kind: "personal" }, title: "伪造", body: "不允许", sourceText: "不允许" } })).status).toBeGreaterThanOrEqual(400);
  const removed = await h.request("POST", endpoint + "/sources/" + draft.source.id + "/delete", { body: { address, commandId: "remove", version: 1 } });
  expect(removed.status).toBe(200);
  expect(service.context("dot_1", address).items).toEqual([]);
  expect((await h.request("GET", endpoint + "?sessionId=dss_1&contextGeneration=1", { cookie: null })).status).toBeGreaterThanOrEqual(400);
  await h.svc.stop();
});
