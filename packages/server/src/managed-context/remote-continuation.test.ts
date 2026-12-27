// SPDX-License-Identifier: GPL-3.0-or-later
import { randomBytes, randomUUID } from "node:crypto";
import { Script } from "node:vm";
import { expect, it, vi } from "vitest";
import { decide } from "@opendots/core";
import { type BotCard, type ConsolePermission } from "@opendots/contracts";
import { openDatabase } from "../db/database.ts";
import { SqliteStore } from "../store/sqlite-store.ts";
import { Projector } from "../store/projector.ts";
import { fx } from "../store/fixtures.ts";
import { CommandBus } from "../bus/command-bus.ts";
import { encryptValue, decryptValue } from "../secrets/crypto.ts";
import type { VaultManager } from "../secrets/manager.ts";
import { Access } from "../console/access.ts";
import { restrictedApp } from "../console/gateway.ts";
import { JS, HTML } from "../console/page.ts";
import type { Proposal } from "../http/goal-preview.ts";
import { Conversation } from "../messaging/conversation.ts";
import { RemoteContinuations, botContinuationSource, invalidateBotContinuations, type ContinuationAccess } from "./remote-continuation.ts";

const origin = "https://private.test:9443";
async function fixture() {
  const db = openDatabase(":memory:"), store = new SqliteStore(db), projector = new Projector(db);
  const clock = { now: () => new Date().toISOString(), nowMs: Date.now };
  const bus = new CommandBus({ db, store, clock, decide, ids: { newId: kind => kind + "_" + randomUUID() } });
  const key = randomBytes(32);
  const vault = { encrypt: (text: string) => encryptValue(key, text),
    decrypt: (text: string, nonce: string) => decryptValue(key, text, nonce), mode: () => "passphrase",
    verifyBotOwner: async (value: string) => { if (value !== "offline-test") throw Error("verification failed"); } } as VaultManager;
  for (const [id, role] of [["chief", "chief"], ["owner", "specialist"]] as const) {
    projector.upsert("dots", fx.dot({ id, role, name: id === "chief" ? "总管" : "专业负责人", charter: "只读整理",
      currentSessionId: id + "-session", projectIds: [] }));
    projector.upsert("dotSessions", fx.dotSession({ id: id + "-session", dotId: id }));
  }
  const item = (title: string, dependsOn: number[] = [], questions: string[] = []) => ({
    title, description: title + "只读，禁止发布", criteria: ["可核对依据"], dependsOn, questions, dotId: null, scope: null });
  const proposal: Proposal = { title: "接续目标", questions: ["需要什么格式"], globalQuestions: [], items: [
    item("先建"), item("补办甲", [0], ["需要什么格式"]), item("补办乙", [1]), item("补办丙", [2]),
  ] };
  const plan = vi.fn(async () => proposal);
  const deps = { db, store, bus, clock, vault, redact: (t: string) => t, open: () => true, plan };
  let access = new Access(deps, "测试主控"), app = restrictedApp(origin, access);
  const post = (path: string, body: unknown, cookie = "") => app.request(origin + path, { method: "POST",
    headers: { host: new URL(origin).host, origin, "x-od-console": "1", "content-type": "application/json", cookie }, body: JSON.stringify(body) });
  const target = () => access.info(origin).targets.find(t => t.label.startsWith("专业负责人"))!.id;
  async function pair(permissions: ConsolePermission[] = ["plan", "create"]) {
    const joined = await post("/join", { token: access.issue(), label: "手机" });
    const waiting = joined.headers.get("set-cookie")!.split(";")[0]!;
    const candidate = access.info(origin).candidates[0]!;
    access.approve({ action: "approve", id: candidate.id, check: candidate.check, hours: 1, maxUsd: 2,
      targets: [target()], permissions });
    const claimed = await post("/claim", {}, waiting);
    return { cookie: claimed.headers.get("set-cookie")!.split(";")[0]!, id: candidate.id };
  }
  async function partial(cookie: string) {
    const proposalId = randomUUID();
    expect((await post("/act", { id: proposalId, action: { op: "plan", target: target(), prompt: "原聊天绝不落库 marker-381" } }, cookie)).status).toBe(200);
    const receipt = randomUUID();
    const response = await post("/act", { id: receipt, action: { op: "register", proposal: proposalId, target: target(),
      assignments: [{ index: 0, target: target(), budget: 1 }] } }, cookie);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ state: "accepted", registered: [{ index: 0 }], remaining: [{ index: 1 }, { index: 2 }, { index: 3 }] });
    return receipt;
  }
  const pending = (cookie: string, action: object) => post("/continuations", action, cookie);
  function bot(platform: "telegram" | "qq", epoch = randomUUID()) {
    let active = true;
    const chat = new Conversation(deps, { platform, account: "me", botId: "offline", epoch,
      features: { buttons: false, markdown: false, stream: false, template: "" }, enabled: true, since: 0,
      secretName: "", allow: ["chief", "owner"], defaultDot: "chief" }, () => active, () => {});
    const cards: BotCard[] = [];
    chat.onSend = (_e, _k, output) => { if (output.visible()) { cards.push(output.card); output.register(["message"]); } };
    const send = (text: string, thread = "private") => chat.run({ kind: "message", account: "me", eventId: randomUUID(),
      at: Date.now(), thread, text }, randomUUID());
    const click = async (label: string, answer = "") => {
      // Long receipts intentionally page before exposing an operation.
      while (cards.at(-1)?.buttons.some(b => b.label.includes("继续查看下一页"))) {
        const ref = cards.at(-1)!.buttons.find(b => b.label.includes("继续查看下一页"))!.ref;
        await send("/do " + ref);
      }
      const button = cards.at(-1)?.buttons.find(b => b.label.includes(label));
      expect(button, JSON.stringify(cards.at(-1))).toBeDefined();
      await send("/do " + button!.ref + (answer ? " " + answer : ""));
    };
    return { chat, cards, send, click, epoch, revoke: () => { active = false; invalidateBotContinuations(db, platform, epoch); } };
  }
  return { db, store, projector, deps, plan, pair, partial, pending, post, target, bot,
    current: () => access, restart: () => { access.close(); access = new Access(deps, "测试主控"); app = restrictedApp(origin, access); },
    close: () => { access.close(); db.close(); key.fill(0); } };
}

