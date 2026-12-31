// SPDX-License-Identifier: GPL-3.0-or-later
// Browser side of t20-browser.mjs. Every navigation gets a fresh React root,
// QueryClient and LiveEvents. Only stream frames and input events are synthetic.
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createApiClient } from "../src/api/client.ts";
import { LiveEvents } from "../src/api/eventStream.ts";
import { ServicesContext } from "../src/api/services.ts";
import { useWorkOrder } from "../src/api/queries.ts";
import { Composer } from "../src/components/Composer.tsx";
import { Drawer, DrawerPanel } from "../src/components/Drawer.tsx";
import { InvestigationContinuation } from "../src/pages/work-orders/InvestigationContinuation.tsx";
import { ManagedPanel } from "../src/pages/work-orders/ManagedPanel.tsx";
import "../src/styles/tokens.css";
import "../src/styles/base.css";
import "../src/styles/conversation.css";
import "../src/styles/agents-workorders.css";
import "../src/styles/settings-forms.css";
import "../src/pages/work-orders/goals.css";

function mount(slot) {
  const queryClient = new QueryClient({ defaultOptions: {
    queries: { staleTime: 60_000, refetchOnWindowFocus: false, retry: false },
  } });
  const sent = [], writes = [];
  const api = createApiClient({
    base: location.pathname + slot,
    fetch: async (path, init) => {
      const response = await fetch(path, init);
      if (init.method === "POST") writes.push(response.status);
      return response;
    },
  });
  // Simulate the native EventSource reconnect path, with no resync event or
  // cache writes from the harness. GoalControls must cause the catch-up GETs.
  const source = Object.assign(new EventTarget(), { readyState: 1, close() {} });
  const live = new LiveEvents({ url: "/events", createSource: () => source, scheduler: window });
  const connect = () => {
    source.readyState = 1;
    source.dispatchEvent(new Event("open"));
    source.dispatchEvent(new MessageEvent("synchronized", { data: "{}" }));
  };
  const disconnect = () => {
    source.readyState = 0;
    source.dispatchEvent(new Event("error"));
  };
  live.start();
  connect();
  window.exercise = { sent, writes, connect, disconnect };

  function Page() {
    const [open, setOpen] = useState(false);
    // Controlled snapshot changes for the production failure form. The same
    // mounted instance receives a new failure and then a changed source.
    const [stage, setStage] = useState(0);
    window.exercise.showFailure = setStage;
    const { data: wo } = useWorkOrder(document.body.dataset.order);
    return <>
      <button id="open" onClick={() => setOpen(true)}>查看任务</button>
      <Drawer open={open} onClose={() => setOpen(false)}><DrawerPanel title="任务详情" /></Drawer>
      <Composer placeholder="输入消息" pending={false} onSend={async text => { sent.push(text); }} />
      {wo && <ManagedPanel wo={wo} m={wo.managed} />}
      {wo && stage > 0 && <aside data-s3={stage}>
        <InvestigationContinuation disconnected={false} order={{ ...wo, status: "working", managed: { ...wo.managed,
          criteria: [{ ...wo.managed.criteria[0], title: "依据核对", status: stage === 1 ? "pending" : "failed",
            ...(stage > 1 && { source: "owner", reviewedAt: wo.updatedAt, evidence: "证据版本 " + stage }) }] } }} />
      </aside>}
    </>;
  }
  createRoot(document.getElementById("root")).render(
    <QueryClientProvider client={queryClient}>
      <ServicesContext.Provider value={{ api, queryClient, live }}><Page /></ServicesContext.Provider>
    </QueryClientProvider>,
  );
}

async function until(label, check) {
  const deadline = performance.now() + 6000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error("Timed out: " + label);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

function button(doc, label, selector = "button") {
  return [...doc.querySelectorAll(selector)].find(el => el.textContent === label && el.getClientRects().length);
}

function type(field, value) {
  // Use the native setter so React receives an actual change event.
  const win = field.ownerDocument.defaultView;
  Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value").set.call(field, value);
  field.dispatchEvent(new win.InputEvent("input", { bubbles: true, data: value, inputType: "insertText" }));
}

function key(field, code, isComposing = false) {
  const win = field.ownerDocument.defaultView;
  field.dispatchEvent(new win.KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: code, code, isComposing }));
}

function atVersion(doc, revision) {
  // The header reads from the detail query, the report from the list query.
  // Both must settle before another edit can race the previous read.
  const version = "第 " + revision + " 版";
  return doc.querySelector(".goal-summary > h2")?.innerText === "双窗核对 · " + version &&
    [...doc.querySelectorAll(".goal-summary ol li")].some(row => row.textContent.startsWith("核对 · " + version));
}

function editor(doc) {
  const editors = [...doc.querySelectorAll("summary")].filter(el => el.textContent === "修订或重做");
  if (editors.length !== 1) throw new Error("Expected exactly one live revision editor, got " + editors.length);
  const [summary] = editors;
  if (!summary.parentElement.open) summary.click();
  return summary.parentElement.querySelector("textarea");
}

async function prepare(doc, text) {
  type(editor(doc), text);
  button(doc, "核对改动").click();
  await until("confirm " + text, () => doc.querySelector("dialog[open]")?.innerText.includes(text));
  return button(doc, "保存新版本", "dialog[open] button");
}

