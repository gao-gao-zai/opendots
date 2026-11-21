// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 6 E 块：autostart.repointed（m6-spec 6.5）。免安装版挪了位置、启动时把自启改成指向这一份以后平台提交，收件箱发一条 autostart_repointed。
// 平台内部的命令：只认平台自己（runtime、startup）提交的；外部程序令牌的档位表里没有它，HTTP 的命令路由里也没有。
import { CLIENT_COMMAND_SCOPE, COMMAND_ROUTES } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { autostartRepointedText } from "../src/index.ts";
import { CoreSim } from "../src/testing.ts";

const FROM = "D:\\旧地方\\OpenDots\\OpenDots.exe";
const TO = "E:\\新地方\\OpenDots\\OpenDots.exe";

describe("autostart.repointed（m6-spec 6.5）", () => {
  it("发一条 autostart_repointed 通知：标题是'自启已改成指向 <新路径>'，正文写原来的路径和挪走后那次登录不会自启；编号由命令编号定", () => {
    const s = new CoreSim();
    const r = s.run("runtime", { type: "autostart.repointed", payload: { from: FROM, to: TO } }, "cmd:autostart-repointed:1111");
    expect(r.result).toEqual({ notificationId: "ntf:autostart_repointed:cmd:autostart-repointed:1111" });
    const ns = s.state.find("notifications", { kind: "autostart_repointed" });
    expect(ns).toHaveLength(1);
    expect(ns[0]).toMatchObject({ id: "ntf:autostart_repointed:cmd:autostart-repointed:1111", status: "unread", dotId: null, agentId: null, workOrderId: null });
    expect(ns[0]!.title).toBe(`自启已改成指向 ${TO}`);
    expect(ns[0]!.body).toBe(
      `原来指向的 ${FROM} 已经不在了，多半是你把 OpenDots 的文件夹挪了位置，登录时启动的改成了这一份。挪了以后、打开这一份之前的那次登录不会自启，这没法补救。`,
    );
    expect(ns[0]).toMatchObject(autostartRepointedText(FROM, TO));
  });

  it("同一个命令编号再来一次（回执没挡住）：按 conflict 拒绝，不发第二条；另一次改指向（编号不同）照常发", () => {
    const s = new CoreSim();
    s.run("runtime", { type: "autostart.repointed", payload: { from: FROM, to: TO } }, "cmd:autostart-repointed:2222");
    const again = s.try("runtime", { type: "autostart.repointed", payload: { from: FROM, to: TO } }, "cmd:autostart-repointed:2222");
    expect(again).toMatchObject({ ok: false, code: "conflict" });
    expect(s.state.find("notifications", { kind: "autostart_repointed" })).toHaveLength(1);
    s.run("startup", { type: "autostart.repointed", payload: { from: TO, to: FROM } }, "cmd:autostart-repointed:3333");
    expect(s.state.find("notifications", { kind: "autostart_repointed" })).toHaveLength(2);
  });

  it("只认平台自己提交的：你、Dot、外部程序都不行；不在外部程序的档位表、也不在 HTTP 的命令路由里", () => {
    const s = new CoreSim();
    for (const actor of ["user", "dot", "client", "executor", "watchdog"] as const) {
      const r = s.try(actor, { type: "autostart.repointed", payload: { from: FROM, to: TO } }, `cmd:autostart-repointed:${actor}`);
      expect(r, actor).toMatchObject({ ok: false });
    }
    expect(s.state.find("notifications", { kind: "autostart_repointed" })).toEqual([]);
    expect(CLIENT_COMMAND_SCOPE["autostart.repointed"]).toBeUndefined();
    expect(COMMAND_ROUTES.some((r) => r.command === "autostart.repointed")).toBe(false);
  });
});
