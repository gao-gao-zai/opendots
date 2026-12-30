// SPDX-License-Identifier: GPL-3.0-or-later
// OFFLINE SYNTHETIC UI EVIDENCE ONLY. Copy both scripts to packages/web/scripts,
// then from packages/web run: node scripts/config-browser.mjs
// Requires the same Node/Vite/Chrome environment as t20-browser.mjs.
// Real: ConfigChanges/ChangeCard, Composer, React Query, REST client, contracts.
// Stubbed: paired owner, task/dot data, proposal creation, vault verification,
// writes, runtime observation and expiry/revocation. No model/provider/core/db.
// No real authentication, persistence, scheduler or execution is proved here.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { json } from "node:stream/consumers";
import { createServer } from "node:http";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { ConfigChange, requestedConfigChange } from "../../contracts/src/config-changes.ts";

const bundle = await build({
  configFile: false, envDir: false, publicDir: false, plugins: [react()],
  define: { "process.env.NODE_ENV": '"production"' },
  build: { write: false, lib: { entry: "scripts/config-window.jsx", formats: ["es"] } },
});
const files = [bundle].flat().flatMap(part => part.output);
const entry = files.find(file => file.type === "chunk" && file.isEntry);
assert.ok(entry, "Vite entry missing");
const css = files.filter(file => file.fileName.endsWith(".css")).map(file => file.source).join("\n");
const order = { id: "wo_config_offline", dotId: "dot_config_offline", title: "离线配置交互", status: "working",
  managed: { revision: 3, paused: false, criteria: [], dependsOn: [], history: [] } };
