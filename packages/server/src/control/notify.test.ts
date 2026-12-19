// SPDX-License-Identifier: GPL-3.0-or-later
// 托盘气泡（m6-spec 5.8、不变量 11、场景 163、165）：分类和文字和网页同一份；只在没有网页会话的事件流连着时转；
// 只转挂上以后新出现的（库里已有的、回放的不转）；10 秒内最多 1 条，多的合成"还有 N 条"（到点时网页连上了就不发）；
// 锁定时过了 15 秒的宽限只发一条"已锁定"（宽限里网页连上过就不发）；配对完成、配对窗口因为限频作废各发一条。
import { DEFAULT_SETTINGS, NOTIFY_LINKS, notifyCandidateOf, notifyShownOf, type EventBody, type Gate, type Settings, type StoredEvent } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { FakeReadStore } from "../http/test-helpers.ts";
import { ManualTimers } from "./test-timers.ts";
import { LOCKED_GRACE_MS, NOTIFY_INTERVAL_MS, SESSIONS_HREF, TRAY_NOTIFY_TEXT, TrayNotifier, type TrayNotice } from "./notify.ts";

const AT = "2026-11-21T00:00:00.000Z";
const ent = (o: Record<string, unknown>): Record<string, unknown> => ({ createdAt: AT, updatedAt: AT, ...o });

function setup(o: { webStreams?: number } = {}) {
  const timers = new ManualTimers();
  const store = new FakeReadStore();
  const sent: TrayNotice[] = [];
  const st = { web: o.webStreams ?? 0, opened: o.webStreams ?? 0, gate: "open" as Gate };
  const listeners = new Set<(e: StoredEvent) => void>();
  const bus = {
    subscribe(fn: (e: StoredEvent) => void) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
  };
  const n = new TrayNotifier({ send: (x) => sent.push(x), webStreams: () => st.web, webOpened: () => st.opened, log: { info: () => {}, warn: () => {} }, timers });
  /** 网页连上一条事件流、断开一条。 */
  const webOpen = () => {
    st.web++;
    st.opened++;
  };
  const webClose = () => void st.web--;
  const round = { bus, store, gate: () => st.gate };
  /** 提交一个事件（先进读模型，再发给订阅的，和总线一样）。 */
  const commit = (type: string, payload: unknown): StoredEvent => {
    const e = store.append({ type, payload } as EventBody);
    for (const l of Array.from(listeners)) l(e);
    return e;
  };
  const settings = (notify: Partial<Settings["notify"]>) => store.append({ type: "settings.updated", payload: { ...DEFAULT_SETTINGS, notify: { ...DEFAULT_SETTINGS.notify, ...notify } } } as EventBody);
  store.append({ type: "dot.created", payload: ent({ id: "dot_1", name: "前端 Dot" }) } as EventBody);
  return { n, store, sent, st, timers, round, commit, settings, listeners, webOpen, webClose };
}

const req = (id: string, over: Record<string, unknown> = {}) => ent({ id, status: "pending", kind: "agent_approval", title: "要执行 npm test", dotId: "dot_1", agentId: null, ...over });
const ntf = (id: string, over: Record<string, unknown> = {}) => ent({ id, status: "unread", kind: "dot_error", title: "模型接口回了 400", body: "", dotId: "dot_1", agentId: null, workOrderId: null, ...over });