it("C34 私网分批须主动留最小待办，重配对重新授权；密文不含原聊天或已建正文", async () => {
  const e = await fixture();
  try {
    const phone = await e.pair(), receipt = await e.partial(phone.cookie);
    expect(e.db.all("SELECT * FROM remote_continuations")).toEqual([]);
    const saved = await (await e.pending(phone.cookie, { action: "save", receipt, shared: true, confirmed: true })).json() as { id: string; version: string; items: [{ registered: string }, ...unknown[]] };
    expect(saved.items).toMatchObject([{ registered: expect.any(String) }, { title: "补办甲" }, { title: "补办乙" }, { title: "补办丙" }]);
    expect(JSON.stringify(saved)).not.toContain("sessionId");
    const raw = JSON.stringify(e.db.all("SELECT * FROM remote_continuations"));
    for (const text of ["marker-381", "补办甲", "只读，禁止发布", "confirmed"]) expect(raw).not.toContain(text);
    expect(e.plan).toHaveBeenCalledTimes(1);
    e.restart();
    expect((await e.pending(phone.cookie, { action: "read", id: saved.id })).status).toBe(401);
    const reader = await e.pair([]);
    expect((await e.pending(reader.cookie, { action: "read", id: saved.id })).status).toBe(403);
    const renewed = await e.pair();
    expect(await (await e.pending(renewed.cookie, { action: "read", id: saved.id })).json()).toMatchObject({ id: saved.id, version: saved.version });
    expect(e.store.find("agents", {})).toHaveLength(0);
    expect(() => new Script(JS)).not.toThrow();
    expect(HTML).toContain('id="listContinuations"');
  } finally { e.close(); }
});

