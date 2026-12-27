// SPDX-License-Identifier: GPL-3.0-or-later
// Offline only: memory grants and fake time. No provider, transport or persistent credential.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Dialogues, type ChatAccess } from "./private-dialogue.ts";

const minute = 60_000;
const owner: ChatAccess = { audience: "console:owner", dotId: "dot", owner: "main-owner", grant: "web-pairing-v1",
  live: () => true, redact: s => s };
const receiver: ChatAccess = { ...owner, audience: "bot:receiver", grant: "bot-binding-v1" };
const instances: Dialogues[] = [];
function setup() { const slots = new Dialogues(); instances.push(slots); return slots; }
function answer(slots: Dialogues, access = owner, version = "new", question = "原问题", reply = "原回答") {
  return slots.begin(access, version, question).finish(reply);
}
function connect(slots: Dialogues, source = owner, target = receiver) {
  const oldVersion = answer(slots, source), code = slots.link(source, oldVersion);
  const preview = slots.inspect(target, code);
  slots.take(target, code, preview.version);
  return { code, oldVersion, version: slots.read(source)!.version };
}
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-01-01T00:00:00Z")); });
afterEach(() => { for (const slots of instances.splice(0)) slots.invalidate(); vi.useRealTimers(); });

it("C77 保留 share 一次性副本，link 接收前仅有元数据，显式确认后才双向共享", () => {
  const slots = setup(), version = answer(slots);
  const snapshot = { ...receiver, audience: "copy" };
  slots.take(snapshot, slots.share(owner, version), version);
  const code = slots.link(owner, version), preview = slots.inspect(receiver, code);
  expect(preview).toEqual({ mode: "link", version, turns: 1,
    expires: Date.now() + 15 * minute, codeExpires: Date.now() + 3 * minute });
  expect(JSON.stringify(preview)).not.toMatch(/原问题|原回答|console:owner|bot:receiver|pairing|binding|odchat/);
  expect(slots.read(receiver)).toBeUndefined();
  expect(() => slots.take(receiver, code)).toThrow();
  slots.take(receiver, code, preview.version);
  const linked = slots.read(owner)!;
  expect(linked).toMatchObject({ linked: true, canShare: false });
  expect(linked.version).not.toBe(version);
  expect(slots.read(receiver)?.version).toBe(linked.version);
  const next = answer(slots, receiver, linked.version, "另一端新问", "另一端新答");
  expect(slots.history(owner, next).at(-1)).toEqual({ question: "另一端新问", answer: "另一端新答" });
  const back = answer(slots, owner, next, "原端追问", "原端追答");
  expect(slots.history(receiver, back).at(-1)?.answer).toBe("原端追答");
  expect(slots.history(snapshot, slots.read(snapshot)!.version)).toEqual([{ question: "原问题", answer: "原回答" }]);
  expect(() => slots.link(snapshot, slots.read(snapshot)!.version)).toThrow();
  expect(() => slots.share(receiver, back)).toThrow();
  expect(() => slots.link(owner, back)).toThrow();
  expect(() => slots.take({ ...receiver, audience: "third" }, code, version)).toThrow();
});

it("C77 预览绑定源版本及收件授权来源，换授权、缺确认、跨主人和跨 Dot 均拒绝", () => {
  const slots = setup(), version = answer(slots), code = slots.link(owner, version);
  expect(() => slots.inspect({ ...receiver, owner: "other-owner" }, code)).toThrow();
  expect(() => slots.inspect({ ...receiver, dotId: "other-dot" }, code)).toThrow();
  expect(() => slots.inspect({ ...receiver, grant: undefined }, code)).toThrow();
  expect(() => slots.take(receiver, code, version)).toThrow();
  slots.inspect(receiver, code);
  expect(() => slots.take({ ...receiver, grant: "bot-binding-v2" }, code, version)).toThrow();
  expect(() => slots.take({ ...receiver, expires: Date.now() + minute }, code, version)).toThrow();
  expect(() => slots.take(receiver, code, "stale-version")).toThrow();
  slots.extend(owner, version);
  expect(() => slots.take(receiver, code, version)).toThrow();
  const latest = slots.read(owner)!.version, next = slots.link(owner, latest);
  slots.inspect(receiver, next);
  slots.take(receiver, next, latest);
  expect(() => slots.begin(owner, latest, "旧收费确认卡")).toThrow();
});

