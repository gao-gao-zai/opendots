// SPDX-License-Identifier: GPL-3.0-or-later
// Offline synthetic driver. Real GoalComposer/React Query/plan UI, fake in-memory
// API and model replies. No saved user data, authentication, provider or executor.
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DEFAULT_SETTINGS } from "@opendots/contracts";
import { qk } from "../src/api/keys.ts";
import { ServicesContext } from "../src/api/services.ts";
import { createStore } from "../src/lib/store.ts";
import { ReadOnlyContext } from "../src/lib/readOnly.ts";
import { dot as makeDot } from "../src/test/fixtures.ts";
import { GoalComposer } from "../src/pages/dots/GoalComposer.tsx";
import { dialogueKey, dialogueDraftKey } from "../src/pages/dots/dialogue.ts";
import { conversationPlansKey } from "../src/pages/dots/conversationPlan.ts";
import "../src/styles/tokens.css";
import "../src/styles/base.css";
import "../src/styles/conversation.css";

const host = document.getElementById("root");
let root;
const answer = { id: "previous", text: "前一个问题", answer: "离线合成回答", state: "answered", createdAt: 1, updatedAt: 2 };
function mount(options = {}) {
  root?.unmount();
  const brain = options.brain ?? "api";
  const dot = makeDot({ id: "offline-dialogue", role: "chief", brain: brain === "api" ? { kind: brain } :
    { kind: brain, runtimeId: "synthetic-only", model: null, effort: null, contextWindow: null, readOnlyCommandsAck: false } });
  sessionStorage.removeItem(dialogueDraftKey(dot));
  const current = { items: options.items ?? [], experienceProjects: options.projects ?? [],
    model: { available: true, revision: "revision-1", brain, confirmationRequired: false, ...options.model } };
  const writes = [], reads = [], plans = [];
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity, refetchOnWindowFocus: false } } });
  for (const key of [qk.projects(), qk.workspaces(), qk.machines(), qk.runtimes(), qk.agents({ status: "queued" })])
    queryClient.setQueryData(key, { items: [], nextCursor: null });
  queryClient.setQueryData(qk.dots(), { items: [dot], nextCursor: null });
  queryClient.setQueryData(qk.settings(), DEFAULT_SETTINGS);
  queryClient.setQueryData(dialogueKey(dot), structuredClone(current));
  queryClient.setQueryData(conversationPlansKey(dot), { plans: [] });
  const liveStatus = createStore({ state: "live" });
  const state = { writes, reads, current, queryClient, dot, liveStatus, setReference: null, disable: null, holdRead: options.holdRead,
    replaceModel: patch => Object.assign(current.model, patch),
    releaseRead: null };
  const api = {
    url: path => path,
    get: async (path, params) => {
      reads.push({ path, params });
      if (path.endsWith("/dialogue")) {
        if (state.holdRead) await new Promise(resolve => { state.releaseRead = resolve; });
        if (options.modelOnRead) Object.assign(current.model, options.modelOnRead);
        return structuredClone(current);
      }
      if (path === "/work-orders") return { items: [], nextCursor: null, total: 0 };
      throw Error("Unexpected offline GET: " + path);
    },
    post: async (path, body) => {
      writes.push({ path, body: structuredClone(body) });
      if (path.endsWith("/dialogue")) {
        const item = { id: "synthetic-" + writes.length, text: body.text, answer: "合成回答", state: "answered", createdAt: Date.now(), updatedAt: Date.now() };
        current.items.push(item);
        return item;
      }
      if (path.endsWith("/plans")) {
        if (body.action === "list") return { plans: structuredClone(plans) };
        if (body.action === "preview") {
          if (options.planUnavailable) throw Error("离线 stub：当前大脑无法生成只读计划");
          const plan = { id: "synthetic-plan", version: "v1", state: "preview", text: body.text, decisions: [], restrictions: [],
            items: [{ title: "核对登录页要求", description: body.text, criterion: "明确功能与执行范围", projectId: null, workspaceId: null, dotId: null, runtimeId: null,
              budgetUsd: null, projects: [], workspaces: [], owners: [], executors: [], issues: ["请明确项目和固定工作区；尚未授权执行"] }],
            expires: Date.now() + 3600000, approveUntil: Date.now() + 600000 };
          plans.push(plan);
          return structuredClone(plan);
        }
      }
      throw Error("Unexpected offline mutation: " + path + " " + JSON.stringify(body));
    },
    command: async () => { throw Error("No execution commands allowed in offline dialogue driver"); },
  };
  function Page() {
    const [reference, setReference] = useState(null), [disabled, setDisabled] = useState(null);
    state.setReference = setReference; state.disable = setDisabled;
    return <ReadOnlyContext.Provider value={!!options.readOnly}><GoalComposer dot={dot} disabledReason={disabled} reference={reference} onReferenceChange={setReference} /></ReadOnlyContext.Provider>;
  }
  root = createRoot(host);
  root.render(<QueryClientProvider client={queryClient}><ServicesContext.Provider value={{ api, queryClient, live: { status: liveStatus, isLive: () => liveStatus.get().state === "live" } }}><Page /></ServicesContext.Provider></QueryClientProvider>);
  return state;
}
function assert(condition, message) { if (!condition) throw Error(message); }
async function until(label, predicate) {
  const deadline = performance.now() + 7000;
  while (!predicate()) {
    if (performance.now() > deadline) throw Error("Timeout: " + label);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
const tick = () => new Promise(resolve => setTimeout(resolve, 30));
function button(label) {
  const buttons = [...document.querySelectorAll("button")].filter(el => el.textContent.trim() === label);
  assert(buttons.length === 1, "Expected one button: " + label + ", found " + buttons.length);
  return buttons[0];
}
function type(input, value) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(input, value);
  input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
}
async function send(text) {
  await until("composer mounted", () => document.querySelector("[data-composer]"));
  type(document.querySelector("[data-composer]"), text);
  await until("send enabled", () => !document.querySelector("button.send").disabled);
  document.querySelector("button.send").click();
}
const submissions = state => state.writes.filter(write => write.path.endsWith("/dialogue"));
const textOfPage = () => document.body.innerText;
const reviewed = () => !!document.querySelector(".dialogue-billing");

async function run() {
  const pass = [];
  for (const brain of ["api", "codex", "claude"]) {
    const state = mount({ brain, items: [answer], projects: [{ id: "private-project", name: "未选项目" }] });
    await send("你好");
    await until("plain send accepted", () => submissions(state).length === 1 && document.querySelector("[data-composer]").value === "");
    const body = submissions(state)[0].body;
    assert(body.confirmModel === true && body.modelRevision === "revision-1" && body.plain === true && body.requestId, "clicked text has latest revision and explicit plain marker");
    assert(Object.keys(body).sort().join() === ["sessionId", "contextGeneration", "text", "confirmModel", "modelRevision", "requestId", "plain"].sort().join(), "plain click attaches no hidden context or project");
    assert(!reviewed() && !textOfPage().includes("可能产生模型费用"), "no second model-cost confirmation");
    assert(textOfPage().includes({ api: "API", codex: "Codex", claude: "Claude" }[brain] + " 大脑用量"), "correct current brain usage label");
    assert(!state.writes.some(write => /deliveries|\/send$|\/control$/.test(write.path)), "no legacy execution delivery");
    pass.push(brain + "-plain-click");
  }
  {
    const state = mount({ items: [answer] });
    await send("上个回答解释一下");
    await until("follow-up review", reviewed);
    assert(submissions(state).length === 0, "no context is sent before review");
    assert(document.querySelector('.dialogue-context-review input[type="checkbox"]').checked, "recent visible answer offered for intentional confirmation");
    button("确认本轮内容并发送").click();
    await until("confirmed follow-up", () => submissions(state).length === 1);
    assert(submissions(state)[0].body.contextIds.join() === "previous" && !submissions(state)[0].body.plain, "reviewed follow-up uses original protocol");
    pass.push("follow-up-context-confirmed");
  }
  {
    const state = mount({ projects: [{ id: "only-project", name: "合成项目" }] });
    await until("optional review entry", () => document.querySelector("[data-composer]"));
    button("附加资料或上下文").click();
    await tick(); await send("解释这份材料"); await until("material review", reviewed);
    const project = document.querySelector('select[aria-label="本次回答的经验项目"]');
    assert(project && !project.value, "even a single experience project is opt-in");
    project.value = "only-project"; project.dispatchEvent(new Event("change", { bubbles: true }));
    await tick();
    project.value = ""; project.dispatchEvent(new Event("change", { bubbles: true }));
    button("附一段文字或文本附件（替换已选上文）").click();
    await until("material field", () => document.querySelector(".dialogue-billing textarea"));
    type(document.querySelector(".dialogue-billing textarea"), "合成材料：只讨论，不改文件");
    await tick();
    assert(submissions(state).length === 0, "material waits for explicit content confirmation");
    button("确认节选并发送").click();
    await until("material sent", () => submissions(state).length === 1);
    assert(submissions(state)[0].body.material.confirmExcerpt === true && !submissions(state)[0].body.plain && !submissions(state)[0].body.experienceProjectId, "confirmed material contains no unselected experience");
    pass.push("optional-material-and-experience-review");
  }
  for (const confirmationRequired of [true, undefined]) {
    const state = mount({ model: { confirmationRequired } });
    await send("你好"); await until("legacy capability review", reviewed);
    assert(submissions(state).length === 0, "legacy server still requires review");
    button("确认本轮内容并发送").click();
    await until("legacy reviewed send", () => submissions(state).length === 1);
    assert(!submissions(state)[0].body.plain, "old server protocol unchanged");
    pass.push("legacy-confirmation-" + confirmationRequired);
  }
  {
    const state = mount({ modelOnRead: { revision: "revision-2", brain: "claude" } });
    await send("你好"); await until("changed model warning", () => textOfPage().includes("当前大脑配置已变化"));
    assert(submissions(state).length === 0 && document.querySelector("[data-composer]").value === "你好", "brain change blocks and preserves draft");
    await send("你好"); await until("new click after changed model", () => submissions(state).length === 1);
    assert(submissions(state)[0].body.modelRevision === "revision-2", "new click uses latest revision");
    pass.push("changed-model-requires-new-click");
  }
  {
    const state = mount({ model: { available: false, reason: "合成大脑当前不可用" } });
    await send("你好"); await until("capability read", () => state.reads.length > 0); await tick();
    assert(submissions(state).length === 0 && textOfPage().split("合成大脑当前不可用").length === 2, "unavailable reason appears once");
    pass.push("unavailable-reason-not-duplicated");
  }
  {
    const state = mount({ holdRead: true });
    await send("你好"); await until("held model check", () => state.releaseRead);
    type(document.querySelector("[data-composer]"), "编辑后的新草稿"); await tick();
    state.releaseRead(); await tick();
    assert(submissions(state).length === 0 && document.querySelector("[data-composer]").value === "编辑后的新草稿", "editing cancels delayed authorization");
    pass.push("late-read-cannot-send-edited-draft");
  }
  {
    const state = mount({ holdRead: true });
    await send("你好"); await until("held disconnected read", () => state.releaseRead);
    state.liveStatus.set({ state: "disconnected" }); await tick();
    state.releaseRead(); await tick();
    assert(submissions(state).length === 0 && document.querySelector("[data-composer]").value === "你好", "disconnect revokes delayed click authorization");
    pass.push("disconnect-cancels-delayed-send");
  }
  {
    const state = mount({ readOnly: true });
    await until("read only composer", () => document.querySelector("[data-composer]"));
    assert(document.querySelector("[data-composer]").disabled && document.querySelector("button.send").disabled && submissions(state).length === 0, "read-only cannot submit a paid answer");
    pass.push("read-only-does-not-submit");
  }
  {
    const state = mount({ items: [answer] });
    await send("上个回答解释一下"); await until("changing context review", reviewed);
    state.holdRead = true;
    button("确认本轮内容并发送").click(); await until("context refresh held", () => state.releaseRead);
    state.current.items[0] = { ...answer, answer: "回答已变更" };
    state.releaseRead(); await until("context changed warning", () => textOfPage().includes("拟附带的问答已变化"));
    assert(submissions(state).length === 0 && document.querySelector("[data-composer]").value === "上个回答解释一下", "changed context is never silently attached");
    pass.push("changed-context-blocks-confirmation");
  }
  {
    const state = mount();
    await until("reference composer", () => state.setReference);
    state.setReference({ reference: { kind: "reply", id: "previous" }, title: "合成引用", updatedAt: 2 }); await tick();
    await send("解释这一条"); await until("explicit reference review", reviewed);
    assert(submissions(state).length === 0, "explicit reference requires review");
    button("确认本轮内容并发送").click(); await until("referenced send", () => submissions(state).length === 1);
    assert(submissions(state)[0].body.reference.id === "previous" && !submissions(state)[0].body.plain, "selected source preserved");
    pass.push("explicit-reference-preserved");
  }
  {
    const state = mount({ brain: "codex", planUnavailable: true });
    await send("帮我给项目加一个登录页");
    await until("task planning request", () => state.writes.some(write => write.body.action === "preview"));
    await until("full task form fallback", () => textOfPage().includes("使用原任务表单（完整任务）"));
    assert(submissions(state).length === 0 && !state.writes.some(write => ["approve", "approve_group"].includes(write.body.action)), "task request previews without executing");
    button("使用原任务表单（完整任务）").click();
    await until("full task form", () => textOfPage().includes("请总 Dot 建议分工"));
    assert(!textOfPage().includes("总 Dot 的 API 模型"), "Codex full task planner is available");
    pass.push("codex-task-preview-to-full-form");
  }
  root?.unmount();
  return { pass, scope: "offline synthetic UI only; no real model, core, persistence or execution" };
}
run().then(result => fetch("result", { method: "POST", body: JSON.stringify(result) }), error => fetch("result", { method: "POST", body: JSON.stringify({ error: error.stack }) }));