it("C35 浏览器留存后 Telegram、QQ 与另一浏览器按原序号跨端补办并保留总 Dot 和前置", async () => {
  const e = await fixture();
  try {
    const phone = await e.pair(), receipt = await e.partial(phone.cookie);
    const saved = await (await e.pending(phone.cookie, { action: "save", receipt, shared: true, confirmed: true })).json() as { id: string; version: string; items: [{ registered: string }, ...unknown[]] };
    for (const [platform, number] of [["telegram", 2], ["qq", 3]] as const) {
      const b = e.bot(platform);
      await b.send("/continue " + saved.id); await b.click("选择本次补办项"); await b.click("原第 " + number + " 项");
      if (number === 2) await b.click("填写答案", "清单，不得发布");
      await b.click("专业负责人"); await b.click("资料任务"); await b.click("确认追加到原目标");
      expect(b.cards.at(-1)!.title).toBe("已追加到原目标");
    }
    const other = await e.pair();
    const fresh = await (await e.pending(other.cookie, { action: "read", id: saved.id })).json() as { id: string; version: string; items: [{ registered: string }, ...unknown[]] };
    const append = { action: "append", id: fresh.id, version: fresh.version, command: randomUUID(), index: 3,
      target: e.target(), budget: 1, answers: [], globalAnswers: [], confirmed: true };
    expect(await (await e.pending(other.cookie, append)).json()).toMatchObject({ state: "accepted", continuation: {
      items: [{ registered: expect.any(String) }, { registered: expect.any(String) }, { registered: expect.any(String) }, { registered: expect.any(String) }],
    } });
    // Replaying the exact browser request cannot add a fifth item.
    expect((await e.pending(other.cookie, append)).status).toBe(409);
    const orders = e.store.find("workOrders", {}), byTitle = new Map(orders.map(o => [o.title, o]));
    expect(orders).toHaveLength(4);
    for (const [title, previous] of [["补办甲", "先建"], ["补办乙", "补办甲"], ["补办丙", "补办乙"]] as const)
      expect(byTitle.get(title)!.managed!.dependsOn).toEqual([byTitle.get(previous)!.id]);
    expect(new Set(orders.map(o => o.managed!.goalId)).size).toBe(1);
    expect(orders.every(o => o.managed!.coordination?.coordinatorId === "chief" && !o.managed!.accepted && !o.managed!.agentId)).toBe(true);
    expect(e.plan).toHaveBeenCalledTimes(1);
    expect(e.store.find("agents", {})).toEqual([]);
  } finally { e.close(); }
});

it("C36 未同意跨端不披露；撤设备、来源代次与目标版本变化拒绝旧卡和重放", async () => {
  const e = await fixture();
  try {
    const phone = await e.pair(), receipt = await e.partial(phone.cookie);
    const saved = await (await e.pending(phone.cookie, { action: "save", receipt, shared: false, confirmed: true })).json() as { id: string; version: string; items: [{ registered: string }, ...unknown[]] };
    const other = await e.pair();
    expect((await e.pending(other.cookie, { action: "read", id: saved.id })).status).toBe(409);
    const b = e.bot("telegram"); await b.send("/continue " + saved.id);
    expect(b.cards.at(-1)!.title).toBe("无法恢复这份待办");
    e.current().revoke(phone.id);
    expect((await e.pending(phone.cookie, { action: "read", id: saved.id })).status).toBe(401);
    expect(e.db.all("SELECT * FROM remote_continuations")).toHaveLength(0);
    const receipt2 = await e.partial(other.cookie);
    const shared = await (await e.pending(other.cookie, { action: "save", receipt: receipt2, shared: true, confirmed: true })).json() as { id: string; version: string; items: [{ registered: string }, ...unknown[]] };
    const w = e.store.get("workOrders", shared.items[0].registered)!;
    e.projector.upsert("workOrders", { ...w, managed: { ...w.managed!, revision: 2 } });
    expect((await e.pending(other.cookie, { action: "read", id: shared.id })).status).toBe(409);
    e.projector.upsert("workOrders", w);
    const chief = e.store.get("dots", "chief")!;
    e.projector.upsert("dots", { ...chief, contextGeneration: (chief.contextGeneration ?? 1) + 1 });
    expect((await e.pending(other.cookie, { action: "read", id: shared.id })).status).toBe(403);
    await b.send("/continue " + shared.id);
    expect(b.cards.at(-1)!.title).toBe("无法恢复这份待办");
    expect(e.store.find("workOrders", {})).toHaveLength(2);
  } finally { e.close(); }
});