it("C77 双端共用版本和单一计费锁，生成期间及完成后的旧卡不能二次调用", () => {
  const slots = setup(), { version } = connect(slots);
  const pending = slots.begin(owner, version, "原端生成中");
  expect(slots.read(receiver)?.busy).toBe(true);
  expect(() => slots.begin(receiver, version, "并发调用")).toThrow();
  expect(() => slots.extend(receiver, version)).toThrow();
  const next = pending.finish("已回答");
  expect(() => slots.begin(receiver, version, "旧版本调用")).toThrow();
  expect(slots.read(receiver)).toMatchObject({ busy: false, version: next, turns: 2 });
  const retry = slots.begin(receiver, next, "取消本次"); retry.cancel();
  expect(slots.read(owner)).toMatchObject({ busy: false, version: next });
});

it("C77 任一端撤权立即使在途许可失效，定时清理后重授不能恢复双方旧窗口", () => {
  const slots = setup();
  let allowed = true;
  const bot = { ...receiver, live: () => allowed };
  const { version } = connect(slots, owner, bot), pending = slots.begin(owner, version, "在途问题");
  allowed = false;
  expect(pending.valid()).toBe(false);
  expect(() => pending.finish("撤权后回答")).toThrow();
  vi.advanceTimersByTime(15_000);
  allowed = true;
  expect(slots.read(owner)).toBeUndefined();
  expect(slots.read(bot)).toBeUndefined();
  expect(() => slots.begin(bot, version, "重放")).toThrow();
});

it("C77 任一端清除都撤回双方及旧副本，在途回答和原码不能复活", () => {
  for (const clearing of [owner, receiver]) {
    const slots = setup(), { code, version } = connect(slots);
    const pending = slots.begin(owner, version, "生成中");
    slots.clear(clearing, version);
    expect(pending.valid()).toBe(false);
    expect(() => pending.finish("迟到回答")).toThrow();
    expect(slots.read(owner)).toBeUndefined();
    expect(slots.read(receiver)).toBeUndefined();
    expect(() => slots.inspect(receiver, code)).toThrow();
  }
});

it("C77 链接码三分钟到期，窗口不因追问续期，主动延长共同受双方授权和一小时约束", () => {
  const slots = setup(), first = answer(slots), stale = slots.link(owner, first);
  slots.inspect(receiver, stale);
  vi.advanceTimersByTime(3 * minute);
  expect(() => slots.take(receiver, stale, first)).toThrow();
  const short = { ...receiver, expires: Date.now() + 20 * minute };
  const code = slots.link(owner, first); slots.inspect(short, code); slots.take(short, code, first);
  let version = slots.read(owner)!.version;
  const initialEnd = slots.read(owner)!.expires;
  version = answer(slots, short, version);
  expect(slots.read(owner)!.expires).toBe(initialEnd);
  slots.extend(short, version);
  expect(slots.read(owner)!.expires).toBe(short.expires);
  expect(slots.read(owner)!.version).toBe(slots.read(short)!.version);
  expect(() => slots.extend(owner, slots.read(owner)!.version)).toThrow();
  vi.advanceTimersByTime(20 * minute);
  expect(slots.read(owner)).toBeUndefined();
  expect(slots.read({ ...short, expires: Date.now() + minute })).toBeUndefined();
  const ceiling = setup(); connect(ceiling);
  for (let i = 0; i < 3; i++) ceiling.extend(receiver, ceiling.read(receiver)!.version);
  expect(ceiling.read(owner)!.expires).toBe(Date.now() + 60 * minute);
  expect(() => ceiling.extend(owner, ceiling.read(owner)!.version)).toThrow();
});

it("C77 重新配对来源和任一端脱敏变化均撤回双方，重启不恢复内存凭证", () => {
  const slots = setup(); connect(slots);
  expect(() => slots.read({ ...receiver, grant: "new-binding" })).toThrow();
  expect(slots.read(owner)).toBeUndefined();
  let hidden = false;
  const filtered = { ...receiver, redact: (s: string) => hidden ? s.replaceAll("原回答", "隐藏") : s };
  connect(slots, owner, filtered);
  hidden = true;
  expect(slots.read(owner)).toBeUndefined();
  hidden = false;
  expect(slots.read(filtered)).toBeUndefined();
  const { code, version } = connect(slots);
  slots.invalidate();
  expect(slots.read(owner)).toBeUndefined();
  expect(slots.read(receiver)).toBeUndefined();
  const restarted = setup();
  expect(() => restarted.inspect(receiver, code)).toThrow();
  expect(() => restarted.begin(receiver, version, "重启后接续")).toThrow();
});
