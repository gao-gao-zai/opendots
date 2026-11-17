// SPDX-License-Identifier: GPL-3.0-or-later
// 对话页里点任务单、Agent 的链接：不跳页，在右侧抽屉里打开（设计稿 README：引用是蓝色链接，点了在抽屉里打开）。
// 链接本身照旧是 href（中键、Ctrl+点击还能在新标签页打开），这里在外层容器上统一拦下普通的左键点击。
// 用法：<div onClick={entityClickHandler(openers)}>…</div>。
import type { MouseEvent } from "react";
import { parseHash } from "../../../lib/router.ts";

export interface EntityOpeners {
  workOrder: (workOrderId: string) => void;
  agent: (agentId: string) => void;
}

function emptyFilter(f: object): boolean {
  return Object.values(f).every((v) => v === undefined || v === null || v === "");
}

/** 链接指向哪张任务单、哪个 Agent（只认单个实体的详情页，列表和筛选不算）。 */
export function entityOfHref(href: string): { kind: "wo" | "agent"; id: string } | null {
  if (!href.startsWith("#/")) return null;
  const r = parseHash(href);
  if (r.page === "workOrders" && r.workOrderId && emptyFilter(r.filter)) return { kind: "wo", id: r.workOrderId };
  if (r.page === "agents" && r.agentId && !r.creating && emptyFilter(r.filter)) return { kind: "agent", id: r.agentId };
  return null;
}

export function entityClickHandler(open: EntityOpeners) {
  return (e: MouseEvent<HTMLElement>) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const target = e.target instanceof Element ? e.target : null;
    const a = target?.closest("a[href]");
    if (!a || !e.currentTarget.contains(a) || a.getAttribute("target")) return;
    const hit = entityOfHref(a.getAttribute("href") ?? "");
    if (!hit) return;
    e.preventDefault();
    if (hit.kind === "wo") open.workOrder(hit.id);
    else open.agent(hit.id);
  };
}
