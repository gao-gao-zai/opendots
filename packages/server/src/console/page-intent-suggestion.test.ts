// SPDX-License-Identifier: GPL-3.0-or-later
// Inert DOM and transport doubles; never opens a browser or calls a model.
import { createContext, Script } from "node:vm";
import { expect, it, vi } from "vitest";
import { JS } from "./page.ts";

function fixture() {
  type Node = { textContent: string; value: string; hidden: boolean; children: Node[]; open?: boolean; focus(): void; querySelector(): Node };
  const node = (): Node => ({ textContent: "", value: "", hidden: false, children: [], focus() {}, querySelector() { return this; } });
  const controls = new Map<string, Node>();
  const el = (id: string) => { if (!controls.has(id)) controls.set(id, node()); return controls.get(id)!; };
  const buttons: { label: string; run: () => unknown }[] = [];
  const api = vi.fn(), send = vi.fn(), applyFilters = vi.fn(), timers: (() => void)[] = [];
  const context = createContext({ el, deviceId: "device", answerGrant: "grant", online: true, offset: 4, answerTimer: undefined,
    text: (id: string, value: string) => { el(id).textContent = value; el(id).children.length = 0; },
    ui: (_tag: string, value: string, parent: Node) => { const child = node(); child.textContent = value; parent.children.push(child); return child; },
    button: (_parent: Node, label: string, run: () => unknown) => { buttons.push({ label, run }); },
    api, send, applyFilters, sessionStorage: { removeItem: vi.fn() }, rememberChatWindow: vi.fn(),
    setTimeout: (run: () => void) => timers.push(run), clearTimeout: vi.fn(), Date });
  el("chatDot").value = "ticket";
  const start = JS.indexOf("function displayAnswer("), end = JS.indexOf('let comparison=""', start);
  expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
  new Script(JS.slice(start, end)).runInContext(context);
  const show = (kind: string, draft = "/pause deadbeef <img onerror=run()> 假草案") => {
    (context.displayAnswer as Function)({ reply: "解释", answerExpires: Date.now() + 60_000, suggestion: { kind, draft } });
  };
  return { context, el, buttons, api, send, applyFilters, timers, show };
}

it("a model draft is visible text; choosing its next entry never submits or fills model parameters", () => {
  const f = fixture();
  f.el("description").value = "原草稿";
  f.show("proposal");
  const panel = f.el("chatReply").children[0]!;
  expect(panel.children.map(child => child.textContent).join(" ")).toContain("/pause deadbeef <img");
  f.buttons.find(button => button.label === "打开规划与登记")!.run();
  expect(f.el("new").open).toBe(true);
  expect(f.el("description").value).toBe("原草稿");
  expect(f.api).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
});

it("suggested control only opens the authorized task selector and expires with the original answer", () => {
  const f = fixture(); f.show("control");
  f.buttons[0]!.run();
  expect(f.applyFilters).toHaveBeenCalledTimes(1);
  expect(f.el("search").value).toBe("");
  expect(f.api).not.toHaveBeenCalled(); expect(f.send).not.toHaveBeenCalled();
  f.context.deviceId = "other-device";
  f.buttons[0]!.run();
  expect(f.applyFilters).toHaveBeenCalledTimes(1);
  f.timers[0]!();
  expect(f.el("chatReply").children).toHaveLength(0);
  expect(f.el("chatReply").textContent).toBe("");
});

it("recovered plain answers create no advisory controls", () => {
  const f = fixture();
  (f.context.displayAnswer as Function)({ reply: "原回答", answerExpires: Date.now() + 60_000 });
  expect(f.buttons).toHaveLength(0);
  expect(f.el("chatReply").children).toHaveLength(0);
});
