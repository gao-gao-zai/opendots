// SPDX-License-Identifier: GPL-3.0-or-later
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, fauxAssistantMessage, type AssistantMessage } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { expect, it, vi } from "vitest";
import { createOpenDots } from "../app.ts";
import { createFaux } from "../dot/testing/faux.ts";
import { createProcessManager } from "../process/index.ts";
import { GoalReceipts } from "./goal-receipts.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

/** Failure deadline only; sequencing uses signals and explicit barriers, never sleeps. */
async function bounded<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Error("Timed out waiting for " + label)), 4000);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}
const turn = () => new Promise<void>(resolve => setImmediate(resolve));

it("quiesce aborts an independent answer, waits for late usage and its committed end, and never sends the queued answer", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "od-dialogue-quiesce-")));
  const { faux } = createFaux();
  const model = faux.getModel();
  const entered = deferred<void>(), aborted = deferred<void>(), releaseUsage = deferred<void>();
  const endEntered = deferred<void>(), releaseEnd = deferred<void>(), endSettled = deferred<void>();
  const trace: string[] = [];
  let requests = 0;
  let capturedSignal: AbortSignal | undefined;
  const final: AssistantMessage = { ...fauxAssistantMessage("迟到回答不得披露"), usage: {
    input: 321, output: 45, cacheRead: 6, cacheWrite: 7, totalTokens: 379,
    cost: { input: 0.1, output: 0.2, cacheRead: 0.01, cacheWrite: 0.02, total: 0.33 },
  } };
  const streamSimple: StreamFn = (_model, _context, options) => {
    requests++;
    const stream = createAssistantMessageEventStream();
    if (requests !== 1) {
      stream.end(fauxAssistantMessage("unexpected second request"));
      return stream;
    }
    capturedSignal = options?.signal;
    const onAbort = () => { trace.push("abort"); aborted.resolve(); };
    capturedSignal?.addEventListener("abort", onAbort, { once: true });
    if (capturedSignal?.aborted) onAbort();
    entered.resolve();
    // A cancelled upstream can still send its authoritative final usage later.
    void releaseUsage.promise.then(() => {
      capturedSignal?.removeEventListener("abort", onAbort);
      trace.push("usage");
      stream.end(final);
    });
    return stream;
  };
  const app = createOpenDots({
    dataDir: join(root, "data"), masterKeyFile: join(root, "keys", "master.key"), port: 0,
    hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(root, "home"), USERPROFILE: join(root, "home") },
    logger: { info() {}, warn() {}, error() {} }, watchdog: false,
    createDriver: () => ({}) as never,
    processManager: deps => createProcessManager({ ...deps, linux: { force: "pgroup" } }),
    fetch: async () => { throw Error("Unexpected external fetch"); },
    dot: { resolveModel: async () => ({ model }), streamSimple },
  });
  let quiet: Promise<void> | undefined;
  let returned = false;
  const originalSubmit = app.bus.submit.bind(app.bus);
  const submit = vi.spyOn(app.bus, "submit").mockImplementation(async command => {
    if (command.body.type !== "dot.turn.record" || command.body.payload.purpose !== "private_chat" || command.body.payload.phase !== "end")
      return originalSubmit(command);
    endEntered.resolve();
    await releaseEnd.promise;
    const result = await originalSubmit(command);
    if (result.status === "accepted") trace.push("end-committed");
    endSettled.resolve();
    return result;
  });
  try {
    await bounded(app.start(), "real service start");
    const created = await app.run("user", { type: "dot.create", payload: {
      name: "独立回答静默测试", workflowPolicy: "off", model: { provider: model.provider, modelId: model.id },
    } });
    expect(created.status).toBe("accepted");
    const dotId = (created.status === "accepted" ? created.result : null) as { dotId: string };
    await bounded(app.executor.drain(), "initial session rotation");
    await app.bus.idle(); await app.dots.whenIdle(dotId.dotId);
    const dot = app.store.get("dots", dotId.dotId)!;
    const scope = { sessionId: dot.currentSessionId, contextGeneration: dot.contextGeneration ?? 1 };
    const origin = "http://127.0.0.1:" + app.http!.port;
    const paired = await fetch(app.pairing!.issue(), { redirect: "manual", headers: { connection: "close" } });
    expect(paired.status).toBe(302);
    const cookie = paired.headers.get("set-cookie")!.split(";")[0]!;
    await paired.arrayBuffer();
    const token = cookie.slice(cookie.indexOf("=") + 1);
    const base = origin + "/api/v1/dots/" + dotId.dotId + "/dialogue";
    const headers = { cookie, origin, connection: "close", "content-type": "application/json" };
    const info = await fetch(base + "?sessionId=" + encodeURIComponent(scope.sessionId ?? "") + "&contextGeneration=" + scope.contextGeneration, { headers });
    expect(info.status).toBe(200);
    const { model: answerModel } = await info.json() as { model: { available: boolean; revision: string } };
    expect(answerModel.available).toBe(true);
    const send = async (text: string, requestId: string) => {
      const response = await fetch(base, { method: "POST", headers, body: JSON.stringify({ ...scope, requestId, text,
        confirmModel: true, modelRevision: answerModel.revision }) });
      expect(response.status).toBe(200);
      await response.arrayBuffer();
    };
    const first = randomUUID(), second = randomUUID();
    await send("解释一下缓存", first);
    await bounded(entered.promise, "first offline model request");
    expect(capturedSignal).toBeDefined();
    await send("这一条应留在等待中", second);
    const log = new GoalReceipts(app.db, app.clock).dialogue(token, dotId.dotId, scope);
    expect(log.get(first)?.state).toBe("answering");
    expect(log.get(second)?.state).toBe("queued");
    expect(requests).toBe(1);

    quiet = app.quiesce().then(() => {
      returned = true;
      trace.push("quiesce-returned");
      // Assert inside the actual completion boundary, before the test releases
      // either barrier. An early return cannot be hidden by later cleanup.
      const round = app.store.find("dotTurns", { dotId: dotId.dotId }).filter(row => row.purpose === "private_chat");
      expect(round).toHaveLength(1);
      expect(round[0]).toMatchObject({ inputTokens: 321, outputTokens: 45, cacheReadTokens: 6, cacheWriteTokens: 7,
        costUsd: 0.33, modelRequests: 1 });
      expect(round[0]!.endedAt).not.toBeNull();
    });
    // Install a rejection handler immediately so a deliberately failing baseline
    // never leaves an unhandled quiesce assertion while barriers are held.
    void quiet.catch(() => {});
    const firstBoundary = await bounded(Promise.race([
      aborted.promise.then(() => "aborted"), quiet.then(() => "returned"),
    ]), "abort or erroneous early quiesce return");
    expect(firstBoundary).toBe("aborted");
    expect(capturedSignal!.aborted).toBe(true);
    await turn();
    expect(returned).toBe(false);
    expect(requests).toBe(1);
    expect(app.store.find("dotTurns", { dotId: dotId.dotId }).filter(row => row.purpose === "private_chat")[0]!.endedAt).toBeNull();

    releaseUsage.resolve();
    await bounded(Promise.race([endEntered.promise, quiet]), "late-usage end command");
    await turn();
    expect(returned).toBe(false);
    expect(requests).toBe(1);
    releaseEnd.resolve();
    await bounded(quiet, "quiesce after final usage and committed turn end");
    expect(trace).toEqual(["abort", "usage", "end-committed", "quiesce-returned"]);
    expect(requests).toBe(1);
    expect(log.get(first)?.answer).toBeUndefined();
    expect(log.get(second)?.answer).toBeUndefined();
    expect(log.get(second)?.state).toBe("failed");
    const sequence = app.store.lastSequence();
    const writes = app.db.get<{ count: number }>("SELECT total_changes() AS count")!.count;
    await turn(); await app.bus.idle();
    expect(app.store.lastSequence()).toBe(sequence);
    expect(app.db.get<{ count: number }>("SELECT total_changes() AS count")!.count).toBe(writes);
    expect(requests).toBe(1);
  } finally {
    // Release both gates even if the baseline never aborts or returns too early.
    // The failing test must not pin a model, a command or the service teardown.
    releaseUsage.resolve(); releaseEnd.resolve();
    await bounded(quiet?.catch(() => {}) ?? Promise.resolve(), "failed-case quiesce cleanup");
    if (requests > 0) await bounded(endSettled.promise, "failed-case model round cleanup");
    await turn();
    submit.mockRestore();
    await bounded(app.stop(), "real service shutdown");
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
