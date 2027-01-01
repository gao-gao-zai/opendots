// SPDX-License-Identifier: GPL-3.0-or-later
// Opt-in extension of dist-smoke. This exact harness can run against either
// version's dist; it never imports candidate UI source or contacts a model.
import { readFileSync } from "node:fs";
import { json } from "node:stream/consumers";

export function createS6Performance({ reads, events, page, dotSession, dotMessage }) {
  const samples = Number(process.env.OPENDOTS_S6_SAMPLES ?? 100);
  if (!Number.isSafeInteger(samples) || samples < 1 || samples > 1000) throw Error("S6 samples must be 1..1000");
  const probe = readFileSync(new URL("./s6-browser-probe.js", import.meta.url), "utf8");
  let timer;
  let listReads = 0;
  let questionPosts = 0;
  let streamFrames = 0;
  let listMode = "normal";
  let history = [];
  const dialogue = reads.get("/dots/dot_1/dialogue");
  reads.set("/dots/dot_1/sessions", page(...["dss_1", "s6_old_1", "s6_old_2", "s6_old_3"].map(id => dotSession({ id }))));
  const reply = (res, value, status = 200) => res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(value));
  const emit = update => {
    for (const stream of events) stream.write(`event: dot-output\ndata: ${JSON.stringify(update)}\n\n`);
  };
  const clearStream = () => { clearInterval(timer); timer = undefined; emit({ type: "snapshot", items: [] }); };
  return {
    samples,
    close: clearStream,
    cacheControl: path => listMode !== "cold" && path.startsWith("/assets/") ? "public, max-age=3600, immutable" : "no-store",
    inject: data => data.toString().replace(/<head\b[^>]*>/i, '$&<script src="/smoke/s6-probe.js"></script>'),
    browserScript: `(${s6BrowserPerformance})(${JSON.stringify({ samples })})`,
    handle(req, res) {
      const url = new URL(req.url, "http://127.0.0.1");
      const path = url.pathname;
      if (path === "/smoke/s6-probe.js") { res.writeHead(200, { "Content-Type": "text/javascript" }).end(probe); return true; }
      if (path === "/smoke/s6-state") { reply(res, { listReads, questionPosts, streamFrames, streams: events.size }); return true; }
      if (path === "/smoke/s6-mode") { console.log("S6 mode", url.searchParams.get("mode")); listMode = url.searchParams.get("mode") ?? "normal"; reply(res, {}); return true; }
      if (path === "/smoke/s6-reset-dialogue") { dialogue.items = []; reply(res, {}); return true; }
      if (path === "/smoke/s6-history") {
        const count = Number(url.searchParams.get("count") ?? 200);
        history = Array.from({ length: count }, (_, ordinal) => dotMessage({ ordinal, messageId: `s6_${ordinal}`, role: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: `S6 历史 ${ordinal}\n\n` + "合成历史正文，引用不授予操作权限。".repeat(20) }], timestamp: 0 } }));
        reply(res, {}); return true;
      }
      if (path === "/smoke/s6-stream") {
        clearStream();
        if (url.searchParams.get("stop") !== "1") {
          const chars = Number(url.searchParams.get("chars") ?? 8000);
          console.log("S6 stream", chars);
          if (![8000, 64000, 200000].includes(chars)) { reply(res, { error: "invalid stream size" }, 400); return true; }
          const text = "## S6 合成长回答\n\n- 带有 **强调** 和 `代码` 的段落。\n\n".repeat(Math.ceil(chars / 35)).slice(0, chars - 100);
          const tick = () => {
            streamFrames++;
            emit({ type: "update", item: { dotId: "dot_1", sessionId: "dss_1", streamId: "s6_stream", status: "streaming", ordinal: null, text: text + `\n\nS6 ${chars} frame ${streamFrames}` } });
          };
          tick(); timer = setInterval(tick, 40);
        }
        reply(res, {}); return true;
      }
      if (path === "/api/v1/work-orders" && req.method === "GET") {
        listReads++;
        if (listMode === "unavailable") { reply(res, { error: { code: "unavailable", message: "S6 synthetic unavailable list" } }, 503); return true; }
        if (listMode === "stalled") {
          const held = setTimeout(() => { if (!res.destroyed) reply(res, page()); }, 5000);
          res.once("close", () => clearTimeout(held)); return true;
        }
      }
      const messages = /^\/api\/v1\/dots\/dot_1\/sessions\/([^/]+)\/messages$/.exec(path);
      if (messages) {
        const after = Number(url.searchParams.get("after") ?? -1);
        const limit = Number(url.searchParams.get("limit") ?? 50);
        const items = history.slice(after + 1, after + 1 + limit).map(item => ({ ...item, sessionId: messages[1] }));
        reply(res, { items, nextCursor: after + 1 + limit < history.length ? String(after + limit) : null }); return true;
      }
      if (path === "/api/v1/dots/dot_1/dialogue" && req.method === "POST") {
        json(req).then(body => {
          questionPosts++;
          const item = { id: `s6_answer_${questionPosts}`, text: body.text, state: "answered", answer: "S6 本地合成回答", createdAt: Date.now(), updatedAt: Date.now() };
          // Keep the benchmark's ordinary-chat workload fixed per interaction.
          // Retention/long history is measured separately, not silently cropped.
          dialogue.items = [item];
          reply(res, item);
        }).catch(error => { res.destroy(error); });
        return true;
      }
      return false;
    },
  };
}

