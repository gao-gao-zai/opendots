// SPDX-License-Identifier: GPL-3.0-or-later
// 在 packages/web 执行 pnpm build 后运行 node scripts/dist-smoke.mjs。
// 直接提供构建文件，只允许读取合成数据。独立的同源外框操作页面，不修改 dist。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { DEFAULT_SETTINGS } from "@opendots/contracts";
import { dot, dotCosts, passVault, request, agent, dotMessage } from "../src/test/fixtures.ts";
import { dotSession, hierarchy, workOrder } from "../src/test/m2-f-fixtures.ts";
import { createS6Performance } from "./s6-browser-perf.mjs";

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
// S5 uses only synthetic local snapshots and explicit owner review.
const s5Watches = new Map();
const s5WatchActions = [];
const s5Experiences = new Map();
const s5ExperienceActions = [];
const s5CommandReceipts = new Map();
let s5PreviewCount = 0;
let s5MissingReceipt = true;
let s5ExperienceCount = 0;
let s5Disconnected = false;
const s5Projects = [{ id: "s5-project-a", name: "同名项目" }, { id: "s5-project-b", name: "同名项目" }];
const s5Source = { ...quota.items[0], id: "s5-stable-account", name: "S5 合成账户", at: new Date().toISOString(),
  windows: [{ label: "每周", remaining: 10, unit: "percent", resetsAt: null }] };
let pauses = 0;
const configActions = [];
// No real activity, credentials, requests or conversations are read by this server.
const activityQueries = [];
const activityResolves = [];
let activityRequestGone = false;
const activityResponses = [];
let smokeSequence = 0;
let s7ConfigPreviews = 0;
let s7GoalStops = 0;
const s7HeldSearches = [];
const s7SearchRows = Array.from({ length: 10_000 }, (_, index) => "合成历史事项 " + index);
const activityAt = "2027-01-01T12:00:00.000Z";
const activityItems = [
  { kind: "order", id: "activity-cross-dot", dotId: "dot_2", title: "跨 Dot 核对事项", bucket: "attention", status: "input_required", orderId: "activity-cross-dot", revision: 3, next: "请回负责人继续核对" },
  { kind: "request", id: "req_activity", dotId: "dot_1", title: "合成决定，请重新核实", bucket: "attention", status: "pending", requestId: "req_activity", next: "需要本人决定" },
  ...["attention", "running", "watching", "done"].map((bucket, i) => ({ kind: "order", id: "search-" + bucket, dotId: "dot_1", title: "跨状态检索 " + bucket,
    bucket, status: bucket === "done" ? "completed" : "working", orderId: "search-" + bucket, revision: i + 1, next: "搜索命中后仍需核实", match: "dialogue", snippet: "本人问答匹配：跨状态检索" })),
  { kind: "dialogue", id: "same-dialogue-id", dotId: "dot_1", title: "本人问答 A", bucket: "done", status: "answered", next: "只读核对" },
  { kind: "dialogue", id: "same-dialogue-id", dotId: "dot_2", title: "本人问答 B", bucket: "done", status: "answered", next: "只读核对" },
  ...Array.from({ length: 41 }, (_, i) => ({ kind: "order", id: "activity-page-" + i, dotId: "dot_1", title: "活动分页 " + i,
    bucket: "running", status: "working", orderId: "activity-page-" + i, revision: 1, next: "仅合成分页" })),
].map(item => ({ ...item, updatedAt: activityAt }));
const activityRequest = request({ id: "req_activity", title: "刚核实的原决定", body: "合成只读命令，请本人独立决定", agentId: "ag_activity",
  options: [{ id: "accept", label: "允许" }, { id: "decline", label: "不允许" }] });
