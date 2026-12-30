// SPDX-License-Identifier: GPL-3.0-or-later
// 在 packages/web 执行 pnpm build 后运行 node scripts/dist-smoke.mjs。
// 直接提供构建文件，只允许读取合成数据。独立的同源外框操作页面，不修改 dist。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import { gzipSync } from "node:zlib";
import { DEFAULT_SETTINGS } from "@opendots/contracts";
import { dot, dotCosts, passVault } from "../src/test/fixtures.ts";
import { dotSession, hierarchy, workOrder } from "../src/test/m2-f-fixtures.ts";

const page = (...items) => ({ items, nextCursor: null });
const order = workOrder({ managed: {
  goalId: "goal:wo_1", goalTitle: "离线核对", members: ["wo_1"], revision: 1, paused: false,
  history: [], scope: { kind: "materials" }, dependsOn: [], criteria: [{ id: "c", title: "来源", status: "pending" }],
} });
const board = Array.from({ length: 41 }, (_, i) => ({
  id: "wo_" + (i + 1), title: i ? "分页任务 " + (i + 1) : order.title, dotId: order.dotId, status: "working",
  createdAt: order.createdAt, updatedAt: order.updatedAt, deadline: null, closedAt: null, origin: order.origin,
  issuerDotId: null, stall: { count: 0, level: 0 }, managed: { goalTitle: "离线核对", paused: false },
  progress: { total: 1, done: 0, kind: "criteria" },
}));
const quota = { at: "2026-12-29T12:00:00Z", refreshing: false, automatic: false, intervalSeconds: 600, items: [
  { id: "runtime:codex", name: "离线额度账号", kind: "runtime", platform: "Codex", status: "ok", source: "reported", at: "2026-12-29T12:00:00Z", detail: "合成快照", limitedUntil: null, refreshable: true,
    windows: [{ label: "每周", remaining: 58, unit: "percent", resetsAt: null }, { label: "短时", remaining: 0, unit: "percent", resetsAt: null }] },
  { id: "provider:unknown", name: "未知供应商", kind: "provider", platform: "其他", status: "unsupported", source: "none", at: null, detail: "暂无官方查询接口", limitedUntil: null, refreshable: false, windows: [] },
] };
const quotaActions = [];
const reads = new Map([
  ["/quotas", quota],
  ["/settings", DEFAULT_SETTINGS], ["/system", { gate: "open", paused: null }], ["/vault", passVault({ state: "locked" })],
  ["/dots", page(dot())], ["/dots/dot_1", dot()], ["/dots/dot_1/costs", dotCosts()],
  ["/dots/hierarchy", hierarchy()], ["/dots/dot_1/sessions", page(dotSession({ id: "dss_1" }))],
  ["/work-orders", page(order)], ["/work-orders/wo_1", order],
]);
for (const path of [
  "/agents", "/requests", "/notifications", "/projects", "/workspaces", "/runtimes", "/machines",
  "/memory-repos", "/info-tasks", "/schedules", "/dots/dot_1/memories", "/dots/dot_1/compactions",
  "/dots/dot_1/deliveries", "/dots/dot_1/sessions/dss_1/messages",
]) reads.set(path, page());

