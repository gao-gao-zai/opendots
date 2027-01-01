// SPDX-License-Identifier: GPL-3.0-or-later
// Execute the shipped controller with inert DOM and transport doubles.
import { createContext, Script } from "node:vm";
import { expect, it, vi } from "vitest";
import { CSS, HTML, JS } from "./page.ts";

function fixture() {
  type Node = { value: string; textContent: string; hidden: boolean; dataset: Record<string, string>; children: Node[];
    onclick?: () => unknown; replaceChildren(): void; scrollIntoView(): void };
  const node = (): Node => ({ value: "", textContent: "", hidden: false, dataset: {}, children: [],
    replaceChildren() { this.children = []; }, scrollIntoView() {} });
  const controls = new Map<string, Node>(), saved = new Map<string, any>();
  const el = (id: string) => { if (!controls.has(id)) controls.set(id, node()); return controls.get(id)!; };
  const buttons: { label: string; action: () => unknown }[] = [];
  const api = vi.fn(async (_path: string, _body: any): Promise<any> => ({ state: "accepted" }));
  const notices = vi.fn(), sync = vi.fn(async () => {}), records: string[][] = [], timers: (() => void)[] = [];
  const context = createContext({ el, api, setNotice: notices, sync, busy: true, stopping: false, online: true,
    deviceId: "device", instance: "instance", stopRows: [], answerReading: false, answerTimer: undefined, answerEpoch: 0, answerGrant: "original-grant",
    ui: (_tag: string, value: string, parent: Node) => { const child = node(); child.textContent = value; parent.children.push(child); return child; },
    text: (id: string, value: string) => { el(id).textContent = value; },
    button: (_parent: Node, label: string, action: () => unknown) => buttons.push({ label, action }),
    guard: (fn: () => unknown) => fn, lock: vi.fn(), confirm: vi.fn(() => true), crypto: { randomUUID: () => "stop-command" },
    ids: () => [], record: (ids: string[]) => records.push(ids), discard: vi.fn(), pairing: vi.fn(), offline: vi.fn(),
    reference: (key: string) => saved.get(key), sessionStorage: { removeItem: (key: string) => saved.delete(key) },
    setTimeout: (fn: () => void) => timers.push(fn), clearTimeout: vi.fn(), rememberChatWindow: vi.fn(), Date,
    showThread: vi.fn(), topic: null, offset: 0, outcome: vi.fn(),
    clearChat: () => { el("chatReply").textContent = ""; } });
  const start = JS.indexOf("// Activity uses only"), end = JS.indexOf('let comparison=""', start);
  expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
  new Script(JS.slice(start, end)).runInContext(context);
  return { context, el, api, notices, sync, saved, records, timers, buttons };
}
function manualRecovery(f: ReturnType<typeof fixture>) {
  const start = JS.indexOf("function forgetAnswerReference("), end = JS.indexOf('el("create").onclick=guard', start);
  expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
  new Script(JS.slice(start, end)).runInContext(f.context);
  f.context.busy = false; f.context.ids = () => ["receipt"];
  f.el("chatDot").value = "ticket";
  f.saved.set("consoleAnswer", { id: "receipt", instance: "instance", device: "device", ticket: "ticket" });
}
const order = { id: "order", target: "target", revision: 3, code: "AAAABBBB", title: "合成检查", closed: false, paused: false };

it("S4 问答 busy 等待时仍能从 fieldset 外独立停止，载荷绑定原版本，断线不能提交", async () => {
  const f = fixture();
  f.context.stopRows = [order]; f.el("stopTarget").value = order.id;
  await f.el("stopNow").onclick!();
  expect(f.api).toHaveBeenCalledWith("/act", { id: "stop-command", action: { op: "pause", id: "order", revision: 3 } });
  expect(f.context.busy).toBe(true);
  expect(f.el("stopStatus").textContent).toMatch(/已受理[\s\S]*在途[\s\S]*待核实/);
  expect(HTML.indexOf('id="remoteControls"')).toBeLessThan(HTML.indexOf('id="console"'));
  expect(CSS).toContain("position:sticky"); expect(CSS).toContain("max-width:420px");
  f.context.online = false; await f.el("stopNow").onclick!();
  expect(f.api).toHaveBeenCalledTimes(1);
});

it("S4 停止回执丢失保持未知并保留原回执，不重复派发", async () => {
  const f = fixture(); f.context.stopRows = [order]; f.el("stopTarget").value = order.id;
  f.api.mockRejectedValueOnce(new Error("offline"));
  await f.el("stopNow").onclick!();
  expect(f.records).toEqual([["stop-command"]]);
  expect(f.el("stopStatus").textContent).toMatch(/未知[\s\S]*不能认定/);
  expect(f.context.discard).not.toHaveBeenCalled();
  expect(f.api).toHaveBeenCalledTimes(1);
});

it("S4 私网活动只使用已过滤结果，分类覆盖当前待办和待核实，原项点击重新核权", async () => {
  const f = fixture(); f.context.busy = false;
  (f.context.remoteActivity as Function)({ permissions: ["control"], inbox: [{ id: "order" }], orders: [order,
    { ...order, id: "done", code: "DONE0001", title: "完成", closed: true, activity: "done" },
    { ...order, id: "paused", code: "PAUSE001", title: "暂停", paused: true, activity: "watching" }] });
  expect(f.el("activityList").children.map(n => n.textContent)).toContain("需要你 · 1");
  expect(f.context.stopRows).toEqual([order]);
  f.api.mockResolvedValueOnce({ permissions: [], orders: [] });
  await f.buttons.find(b => b.label.includes("合成检查"))!.action();
  expect(f.api).toHaveBeenCalledWith("/orders", { offset: 0, query: "order", filter: "all", thread: { id: "order", target: "target", revision: 3 } });
  expect(f.notices).toHaveBeenCalledWith(expect.stringContaining("未自动改换对象"));
  expect(f.context.showThread).not.toHaveBeenCalled();
});

