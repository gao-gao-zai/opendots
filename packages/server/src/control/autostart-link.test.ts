// SPDX-License-Identifier: GPL-3.0-or-later
// 自启的转发（m6-spec 6.2、6.3、10.1）：autostart.query、autostart.apply 带 id 发给托盘，按 id 对上回答；
// 2 秒没回是 timeout，没有托盘连着是 no_tray（都不发、不等）；超时以后才来的回答、对不上的回答忽略；托盘没了，在等的一律 no_tray。
import type { ServiceMessage } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { AUTOSTART_TIMEOUT_MS, AutostartLink } from "./autostart-link.ts";
import { ManualTimers } from "./test-timers.ts";

function setup(connected = true) {
  const timers = new ManualTimers();
  const sent: ServiceMessage[] = [];
  const warns: string[] = [];
  const st = { connected };
  let n = 0;
  const link = new AutostartLink({
    send: (m) => sent.push(m),
    connected: () => st.connected,
    log: { info: () => {}, warn: (msg) => warns.push(msg) },
    timers,
    newId: () => `as-${++n}`,
  });
  return { link, sent, warns, st, timers };
}

const FACTS = { runValue: '"C:\\OpenDots\\OpenDots.exe" --autostart', approved: null, selfCommand: '"C:\\OpenDots\\OpenDots.exe" --autostart', targetExists: true };

describe("autostart.query、autostart.apply", () => {
  it("问事实：发 autostart.query {id}，托盘回同一个 id 的 autostart.facts，原样交回（去掉 t、id）", async () => {
    const s = setup();
    const p = s.link.query();
    expect(s.sent).toEqual([{ t: "autostart.query", id: "as-1" }]);
    s.link.onFacts({ t: "autostart.facts", id: "as-1", ...FACTS });
    await expect(p).resolves.toEqual({ ok: true, value: FACTS });
    expect(s.timers.pending).toBe(0);
  });

  it("做动作：发 autostart.apply {id, action}，回 autostart.done", async () => {
    const s = setup();
    const p = s.link.apply("enable");
    expect(s.sent).toEqual([{ t: "autostart.apply", id: "as-1", action: "enable" }]);
    s.link.onDone({ t: "autostart.done", id: "as-1", ok: false, error: "命令超过 260 个字符" });
    await expect(p).resolves.toEqual({ ok: true, value: { ok: false, error: "命令超过 260 个字符" } });
  });

  it("2 秒没回：timeout；之后才来的回答忽略（记一行）", async () => {
    const s = setup();
    const p = s.link.query();
    s.timers.advance(AUTOSTART_TIMEOUT_MS - 1);
    let settled = false;
    void p.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    s.timers.advance(1);
    await expect(p).resolves.toEqual({ ok: false, why: "timeout" });
    s.link.onFacts({ t: "autostart.facts", id: "as-1", ...FACTS });
    expect(s.warns.some((w) => w.includes("对不上"))).toBe(true);
  });

  it("没有托盘连着：马上回 no_tray，什么都不发", async () => {
    const s = setup(false);
    await expect(s.link.query()).resolves.toEqual({ ok: false, why: "no_tray" });
    await expect(s.link.apply("disable")).resolves.toEqual({ ok: false, why: "no_tray" });
    expect(s.sent).toEqual([]);
    expect(s.timers.pending).toBe(0);
  });

  it("id 对不上、种类对不上（拿 done 回 query）的回答不算", async () => {
    const s = setup();
    const p = s.link.query();
    s.link.onFacts({ t: "autostart.facts", id: "as-9", ...FACTS });
    s.link.onDone({ t: "autostart.done", id: "as-1", ok: true, error: null });
    s.timers.advance(AUTOSTART_TIMEOUT_MS);
    await expect(p).resolves.toEqual({ ok: false, why: "timeout" });
  });

  it("托盘没了（控制通道断了）：在等的一律 no_tray", async () => {
    const s = setup();
    const a = s.link.query();
    const b = s.link.apply("repoint");
    s.link.closeAll();
    await expect(a).resolves.toEqual({ ok: false, why: "no_tray" });
    await expect(b).resolves.toEqual({ ok: false, why: "no_tray" });
    expect(s.timers.pending).toBe(0);
  });
});
