// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { WatchDraft, WatchPage, WatchPreview, WatchRule } from "@opendots/contracts";
import { openDatabase } from "../db/database.ts";
import { appendEvent } from "../store/event-log.ts";
import { fx } from "../store/fixtures.ts";
import { Projector, rebuildProjections } from "../store/projector.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { day, suggest } from "./draft.ts";
import { WatchService } from "./service.ts";

it("中文时间原句按计划时区转换，项目名称保留原样", () => {
  const now = Date.parse("2026-12-01T00:00:00Z");
  const parse = (text: string) => suggest(text, "Asia/Shanghai", now, [], [{ id: "p", name: "七点" }]).draft;
  expect(parse("两小时后提醒我").rule).toEqual({ kind: "once", at: now + 7_200_000 });
  expect(parse("明天下午三点半提醒我").rule).toEqual({ kind: "once", at: Date.parse("2026-12-02T07:30:00Z") });
  expect(parse("每天早上八点十五分汇总进度，持续三十天")).toMatchObject({ rule: { kind: "daily", hour: 8, minute: 15 }, expiresAt: now + 30 * day });
  expect(parse("关注七点项目的失败").rule).toEqual({ kind: "event", projectId: "p", filter: "issues" });
});

it("S5 · 一个月两次关闭重开、漏查、投影重建、一次撤权，保留读回且不补发重复通知", () => {
  const dir = mkdtempSync(join(tmpdir(), "s5-month-"));
  const path = join(dir, "history.db");
  let db = openDatabase(path);
  const origin = Date.parse("2026-11-01T00:00:00Z");
  let now = origin, unlocked = true;
  const dot = fx.dot({ role: "specialist" });
  const quota = vi.fn(() => []);
  const load = () => new WatchService({ db, store: new SqliteStore(db), enabled: true, quota,
    open: () => unlocked, clock: { nowMs: () => now }, redact: text => text });
  let service = load();
  const dotId = dot.id;
  const owner = "local";
  function confirm(rule: WatchRule) {
    const draft: WatchDraft = { rule, timeZone: "Asia/Shanghai", title: rule.kind, expiresAt: origin + 31 * day };
    const preview = service.submit(owner, { action: "preview", dotId, text: "", timeZone: draft.timeZone, draft }) as WatchPreview;
    expect(preview.missing).toEqual([]);
    return (service.submit(owner, { action: "create", dotId, commandId: randomUUID(), draft, proof: preview.proof! }) as WatchPage)
      .items.find(i => i.rule.kind === rule.kind)!;
  }
  try {
    appendEvent(db, { eventId: "dot", commandId: "create", occurredAt: new Date(now).toISOString(),
      body: { type: "dot.created", payload: dot } });
    rebuildProjections(db);
    const daily = confirm({ kind: "daily", hour: 9, minute: 0 });
    const once = confirm({ kind: "once", at: origin + day * 4 });
    expect(daily.nextCheckAt).toBe(origin + 3_600_000);
    const current = (id: string) => service.list(dotId).items.find(item => item.id === id)!;
    quota.mockClear();
    const ids = new Set<string>();
    let one = "";
    for (let index = 0; index < 30; index++) {
      now = origin + day * index + 3_600_000;
      unlocked = index < 7 || index > 9;
      const before = current(daily.id);
      service.tick();
      const result = current(daily.id);
      if (!unlocked) { expect(result).toEqual(before); continue; }
      if (index === 10) expect(result.gap).toMatchObject({ from: origin + 7 * day + 3_600_000, to: now });
      expect(result.notice?.at).toBe(now);
      expect(result.notice?.text).toContain("当前共 0 项");
      expect(ids.has(result.notice!.id)).toBe(false);
      ids.add(result.notice!.id);
      if (index >= 4) {
        const done = current(once.id);
        expect(done.status).toBe("expired");
        one ||= done.notice!.id;
        expect(done.notice?.id).toBe(one);
      }
      service.submit(owner, { action: "read", dotId, commandId: randomUUID(), id: daily.id, revision: result.revision });
      if (index === 5 || index === 16) {
        service.stop(); db.close();
        db = openDatabase(path);
        rebuildProjections(db);
        service = load();
        service.revalidate();
      }
      service.tick();
      expect(current(daily.id).notice).toEqual({ ...result.notice, read: true });
    }
    expect(ids.size).toBe(27);
    expect(one).not.toBe("");
    expect(quota).not.toHaveBeenCalled();
    new Projector(db).upsert("dots", { ...dot, projectIds: [] });
    service.revalidate();
    expect(current(daily.id)).toMatchObject({ status: "revoked", nextCheckAt: null, notice: null });
    new Projector(db).upsert("dots", dot);
    now += day;
    service.tick();
    expect(current(daily.id).status).toBe("revoked");
    expect(db.get("SELECT count(*) AS n FROM events")).toEqual({ n: 1 });
  } finally { service.stop(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

it("预览绑定本人和原项目身份，项目路径改变、过期、停止开关均不再放行", () => {
  const db = openDatabase(":memory:");
  try {
    let now = 1_800_000_000_000;
    const writer = new Projector(db), dot = fx.dot(), project = fx.project();
    writer.upsert("dots", dot);
    writer.upsert("projects", project);
    const get = (enabled: boolean) => new WatchService({ db, store: new SqliteStore(db), enabled, quota: () => [],
      open: () => true, clock: { nowMs: () => now }, redact: text => text });
    const service = get(true);
    const draft: WatchDraft = { title: "异常", timeZone: "UTC", expiresAt: now + day,
      rule: { kind: "event", projectId: project.id, filter: "issues" } };
    const request = { action: "preview", dotId: dot.id, text: "", timeZone: "UTC", draft } as const;
    const { proof } = service.submit("owner", request) as WatchPreview;
    expect(proof).toBeTruthy();
    const command = { action: "create", dotId: dot.id, commandId: randomUUID(), draft, proof: proof! } as const;
    expect(() => service.submit("other", command)).toThrow();
    writer.upsert("projects", { ...project, rootPath: "/another" });
    expect(() => service.submit("owner", command)).toThrow();
    writer.upsert("projects", project);
    now += 300_001;
    expect(() => service.submit("owner", command)).toThrow();
    expect(() => get(false).submit("owner", request)).toThrow();
    expect(service.list().items).toHaveLength(0);
    expect(db.get("SELECT count(*) AS n FROM watch_receipts")).toEqual({ n: 0 });
  } finally { db.close(); }
});

it("256 条同时到期的关注在一个检查周期内全部得到处理", () => {
  const db = openDatabase(":memory:");
  try {
    let now = 1_800_000_000_000;
    const writer = new Projector(db);
    const service = new WatchService({ db, store: new SqliteStore(db), enabled: true, quota: () => [],
      open: () => true, clock: { nowMs: () => now }, redact: text => text });
    for (let n = 0; n < 4; n++) {
      const dotId = "batch-" + n;
      writer.upsert("dots", fx.dot({ id: dotId, projectIds: [] }));
      for (let i = 0; i < 64; i++) {
        const draft: WatchDraft = { title: String(i), expiresAt: now + day, timeZone: "UTC",
          rule: { kind: "event", projectId: null, filter: "changes" } };
        const preview = service.submit("owner", { dotId, draft, action: "preview", text: "", timeZone: "UTC" }) as WatchPreview;
        service.submit("owner", { dotId, draft, action: "create", commandId: randomUUID(), proof: preview.proof! });
      }
    }
    const start = now;
    const check = () => {
      for (let slot = 0; slot < 4; slot++) { service.tick(); now += 15_000; }
      return service.list().items.map(item => item.lastCheckAt!);
    };
    now += 60_000;
    const first = check();
    expect(first).toHaveLength(256);
    expect(Math.min(...first)).toBe(start + 60_000);
    expect(check().every((time, i) => time - first[i]! === 60_000)).toBe(true);
  } finally { db.close(); }
});
