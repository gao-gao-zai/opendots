// SPDX-License-Identifier: GPL-3.0-or-later
// Optional offline exercise. From packages/web run node scripts/t20-browser.mjs.
// The two frames use different paired sessions. Neither cookie enters Chrome.
import "../../testkit/src/vitest-isolate-home.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { Scenario } from "../../testkit/src/scenario.ts";
import { webClient } from "../../testkit/src/scenario-memory.ts";

const bundle = await build({
  configFile: false, envFile: false, publicDir: false, plugins: [react()],
  define: { "process.env.NODE_ENV": '"production"' },
  build: { write: false, lib: { entry: "scripts/t20-window.jsx", formats: ["es"] } },
});
const files = [bundle].flat().flatMap(part => part.output);
const entry = files.find(file => file.type === "chunk" && file.isEntry);
const css = files.filter(file => file.fileName.endsWith(".css")).map(file => file.source).join("\n");

async function exercise(sc) {
  const clients = [await webClient(sc), await webClient(sc)];
  assert.ok(clients[0].cookie && clients[1].cookie && clients[0].cookie !== clients[1].cookie);
  const item = { dotId: sc.dotId, title: "核对", description: "原始要求", scope: { kind: "materials" }, criteria: ["标出来源"] };
  const created = await clients[0].post("/goals", { title: "双窗核对", items: [item, { ...item, title: "整理" }] });
  assert.equal(created.status, 200);
  const { goalId, workOrderIds } = created.body.result;
  const detail = "/work-orders/" + encodeURIComponent(workOrderIds[0]);
  const control = "/goals/" + encodeURIComponent(goalId) + "/control";
  const reads = [detail, "/work-orders", "/dots", "/projects", "/machines", "/runtimes", "/workspaces", "/settings", "/agents"];
  const prefix = "/" + crypto.randomUUID() + "/";
  const result = Promise.withResolvers();
  const race = Promise.withResolvers();
  const revisions = new Map();
  const actions = [];

  async function handle(req, res) {
    const url = new URL(req.url, "http://127.0.0.1");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:");
    if (!url.pathname.startsWith(prefix)) return res.writeHead(404).end();
    const path = url.pathname.slice(prefix.length);
    if (path === "" && req.method === "GET") {
      return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(
        `<!doctype html><meta charset="utf-8"><style>${css}</style><body data-order="${workOrderIds[0]}"><div id="root"></div><script type="module" src="${entry.fileName}"></script></body>`);
    }
    const module = files.find(file => file.type === "chunk" && file.fileName === path);
    if (module && req.method === "GET") return res.writeHead(200, { "Content-Type": "text/javascript" }).end(module.code);
    if (path === "result" && req.method === "POST") {
      const verdict = await json(req);
      res.writeHead(204).end();
      return result.resolve(verdict);
    }
    const match = /^([01])(\/.*)$/.exec(path);
    if (!match) return res.writeHead(404).end();
    const [, slot, route] = match;
    let response;
    if (req.method === "GET" && reads.includes(route)) {
      response = await clients[slot].get(route + url.search);
      assert.equal(response.status, 200, "GET " + route);
    } else {
      assert.equal(req.method, "POST", "Unexpected route " + route);
      const body = await json(req);
      assert.ok(body.commandId);
      if (route === detail + "/control") {
        assert.equal(body.action, "revise");
        // Hold the first request until both users have submitted revision 1.
        if (body.revision === 1) {
          assert.ok(!revisions.has(slot));
          revisions.set(slot, body.description);
          if (revisions.size === 2) race.resolve();
          await race.promise;
        }
      } else {
        assert.equal(route, control);
        assert.ok(["pause", "resume"].includes(body.action));
        if (body.action === "pause") {
          const old = body.revisions.find(r => r.workOrderId === workOrderIds[0]);
          assert.equal(old.revision, 2);
          assert.equal(sc.get("workOrders", old.workOrderId).managed.revision, 3);
        }
      }
      response = await clients[slot].post(route, body);
      actions.push([body.action, response.status]);
      if (body.action === "pause") {
        for (const id of workOrderIds) assert.equal(sc.get("workOrders", id).managed.paused, true);
      }
    }
    res.writeHead(response.status, { "Content-Type": "application/json" }).end(JSON.stringify(response.body));
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(error => { res.destroy(); result.reject(error); });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const chrome = spawn(process.env.CHROME_BIN || "/usr/bin/google-chrome", [
    "--headless", "--disable-gpu", "--window-size=900,900", "--no-first-run", "--disable-background-networking",
    "--disable-sync", "--disable-extensions", "--disable-component-update", "--no-proxy-server",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "--user-data-dir=" + join(sc.root, "chrome"),
    `http://127.0.0.1:${server.address().port}${prefix}`,
  ], { stdio: "ignore" });
  chrome.once("error", result.reject);
  chrome.once("exit", code => result.reject(new Error("Chrome exited early: " + code)));
  const timeout = setTimeout(() => result.reject(new Error("T20 browser timed out")), 60_000);
  try {
    const verdict = await result.promise;
    assert.ok(verdict.pass, verdict.error);
    assert.equal(new Set(revisions.values()).size, 2);
    assert.deepEqual(actions.slice(0, 2).map(([, status]) => status).sort((a, b) => a - b), [200, 409]);
    assert.deepEqual(actions.slice(2), [["revise", 200], ["pause", 200], ["resume", 200]]);
    for (const id of workOrderIds) assert.equal(sc.get("workOrders", id).managed.paused, false);
    assert.equal(sc.model.requests.length, 0);
    console.log("PASS T20", verdict.pass.join(" "), JSON.stringify(actions));
  } finally {
    clearTimeout(timeout);
    server.close();
    server.closeAllConnections();
    if (chrome.pid && chrome.exitCode === null && chrome.signalCode === null) {
      const exit = once(chrome, "exit");
      chrome.kill();
      const force = setTimeout(() => chrome.kill("SIGKILL"), 5000);
      await exit;
      clearTimeout(force);
    }
  }
}

const sc = await Scenario.create({ http: true });
try {
  await exercise(sc);
} finally {
  await sc.close();
}