describe("转给托盘：和网页同一份分类和文字", () => {
  it("没有网页连着：新的待处理请求发一条 notify，标题'种类 · Dot 名'，正文一行；点它去的路径按编号记下", () => {
    const s = setup();
    s.n.attach(s.round);
    const e = s.commit("request.updated", req("req_1"));
    expect(s.sent).toHaveLength(1);
    const shown = notifyShownOf(notifyCandidateOf(e, () => null, NOTIFY_LINKS)!, DEFAULT_SETTINGS.notify, () => "前端 Dot");
    expect(s.sent[0]).toEqual({ id: s.sent[0]!.id, title: shown.title, body: shown.body });
    expect(s.sent[0]).toMatchObject({ title: "Agent 审批 · 前端 Dot", body: "要执行 npm test" });
    expect(s.n.hrefOf(s.sent[0]!.id)).toBe("#/inbox");
    expect(s.n.hrefOf("ntf-nope")).toBeNull();
  });

  it("Dot 出错去那个 Dot 的页面；正文最多 120 字、一行", () => {
    const s = setup();
    s.n.attach(s.round);
    s.commit("notification.updated", ntf("ntf_1", { title: `  第一行\n${"字".repeat(200)}` }));
    expect(s.sent[0]!.title).toBe("Dot 出错 · 前端 Dot");
    expect(Array.from(s.sent[0]!.body!)).toHaveLength(120);
    expect(s.sent[0]!.body).not.toContain("\n");
    expect(s.n.hrefOf(s.sent[0]!.id)).toBe("#/dots/dot_1");
  });

  it("开了'只显示种类'：正文是 null", () => {
    const s = setup();
    s.settings({ kindOnly: true });
    s.n.attach(s.round);
    s.commit("request.updated", req("req_1", { title: "要执行 rm -rf build" }));
    expect(s.sent).toEqual([{ id: s.sent[0]!.id, title: "Agent 审批 · 前端 Dot", body: null }]);
  });

  it("分类关着的不转；默认关着的两类（定时任务触发、Agent 一轮结束）也不转", () => {
    const s = setup();
    s.settings({ pendingRequests: false });
    s.n.attach(s.round);
    s.commit("request.updated", req("req_1"));
    s.commit("delivery.updated", ent({ id: "dlv_1", dotId: "dot_1", kind: "scheduled_task", status: "pending", text: "九点看 CI" }));
    s.commit("agent_turn.updated", ent({ id: "turn_1", agentId: "ag_1", status: "completed", dotId: "dot_1" }));
    expect(s.sent).toEqual([]);
    // 只是告诉你一声的种类不转
    s.commit("notification.updated", ntf("ntf_info", { kind: "restart_summary" }));
    expect(s.sent).toEqual([]);
  });

  it("有网页会话的事件流连着：不转（网页弹）；之后网页关了，同一条再更新也不补转；新的照转", () => {
    const s = setup({ webStreams: 1 });
    s.n.attach(s.round);
    s.commit("request.updated", req("req_1"));
    expect(s.sent).toEqual([]);
    s.st.web = 0;
    s.commit("request.updated", req("req_1", { title: "提醒" }));
    expect(s.sent).toEqual([]);
    s.commit("request.updated", req("req_2"));
    expect(s.sent).toHaveLength(1);
  });

  it("挂上时库里已有的待处理请求、未读通知、在等的定时任务投递不转（重启以后不重弹）；同一个编号只转一次", () => {
    const s = setup();
    s.store.append({ type: "request.updated", payload: req("req_old") } as EventBody);
    s.store.append({ type: "notification.updated", payload: ntf("ntf_old") } as EventBody);
    s.settings({ scheduleFired: true });
    s.store.append({ type: "delivery.updated", payload: ent({ id: "dlv_old", dotId: "dot_1", kind: "scheduled_task", status: "held", text: "x" }) } as EventBody);
    s.n.attach(s.round);
    s.commit("request.updated", req("req_old", { title: "又更新了" }));
    s.commit("notification.updated", ntf("ntf_old", { title: "又更新了" }));
    s.commit("delivery.updated", ent({ id: "dlv_old", dotId: "dot_1", kind: "scheduled_task", status: "pending", text: "x" }));
    expect(s.sent).toEqual([]);
    s.commit("request.updated", req("req_new"));
    s.timers.advance(NOTIFY_INTERVAL_MS);
    s.commit("request.updated", req("req_new", { title: "再更新" }));
    s.timers.advance(NOTIFY_INTERVAL_MS);
    expect(s.sent.map((x) => x.body)).toEqual(["要执行 npm test"]);
  });

  it("摘掉以后（换下一轮）不再转；新的一轮挂上照常", () => {
    const s = setup();
    const off = s.n.attach(s.round);
    off();
    s.commit("request.updated", req("req_1"));
    expect(s.sent).toEqual([]);
    expect(s.listeners.size).toBe(0);
    s.n.attach(s.round);
    s.commit("request.updated", req("req_2"));
    expect(s.sent).toHaveLength(1);
  });
});