const dot = { id: order.dotId, name: "离线专业 Dot", brain: { kind: "api" }, model: "fixture-only-never-resolved" };
const values = { patrolIntervalMin: null, "info.maxPages": 20 };
const grants = [], operations = [], requests = [], writes = [], fixtures = [];
const prefix = "/" + randomUUID() + "/";
const outcome = Promise.withResolvers();
const tempPrefix = join(resolve(tmpdir()), "opendots-config-browser-");
const root = await mkdtemp(tempPrefix);
const effective = (field, value) => value ?? (field === "patrolIntervalMin" ? 15 : 20);
const active = () => grants.filter(g => g.expires > Date.now());
function view() {
  return { compatible: true, grants: active(), operations: operations.map(op => ({ ...op,
    status: op.status === "pending" && (op.expires <= Date.now() || !active().some(g => g.id === op.grantId)) ? "expired" : op.status,
  })).map(({ grantId: _grantId, ...op }) => op) };
}
function proposal(grant, after, restoreOf = null) {
  const before = values[grant.field];
  const op = { ...grant, id: randomUUID(), grantId: grant.id, before, after,
    effectiveBefore: effective(grant.field, before), effectiveAfter: effective(grant.field, after),
    expires: Date.now() + 60_000, status: "pending", verified: false, restoreOf };
  op.digest = createHash("sha256").update(JSON.stringify(op)).digest("hex");
  operations.unshift(op);
  return op;
}
function strict(body, keys) { assert.deepEqual(Object.keys(body).sort(), [...keys].sort()); }
function reply(res, body, status = 200) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify(body));
}
function conflict(res) { reply(res, { error: { code: "conflict", message: "离线 stub：字段未授权或原差异已失效" } }, 409); }
async function handle(req, res) {
  const url = new URL(req.url, "http://127.0.0.1");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Security-Policy", "default-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'");
  if (!url.pathname.startsWith(prefix)) return res.writeHead(404).end();
  const path = url.pathname.slice(prefix.length);
  if (path === "" && req.method === "GET") return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Offline synthetic config flow</title><style>${css}</style><div id="root"></div><script type="module" src="${entry.fileName}"></script>`);
  const chunk = files.find(file => file.type === "chunk" && file.fileName === path);
  if (chunk && req.method === "GET") return res.writeHead(200, { "Content-Type": "text/javascript" }).end(chunk.code);
  if (path === "result" && req.method === "POST") {
    const result = await json(req); res.writeHead(204).end(); outcome.resolve(result); return;
  }
  requests.push({ method: req.method, path, query: url.search });
  if (req.method === "GET") {
    if (path === "api/dots") { assert.equal(url.search, ""); return reply(res, { items: [dot], nextCursor: null }); }
    if (path === "api/work-orders") {
      assert.deepEqual([...url.searchParams].sort(), [
        ["limit", "40"], ["managed", "1"], ["purpose", "config"], ["view", "summary"],
      ]);
      const { id, title, dotId, status, managed: { revision } } = order;
      return reply(res, { items: [{ id, title, dotId, status, updatedAt: "2030-01-01T00:00:00Z", inboxGroup: null,
        managed: { goalId: "goal:" + id, goalTitle: title, revision } }], total: 1, nextCursor: null });
    }
    if (path === "api/work-orders/" + order.id) { assert.equal(url.search, "?managed=1"); return reply(res, order); }
    if (path === "api/config-changes") { assert.equal(url.search, ""); return reply(res, view()); }
    if (path.startsWith("api/config-changes/")) {
      assert.equal(url.search, "");
      const op = view().operations.find(op => op.id === path.slice("api/config-changes/".length));
      assert.ok(op, "Unknown operation lookup"); return reply(res, op);
    }
    assert.fail("Unexpected GET " + path);
  }
  assert.equal(req.method, "POST"); assert.equal(url.search, "");
  const body = await json(req);
  if (path === "fixture/propose") {
    strict(body, ["text", "workOrderId", "revision"]);
    assert.equal(body.workOrderId, order.id); assert.equal(body.revision, 3);
    const change = requestedConfigChange(body.text);
    fixtures.push({ action: "synthetic-message", text: body.text });
    if (!change) return reply(res, { proposed: false });
    const grant = active().find(g => g.field === change.field);
    if (!grant) return conflict(res);
    assert.ok(Object.hasOwn(values, change.field), "Fixture has no value for field");
    assert.ok(change.value === null || (change.value >= 0 && change.value <= 1000));
    return reply(res, { proposed: true, id: proposal(grant, change.value).id });
  }
  if (path === "fixture/runtime") {
    strict(body, ["id", "runtime"]); assert.ok(["waiting", "matched", "mismatch"].includes(body.runtime));
    const op = operations.find(op => op.id === body.id); assert.equal(op?.status, "saved");
    op.runtime = body.runtime; fixtures.push({ action: "synthetic-runtime", ...body });
    return reply(res, { ok: true });
  }
  if (path === "fixture/expire") {
    strict(body, ["id"]); const op = operations.find(op => op.id === body.id); assert.equal(op?.status, "pending");
    op.expires = Date.now() + 1500; fixtures.push({ action: "shortened-expiry", id: op.id });
    return reply(res, { ok: true });
  }
  assert.equal(path, "api/config-changes", "Unexpected POST route");
  const input = ConfigChange.parse(body);
  // Only a dummy constant reaches this stub; omit even that from evidence.
  writes.push({ action: input.action, ...(input.field ? { field: input.field } : {}),
    ...(input.id ? { id: input.id } : {}), ...(input.digest ? { digest: input.digest, ownerProof: !!input.passphrase } : {}) });
  if (input.action === "grant") {
    assert.equal(input.workOrderId, order.id); assert.equal(input.revision, 3);
    assert.ok(Object.hasOwn(values, input.field));
    grants.push({ id: randomUUID(), workOrderId: order.id, revision: 3, dotId: dot.id, field: input.field, expires: Date.now() + 900_000 });
  } else if (input.action === "revoke") {
    const index = grants.findIndex(g => g.id === input.id); assert.notEqual(index, -1); grants.splice(index, 1);
  } else {
    const op = operations.find(op => op.id === input.id); assert.ok(op);
    const grant = active().find(g => g.field === op.field && g.workOrderId === op.workOrderId && g.revision === op.revision);
    if (input.action === "restore") {
      assert.equal(op.status, "saved"); assert.ok(op.verified); assert.equal(values[op.field], op.after); assert.ok(grant);
      proposal(grant, op.before, op.id);
    } else {
      if (view().operations.find(item => item.id === op.id)?.status !== "pending") return conflict(res);
      if (input.action === "reject") op.status = "rejected";
      else {
        assert.equal(input.action, "approve"); assert.equal(input.digest, op.digest); assert.equal(values[op.field], op.before);
        if (op.field !== "patrolIntervalMin") assert.equal(input.passphrase, "offline-dummy-owner-proof");
        else assert.equal(input.passphrase, undefined);
        values[op.field] = op.after;
        // Prior receipts become unverified, just as a subsequent write can stale them.
        for (const old of operations.filter(item => item.field === op.field)) old.verified = false;
        op.status = "saved"; op.verified = true; op.runtime = "waiting";
      }
    }
  }
  return reply(res, view());
}

const server = createServer((req, res) => handle(req, res).catch(error => { res.destroy(); outcome.reject(error); }));
let chrome, timeout;
try {
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  chrome = spawn(process.env.CHROME_BIN || "/usr/bin/google-chrome", [
    "--headless", "--disable-gpu", "--window-size=900,1000", "--no-first-run", "--disable-background-networking",
    "--disable-sync", "--disable-extensions", "--disable-component-update", "--no-proxy-server",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "--user-data-dir=" + join(root, "chrome"),
    `http://127.0.0.1:${server.address().port}${prefix}`,
  ], { stdio: "ignore" });
  chrome.once("error", outcome.reject);
  chrome.once("exit", code => outcome.reject(new Error("Chrome exited early: " + code)));
  timeout = setTimeout(() => outcome.reject(new Error("Config offline browser timed out")), 60_000);
  const verdict = await outcome.promise;
  assert.ok(Array.isArray(verdict.pass) && verdict.pass.length >= 15, verdict.error || "Incomplete browser verdict");
  assert.equal(verdict.error, undefined);
  assert.deepEqual(writes.map(w => w.action), ["grant", "approve", "restore", "approve", "grant", "approve", "reject", "revoke", "revoke"]);
  assert.equal(values.patrolIntervalMin, null);
  assert.equal(values["info.maxPages"], 0);
  assert.equal(active().length, 0);
  assert.equal(writes.filter(w => w.action === "approve").length, 3);
  assert.ok(requests.some(req => req.method === "GET" && req.path.startsWith("api/config-changes/")), "Original operation lookup must reach stub");
  const evidence = { kind: "offline-synthetic-browser-evidence", pass: verdict.pass, snapshots: verdict.snapshots,
    boundaries: ["Actual React config panel, Composer, REST client and shared contract parser", "Synthetic task-message/proposal, owner proof, save/runtime and expiry fixtures", "No real model/provider, auth, DB, scheduler or execution verification"],
    network: "Loopback only; Chrome DNS blocked; CSP same origin; HTTP route whitelist", requests, writes, fixtures,
    finalStubValues: values, realModelRequests: 0 };
  if (process.env.CONFIG_BROWSER_REPORT) await writeFile(process.env.CONFIG_BROWSER_REPORT, JSON.stringify(evidence, null, 2) + "\n");
  console.log("PASS config-browser " + JSON.stringify(evidence));
} finally {
  clearTimeout(timeout); server.close(); server.closeAllConnections();
  if (chrome?.pid && chrome.exitCode === null && chrome.signalCode === null) {
    const exit = once(chrome, "exit"); chrome.kill();
    const force = setTimeout(() => chrome.kill("SIGKILL"), 5000);
    await exit; clearTimeout(force);
  }
  assert.ok(resolve(root).startsWith(tempPrefix), "Cleanup must stay inside the generated temporary profile");
  // Chrome's profile workers may finish their last write just after the
  // browser process exits. Keep cleanup bounded and fail on persistent errors.
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}
