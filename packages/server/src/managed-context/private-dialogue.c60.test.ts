// SPDX-License-Identifier: GPL-3.0-or-later
// Offline only: volatile windows, fake clocks, no provider or transport.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Dialogues, type ChatAccess } from "./private-dialogue.ts";

const minute = 60_000;
const owner: ChatAccess = { audience: "console:owner", dotId: "dot", live: () => true, redact: s => s };
const receiver: ChatAccess = { ...owner, audience: "bot:receiver" };
const instances: Dialogues[] = [];
function setup() { const slots = new Dialogues(); instances.push(slots); return slots; }
function answer(slots: Dialogues, access = owner, version = "new", question = "原问题", reply = "原回答") {
  return slots.begin(access, version, question).finish(reply);
}
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-01-01T00:00:00Z")); });
afterEach(() => { for (const slots of instances.splice(0)) slots.invalidate(); vi.useRealTimers(); });

it("C60 回看和普通追问不自动延长默认十五分钟，仅保留三轮副本", () => {
  const slots = setup(), start = Date.now();
  let version = "new";
  for (let i = 0; i < 5; i++) {
    version = answer(slots, owner, version, "问题" + i, "回答" + i);
    vi.advanceTimersByTime(minute);
  }
  expect(slots.read(owner)).toMatchObject({ expires: start + 15 * minute, turns: 3 });
  const history = slots.history(owner, version);
  expect(history.map(pair => pair.answer)).toEqual(["回答2", "回答3", "回答4"]);
  history[0]!.answer = "外部修改";
  const snapshot = slots.read(owner)!;
  snapshot.latest!.answer = "外部修改";
  const pending = slots.begin(owner, version, "下一问");
  pending.history[0]!.question = "外部修改";
  pending.cancel();
  expect(slots.history(owner, version)).toEqual([
    { question: "问题2", answer: "回答2" }, { question: "问题3", answer: "回答3" }, { question: "问题4", answer: "回答4" },
  ]);
  vi.advanceTimersByTime(10 * minute);
  expect(slots.read(owner)).toBeUndefined();
  expect(() => slots.history(owner, version)).toThrow();
  expect(() => slots.extend(owner, version)).toThrow();
});

it("C60 主动延长每次最多十五分钟，总寿命一小时，旧版本和旧交接码均失效", () => {
  const slots = setup(), start = Date.now(), version = answer(slots);
  const oldCode = slots.share(owner, version);
  slots.extend(owner, version);
  expect(slots.read(owner)).toMatchObject({ expires: start + 30 * minute, turns: 1 });
  expect(slots.read(owner)!.version).not.toBe(version);
  expect(() => slots.extend(owner, version)).toThrow();
  expect(() => slots.begin(owner, version, "旧卡重放")).toThrow();
  expect(() => slots.inspect(receiver, oldCode)).toThrow();
  slots.extend(owner, slots.read(owner)!.version);
  slots.extend(owner, slots.read(owner)!.version);
  const last = slots.read(owner)!;
  expect(last.expires).toBe(start + 60 * minute);
  expect(last.extensionExpires).toBe(last.expires);
  expect(() => slots.extend(owner, last.version)).toThrow();
  vi.advanceTimersByTime(60 * minute);
  expect(slots.read(owner)).toBeUndefined();
  expect(() => slots.extend(owner, last.version)).toThrow();
});

it("C60 延长不超本设备授权，到期后重新授权不能恢复原版本", () => {
  const slots = setup(), start = Date.now(), limited = { ...owner, expires: start + 20 * minute };
  const version = answer(slots, limited);
  slots.extend(limited, version);
  const current = slots.read(limited)!;
  expect(current.expires).toBe(limited.expires);
  expect(() => slots.extend(limited, current.version)).toThrow();
  vi.advanceTimersByTime(20 * minute);
  const renewed = { ...limited, expires: Date.now() + 60 * minute };
  expect(slots.read(renewed)).toBeUndefined();
  expect(() => slots.begin(renewed, current.version, "重放")).toThrow();
});

it("C60 交接预览只披露轮数与时限，确认绑定源版本，失败不消费有效交接码", () => {
  const slots = setup(), version = answer(slots), code = slots.share(owner, version);
  const offer = slots.inspect(receiver, code);
  expect(offer).toEqual({ version, turns: 1, expires: Date.now() + 15 * minute, codeExpires: Date.now() + 3 * minute });
  expect(JSON.stringify(offer)).not.toMatch(/原问题|原回答|console:owner|odchat/);
  expect(slots.read(receiver)).toBeUndefined();
  expect(() => slots.take(receiver, code, "stale")).toThrow();
  slots.take(receiver, code, offer.version);
  expect(slots.history(receiver, slots.read(receiver)!.version)).toEqual([{ question: "原问题", answer: "原回答" }]);
  expect(() => slots.take({ ...receiver, audience: "third" }, code, version)).toThrow();
  expect(() => slots.share(receiver, slots.read(receiver)!.version)).toThrow();
});