it("C37 已登记而接续写回中断，重启按原回执恢复映射；原私聊重启保留查询且不恢复批准", async () => {
  const e = await fixture();
  try {
    const phone = await e.pair(), receipt = await e.partial(phone.cookie);
    const initial = await (await e.pending(phone.cookie, { action: "save", receipt, shared: true, confirmed: true })).json() as { id: string; version: string; items: [{ registered: string }, ...unknown[]] };
    const saved = new RemoteContinuations(e.db, e.deps.vault, e.store);
    const access: ContinuationAccess = { source: "console:" + phone.id, channel: "console", visible: () => true, chief: id => id === "chief" };
    const payload = saved.prepare(initial.id, initial.version, access, 1, ["清单"], [], {
      dotId: "owner", scope: { kind: "materials" }, title: "忽略", description: "忽略", criteria: ["忽略"],
    }, 1);
    const command = "cmd:console:" + phone.id + ":" + randomUUID();
    const declined = command + ":declined";
    saved.reserve(initial.id, initial.version, declined, 1, access);
    expect(saved.read(initial.id, access).busy).toBe(true);
    expect(() => saved.reserve(initial.id, initial.version, command, 1, access)).toThrow();
    const outcome = await e.deps.bus.submitGuarded({ actor: "user", commandId: declined, issuedAt: e.deps.clock.now(),
      body: { type: "goal.extend", payload } }, () => false);
    expect(outcome.status).toBe("rejected");
    expect(e.store.receipt(declined)).toBeFalsy();
    saved.rejected(initial.id, declined);
    expect(saved.read(initial.id, access).busy).toBe(false);
    saved.reserve(initial.id, initial.version, command, 1, access);
    expect((await e.deps.bus.submitGuarded({ actor: "user", commandId: command, issuedAt: e.deps.clock.now(),
      body: { type: "goal.extend", payload } }, () => saved.reserved(initial.id, command, access))).status).toBe("accepted");
    // Simulate interruption before the adapter updates its saved index map.
    expect(e.db.get<{ command: string }>("SELECT command FROM remote_continuations WHERE id=?", initial.id)!.command).toBe(command);
    const restarted = new RemoteContinuations(e.db, e.deps.vault, e.store);
    const restored = restarted.read(initial.id, access);
    expect(restored.draft.items[1]).toMatchObject({ registered: expect.any(String) });
    expect(restored.busy).toBe(false);
    expect(e.store.find("workOrders", {})).toHaveLength(2);
    expect(() => restarted.prepare(initial.id, initial.version, access, 1, ["清单"], [], payload.item, 1)).toThrow();
    const b = e.bot("qq"), source = botContinuationSource("qq", b.epoch) + ":private";
    // Persisted binding revocation clears all original topics without reading plaintext.
    e.db.run("UPDATE remote_continuations SET source=? WHERE id=?", source, initial.id);
    b.revoke();
    expect(e.db.all("SELECT * FROM remote_continuations")).toHaveLength(0);
    expect(e.store.find("agents", {})).toEqual([]);
  } finally { e.close(); }
});

it.each(["telegram", "qq"] as const)("C35/C37 %s 原话题显式留存后同绑定重建可接续，其他话题不能读取", async platform => {
  const e = await fixture();
  try {
    const first = e.bot(platform);
    await first.send("/plan 私聊原文 marker-932 不进入持久化待办");
    await first.click("生成提案");
    await vi.waitFor(() => expect(first.cards.at(-1)!.title).toContain("第 1/4 项"));
    await first.click("选择负责人"); await first.click("专业负责人"); await first.click("资料任务"); await first.click("确认此项");
    await first.click("暂缓本项"); await first.click("保留待办"); await first.click("保留待办");
    await first.click("确认全部建单");
    expect(e.db.all("SELECT * FROM remote_continuations")).toHaveLength(0);
    await first.click("仅为本话题保存待办");
    const row = e.db.get<{ id: string; ciphertext: string }>("SELECT id,ciphertext FROM remote_continuations")!;
    expect(row).toBeDefined();
    expect(row.ciphertext).not.toContain("marker-932");
    const restarted = e.bot(platform, first.epoch);
    await restarted.send("/continue " + row.id, "another-topic");
    expect(restarted.cards.at(-1)!.title).toBe("无法恢复这份待办");
    await restarted.send("/continue " + row.id);
    expect(restarted.cards.at(-1)!.title).toContain("原目标接续");
    await restarted.click("选择本次补办项"); await restarted.click("原第 2 项");
    await restarted.click("填写答案", "重新回答，仅清单");
    await restarted.click("专业负责人"); await restarted.click("资料任务"); await restarted.click("确认追加到原目标");
    expect(restarted.cards.at(-1)!.title).toBe("已追加到原目标");
    expect(e.store.find("workOrders", {})).toHaveLength(2);
    expect(e.store.find("agents", {})).toHaveLength(0);
    expect(e.plan).toHaveBeenCalledTimes(1);
  } finally { e.close(); }
});

