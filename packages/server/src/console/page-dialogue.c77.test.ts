// SPDX-License-Identifier: GPL-3.0-or-later
// Execute only the shipped dialogue controller in a VM with inert DOM/API doubles.
import { createContext, Script } from "node:vm";
import { expect, it, vi } from "vitest";
import { JS } from "./page.ts";

function fixture() {
  type Control = { value: string; textContent: string; selectedOptions: { textContent: string }[];
    onclick?: () => unknown; onchange?: () => void };
  const controls = new Map<string, Control>();
  const el = (id: string): Control => {
    let control = controls.get(id);
    if (!control) { control = { value: "", textContent: "", selectedOptions: [{ textContent: "已授权 Dot" }] }; controls.set(id, control); }
    return control;
  };
  const state = { version: "first", expires: Date.now() + 15 * 60_000,
    extensionExpires: Date.now() + 30 * 60_000, turns: 2, latest: { question: "二问", answer: "二答" } };
  const api = vi.fn(async (_path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    if (body.action === "inspect") return { window: null, offer: { version: "offer", turns: 2, expires: state.expires } };
    if (body.action === "history") return { window: state, history: [{ question: "一问", answer: "一答" }, state.latest] };
    return { window: state };
  });
  const timers: (() => void)[] = [], confirm = vi.fn((_detail: string) => true), send = vi.fn();
  const context = createContext({ el, text: (id: string, value: string) => { el(id).textContent = value; },
    api, confirm, send, setNotice: (value: string) => { el("notice").textContent = value; },
    deviceId: "device", busy: false, online: true, guard: (fn: () => unknown) => fn,
    setTimeout: (fn: () => void) => timers.push(fn), clearTimeout: () => {}, Date });
  el("chatDot").value = "ticket"; el("chatInput").value = "尚未提交的草稿";
  el("chatStyle").value = "brief"; el("chatMode").value = "once";
  const start = JS.indexOf('let chatVersion=""'), end = JS.indexOf('el("plan").onclick=guard', start);
  expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
  const controller = JS.slice(start, end);
  new Script(controller).runInContext(context);
  const manage = (action: string) => (context.chatWindow as (action: string) => Promise<void>)(action);
  return { el, api, state, timers, confirm, send, manage, controller };
}

it("C77 实际私网页分别保留一次性复制与双向链接入口，链接签发须明确确认和当前版本", async () => {
  const f = fixture();
  await f.el("chatLink").onclick!();
  expect(f.api.mock.calls.map(call => call[1].action)).toEqual(["read", "link"]);
  expect(f.api.mock.calls.at(-1)![1]).toMatchObject({ action: "link", version: "first", confirmed: true });
  expect(f.confirm.mock.calls[0]![0]).toMatch(/双向接续[\s\S]*本人端[\s\S]*费用[\s\S]*撤回双方[\s\S]*重启/);
  expect(f.send).not.toHaveBeenCalled();
  await f.el("chatShare").onclick!();
  expect(f.confirm.mock.calls.at(-1)![0]).toContain("一次性复制此刻");
  expect(f.confirm.mock.calls.at(-1)![0]).toContain("后续不共享");
  expect(f.api.mock.calls.at(-1)![1].action).toBe("share");
});

it("C77 实际私网页接续先仅预览元信息，拒绝确认不接收，允许后绑定预览版本", async () => {
  const f = fixture();
  f.api.mockImplementation(async (_path, body) => body.action === "inspect" ?
    { window: null, offer: { mode: "link", version: "linked-offer", turns: 2, expires: f.state.expires } } :
    { window: { ...f.state, linked: true } });
  f.el("chatCode").value = "odchat-code";
  f.confirm.mockReturnValueOnce(false);
  await f.el("chatTake").onclick!();
  expect(f.api.mock.calls.map(call => call[1].action)).toEqual(["inspect"]);
  expect(f.confirm.mock.calls[0]![0]).toMatch(/接收当前 2 轮[\s\S]*双向接续[\s\S]*费用/);
  expect(f.confirm.mock.calls[0]![0]).not.toMatch(/二问|二答|odchat-code/);
  expect(f.el("chatReply").textContent).toBe("");
  await f.el("chatTake").onclick!();
  expect(f.api.mock.calls.at(-1)![1]).toMatchObject({ action: "take", version: "linked-offer", confirmed: true });
  expect(f.el("chatNotice").textContent).toContain("双向接续");
  expect(f.el("chatCode").value).toBe("");
  expect(f.send).not.toHaveBeenCalled();
  expect(f.controller).not.toMatch(/localStorage|sessionStorage/);
});

it("C77 私网页每次追问重取双端最新版本后确认费用，未确认不调用模型", async () => {
  const f = fixture();
  f.api.mockImplementation(async () => ({ window: { ...f.state, version: "other-end-new", linked: true } }));
  await f.manage("read");
  f.confirm.mockReturnValueOnce(false);
  await f.el("chatSend").onclick!();
  expect(f.confirm.mock.calls[0]![0]).toMatch(/两端最新三轮[\s\S]*另一端[\s\S]*可能计费/);
  expect(f.send).not.toHaveBeenCalled();
  await f.el("chatSend").onclick!();
  expect(f.send).toHaveBeenCalledWith(expect.objectContaining({ op: "chat", context: "other-end-new", confirmed: true }));
  expect(f.api.mock.calls.map(call => call[1].action)).toEqual(["read", "read", "read"]);
});

it("C77 双端共同延长和删除有独立确认，撤权或到期不会从页面保留正文复活", async () => {
  const f = fixture();
  f.api.mockImplementation(async (_path, body) => ({ window: body.action === "clear" ? null : { ...f.state, linked: true } }));
  await f.el("chatExtend").onclick!();
  expect(f.confirm.mock.calls[0]![0]).toContain("共同延长双方");
  await f.el("chatForget").onclick!();
  expect(f.confirm.mock.calls.at(-1)![0]).toContain("撤回双向接续双方");
  expect(f.el("chatReply").textContent).toBe("");
  expect(f.el("chatMode").value).toBe("once");
  expect(f.send).not.toHaveBeenCalled();
});