it("C60 接收端需原端先延长，再主动延长副本；不会自动延长或超源授权", () => {
  const slots = setup(), start = Date.now(), version = answer(slots);
  const code = slots.share(owner, version);
  slots.take(receiver, code, slots.inspect(receiver, code).version);
  const child = slots.read(receiver)!;
  expect(() => slots.extend(receiver, child.version)).toThrow();
  slots.extend(owner, version);
  expect(slots.read(receiver)!.expires).toBe(start + 15 * minute);
  slots.extend(receiver, child.version);
  expect(slots.read(receiver)!.expires).toBe(start + 30 * minute);
  expect(() => slots.extend(receiver, slots.read(receiver)!.version)).toThrow();
  const root = slots.read(owner)!;
  answer(slots, owner, root.version, "源端新问题", "源端新回答");
  expect(slots.history(receiver, slots.read(receiver)!.version)).toEqual([{ question: "原问题", answer: "原回答" }]);
  const pending = slots.begin(receiver, slots.read(receiver)!.version, "在途问题");
  slots.clear(owner, slots.read(owner)!.version);
  expect(pending.valid()).toBe(false);
  expect(() => pending.finish("迟到回答")).toThrow();
  expect(slots.read(receiver)).toBeUndefined();
});

it("C60 接收端设备的剩余授权更短时只保留到该设备到期", () => {
  const slots = setup(), version = answer(slots), code = slots.share(owner, version);
  const short = { ...receiver, expires: Date.now() + 2 * minute };
  expect(slots.inspect(short, code).expires).toBe(short.expires);
  slots.take(short, code, version);
  expect(slots.read(short)!.expires).toBe(short.expires);
  expect(() => slots.extend(short, slots.read(short)!.version)).toThrow();
  vi.advanceTimersByTime(2 * minute);
  expect(slots.read(owner)).toBeDefined();
  expect(slots.read({ ...short, expires: Date.now() + minute })).toBeUndefined();
});

it("C60 生成中不能延长或交接，旧预览不能接收源端后续新版本", () => {
  const slots = setup(), version = answer(slots), code = slots.share(owner, version);
  const offer = slots.inspect(receiver, code), pending = slots.begin(owner, version, "追问");
  expect(() => slots.extend(owner, version)).toThrow();
  expect(() => slots.take(receiver, code, offer.version)).toThrow();
  const next = pending.finish("追答");
  const nextCode = slots.share(owner, next);
  expect(() => slots.take(receiver, nextCode, offer.version)).toThrow();
  expect(slots.read(receiver)).toBeUndefined();
  slots.take(receiver, nextCode, slots.inspect(receiver, nextCode).version);
  expect(slots.read(receiver)!.turns).toBe(2);
});

it("C60 撤权不靠下次读取才清除，授权恢复后仍不能重放旧内容和交接码", () => {
  const slots = setup();
  let live = true;
  const source = { ...owner, live: () => live }, version = answer(slots, source);
  slots.take(receiver, slots.share(source, version), version);
  const code = slots.share(source, version);
  live = false;
  vi.advanceTimersByTime(15_000);
  live = true;
  expect(slots.read(source)).toBeUndefined();
  expect(slots.read(receiver)).toBeUndefined();
  expect(() => slots.inspect(receiver, code)).toThrow();
  expect(() => slots.begin(source, version, "重放")).toThrow();
});

it("C60 脱敏规则变化会清除源和副本，敏感正文、跨 Dot 和过期码均不能接收", () => {
  const slots = setup();
  let hidden = false;
  const source = { ...owner, redact: (s: string) => hidden ? s.replaceAll("原回答", "隐藏") : s };
  const version = answer(slots, source), code = slots.share(source, version);
  expect(() => slots.inspect({ ...receiver, dotId: "other" }, code)).toThrow();
  expect(() => slots.inspect({ ...receiver, redact: s => s.replaceAll("原回答", "隐藏") }, code)).toThrow();
  slots.take(receiver, code, version);
  const revokedCode = slots.share(source, version);
  hidden = true;
  vi.advanceTimersByTime(15_000);
  hidden = false;
  expect(slots.read(source)).toBeUndefined();
  expect(slots.read(receiver)).toBeUndefined();
  expect(() => slots.inspect(receiver, revokedCode)).toThrow();
  const fresh = answer(slots, source), later = slots.share(source, fresh);
  vi.advanceTimersByTime(3 * minute);
  expect(() => slots.inspect(receiver, later)).toThrow();
});
