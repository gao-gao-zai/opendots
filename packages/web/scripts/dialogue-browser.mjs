// SPDX-License-Identifier: GPL-3.0-or-later
// Run on the project's approved build host from packages/web:
// node scripts/dialogue-browser.mjs
// Builds this synthetic page in memory; never starts the app/server or models.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { json } from "node:stream/consumers";
import { build } from "vite";
import react from "@vitejs/plugin-react";

const bundle = await build({ configFile: false, envDir: false, publicDir: false, plugins: [react()],
  define: { "process.env.NODE_ENV": '"production"' },
  build: { write: false, lib: { entry: "scripts/dialogue-window.jsx", formats: ["es"] } } });
const files = [bundle].flat().flatMap(part => part.output);
const entry = files.find(file => file.type === "chunk" && file.isEntry);
assert.ok(entry, "missing offline browser entry");
const css = files.filter(file => file.fileName.endsWith(".css")).map(file => file.source).join("\n");
const prefix = "/" + randomUUID() + "/";
const result = Promise.withResolvers();
const profilePrefix = join(resolve(tmpdir()), "opendots-dialogue-browser-");
const profile = await mkdtemp(profilePrefix);
const server = createServer((req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Security-Policy", "default-src 'self'; connect-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'");
  const url = new URL(req.url, "http://127.0.0.1");
  if (!url.pathname.startsWith(prefix)) return res.writeHead(404).end();
  const path = url.pathname.slice(prefix.length);
  if (path === "result" && req.method === "POST") {
    void json(req).then(verdict => { res.writeHead(204).end(); result.resolve(verdict); }, result.reject);
    return;
  }
  if (path === "" && req.method === "GET") return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Offline dialogue UI evidence</title><link rel="stylesheet" href="style.css"><div id="root"></div><script type="module" src="${entry.fileName}"></script>`);
  if (path === "style.css") return res.writeHead(200, { "Content-Type": "text/css; charset=utf-8" }).end(css);
  const module = files.find(file => file.type === "chunk" && file.fileName === path);
  if (module && req.method === "GET") return res.writeHead(200, { "Content-Type": "text/javascript" }).end(module.code);
  res.writeHead(404).end();
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const chrome = spawn(process.env.CHROME_BIN || "/usr/bin/google-chrome", ["--headless", "--disable-gpu", "--window-size=1000,1000",
  "--no-first-run", "--disable-background-networking", "--disable-sync", "--disable-extensions", "--disable-component-update", "--no-proxy-server",
  "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "--user-data-dir=" + profile,
  `http://127.0.0.1:${server.address().port}${prefix}`], { stdio: "ignore" });
chrome.once("error", result.reject);
chrome.once("exit", code => result.reject(Error("Chrome exited early: " + code)));
const deadline = setTimeout(() => result.reject(Error("Offline dialogue browser timed out")), 60_000);
try {
  const verdict = await result.promise;
  assert.ok(verdict.pass, verdict.error);
  assert.ok(verdict.pass.length >= 12, "missing expected browser scenarios");
  console.log("PASS offline dialogue", JSON.stringify(verdict));
} finally {
  clearTimeout(deadline);
  server.close(); server.closeAllConnections();
  if (chrome.pid && chrome.exitCode === null && chrome.signalCode === null) {
    const exited = once(chrome, "exit"); chrome.kill();
    const force = setTimeout(() => chrome.kill("SIGKILL"), 5000);
    await exited; clearTimeout(force);
  }
  assert.ok(resolve(profile).startsWith(profilePrefix), "unexpected browser profile cleanup path");
  await rm(profile, { recursive: true, force: true });
}
