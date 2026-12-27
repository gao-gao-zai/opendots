// SPDX-License-Identifier: GPL-3.0-or-later
// Run the shipped browser command and natural-input controllers with inert DOM/API doubles.
import { createContext, Script } from "node:vm";
import { expect, it, vi } from "vitest";
import { HTML, JS } from "./page.ts";

function fixture() {
  type Node = { id: string; value: string; textContent: string; hidden: boolean; open: boolean;
    children: Node[]; attrs: Record<string, string>; tabIndex: number;
    onclick?: () => unknown; oninput?: () => void;
    replaceChildren(): void; setAttribute(name: string, value: string): void; removeAttribute(name: string): void;
    focus: ReturnType<typeof vi.fn>; scrollIntoView: ReturnType<typeof vi.fn>; querySelector(): Node };
  const controls = new Map<string, Node>();
  const node = (text = ""): Node => ({ id: "", value: "", textContent: text, hidden: false, open: false,
    children: [], attrs: {}, tabIndex: 0, replaceChildren() { this.children = []; },
    setAttribute(name, value) { this.attrs[name] = value; }, removeAttribute(name) { delete this.attrs[name]; },
    focus: vi.fn(), scrollIntoView: vi.fn(), querySelector() { return this; } });
  const el = (id: string) => { if (!controls.has(id)) { const n = node(); n.id = id; controls.set(id, n); } return controls.get(id)!; };
  const api = vi.fn(async (_path: string, _body: unknown) => ({ kind: "query" }));
  const send = vi.fn(), applyFilters = vi.fn(), savePreference = vi.fn(async () => {});
  const context: ReturnType<typeof createContext> = createContext({ el, text: (id: string, value: string) => { el(id).textContent = value; },
    ui: (_tag: string, text: string, parent: Node) => { const n = node(text); parent.children.push(n); return n; },
    api, send, applyFilters, savePreference, clearPlain: vi.fn(), setNotice: vi.fn(),
    guard: (fn: () => unknown) => fn, deviceId: "device", online: true, busy: false,
    plainRequest: 0, plainContext: null, topic: null, currentTarget: "",
    selectTarget: vi.fn((id: string) => { context.currentTarget = id; }),
  });
  el("privateChat").hidden = true;
  const start = JS.indexOf("let commandData=null"), end = JS.indexOf('el("search").oninput=', start);
  expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
  const controller = JS.slice(start, end);
  new Script(controller).runInContext(context);
  const data = { permissions: [] as string[], canPlan: false, page: { more: true, offset: 0 },
    orders: [{ code: "AABBCCDD", title: "导出核对" }],
    targets: [{ id: "abcdef0123456789", label: "专业 Dot · 开发机 · 项目 A", ready: true, selectable: true }] };
  const refresh = (value: typeof data | null = data) => (context.syncCommands as Function)(value);
  const input = (value: string) => { el("plainInput").value = value; el("plainInput").oninput!(); };
  const key = (key: string, more: Record<string, unknown> = {}) => {
    const event = { key, preventDefault: vi.fn(), ...more }; (context.commandKey as Function)(event); return event;
  };
  const click = async () => { await el("plainGo").onclick!(); };
  refresh();
  return { context, el, data, refresh, input, key, click, api, send, applyFilters, savePreference, controller };
}

it("S16 browser command search follows current permissions and removes revoked candidates", async () => {
  const f = fixture(); f.input("/");
  const labels = () => f.el("commandOptions").children.map(n => n.textContent).join(";");
  expect(labels()).toContain("/status"); expect(labels()).not.toMatch(/\/pause|\/inbox|\/new/);
  f.data.permissions = ["control", "inbox", "create"]; f.refresh();
  expect(labels()).toMatch(/\/pause[\s\S]*\/resume[\s\S]*\/cancel/);
  expect(labels()).toContain("/inbox"); expect(labels()).toContain("/new");
  f.data.permissions = []; f.refresh(); f.input("/pause AABBCCDD"); await f.click();
  expect(f.el("plainNotice").textContent).toContain("不可用");
  expect(f.applyFilters).not.toHaveBeenCalled(); expect(f.api).not.toHaveBeenCalled(); expect(f.send).not.toHaveBeenCalled();
  f.refresh(null); f.input("/");
  expect(f.el("commandOptions").hidden).toBe(true);
  expect(f.el("commandOptions").children).toHaveLength(0);
  expect(f.controller).not.toMatch(/localStorage|sessionStorage/);
});

