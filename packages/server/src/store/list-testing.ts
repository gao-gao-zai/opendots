// SPDX-License-Identifier: GPL-3.0-or-later
// Offline list fixture shared by regression tests and the standalone benchmark.
// Hono executes production handlers in-process; no socket, model, transport or worker starts.
import { Hono } from "hono";
import type { BotEvent } from "@opendots/contracts";
import { Access, type ConsoleDeps } from "../console/access.ts";
import { restrictedApp } from "../console/gateway.ts";
import { registerReadRoutes } from "../http/reads.ts";
import type { HttpAppDeps } from "../http/deps.ts";
import { HttpError, STATUS_BY_CODE } from "../http/errors.ts";
import { Conversation } from "../messaging/conversation.ts";
import type { Binding } from "../messaging/service.ts";
import { openDatabase } from "../db/database.ts";
import { Projector } from "./projector.ts";
import { SqliteStore } from "./sqlite-store.ts";
import { fx } from "./fixtures.ts";

export function listFixture({ orders = 96, bodyBytes = 4096, file = ":memory:" } = {}) {
  const db = openDatabase(file);
  const store = new SqliteStore(db);
  const projector = new Projector(db);
  const now = "2026-11-15T00:00:00.000Z";
  const clock = { now: () => now, nowMs: () => Date.parse(now) };
  const body = "x".repeat(bodyBytes);
  db.tx(() => {
    for (let i = 0; i < 8; i++) projector.upsert("dots", fx.dot({ id: "dot_" + i,
      name: "离线负责人 " + i, projectIds: [], currentSessionId: null }));
    for (let i = 0; i < orders; i++) projector.upsert("workOrders", fx.workOrder({
      id: "wo_" + String(i).padStart(6, "0"), dotId: "dot_" + (i % 8), title: "离线任务 " + i,
      description: body, acceptanceCriteria: body, status: "completed", createdAt: now,
      // Repeated timestamps exercise id tie breaks across multiple authorized Dots.
      updatedAt: new Date(Date.parse(now) + (i % 3) * 1000).toISOString(),
      ...(i % 3 ? { managed: { goalId: "goal", goalTitle: "离线目标", revision: 1,
        scope: { kind: "materials" }, criteria: [], dependsOn: [], paused: false, history: [] } } : {}),
    }));
  });
  const owner = new Hono();
  owner.onError((error, c) => error instanceof HttpError
    ? c.json({ error: error.message }, STATUS_BY_CODE[error.code]) : c.json({ error: String(error) }, 500));
  // The fixture only calls list reads. Leave unrelated services unavailable.
  registerReadRoutes(owner, { store, clock } as unknown as HttpAppDeps);
  const deps = { db, store, clock, redact: (s: string) => s, open: () => true,
    vault: { mode: () => "passphrase" },
    bus: { submit: () => { throw new Error("read fixture cannot execute commands"); } },
  } as unknown as Omit<ConsoleDeps, "plan" | "messaging">;
  const access = new Access(deps, "离线主控");
  const origin = "https://list.test:9443";
  const consoleApp = restrictedApp(origin, access);
  function pair(dotIds: readonly string[]) {
    const joined = access.join(access.issue(), "离线设备");
    const pending = access.info(origin).candidates[0]!;
    const targets = access.info(origin).targets.filter(t => dotIds.some(id => t.label.startsWith("离线负责人 " + id.slice(4) + " · ")));
    access.approve({ action: "approve", id: pending.id, check: joined.check, permissions: [],
      targets: targets.map(t => t.id), hours: 1, maxUsd: 1 });
    const token = access.claim(joined.secret)!;
    const request = (path: string, page?: object, signal?: AbortSignal) => consoleApp.request(origin + path, {
      signal,
      method: "POST", headers: { host: new URL(origin).host, origin, "x-od-console": "1",
        "content-type": "application/json", cookie: "__Host-od-console=" + token }, body: JSON.stringify(page ?? {}),
    });
    return { id: pending.id, token, snapshot: (page?: object, signal?: AbortSignal) => request(page ? "/orders" : "/snapshot", page, signal),
      intent: (text: string, options?: object) => request("/intent", { ...options, text }) };
  }
  function bot(allow: string[]) {
    const binding: Binding = { platform: "telegram", botId: "offline", enabled: true,
      secretName: "unused", allow, defaultDot: allow[0] ?? "", account: "owner", epoch: "offline",
      since: Date.now(), features: { markdown: false, buttons: true, stream: false, template: "" } };
    const conversation = new Conversation(deps, binding, () => true, () => {});
    let output!: Parameters<Conversation["onSend"]>[2];
    let serial = 0;
    conversation.onSend = (_event, _key, card) => { output = card; card.register(["card-" + serial]); };
    const run = async (text: string, callback?: { ref: string; replyTo: string }) => {
      serial++;
      const base = { eventId: "offline-" + serial, at: Date.now(), account: "owner", thread: "" };
      const e: BotEvent = callback ? { ...base, kind: "callback", ...callback } : { ...base, kind: "message", text };
      await conversation.run(e, e.eventId);
      return { output, message: "card-" + serial };
    };
    return { conversation, binding, run };
  }
  return { db, store, projector, owner, access, pair, bot, close: () => { access.close(); db.close(); } };
}
