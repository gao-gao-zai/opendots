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

it("C60 私网页回看先读有效版本，保留未提交草稿，延长需核对时间而不提交模型请求", async () => {
  const f = fixture();
  await f.el("chatHistory").onclick!();
  expect(f.api.mock.calls.map(call => call[1].action)).toEqual(["read", "history"]);
  expect(f.api.mock.calls[1]![1]).toMatchObject({ ticket: "ticket", version: "first" });
  expect(f.el("chatReply").textContent).toMatch(/一问[\s\S]*一答[\s\S]*二问[\s\S]*二答/);
  expect(f.el("chatInput").value).toBe("尚未提交的草稿");
  await f.el("chatExtend").onclick!();
  expect(f.confirm).toHaveBeenCalledOnce();
  expect(f.confirm.mock.calls[0]![0]).toContain("其他端副本不会自动延长");
  expect(f.api.mock.calls.at(-1)![1]).toMatchObject({ action: "extend", version: "first", confirmed: true });
  expect(f.send).not.toHaveBeenCalled();
  expect(f.controller).not.toMatch(/localStorage|sessionStorage/);
});

it("C60 私网页接收先预览元数据再确认并绑定源版本，码不进入草稿或问答正文", async () => {
  const f = fixture();
  f.el("chatCode").value = "odchat-private";
  await f.el("chatTake").onclick!();
  expect(f.api.mock.calls.map(call => call[1].action)).toEqual(["inspect", "take"]);
  expect(f.confirm.mock.calls[0]![0]).toContain("接收当前 2 轮");
  expect(f.confirm.mock.calls[0]![0]).not.toContain("odchat-private");
  expect(f.api.mock.calls[1]![1]).toMatchObject({ action: "take", code: "odchat-private", version: "offer", confirmed: true });
  expect(f.el("chatCode").value).toBe("");
  expect(f.el("chatInput").value).toBe("尚未提交的草稿");
  expect(f.el("chatReply").textContent).not.toContain("odchat-private");
  expect(f.send).not.toHaveBeenCalled();
});

it("C60 同 Dot 清空或换端后迟到读取不能重新显示，保留时限到达会清除本页临时回答", async () => {
  const f = fixture();
  let release!: (value: Record<string, unknown>) => void;
  f.api.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const pending = f.manage("read");
  f.el("chatDot").onchange!();
  release({ window: f.state });
  await pending;
  expect(f.el("chatReply").textContent).toBe("");
  expect(f.el("chatMode").value).toBe("once");
  f.el("chatInput").value = "继续编辑的草稿";
  await f.manage("read");
  expect(f.el("chatReply").textContent).toContain("二答");
  f.timers.at(-1)!();
  expect(f.el("chatReply").textContent).toBe("");
  expect(f.el("chatMode").value).toBe("once");
  expect(f.el("chatInput").value).toBe("继续编辑的草稿");
  expect(f.el("chatNotice").textContent).toContain("已到期");
  expect(f.send).not.toHaveBeenCalled();
});

it("C60 交接预览等待期间改变粘贴码，不会确认或接收旧码", async () => {
  const f = fixture();
  let release!: (value: Record<string, unknown>) => void;
  f.api.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  f.el("chatCode").value = "first-code";
  const pending = f.manage("take");
  f.el("chatCode").value = "other-code";
  release({ window: null, offer: { version: "first", turns: 2, expires: f.state.expires } });
  await pending;
  expect(f.api).toHaveBeenCalledOnce();
  expect(f.confirm).not.toHaveBeenCalled();
  expect(f.el("chatCode").value).toBe("other-code");
});