async function run() {
  const pass = [];
  const check = (condition, label) => {
    if (!condition) throw new Error(label);
    pass.push(label);
  };
  const frames = [0, 1].map(slot => {
    const frame = document.createElement("iframe");
    frame.width = 360;
    frame.height = 800;
    frame.style.cssText = "width:360px;height:800px;border:0;box-sizing:content-box";
    frame.src = "?slot=" + slot;
    document.body.append(frame);
    return frame;
  });
  await until("two panels", () => frames.every(frame =>
    atVersion(frame.contentDocument, 1) && button(frame.contentDocument, "暂停整个目标")));
  const docs = frames.map(frame => frame.contentDocument);
  check(docs.every(doc => doc.defaultView.innerWidth === 360), "width-360");
  const first = docs[0];
  const box = first.querySelector("[data-composer]");
  const { sent } = first.defaultView.exercise;
  box.focus();
  type(box, "核对来源");
  key(box, "Enter", true);
  check(sent.length === 0 && box.value === "核对来源", "IME");
  key(box, "Enter");
  await until("send", () => box.value === "");
  check(sent.length === 1 && sent[0] === "核对来源", "enter-once");
  const opener = first.getElementById("open");
  opener.focus();
  opener.click();
  await until("drawer focus", () => first.activeElement.matches("[data-drawer-focus]"));
  key(first.activeElement, "Escape");
  await until("drawer return", () => first.activeElement === opener && !first.querySelector("[data-drawer-focus]"));
  pass.push("escape-focus");

  const texts = ["甲窗的要求", "乙窗的要求"];
  const saves = await Promise.all(docs.map((doc, i) => prepare(doc, texts[i])));
  for (const save of saves) save.click();
  const status = i => docs[i].defaultView.exercise.writes[0];
  await until("both revisions", () => status(0) && status(1));
  const winner = status(0) === 200 ? 0 : 1;
  check(status(winner) === 200 && status(1 - winner) === 409, "concurrent-200-409");
  const current = docs[winner], old = docs[1 - winner];
  await until("both updated", () => docs.every(doc => atVersion(doc, 2) && !doc.querySelector("dialog[open]")));
  const updated = editor(old);
  check(updated.getClientRects().length && updated.value === texts[winner], "conflict-latest");
  const stale = () => old.body.innerText.includes("实时更新中断");
  old.defaultView.exercise.disconnect();
  await until("stale notice", stale);
  (await prepare(current, "断线后修订")).click();
  await until("live revision 3", () => atVersion(current, 3));
  const pause = button(old, "暂停整个目标");
  const rect = pause.getBoundingClientRect();
  check(stale() && atVersion(old, 2) && !pause.disabled && rect.left >= 0 && rect.right <= 360, "stale-pause-360");
  pause.click();
  await until("stale owner paused", () => atVersion(old, 4) && button(old, "恢复整个目标")?.disabled);
  check(stale() && button(old, "恢复任务")?.disabled, "resume-disabled");

  // A full reload of the still-live frame must recover the paused group from
  // the server. Resume there while the other frame still lacks stream updates.
  current.defaultView.location.reload();
  const refreshed = () => frames[winner].contentDocument;
  await until("reload paused group", () => refreshed() !== current && atVersion(refreshed(), 4) && button(refreshed(), "恢复整个目标"));
  const fresh = refreshed();
  check(editor(fresh).value === "断线后修订", "reload-paused");
  button(fresh, "恢复整个目标").click();
  await until("confirm resume", () => button(fresh, "恢复整个目标", "dialog[open] button"));
  button(fresh, "恢复整个目标", "dialog[open] button").click();
  await until("resumed", () => atVersion(fresh, 5));
  check(atVersion(old, 4) && stale(), "missed-update");
  old.defaultView.exercise.connect();
  await until("reconnect list + detail", () => !stale() && atVersion(old, 5) && button(old, "暂停整个目标"));
  check(editor(old).value === "断线后修订" && !button(old, "恢复整个目标"), "reconnect-catchup");
  const sample = () => old.querySelector("[data-s3]");
  const stage = old.defaultView.exercise.showFailure;
  stage(1);
  await until("S3 clean order", () => sample()?.dataset.s3 === "1");
  check(!sample().querySelector("textarea"), "S3-no-failure-yet");
  stage(2);
  await until("S3 failure arrives", () => sample()?.querySelector("textarea"));
  const fact = sample().querySelector("textarea");
  type(fact, "本人补充的独立事实");
  await until("S3 owner input", () => fact.value === "本人补充的独立事实");
  stage(3);
  await until("S3 previous draft disabled", () => sample()?.textContent.includes("草稿已过期"));
  check(sample().querySelector("textarea").value === "本人补充的独立事实", "S3-draft-retained");
  check(button(sample(), "生成带依据的最小接续预览").disabled, "S3-stale-draft-blocked");
  return pass;
}

function report(result) {
  return fetch("result", { method: "POST", body: JSON.stringify(result) });
}
window.addEventListener("error", event => report({ error: event.message }));
window.addEventListener("unhandledrejection", event => report({ error: String(event.reason) }));
if (window === window.parent) {
  run().then(pass => report({ pass }), error => report({ error: error.stack }));
} else {
  mount(new URLSearchParams(location.search).get("slot"));
}