it("C34 C35 QQ 登记、Telegram 同目标逐项补办、私网逐项核验，连贯交付但不沿用审批", async () => {
  const e = await fixture();
  try {
    const first = e.bot("qq");
    await first.send("/plan 整理清单");
    await first.click("生成提案");
    await vi.waitFor(() => expect(first.cards.at(-1)!.title).toContain("第 1/4 项"));
    await first.click("选择负责人"); await first.click("专业负责人"); await first.click("资料任务"); await first.click("确认此项");
    await first.click("暂缓本项"); await first.click("保留待办"); await first.click("保留待办");
    await first.click("确认全部建单");
    await first.click("保存并允许获准本人端接续");
    const row = e.db.get<{ id: string }>("SELECT id FROM remote_continuations")!;
    const second = e.bot("telegram");
    for (const i of [2, 3, 4]) {
      await second.send("/continue " + row.id);
      await second.click("选择本次补办项"); await second.click("原第 " + i + " 项");
      if (i === 2) await second.click("填写答案", "清单");
      await second.click("专业负责人"); await second.click("资料任务"); await second.click("确认追加到原目标");
      expect(second.cards.at(-1)!.title).toBe("已追加到原目标");
    }
    const browser = await e.pair(["review"]);
    const active = e.store.find("workOrders", {});
    expect(active).toHaveLength(4);
    expect(new Set(active.map(w => w.managed!.goalId)).size).toBe(1);
    const ids = active[0]!.managed!.members!;
    for (const id of ids) {
      const order = e.store.get("workOrders", id)!;
      const action = { op: "review", id, revision: 1, criterionId: order.managed!.criteria[0]!.id,
        status: "passed", evidence: "本人逐项核对 " + order.title };
      const command = randomUUID();
      expect(await (await e.post("/act", { id: command, action }, browser.cookie)).json()).toMatchObject({ state: "pending" });
      const access = e.current(), approvals = access.info(origin).approvals;
      expect(approvals).toHaveLength(1);
      expect(e.store.get("workOrders", id)?.status).not.toBe("completed");
      await access.verify(approvals[0]!.id, "offline-test", () => true);
      expect(e.store.get("workOrders", id)?.status).toBe("completed");
      await expect(access.verify(approvals[0]!.id, "offline-test", () => true)).rejects.toThrow();
    }
    expect(second.chat.goalProgress(ids[0]!)).toMatchObject({ terminal: true, waiting: false });
    expect(e.store.find("agents", {})).toHaveLength(0);
    expect(e.plan).toHaveBeenCalledTimes(1);
  } finally { e.close(); }
});

it.each([false, true])("C34 清除内容同时作废原登记回执的待办副本，已保存=%s", async saved => {
  const e = await fixture();
  try {
    const { cookie } = await e.pair(), receipt = await e.partial(cookie);
    const save = () => e.pending(cookie, { action: "save", receipt, shared: true, confirmed: true });
    if (saved) expect((await save()).status).toBe(200);
    e.current().invalidateContent();
    const status = await (await e.post("/receipt", { id: receipt }, cookie)).json();
    expect(status).toMatchObject({ state: "accepted" });
    expect(status).not.toHaveProperty("remaining");
    expect(status).not.toHaveProperty("registered");
    expect((await save()).status).toBe(403);
    expect(e.db.all("SELECT * FROM remote_continuations")).toEqual([]);
  } finally { e.close(); }
});