describe("10 秒内最多 1 条", () => {
  it("连着来三条：第一条马上发，另外两条到 10 秒时合成一条'还有 2 条'，点了去收件箱", () => {
    const s = setup();
    s.n.attach(s.round);
    s.commit("request.updated", req("req_1"));
    s.timers.advance(1000);
    s.commit("request.updated", req("req_2"));
    s.commit("notification.updated", ntf("ntf_1"));
    expect(s.sent).toHaveLength(1);
    s.timers.advance(NOTIFY_INTERVAL_MS - 1000 - 1);
    expect(s.sent).toHaveLength(1);
    s.timers.advance(1);
    expect(s.sent).toHaveLength(2);
    expect(s.sent[1]).toMatchObject({ title: TRAY_NOTIFY_TEXT.moreTitle, body: "还有 2 条，打开 OpenDots 查看" });
    expect(s.n.hrefOf(s.sent[1]!.id)).toBe("#/inbox");
  });

  it("攒着的到点时网页连上来了：攒着的不发（归网页弹）", () => {
    const s = setup();
    s.n.attach(s.round);
    s.commit("request.updated", req("req_1"));
    s.commit("request.updated", req("req_2"));
    s.commit("notification.updated", ntf("ntf_1"));
    s.webOpen();
    s.timers.advance(NOTIFY_INTERVAL_MS);
    expect(s.sent).toHaveLength(1);
    // 网页关了以后也不补；新的照转
    s.webClose();
    s.timers.advance(NOTIFY_INTERVAL_MS);
    expect(s.sent).toHaveLength(1);
    s.commit("request.updated", req("req_3"));
    expect(s.sent).toHaveLength(2);
  });

  it("10 秒内只多了一条：到 10 秒时照常发它自己", () => {
    const s = setup();
    s.n.attach(s.round);
    s.commit("request.updated", req("req_1"));
    s.commit("notification.updated", ntf("ntf_1"));
    s.timers.advance(NOTIFY_INTERVAL_MS);
    expect(s.sent.map((x) => x.title)).toEqual(["Agent 审批 · 前端 Dot", "Dot 出错 · 前端 Dot"]);
    expect(s.n.hrefOf(s.sent[1]!.id)).toBe("#/dots/dot_1");
    // 再过 10 秒来的一条马上发
    s.timers.advance(NOTIFY_INTERVAL_MS);
    s.commit("request.updated", req("req_3"));
    expect(s.sent).toHaveLength(3);
  });
});