// Serialized into the synthetic same-origin controller; no closure dependencies.
async function s6BrowserPerformance({ samples }) {
  const frame = document.querySelector("iframe");
  const rows = [];
  const lifecycle = [];
  const longTasks = [];
  let win;
  const get = selector => win.document.querySelector(selector);
  const button = text => [...win.document.querySelectorAll("button")].find(el => el.textContent.trim() === text);
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function until(predicate, timeout = 15000) {
    const start = performance.now();
    while (!predicate()) {
      if (performance.now() - start > timeout) throw Error("S6 timed out: " + String(predicate));
      await sleep(5);
    }
  }
  const paint = () => new Promise(resolve => win.requestAnimationFrame(() => win.requestAnimationFrame(resolve)));
  const control = path => fetch("/smoke/s6-" + path).then(res => res.json());
  const setInput = text => {
    const el = get("[data-composer]");
    if (!el) throw Error("S6 composer missing");
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value").set.call(el, text);
    el.dispatchEvent(new win.Event("input", { bubbles: true }));
  };
  const record = (kind, index, start, extra = {}) => rows.push({ kind, index, ms: performance.now() - start, ...extra });
  async function load(index, cold) {
    const start = performance.now();
    const search = `?s6=${cold ? "cold" : "warm"}-${index}`;
    frame.src = `/${search}#/dots/dot_1`;
    await until(() => frame.contentWindow?.document.querySelector("[data-composer]:enabled") && frame.contentWindow.location.search === search);
    win = frame.contentWindow;
    await paint();
    record(cold ? "first-screen-cold" : "first-screen-warm", index, start, { resources: win.performance.getEntriesByType("resource").filter(item => item.name.includes("/assets/")).map(item => ({ name: new URL(item.name).pathname, bytes: item.transferSize })) });
  }
  try {
    frame.width = "1100"; frame.height = "800";
    // cold means browser HTTP cache disabled by the server; warm allows caching
    // immutable assets. Both create fresh app/QueryClient state on navigation.
    for (const cold of [true, false]) {
      await control("mode?mode=" + (cold ? "cold" : "normal"));
      await load("prewarm", cold);
      rows.pop();
      for (let i = 0; i < samples; i++) await load(i, cold);
    }
    let taskObserver;
    if (win.PerformanceObserver?.supportedEntryTypes?.includes("longtask")) {
      taskObserver = new win.PerformanceObserver(list => longTasks.push(...list.getEntries().map(item => ({ startTime: item.startTime, duration: item.duration }))));
      taskObserver.observe({ type: "longtask", buffered: true });
    }
    for (const mode of ["normal", "unavailable", "stalled"]) {
      await control("mode?mode=" + mode);
      const before = await control("state");
      for (let i = 0; i < samples; i++) {
        const start = performance.now();
        setInput(`解释一下普通词语的含义 ${mode} ${i}`);
        await sleep(0);
        get("button.send").click();
        await until(() => button("允许本次模型回答"));
        // This benchmark observes receipt through a synthetic answer. The click
        // remains the real per-question cost approval in the production UI.
        button("允许本次模型回答").click();
        await until(() => get("[data-composer]")?.value === "");
        await paint();
        record("ordinary-no-list-" + mode, i, start);
      }
      const after = await control("state");
      if (after.listReads !== before.listReads || after.questionPosts - before.questionPosts !== samples) throw Error("S6 ordinary question read a list or failed to reach local receiver: " + JSON.stringify({ before, after }));
    }
    await control("mode?mode=normal");
    // Exercise the existing advanced conversation stream; the ordinary reply
    // intentionally remains a complete-answer path.
    for (const chars of [8000, 64000, 200000]) {
      // Isolate EventSource backlogs between sizes. These navigations do not
      // count as first-paint samples or as steady-state lifecycle checks.
      taskObserver?.disconnect();
      await load("stream-" + chars, false);
      rows.pop();
      if (win.PerformanceObserver?.supportedEntryTypes?.includes("longtask")) {
        taskObserver = new win.PerformanceObserver(list => longTasks.push(...list.getEntries().map(item => ({ chars, startTime: item.startTime, duration: item.duration }))));
        taskObserver.observe({ type: "longtask", buffered: true });
      }
      if (get(".restricted-dialogue")) {
        get('[aria-label="更多"]').click();
        await until(() => button("高级普通会话（可用工具）"));
        button("高级普通会话（可用工具）").click();
      }
      await until(() => !get(".restricted-dialogue") && get("[data-composer]:enabled"));
      await until(() => win.__s6Probe.snapshot().eventSources === 1);
      await control("stream?chars=" + chars);
      const marker = new RegExp("S6 " + chars + " frame ([0-9]+)");
      const displayed = () => marker.exec(get('.cv-dot[aria-busy="true"]')?.textContent ?? "")?.[1];
      await until(() => !!displayed(), 90000);
      const firstFrame = Number(displayed());
      const before = await control("state");
      for (let i = 0; i < samples; i++) {
        const start = performance.now();
        setInput(`长回答仍在更新，保留草稿 ${chars} ${i}`);
        await paint();
        if (get("[data-composer]").value !== `长回答仍在更新，保留草稿 ${chars} ${i}`) throw Error("S6 stream lost input");
        record("stream-input-" + chars, i, start);
      }
      const after = await control("state");
      if (after.streamFrames <= before.streamFrames) throw Error("S6 stream did not update during input probes");
      await until(() => Number(displayed()) > firstFrame, 90000);
      Object.assign(rows.at(-1), { firstFrame, lastFrame: Number(displayed()), offered: after.streamFrames - before.streamFrames });
      await control("stream?stop=1");
    }
    taskObserver?.disconnect();
    // Each historical route uses the same fixed dataset; include page count and
    // total-render latency, not just time to the first page.
    await load("history", false);
    rows.pop();
    await control("history?count=200");
    for (let i = 0; i < samples + 6; i++) {
      win.location.hash = "#/dots/dot_1/sessions/s6_old_" + (i % 3 + 1);
      const start = performance.now();
      await until(() => !get(".restricted-dialogue") && !get(".dialogue-history") && get("main")?.textContent.includes("S6 历史 199"));
      await paint();
      if (i >= 6) record("history-reopen", i - 6, start);
      win.location.hash = "#/dots/dot_1";
      await until(() => get(".restricted-dialogue") && get("[data-composer]:enabled"));
      await paint();
      await sleep(20);
      if (i >= 6) lifecycle.push({ index: i - 6, ...win.__s6Probe.snapshot() });
    }
    const windows = [lifecycle.slice(0, Math.min(10, lifecycle.length)), lifecycle.slice(-10)];
    const max = (group, key) => Math.max(...group.map(row => row[key]));
    for (const key of ["eventSources", "mutationObservers", "intervals", "timeouts"]) {
      if (max(windows[1], key) > max(windows[0], key) + (key === "timeouts" ? 2 : 0)) throw Error("S6 resource growth: " + key + " " + JSON.stringify(lifecycle));
    }
    if (lifecycle.some(row => row.eventSources !== 1)) throw Error("S6 must retain exactly one global EventSource");
    const groups = [...new Set(rows.map(row => row.kind))].map(kind => {
      const values = rows.filter(row => row.kind === kind).map(row => row.ms).sort((a, b) => a - b);
      return { kind, n: values.length, medianMs: values[Math.floor(values.length / 2)], p95Ms: values.length >= 100 ? values[Math.ceil(values.length * .95) - 1] : null, maxMs: values.at(-1) };
    });
    const serverState = await control("state");
    if (serverState.streams !== 1) throw Error("S6 server retained more than one page's event stream: " + JSON.stringify(serverState));
    await fetch("/smoke/result", { method: "POST", body: JSON.stringify({ s6: true, samples, groups, rows, lifecycle, longTasks, serverState,
      browser: { userAgent: win.navigator.userAgent, width: win.innerWidth, height: win.innerHeight, devicePixelRatio: win.devicePixelRatio },
      memoryNote: "Chrome heap is optional sampled usedJSHeapSize, not peak RSS or a leak proof; no forced GC. Store/listener bounds have separate deterministic unit tests.",
      timingNote: "Controller dispatch to two animation frames; API local receipt and model/platform/real-device timings are separate. n<100 never reports P95." }) });
  } catch (error) {
    await fetch("/smoke/result", { method: "POST", body: JSON.stringify({ s6: true, error: String(error), rows, lifecycle, longTasks }) });
  } finally { await control("stream?stop=1"); }
}
