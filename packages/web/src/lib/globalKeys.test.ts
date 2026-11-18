// SPDX-License-Identifier: GPL-3.0-or-later
// 全局快捷键（D-278）跑的动作：跳转用侧栏的链接，收起/展开侧栏和侧栏的收起键一样，聚焦输入框只在这一页有能用的输入框时做。
import { describe, expect, it, vi } from "vitest";
import { KEY_ACTIONS } from "./keybindings.ts";
import type { ActionId } from "./keybindings.ts";
import { NAV_HREF, focusComposer, runGlobalAction } from "./globalKeys.ts";
import type { GlobalActionDeps } from "./globalKeys.ts";

function deps(focus: () => boolean = () => true) {
  return { navigate: vi.fn(), toggleSidebar: vi.fn(), focusComposer: focus } satisfies GlobalActionDeps;
}

describe("runGlobalAction", () => {
  it("跳转动作去侧栏的那些地址", () => {
    const want: Record<string, string> = {
      "nav.newDot": "#/dots/new",
      "nav.hierarchy": "#/hierarchy",
      "nav.workOrders": "#/work-orders",
      "nav.agents": "#/agents",
      "nav.inbox": "#/inbox",
      "nav.info": "#/info",
      "nav.memory": "#/memory",
      "nav.settings": "#/settings/general",
    };
    const navIds = KEY_ACTIONS.filter((a) => a.group === "nav").map((a) => a.id);
    expect(Object.keys(NAV_HREF).sort()).toEqual([...navIds].sort());
    for (const id of navIds) {
      const d = deps();
      expect(runGlobalAction(id, d)).toBe(true);
      expect(d.navigate).toHaveBeenCalledWith(want[id]);
    }
  });

  it("收起/展开侧栏：调侧栏收起键的那个函数", () => {
    const d = deps();
    expect(runGlobalAction("sidebar.toggle", d)).toBe(true);
    expect(d.toggleSidebar).toHaveBeenCalledTimes(1);
    expect(d.navigate).not.toHaveBeenCalled();
  });

  it("聚焦输入框：没有输入框时什么都不做（不拦浏览器自己的键）", () => {
    expect(runGlobalAction("composer.focus", deps(() => true))).toBe(true);
    expect(runGlobalAction("composer.focus", deps(() => false))).toBe(false);
  });

  it("关闭抽屉、发送消息不在这里做", () => {
    for (const id of ["drawer.close", "composer.send"] as ActionId[]) {
      const d = deps();
      expect(runGlobalAction(id, d)).toBe(false);
      expect(d.navigate).not.toHaveBeenCalled();
      expect(d.toggleSidebar).not.toHaveBeenCalled();
    }
  });
});

describe("focusComposer", () => {
  const textarea = (over: { disabled?: boolean; value?: string } = {}) => ({ disabled: false, value: "你好", focus: vi.fn(), setSelectionRange: vi.fn(), ...over });

  it("找 data-composer 的输入框，光标放到最后", () => {
    const el = textarea();
    const querySelector = vi.fn(() => el);
    expect(focusComposer({ querySelector, activeElement: null } as never)).toBe(true);
    expect(querySelector).toHaveBeenCalledWith("textarea[data-composer]");
    expect(el.focus).toHaveBeenCalled();
    expect(el.setSelectionRange).toHaveBeenCalledWith(2, 2);
  });

  it("已经在输入框里：不动光标", () => {
    const el = textarea();
    expect(focusComposer({ querySelector: () => el, activeElement: el } as never)).toBe(true);
    expect(el.focus).not.toHaveBeenCalled();
    expect(el.setSelectionRange).not.toHaveBeenCalled();
  });

  it("没有输入框、输入框禁用：返回 false", () => {
    expect(focusComposer({ querySelector: () => null, activeElement: null } as never)).toBe(false);
    const el = textarea({ disabled: true });
    expect(focusComposer({ querySelector: () => el, activeElement: null } as never)).toBe(false);
    expect(el.focus).not.toHaveBeenCalled();
  });
});