async function smoke() {
  const frame = document.querySelector("iframe");
  const win = frame.contentWindow;
  const get = selector => win.document.querySelector(selector);
  const button = name => [...win.document.querySelectorAll("button")].find(el => el.textContent.trim() === name);
  const scripts = () => win.performance.getEntriesByType("resource").map(e => new URL(e.name).pathname)
    .filter(path => path.startsWith("/assets/") && path.endsWith(".js"));
  const passed = [];
  async function check(label, predicate) {
    for (let i = 0; i < 400; i++) {
      if (predicate()) { passed.push(label); return; }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error(label + " " + win.location.hash + " " + win.document.body?.innerText.slice(-320));
  }
  const report = data => fetch("/smoke/result", { method: "POST", body: JSON.stringify(data) });
  try {
    await fetch("/smoke/missing-entry");
    frame.src = "/?startup#/dots";
    await check("missing entry", () => get('#startup[role="alert"] h1')?.textContent.includes("加载失败"));
    get("#startup a").click();
    await check("default", () => get('select[aria-label="继续原任务"] option[value="wo_1"]') && get("[data-composer]:enabled"));
    await check("entry retry", () => !get("#startup") && win.location.hash === "#/dots" && win.location.search === "?startup");
    const initial = scripts();
    const select = get('select[aria-label="继续原任务"]');
    select.value = "wo_1";
    select.dispatchEvent(new win.Event("change", { bubbles: true }));
    await check("selection", () => button("计划"));
    const input = get("[data-composer]");
    Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value").set.call(input, "保留草稿");
    input.dispatchEvent(new win.Event("input", { bubbles: true }));
    button("计划").click();
    await check("goal", () => get("dialog[open]")?.innerText.includes("仅查阅本机已有记录") && scripts().length > initial.length);
    get("dialog[open] .dialog-actions button").click();
    await check("draft", () => !get("dialog[open]") && get("[data-composer]")?.value === "保留草稿");
    for (const [route, label] of [
      ["hierarchy", "总 Dot"], ["work-orders", "修登录页"], ["agents", "还没有 Agent"],
      ["info", "还没有信息搜集任务"], ["inbox", "没有待处理的请求"],
      ["memory", "还没有记忆"], ["schedules", "还没有定时任务"],
    ]) {
      const before = scripts().length;
      win.location.hash = "#/" + route;
      await check(route, () => get("main")?.innerText.includes(label) && scripts().length > before);
      if (route === "work-orders") {
        await check("board bounded", () => win.document.querySelectorAll(".aw-table [role=listitem]").length === 40 && !button("下一页")?.disabled);
        button("下一页").click();
        await check("board next", () => get(".aw-table")?.innerText.includes("分页任务 41") &&
          !get('.aw-table a[href="#/work-orders/wo_1"]') && button("下一页")?.disabled && !button("上一页")?.disabled);
        button("上一页").click();
        await check("board previous", () => get('.aw-table a[href="#/work-orders/wo_1"]') && button("上一页")?.disabled);
        get('.aw-table a[href="#/work-orders/wo_1"]').click();
        await check("drawer", () => get(".drawer.is-open")?.innerText.includes("打开详情核对与办理"));
        get(".drawer.is-open [data-drawer-focus]").click();
        await check("close drawer", () => !get(".drawer.is-open"));
      }
    }
    // 只对下一次 JS 请求模拟一次旧哈希 404。窗口仍可操作，用户确认刷新才重新载入。
    await fetch("/smoke/missing");
    win.location.hash = "#/settings/shortcuts";
    await check("missing chunk", () => get("main [role=alert]") && button("刷新页面") && get(".sidebar"));
    button("刷新页面").click();
    await check("deep link after reload", () => get('.settings a[aria-current="page"][href="#/settings/shortcuts"]'));
    win.location.hash = "#/settings/quotas";
    await check("quota overview", () => get(".quota-grid")?.innerText.includes("58%") && get(".quota-grid")?.innerText.includes("剩余额度未知"));
    get('[aria-label="刷新 离线额度账号 额度"]').click();
    await check("quota single refresh", () => get(".quota-grid")?.innerText.includes("57%") && !button("刷新全部额度")?.disabled);
    button("刷新全部额度").click();
    await check("quota all refresh", () => get(".quota-grid")?.innerText.includes("56%") && !get('[role="switch"]')?.disabled);
    get('[role="switch"][aria-label="每 10 分钟自动刷新额度"]').click();
    await check("quota automatic persisted", () => get('[role="switch"][aria-checked="true"]'));
    frame.width = "390";
    await check("quota narrow", () => get(".quota-page").clientWidth >= 240 && get(".quota-page").scrollWidth <= get(".quota-page").clientWidth + 1);
    frame.width = "1100";
    await check("quota desktop restored", () => get(".app:not(.sb-collapsed)") && get(".quota-page").clientWidth > 600);
    await fetch("/smoke/unpaired");
    frame.src = "/?pairing#/dots";
    await check("401", () => get(".gate h1")?.innerText.includes("没有配对"));
    await fetch("/smoke/paired");
    get(".gate button").click();
    await check("paired", () => get("[data-composer]:enabled"));
    await fetch("/smoke/locked");
    frame.src = "/?locked#/dots";
    await check("locked", () => button("先只看看"));
    button("先只看看").click();
    await check("read only", () => get("main.is-readonly [data-composer]:disabled"));
    win.location.hash = "#/settings/quotas";
    await check("quota readonly", () => get(".quota-grid") && button("刷新全部额度")?.disabled && get('[role="switch"]')?.disabled && !button("重读快照")?.disabled);
    button("重读快照").click();
    await check("quota readonly cached", () => !button("重读快照")?.disabled);
    await report({ passed, initial });
  } catch (error) {
    await report({ error: String(error), passed });
  }
}

const assets = new Map();
for (const file of ["index.html", "theme-init.js", ...readdirSync("dist/assets").map(f => "assets/" + f)]) {
  const type = file.endsWith(".js") ? "text/javascript" : file.endsWith(".css") ? "text/css" : "text/html";
  const data = readFileSync(join("dist", file));
  if (file.endsWith(".js")) assert.ok(data.length < 500_000, file + " exceeds 500 kB");
  assets.set("/" + file, { data, type });
}
const result = Promise.withResolvers();
const entry = assets.get("/index.html").data.toString().match(/<script\b[^>]*type="module"[^>]*src="([^"]+)"/)?.[1];
assert.ok(entry && assets.has(entry));
let failEntry = false;
let failNext = false;
let missing = null;
let paired = true;
const server = createServer((req, res) => {
  const path = new URL(req.url, "http://127.0.0.1").pathname;
  if ((req.method === "POST" && path === "/api/v1/quotas/refresh") || (req.method === "PATCH" && path === "/api/v1/settings")) {
    json(req).then(body => {
      quotaActions.push({ path, body });
      if (path.endsWith("/quotas/refresh")) {
        assert.deepEqual(Object.keys(body).sort(), body.id === undefined ? [] : ["id"]);
        if (body.id !== undefined) assert.equal(body.id, "runtime:codex");
        quota.items[0].windows[0].remaining--;
        return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(quota));
      }
      assert.equal(typeof body.commandId, "string");
      assert.deepEqual(Object.keys(body).sort(), ["commandId", "patch"]);
      assert.deepEqual(body.patch, { quotaAutoRefresh: true });
      quota.automatic = true;
      return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ commandId: body.commandId, sequence: 0 }));
    }).catch(result.reject);
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:");
  if (path === "/smoke/result" && req.method === "POST") {
    json(req).then(data => { res.end(); result.resolve(data); }, result.reject);
    return;
  }
  if (req.method === "GET") {
    if (path === "/smoke") return res.writeHead(200, { "Content-Type": "text/html" }).end(
      '<!doctype html><iframe width="1100" height="800"></iframe><script src="/smoke.js"></script>');
    if (path === "/smoke.js") return res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" }).end("(" + smoke + ")()");
    if (path === "/smoke/locked") { reads.set("/system", { gate: "locked" }); return res.end(); }
    if (path === "/smoke/missing-entry") { failEntry = true; return res.end(); }
    if (path === "/smoke/missing") { failNext = true; return res.end(); }
    if (path === "/smoke/unpaired" || path === "/smoke/paired") { paired = path === "/smoke/paired"; return res.end(); }
    if (path === "/favicon.ico") return res.writeHead(204).end();
    const file = assets.get(path === "/" ? "/index.html" : path);
    if (file) {
      if (failEntry && path === entry) {
        failEntry = false;
        return res.writeHead(404).end();
      }
      if (failNext && path.endsWith(".js")) {
        missing = path;
        failNext = false;
        return res.writeHead(404).end();
      }
      return res.writeHead(200, { "Content-Type": file.type + "; charset=utf-8" }).end(file.data);
    }
    if (path.startsWith("/api/v1/")) {
      const key = path.slice("/api/v1".length);
      if (key === "/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write('event: synchronized\ndata: {"sequence":0}\n\n');
        return;
      }
      if (!paired && key === "/system") return res.writeHead(401).end();
      if (key === "/work-orders") {
        const params = new URL(req.url, "http://127.0.0.1").searchParams;
        if (params.get("view") === "index") return res.writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify(page(...board.map(({ id, createdAt, title }) => ({ id, createdAt, title })))));
        if (params.get("view") === "board" && params.get("managed") === "1") {
          const next = params.get("cursor") === "page2";
          return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
            items: next ? board.slice(40) : board.slice(0, 40), nextCursor: next ? null : "page2",
            total: 41, counts: { all: 41, working: 41, submitted: 0, done: 0, input_required: 0 }, asOf: order.updatedAt,
          }));
        }
      }
      if (reads.has(key)) return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(reads.get(key)));
    }
  }
  res.writeHead(404).end();
  result.reject(new Error("Unexpected request " + req.method + " " + path));
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const profile = mkdtempSync(join(tmpdir(), "opendots-dist-"));
const chrome = spawn(process.env.CHROME_BIN || "/usr/bin/google-chrome", [
  "--headless", "--disable-gpu", "--no-first-run", "--disable-background-networking", "--disable-sync",
  "--disable-extensions", "--disable-component-update", "--no-proxy-server", "--user-data-dir=" + profile,
  "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "http://127.0.0.1:" + server.address().port + "/smoke",
], { stdio: "ignore" });
chrome.once("error", result.reject);
chrome.once("exit", code => result.reject(new Error("Chrome exited early: " + code)));
const timeout = setTimeout(() => result.reject(new Error("Browser timed out")), 60_000);
try {
  const verdict = await result.promise;
  assert.ok(!verdict.error, JSON.stringify(verdict));
  assert.ok(missing);
  assert.equal(quotaActions.length, 3, "only two explicit refreshes and one audited settings change");
  const initial = [...new Set(verdict.initial)];
  const bytes = initial.map(path => assets.get(path).data);
  const sum = files => files.reduce((n, file) => n + file.length, 0);
  assert.ok(sum(bytes) > 0 && sum(bytes) < 1_460_550);
  console.log("PASS dist", JSON.stringify({ ...verdict, initial, bytes: sum(bytes), gzip: sum(bytes.map(b => gzipSync(b))), missing }));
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
  rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
}
