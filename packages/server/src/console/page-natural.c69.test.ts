// SPDX-License-Identifier: GPL-3.0-or-later
// Inert VM exercises the shipped controller; no real browser, services or model.
import { createContext, Script } from "node:vm";
import { expect, it, vi } from "vitest";
import { JS } from "./page.ts";

function fixture() {
  type Node = { textContent: string; value: string; hidden?: boolean; onclick?: () => unknown; oninput?: () => void; children: Node[]; replaceChildren(): void };
  const controls = new Map<string, Node>();
  const node = (text = ""): Node => ({ textContent: text, value: "", children: [], replaceChildren() { this.children.length = 0; } });
  const el = (id: string) => { if (!controls.has(id)) controls.set(id, node()); return controls.get(id)!; };
  const buttons: { label: string; run: () => unknown }[] = [];
  const send = vi.fn(async (_action: object) => {}), confirm = vi.fn(() => true);
  const api = vi.fn(async (path: string, _body: object): Promise<any> => path === "/orders" ? { orders: [{ ...row, paused: true, revision: 2 }] } : { kind: "query" });
  const context = createContext({ el, text: (id: string, value: string) => { el(id).textContent = value; },
    ui: (_tag: string, text: string, parent: Node) => { const child = node(text); parent.children.push(child); return child; },
    button: (_parent: Node, label: string, run: () => unknown) => buttons.push({ label, run }),
    api, send, confirm, deviceId: "device", plainRequest: 1, plainContext: null, topic: null, busy: false, online: true,
    clearPlain: () => {}, renderCommands: vi.fn(), guard: (fn: () => unknown) => fn, setNotice: vi.fn(), applyFilters: vi.fn() });
  const start = JS.indexOf("async function previewNatural("), end = JS.indexOf('el("search").oninput=', start);
  expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
  new Script(JS.slice(start, end)).runInContext(context);
  const show = (action: string, options: { selected?: string | null; paused?: boolean; canAmend?: boolean; more?: boolean } = {}) => {
    buttons.length = 0; context.plainRequest = 1; el("plainInput").value = action === "change" ? "把发布改成只打包" : "恢复本单";
    (context.showNatural as Function)({ kind: "operation", operation: { action, text: el("plainInput").value, whole: false, reason: "revision" },
      selected: options.selected === undefined ? row.id : options.selected, canCancel: true, message: "先核对",
      view: { permissions: ["control", "revise"], page: { more: !!options.more }, targets: [{ id: "target", label: "负责人 · 执行机", ready: true }],
        orders: [{ ...row, paused: options.paused ?? true, canAmend: options.canAmend ?? true }] } }, el("plainInput").value, "device", 1);
  };
  const click = (label: string) => { const found = buttons.find(button => button.label.includes(label)); expect(found, label).toBeDefined(); return found!.run(); };
  return { context, el, buttons, send, confirm, api, show, click };
}
const row = { id: "wo_one", code: "AABBCCDD", title: "本机检查", target: "target", revision: 1, status: "working", paused: true,
  ready: true, canAmend: true, description: "原要求", spent: 0, budget: 1, criteria: [{ status: "pending", title: "离线验证", evidence: "记录" }] };

it("a different private input never silently inherits the last previewed order", () => {
  const f = fixture();
  f.show("status");
  expect(f.context.plainContext).toMatchObject({ id: row.id });
  f.el("plainInput").value = "暂停当前任务";
  f.el("plainInput").oninput!();
  expect(f.context.plainContext).toBeNull();
  expect(f.send).not.toHaveBeenCalled();
});

it("C69 private candidate selection re-previews exact version and never executes on the first page", async () => {
  const f = fixture(); f.show("resume", { selected: null, more: true });
  expect(f.send).not.toHaveBeenCalled();
  await f.click("AABBCCDD");
  expect(f.api).toHaveBeenCalledWith("/intent", { preview: true, text: "恢复本单", current: { id: "wo_one", revision: 1, target: "target" }, chosen: true });
  expect(f.send).not.toHaveBeenCalled();
});

it("C70 private resume and cancel use existing control commands after individual confirmation", async () => {
  const f = fixture(); f.show("resume");
  expect(f.send).not.toHaveBeenCalled(); await f.click("确认恢复本项");
  expect(f.send).toHaveBeenLastCalledWith({ id: "wo_one", revision: 1, op: "resume" });
  f.show("cancel"); await f.click("确认取消本项");
  expect(f.send).toHaveBeenLastCalledWith({ id: "wo_one", revision: 1, op: "cancel" });
  expect(f.confirm).toHaveBeenCalledTimes(2);
});

it("C70 private correction pauses first, then saves only a separately confirmed rules-preserving amend", async () => {
  const f = fixture(); f.show("change", { paused: false, canAmend: false });
  await f.click("确认暂停原单");
  expect(f.send).toHaveBeenCalledWith({ id: "wo_one", revision: 1, op: "pause" });
  expect(f.send.mock.calls.some(([action]) => "op" in action && action.op === "amend")).toBe(false);
  f.show("change"); await f.click("确认保存要求修订");
  expect(f.send).toHaveBeenLastCalledWith({ id: "wo_one", revision: 1, op: "amend", description: "把发布改成只打包" });
  expect(f.send.mock.calls.some(([action]) => "op" in action && ["chat", "ask", "plan", "request"].includes(String(action.op)))).toBe(false);
});

it("C71 editing input, changing device, or clearing preview invalidates the old confirmation", async () => {
  const f = fixture(); f.show("resume"); f.el("plainInput").value = "另一要求"; await f.click("确认恢复本项");
  expect(f.send).not.toHaveBeenCalled();
  f.show("resume"); f.context.deviceId = "another"; await f.click("确认恢复本项");
  expect(f.send).not.toHaveBeenCalled();
  f.context.deviceId = "device"; f.show("resume"); f.context.plainRequest = 2; await f.click("确认恢复本项");
  expect(f.send).not.toHaveBeenCalled();
});
