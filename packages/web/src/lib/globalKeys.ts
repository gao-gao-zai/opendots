// SPDX-License-Identifier: GPL-3.0-or-later
// 全局快捷键（D-278）：整个应用只有一个 document 的 keydown 监听（App.tsx 里挂一次），按 lib/keybindings.ts 里现在的键
// 跑全局动作：聚焦输入框、收起/展开侧栏、跳到各页面。关闭抽屉也是全局动作，但由开着的抽屉自己听（components/Drawer.tsx）。
// 什么时候不响应见 lib/keybindings.ts 的 globalActionFor（输入框里打字的键、开着确认框、设置页在录键）。动作做了才 preventDefault。
import { useEffect, useRef } from "react";
import { globalActionForEvent } from "./keybindings.ts";
import type { ActionId, NavActionId } from "./keybindings.ts";
import { links, navigate } from "./router.ts";

/** 跳转动作去哪：和侧栏的链接一样。 */
export const NAV_HREF: Record<NavActionId, () => string> = {
  "nav.newDot": () => links.newDot(),
  "nav.hierarchy": () => links.hierarchy(),
  "nav.workOrders": () => links.workOrders(),
  "nav.agents": () => links.agents(),
  "nav.inbox": () => links.inbox(),
  "nav.info": () => links.infoTasks(),
  "nav.memory": () => links.memory(),
  "nav.settings": () => links.settings("general"),
};

export interface GlobalActionDeps {
  navigate: (href: string) => void;
  /** 和侧栏的收起键一样（App.tsx 的 setCollapsed，记进 localStorage）。 */
  toggleSidebar: () => void;
  /** 把光标放进这一页的输入框；没有输入框（或不能用）返回 false。 */
  focusComposer: () => boolean;
}

/** 跑一个全局动作；做了返回 true（调用方据此 preventDefault）。关闭抽屉由抽屉自己管，发送消息由输入框管，这里都返回 false。 */
export function runGlobalAction(id: ActionId, deps: GlobalActionDeps): boolean {
  switch (id) {
    case "composer.focus":
      return deps.focusComposer();
    case "sidebar.toggle":
      deps.toggleSidebar();
      return true;
    case "composer.send":
    case "drawer.close":
      return false;
    default:
      deps.navigate(NAV_HREF[id]());
      return true;
  }
}

/** 这一页的输入框（components/Composer.tsx 的 data-composer）：有、能用就把光标放进去，放到最后（已经在里面就不动）。 */
export function focusComposer(doc: Pick<Document, "querySelector" | "activeElement"> = document): boolean {
  const el = doc.querySelector<HTMLTextAreaElement>("textarea[data-composer]");
  if (!el || el.disabled) return false;
  if (doc.activeElement === el) return true;
  el.focus();
  const end = el.value.length;
  el.setSelectionRange(end, end);
  return true;
}

/** 挂上全局快捷键（整个应用调一次）。toggleSidebar 每次渲染都可以换，用最新的那个。 */
export function useGlobalKeys(toggleSidebar: () => void): void {
  const toggleRef = useRef(toggleSidebar);
  toggleRef.current = toggleSidebar;
  useEffect(() => {
    const deps: GlobalActionDeps = { navigate, toggleSidebar: () => toggleRef.current(), focusComposer: () => focusComposer() };
    const onKey = (e: KeyboardEvent) => {
      const id = globalActionForEvent(e);
      if (id && runGlobalAction(id, deps)) e.preventDefault();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
}
