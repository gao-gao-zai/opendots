// SPDX-License-Identifier: GPL-3.0-or-later
// 设置 → 快捷键（D-278）：三组行、键帽和 ×、未设置、恢复默认、全部恢复默认；录键时的录键框、不收的原因、冲突时的"改用在这里"。
// 录键的每一步（recorderStep）在 lib/keybindings.test.ts 里测；这里用服务端渲染看画出来的样子。
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RECORDER_IDLE } from "../../lib/keybindings.ts";
import type { Overrides, Platform, RecorderState } from "../../lib/keybindings.ts";
import { ShortcutsSettings, ShortcutsView } from "./ShortcutsSettings.tsx";

const render = (overrides: Overrides = {}, recorder: RecorderState = RECORDER_IDLE, platform: Platform = "other") =>
  renderToStaticMarkup(createElement(ShortcutsView, { overrides, platform, recorder, dispatch: () => recorder }));

/** 一行（data-kb-action 所在的那一行）的 HTML。 */
function rowOf(html: string, id: string): string {
  const at = html.indexOf(`data-kb-action="${id}"`);
  expect(at).toBeGreaterThan(-1);
  const start = html.lastIndexOf('<div class="set-row ', at);
  const next = html.indexOf('<div class="set-row ', at);
  return html.slice(start, next === -1 ? undefined : next);
}

describe("设置 · 快捷键", () => {
  it("没改过：三组、默认键、跳转都未设置，没有恢复默认，全部恢复默认点不了", () => {
    const html = render();
    expect(html).toContain("只存在这个浏览器里，改了马上生效。");
    for (const g of ["输入框", "界面", "跳转"]) expect(html).toContain(`<h2>${g}</h2>`);
    const send = rowOf(html, "composer.send");
    expect(send).toContain("发送消息");
    expect(send).toContain("<kbd>Enter</kbd>");
    // 默认键里的 Mod+Enter 和 Ctrl+Enter 在这里是同一个组合：只画一个
    expect(send.split("<kbd>Ctrl+Enter</kbd>").length - 1).toBe(1);
    expect(send).toContain('aria-label="去掉 Ctrl+Enter"');
    expect(send).not.toContain("恢复默认");
    expect(rowOf(html, "drawer.close")).toContain("<kbd>Esc</kbd>");
    expect(rowOf(html, "nav.inbox")).toContain("未设置");
    expect(rowOf(html, "nav.inbox")).toContain(">添加</button>");
    expect(html).toMatch(/<button type="button" class="btn" disabled="">全部恢复默认<\/button>/);
  });

  it("Mac 上 Mod 显示成 ⌘；发送的默认键 ⌘Enter、⌃Enter 都有", () => {
    const send = rowOf(render({}, RECORDER_IDLE, "mac"), "composer.send");
    expect(send).toContain("<kbd>⌘Enter</kbd>");
    expect(send).toContain("<kbd>⌃Enter</kbd>");
    expect(send).not.toContain("恢复默认");
  });

  it("改过的行有恢复默认；清空的写未设置", () => {
    const html = render({ "composer.send": ["Mod+Enter"], "drawer.close": [], "nav.inbox": ["Alt+I", "G"] });
    const send = rowOf(html, "composer.send");
    expect(send).not.toContain("<kbd>Enter</kbd>");
    expect(send).toContain("恢复默认");
    const close = rowOf(html, "drawer.close");
    expect(close).toContain("未设置");
    expect(close).toContain("恢复默认");
    const inbox = rowOf(html, "nav.inbox");
    expect(inbox).toContain("<kbd>Alt+I</kbd>");
    expect(inbox).toContain("<kbd>G</kbd>");
    expect(html).toMatch(/<button type="button" class="btn">全部恢复默认<\/button>/);
  });

  it("录键：那一行换成录键框和取消，不收的原因写在这一行下面", () => {
    const html = render({}, { recording: "composer.send", refused: "这个键会打出字，不能在输入框里用", conflict: null });
    const send = rowOf(html, "composer.send");
    expect(send).toContain('placeholder="按下组合键…"');
    expect(send).toContain('aria-invalid="true"');
    expect(send).toContain(">取消</button>");
    expect(send).not.toContain(">添加</button>");
    expect(send).toContain('class="set-row-msg"');
    expect(send).toContain("这个键会打出字，不能在输入框里用");
    expect(send).toContain("is-invalid");
    // 别的行照旧
    expect(rowOf(html, "nav.inbox")).toContain(">添加</button>");
  });

  it("冲突：写已用于哪个动作，给改用在这里和取消", () => {
    const html = render({}, { recording: null, refused: null, conflict: { kind: "add", id: "nav.inbox", binding: "Escape", otherId: "drawer.close" } });
    const inbox = rowOf(html, "nav.inbox");
    expect(inbox).toContain('<kbd class="kb-key">Esc</kbd>');
    expect(inbox).toContain("已用于“关闭抽屉”");
    expect(inbox).toContain(">改用在这里</button>");
    expect(inbox).toContain(">取消</button>");
    expect(rowOf(html, "drawer.close")).not.toContain("已用于");
  });

  it("一行恢复默认时默认键已经给了别的动作：在这一行下面问改用在这里", () => {
    const overrides: Overrides = { "drawer.close": [], "nav.settings": ["Escape"] };
    const html = render(overrides, { recording: null, refused: null, conflict: { kind: "reset", id: "drawer.close", taken: [{ binding: "Escape", otherId: "nav.settings" }] } });
    const close = rowOf(html, "drawer.close");
    expect(close).toContain('<kbd class="kb-key">Esc</kbd>');
    expect(close).toContain("已用于“设置”");
    expect(close).toContain(">改用在这里</button>");
    expect(close).toContain(">取消</button>");
    expect(rowOf(html, "nav.settings")).not.toContain("已用于");
  });

  it("接上存储的那一层：服务端渲染时是默认键", () => {
    const html = renderToStaticMarkup(createElement(ShortcutsSettings));
    expect(rowOf(html, "drawer.close")).toContain("<kbd>Esc</kbd>");
  });
});
