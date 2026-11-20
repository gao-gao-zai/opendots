// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 6 B 块：install.moved（m6-spec 4.9 第 2 点）。换了安装位置、有生效的外部程序令牌时平台提交，收件箱发一条通知 install_moved。
// 平台内部的命令：只认平台自己（runtime、startup）提交的；外部程序令牌的档位表里没有它，HTTP 的命令路由里也没有。
import { CLIENT_COMMAND_SCOPE, COMMAND_ROUTES } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { INSTALL_MOVED_TEXT, INSTALL_MOVED_TITLE, INSTALL_UNKNOWN_TITLE, installMovedText } from "../src/index.ts";
import { CoreSim } from "../src/testing.ts";

const OLD = { nodeExe: "/opt/OpenDots/node/bin/node", mcpShim: "/opt/OpenDots/app/opendots-mcp.mjs" };
const NEW = { nodeExe: "/home/u/OpenDots/node/bin/node", mcpShim: null };

describe("install.moved（m6-spec 4.9 第 2 点）", () => {
  it("发一条 install_moved 通知（文字照 spec，带原来和现在的位置），编号由命令编号定", () => {
    const s = new CoreSim();
    const r = s.run("runtime", { type: "install.moved", payload: { previous: OLD, current: NEW } }, "cmd:install-moved:0123456789abcdef");
    expect(r.result).toEqual({ notificationId: "ntf:install_moved:cmd:install-moved:0123456789abcdef" });
    const ns = s.state.find("notifications", { kind: "install_moved" });
    expect(ns).toHaveLength(1);
    expect(ns[0]).toMatchObject({ id: "ntf:install_moved:cmd:install-moved:0123456789abcdef", status: "unread", dotId: null, agentId: null, title: INSTALL_MOVED_TITLE });
    expect(`${ns[0]!.title}，${ns[0]!.body}`.startsWith(`OpenDots 的安装位置变了，${INSTALL_MOVED_TEXT}`)).toBe(true);
    expect(INSTALL_MOVED_TEXT).toBe("加进 Claude、Codex 的 opendots-mcp 命令要重新复制");
    expect(ns[0]!.body).toContain("令牌页");
    expect(ns[0]!.body).toContain(OLD.mcpShim);
    expect(ns[0]!.body).toContain("（找不到 opendots-mcp）");
    expect(ns[0]).toMatchObject(installMovedText(OLD, NEW));
  });

  it("位置不明（previous 为 null）：换一种说法，只写现在的位置", () => {
    const s = new CoreSim();
    s.run("startup", { type: "install.moved", payload: { previous: null, current: OLD } }, "cmd:install-moved:aaaa");
    const [n] = s.state.find("notifications", { kind: "install_moved" });
    expect(n!.title).toBe(INSTALL_UNKNOWN_TITLE);
    expect(n!.body).toContain("可能要重新复制");
    expect(n!.body).toContain(`现在：${OLD.nodeExe} ${OLD.mcpShim}`);
    expect(n!.body).not.toContain("原来：");
  });

  it("同一个命令编号再来一次（回执没挡住）：按 conflict 拒绝，不发第二条", () => {
    const s = new CoreSim();
    s.run("runtime", { type: "install.moved", payload: { previous: OLD, current: NEW } }, "cmd:install-moved:bbbb");
    const again = s.try("runtime", { type: "install.moved", payload: { previous: OLD, current: NEW } }, "cmd:install-moved:bbbb");
    expect(again).toMatchObject({ ok: false, code: "conflict" });
    expect(s.state.find("notifications", { kind: "install_moved" })).toHaveLength(1);
    // 另一次变化（编号不同）照常发
    s.run("runtime", { type: "install.moved", payload: { previous: NEW, current: OLD } }, "cmd:install-moved:cccc");
    expect(s.state.find("notifications", { kind: "install_moved" })).toHaveLength(2);
  });

  it("只认平台自己提交的：你、Dot、外部程序都不行；不在外部程序的档位表、也不在 HTTP 的命令路由里", () => {
    const s = new CoreSim();
    for (const actor of ["user", "dot", "client", "executor", "watchdog"] as const) {
      const r = s.try(actor, { type: "install.moved", payload: { previous: OLD, current: NEW } }, `cmd:install-moved:${actor}`);
      expect(r, actor).toMatchObject({ ok: false });
    }
    expect(s.state.find("notifications", { kind: "install_moved" })).toEqual([]);
    expect(CLIENT_COMMAND_SCOPE["install.moved"]).toBeUndefined();
    expect(COMMAND_ROUTES.some((r) => r.command === "install.moved")).toBe(false);
  });
});