describe("锁定、配对完成", () => {
  it("进入 locked 过了 15 秒的宽限只发一条'OpenDots 已锁定：点这里解锁'；这次锁定再报几次都不再发；锁着时事件不转", () => {
    const s = setup();
    s.n.attach(s.round);
    s.n.notePhase("starting", () => true);
    s.n.notePhase("locked", () => true);
    s.n.notePhase("locked", () => true);
    s.st.gate = "locked";
    s.commit("notification.updated", ntf("ntf_1", { kind: "vault_unlock_failures", dotId: null }));
    s.timers.advance(LOCKED_GRACE_MS - 1);
    expect(s.sent).toEqual([]);
    s.timers.advance(1);
    expect(s.sent).toEqual([{ id: s.sent[0]!.id, title: "OpenDots 已锁定", body: "点这里解锁" }]);
    s.n.notePhase("locked", () => true);
    s.timers.advance(LOCKED_GRACE_MS * 3);
    expect(s.sent).toHaveLength(1);
    // 点它：去首页（网页的解锁页）
    expect(s.n.hrefOf(s.sent[0]!.id)).toBeNull();
    // 解锁（open）以后再锁定才会再发
    s.n.notePhase("open", () => true);
    s.n.notePhase("locked", () => true);
    s.timers.advance(LOCKED_GRACE_MS);
    expect(s.sent).toHaveLength(2);
  });

  it("宽限内网页连上了就不发（服务重启时标签页一直开着，网页重连后自己显示'密钥库已锁定'）；连上又断开也不发", () => {
    const s = setup();
    s.n.notePhase("locked", () => true);
    s.timers.advance(3000);
    s.webOpen();
    s.timers.advance(LOCKED_GRACE_MS);
    expect(s.sent).toEqual([]);
    // 这次锁定已经有了结果：之后网页关了也不补
    s.webClose();
    s.n.notePhase("locked", () => true);
    s.timers.advance(LOCKED_GRACE_MS);
    expect(s.sent).toEqual([]);
    // 连上又断开（重连之前那条断了、新的没连上的瞬间）也算连上过
    const t = setup();
    t.n.notePhase("locked", () => true);
    t.webOpen();
    t.webClose();
    t.timers.advance(LOCKED_GRACE_MS);
    expect(t.sent).toEqual([]);
  });

  it("宽限没到就不再是 locked（解锁中、关闭）：不发；没经过 open 又回到 locked，重新等宽限", () => {
    const s = setup();
    s.n.notePhase("locked", () => true);
    s.timers.advance(LOCKED_GRACE_MS - 1000);
    s.n.notePhase("starting", () => true);
    s.timers.advance(LOCKED_GRACE_MS);
    expect(s.sent).toEqual([]);
    expect(s.timers.pending).toBe(0);
    s.n.notePhase("locked", () => true);
    s.timers.advance(LOCKED_GRACE_MS);
    expect(s.sent.map((x) => x.title)).toEqual(["OpenDots 已锁定"]);
  });

  it("stop()（服务关闭、托盘没了）清掉宽限的定时器", () => {
    const s = setup();
    s.n.notePhase("locked", () => true);
    expect(s.timers.pending).toBe(1);
    s.n.stop();
    expect(s.timers.pending).toBe(0);
    s.timers.advance(LOCKED_GRACE_MS);
    expect(s.sent).toEqual([]);
  });

  it("'密钥库'分类关着（到点时看）、或者网页一直开着：锁定时不发", () => {
    const s = setup();
    s.n.notePhase("locked", () => false);
    s.timers.advance(LOCKED_GRACE_MS);
    expect(s.sent).toEqual([]);
    const w = setup({ webStreams: 1 });
    w.n.notePhase("locked", () => true);
    w.timers.advance(LOCKED_GRACE_MS);
    expect(w.sent).toEqual([]);
  });

  it("配对完成：马上发'刚有一个浏览器完成了配对'，点了去会话列表（不看分类、不看网页开没开）", () => {
    const s = setup({ webStreams: 2 });
    s.n.paired();
    expect(s.sent).toEqual([{ id: s.sent[0]!.id, title: "刚有一个浏览器完成了配对", body: TRAY_NOTIFY_TEXT.pairedBody }]);
    expect(s.n.hrefOf(s.sent[0]!.id)).toBe(SESSIONS_HREF);
  });

  it("配对窗口因为限频作废：马上发'可能有程序在冒充'，点了去会话列表（不看分类、不看网页开没开）", () => {
    const s = setup({ webStreams: 1 });
    s.n.pairingRateLimited();
    expect(s.sent).toEqual([{ id: s.sent[0]!.id, title: TRAY_NOTIFY_TEXT.rateLimitedTitle, body: TRAY_NOTIFY_TEXT.rateLimitedBody }]);
    expect(s.sent[0]!.body).toContain("可能有程序在冒充");
    expect(s.n.hrefOf(s.sent[0]!.id)).toBe(SESSIONS_HREF);
  });

  it("刚发过系统的那一条：事件的气泡等满 10 秒再发", () => {
    const s = setup();
    s.n.attach(s.round);
    s.n.paired();
    s.commit("request.updated", req("req_1"));
    expect(s.sent).toHaveLength(1);
    s.timers.advance(NOTIFY_INTERVAL_MS);
    expect(s.sent.map((x) => x.title)).toEqual(["刚有一个浏览器完成了配对", "Agent 审批 · 前端 Dot"]);
  });

  it("stop() 以后攒着的不发了", () => {
    const s = setup();
    s.n.attach(s.round);
    s.commit("request.updated", req("req_1"));
    s.commit("request.updated", req("req_2"));
    s.n.stop();
    s.timers.advance(NOTIFY_INTERVAL_MS * 2);
    expect(s.sent).toHaveLength(1);
  });
});
