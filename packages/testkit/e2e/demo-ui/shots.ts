// SPDX-License-Identifier: GPL-3.0-or-later
// 截图要走的页面（packages/web/src/lib/router.ts 的 hash 路由）：列表页和详情页都截，文件名写明页面和配色。
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Chrome, type ColorScheme, type PageState } from "./chrome.ts";
import type { DemoIds } from "./seed.ts";

export const VIEWPORT = { width: 1440, height: 900 };

export interface Shot {
  /** 文件名里的页面名，比如 dots-chief。 */
  name: string;
  hash: string;
}

/** 要截的页面。 */
export function demoShots(ids: DemoIds): Shot[] {
  return [
    { name: "dots-chief", hash: `#/dots/${ids.chief}` },
    { name: "dots-keeper", hash: `#/dots/${ids.keeper}` },
    { name: "dots-docs", hash: `#/dots/${ids.docs}` },
    { name: "hierarchy", hash: "#/hierarchy" },
    { name: "work-orders", hash: "#/work-orders" },
    { name: "work-order-working", hash: `#/work-orders/${ids.workOrders.currency}` },
    { name: "work-order-input-required", hash: `#/work-orders/${ids.workOrders.release}` },
    { name: "work-order-completed", hash: `#/work-orders/${ids.workOrders.cmb}` },
    { name: "agents", hash: "#/agents" },
    { name: "agent-running", hash: `#/agents/${ids.agents.currency}` },
    { name: "agent-archived", hash: `#/agents/${ids.agents.cmb}` },
    { name: "agent-waiting-approval", hash: `#/agents/${ids.agents.flaky}` },
    { name: "info", hash: "#/info" },
    { name: "info-completed", hash: `#/info/${ids.infoTasks.cmb}` },
    { name: "info-running", hash: `#/info/${ids.infoTasks.formatAmount}` },
    { name: "inbox", hash: "#/inbox" },
    { name: "settings-general", hash: "#/settings/general" },
    { name: "settings-providers", hash: "#/settings/providers" },
    { name: "settings-projects", hash: "#/settings/projects" },
    { name: "settings-workspaces", hash: "#/settings/workspaces" },
    { name: "settings-codex", hash: "#/settings/codex" },
    { name: "settings-dots", hash: "#/settings/dots" },
    { name: "settings-patrol", hash: "#/settings/patrol" },
    { name: "settings-info", hash: "#/settings/info" },
  ];
}

export interface ShotResult {
  file: string;
  name: string;
  scheme: ColorScheme;
  state: PageState;
}

/**
 * 起无头 Chrome，先打开配对链接（拿到登录 cookie），再按配色逐页截图到 outDir。
 * 配对链接只用一次：拿到的 cookie 之后每一页、每种配色都带着。
 */
export async function captureShots(opts: {
  baseUrl: string;
  pairingUrl: () => string;
  ids: DemoIds;
  outDir: string;
  schemes: ColorScheme[];
  log: (line: string) => void;
}): Promise<ShotResult[]> {
  mkdirSync(opts.outDir, { recursive: true });
  const chrome = await Chrome.launch(VIEWPORT);
  const out: ShotResult[] = [];
  try {
    const page = await chrome.newPage(VIEWPORT.width, VIEWPORT.height);
    await page.load(opts.pairingUrl());
    const where = await page.evaluate<string>("location.href");
    if (!where.startsWith(opts.baseUrl)) throw new Error(`配对后到了意外的地址：${where}`);
    for (const scheme of opts.schemes) {
      await page.colorScheme(scheme);
      for (const shot of demoShots(opts.ids)) {
        const state = await page.go(shot.hash);
        const file = join(opts.outDir, `${shot.name}-${scheme}.png`);
        await page.screenshot(file);
        out.push({ file, name: shot.name, scheme, state });
        const warn = state.alerts.length > 0 ? `（页面上有错误提示：${state.alerts.join(" | ").slice(0, 200)}）` : "";
        opts.log(`截好 ${shot.name}-${scheme}.png${warn}`);
      }
    }
  } finally {
    await chrome.close();
  }
  return out;
}