it("S16 keyboard completion only fills, preserves IME and Shift+Tab, and keeps Escape dismissed on refresh", () => {
  const f = fixture(); f.input("/");
  expect(f.el("commandOptions").children[0]!.scrollIntoView).not.toHaveBeenCalled();
  expect(f.key("ArrowDown").preventDefault).toHaveBeenCalledOnce();
  expect(f.el("plainInput").attrs["aria-activedescendant"]).toBe("command-option-1");
  expect(f.key("Enter", { isComposing: true }).preventDefault).not.toHaveBeenCalled();
  expect(f.el("plainInput").value).toBe("/");
  expect(f.key("Tab", { shiftKey: true }).preventDefault).not.toHaveBeenCalled();
  f.key("Enter");
  expect(f.el("plainInput").value).toBe("/tasks ");
  expect(f.el("commandOptions").children[0]!.textContent).toContain("AABBCCDD");
  expect(f.applyFilters).not.toHaveBeenCalled(); expect(f.api).not.toHaveBeenCalled(); expect(f.send).not.toHaveBeenCalled();
  f.key("Escape"); f.refresh();
  expect(f.el("commandOptions").hidden).toBe(true);
  f.input("/sta"); f.key("Tab");
  expect(f.el("plainInput").value).toBe("/status ");
  expect(f.el("plainInput").attrs["aria-expanded"]).toBe("true");
});

it("S16 scoped parameter completion labels pagination, removes stale tasks, and searches only after an explicit click", async () => {
  const f = fixture(); f.input("/status ");
  expect(f.el("commandHint").textContent).toContain("不是完整范围");
  f.key("Enter");
  expect(f.el("plainInput").value).toBe("/status AABBCCDD");
  expect(f.applyFilters).not.toHaveBeenCalled();
  await f.click();
  expect(f.el("search").value).toBe("AABBCCDD"); expect(f.applyFilters).toHaveBeenCalledOnce();
  expect(f.api).not.toHaveBeenCalled(); expect(f.send).not.toHaveBeenCalled();
  f.data.orders = [{ code: "11223344", title: "新授权任务" }]; f.refresh(); f.input("/status ");
  expect(f.el("commandOptions").children.map(n => n.textContent).join()).not.toContain("AABBCCDD");
  f.data.permissions = ["control"]; f.refresh(); f.input("/pause 11223344"); await f.click();
  expect(f.el("plainNotice").textContent).toContain("尚未控制"); expect(f.send).not.toHaveBeenCalled();
});

it("S16 local or unknown slash commands never enter intent/model routes; ordinary text keeps its slash", async () => {
  const f = fixture();
  for (const value of ["/help", "/start", "/bind secret", "/sta", "/tmp/file", "/status AABBCCDD\n/pause AABBCCDD"]) {
    f.input(value); await f.click(); expect(f.el("plainInput").value).toBe(value);
  }
  expect(f.api).not.toHaveBeenCalled(); expect(f.send).not.toHaveBeenCalled();
  const ordinary = "解释 /status 的用途，不执行操作"; f.input(ordinary); await f.click();
  expect(f.api).toHaveBeenCalledOnce();
  expect(f.api).toHaveBeenCalledWith("/intent", { preview: true, text: ordinary });
  expect(f.el("plainInput").value).toBe(ordinary); expect(f.send).not.toHaveBeenCalled();
});

it("S16 target completion uses current unique identifiers; default saving keeps the existing confirmation path", async () => {
  const f = fixture(); f.data.permissions = ["create"]; f.refresh(); f.input("/use 开发机"); f.key("Enter");
  expect(f.el("plainInput").value).toBe("/use abcdef012345");
  await f.click(); expect(f.context.currentTarget).toBe("abcdef0123456789");
  expect(f.savePreference).not.toHaveBeenCalled();
  f.input("/default abcdef012345"); await f.click();
  expect(f.savePreference).toHaveBeenCalledWith("abcdef0123456789");
  f.data.targets.push({ ...f.data.targets[0]!, id: "abcdef012345ffff" }); f.refresh();
  await f.click(); expect(f.el("plainNotice").textContent).toContain("不唯一");
  expect(f.savePreference).toHaveBeenCalledOnce();
  f.input("/use ");
  const targetOptions = f.el("commandOptions").children.map(n => n.textContent);
  expect(targetOptions[0]).not.toBe(targetOptions[1]);
  f.key("Enter"); expect(f.el("plainInput").value).toBe("/use abcdef0123456");
  (f.context.selectTarget as ReturnType<typeof vi.fn>).mockImplementation(() => {});
  f.context.currentTarget = "preserved"; await f.click();
  expect(f.context.currentTarget).toBe("preserved"); expect(f.savePreference).toHaveBeenCalledOnce();
  f.data.targets = []; f.refresh(); f.input("/use abcdef012345"); await f.click();
  expect(f.el("plainNotice").textContent).toContain("不可用");
  expect(f.api).not.toHaveBeenCalled(); expect(f.send).not.toHaveBeenCalled();
});

it("S16 command UI exposes keyboard instructions and a labelled scoped listbox", () => {
  expect(HTML).toContain('aria-controls="commandOptions"');
  expect(HTML).toContain('aria-describedby="commandHelp"');
  expect(HTML).toContain('role="listbox" aria-label="本设备可用命令"');
});
