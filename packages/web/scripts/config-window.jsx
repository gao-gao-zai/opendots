// SPDX-License-Identifier: GPL-3.0-or-later
// Synthetic driver; do not import into the product. The page/cards/composer and
// React event handling are real. fixture/* endpoints are explicitly not APIs.
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createApiClient } from "../src/api/client.ts";
import { ServicesContext } from "../src/api/services.ts";
import { ConfigChanges } from "../src/pages/settings/ConfigChanges.tsx";
import { Composer } from "../src/components/Composer.tsx";
import "../src/styles/tokens.css";
import "../src/styles/base.css";
import "../src/styles/conversation.css";
import "../src/styles/settings-forms.css";

const order = "wo_config_offline";
async function fixture(action, body) {
  const response = await fetch("fixture/" + action, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error.message);
  return data;
}
function mount() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000, refetchOnWindowFocus: false } } });
  const writes = [];
  const api = createApiClient({ base: location.pathname + "api", fetch: async (url, init) => {
    const response = await fetch(url, init);
    if (init?.method === "POST") writes.push({ body: JSON.parse(init.body), status: response.status });
    return response;
  } });
  window.exercise = { writes, messages: [] };
  function Page() {
    const [pending, setPending] = useState(false), [error, setError] = useState(null);
    return <main style={{ maxWidth: 700, margin: "auto", padding: 16 }}>
      <h1>离线合成交互证据</h1>
      <p>真实配置页与输入组件；会话、提议、口令核验、保存和调度回执均为 stub，不调用模型。</p>
      <ConfigChanges initialOrder={order} />
      <aside id="synthetic-session" style={{ position: "relative", marginTop: 24 }}>
        <h2>合成任务会话入口（不是实际 ManagedConversation）</h2>
        <Composer placeholder="合成指定差异" pending={pending} error={error} onSend={async text => {
          setPending(true); setError(null);
          try {
            const result = await fixture("propose", { text, workOrderId: order, revision: 3 });
            window.exercise.messages.push({ text, ...result });
          } catch (e) { setError(e); throw e; } finally { setPending(false); }
        }} />
      </aside>
    </main>;
  }
  createRoot(document.getElementById("root")).render(<QueryClientProvider client={queryClient}>
    <ServicesContext.Provider value={{ api, queryClient }}><Page /></ServicesContext.Provider>
  </QueryClientProvider>);
}
async function until(label, check) {
  const deadline = performance.now() + 7000;
  while (!check()) {
    if (performance.now() > deadline) throw new Error("Timed out: " + label);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}
function buttons(doc, label, scope = doc) { return [...scope.querySelectorAll("button")].filter(el => el.textContent.trim() === label && el.getClientRects().length); }
function button(doc, label, scope = doc) {
  const found = buttons(doc, label, scope);
  if (found.length !== 1) throw new Error("Expected one button " + label + ", got " + found.length);
  return found[0];
}
function type(field, value) {
  const win = field.ownerDocument.defaultView;
  const proto = field.tagName === "TEXTAREA" ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value").set.call(field, value);
  field.dispatchEvent(new win.InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
}
function choose(field, value) { field.value = value; field.dispatchEvent(new field.ownerDocument.defaultView.Event("change", { bubbles: true })); }
function card(doc, id) { return [...doc.querySelectorAll("section")].find(section => [...section.querySelectorAll("p")].some(p => p.textContent.startsWith("操作编号 " + id))); }
async function run() {
  const pass = [], snapshots = [];
  const check = (condition, label) => { if (!condition) throw new Error(label); pass.push(label); };
  const snapshot = (label, scope) => snapshots.push({ label, text: scope.innerText.slice(0, 5000) });
  const frame = document.createElement("iframe"); frame.width = 760; frame.height = 950; frame.src = "?frame=1"; document.body.append(frame);
  const doc = () => frame.contentDocument;
  await until("actual config page ready", () => buttons(doc(), "限时允许查询和提议")[0]?.disabled === false);
  const state = () => doc().defaultView.exercise;
  const refresh = async predicate => { button(doc(), "刷新提议和回执").click(); await until("refresh", predicate); };
  const send = async text => {
    const count = state().messages.length, input = doc().querySelector("[data-composer]"); type(input, text);
    await until("composer state", () => !doc().querySelector("button.send").disabled);
    doc().querySelector("button.send").click();
    await until("synthetic message accepted", () => state().messages.length === count + 1 && input.value === "");
    return state().messages.at(-1);
  };
  const grant = async field => {
    choose(doc().querySelectorAll("select")[1], field);
    await until("field instruction", () => doc().body.innerText.includes("把 " + field + " 设为"));
    await until("task eligible for grant", () => !button(doc(), "限时允许查询和提议").disabled);
    const before = state().writes.length; button(doc(), "限时允许查询和提议").click();
    await until("grant response", () => state().writes.length === before + 1 && buttons(doc(), "撤销授权").length > 0 && !button(doc(), "限时允许查询和提议").disabled);
    return state().writes.at(-1);
  };
  await grant("patrolIntervalMin");
  check(state().writes[0].body.workOrderId === order && state().writes[0].body.revision === 3 && state().writes[0].body.field === "patrolIntervalMin", "grant-bound-to-task-revision-field");
  check(!(await send("为什么需要调整巡检间隔？")).proposed, "question-does-not-propose");
  const original = (await send("把 patrolIntervalMin 设为 30")).id;
  await refresh(() => !!card(doc(), original));
  check(card(doc(), original).innerText.includes("沿用全局值（15 分钟） → 30 分钟"), "exact-before-after-inheritance");
  check(!card(doc(), original).querySelector('input[type="password"]'), "dot-field-needs-no-extra-owner-proof");
  check(state().writes.filter(w => w.body.action === "approve").length === 0, "proposal-does-not-write");
  snapshot("pending-difference", card(doc(), original));
  button(doc(), "批准并应用本次差异", card(doc(), original)).click();
  await until("saved waiting receipt", () => card(doc(), original)?.innerText.includes("已保存，等待调度检查"));
  check(!buttons(doc(), "批准并应用本次差异", card(doc(), original)).length, "saved-removes-approval");
  check(state().writes.at(-1).body.digest?.length === 64 && !state().writes.at(-1).body.passphrase, "approve-bound-to-digest");
  snapshot("saved-awaiting-runtime", card(doc(), original));
  await fixture("runtime", { id: original, runtime: "matched" });
  await refresh(() => card(doc(), original)?.innerText.includes("调度检查已读到新值"));
  check(card(doc(), original).innerText.includes("调度检查已读到新值"), "save-and-runtime-observation-separated");
  const previousDoc = doc(); frame.contentWindow.location.reload();
  await until("fresh page reload receipt", () => doc() !== previousDoc && card(doc(), original)?.innerText.includes("调度检查已读到新值"));
  check(!button(doc(), "预览恢复差异", card(doc(), original)).disabled, "reload-recovers-receipt-from-stub");
  button(doc(), "预览恢复差异", card(doc(), original)).click();
  await until("restore pending", () => [...doc().querySelectorAll("section")].some(s => s.innerText.includes("恢复自 " + original)));
  const restoredCard = () => [...doc().querySelectorAll("section")].find(s => s.innerText.includes("恢复自 " + original));
  const restoredId = /操作编号 ([a-f0-9-]+)/.exec(restoredCard().innerText)[1];
  check(restoredCard().innerText.includes("30 分钟 → 沿用全局值（15 分钟）") && !!button(doc(), "批准并应用本次差异", restoredCard()), "restore-is-new-difference-and-new-approval");
  snapshot("restore-awaiting-approval", restoredCard());
  button(doc(), "批准并应用本次差异", restoredCard()).click();
  await until("restore saved", () => card(doc(), restoredId)?.innerText.includes("已保存，等待调度检查"));
  check(card(doc(), original).innerText.includes("尚未核实当前配置"), "older-receipt-no-longer-verified");
  await grant("info.maxPages");
  const high = (await send("把 info.maxPages 设为 0 页")).id;
  await refresh(() => !!card(doc(), high));
  check(card(doc(), high).innerText.includes("20 页 → 0 页") && button(doc(), "批准并应用本次差异", card(doc(), high)).disabled, "global-zero-diff-requires-owner-proof");
  type(card(doc(), high).querySelector('input[type="password"]'), "offline-dummy-owner-proof");
  await until("owner input enabled", () => !button(doc(), "批准并应用本次差异", card(doc(), high)).disabled);
  button(doc(), "批准并应用本次差异", card(doc(), high)).click();
  await until("global saved waiting", () => card(doc(), high)?.innerText.includes("等待新建联网搜集任务采用新限额"));
  check(!card(doc(), high).querySelector('input[type="password"]'), "owner-input-cleared-after-approval");
  await fixture("runtime", { id: high, runtime: "mismatch" });
  await refresh(() => card(doc(), high)?.innerText.includes("限额不一致"));
  check(card(doc(), high).innerText.includes("限额不一致"), "runtime-mismatch-visible");
  await fixture("runtime", { id: high, runtime: "matched" });
  await refresh(() => card(doc(), high)?.innerText.includes("尚不能据此判断是否执行"));
  check(card(doc(), high).innerText.includes("尚不能据此判断是否执行"), "adopted-limit-does-not-claim-execution");
  snapshot("global-runtime-matched", card(doc(), high));
  const expiring = (await send("把 patrolIntervalMin 设为 45")).id;
  await fixture("expire", { id: expiring });
  await refresh(() => !!card(doc(), expiring));
  check(buttons(doc(), "批准并应用本次差异", card(doc(), expiring)).length === 1, "expiry-starts-from-live-pending-card");
  await until("local expiry timer", () => card(doc(), expiring)?.innerText.includes("已失效") && !buttons(doc(), "批准并应用本次差异", card(doc(), expiring)).length);
  check(!buttons(doc(), "拒绝", card(doc(), expiring)).length, "expired-difference-no-longer-actionable");
  snapshot("expired-without-write", card(doc(), expiring));
  const rejected = (await send("把 patrolIntervalMin 设为 50")).id;
  await refresh(() => !!card(doc(), rejected)); button(doc(), "拒绝", card(doc(), rejected)).click();
  await until("rejection", () => card(doc(), rejected)?.innerText.includes("已拒绝"));
  check(!buttons(doc(), "批准并应用本次差异", card(doc(), rejected)).length, "rejected-difference-no-write");
  const revoked = (await send("把 patrolIntervalMin 设为 60")).id;
  await refresh(() => !!card(doc(), revoked));
  // Revoke the matching field's grant by its Section heading, never by list order.
  const grantSection = [...doc().querySelectorAll("section")].find(s => s.querySelector("h2,h3")?.textContent === "负责本单的 Dot 巡检间隔" && buttons(doc(), "撤销授权", s).length);
  button(doc(), "撤销授权", grantSection).click();
  await until("revoked proposal", () => card(doc(), revoked)?.innerText.includes("已失效"));
  check(button(doc(), "预览恢复差异", card(doc(), restoredId)).disabled, "revocation-disables-restore");
  snapshot("revoked-grant-and-pending-operation", card(doc(), revoked));
  button(doc(), "撤销授权").click();
  await until("all grants revoked", () => !buttons(doc(), "撤销授权").length);
  check(button(doc(), "预览恢复差异", card(doc(), high)).disabled, "all-grants-revoked");
  // Lookup must go through the real page's GET-by-ID route.
  const lookup = [...doc().querySelectorAll("label")].find(label => label.querySelector("span")?.textContent === "操作编号").querySelector("input");
  type(lookup, original);
  await until("lookup enabled", () => !button(doc(), "查询原操作").disabled); button(doc(), "查询原操作").click();
  // A card for this operation is already present before clicking. Wait for
  // the original to move to the top after the GET-by-ID response.
  await until("lookup completed", () => !button(doc(), "查询原操作").disabled &&
    [...doc().querySelectorAll("p")].find(p => p.textContent.startsWith("操作编号 "))?.textContent.startsWith("操作编号 " + original));
  check(card(doc(), original).innerText.includes(original), "lookup-original-operation");
  return { pass, snapshots };
}
let reported = false;
function report(result) {
  if (reported) return; reported = true;
  // No secrets, input values or browser exercise state are included in verdict.
  return fetch("result", { method: "POST", body: JSON.stringify(result) });
}
if (window === window.parent) {
  window.addEventListener("error", event => report({ error: event.message }));
  window.addEventListener("unhandledrejection", event => report({ error: String(event.reason) }));
  run().then(report, error => report({ error: error.stack }));
} else mount();