it("S4 刷新只依原设备与回执引用恢复整答，不再调用模型；旧设备引用清除", async () => {
  const f = fixture(); f.context.busy = false; f.el("chatDot").value = "ticket";
  f.saved.set("consoleAnswer", { id: "receipt", instance: "instance", device: "device", ticket: "ticket" });
  f.api.mockResolvedValueOnce({ state: "accepted", reply: "完整回答\n第二段", chatTicket: "ticket", answerExpires: Date.now() + 1000 });
  await (f.context.recoverAnswer as Function)();
  expect(f.api).toHaveBeenCalledWith("/receipt", { id: "receipt", recover: true });
  expect(f.el("chatReply").textContent).toBe("完整回答\n第二段");
  expect(f.api).toHaveBeenCalledTimes(1);
  f.timers[0]!(); expect(f.el("chatReply").textContent).toBe(""); expect(f.saved.size).toBe(0);
  f.saved.set("consoleAnswer", { id: "receipt", instance: "instance", device: "old-device" });
  await (f.context.recoverAnswer as Function)();
  expect(f.api).toHaveBeenCalledTimes(1); expect(f.saved.size).toBe(0);
});

it("S4 普通输入进入既有费用确认入口，已有草稿和临时上下文不会被覆盖", async () => {
  const controls = new Map<string, any>();
  const el = (id: string): any => {
    if (!controls.has(id)) controls.set(id, { id, value: "", hidden: false, childElementCount: 0,
      focus: vi.fn(), querySelector: () => ({ open: false }) });
    return controls.get(id);
  };
  const confirmEntry = vi.fn(async () => {}), previewNatural = vi.fn(async () => ({ kind: "answer" }));
  const context = createContext({ el, previewNatural, plainContext: null, topic: null, plainRequest: 0,
    deviceId: "device", online: true, busy: false, guard: (fn: () => unknown) => fn,
    text: vi.fn(), setNotice: vi.fn(), runLocalCommand: vi.fn() });
  const start = JS.indexOf('el("plainGo").onclick=guard'), end = JS.indexOf('el("search").oninput=', start);
  expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
  new Script(JS.slice(start, end)).runInContext(context);
  el("chatSend").onclick = confirmEntry; el("chatMode").value = "once";
  el("plainInput").value = "写一首诗";
  await el("plainGo").onclick();
  expect(confirmEntry).toHaveBeenCalledTimes(1); expect(el("chatInput").value).toBe("写一首诗");
  el("plainInput").value = "另一个问题";
  await el("plainGo").onclick();
  expect(confirmEntry).toHaveBeenCalledTimes(1); expect(el("chatInput").value).toBe("写一首诗");
  el("chatInput").value = ""; el("chatMode").value = "resume";
  await el("plainGo").onclick();
  expect(confirmEntry).toHaveBeenCalledTimes(1);
});

it("S4 离线清空后仍可核对原命令状态，但不得恢复已清除正文", async () => {
  const f = fixture(); manualRecovery(f);
  f.context.online = false;
  f.el("chatClear").onclick!();
  expect(f.saved.has("consoleAnswer")).toBe(false);
  expect(f.api).not.toHaveBeenCalled();
  f.context.online = true;
  f.api.mockResolvedValueOnce({ state: "accepted", reply: "旧回答", chatTicket: "ticket", answerExpires: Date.now() + 1000 });
  await f.el("check").onclick!();
  expect(f.api).toHaveBeenCalledWith("/receipt", { id: "receipt" });
  expect(f.context.outcome).toHaveBeenCalledWith(expect.objectContaining({ state: "accepted" }), "receipt");
  expect(f.el("chatReply").textContent).toBe("");
});

for (const change of ["clear", "grant", "device", "offline"] as const)
  it("S4 手动回执迟到时不得越过 " + change + " 后的当前状态重显正文", async () => {
    const f = fixture(); manualRecovery(f);
    let deliver!: (value: any) => void;
    f.api.mockReturnValueOnce(new Promise(resolve => { deliver = resolve; }));
    const pending = f.el("check").onclick!();
    expect(f.api).toHaveBeenCalledWith("/receipt", { id: "receipt", recover: true });
    if (change === "clear") f.el("chatClear").onclick!();
    else if (change === "grant") { f.context.answerEpoch++; f.context.answerGrant = "narrowed-grant"; }
    else if (change === "device") f.context.deviceId = "new-device";
    else f.context.online = false;
    deliver({ state: "accepted", reply: "迟到旧正文", chatTicket: "ticket", answerExpires: Date.now() + 1000 });
    await pending;
    expect(f.el("chatReply").textContent).toBe("");
  });

it("S4 直接回答与自动恢复共用失效检查，过期正文不闪现", () => {
  const f = fixture(); manualRecovery(f);
  const context = (f.context.answerContext as Function)("receipt");
  const result = { reply: "正文", chatTicket: "ticket", answerExpires: Date.now() + 1000 };
  expect((f.context.presentAnswer as Function)(result, context)).toBe(true);
  f.el("chatReply").textContent = "";
  f.context.answerEpoch++;
  expect((f.context.presentAnswer as Function)(result, context)).toBe(false);
  expect(f.el("chatReply").textContent).toBe("");
  const current = (f.context.answerContext as Function)("receipt");
  expect((f.context.presentAnswer as Function)({ ...result, answerExpires: Date.now() - 1 }, current)).toBe(false);
  expect(f.el("chatReply").textContent).toBe("");
});