const dialogueModelRevision = "a".repeat(64);
let ordinaryScenario="normal";
let taskListReads=0;
let dialogueReads=0;
let holdDialogue = false;
const heldReads = [];
const dialogueBodies = [];
const planActions = [];
const planStore = new Map();
const planPreviews = new Map();
let planReads = 0;
let planApprovals = 0;
let planMode = "normal";
function syntheticPlanItem(title, ambiguous = false) {
  return { title, description: "仅在 A 固定工作区检查导出模块", criterion: "给出可核实的错误原因", budgetUsd: null,
    projectId: ambiguous ? null : "project-a", workspaceId: ambiguous ? null : "workspace-a",
    dotId: ambiguous ? null : "developer", runtimeId: ambiguous ? null : "runtime-a",
    issues: ambiguous ? ["请澄清同名项目，核对机器、路径和编号"] : [],
    projects: [{ id: "project-a", label: "同名 A · 本机 · /a · project-a" }, { id: "project-b", label: "同名 A · 机器 B · /b · project-b" }],
    workspaces: [{ id: "workspace-a", label: "固定工作区 · /a/worktree · workspace-a" }],
    owners: [{ id: "developer", label: "开发助手 · developer" }],
    executors: [{ id: "runtime-a", label: "离线只读 Codex · 合成账户 A · runtime-a" }] };
}
const events = new Set();
const reads = new Map([
  ["/quotas", quota],
  ["/dots/dot_1/dialogue", { items: [], model: {available: true, revision:dialogueModelRevision, reason:"仅合成模型",confirmationRequired:true} }],
  ["/private-bots/qq", {
    platform: "qq", enabled: false, configured: false, botId: "", connected: false, status: "未配置",
    allow: [], defaultDot: null, features: { markdown: false, buttons: false, stream: false, template: "" }, dots: [],
  }],
  ["/settings", DEFAULT_SETTINGS], ["/system", {
    gate: "open", paused: null, platform: "win32", version: "0.3.0-dev.6", dataDir: "OpenDots/data",
    tray: { connected: true }, maxConcurrentAgents: 6, runningAgents: 0,
    checks: { node: { ok: true, version: "26" }, sqlite: { version: "3.51", fts5: true, trigram: true }, git: { ok: true, version: "2.47" } },
  }], ["/autostart", { status: "off", otherPath: null, limitNote: null }], ["/vault", passVault({ state: "locked" })],
  ["/dots", page(dot())], ["/dots/dot_1", dot()], ["/dots/dot_1/costs", dotCosts()],
  ["/dots/dot_2", dot({ id: "dot_2", name: "跨 Dot 助手", currentSessionId: "dss_2" })],
  ["/dots/dot_2/costs", dotCosts()], ["/dots/dot_2/sessions", page(dotSession({ id: "dss_2", dotId: "dot_2" }))],
  ["/dots/dot_2/dialogue", { items: [], model: { available: true, revision: dialogueModelRevision, confirmationRequired: true } }],
  ["/agents/ag_activity", agent({ id: "ag_activity", dotId: "dot_1", workspaceId: null, workOrderId: null })],
  ["/dots/hierarchy", hierarchy()], ["/dots/dot_1/sessions", page(dotSession({ id: "dss_1" }))],
  ["/work-orders", page(order)], ["/work-orders/wo_1", order],
]);
for (const path of [
  "/agents", "/requests", "/notifications", "/skills", "/projects", "/workspaces", "/runtimes", "/machines",
  "/memory-repos", "/info-tasks", "/schedules", "/dots/dot_1/memories", "/dots/dot_1/compactions",
  "/dots/dot_1/deliveries", "/dots/dot_1/sessions/dss_1/messages",
  "/dots/dot_2/memories", "/dots/dot_2/compactions", "/dots/dot_2/deliveries", "/dots/dot_2/sessions/dss_2/messages",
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
      if (predicate()) { passed.push(label); await fetch("/smoke/check?label=" + encodeURIComponent(label)); return; }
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
    await check("default", () => get(".restricted-dialogue") && !get(".goal-picker-toggle") && get("[data-composer]:enabled"));
    await check("entry retry", () => !get("#startup") && win.location.hash === "#/dots" && win.location.search === "?startup");
    const initial = scripts();
    const defaultComposer = () => get("[data-composer]");
    // A second window can hide this tab and suspend animation frames.
    const settle = () => new Promise(resolve => setTimeout(resolve, 0));
    const setComposer = value => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(defaultComposer()), "value").set.call(defaultComposer(), value);
      defaultComposer().dispatchEvent(new win.Event("input", { bubbles: true }));
    };
    await check("ordinary model response completed",()=>win.performance.getEntriesByType("resource").some(entry=>new URL(entry.name).pathname==="/api/v1/dots/dot_1/dialogue" && entry.responseEnd>0));
    await settle();
    const ordinaryBefore=await (await fetch("/smoke/observations")).json();
    if(ordinaryBefore.taskListReads!==0)throw new Error("ordinary entry preloaded task lists: "+ordinaryBefore.taskListReads);
    for(const mode of ["none","unavailable"]) {
      await fetch("/smoke/ordinary-mode?mode="+mode);
      setComposer("解释一下‘暂停’这个词");await settle();get("button.send").click();
      await check("ordinary no-list "+mode,()=>button("确认本轮内容并发送"));
      button("放弃").click();await settle();
      const observed=await (await fetch("/smoke/observations")).json();
      if(observed.taskListReads!==ordinaryBefore.taskListReads)throw new Error("ordinary question queried tasks in "+mode);
    }
    await fetch("/smoke/ordinary-mode?mode=normal");
    setComposer("普通聊天草稿");await settle();
    defaultComposer().dispatchEvent(new win.KeyboardEvent("keydown", {key:"Enter",code:"Enter",isComposing:true,bubbles:true,cancelable:true}));
    await check("IME retains draft", () => defaultComposer().value === "普通聊天草稿" && !get("dialog[open]"));
    setComposer("如何配置轻量级agent？");await settle();
    get("button.send").click();
    await check("ordinary settings help", () => get(".dialogue-assistance")?.innerText.includes("轻量") && !get(".goal-picker-toggle") && !get("dialog[open]"));
    setComposer("帮我写一首诗");await settle();
    get("button.send").click();
    await check("ordinary billing confirmation",()=>button("确认本轮内容并发送"));
    button("确认本轮内容并发送").click();
    await check("ordinary message queued",()=>button("撤回这条消息") && defaultComposer().value === "");
    setComposer("新的普通草稿");await settle();
    button("撤回这条消息").click();
    await check("withdraw preserves newer draft",()=>get(".restricted-dialogue")?.innerText.includes("已撤回，未开始回答") && defaultComposer().value === "新的普通草稿");
    const sendInput = async text => { setComposer(text); await settle(); get("button.send").click(); };
    await fetch("/smoke/ordinary-mode?mode=none");
    const x01Before = await (await fetch("/smoke/observations")).json();
    await sendInput("概括我随后附上的文字");
    await check("S7 review materials only after ordinary question", () => button("附一段文字或文本附件（替换已选上文）"));
    button("附一段文字或文本附件（替换已选上文）").click();
    await check("S7 excerpt needs file or explicit text", () => button("确认节选并发送")?.disabled);
    const excerptPicker = get('.dialogue-billing input[type=file]');
    const files = new win.DataTransfer();
    files.items.add(new win.File(["把审批提醒间隔调到半小时"], "personal-note.txt", { type: "text/plain" }));
    excerptPicker.files = files.files;
    excerptPicker.dispatchEvent(new win.Event("change", { bubbles: true }));
    await check("S7 text attachment preview is inert", () => get(".dialogue-billing textarea")?.value === "把审批提醒间隔调到半小时" && !button("确认节选并发送")?.disabled && !button("核对方案差异"));
    button("移除材料").click();
    await check("S7 removal restores question and ordinary review", () => button("确认本轮内容并发送") && defaultComposer().value === "概括我随后附上的文字");
    button("放弃").click();
    await settle();
    const removed = await (await fetch("/smoke/observations")).json();
    if (removed.dialogueBodies.length !== x01Before.dialogueBodies.length || removed.s7ConfigPreviews !== 0) throw Error("S7 removed material leaked into a paid turn or configuration preview");
    await sendInput("如何配置轻量级agent？");
    await check("S7 X01 lightweight help without work", () => get(".dialogue-assistance")?.innerText.includes("轻量"));
    await sendInput("审批提醒间隔怎么配置？");
    await check("S7 X01 zero-task configuration help", () => get('.dialogue-assistance')?.innerText.includes("询问配置方法不需要任务"));
    await sendInput("首次提醒和重复提醒有什么区别，半小时会太频繁吗？");
    await check("S7 X01 follow-up has independent fee confirmation", () => button("确认本轮内容并发送"));
    button("确认本轮内容并发送").click();
    await check("S7 X01 follow-up answered without creating work", () => get('.restricted-dialogue')?.innerText.includes("合成提醒间隔解释"));
    await sendInput("把审批提醒间隔调到半小时");
    await check("S7 X01 spoken request opens one scalar draft", () => get('.dialogue-assistance textarea')?.value.includes('"watchdog.approvalRepeatMin"') && JSON.parse(get('.dialogue-assistance textarea').value).value === 30);
    button("核对方案差异").click();
    await check("S7 X01 explicit preview has old/new values and independent approval", () => button("本人批准并应用这一项")?.disabled && button("放弃本次预览") && get('.dialogue-assistance').innerText.includes("审批重复提醒间隔"));
    button("放弃本次预览").click();
    await sendInput("先不改");
    const x01Declined = await (await fetch("/smoke/observations")).json();
    if (x01Declined.s7ConfigPreviews !== 1 || x01Declined.config !== x01Before.config || x01Declined.planApprovals !== x01Before.planApprovals || x01Declined.taskListReads !== x01Before.taskListReads)
      throw Error("S7 X01 help/refusal wrote configuration, queried tasks or approved work");
    await fetch("/smoke/ordinary-mode?mode=single");
    await sendInput("如何配置轻量级agent？");
    await check("S7 X01 lightweight help while unrelated work runs", () => get(".dialogue-assistance")?.innerText.includes("轻量"));
    await sendInput("后台工作时审批提醒还能查看吗？");
    await check("S7 X01 background working still allows ordinary question", () => button("确认本轮内容并发送"));
    button("确认本轮内容并发送").click();
    await check("S7 X01 background question answered independently", () => get('.restricted-dialogue')?.innerText.includes("合成后台问答仍可用"));
    await fetch("/smoke/ordinary-mode?mode=normal");
    await sendInput("解释一下‘暂停’");
    await check("S1 pause explanation", () => button("确认本轮内容并发送"));
    button("放弃").click(); await settle();
    await sendInput("先不改");
    await check("S1 refusal", () => /不做变更|不修改设置/.test(get("main").innerText));
    await fetch("/smoke/ordinary-mode?mode=single");
    await sendInput("解释一下下面这句话：\n暂停当前任务");
    await check("S1 multiline quoted stop is material", () => button("确认本轮内容并发送"));
    button("放弃").click(); await settle();
    await sendInput("停止当前检查");
    await check("S1 immediate stop", () => get("main").innerText.includes("停止指令已生效") && !get("dialog[open]"));
    await sendInput("暂停整个目标");
    await check("S1 scope preview", () => button("确认暂停整个目标") && get('dialog[open] .goal-summary')?.innerText.includes("本次涉及"));
    get("dialog[open] .dialog-actions button").click();
    await check("S1 close without sending", () => !get("dialog[open]"));
    await fetch("/smoke/ordinary-mode?mode=normal");
    const draft = { field: "defaultOrchestrationGuide", value: "禁止联网" };
    await sendInput(JSON.stringify(draft));
    await check("S1 inline guide", () => button("核对方案差异") && get(".dialogue-assistance textarea")?.value.includes(draft.value));
    button("核对方案差异").click();
    const approval = () => button("本人批准并应用这一项");
    const approve = async label => {
      await check(label + " independent approval", () => approval()?.disabled && get('.dialogue-assistance input[type=password]')?.value === "");
      const field = get('.dialogue-assistance input[type=password]');
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value").set.call(field, "synthetic-only");
      field.dispatchEvent(new win.Event("input", { bubbles: true }));
      await settle();
      approval().click();
      await check(label + " readback", () => button("重新核对恢复差异") && get(".dialogue-assistance").innerText.includes("已保存并读回一致"));
    };
    await approve("S1 apply");
    button("重新核对恢复差异").click();
    await approve("S1 restore");
    const observed = await (await fetch("/smoke/observations")).json();
    if (observed.pauses !== 1 || observed.config !== "preview,apply,restore,apply") throw new Error("Unexpected command sequence");
    setComposer("新的普通草稿"); await settle();
    await check("quoted answer available",()=>button("引用回复"));
    button("引用回复").click();
    await check("reply opens private draft",()=>get('.dialogue-reference') && defaultComposer().value==="");
    setComposer("只属于引用的草稿");await settle();
    get('[aria-label="移除引用，恢复普通草稿"]').click();
    await check("remove quote restores plain draft",()=>!get('.dialogue-reference') && defaultComposer().value==="新的普通草稿");
    button("引用回复").click();
    await check("quote draft restored",()=>get('.dialogue-reference') && defaultComposer().value==="只属于引用的草稿");
    get('[aria-label="移除引用，恢复普通草稿"]').click();
    await check("quote removed twice",()=>defaultComposer().value==="新的普通草稿");
    const other=win.open("/?second-window#/dots","opendots-smoke-second");
    if(!other)throw new Error("synthetic second window did not open");
    await check("second window loaded",()=>other.document.querySelector('[data-composer]:enabled'));
    const otherText=other.document.querySelector('[data-composer]');
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(otherText),"value").set.call(otherText,"第二窗口独立草稿");
    otherText.dispatchEvent(new other.Event("input",{bubbles:true}));
    await settle();
    setComposer("第一窗口独立草稿");await settle();
    await check("two windows keep separate drafts",()=>other.document.querySelector('[data-composer]').value==="第二窗口独立草稿" && defaultComposer().value==="第一窗口独立草稿");
    other.close();
    await fetch("/smoke/ordinary-mode?mode=many");
    setComposer("刚才那个做完了吗");await settle();get('button.send').click();
    await check("ambiguous original retained",()=>[...win.document.querySelectorAll('.dialogue-assistance legend')].some(item=>item.innerText==='选择本次原句要核对的事项') && defaultComposer().value==='刚才那个做完了吗');
    get('.dialogue-assistance fieldset button').click();
    await check("one choice continues original",()=>get('dialog[open]')?.innerText.includes('本次输入 · 刚才那个做完了吗') && get('dialog[open]')?.innerText.includes('仅查阅本机已有记录'));
    get('dialog[open] .dialog-actions button').click();
    await check("clarification close keeps input",()=>!get('dialog[open]') && defaultComposer().value==='刚才那个做完了吗');
    await fetch("/smoke/ordinary-mode?mode=normal");
    // The backend below is deliberately synthetic. These checks observe the
    // actual browser payload and review UI, not natural-language model quality.
    await fetch("/smoke/intent-context");
    frame.src = "/?intent-context#/dots";
    await check("intent recent visible answers loaded", () => get('.restricted-dialogue')?.innerText.includes("第三个合成方案") && defaultComposer()?.disabled === false);
    const intentBefore = await (await fetch("/smoke/observations")).json();
    await sendInput("我想比较两种普通说法");
    await check("intent ordinary question defaults to no history", () => button("确认本轮内容并发送") && get('.dialogue-context-review legend')?.innerText.includes("已选 0/3"));
    button("放弃").click(); await settle();
    await sendInput("那就按你说的改吧");
    await check("intent follow-up lists three visible answers and selects only the latest", () => get('.dialogue-context-review legend')?.innerText.includes("已选 1/3") && get('.dialogue-context-review')?.textContent.includes("第三个合成方案") && !get('.dialogue-context-review')?.textContent.includes("不得夹带的引用回答"));
    const contextChecks = () => [...win.document.querySelectorAll('.dialogue-context-review input[type=checkbox]')];
    for (const action of ["deselect", "dismiss"]) {
      await fetch("/smoke/bill-hold");
      button("确认本轮内容并发送").click();
      await check("intent billing refresh " + action, () => button("确认本轮内容并发送")?.disabled && get(".dialogue-billing")?.innerText.includes("正在核对上文"));
      if (action === "deselect") contextChecks()[2].click();
      else button("放弃").click();
      await settle();
      const count = await (await fetch("/smoke/bill-release")).text();
      if (count !== "1") throw Error("Expected one paused dialogue refresh, saw " + count);
      if (action === "dismiss") await sendInput("那就按你说的改吧");
      await check("intent re-confirm after " + action, () => button("确认本轮内容并发送")?.disabled === false && contextChecks().length === 3);
      if ((await (await fetch("/smoke/observations")).json()).dialogueBodies.length !== intentBefore.dialogueBodies.length)
        throw Error("Retracted confirmation sent a model request");
      if (action === "deselect") {
        if (contextChecks().some(input => input.checked)) throw Error("Old context reselected after withdrawal");
        contextChecks()[2].click(); await settle();
      }
    }
    contextChecks()[0].click(); await settle();
    await check("intent can add context", () => contextChecks().filter(input => input.checked).length === 2);
    contextChecks()[0].click(); await settle();
    await check("intent user narrows context", () => contextChecks().filter(input => input.checked).length === 1);
    button("确认本轮内容并发送").click();
    await check("intent answer suggests without opening a plan", () => get('[data-suggestion-kind=proposal]') && button("核对建议计划，尚不执行"));
    let intentObserved = await (await fetch("/smoke/observations")).json();
    const firstFollowUp = intentObserved.dialogueBodies.at(-1);
    if (intentObserved.dialogueBodies.length !== intentBefore.dialogueBodies.length + 1 || JSON.stringify(firstFollowUp.contextIds) !== JSON.stringify(["44444444-4444-4444-8444-444444444444"]) || firstFollowUp.reference || intentObserved.planPreviews !== intentBefore.planPreviews || intentObserved.planApprovals !== intentBefore.planApprovals)
      throw Error("Follow-up context or unapproved suggestion crossed its boundary");
    setComposer("建议之外的新草稿"); await settle();
    const closePlan = async () => {
      get('.plan-dialog[open] [aria-label="关闭计划"]')?.click();
      await settle();
    };
    const openPlan = async title => {
      await check('summary ' + title, () => get('.plan-open')?.innerText.includes(title) && win.document.querySelectorAll('.plan-open').length === 1 && !get('.plan-dialog[open]'));
      get('.plan-open').click();
      await check('review ' + title, () => get('.plan-dialog[open] .plan-dialog-body')?.innerText.includes(title));
    };
    button("核对建议计划，尚不执行").click();
    await openPlan("模型建议检查");
    await check("intent explicit suggestion click opens original preview and preserves draft", () => [...win.document.querySelectorAll('.conversation-plan')].some(card => card.textContent.includes("模型建议检查") && card.textContent.includes("那就按你说的改吧") && card.textContent.includes("只读检查建议采纳，禁止写入或发布")) && defaultComposer().value === "建议之外的新草稿");
    intentObserved = await (await fetch("/smoke/observations")).json();
    if (intentObserved.planApprovals !== intentBefore.planApprovals || intentObserved.planPreviews !== intentBefore.planPreviews + 1)
      throw Error("Reviewing a suggestion approved execution or missed its explicit preview");
    await closePlan();
    await sendInput("后者呢");
    await check("intent next follow-up can select a context-bearing answer", () => get('.dialogue-context-review')?.innerText.includes("那就按你说的改吧") && get('.dialogue-context-review legend')?.innerText.includes("已选 1/3"));
    setComposer("修改后的新问题"); await settle();
    await check("intent editing invalidates prior billing", () => !button("确认本轮内容并发送") && defaultComposer().value === "修改后的新问题");
    if ((await (await fetch("/smoke/observations")).json()).dialogueBodies.length !== intentObserved.dialogueBodies.length)
      throw Error("Editing an unconfirmed follow-up sent a model request");
    await sendInput("后者呢");
    await check("intent follow-up can cancel every attached answer", () => contextChecks().length === 3);
    for (const input of contextChecks()) { if (input.checked) { input.click(); await settle(); } }
    button("确认本轮内容并发送").click();
    await check("intent clarified answer uses no hidden context", () => get('[data-suggestion-kind=clarify]'));
    intentObserved = await (await fetch("/smoke/observations")).json();
    if (intentObserved.dialogueBodies.at(-1).contextIds?.length) throw Error("Cancelled context was still sent");
    button("引用回复").click();
    await check("intent explicit reference opens isolated draft", () => get('.dialogue-reference'));
    await sendInput("继续解释这条回复");
    await check("intent explicit reference excludes automatic history", () => button("确认本轮内容并发送") && !get('.dialogue-context-review') && get('.dialogue-billing')?.innerText.includes("不附带其他问答"));
    button("确认本轮内容并发送").click();
    await check("intent referenced reply recorded", () => get('.restricted-dialogue')?.innerText.includes("引用材料的合成说明"));
    intentObserved = await (await fetch("/smoke/observations")).json();
    if (!intentObserved.dialogueBodies.at(-1).reference || intentObserved.dialogueBodies.at(-1).contextIds?.length)
      throw Error("Explicit reference and automatic context were combined");
    get('[aria-label="移除引用，恢复普通草稿"]').click();
    await check("intent reference removal preserves ordinary draft", () => !get('.dialogue-reference') && defaultComposer().value === "");
    await sendInput("我希望全局同时工作的 Agent 上限变成 4 个");
    await check("intent ambiguous configuration goes through model review", () => button("确认本轮内容并发送"));
    button("确认本轮内容并发送").click();
    await check("intent configuration suggestion names an unapplied field", () => get('[data-suggestion-kind=config_edit]')?.innerText.includes("全局智能体并发") && get('[data-suggestion-kind=config_edit]')?.innerText.includes("尚未应用") && button("核对建议配置"));
    if (get('[data-suggestion-kind=config_edit] textarea')) throw Error("A model configuration suggestion opened a form automatically");
    button("核对建议配置").click();
    await check("intent configuration choice only opens existing preview form", () => get('[data-suggestion-kind=config_edit] textarea')?.value.includes('"maxConcurrentAgents"') && !get('[data-suggestion-kind=config_edit] input[type=password]'));
    if ((await (await fetch("/smoke/observations")).json()).config !== intentBefore.config) throw Error("Reviewing model configuration values sent a configuration command");
    const planCards = () => [...win.document.querySelectorAll('.conversation-plan')];
    const planCard = title => planCards().find(card => card.innerText.includes(title));
    const planButton = (card, name) => [...card.querySelectorAll('button')].find(el => el.textContent.trim() === name);
    const observations = async () => (await fetch('/smoke/observations')).json();
    const planBefore = await observations();
    const makePlan = async (text, title) => {
      await closePlan();
      await sendInput(text);
      await openPlan(title);
      await check('S2 prepared ' + title, () => planCard(title) && defaultComposer().value === '');
      return planCard(title);
    };
    const onlySave = await makePlan('检查 A 项目导出错误，仅保存检查计划', '仅保存检查');
    if (!onlySave.innerText.includes('禁止发布') || !onlySave.innerText.includes('合成账户 A')) throw new Error('S2 scope, account or restrictions missing');
    planButton(onlySave, '只保存计划').click();
    await check('S2 only save creates no execution', () => planCard('仅保存检查')?.innerText.includes('仅保存，未执行'));
    if ((await observations()).planApprovals !== planBefore.planApprovals) throw new Error('S2 save dispatched a check');
    const discard = await makePlan('检查 A 项目导出错误，放弃检查计划', '放弃检查');
    planButton(discard, '放弃未批准的计划').click();
    await check('S2 discard creates no execution', () => planCard('放弃检查')?.innerText.includes('已放弃'));
    if ((await observations()).planApprovals !== planBefore.planApprovals) throw new Error('S2 discard dispatched a check');
    const discardedId = planCard('放弃检查').dataset.planId;
    await closePlan();
    await sendInput('检查 A 项目导出错误，放弃检查计划');
    await check('new draft ready', () => defaultComposer().value === '' && get('.plan-open')?.innerText.includes('待核对'));
    await openPlan('放弃检查');
    await check('S2 a fresh identical request after discard does not reuse its closed card', () =>
      defaultComposer().value === '' && planCards().some(card => card.dataset.planId !== discardedId &&
        card.innerText.includes('放弃检查') && card.innerText.includes('待核对') && planButton(card, '允许这次只读检查')?.disabled === false));
    if ((await observations()).planApprovals !== planBefore.planApprovals) throw new Error('S2 repeating text approved a plan');
    const single = await makePlan('检查 A 项目导出错误，单项一次确认，禁止发布', '单项一次确认');
    const oneApproval = planButton(single, '允许这次只读检查');
    if (!oneApproval || oneApproval.disabled || get('dialog[open]:not(.plan-dialog)')) throw new Error('S2 prepared check requires more business confirmation');
    oneApproval.click(); oneApproval.click();
    await check('S2 one confirmation and double-click dedupe', () => planCard('单项一次确认')?.innerText.includes('已有批准记录不会再次派发'));
    if ((await observations()).planApprovals !== planBefore.planApprovals + 1) throw new Error('S2 one check did not dispatch exactly once');
    const partial = await makePlan('检查 A 项目导出错误，部分批准两项检查', '部分批准第一项');
    planButton(partial, '仅批准第 1 项只读检查').click();
    await check('S2 partial approval retains unapproved item', () => planCard('部分批准第一项')?.innerText.includes('部分已批准') && planButton(planCard('部分批准第一项'), '仅批准第 2 项只读检查') && !planButton(planCard('部分批准第一项'), '仅批准第 1 项只读检查'));
    if ((await observations()).planApprovals !== planBefore.planApprovals + 2) throw new Error('S2 partial approval executed an unselected member');
    const ambiguousPlan = await makePlan('检查同名 A 项目导出错误', '同名项目澄清');
    if (planButton(ambiguousPlan, '允许这次只读检查')) throw new Error('S2 ambiguous project can approve');
    ambiguousPlan.querySelector('fieldset details').open = true;
    const chooseProject = ambiguousPlan.querySelector('select[aria-label="第 1 项项目"]');
    if (!chooseProject.innerText.includes('机器 B') || !chooseProject.innerText.includes('/b')) throw new Error('S2 same-name alternatives missing identity');
    chooseProject.value = 'project-a'; chooseProject.dispatchEvent(new win.Event('change', { bubbles: true })); await settle();
    planButton(ambiguousPlan, '更新计划并重新核对').click();
    await check('S2 clarification continues original without resending', () => planCard('同名项目澄清')?.innerText.includes('固定工作区 · /a/worktree') && planButton(planCard('同名项目澄清'), '允许这次只读检查')?.disabled === false && defaultComposer().value === '');
    if ((await observations()).planApprovals !== planBefore.planApprovals + 2) throw new Error('S2 clarification granted execution');
    const rejected = await makePlan('检查 A 项目导出错误，资格拒绝检查', '资格拒绝检查');
    if (planButton(rejected, '允许这次只读检查') || !rejected.innerText.includes('合成隔离条件不满足')) throw new Error('S2 ineligible executor is approvable');
    await fetch('/smoke/plan-mode?mode=lost-approval');
    const uncertainPlan = await makePlan('检查 A 项目导出错误，丢失批准回执', '丢失批准回执');
    planButton(uncertainPlan, '允许这次只读检查').click();
    await check('S2 lost receipt locks all mutations', () => planCard('丢失批准回执')?.innerText.includes('请求结果尚未确认') && planButton(planCard('丢失批准回执'), '允许这次只读检查')?.disabled);
    planButton(planCard('丢失批准回执'), '只读取当前计划状态').click();
    await check('S2 lost receipt reload does not resend', () => planCard('丢失批准回执')?.innerText.includes('已有批准记录不会再次派发'));
    if ((await observations()).planApprovals !== planBefore.planApprovals + 3) throw new Error('S2 unknown result caused duplicate dispatch');
    await fetch('/smoke/plan-mode?mode=normal');
    get('.plan-dialog-head .btn').click();
    await check('S2 list restores same saved and partial cards', () => planCard('仅保存检查')?.innerText.includes('仅保存，未执行') && planCard('部分批准第一项')?.innerText.includes('部分已批准'));
    if ((await observations()).planApprovals !== planBefore.planApprovals + 3) throw new Error('S2 list implicitly approved execution');
    const batchCard = await makePlan('检查 A 项目导出错误，然后核对文档', '分组核准第一项');
    const batchBoxes = batchCard.querySelectorAll('.conversation-plan-item > .plan-check input');
    if (batchBoxes.length !== 2 || planButton(batchCard, '仅批准第 1 项只读检查')?.disabled !== false ||
        !planButton(batchCard, '仅批准第 2 项只读检查')?.disabled) throw Error('S3 missing dependency gate');
    batchBoxes[1].click();
    await check('S3 split dependency blocked', () => batchCard.innerText.includes('请一起勾选') && planButton(batchCard, '批准所选 1 项只读检查')?.disabled);
    batchBoxes[0].click();
    await check('S3 explicit selection', () => planButton(batchCard, '批准所选 2 项只读检查')?.disabled === false);
    planButton(batchCard, '批准所选 2 项只读检查').click();
    await check('S3 batch status and controls', () => planCard('分组核准第一项')?.innerText.includes('等待第 1 项通过验收') &&
      planButton(planCard('分组核准第一项'), '暂停第 1 项') && planButton(planCard('分组核准第一项'), '暂停整组（第 1、2 项）'));
    if ((await observations()).planApprovals !== planBefore.planApprovals + 5) throw Error('S3 batch was not one atomic decision');
    frame.width = '390';
    await check('S2 narrow editable plan fits', () => win.innerWidth === 390 && planCards().every(card => card.scrollWidth <= card.clientWidth + 1) && get('[aria-label="紧急暂停 Dot"]')?.getClientRects().length);
    await closePlan();
    await check('S2 narrow plan summary leaves the composer on screen', () => get('.plan-strip').offsetHeight <= 88 &&
      get('.plan-strip').scrollWidth <= get('.plan-strip').clientWidth + 1 &&
      get('.plan-strip').getBoundingClientRect().bottom <= defaultComposer().getBoundingClientRect().top &&
      defaultComposer().getBoundingClientRect().bottom < win.innerHeight);
    frame.width = '1100';
    // A real reload must recover structured cards, never the old approval event.
    frame.src = '/?s2-reload#/dots';
    await check('S2 reload collapses saved cards', () => get('[data-composer]:enabled') && get('.plan-open') && !get('.conversation-plan-item') && !get('dialog[open]'));
    get('.plan-open').click();
    const switchPlan = async (title, status) => {
      const picker = get('.plan-switch');
      picker.value = [...picker.options].find(option => option.textContent.includes(title)).value;
      picker.dispatchEvent(new win.Event("change", { bubbles: true }));
      await check('S2 reload ' + title, () => get('.plan-dialog-body')?.innerText.includes(title) && get('.plan-dialog-body').innerText.includes(status));
    };
    await switchPlan('仅保存检查', '仅保存，未执行');
    await switchPlan('单项一次确认', '已有批准记录不会再次派发');
    await closePlan();
    if ((await observations()).planApprovals !== planBefore.planApprovals + 5) throw new Error('Browser reload replayed an approval');
    frame.width="390";
    await check("ordinary narrow stop",()=>win.innerWidth===390 && get('[aria-label="紧急暂停 Dot"]')?.getClientRects().length && get('.composer').scrollWidth<=get('.composer').clientWidth+1);
    frame.width="1100";
    const beforeCreation = await observations();
    const createSentence = "帮我建一个dot用于开发opendots";
    await sendInput(createSentence);
    await check("chat creation opens the real form with only editable text", () => win.location.hash === "#/dots/new" &&
      [...win.document.querySelectorAll(".dot-form input")].some(field => field.value === "opendots 开发") &&
      [...win.document.querySelectorAll(".dot-form textarea")].some(field => field.value === "开发opendots"));
    const afterCreation = await observations();
    if (afterCreation.planPreviews !== beforeCreation.planPreviews || afterCreation.planApprovals !== beforeCreation.planApprovals ||
        afterCreation.dialogueBodies.length !== beforeCreation.dialogueBodies.length) throw Error("Dot creation triggered a model or plan");
    get('.dot-form .set-form-foot a').click();
    await check("cancel creation restores chat draft", () => defaultComposer()?.value === createSentence);
    setComposer("活动前普通草稿"); await settle();
    get('button[title="活动：需要你、进行中、持续关注、已完成"]').click();
    await check("S4 activity drawer", () => get('.activity-drawer .activity-row') && get('.activity-drawer input[aria-label="检索当前可见活动"]'));
    const activityRow = title => [...win.document.querySelectorAll('.activity-row')].find(row => row.innerText.includes(title));
    const openActivity = title => activityRow(title).querySelector('button').click();
    frame.width = "390";
    await check("S4 narrow activity drawer fits", () => win.innerWidth === 390 && get('.activity-drawer').scrollWidth <= get('.activity-drawer').clientWidth + 1 &&
      [...win.document.querySelectorAll('.activity-row')].every(row => row.scrollWidth <= row.clientWidth + 1));
    openActivity("跨 Dot 核对事项");
    await check("S4 cross Dot detail freshly resolved", () => get('[aria-label="核实活动详情"]')?.innerText.includes("第 3 版") && button("继续聊"));
    button("继续聊").click();
    await check("S4 cross Dot continuation selects owner", () => win.location.hash.startsWith("#/dots/dot_2?") && get('.dialogue-reference')?.innerText.includes("跨 Dot 核对事项") && defaultComposer()?.value === "");
    setComposer("跨 Dot 引用独立草稿"); await settle();
    get('[aria-label="移除引用，恢复普通草稿"]').click();
    await check("S4 cross Dot remove reference restores plain draft", () => !get('.dialogue-reference') && defaultComposer().value === "");
    // Reusing a locator must revalidate instead of trusting the URL or a stale row.
    const continuationHash = win.location.hash;
    win.location.hash = "#/dots/dot_1";
    await check("S4 original Dot plain draft preserved", () => !get('.dialogue-reference') && defaultComposer()?.value === "活动前普通草稿");
    win.location.hash = continuationHash;
    await check("S4 cross Dot reference draft restored", () => get('.dialogue-reference') && defaultComposer()?.value === "跨 Dot 引用独立草稿");
    win.location.hash = "#/activity";
    await check("S4 full activity page", () => get('[aria-label="活动中心"]') && activityRow("合成决定，请重新核实"));
    openActivity("合成决定，请重新核实");
    await check("S4 original fresh approval UI retained", () => get('[aria-label="核实活动详情"]')?.innerText.includes("刚核实的原决定") && button("批准") && button("拒绝"));
    const beforeApproval = await observations();
    if (beforeApproval.activityResolves.filter(item => item.id === "req_activity").length < 1) throw new Error("S4 approval used an unverified list row");
    // Independent React/query/SSE clients share only the synthetic service.
    const peer = win.document.createElement("iframe");
    peer.width = "390"; peer.height = "800"; peer.src = "/?s7-peer#/activity";
    win.document.body.append(peer);
    const peerWin = peer.contentWindow;
    const peerButton = label => [...peerWin.document.querySelectorAll("button")].find(node => node.textContent.trim() === label);
    await check("S7 A28 second browser loads original activity", () => [...peerWin.document.querySelectorAll('.activity-row')].some(row => row.innerText.includes("合成决定，请重新核实")));
    [...peerWin.document.querySelectorAll('.activity-row')].find(row => row.innerText.includes("合成决定，请重新核实")).querySelector("button").click();
    await check("S7 A28 both browsers verify original decision", () => peerButton("批准") && !peerButton("批准").disabled);
    const staleApproval = peerButton("批准");
    button("批准").click();
    await check("S7 A28 submitting browser follows handled decision", () => get('[aria-label="核实活动详情"]')?.innerText.includes("已处理、失效") && !button("批准"));
    await check("S7 A28 second browser retires stale approval via SSE", () => peerWin.document.querySelector('[aria-label="核实活动详情"]')?.innerText.includes("已处理、失效") && !peerButton("批准"));
    staleApproval.click();
    const handled = await observations();
    if (handled.activityResponses.length !== 1) throw new Error("S7 A28 detached old approval submitted again");
    const replay = await fetch("/api/v1/requests/req_activity/respond", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(handled.activityResponses[0]) });
    if (replay.status !== 409) throw new Error("S7 A28 old decision payload was not rejected");
    peer.remove();
    button("返回活动列表").click();
    await check("S7 A28 handled item leaves needs-you", () => !activityRow("合成决定，请重新核实") && get('[aria-label="活动中心"]'));
    get('[aria-label="按活动状态筛选"] [data-value="done"]').click();
    await check("S7 A28 handled item appears once in completed", () => activityRow("合成决定，请重新核实") && [...win.document.querySelectorAll('.activity-row')].filter(row => row.innerText.includes("合成决定，请重新核实")).length === 1);
    openActivity("合成决定，请重新核实");
    await check("S4 handled original decision cannot approve", () => get('[aria-label="核实活动详情"]')?.innerText.includes("已处理、失效") && !button("批准") && !button("拒绝"));
    button("返回活动列表").click();
    await check("S4 back to search", () => get('input[aria-label="检索当前可见活动"]'));
    get('[aria-label="按活动状态筛选"] [data-value="attention"]').click();
    const typeActivitySearch = value => {
      const input = get('input[aria-label="检索当前可见活动"]');
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value").set.call(input, value);
      input.dispatchEvent(new win.Event("input", { bubbles: true }));
    };
    typeActivitySearch("跨状态检索");
    await check("S4 search includes all four states automatically", () => ["attention", "running", "watching", "done"].every(bucket => activityRow("跨状态检索 " + bucket)));
    const searchObserved = await observations();
    const searchQuery = searchObserved.activityQueries.findLast(query => query.q === "跨状态检索");
    if (!searchQuery || searchQuery.bucket && searchQuery.bucket !== "all") throw new Error("S4 search remained limited to a prior status");
    get('[aria-label="按活动状态筛选"] [data-value="done"]').click();
    await check("S4 search can narrow to a chosen state", () => activityRow("跨状态检索 done") && !activityRow("跨状态检索 attention") && !activityRow("跨状态检索 running"));
    typeActivitySearch("长".repeat(200));
    await check("S4 search limits query to 180", () => get('[aria-label="活动中心"]')?.innerText.includes("没有匹配活动"));
    const longQueries = (await observations()).activityQueries.filter(query => query.q?.startsWith("长"));
    if (!longQueries.length || longQueries.at(-1).q.length !== 180) throw new Error("S4 query limit differs from server limit 180");
    typeActivitySearch("");
    await check("S4 cleared search settled", () => get('input[aria-label="检索当前可见活动"]').value === "" &&
      !get('[aria-label="活动中心"]').innerText.includes("没有匹配活动"));
    get('[aria-label="按活动状态筛选"] [data-value="done"]').click();
    await check("S4 distinct same-id dialogue rows", () => activityRow("本人问答 A") && activityRow("本人问答 B"));
    openActivity("本人问答 B");
    await check("S4 duplicate dialogue resolves in its owner scope", () => get('[aria-label="核实活动详情"]')?.innerText.includes("本人问答 B") && !button("继续聊"));
    if (!(await observations()).activityResolves.some(item => item.kind === "dialogue" && item.id === "same-dialogue-id" && item.dotId === "dot_2" && !item.all))
      throw new Error("S4 same-id dialogue resolved without its Dot identity");
    button("返回活动列表").click();
    await check("S4 dialogue back retains list", () => activityRow("本人问答 A") && activityRow("本人问答 B"));
    get('[aria-label="按活动状态筛选"] [data-value="running"]').click();
    await check("S4 first activity page", () => activityRow("活动分页 0") && button("下一页")?.disabled === false);
    button("下一页").click();
    await check("S4 activity next page", () => get('[aria-label="活动中心"]')?.innerText.includes("第 2 页") && activityRow("活动分页 40"));
    button("重新核对第一页").click();
    await check("S4 activity reset first page", () => get('[aria-label="活动中心"]')?.innerText.includes("第 1 页") && activityRow("活动分页 0"));
    frame.width = "390";
    await check("S4 narrow full activity fits", () => win.innerWidth === 390 && get('[aria-label="活动中心"]').scrollWidth <= get('[aria-label="活动中心"]').clientWidth + 1 &&
      get('.activity-toolbar').scrollWidth <= get('.activity-toolbar').clientWidth + 1);
    const beforeInbox = scripts().length;
    win.location.hash = "#/inbox";
    await check("S4 original Inbox fallback remains available", () => scripts().length > beforeInbox && button("按待办编号或种类查找 · 打开原收件箱"));
    button("按待办编号或种类查找 · 打开原收件箱").click();
    await check("S4 original Inbox fallback opens", () => !get('[aria-label="活动中心"]') && get('input[aria-label="按待办编号定位"]') && get('select[aria-label="按种类筛选"]'));
    button("收起原收件箱").click();
    await check("S4 original Inbox fallback closes", () => get('[aria-label="活动中心"]') && !get('input[aria-label="按待办编号定位"]'));
    frame.width = "1100";
    win.location.hash = "#/dots/dot_1";
    await check("S4 returning to conversation keeps draft", () => get('[data-composer]:enabled') && defaultComposer().value === "活动前普通草稿");
    frame.width = "390";
    setComposer("S7 窄屏草稿"); await settle();
    const x11Input = defaultComposer();
    x11Input.dispatchEvent(new win.CompositionEvent("compositionstart", { bubbles: true, data: "草" }));
    get('button[title="活动：需要你、进行中、持续关注、已完成"]').click();
    await check("S7 X11 narrow activity opens beside retained draft", () => get('.activity-drawer input[aria-label="检索当前可见活动"]'));
    typeActivitySearch("S7 万单无结果");
    await check("S7 X11 ten-thousand-row search is in flight", () => get('.activity-drawer').innerText.includes("加载") || !get('.activity-drawer .activity-row'));
    await fetch("/smoke/s7-burst");
    const stopPeer = win.open("/?s7-stop-peer#/dots/dot_1", "opendots-s7-stop");
    if (!stopPeer) throw Error("S7 X11 independent stop window unavailable");
    const stopWin = stopPeer;
    const stopButton = label => [...stopWin.document.querySelectorAll("button")].find(node => node.textContent.trim() === label);
    await fetch("/smoke/ordinary-mode?mode=single");
    await check("S7 X11 second browser can stop while filter is pending", () => stopWin.document.querySelector('[data-composer]:enabled'));
    const stopInput = stopWin.document.querySelector('[data-composer]');
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(stopInput), "value").set.call(stopInput, "暂停整个目标");
    stopInput.dispatchEvent(new stopWin.Event("input", { bubbles: true })); await settle();
    stopWin.document.querySelector("button.send").click();
    await check("S7 X11 whole-goal stop requires current scope confirmation", () => stopButton("确认暂停整个目标"));
    stopButton("确认暂停整个目标").click();
    await check("S7 X11 stop receipt precedes pending filter completion", () => stopWin.document.querySelector("main")?.innerText.includes("已阻止新执行"));
    await fetch("/smoke/s7-release-search");
    await check("S7 X11 held empty search eventually completes", () => get('.activity-drawer')?.innerText.includes("没有匹配活动"));
    await fetch('/smoke/s5-disconnect');
    await check("S7 X11 activity becomes read only after disconnect", () => get('.activity-drawer')?.innerText.includes("连接已中断"));
    await fetch('/smoke/s5-reconnect');
    await check("S7 X11 reconnect retains search and rereads", () => !get('.activity-drawer')?.innerText.includes("连接已中断") && get('.activity-drawer input').value === "S7 万单无结果");
    x11Input.dispatchEvent(new win.CompositionEvent("compositionend", { bubbles: true, data: "草稿" }));
    if (defaultComposer().value !== "S7 窄屏草稿") throw Error("S7 X11 refresh or reconnect lost the isolated draft");
    typeActivitySearch("S7 已暂停目标");
    await check("S7 X11 reconnect reads original stop state", () => get('.activity-drawer .activity-row')?.innerText.includes("第 2 版") && get('.activity-drawer .activity-row')?.innerText.includes("停止已受理"));
    await check("S7 X11 recovered activity has unique identities", () => get('.activity-drawer .activity-row'));
    const identities = [...win.document.querySelectorAll('.activity-drawer [data-activity-row]')].map(node => node.dataset.activityRow);
    if (identities.length !== 1 || new Set(identities).size !== identities.length) throw Error("S7 X11 duplicate activity after reconnect");
    stopPeer.close();
    await fetch("/smoke/s7-reset-fixture");
    get('.drawer.is-open [data-drawer-focus]').click();
    await fetch("/smoke/ordinary-mode?mode=normal");
    setComposer("活动前普通草稿"); await settle(); frame.width = "1100";
    const s5Before = await observations();
    const s5Field = (label, value) => {
      const el = get('[aria-label="' + label + '"]');
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value").set.call(el, value);
      el.dispatchEvent(new win.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
    };
    await fetch('/smoke/s5-projects');
    frame.src = '/?s5-local#/dots';
    await check('S5 ordinary entry stays clean', () => win.location.search === '?s5-local' && get('button.send') && get('[data-composer]:enabled') && !get('[aria-label="关注预览"]') && !get('[aria-label="经验保存预览"]') && !get('[aria-label="查看关注提醒"]'));
    await sendInput('这个账号剩余低于20%提醒我');
    await check('S5 unknown source requires explicit selection', () => get('[aria-label="关注额度来源"]')?.value === '' && button('确认创建关注')?.disabled);
    s5Field('关注额度来源', 's5-stable-account'); await settle();
    s5Field('关注额度窗口', '每周'); await settle();
    button('核对关注条件').click();
    await check('S5 local watch preview ready', () => button('确认创建关注')?.disabled === false && get('[aria-label="关注预览"]').innerText.includes('无模型调用及付费'));
    s5Field('关注阈值', '25'); await settle();
    await check('S5 hand edits invalidate prior proof', () => button('确认创建关注')?.disabled === true);
    button('核对关注条件').click();
    await check('S5 changed watch rechecked', () => button('确认创建关注')?.disabled === false);
    frame.width = '390';
    await check('S5 narrow watch form fits', () => win.innerWidth === 390 && get('[aria-label="关注预览"]').scrollWidth <= get('[aria-label="关注预览"]').clientWidth + 1);
    button('确认创建关注').click();
    await check('S5 lost receipt requires reconfirmation', () => button('核对关注条件')?.disabled === false && button('确认创建关注')?.disabled);
    button('核对关注条件').click();
    await check('S5 refreshed proof allows recovery', () => button('确认创建关注')?.disabled === false);
    button('确认创建关注').click();
    await check('S5 watch creation returns to ordinary composer', () => !get('[aria-label="关注预览"]') && defaultComposer().value === '' && get('[aria-label="查看关注提醒"]'));
    get('[aria-label="查看关注提醒"]').click();
    await check('S5 unread notification opens scoped management', () => get('[aria-label="持续关注管理"]')?.innerText.includes('低余额合成提醒') && button('暂停此关注')?.disabled === false);
    button('暂停此关注').click();
    await check('S5 pause observed from reloaded record', () => button('恢复此关注')?.disabled === false && get('[aria-label="持续关注管理"]').innerText.includes('已暂停'));
    await fetch('/smoke/s5-disconnect');
    await check('S5 disconnected controls are read only', () => button('恢复此关注')?.disabled && get('[aria-label="持续关注管理"]').innerText.includes('连接已中断'));
    await fetch('/smoke/s5-reconnect');
    await check('S5 reconnect reloads current watch', () => button('恢复此关注')?.disabled === false);
    button('恢复此关注').click();
    await check('S5 resume observed', () => button('暂停此关注')?.disabled === false);
    button('标记提醒已读').click();
    await check('S5 read reminder disappears from conversation banner', () => !button('标记提醒已读') && !get('[aria-label="查看关注提醒"]'));
    button('修改此关注').click();
    await check('S5 management edit reuses four-field draft', () => button('确认修改关注')?.disabled === false);
    s5Field('关注标题', 'S5 已修改关注'); await settle();
    await check('S5 edit requires a fresh proof', () => button('确认修改关注')?.disabled === true);
    button('核对关注条件').click();
    await check('S5 edit rechecked', () => button('确认修改关注')?.disabled === false);
    button('确认修改关注').click();
    await check('S5 updated watch read back', () => get('[aria-label="持续关注管理"]')?.innerText.includes('S5 已修改关注') && button('删除此关注')?.disabled === false);
    button('删除此关注').click();
    await check('S5 delete needs explicit target confirmation', () => button('确认删除关注'));
    button('确认删除关注').click();
    await check('S5 delete stops future checks', () => get('[aria-label="持续关注管理"]')?.innerText.includes('已删除') && !button('暂停此关注'));
    get('.drawer.is-open [data-drawer-focus]').click();
    await check('S5 close returns to plain chat', () => !get('.drawer.is-open') && get('[data-composer]:enabled'));
    await sendInput('以后这个项目只跑离线测试');
    await check('S5 experience preview preserves current restriction', () => get('[aria-label="经验保存预览"]')?.innerText.includes('本轮只跑离线测试') && get('[aria-label="经验保存范围"]:enabled') && button('确认保存经验')?.disabled);
    s5Field('经验保存范围', 'project'); await settle();
    await check('S5 project experience requires stable choice', () => get('[aria-label="经验项目范围"]') && [...get('[aria-label="经验项目范围"]').options].some(option => option.value === 's5-project-a') && get('[aria-label="经验项目范围"]').value === '');
    s5Field('经验项目范围', 's5-project-a'); await settle();
    button('核对经验保存预览').click();
    await check('S5 edited experience gets fresh scope preview', () => button('确认保存经验')?.disabled === false && get('[aria-label="经验保存预览"]').innerText.includes('s5-project-a'));
    await check('S5 narrow experience form fits', () => win.innerWidth === 390 && get('[aria-label="经验保存预览"]').scrollWidth <= get('[aria-label="经验保存预览"]').clientWidth + 1);
    button('确认保存经验').click();
    await check('S5 saved experience has revoke receipt', () => get('[aria-label="经验保存回执"]')?.innerText.includes('已保存') && button('撤销刚保存的经验')?.disabled === false && defaultComposer().value === '');
    button('撤销刚保存的经验').click();
    await check('S5 revoke leaves current restriction intact', () => get('[aria-label="经验保存回执"]')?.innerText.includes('已撤销') && get('[aria-label="经验保存回执"]').innerText.includes('本轮只跑离线测试'));
    button('收起经验回执').click();
    await check('S5 explicit review closes without persistent forms', () => !get('[aria-label="经验保存回执"]') && !get('[aria-label="经验保存预览"]'));
    const s5Local = await observations();
    if (s5Local.dialogueBodies.length !== s5Before.dialogueBodies.length || s5Local.quotaActions !== s5Before.quotaActions)
      throw Error('S5 watch/experience created a model call or upstream refresh');
    const beforeS5Memory = scripts().length;
    win.location.hash = '#/memory/dot_1';
    await check('S5 existing memory entry retained', () => scripts().length > beforeS5Memory && [...win.document.querySelectorAll('summary')].some(el => el.textContent.includes('可复用经验')));
    [...win.document.querySelectorAll('summary')].find(el => el.textContent.includes('可复用经验')).click();
    await check('S5 experience management can clear source', () => get('[aria-label="经验管理"]') && button('清除这条经验来源')?.disabled === false);
    button('清除这条经验来源').click();
    await check('S5 clearing source has an explicit confirmation', () => button('确认清除经验来源'));
    button('确认清除经验来源').click();
    await check('S5 cleared source disappears from current projection', () => get('[aria-label="经验管理"]')?.innerText.includes('来源已不可用') && !get('[aria-label="经验管理"]').innerText.includes('以后这个项目只跑离线测试') && !button('清除这条经验来源'));
    frame.width = '1100';
    win.location.hash = '#/dots/dot_1';
    await check('S5 ordinary chat remains usable after revoke and purge', () => get('[data-composer]:enabled') && !get('[aria-label="经验保存预览"]'));
    await sendInput('后者呢');
    await check('S5 ordinary answer retains explicit model confirmation', () => button('确认本轮内容并发送') && get('.dialogue-billing').innerText.includes('本人确认的偏好和限制'));
    get('.dialogue-billing details').open = true;
    await check('S5 multiple projects do not auto-select by name', () => get('[aria-label="本次回答的经验项目"]')?.value === '');
    s5Field('本次回答的经验项目', 's5-project-a'); await settle();
    button('确认本轮内容并发送').click();
    await check('S5 authorized model question completes normally', () => !button('确认本轮内容并发送') && defaultComposer().value === '');
    const s5After = await observations();
    if (s5After.dialogueBodies.at(-1)?.experienceProjectId !== 's5-project-a') throw Error('S5 explicit project was not bound to the paid answer');
    if (s5After.s5WatchActions.join(',') !== 'create,pause,resume,read,edit,delete' || s5After.s5ExperienceActions.filter(action => action !== 'preview').join(',') !== 'save,revoke,source_delete')
      throw Error('Unexpected S5 explicit action sequence');
    setComposer('活动前普通草稿'); await settle();
    get('[aria-label="更多"][aria-haspopup="menu"]').click();
    await check("explicit legacy entry", () => button("高级普通会话（可用工具）"));
    button("高级普通会话（可用工具）").click();
    await check("legacy tools warning", () => get(".goal-picker-toggle") && get("main")?.innerText.includes("原有工具能力"));
    const tasks = () => get(".goal-picker-toggle");
    const picker = () => get(".goal-picker");
    const taskSelect = () => get('select[aria-label="继续原任务"]');
    const searchTasks = () => get('input[aria-label="搜索受管任务"]');
    const message = () => get("[data-composer]");
    const typeInto = (el, value) => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value").set.call(el, value);
      el.dispatchEvent(new win.Event("input", { bubbles: true }));
    };
    const pick = value => {
      taskSelect().value = value;
      taskSelect().dispatchEvent(new win.Event("change", { bubbles: true }));
    };
    await check("tasks initially collapsed", () => tasks()?.textContent.trim() === "任务" &&
      tasks().getAttribute("aria-expanded") === "false" && tasks().getAttribute("aria-controls") === picker()?.id &&
      !picker().getClientRects().length && !searchTasks().getClientRects().length && !taskSelect().getClientRects().length);
    typeInto(message(), "普通聊天草稿");
    tasks().click();
    await check("tasks expand in place", () => tasks().getAttribute("aria-expanded") === "true" &&
      searchTasks()?.getClientRects().length && taskSelect().querySelector('option[value="wo_1"]') && button("更多任务"));
    button("更多任务").click();
    await check("composer next page", () => taskSelect().querySelector('option[value="wo_41"]') && button("第一页"));
    button("第一页").click();
    await check("composer first page", () => taskSelect().querySelector('option[value="wo_1"]') && !button("第一页"));
    typeInto(searchTasks(), "找不到的任务");
    await check("task search empty", () => picker().innerText.includes("没有匹配的任务") && !button("更多任务"));
    typeInto(searchTasks(), "修登录页");
    await check("task search result", () => taskSelect().options.length === 3 && taskSelect().querySelector('option[value="wo_1"]'));
    searchTasks().focus();
    searchTasks().dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await check("tasks escape preserves chat draft", () => picker().hidden && win.document.activeElement === tasks() &&
      message().value === "普通聊天草稿");
    tasks().click();
    await check("reopen restores task filter", () => !picker().hidden && searchTasks().value === "修登录页" && taskSelect().options.length === 3);
    pick("new");
    await check("new task separate draft", () => message().value === "" && tasks().innerText.includes("先预览"));
    typeInto(message(), "新任务草稿");
    tasks().click();
    await check("new task mode stays visible", () => picker().hidden && tasks().innerText.includes("新建") && message().value === "新任务草稿");
    tasks().click();
    await check("open new task", () => !picker().hidden);
    pick("");
    await check("chat draft restored", () => message().value === "普通聊天草稿");
    pick("wo_1");
    await check("selection", () => button("计划")?.getClientRects().length && button("追加") && button("暂停"));
    typeInto(message(), "保留草稿");
    tasks().click();
    await check("collapsed task identifies target", () => picker().hidden && tasks().innerText.includes("修登录页") &&
      !button("计划").getClientRects().length && message().value === "保留草稿");
    tasks().click();
    await check("selected task still active", () => !picker().hidden && taskSelect().value === "wo_1" && message().value === "保留草稿");
    frame.width = "320";
    await check("compact task controls", () => win.innerWidth === 320 && picker().scrollWidth <= picker().clientWidth + 1 &&
      get(".composer-bar").scrollWidth <= get(".composer-bar").clientWidth + 1 &&
      searchTasks().getBoundingClientRect().bottom <= taskSelect().getBoundingClientRect().top);
    frame.width = "1100";
    button("计划").click();
    await check("goal", () => get("dialog[open]")?.innerText.includes("仅查阅本机已有记录") && scripts().length > initial.length);
    get("dialog[open] .dialog-actions button").click();
    await check("draft", () => !get("dialog[open]") && get("[data-composer]")?.value === "保留草稿");
    const trigger = () => get(".dot-quota-trigger");
    await check("dot quota includes zero", () => trigger()?.textContent.includes("短时剩 0%"));
    const sentAt = performance.now();
    await fetch("/smoke/quota-update");
    await check("dot quota follows account event", () => trigger()?.textContent.includes("每周剩 59%"));
    if (performance.now() - sentAt >= 9000) throw new Error("account event did not arrive before the fallback poll");
    trigger().click();
    const panel = () => get(".dot-quota-dialog[open]");
    await check("dot quota current and other accounts", () => panel()?.querySelector(".dot-quota-current")?.innerText.includes("59%") &&
      panel()?.querySelector(".quota-grid")?.innerText.includes("剩余额度未知"));
    get('[aria-label="刷新 离线额度账号 额度"]').click();
    await check("dot quota manual refresh", () => trigger()?.textContent.includes("剩 58%") &&
      panel()?.querySelector(".dot-quota-current")?.innerText.includes("58%") && !button("刷新全部额度")?.disabled);
    frame.width = "390";
    await check("dot quota narrow", () => win.innerWidth === 390 && panel().scrollWidth <= panel().clientWidth + 1 &&
      get(".topbar").scrollWidth <= get(".topbar").clientWidth + 1 && trigger().getBoundingClientRect().right <= win.innerWidth);
    frame.width = "320";
    await check("dot quota compact", () => win.innerWidth === 320 && panel().scrollWidth <= panel().clientWidth + 1 &&
      get(".topbar").scrollWidth <= get(".topbar").clientWidth + 1 && trigger().getBoundingClientRect().right <= win.innerWidth);
    get('[aria-label="关闭平台额度"]').click();
    await check("dot quota keeps draft", () => !panel() && get("[data-composer]")?.value === "保留草稿");
    await check("dot quota restores focus", () => win.document.activeElement === trigger());
    frame.width = "1100";
    for (const [route, label] of [
      ["hierarchy", "总 Dot"], ["work-orders", "修登录页"], ["agents", "还没有 Agent"],
      ["info", "还没有信息搜集任务"], ["inbox", "没有待处理的请求"],
      ["memory", "还没有记忆"], ["schedules", "还没有定时任务"],
    ]) {
      const before = scripts().length;
      win.location.hash = "#/" + route;
      // S5 starts a fresh document. Open the original inbox again, and
      // verify the memory chunk at its first navigation in S5 above.
      if (route === "inbox") {
        await check("reopen original inbox", () => button("按待办编号或种类查找 · 打开原收件箱"));
        button("按待办编号或种类查找 · 打开原收件箱").click();
      }
      await check(route, () => get("main")?.innerText.includes(label) && (route === "memory" || scripts().length > before));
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
    frame.width = "1340";
    const box = () => get('input[aria-label="搜索设置"]');
    const find = text => {
      const target = box();
      target.focus();
      Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value").set.call(target, text);
      target.dispatchEvent(new win.Event("input", { bubbles: true }));
    };
    const press = (key, isComposing = false) => box().dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, isComposing }));
    const best = () => get('.set-matches [aria-selected="true"]');
    const selected = () => win.document.activeElement;
    await check("grouped navigation", () => get(".set-groups").clientWidth && get(".set-groups details[open] a.is-active")
      && !get('.subnav [href*="config-changes"]') && win.document.querySelectorAll(".set-groups details").length === 7);
    find("telgram");
    await check("misspelled Telegram", () => best()?.innerText.includes("私用机器人"));
    press("Enter", true);
    await check("IME keeps search open", () => best() && win.location.hash === "#/settings/shortcuts");
    find("无此项abcdef");
    await check("no results", () => !best() && get(".set-search-count").innerText.includes("没有找到"));
    press("Escape");
    await check("escape restores navigation", () => !box().value && get(".set-groups") && selected() === box());
    find("AppSecret");
    await check("QQ setting is searchable", () => best()?.innerText.includes("QQ 机器人"));
    best().click();
    await check("matching bot platform", () => get(".settings-main select")?.value === "qq" && get(".settings-main")?.innerText.includes("AppSecret"));
    find("自启");
    await check("search alias", () => best()?.innerText.includes("登录时启动"));
    best().click();
    await check("simple home and concrete field", () => selected().classList.contains("autostart-row") && !get(".settings-main textarea")
      && get(".settings-main summary")?.innerText === "AI 方案与回执" && !get(".settings-main details[open]"));
    frame.width = "390";
    await check("narrow preferences fit", () => win.innerWidth === 390 && get(".settings").scrollWidth <= get(".settings").clientWidth + 1);
    frame.width = "1340";
    find("超时");
    await check("timeout fields", () => best() && win.document.querySelectorAll('[role=option]').length > 1);
    const first = best().id;
    press("ArrowDown");
    await check("arrow selection", () => best()?.id !== first && box().getAttribute("aria-activedescendant") === best()?.id);
    find("看门狗 停时");
    await check("fuzzy field by group", () => best()?.innerText.includes("停止超时"));
    press("Enter");
    await check("navigate to exact field", () => win.location.hash === "#/settings/execution" && selected().classList.contains("set-row")
      && selected().innerText.includes("停止超时") && !box().value && get(".set-groups details[open] a.is-active"));
    const inputRow = selected().querySelector("input");
    Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value").set.call(inputRow, "17");
    inputRow.dispatchEvent(new win.Event("input", { bubbles: true }));
    await check("draft in settings", () => get(".set-savebar") && inputRow.value === "17");
    find("MAX_concurrent-AGENTS");
    await check("setting key search", () => best()?.innerText.includes("同时运行的 Agent 上限"));
    best().click();
    await check("same tab preserves unsaved values", () => selected().innerText.includes("同时运行的 Agent 上限") && selected().classList.contains("set-row")
      && inputRow.isConnected && inputRow.value === "17");
    get(".set-savebar button").click();
    await check("reset local test change", () => !get(".set-savebar"));
    frame.width = "390";
    await check("compact settings", () => get(".set-nav-toggle").clientWidth > 0 && !get(".set-groups").clientWidth);
    get(".set-nav-toggle").click();
    await check("narrow category switcher", () => get(".set-groups").clientWidth && get(".subnav").scrollWidth <= get(".subnav").clientWidth + 1);
    find("自动刷新");
    await check("narrow search", () => best()?.innerText.includes("每 10 分钟自动刷新") && !get(".set-groups"));
    best().click();
    await check("narrow search lands on quota field", () => selected().tagName === "H3" && selected().innerText.includes("自动刷新") && win.location.hash === "#/settings/quotas");
    frame.width = "1100";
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
    trigger().click();
    await check("dot quota readonly", () => panel()?.querySelector(".quota-grid") && button("刷新全部额度")?.disabled &&
      get('[aria-label="刷新 离线额度账号 额度"]')?.disabled);
    get('[aria-label="关闭平台额度"]').click();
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
const s6 = process.env.OPENDOTS_S6_PERF === "1" ? createS6Performance({ reads, events, page, dotSession, dotMessage }) : null;
const server = createServer((req, res) => {
  const path = new URL(req.url, "http://127.0.0.1").pathname;
  if (s6?.handle(req, res)) return;
  if (path === '/api/v1/watches') {
    const reply = value => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (req.method === 'GET') {
      const dotId = new URL(req.url, 'http://127.0.0.1').searchParams.get('dotId');
      return reply({ enabled: true, items: [...s5Watches.values()].filter(item => !dotId || item.dotId === dotId) });
    }
    if (req.method === 'POST') {
      json(req).then(body => {
        assert.equal(body.dotId, 'dot_1');
        const current = body.id && s5Watches.get(body.id);
        if (body.action === 'preview') {
          assert.equal(body.commandId, undefined);
          s5PreviewCount++;
          const draft = body.draft ?? { title: 'S5 额度关注', timeZone: body.timeZone, expiresAt: Date.now() + 30 * 86400000,
            rule: { kind: 'quota', sourceId: '', window: '', unit: 'percent', threshold: 20 } };
          assert.deepEqual(Object.keys(draft).sort(), ['expiresAt', 'rule', 'timeZone', 'title']);
          const missing = draft.rule.sourceId && draft.rule.window ? [] : ['请明确选择账户和额度窗口'];
          return reply({ draft, proof: missing.length ? null : 's5-proof:' + s5PreviewCount + ':' + JSON.stringify(draft), missing, sources: [s5Source], projects: s5Projects,
            source: '已有本地合成额度上报', nextCheckAt: Date.now() + 60000, explanation: '每分钟检查已有快照；读数过期无法判断；不刷新上游' });
        }
        assert.match(body.commandId, /^[a-f\d-]{36}$/i);
        if (s5CommandReceipts.has(body.commandId)) return reply(s5CommandReceipts.get(body.commandId));
        if (body.action === 'create' || body.action === 'edit') {
          assert.equal(body.proof, 's5-proof:' + s5PreviewCount + ':' + JSON.stringify(body.draft));
          assert.equal(body.draft.rule.sourceId, 's5-stable-account');
          if (body.action === 'edit') { assert.ok(current); assert.equal(body.revision, current.revision); }
          const item = { ...body.draft, id: current?.id ?? 's5-watch-1', dotId: 'dot_1', revision: (current?.revision ?? 0) + 1,
            status: current?.status ?? 'active', source: '已有本地合成额度上报', lastCheckAt: Date.now(), nextCheckAt: Date.now() + 60000,
            gap: { from: Date.now() - 600000, to: Date.now() - 300000, reason: '合成离线缺口' }, explanation: '已有快照低于阈值；不主动刷新',
            notice: current?.notice ?? { id: 's5-notice-1', text: '低余额合成提醒', at: Date.now(), read: false } };
          s5Watches.set(item.id, item);
        } else {
          assert.ok(current); assert.equal(body.revision, current.revision); current.revision++;
          if (body.action === 'read') current.notice.read = true;
          else if (body.action === 'delete') s5Watches.delete(body.id);
          else { assert.ok(['pause', 'resume'].includes(body.action)); current.status = { pause: 'paused', resume: 'active' }[body.action]; }
        }
        s5WatchActions.push(body.action);
        const value = { enabled: true, items: [...s5Watches.values()] };
        s5CommandReceipts.set(body.commandId, structuredClone(value));
        if (body.action === 'create' && s5MissingReceipt) {
          s5MissingReceipt = false;
          return res.writeHead(503, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { code: 'busy', message: '合成回执中断' } }));
        }
        return reply(value);
      }).catch(result.reject); return;
    }
  }
  if (path.startsWith('/api/v1/dots/dot_1/experiences')) {
    const reply = value => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (req.method === 'GET') return reply({ enabled: true, items: [...s5Experiences.values()] });
    if (req.method === 'POST') {
      json(req).then(body => {
        assert.deepEqual(body.address, { sessionId: 'dss_1', contextGeneration: 1 });
        if (path.endsWith('/preview')) {
          assert.equal(body.commandId, undefined); assert.equal(body.sourceText, '以后这个项目只跑离线测试');
          if (body.previousId) { const old = s5Experiences.get(body.previousId); assert.ok(old); old.state = 'invalidated'; old.version++; old.title = old.body = old.source.text = old.source.label = ''; }
          const item = { id: 's5-experience-' + (++s5ExperienceCount), version: 1, state: 'preview', title: body.title, body: body.body, scope: body.scope,
            scopeLabel: body.scope.kind === 'project' ? '同名项目 · ' + body.scope.projectId : '当前会话',
            source: { id: 's5-source-' + s5ExperienceCount, version: 1, text: body.sourceText, label: '本会话本人直接提交' },
            expiresAt: Date.now() + 600000, createdAt: Date.now(), updatedAt: Date.now(), notice: '经验只影响建议，不能授予执行权限', currentRestriction: '本轮只跑离线测试' };
          s5Experiences.set(item.id, item); s5ExperienceActions.push('preview'); return reply(item);
        }
        assert.match(body.commandId, /^[a-f\d-]{36}$/i);
        if (s5CommandReceipts.has(body.commandId)) return reply(s5CommandReceipts.get(body.commandId));
        if (path.includes('/sources/')) {
          const item = [...s5Experiences.values()].find(item => path.includes('/sources/' + item.source.id + '/delete'));
          assert.ok(item); assert.equal(body.version, item.source.version);
          item.state = 'invalidated'; item.version++; item.title = item.body = item.source.text = ''; item.source.label = '来源已不可用'; item.source.version++;
          s5ExperienceActions.push('source_delete'); const value = { id: item.source.id, version: item.source.version, state: 'deleted' };
          s5CommandReceipts.set(body.commandId, value); return reply(value);
        }
        const id = decodeURIComponent(path.split('/').at(-2));
        const item = s5Experiences.get(id); assert.ok(item); assert.equal(body.version, item.version);
        assert.ok(['save', 'reject', 'revoke'].includes(body.action));
        item.state = { save: 'saved', reject: 'rejected', revoke: 'revoked' }[body.action]; item.version++; item.updatedAt = Date.now();
        s5ExperienceActions.push(body.action); s5CommandReceipts.set(body.commandId, structuredClone(item)); return reply(item);
      }).catch(result.reject); return;
    }
  }
  if (req.method === "POST" && path === "/api/v1/dots/dot_2/plans") {
    json(req).then(body => {
      assert.equal(body.action, "list", "cross Dot continuation must not create or approve a plan");
      assert.equal(body.sessionId, "dss_2");
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ plans: [] }));
    }).catch(result.reject);
    return;
  }
  if (req.method === "POST" && path === "/api/v1/requests/req_activity/respond") {
    json(req).then(body => {
      assert.match(body.commandId, /^[a-f\d-]{36}$/i);
      if (activityRequestGone) return res.writeHead(409, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { code: "conflict", message: "原决定已处理" } }));
      assert.equal(body.optionId, "accept");
      activityResponses.push(body); activityRequestGone = true;
      const item = activityItems.find(item => item.id === "req_activity");
      Object.assign(item, { status: "answered", bucket: "done", next: "本人已批准原决定" });
      const update = { sequence: ++smokeSequence, body: { type: "request.updated", payload: { ...activityRequest, status: "answered", answeredAt: activityAt, answeredBy: "user", response: { optionId: "accept" } } } };
      for (const stream of events) stream.write("event: event\ndata: " + JSON.stringify(update) + "\n\n");
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ commandId: body.commandId, sequence: smokeSequence }));
    }).catch(result.reject);
    return;
  }
  if (req.method === "POST" && (path === "/api/v1/activity/query" || path === "/api/v1/activity/resolve")) {
    json(req).then(body => {
      assert.ok(!("commandId" in body), "activity projection must never submit a command");
      const reply = value => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(value));
      if (path.endsWith("/resolve")) {
        assert.deepEqual(Object.keys(body).filter(key => !["all", "dotId", "kind", "id"].includes(key)), []);
        activityResolves.push(body);
        const item = activityItems.find(item => item.kind === body.kind && item.id === body.id &&
          (!body.dotId || body.all || item.dotId === body.dotId || body.dotId === "dot_1" && item.id === "activity-cross-dot"));
        assert.ok(item, "unknown or out-of-scope synthetic activity");
        return reply({ item });
      }
      activityQueries.push(body);
      if (body.q === "S7 万单无结果") {
        assert.equal(s7SearchRows.filter(title => title.includes(body.q)).length, 0);
        const empty = () => reply({ items: [], counts: { attention: 0, running: 0, watching: 0, done: 0 }, nextCursor: null, checkedAt: activityAt, sequence: smokeSequence });
        if (!s7GoalStops) { s7HeldSearches.push(empty); return; }
        return empty();
      }
      assert.ok(!body.q || body.q.length <= 180, "activity query exceeds the shared search limit");
      const scoped = activityItems.filter(item => (!body.dotId || body.all || item.dotId === body.dotId || item.id === "activity-cross-dot") &&
        (!body.q || [item.title, item.snippet, item.id].some(text => text?.includes(body.q))));
      const counts = Object.fromEntries(["attention", "running", "watching", "done"].map(bucket => [bucket, scoped.filter(item => item.bucket === bucket).length]));
      const matches = scoped.filter(item => !body.bucket || body.bucket === "all" || item.bucket === body.bucket);
      const start = body.cursor ? 40 : 0;
      const limit = body.limit ?? 40;
      // A list snapshot is deliberately old: detail and continuation must use the resolved revision.
      return reply({ items: matches.slice(start, start + limit).map(item => item.id === "activity-cross-dot" ? { ...item, revision: 1 } : item),
        counts, nextCursor: start + limit < matches.length ? "activity-page-2" : null, checkedAt: activityAt, sequence: 12 });
    }).catch(result.reject);
    return;
  }
  if (req.method === "POST" && path === "/api/v1/dots/dot_1/plans") {
    json(req).then(body => {
      assert.equal(body.sessionId, "dss_1");
      assert.equal(typeof body.contextGeneration, "number");
      const reply = value => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(value));
      if (body.action === 'list') {
        assert.deepEqual(Object.keys(body).sort(), ['action', 'contextGeneration', 'sessionId']);
        planReads++; return reply({ plans: [...planStore.values()] });
      }
      if (body.action === 'preview') {
        assert.equal(typeof body.requestId, 'string'); assert.ok(body.requestId.length > 20);
        assert.equal(typeof body.text, 'string');
        if (planPreviews.has(body.requestId)) { const old = planPreviews.get(body.requestId); assert.equal(old.text, body.text); return reply(old); }
        const title = body.text.includes('建议采纳') ? '模型建议检查' : body.text.includes('然后核对文档') ? '分组核准第一项' : body.text.includes('仅保存') ? '仅保存检查' : body.text.includes('放弃') ? '放弃检查' : body.text.includes('部分批准') ? '部分批准第一项' : body.text.includes('同名') ? '同名项目澄清' : body.text.includes('资格拒绝') ? '资格拒绝检查' : body.text.includes('丢失批准') ? '丢失批准回执' : '单项一次确认';
        if (title === '模型建议检查') {
          assert.equal(body.suggestionId, dialogueBodies.find(x => x.text === "那就按你说的改吧")?.requestId);
          assert.equal(body.text, "只读检查建议采纳，禁止写入或发布");
          assert.equal(body.reference, undefined);
        }
        const first = syntheticPlanItem(title, body.text.includes('同名'));
        if (title === '资格拒绝检查') first.issues = ['合成隔离条件不满足，不允许自动更换执行器'];
        const value = { id: 'plan-' + (planStore.size + 1), version: 'v1', state: 'preview', text: body.text,
          sourceLabel: body.suggestionId ? '那就按你说的改吧' : '合成本会话中的明确输入', decisions: ['仅检查导出原因'], restrictions: ['禁止写入文件', '禁止发布'],
          items: body.text.includes('然后核对文档') ? [first, { ...syntheticPlanItem('等待验收的第二项'), dependsOn: [0] }] : body.text.includes('部分批准') ? [first, syntheticPlanItem('部分批准剩余项')] : [first], expires: Date.now() + 86400000, approveUntil: Date.now() + 3600000 };
        planStore.set(value.id, value); planPreviews.set(body.requestId, value); return reply(value);
      }
      const current = planStore.get(body.id);
      assert.ok(current, 'unknown synthetic plan'); assert.equal(body.version, current.version);
      planActions.push({ id: body.id, action: body.action, selected: body.selected });
      let next = structuredClone(current);
      next.version = 'v' + (Number(current.version.slice(1)) + 1);
      if (body.action === 'edit') {
        assert.deepEqual(Object.keys(body).sort(), ['action', 'contextGeneration', 'id', 'items', 'sessionId', 'version']);
        assert.equal(body.items.length, current.items.length);
        next.items = body.items.map((item, index) => {
          assert.deepEqual(Object.keys(item).sort(), ['budgetUsd', 'criterion', 'description', 'dotId', 'projectId', 'runtimeId', 'title', 'workspaceId']);
          assert.equal(current.items[index].attempt, undefined, 'approved item must not be edited');
          assert.equal(item.projectId, 'project-a');
          return { ...syntheticPlanItem(item.title), ...item, workspaceId: item.workspaceId ?? 'workspace-a', dotId: item.dotId ?? 'developer', runtimeId: item.runtimeId ?? 'runtime-a' };
        });
      } else if (body.action === 'save' || body.action === 'discard') {
        assert.deepEqual(Object.keys(body).sort(), ['action', 'contextGeneration', 'id', 'sessionId', 'version']);
        next.state = body.action === 'save' ? 'saved' : 'discarded';
      } else if (body.action === 'approve_group') {
        assert.deepEqual(Object.keys(body).sort(), ['action', 'contextGeneration', 'id', 'selected', 'sessionId', 'version']);
        assert.deepEqual(body.selected, [0, 1]);
        assert.deepEqual(next.items[1].dependsOn, [0]);
        for (const i of body.selected) {
          assert.ok(!next.items[i].attempt && !next.items[i].issues.length);
          next.items[i].attempt = { orderId: 'synthetic-order-' + (++planApprovals), agentId: 'synthetic-agent-' + planApprovals,
            goalId: 'synthetic-goal', state: i ? 'queued' : 'running', revision: 1, canPause: true, outcome: i ? 'waiting' : 'active' };
        }
        next.state = 'approved';
      } else {
        assert.equal(body.action, 'approve');
        assert.deepEqual(Object.keys(body).sort(), ['action', 'contextGeneration', 'id', 'selected', 'sessionId', 'version']);
        assert.equal(body.selected.length, 1, 'one business decision approves one check');
        const chosen = next.items[body.selected[0]];
        assert.ok(chosen && !chosen.attempt && !chosen.issues.length);
        chosen.attempt = { orderId: 'synthetic-order-' + (++planApprovals), agentId: 'synthetic-agent-' + planApprovals, state: 'running', revision: 1 };
        next.state = next.items.every(item => item.attempt) ? 'approved' : 'partial';
      }
      planStore.set(next.id, next);
      if (body.action === 'approve' && planMode === 'lost-approval') {
        planMode = 'normal'; return res.writeHead(503, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { code: 'unavailable', message: '合成响应丢失，执行结果请核实' } }));
      }
      return reply(next);
    }).catch(result.reject);
    return;
  }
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
  if (req.method === "POST" && path === "/api/v1/work-orders/wo_1/control") {
    json(req).then(body => {
      assert.equal(++pauses, 1);
      assert.equal(body.action, "pause");
      assert.equal(body.revision, 1);
      res.writeHead(200, {"Content-Type":"application/json"}).end(JSON.stringify({ commandId: body.commandId, sequence: 0, result: { revision: 2 } }));
    }).catch(result.reject);
    return;
  }
  if (req.method === "POST" && path === "/api/v1/goals/goal%3Awo_1/control") {
    json(req).then(body => {
      assert.equal(body.action, "pause"); assert.deepEqual(body.revisions, [{ workOrderId: "wo_1", revision: 1 }]);
      assert.ok(s7HeldSearches.length, "X11 stop must be accepted before long search completes");
      s7GoalStops++;
      order.managed.paused = true; order.managed.revision = 2;
      activityItems.push({ kind: "order", id: order.id, dotId: order.dotId, title: "S7 已暂停目标", bucket: "watching", status: order.status, orderId: order.id, revision: 2, next: "停止已受理，请核对在途回执", updatedAt: activityAt });
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ commandId: body.commandId, sequence: smokeSequence }));

    }).catch(result.reject); return;
  }
  if (req.method === "POST" && path === "/api/v1/config-changes/import") {
    json(req).then(body => {
      if (body.edit?.field === "watchdog.approvalRepeatMin") {
        assert.equal(body.action, "preview"); assert.equal(body.edit.value, 30); s7ConfigPreviews++;
        return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ id: "s7-reminder", digest: "s7-reminder", expires: Date.now() + 180000, label: "审批重复提醒间隔", field: body.edit.field, targetLabel: "全局设置", before: 15, after: 30, impact: "仅调整提醒频率，审批权限不变" }));
      }
      const step = configActions.length;
      assert.equal(body.action, ["preview", "apply", "restore", "apply"][step]);
      configActions.push(body.action);
      const id = step < 2 ? "draft" : "reverse";
      if (step === 0) assert.deepEqual(body.edit, { field: "defaultOrchestrationGuide", value: "禁止联网" });
      else assert.equal(body.id, step === 2 ? "draft" : id);
      if (body.action === "apply") assert.equal(body.passphrase, "synthetic-only");
      const reply = body.action === "apply" ? { id, digest: id, saved: true, commandId: "local-" + id, verified: true, canRestore: true } :
        { id, digest: id, expires: Date.now() + 180000, label: "默认指引", field: "defaultOrchestrationGuide", targetLabel: "全局设置",
          before: step === 0 ? null : "禁止联网", after: step === 0 ? "禁止联网" : null, impact: "合成示例" };
      res.writeHead(200, {"Content-Type":"application/json"}).end(JSON.stringify(reply));
    }).catch(result.reject);
    return;
  }
  if (req.method === "POST" && (path === "/api/v1/dots/dot_1/dialogue" || path.startsWith("/api/v1/dots/dot_1/dialogue/"))) {
    json(req).then(body=>{
      const current=reads.get("/dots/dot_1/dialogue");
      assert.equal(body.sessionId,"dss_1");
      assert.equal(typeof body.contextGeneration,"number");
      if(path.endsWith("/cancel")) {
        const item=current.items.find(item=>path.includes(encodeURIComponent(item.id)));
        assert.ok(item && item.state==="queued");item.state="cancelled";item.updatedAt=Date.now();
        if(!current.items.some(row=>row.state==="answered"))current.items.push({id:"11111111-1111-4111-8111-111111111111",text:"合成历史问题",state:"answered",answer:"可引用的合成回答",createdAt:Date.now(),updatedAt:Date.now()});
        return res.writeHead(200,{"Content-Type":"application/json"}).end(JSON.stringify(item));
      }
      assert.equal(body.confirmModel,true);assert.equal(body.modelRevision,dialogueModelRevision);assert.equal(typeof body.requestId,"string");
      assert.ok(["首次提醒和重复提醒有什么区别，半小时会太频繁吗？", "后台工作时审批提醒还能查看吗？", "帮我写一首诗", "那就按你说的改吧", "后者呢", "继续解释这条回复", "我希望全局同时工作的 Agent 上限变成 4 个"].includes(body.text));
      assert.ok(!body.reference || !body.contextIds?.length, "a reference excludes ordinary context");
      assert.ok(!body.contextIds || Array.isArray(body.contextIds) && body.contextIds.length <= 3);
      for (const id of body.contextIds ?? []) assert.ok(current.items.some(row => row.id === id && row.state === "answered" && row.answer && !row.reference));
      dialogueBodies.push(structuredClone(body));
      const item={id:body.requestId,text:body.text,...(body.reference ? { reference:body.reference } : {}),...(body.contextIds?.length ? {contextIds:body.contextIds} : {}),state:body.text === "帮我写一首诗" ? "queued" : "answered",createdAt:Date.now(),updatedAt:Date.now()};
      if (body.text === "那就按你说的改吧") Object.assign(item, { answer:"可以先核对建议采纳方案，执行前仍需单独批准。", suggestion:{kind:"proposal",draft:"只读检查建议采纳，禁止写入或发布"} });
      if (body.text === "后者呢") Object.assign(item, { answer:"请说明你要比较的具体方案。", suggestion:{kind:"clarify"} });
      if (body.text === "继续解释这条回复") Object.assign(item, { answer:"引用材料的合成说明，仅使用你明确引用的材料。" });
      if (body.text === "我希望全局同时工作的 Agent 上限变成 4 个") Object.assign(item, { answer:"可以先核对全局智能体并发 4 的差异，尚未修改设置。", suggestion:{kind:"config_edit",edit:{field:"maxConcurrentAgents",value:4}} });
      if (body.text === "首次提醒和重复提醒有什么区别，半小时会太频繁吗？") Object.assign(item, { answer: "合成提醒间隔解释：半小时是频率建议，不会修改设置。" });
      if (body.text === "后台工作时审批提醒还能查看吗？") Object.assign(item, { answer: "合成后台问答仍可用，已有工作不因此改变。" });
      current.items.push(item);
      res.writeHead(200,{"Content-Type":"application/json"}).end(JSON.stringify(item));
    }).catch(result.reject);return;
  }
  res.setHeader("Cache-Control", s6?.cacheControl(path) ?? "no-store");
  res.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:");
  if (path === "/smoke/result" && req.method === "POST") {
    json(req).then(data => { res.end(); result.resolve(data); }, result.reject);
    return;
  }
  if (req.method === "GET") {
    if (path === "/smoke/check") { console.log("checked", new URL(req.url,"http://127.0.0.1").searchParams.get("label")); return res.end(); }
    if (path === "/smoke/observations") return res.writeHead(200,{"Content-Type":"application/json"}).end(JSON.stringify({taskListReads,dialogueReads,pauses,config:configActions.join(","),planReads,planApprovals,planPreviews:planPreviews.size,dialogueBodies,planActions:planActions.map(action=>action.action),activityQueries,activityResolves,activityResponses,s7ConfigPreviews,s7GoalStops,quotaActions:quotaActions.length,s5WatchActions,s5ExperienceActions,s5PreviewCount}));
    if (path === '/smoke/s5-projects') { reads.get('/dots/dot_1/dialogue').experienceProjects = s5Projects; return res.end(); }
    if (path === '/smoke/s5-disconnect') { s5Disconnected = true; for (const stream of events) stream.end(); return res.end(); }
    if (path === '/smoke/s5-reconnect') { s5Disconnected = false; return res.end(); }
    if (path === "/smoke/bill-hold") { holdDialogue = true; return res.end(); }
    if (path === "/smoke/bill-release") {
      holdDialogue = false;
      const pending = heldReads.splice(0);
      for (const done of pending) done();
      return res.end(String(pending.length));
    }
    if (path === "/smoke/intent-context") {
      const current = reads.get("/dots/dot_1/dialogue"), at = Date.now();
      current.items.push(...[
        {id:"22222222-2222-4222-8222-222222222222",text:"第一个普通方案",answer:"第一个合成方案"},
        {id:"33333333-3333-4333-8333-333333333333",text:"第二个普通方案",answer:"第二个合成方案"},
        {id:"44444444-4444-4444-8444-444444444444",text:"第三个普通方案",answer:"第三个合成方案"},
        {id:"55555555-5555-4555-8555-555555555555",text:"明确引用的历史问题",answer:"不得夹带的引用回答",reference:{kind:"reply",id:"11111111-1111-4111-8111-111111111111"}},
      ].map((item,index)=>({...item,state:"answered",createdAt:at+index,updatedAt:at+index})));
      return res.end();
    }
    if (path === "/smoke/s7-release-search") {
      assert.ok(s7GoalStops && s7HeldSearches.length);
      for (const done of s7HeldSearches.splice(0)) done();
      return res.end();
    }
    if (path === "/smoke/s7-reset-fixture") {
      // The legacy task editor exercises the original unpaused fixture.
      order.managed.paused = false; order.managed.revision = 1;
      const update = { sequence: ++smokeSequence, body: { type: "work_order.updated", payload: order } };
      for (const stream of events) stream.write("event: event\ndata: " + JSON.stringify(update) + "\n\n");
      return res.end();
    }
    if (path === "/smoke/s7-burst") {
      for (let index = 0; index < 25; index++) {
        const update = { sequence: ++smokeSequence, body: { type: "work_order.updated", payload: order } };
        for (const stream of events) stream.write("event: event\ndata: " + JSON.stringify(update) + "\n\n");
      }
      return res.end();
    }
    if (path === "/smoke/activity-request-gone") { activityRequestGone = true; return res.end(); }
    if (path === '/smoke/plan-mode') { planMode = new URL(req.url, 'http://127.0.0.1').searchParams.get('mode') ?? 'normal'; return res.end(); }
    if (path === "/smoke/ordinary-mode") { ordinaryScenario=new URL(req.url,"http://127.0.0.1").searchParams.get("mode") ?? "normal";return res.end(); }
    if (path === "/smoke") return res.writeHead(200, { "Content-Type": "text/html" }).end(
      '<!doctype html><iframe width="1100" height="800"></iframe><script src="/smoke.js"></script>');
    if (path === "/smoke.js") return res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" }).end(s6?.browserScript ?? "(" + smoke + ")()");
    if (path === "/smoke/quota-update") {
      assert.equal(quotaActions.length, 0);
      assert.ok(events.size);
      quota.items[0].windows[0].remaining = 59;
      quota.items[0].windows[1].remaining = 81;
      const update = { sequence: ++smokeSequence, body: { type: "account.updated", payload: { id: "acc:codex" } } };
      for (const stream of events) stream.write("event: event\ndata: " + JSON.stringify(update) + "\n\n");
      return res.end();
    }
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
      return res.writeHead(200, { "Content-Type": file.type + "; charset=utf-8" }).end(s6 && path === "/" ? s6.inject(file.data) : file.data);
    }
    if (path.startsWith("/api/v1/")) {
      const key = path.slice("/api/v1".length);
      if (key === "/events") {
        if (s5Disconnected) return res.writeHead(503).end();
        events.add(res);
        res.once("close", () => events.delete(res));
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write('event: synchronized\ndata: {"sequence":0}\n\n');
        return;
      }
      if (!paired && key === "/system") return res.writeHead(401).end();
      if (key === "/requests") return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(page(...(activityRequestGone ? [] : [activityRequest]))));
      if (key === "/quotas" && new URL(req.url, "http://127.0.0.1").searchParams.get("dotId") === "dot_2") return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ...quota, currentId: quota.items[0].id }));
      if (key === "/quotas" && new URL(req.url, "http://127.0.0.1").searchParams.get("dotId") === "dot_1") {
        return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ...quota, currentId: quota.items[0].id }));
      }
      if (key === "/dots/dot_1/dialogue") {
        dialogueReads++;
        if (holdDialogue) {
          heldReads.push(() => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(reads.get(key))));
          return;
        }
      }
      if (key === "/work-orders") {
        taskListReads++;
        if(ordinaryScenario === "unavailable")return res.writeHead(503,{"Content-Type":"application/json"}).end(JSON.stringify({error:{code:"unavailable",message:"合成任务列表故障"}}));
        if(ordinaryScenario === "none")return res.writeHead(200,{"Content-Type":"application/json"}).end(JSON.stringify({items:[],total:0,nextCursor:null}));
        const params = new URL(req.url, "http://127.0.0.1").searchParams;
        if (params.get("view") === "summary" && params.get("purpose") === "composer") {
          if (ordinaryScenario === "single") return res.writeHead(200, {"Content-Type":"application/json"}).end(JSON.stringify({
            items: board.slice(0,2).map((item,i) => ({ ...item, status: i ? "completed" : "working",
              managed: { goalId: "goal:" + item.id, goalTitle: "离线核对", revision: 1 }, inboxGroup: null })),
            total: 2, nextCursor: null,
          }));
          if(ordinaryScenario === "many")return res.writeHead(200,{"Content-Type":"application/json"}).end(JSON.stringify({items:board.slice(0,2).map(item=>({...item,managed:{goalId:"goal:"+item.id,goalTitle:"离线核对",revision:1},inboxGroup:null})),total:2,nextCursor:null}));
          const matches = board.filter(item => item.title.includes(params.get("q") || ""));
          const start = params.get("cursor") === "next" ? 40 : 0;
          const items = matches.slice(start, start + 40).map(item => ({ ...item,
            managed: { goalId: "goal:" + item.id, goalTitle: "离线核对", revision: 1 }, inboxGroup: null }));
          return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
            items, total: matches.length, nextCursor: start + 40 < matches.length ? "next" : null,
          }));
        }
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
  "--headless", "--disable-gpu", "--disable-popup-blocking", "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows", "--no-first-run", "--disable-background-networking", "--disable-sync",
  "--disable-extensions", "--disable-component-update", "--no-proxy-server", "--user-data-dir=" + profile,
  "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "http://127.0.0.1:" + server.address().port + "/smoke",
], { stdio: "ignore" });
chrome.once("error", result.reject);
chrome.once("exit", code => result.reject(new Error("Chrome exited early: " + code)));
const timeout = setTimeout(() => result.reject(new Error("Browser timed out")), s6 ? 1_800_000 : 60_000);
try {
  const verdict = await result.promise;
  if (s6) {
    const digest = createHash("sha256");
    for (const [path, file] of [...assets].sort(([a], [b]) => a.localeCompare(b))) digest.update(path).update(file.data);
    Object.assign(verdict, { label: process.env.OPENDOTS_S6_LABEL ?? null, node: process.version, distSha256: digest.digest("hex") });
  }
  if (s6 && process.env.OPENDOTS_S6_OUTPUT) writeFileSync(process.env.OPENDOTS_S6_OUTPUT, JSON.stringify(verdict, null, 2) + "\n");
  assert.ok(!verdict.error, JSON.stringify(verdict));
  if (s6) {
    console.log("PASS S6 browser", JSON.stringify({ samples: verdict.samples, groups: verdict.groups, output: process.env.OPENDOTS_S6_OUTPUT ?? null }));
  } else {
  assert.ok(missing);
  assert.equal(activityResponses.length, 1, "S7 A28 one original decision across browsers");
  assert.equal(s7ConfigPreviews, 1, "S7 X01 declined reminder preview never applied");
  assert.equal(s7GoalStops, 1, "S7 X11 whole-goal stop accepted during pending search");
  assert.equal(quotaActions.length, 4, "only three explicit refreshes and one audited settings change");
  assert.equal(planApprovals, 5, 'three individual checks plus one grouped pair');
  assert.ok(planReads > 1, 'plans must reload from structured records');
  assert.ok(activityResolves.filter(item => item.id === "activity-cross-dot").length >= 4,
    "cross Dot detail, action and each locator entry must independently revalidate");
  assert.ok(activityResolves.some(item => item.id === "activity-cross-dot" && item.dotId === "dot_2"),
    "continuation must revalidate in the owner Dot scope");
  assert.ok(activityResolves.filter(item => item.id === "req_activity").length >= 2,
    "original approvals must be reloaded on every detail entry");
  assert.deepEqual(planActions.map(action => action.action), ['save', 'discard', 'approve', 'approve', 'edit', 'approve', 'approve_group']);
  assert.deepEqual(s5WatchActions, ['create', 'pause', 'resume', 'read', 'edit', 'delete']);
  assert.deepEqual(s5ExperienceActions.filter(action => action !== 'preview'), ['save', 'revoke', 'source_delete']);
  assert.ok(s5PreviewCount >= 4, 'S5 manual edits require re-preview');
  const initial = [...new Set(verdict.initial)];
  const bytes = initial.map(path => assets.get(path).data);
  const sum = files => files.reduce((n, file) => n + file.length, 0);
  assert.ok(sum(bytes) > 0 && sum(bytes) < 1_460_550);
  console.log("PASS dist", JSON.stringify({ ...verdict, initial, bytes: sum(bytes), gzip: sum(bytes.map(b => gzipSync(b))), missing }));
  }
} finally {
  clearTimeout(timeout);
  s6?.close();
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
