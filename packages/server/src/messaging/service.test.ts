// SPDX-License-Identifier: GPL-3.0-or-later
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { CODEX_CAPABILITIES, type BotCard, type BotEvent, type BotView } from "@opendots/contracts";
import { Projector } from "../store/projector.ts";
import { createOpenDots } from "../app.ts";
import { createFaux, Gate, gated } from "../dot/testing/faux.ts";
import { createProcessManager } from "../process/index.ts";
import { TEST_KDF, TEST_KDF_LIMITS } from "../secrets/testing.ts";
import { plainSimulator, type Hooks } from "./transport.ts";
import { createMessaging, type Binding, type BotDeps } from "./service.ts";
import { Conversation } from "./conversation.ts";
import { StatusOutbox, statusAnchor } from "./outbox.ts";

const mock = vi.hoisted(() => {
  const sent: { e: BotEvent; card: BotCard; id: string; edit?: string }[] = [];
  const received: Hooks[] = [];
  const ack = vi.fn(async () => {});
  const beforeSend = vi.fn(async (_signal: AbortSignal) => {});
  const refused: ("unknown" | "rejected")[] = [];
  const make = ({ platform }: { platform: string }) => ({
    capabilities: { edit: platform === "telegram", replyMs: platform === "qq" ? 300_000 : null },
    listen: async (h: Hooks) => { received.push(h); h.ready(true, "mock"); },
    send: async (e: BotEvent, card: BotCard, signal: AbortSignal, edit?: string, visible = () => true) => {
      await beforeSend(signal);
      if (!visible()) return { state: "expired", superseded: true };
      const state = refused.shift();
      if (state) return { state };
      const id = String(sent.length + 1);
      sent.push({ e, card, id, edit });
      return { state: "sent", id, index: platform === "qq" ? "idx-" + id : undefined };
    }, ack,
  });
  return { make, sent, received, ack, beforeSend, refused };
});
vi.mock("./telegram.ts", () => ({ telegram: mock.make }));
vi.mock("./qq.ts", () => ({ qq: mock.make }));

it.each(["telegram", "qq"])("private %s through real authenticated HTTP, vault, command bus and SQLite", async platform => {
  mock.sent.length = 0;
  mock.received.length = 0;
  mock.refused.length = 0;
  mock.ack.mockClear();
  const root = mkdtempSync(join(tmpdir(), "od-private-bot-"));
  const { faux, streamSimple } = createFaux();
  const inputs: string[] = [];
  const reply = "请补充离线运行记录";
  faux.setResponses([fauxAssistantMessage(reply)]);
  const app = createOpenDots({
    dataDir: join(root, "data"), masterKeyFile: join(root, "keys", "master.key"), port: 0,
    hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(root, "home") },
    watchdog: false, createDriver: () => ({
      capabilities: CODEX_CAPABILITIES,
      probe: async () => ({ version: "fixture", loggedIn: true, models: [], windowsSandbox: null, message: null }),
    }) as never,
    dot: {
      resolveModel: async () => ({ model: faux.getModel() }),
      streamSimple: (model, context, options) => {
        inputs.push(JSON.stringify(context));
        return streamSimple(model, context, options);
      },
    },
    processManager: deps => createProcessManager({ ...deps, linux: { force: "pgroup" } }),
    vault: { kdf: { params: TEST_KDF, limits: TEST_KDF_LIMITS } },
  });
  try {
    await app.start();
    const origin = "http://127.0.0.1:" + app.http!.port;
    const path = origin + "/api/v1/private-bots/" + platform;
    const paired = await fetch(app.pairing!.issue(), { redirect: "manual" });
    const Cookie = paired.headers.get("set-cookie")!.split(";")[0]!;
    const api = async (input?: object, expected = 200) => {
      const response = await fetch(path, { method: input ? "POST" : "GET", body: input && JSON.stringify(input),
        headers: { Origin: origin, Cookie, "Content-Type": "application/json" } });
      const body = await response.json() as BotView;
      expect(response.status, JSON.stringify(body)).toBe(expected);
      return body;
    };
    expect((await fetch(path)).status).toBe(401);
    expect((await api()).enabled).toBe(false);
    expect(mock.received).toHaveLength(0);
    const project = await app.run("user", { type: "project.create", payload: { name: "离线样本", rootPath: root } });
    if (project.status !== "accepted") throw Error(project.message);
    const { projectId } = project.result as { projectId: string };
    for (const name of ["红", "蓝"]) {
      const result = await app.run("user", { type: "dot.create", payload: { name, projectIds: [projectId],
        allowHostAgents: true, model: { provider: "fake", modelId: "fake", reasoning: null } } });
      expect(result.status, JSON.stringify(result)).toBe("accepted");
    }
    const dots = (await api()).dots;
    const original = dots[0]!.id;
    const second = dots[1]!.id;
    const chief = await app.run("user", { type: "dot.create", payload: {
      name: "统筹", role: "chief", model: { provider: "fake", modelId: "fake", reasoning: null },
    } });
    if (chief.status !== "accepted") throw Error(chief.message);
    const chiefId = (chief.result as { dotId: string }).dotId;
    const credential = platform === "telegram" ? "123:fake-private-key" : "fake-qq-secret";
    const config = { action: "configure", botId: "123", allow: [original, second, chiefId], defaultDot: original, disclose: true,
      features: { markdown: false, stream: false, template: "", buttons: true } };
    await api({ ...config, credential, allow: [] }, 400);
    const configured = await api({ ...config, credential });
    expect(configured.connected).toBe(true);
    expect(JSON.stringify(configured)).not.toContain(credential);
    const secret = app.store.secretNames().find(n => n.startsWith("od-private-bot."))!;
    expect(secret).toBeTruthy();
    expect(app.vault.reveal(secret)).toBeNull();
    expect(JSON.stringify(app.db.all("SELECT * FROM private_bots"))).not.toContain(credential);
    const hooks = () => mock.received.at(-1)!;
    let seq = 0;
    const event = (text: string, account = "owner"): BotEvent =>
      ({ kind: "message", eventId: "in" + ++seq, at: Date.now(), text, account, thread: "" });
    // A ten-second progress update can arrive between a command and the next
    // assertion. Only its own inbound event may supply a command card.
    let lastInput: BotEvent;
    let offset = 0;
    const replyFor = (input = lastInput, start = offset) => mock.sent.findLast((msg, index) =>
      index >= start && msg.e.eventId === input.eventId && msg.e.account === input.account && msg.e.thread === input.thread)!;
    const send = async (e: string | BotEvent) => {
      const input = typeof e === "string" ? event(e) : e;
      const start = mock.sent.length;
      lastInput = input;
      offset = start;
      await hooks().accept(input);
      await new Promise<void>(resolve => setImmediate(resolve));
      return replyFor(input, start);
    };
    const button = (label: string, latest = replyFor()) => {
      const action = latest.card.buttons.find(b => b.label.includes(label));
      expect(action, JSON.stringify(latest.card)).toBeDefined();
      return { ...event(""), kind: "callback" as const, ref: action!.ref, replyTo: latest.id };
    };
    const plain = async (label: string) => {
      const latest = replyFor();
      let rendered = "";
      const adapter = plainSimulator(text => { rendered = text; });
      await adapter.send(latest.e, latest.card, hooks().signal);
      const line = rendered.split("\n").find(s => s.includes(label) && s.includes("/do "));
      expect(line, rendered).toBeDefined();
      return line!.slice(line!.indexOf("/do "));
    };
    await send("/tasks");
    await send("/bind wrong");
    expect(mock.sent).toHaveLength(0);
    const invitation = (await api({ action: "invite" })).invitation!;
    await send(invitation);
    await send(event(invitation, "other"));
    const candidate = (await api()).candidate!;
    expect(candidate.account).toBe("owner");
    await api({ action: "confirm", account: candidate.account, challenge: "wrong" }, 409);
    await api({ action: "confirm", account: candidate.account, challenge: candidate.challenge });
    await send(event("/help", "other"));
    expect(mock.sent).toHaveLength(1);
    expect((await send("/sta")).card.lines).toContain("/status");
    expect((await send("/help")).card.lines.join(" ")).not.toMatch(/\/plan|\/dispatch|\/ask|\/cancel/);
    expect((await send("/dis")).card.lines).toEqual(["/help"]);
    expect((await send("/sett")).card.lines).toContain("/settings");
    expect((await send("/settings patrol 5")).card.title).toContain("不能在聊天中写入配置");
    await send("/default " + second);
    const setDefault = await plain("设为默认");
    await send({ ...event(setDefault), thread: "other" });
    expect((await api()).defaultDot).toBe(original);
    await send(setDefault);
    expect((await api()).defaultDot).toBe(second);
    const settings = (await send("/settings")).card.lines;
    expect(settings[0]).toContain(dots[0]!.name);
    expect(settings[1]).toContain(dots[1]!.name);
    expect((await send({ ...event("/settings"), thread: "fresh" })).card.lines[0]).toContain(dots[1]!.name);
    expect((await send(setDefault)).card.title).toContain("失效");
    await send("/default " + original);
    await send(button("设为默认"));
    // C55: without a task card, conversational text must not open task intake.
    {
      const before = JSON.stringify(app.store.find("workOrders", {}));
      const calls = inputs.length;
      for (const text of ["你好", "今天怎么样？", "请解释一下方案", "现在已经改成只打包了", "他说先别继续", "举例：修改按钮", "不要创建任务", "分项提议：本单巡检改为 30 分钟；全局并发改为 4"]) {
        const result = await send(text);
        expect(result.card.title, text).not.toMatch(/选择目标|确认登记|确认请求总 Dot/);
        expect(result.card.buttons.some(b => /建单|保存修订|生成提案/.test(b.label)), text).toBe(false);
        expect(JSON.stringify(app.store.find("workOrders", {})), text).toBe(before);
        expect(inputs, text).toHaveLength(calls);
      }
    }
    await send("核对分页 | " + "😀".repeat(499) + " | 末项不得截断");
    const firstPage = await send(await plain("资料任务"));
    expect(firstPage.card.buttons.map(b => b.label)).toEqual(["继续查看下一页"]);
    const nextPage = await plain("继续查看");
    expect((await send({ ...event(nextPage), replyTo: "incorrect" })).card.title).toContain("失效");
    const lastPage = await send(nextPage);
    expect(lastPage.card.lines.join("")).toContain("末项不得截断");
    expect(lastPage.card.buttons[0]?.label).toBe("确认建单");
    expect(app.store.find("workOrders", {})).toHaveLength(0);
    await send("只做离线检查 | 说明未验证项");
    await send(button("资料任务"));
    const create = button("确认建单");
    await send({ ...create, account: "other" });
    expect(mock.ack).not.toHaveBeenCalledWith(expect.objectContaining({ account: "other" }), expect.anything());
    // T47：慢事务尚未写入，平台已收到有效按钮的唯一回执。
    const gateCreate = new Gate();
    const submitCreate = app.bus.submitGuarded.bind(app.bus);
    const stalled = vi.spyOn(app.bus, "submitGuarded").mockImplementationOnce(async (cmd, guard) => {
      await gateCreate.wait(hooks().signal);
      return submitCreate(cmd, guard);
    });
    mock.ack.mockClear();
    const creating = send(create);
    let nextCallback: Promise<void>;
    try {
      await gateCreate.entered;
      expect(mock.ack).toHaveBeenCalledExactlyOnceWith(create, hooks().signal);
      const count = mock.sent.length;
      const follow = { ...create, eventId: "same-batch", ref: "expired" };
      nextCallback = hooks().accept(follow);
      await hooks().accept(follow);
      expect(mock.ack).toHaveBeenLastCalledWith(follow, hooks().signal);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(mock.sent).toHaveLength(count);
      expect(app.store.find("workOrders", {})).toHaveLength(0);
    } finally { gateCreate.open(); stalled.mockRestore(); }
    await creating;
    await nextCallback;
    await vi.waitFor(() => expect(mock.sent.at(-1)?.card.title).toContain("失效"));
    expect(app.store.find("workOrders", {})).toHaveLength(1);
    const accepted = mock.sent.at(-2)!;
    expect(accepted.card.lines.join(" ")).toContain(platform === "telegram" ? "Telegram 本人私聊" : "QQ 本人私聊");
    const pause = button("暂停", accepted);
    const beforeDuplicate = mock.sent.length;
    await send(create);
    expect(mock.ack).toHaveBeenCalledTimes(2);
    expect(mock.sent).toHaveLength(beforeDuplicate);
    await send({ ...create, eventId: "duplicate" });
    expect(app.store.find("workOrders", {})).toHaveLength(1);
    const id = app.store.find("workOrders", {})[0]!.id;
    expect((await send("/ask " + id + " 需要哪些信息")).card.title).toContain("确认向");
    const ask = button("确认提问");
    expect(app.store.find("deliveries", { dotId: original }).some(d => d.managed?.audience)).toBe(false);
    expect(inputs).toEqual([]);
    expect((await send(ask)).card.title).toContain("已提交私聊提问");
    const question = app.store.find("deliveries", { dotId: original }).find(d => d.managed?.audience);
    expect(question?.managed?.audience).toMatch(/^bot:[a-f0-9]{64}$/);
    expect(question?.text).toBe("需要哪些信息");
    await vi.waitFor(() => expect(app.store.find("deliveries", { dotId: original }).some(
      d => d.attrs.reply_to === question!.id && d.text === reply,
    )).toBe(true), { timeout: 5000 });
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toContain("需要哪些信息");
    expect(inputs[0]).not.toMatch(/只做离线检查|说明未验证项|fake-private-key|fake-qq-secret/);
    expect(JSON.stringify(mock.sent)).not.toContain(reply);
    expect((await send("/reply " + id)).card.lines.join(" ")).toContain(reply);
    expect((await send(button("刷新私聊回复"))).card.lines.join(" ")).toContain(reply);
    expect(inputs).toHaveLength(1);
    const foreign = await send({ ...event("/reply " + id), thread: "another-thread" });
    expect(JSON.stringify(foreign)).not.toContain(reply);
    expect(foreign.card.lines.join(" ")).toContain("尚未提问");
    await send("/ask " + id + " 不应重放");
    const staleQuestion = button("确认提问");
    await send("/use " + second);
    expect((await send({ ...event("/status"), replyTo: accepted.id })).card.lines.join(" ")).toContain(dots[0]!.name);
    const short = accepted.card.title.split(" ").at(-1)!;
    expect(short).toMatch(/^[0-9A-F]{8}$/);
    for (const text of ["进度如何？", "看看验收证据", "费用多少？"]) {
      const read = await send({ ...event(text), replyTo: accepted.id });
      expect(read.card.title).toContain(short);
      expect(read.card.lines.join(" ")).toContain(dots[0]!.name);
      expect(read.card.lines.join(" ")).toContain(text.includes("证据") ? "说明未验证项" : "已计量 USD");
    }
    // C54: even a remotely revisable card is not implicit permission to revise.
    {
      const before = JSON.stringify(app.store.get("workOrders", id));
      const calls = inputs.length;
      const agents = app.store.find("agents", {}).length;
      const requests = JSON.stringify(app.store.find("requests", {}));
      for (const text of ["刚才那个版本发了吗？", "这个任务的验收证据"]) {
        const read = await send({ ...event(text), replyTo: accepted.id });
        expect(read.card.lines.join(" "), text).toContain("说明未验证项");
        expect(read.card.buttons.map(b => b.label)).not.toContain("查看验收证据");
      }
      for (const text of ["创作一首诗", "你先做着，另外讲讲缓存"]) {
        const answer = await send({ ...event(text), replyTo: accepted.id });
        expect(answer.card.buttons.map(b => b.label), text).toContain("确认独立问答");
      }
      const material = await send({ ...event("解释一下下面这句话：\n暂停当前任务"), replyTo: accepted.id });
      expect(material.card.buttons.map(b => b.label)).toContain("确认提问");
      expect(JSON.stringify(app.store.get("workOrders", id))).toBe(before);
      expect(inputs).toHaveLength(calls);
      for (const text of ["为什么失败？", "如何修复这个错误？", "怎么解决这次失败？", "进度如何？", "解释一下这个报错", "请解释一下方案", "刚才那个版本发了吗？", "修复为什么这么慢？", "现在已经改成只打包了", "修改按钮已经完成", "不要修改要求", "他说修改要求", "引用：把发布改成只打包", "改派还是暂停？", "分项提议：本单巡检改为 30 分钟；全局并发改为 4"]) {
        const result = await send({ ...event(text), replyTo: accepted.id });
        if (["为什么失败？", "如何修复这个错误？", "怎么解决这次失败？", "请解释一下方案"].includes(text))
          expect(result.card.buttons.map(b => b.label), text).toContain("确认提问");
        if (text === "进度如何？") expect(result.card.buttons.map(b => b.label)).not.toContain("确认提问");
        expect(result.card.buttons.some(b => /保存修订|保存要求修订|生成提案|确认建单/.test(b.label)), text).toBe(false);
        expect(JSON.stringify(app.store.get("workOrders", id)), text).toBe(before);
        expect(inputs, text).toHaveLength(calls);
        expect(app.store.find("agents", {}), text).toHaveLength(agents);
        expect(JSON.stringify(app.store.find("requests", {})), text).toBe(requests);
      }
    }
    expect((await send({ ...event("进度如何？"), thread: "other", replyTo: accepted.id })).card.title).toContain("无法确认引用");
    const locator = await send("/open " + short.toLowerCase());
    expect(locator.card.lines.join(" ")).toContain("私网浏览器可搜索短号 " + short);
    expect(JSON.stringify(locator.card)).not.toMatch(/https?:\/\//);
    expect(app.store.get("workOrders", id)?.managed).toMatchObject({ revision: 1, paused: false });
    expect(inputs).toHaveLength(1);
    await send(pause);
    expect(app.store.get("workOrders", id)?.managed?.paused).toBe(true);
    const resume = button("恢复");
    expect((await send({ ...event("进度如何？"), replyTo: accepted.id })).card.title).toContain("版本不一致");
    expect((await send(staleQuestion)).card.title).toContain("失效");
    const browser = await app.run("user", { type: "work_order.control", payload: { workOrderId: id, revision: 2, action: "resume" } });
    expect(browser.status).toBe("accepted");
    expect((await send(resume)).card.title).toContain("失效");
    expect(app.store.get("workOrders", id)?.managed?.revision).toBe(3);
    {
      // A process restart may replace only a definitely unsent reply with a
      // freshly authorized status. No original input, answer or action returns.
      const deps: BotDeps = { db: app.db, store: app.store, clock: app.clock, vault: app.vault,
        bus: app.bus, redact: text => text, open: () => app.gate() === "open" };
      const cfg: Binding = JSON.parse(app.db.get<{ config: string }>(
        "SELECT config FROM private_bots WHERE platform=?", platform)!.config);
      const chat = new Conversation(deps, cfg, () => true, () => {});
      const state = chat.progress(id)!;
      expect(state.revision).toBe(3);
      const outbox = new StatusOutbox(app.db);
      const anchor = event("private-input-must-never-be-persisted");
      const queued = { key: "offline-recovery", epoch: cfg.epoch, ...statusAnchor(anchor), target: id,
        revision: state.revision, session: state.session, expires: Date.now() + 60_000 };
      app.db.run("INSERT INTO bot_receipts(key,epoch,thread,at,state) VALUES(?,?,?,?,'unknown')",
        queued.key, cfg.epoch, anchor.thread, Date.now());
      expect(outbox.enqueue(queued)).toBe(true);
      expect(outbox.enqueue({ ...queued, key: "unknown-recovery" })).toBe(true);
      expect(outbox.begin("unknown-recovery")).toBe(true);
      expect(outbox.enqueue({ ...queued, key: "stale-recovery", revision: state.revision - 1 })).toBe(true);
      expect(outbox.enqueue({ ...queued, key: "foreign-recovery", account: "other-owner" })).toBe(true);
      expect(outbox.enqueue({ ...queued, key: "session-recovery", session: "old-session" })).toBe(true);
      const count = mock.sent.length;
      const recovered = createMessaging(deps);
      try {
        recovered.start();
        await vi.waitFor(() => expect(mock.sent.length).toBe(count + 1));
        const status = mock.sent.at(-1)!;
        expect(status.e).toMatchObject({ eventId: anchor.eventId, account: "owner", thread: anchor.thread });
        expect(status.card.lines.join(" ")).toContain("原回复未开始发送");
        expect(status.card.buttons).toEqual([]);
        expect(JSON.stringify(status)).not.toMatch(/private-input-must-never-be-persisted|需要哪些信息|请补充离线运行记录|确认提问/);
        expect(JSON.stringify(app.db.all("SELECT * FROM bot_status_outbox"))).not.toContain("private-input-must-never-be-persisted");
        expect(app.db.get<{ state: string }>("SELECT state FROM bot_status_outbox WHERE key='unknown-recovery'")?.state).toBe("unknown");
        for (const key of ["stale-recovery", "foreign-recovery", "session-recovery"])
          expect(app.db.get<{ state: string }>("SELECT state FROM bot_status_outbox WHERE key=?", key)?.state).toBe("expired");
        recovered.stop();
        recovered.start();
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(mock.sent).toHaveLength(count + 1);
        const quotedStatus = await send({ ...event("进度如何？"), replyTo: platform === "qq" ? "idx-" + status.id : status.id });
        expect(quotedStatus.card.title).toContain(short);
      } finally { recovered.stop(); }
      // Restore the original mocked listener for subsequent test inputs.
      mock.received.push(mock.received.find(h => !h.signal.aborted)!);
    }
    {
      const marker = "ordinary-marker-only-on-page-two";
      const longReply = "记录".repeat(550) + marker;
      faux.setResponses([fauxAssistantMessage(longReply)]);
      await send("/ask " + id + " 长回复");
      await send(button("确认提问"));
      await vi.waitFor(() => expect(app.store.find("deliveries", { dotId: original }).some(
        d => d.text === longReply,
      )).toBe(true), { timeout: 5000 });
      const first = await send("/reply " + id);
      expect(JSON.stringify(first.card)).not.toContain(marker);
      const stale = button("继续查看下一页");
      await send("/reply " + id);
      const queued = button("继续查看下一页");
      const old = hooks();
      const gate = new Gate();
      mock.beforeSend.mockImplementationOnce(signal => gate.wait(signal));
      try {
        // 挡住一次发送，让已生成的第二页排在后面。清除后旧引用和排队的卡片都不能外发原文。
        await old.accept(event("/help"));
        await gate.entered;
        await old.accept(queued);
        expect(app.db.get<{ n: number }>("SELECT COUNT(*) n FROM bot_status_outbox WHERE state='queued'")?.n).toBeGreaterThan(0);
        expect(JSON.stringify(app.db.all("SELECT * FROM bot_status_outbox"))).not.toContain(marker);
        const purge = await fetch(origin + "/api/v1/maintenance/purge-leak", {
          method: "POST", headers: { Origin: origin, Cookie, "Content-Type": "application/json" },
          body: JSON.stringify({ commandId: "purge-private-reply", values: [marker] }),
        });
        expect(purge.status, await purge.text()).toBe(200);
        expect(gate.aborted).toBe(true);
        expect(app.db.get<{ n: number }>("SELECT COUNT(*) n FROM bot_status_outbox WHERE state='queued'")?.n).toBe(0);
      } finally { gate.open(); }
      expect(hooks()).toBe(old);
      expect((await api()).account).toBe("owner");
      expect(app.store.find("deliveries", { dotId: original }).some(d => d.text.includes("‹secret:leaked›"))).toBe(true);
      expect((await send(stale)).card.title).toContain("失效");
      expect((await send("/reply " + id)).card.lines.join("")).toContain("敏感内容已隐藏");
      expect(JSON.stringify(mock.sent)).not.toContain(marker);
    }
    expect((await send("/accept " + id)).card.title).toContain("核对负责人");
    const confirmOwner = button("确认接单");
    await send({ ...confirmOwner, account: "other" });
    expect(app.store.get("workOrders", id)?.managed?.accepted).toBeUndefined();
    await send(confirmOwner);
    expect(app.store.get("workOrders", id)?.managed?.accepted).toMatchObject({ revision: 3, via: "confirm" });
    expect(app.store.get("workOrders", id)?.managed?.agentId).toBeFalsy();
    await send("/revise " + id + " 只读核对 | 交付记录");
    expect(app.store.get("workOrders", id)?.managed?.paused).toBe(true);
    await send(button("保存修订"));
    expect(app.store.get("workOrders", id)?.description).toBe("只读核对");
    const withSteps = await app.run("user", { type: "goal.create", payload: { title: "分步核对", items: [{
      title: "分步核对", description: "依次确认", dotId: original, budgetUsd: 1, criteria: ["列出依据"],
      scope: { kind: "project", projectId, workspaceId: app.store.find("workspaces", { projectId })[0]!.id },
      steps: [{ title: "核对", kind: "execute", dependsOn: [] }, { title: "审查", kind: "review", dependsOn: [0] }],
    }] } });
    expect(withSteps.status, JSON.stringify(withSteps)).toBe("accepted");
    const plannedId = app.store.find("workOrders", { title: "分步核对" })[0]!.id;
    const stepsMessage = await send("/status " + plannedId);
    const stepsCard = stepsMessage.card;
    expect(stepsCard.lines.join(" ")).toMatch(/离线样本.*工作区.*主控本机/);
    expect(stepsCard.lines.join(" ")).not.toContain(root);
    expect(stepsCard.lines.join(" ")).toMatch(/s1.*核对.*s2.*独立只读审查.*依赖 s1/);
    expect(stepsCard.buttons.some(b => b.label.includes("选择执行步骤"))).toBe(true);
    expect((await send("/dis")).card.lines).toEqual(["/dispatch"]);
    const options = await send("/dispatch " + plannedId);
    expect(options.card.buttons.map(b => b.label)).toEqual(["s1 · 执行 · 核对"]);
    await send(button("s1"));
    expect((await send(button("只读"))).card.lines.join(" ")).toContain("仅此步骤 · s1 · 核对");
    const dispatchStep = await plain("允许派发");
    expect((await send("/step " + plannedId + " s2 通过")).card.title).toContain("没有可核对");
    expect((await send("/review " + plannedId + " c1 通过 已检查")).card.title).toContain("当前不可验收");
    await send({ ...event("进度如何？"), replyTo: stepsMessage.id });
    await send({ ...event("不要暂停"), replyTo: stepsMessage.id });
    expect(app.store.get("workOrders", plannedId)?.managed?.paused).toBe(false);
    const stopped = await send({ ...event("进度如何？只排查，别改文件"), replyTo: stepsMessage.id });
    expect(stopped.card.lines.join(" ")).toMatch(/暂停.*修改 \/revise/);
    expect(stopped.card.buttons.some(b => b.label.includes("保存修订"))).toBe(false);
    expect(app.store.get("workOrders", plannedId)).toMatchObject({
      description: "依次确认", managed: { revision: 2, paused: true },
    });
    expect((await send({ ...event("先别继续"), replyTo: stepsMessage.id })).card.title).toContain("版本不一致");
    expect((await send(dispatchStep)).card.title).toContain("失效");
    expect(app.store.find("agents", {})).toHaveLength(0);
    expect((await send("/revise " + plannedId + " 逐步核查 | 记录结论")).card.lines.join(" ")).toContain("保留全部步骤和依赖");
    await send(await plain("保存修订"));
    expect(app.store.get("workOrders", plannedId)).toMatchObject({
      description: "逐步核查", managed: { revision: 3, paused: true },
      plan: [{ id: "s1", title: "核对", status: "pending" }, { id: "s2", dependsOn: ["s1"], managed: { kind: "review" } }],
    });
    await send("/resume " + plannedId);
    expect(app.store.get("workOrders", plannedId)?.managed?.paused).toBe(false);
    {
      const registered = await app.run("user", { type: "goal.create", payload: { title: "保留规则修订", items: [{
        title: "保留规则修订", description: "原范围", dotId: original, criteria: ["离线检查", "接口条件"],
        criterionRules: [{ checkName: "offline-check" }, { applicableWhen: "接口改动时" }],
        scope: { kind: "project", projectId, workspaceId: app.store.find("workspaces", { projectId })[0]!.id },
        steps: [{ title: "实现", kind: "execute", dependsOn: [] }, { title: "审查", kind: "review", dependsOn: [0] }],
      }] } });
      expect(registered.status).toBe("accepted");
      const rulesOrder = app.store.find("workOrders", { title: "保留规则修订" })[0]!;
      const revisions = () => app.store.find("workOrders", {}).map(w => [w.id, w.managed?.revision]);
      const before = revisions();
      expect((await send("暂停其他项目，先别改文件")).card.title).toContain("未执行");
      const ambiguous = await send("先别继续");
      expect(ambiguous.card.title).toContain("选择要暂停的任务");
      expect(revisions()).toEqual(before);
      await send("先别继续 " + rulesOrder.id);
      expect(app.store.get("workOrders", rulesOrder.id)).toMatchObject({ description: "原范围", managed: { paused: true, revision: 2 } });
      expect((await send("/revise " + rulesOrder.id + " 替换规则 | 删除原检查")).card.title).toContain("请在主控");
      const proposed = await send("/amend " + rulesOrder.id + " 新范围");
      expect(proposed.card.lines.join(" ")).toContain("offline-check");
      expect(proposed.card.lines.join(" ")).toContain("接口改动时");
      const staleAmend = button("保存要求修订");
      const resumed = await app.run("user", { type: "work_order.control", payload: {
        workOrderId: rulesOrder.id, revision: 2, action: "resume",
      } });
      expect(resumed.status).toBe("accepted");
      expect((await send(staleAmend)).card.title).toContain("失效");
      expect(app.store.get("workOrders", rulesOrder.id)?.description).toBe("原范围");
      await send("/amend " + rulesOrder.id + " 新范围");
      expect(app.store.get("workOrders", rulesOrder.id)?.managed?.paused).toBe(true);
      await send(button("保存要求修订"));
      const amended = app.store.get("workOrders", rulesOrder.id)!;
      expect(amended.description).toBe("新范围");
      expect(amended.managed).toMatchObject({ revision: 5, paused: true });
      expect(amended.managed!.criteria.map(c => [c.title, c.rule])).toEqual(rulesOrder.managed!.criteria.map(c => [c.title, c.rule]));
      expect(amended.plan.map(s => [s.title, s.dependsOn, s.managed?.kind])).toEqual(rulesOrder.plan.map(s => [s.title, s.dependsOn, s.managed?.kind]));
      expect(amended.plan.every(s => s.status === "pending")).toBe(true);
    }
    const extra = await app.run("user", { type: "goal.create", payload: { title: "分页",
      items: Array.from({ length: 5 }, (_, i) => ({ title: "旧记录" + i, description: "测试", dotId: original,
        scope: { kind: "materials" as const }, criteria: ["检查"] })) } });
    expect(extra.status).toBe("accepted");
    await send("/tasks 旧记录");
    const page = button("下一页");
    const stale = app.store.find("workOrders", { title: "旧记录0" })[0]!;
    await app.run("user", { type: "work_order.control", payload: { workOrderId: stale.id, revision: 1, action: "pause" } });
    expect((await send(page)).card.title).toContain("失效");
    const independent = app.store.find("workOrders", { title: "旧记录1" })[0]!;
    await send("/pause " + independent.id);
    await send("/cancel " + independent.id);
    const canceled = await send(button("取消任务"));
    expect(canceled.card.lines.join(" ")).toContain("版本 2 · canceled");
    expect((await send("/status " + independent.id)).card.lines.join(" ")).toContain("版本 2 · canceled");
    expect(app.store.get("workOrders", independent.id)?.status).toBe("canceled");
    expect(app.store.get("workOrders", stale.id)?.status).toBe("working");
    const redirect = app.store.find("workOrders", { title: "旧记录2" })[0]!;
    const originalCard = await send("/status " + redirect.id);
    for (const text of ["暂停其他项目，先别改文件", "暂停整个目标，别改文件", "如果暂停会怎样？", "不要暂停"]) {
      const denied = await send({ ...event(text), replyTo: originalCard.id });
      expect(denied.card.title, text).toContain("未执行");
      expect(app.store.get("workOrders", redirect.id)?.managed).toMatchObject({ revision: 1, paused: false });
    }
    const revision = await send({ ...event("进度如何？只排查，别改文件"), replyTo: originalCard.id });
    expect(revision.card.lines.join(" ")).toContain("暂停");
    expect(revision.card.buttons.some(b => b.label.includes("保存修订"))).toBe(false);
    expect(app.store.get("workOrders", redirect.id)?.managed).toMatchObject({ revision: 2, paused: true });
    expect(app.store.get("workOrders", redirect.id)?.description).toBe("测试");
    // C54: a deliberate revision still opens the existing save confirmation.
    {
      const card = await send("/status " + redirect.id);
      const before = JSON.stringify(app.store.get("workOrders", redirect.id));
      const revised = await send({ ...event("把发布改成只打包"), replyTo: card.id });
      expect(revised.card.title).toContain("确认修订");
      expect(revised.card.buttons.some(b => b.label === "保存修订")).toBe(true);
      expect(JSON.stringify(app.store.get("workOrders", redirect.id))).toBe(before);
    }
    await send("/use " + chiefId);
    await vi.waitFor(() => expect(app.store.get("dots", chiefId)?.rotating).toBe(false));
    const item = { title: "列清单", description: "列出事实", criteria: ["有来源"], candidate: 0, dependsOn: [] };
    faux.setResponses([fauxAssistantMessage(JSON.stringify({ title: "两项交付", questions: [],
      items: [item, { ...item, title: "写报告", dependsOn: [0] }] }))]);
    // C56: direct multi-item language reuses the existing explicit planning gate.
    {
      const before = JSON.stringify(app.store.find("workOrders", {}));
      const calls = inputs.length;
      const preview = await send("请帮我修复导出错误，并整理一份离线检查报告，先不要发布");
      expect(preview.card.title).toBe("确认请求总 Dot 拆解");
      expect(preview.card.buttons.map(b => b.label)).toEqual(["生成提案"]);
      expect(preview.card.lines.join(" ")).toContain("先不要发布");
      expect(JSON.stringify(app.store.find("workOrders", {}))).toBe(before);
      expect(inputs).toHaveLength(calls);
    }
    const beforePlanning = inputs.length;
    const beforeOrders = app.store.find("workOrders", {}).length;
    expect((await send("/pla")).card.lines).toContain("/plan");
    await send("/plan 列出清单并撰写报告");
    expect(inputs).toHaveLength(beforePlanning);
    await send(button("生成提案"));
    await vi.waitFor(() => expect(replyFor()?.card.title).toContain("第 1/2 项"), { timeout: 5000 });
    for (let index = 0; index < 2; index++) {
      await send(button("选择负责人"));
      await send(button(dots[0]!.name));
      if (!index) {
        const earlier = button("离线样本");
        await app.run("user", { type: "project.update", payload: { projectId, name: "另一个名称" } });
        expect((await send(earlier)).card.title).toContain("重新选择");
        await app.run("user", { type: "project.update", payload: { projectId, name: "离线样本" } });
        await send(button("重新选择本项"));
        await send(button("选择负责人"));
        await send(button(dots[0]!.name));
      }
      await send(button("资料任务"));
      await send(button("确认此项"));
    }
    expect(app.store.find("workOrders", {})).toHaveLength(beforeOrders);
    await send(button("确认全部建单"));
    const planned = app.store.find("workOrders", {}).filter(o => o.managed?.goalTitle === "两项交付");
    expect(planned).toHaveLength(2);
    expect(planned.every(o => o.managed?.coordination?.coordinatorId === chiefId)).toBe(true);
    expect(planned[0]!.managed?.coordination?.remotePlan).toEqual({ channel: platform,
      generation: app.store.get("dots", chiefId)!.contextGeneration ?? 1, confirmed: true });
    expect(planned.find(o => o.title === "写报告")!.managed!.dependsOn).toEqual([planned.find(o => o.title === "列清单")!.id]);
    const pendingId = planned.find(o => o.title === "写报告")!.id;
    const upstreamId = planned.find(o => o.title === "列清单")!.id;
    // C37. Group projections must also notice the last item and must not use its text.
    {
      const deps: BotDeps = { db: app.db, store: app.store, clock: app.clock, vault: app.vault,
        bus: app.bus, redact: text => text, open: () => true };
      const cfg = JSON.parse(app.db.get<{ config: string }>("SELECT config FROM private_bots WHERE platform=?", platform)!.config);
      const chat = new Conversation(deps, cfg, () => true, () => {});
      const state = chat.goalProgress(upstreamId)!;
      const originalMember = app.store.get("workOrders", pendingId)!;
      const model = new Projector(app.db);
      try {
        model.upsert("workOrders", { ...originalMember, status: "input_required" });
        const fresh = chat.goalProgress(upstreamId)!;
        expect(fresh.stamp).not.toEqual(state.stamp);
        expect(fresh.session).toBe(state.session);
        expect(fresh.waiting).toBe(true);
        expect(JSON.stringify(fresh.card)).not.toMatch(/列清单|写报告|离线样本/);
        expect(fresh.card.buttons).toEqual([]);
        cfg.allow = [];
        expect(chat.goalProgress(upstreamId)).toBeUndefined();
      } finally { model.upsert("workOrders", originalMember); }
    }
    // Both official private channels preserve deferred branches and reject old
    // cards after the chief authorization generation changes.
    faux.setResponses([fauxAssistantMessage(JSON.stringify({ title: "私聊独立分支", questions: [], items: [
      { ...item, title: "需要澄清", questions: ["哪台机器"] },
      { ...item, title: "等前置", dependsOn: [0] }, { ...item, title: "先做独立项" },
    ] }))]);
    await send("/plan 分项核对，独立先行"); await send(button("生成提案"));
    await vi.waitFor(() => expect(replyFor()?.card.title).toContain("第 1/3 项"));
    await send(button("暂缓本项"));
    expect(replyFor().card.lines.join(" ")).toContain("前置项尚未核对");
    await send(button("保留待办"));
    await send(button("选择负责人")); await send(button(dots[0]!.name));
    await send(button("资料任务")); await send(button("确认此项"));
    expect(replyFor().card.lines.join(" ")).toContain("其余事项仍待办");
    await send(button("确认全部建单"));
    expect(replyFor().card.title).toContain("其余仍待办");
    expect(replyFor().card.lines.join(" ")).toContain("原前置 1");
    expect(app.store.find("workOrders", {}).filter(o => o.managed?.goalTitle === "私聊独立分支").map(o => o.title)).toEqual(["先做独立项"]);
    expect(app.store.find("deliveries", { dotId: chiefId }).filter(d => !d.managed).every(d =>
      !d.text.includes("哪台机器"))).toBe(true);
    faux.setResponses([fauxAssistantMessage(JSON.stringify({ title: "私聊明确答案", questions: [], items: [
      { ...item, description: "只读，禁止发布", questions: ["哪台机器"] },
    ] }))]);
    await send("/plan 明确单项问题"); await send(button("生成提案"));
    await vi.waitFor(() => expect(replyFor()?.card.title).toContain("第 1/1 项"));
    await send(button("选择负责人"));
    await send((await plain("填写答案")) + " 服务器 A，只读");
    await send(button(dots[0]!.name)); await send(button("资料任务")); await send(button("确认此项"));
    await send(button("确认全部建单"));
    expect(app.store.find("workOrders", {}).find(o => o.managed?.goalTitle === "私聊明确答案")?.description)
      .toContain("只读，禁止发布\n\n本人补充（仅本项）：\n哪台机器：服务器 A，只读");
    faux.setResponses([fauxAssistantMessage(JSON.stringify({ title: "失效私聊提案", questions: [], items: [item, item] }))]);
    await send("/plan 旧卡检查"); await send(button("生成提案"));
    await vi.waitFor(() => expect(replyFor()?.card.title).toContain("第 1/2 项"));
    const staleSelection = button("选择负责人");
    const currentChief = app.store.get("dots", chiefId)!;
    new Projector(app.db).upsert("dots", { ...currentChief, contextGeneration: (currentChief.contextGeneration ?? 1) + 1 });
    expect((await send(staleSelection)).card.title).toContain("失效");
    expect(app.store.find("workOrders", {}).some(o => o.managed?.goalTitle === "失效私聊提案")).toBe(false);
    expect((await send("/cancel " + upstreamId)).card.title).toContain("回主控");
    expect(app.store.get("workOrders", upstreamId)?.status).toBe("working");
    expect(app.store.get("workOrders", pendingId)?.status).toBe("working");
    expect((await send("/status " + pendingId)).card.buttons.some(b => b.label.includes("接单"))).toBe(false);
    expect((await send("/accept " + pendingId)).card.buttons.some(b => b.label.includes("确认接单"))).toBe(false);
    expect(app.store.find("agents", {})).toHaveLength(0);
    expect(inputs).toHaveLength(beforePlanning + 4);
    {
      const passphrase = "offline verification for private challenge";
      await app.vault.enablePassphrase(passphrase);
      await send("/use " + original);
      // T39/T43/T44 两种平台都能逐项审批，每次要绑定新的明确决定。
      await send("核验两项 | 清单完整 | 核对通过");
      await send(await plain("资料任务"));
      await send(await plain("确认建单"));
      const reviewOrder = app.store.find("workOrders", { title: "核验两项" })[0]!;
      for (const [index, criterion] of reviewOrder.managed!.criteria.entries()) {
        const review = "/review " + reviewOrder.id + " " + criterion.id + " 通过 已核对第" + index + "项";
        await send(review);
        const request = await plain("发起验证");
        await send(request);
        const pending = (await api()).verification!;
        expect(pending.summary).toContain(criterion.id);
        expect((await send(request)).card.title).toContain("失效");
        expect(app.store.get("workOrders", reviewOrder.id)?.managed?.criteria[index]?.status).toBe("pending");
        const approval = { action: "verify", challenge: pending.challenge, passphrase };
        await api(approval);
        await api(approval, 409);
        expect(app.store.get("workOrders", reviewOrder.id)?.status).toBe(index ? "completed" : "working");
      }
      expect((await send("/evidence " + reviewOrder.id)).card.lines.join(" ")).toMatch(/已核对第0项.*已核对第1项/);
      await app.run("user", { type: "goal.create", payload: { title: "共享预算", budgetUsd: 2, items: [{
        title: "受限盘点", description: "检查运行状态", scope: { kind: "host", machineId: null },
        dotId: original, budgetUsd: 1, criteria: ["无需修改"],
      }] } });
      const limitedId = app.store.find("workOrders", { title: "受限盘点" })[0]!.id;
      for (const amount of ["", " 0", " 1.5", " 0.5 extra"])
        expect((await send("/dispatch " + limitedId + amount)).card.title).toContain("预留金额");
      await send("/dispatch " + limitedId + " 0.5");
      expect((await send(button("只读"))).card.lines.join(" ")).toContain("本次预留 USD 0.5");
      await send(button("发起验证"));
      const stale = (await api()).verification!;
      const changeModel = (defaultModel: string) => app.run("user", {
        type: "settings.update", payload: { patch: { codex: { defaultModel } } },
      });
      await changeModel("offline-model-a");
      await api({ action: "verify", challenge: stale.challenge, passphrase }, 409);
      expect(app.store.find("agents", {})).toHaveLength(0);
      await send("列出运行状态 | 不作变更");
      await send(button("电脑只读"));
      await send(button("确认建单"));
      await send(button("选择执行器"));
      await send(button("只读"));
      await send(button("发起验证"));
      const pending = (await api()).verification!;
      expect(pending.summary).toContain("电脑任务");
      expect(pending.summary).toContain("模型 · offline-model-a");
      const submit = app.bus.submitGuarded.bind(app.bus);
      let dispatch = 0;
      const isolated = vi.spyOn(app.bus, "submitGuarded").mockImplementation(async (cmd, guard) => {
        if (cmd.body.type !== "work_order.dispatch") return submit(cmd, guard);
        expect(guard?.()).toBe(true);
        dispatch++;
        return { status: "accepted", commandId: cmd.commandId, result: null, sequence: 1, duplicate: false };
      });
      const check = { action: "verify", challenge: pending.challenge, passphrase };
      await api({ ...check, challenge: "wrong" }, 409);
      expect(dispatch).toBe(0);
      await api(check);
      await api(check, 409);
      expect(dispatch).toBe(1);
      expect(JSON.stringify(mock.sent)).not.toContain(passphrase);
      await send("预算 1 检查本地项目 | 只列出检查步骤");
      await send(await plain("离线样本"));
      await send(await plain("确认建单"));
      await send(await plain("选择执行器"));
      await send(await plain("只读"));
      const oldCard = await plain("允许派发");
      await changeModel("offline-model-b");
      await send(oldCard);
      expect(dispatch).toBe(1);
      const projectOrder = app.store.find("workOrders", { title: "检查本地项目" })[0]!;
      await send("/dispatch " + projectOrder.id);
      await send(await plain("只读"));
      const allow = await plain("允许派发");
      await send({ ...event(allow), replyTo: "forwarded" });
      await send(allow + " 改成写入");
      expect(dispatch).toBe(1);
      await send(allow);
      await send(allow);
      expect(dispatch).toBe(2);
      expect((await api()).verification).toBeUndefined();
      isolated.mockRestore();
      await send("/use " + second);
      await send("/settings");
      await send(await plain("暂停 Dot"));
      expect(app.store.get("dots", second)?.status).not.toBe("paused");
      await send(await plain("确认暂停整个 Dot"));
      expect(app.store.get("dots", second)).toMatchObject({ status: "paused", pauseReason: "user" });
      expect(hooks().menu!()).not.toHaveProperty("new");
      expect((await send("/ne")).card.lines).toEqual(["/help"]);
      expect((await send({ ...event(""), kind: "menu", command: "new" })).card.title).toContain("不可用");
      expect((await send("/settings")).card.lines[0]).toContain(dots[1]!.name);
      const requestResume = async () => {
        await send("/settings");
        await send(await plain("恢复 Dot"));
        await send(await plain("发起恢复验证"));
        const v = (await api()).verification!;
        expect(v.summary).toContain(second);
        return { action: "verify", challenge: v.challenge, passphrase };
      };
      const withdrawn = await requestResume();
      expect((await send({ ...event("/verification"), thread: "foreign" })).card.buttons).toHaveLength(0);
      await send("/verification");
      await send(await plain("撤回本次验证"));
      await api(withdrawn, 409);
      const timedOut = await requestResume();
      const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 181_000);
      try {
        expect((await send("/verification")).card.title).toContain("过期");
        await api(timedOut, 409);
      } finally { now.mockRestore(); }
      expect(app.store.get("dots", second)?.status).toBe("paused");
      expect((await api()).verification).toBeUndefined();
      const approved = await requestResume();
      await api(approved);
      await api(approved, 409);
      expect(app.store.get("dots", second)?.status).not.toBe("paused");
      await send("/settings");
      await send(button("暂停 Dot"));
      await send(button("确认暂停整个 Dot"));
      const askOwner = async () => {
        const asked = await app.run("user", { type: "dot.ask_user", payload: {
          dotId: second, question: "选择报告格式", options: ["简报", "完整报告"], workOrderId: null,
        } });
        if (asked.status !== "accepted") throw Error(asked.message);
        await send("/inbox");
        await send(await plain("的提问"));
        return (asked.result as { requestId: string }).requestId;
      };
      const free = await askOwner();
      const answer = await plain("回答 ");
      expect((await send(button("回答 "))).card.title).toContain("原引用仍有效");
      await send(answer + " 123456");
      await send(answer + " q0: 离线\nq1: 123456");
      await send(answer + " q0: 离线\nQ1．123456");
      expect(app.store.get("requests", free)?.status).toBe("pending");
      await send(answer + " 摘要即可");
      expect(app.store.get("requests", free)?.response).toMatchObject({ text: "摘要即可" });
      const choice = await askOwner();
      await send(button("从选项回答"));
      await send(button("完整报告"));
      const submitAnswer = await plain("提交本次回答");
      expect(app.store.get("requests", choice)?.status).toBe("pending");
      await send(submitAnswer);
      expect(app.store.get("requests", choice)?.response).toMatchObject({ optionId: "2" });
      expect((await send(submitAnswer)).card.title).toContain("失效");
    }
    // C38. Preference changes are scoped to this bot. A replay cannot bill twice.
    await send("/use " + original);
    await send("/settings");
    await send(await plain("问答改为详细"));
    await send(await plain("确认修改偏好"));
    const calls = inputs.length;
    faux.setResponses([fauxAssistantMessage("只答本次")]);
    const confirmChat = await send("/chat 如何写一份清单");
    expect(confirmChat.card.lines).toContain("详细回答");
    expect(inputs).toHaveLength(calls);
    const confirmed = await plain("确认独立问答");
    await send(confirmed);
    await vi.waitFor(() => expect(replyFor()?.card.lines).toContain("只答本次"));
    await send(confirmed);
    expect(inputs).toHaveLength(calls + 1);
    expect(inputs.at(-1)).not.toMatch(/列清单|写报告|离线样本|config_propose/);
    expect(app.store.find("dotTurns", {}).filter(t => t.purpose === "private_chat")).toHaveLength(1);
    // The clock is isolated to the last command so background owner/model
    // activity cannot cause a real wait or create a new outbound transaction.
    await api({ action: "check" });
    await send("/use " + original);
    await send("末次进度 | 检查已完成");
    await send(await plain("资料任务"));
    const register = await plain("确认建单");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const registered = await send(register);
      const task = app.store.find("workOrders", { title: "末次进度" })[0]!;
      // C36. Recover only an acknowledged observation, without an executable
      // card. Stop the secondary service before the originating handler is used.
      const stored = app.db.all<{ reference: string }>("SELECT reference FROM bot_observations");
      expect(stored).toHaveLength(1);
      expect(stored[0]!.reference).not.toMatch(/末次进度|确认建单|检查已完成/);
      const prior = mock.received.length;
      const restored = createMessaging({ db: app.db, store: app.store, clock: app.clock, vault: app.vault,
        bus: app.bus, redact: text => text, open: () => true });
      try {
        const originalWatch = JSON.parse(stored[0]!.reference);
        const digest = (parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
        const botId = JSON.parse(app.db.get<{ config: string }>("SELECT config FROM private_bots WHERE platform=?", platform)!.config).botId;
        const outbox = new StatusOutbox(app.db);
        // Simulate an acknowledged pre-restart message on an independent topic.
        for (const thread of ["recovery", "wrong-epoch", "invalid-session", "unknown"]) {
          const key = digest([platform, botId, "owner", "message", thread]);
          const ref = { ...originalWatch, thread, key, slot: digest(["progress", thread, task.managed!.goalId]),
            eventId: thread, kind: "message", stamp: "older", message: "prior",
            ...(thread === "invalid-session" && { session: "stale" }) };
          app.db.run("INSERT INTO bot_receipts(key,epoch,thread,at,state,target,revision,message) VALUES(?,?,?,?,?,?,?,?)",
            key, thread === "wrong-epoch" ? "different" : ref.epoch, thread, Date.now(),
            thread === "unknown" ? "unknown" : "sent", task.id, ref.revision, ref.message);
          expect(outbox.observe(ref)).toBe(true);
        }
        restored.start();
        expect(app.db.all("SELECT * FROM bot_observations")).toHaveLength(2);
        const before = mock.sent.length;
        // Avoid disturbing the live service's ordinary single-task observation.
        const beforeState = app.store.get("workOrders", task.id)!;
        const held = app.db.get<{ reference: string }>("SELECT reference FROM bot_observations WHERE slot=?", originalWatch.slot)!;
        try {
          // QQ only releases a waiting/terminal notice; registration here
          // must not spend that allowance.
          if (platform === "telegram") {
            await vi.advanceTimersByTimeAsync(10_001);
            expect(mock.sent.slice(before)).toHaveLength(1);
            expect(mock.sent.at(-1)).toMatchObject({ e: { thread: "recovery" }, edit: "prior", card: { buttons: [] } });
          }
        } finally {
          outbox.forget(originalWatch.epoch, digest(["progress", "recovery", task.managed!.goalId]));
          expect(JSON.parse(held.reference).key).toBe(originalWatch.key);
          expect(app.store.get("workOrders", task.id)).toEqual(beforeState);
        }
        expect(app.db.all("SELECT * FROM bot_observations")).toHaveLength(1);
      } finally { restored.stop(); mock.received.length = prior; }
      const gate = new Gate();
      const finalAnswer = "本轮已核对，只能查看摘要";
      faux.setResponses([gated(gate, fauxAssistantMessage(finalAnswer))]);
      await send("/ask " + task.id + " 请说明进展");
      const receipt = await send(await plain("确认提问"));
      try {
        await gate.entered;
        const seen = mock.sent.length;
        await vi.advanceTimersByTimeAsync(10_001);
        if (platform === "telegram") {
          expect(mock.sent.at(-1)!.card.lines).toContain("正在生成回复");
          expect(mock.sent.at(-1)!.edit).toBe(receipt.id);
        } else expect(mock.sent).toHaveLength(seen);
        expect(JSON.stringify(mock.sent)).not.toContain(finalAnswer);
      } finally { gate.open(); }
      await vi.waitFor(() => expect(app.store.find("deliveries", { dotId: original })
        .some(d => d.text === finalAnswer)).toBe(true));
      await vi.advanceTimersByTimeAsync(10_001);
      const final = mock.sent.at(-1)!;
      expect(final.card.lines).toContain(finalAnswer);
      expect(final.edit).toBe(platform === "telegram" ? receipt.id : undefined);
      expect(final.e.thread).toBe(receipt.e.thread);
      expect(final.card.buttons).toHaveLength(0);
      // T48：限流重试或取令牌尚未发出等待帧时，主控已得到终态。不得吞掉终态或重复发送。
      const frame = new Gate();
      const projector = new Projector(app.db);
      const count = mock.sent.length;
      projector.upsert("workOrders", { ...task, status: "input_required" });
      mock.beforeSend.mockImplementationOnce(signal => frame.wait(signal));
      try {
        await vi.advanceTimersByTimeAsync(10_001);
        await frame.entered;
        projector.upsert("workOrders", task);
        const reviewed = await app.run("user", { type: "work_order.review", payload: {
          workOrderId: task.id, revision: 1, criterionId: task.managed!.criteria[0]!.id, status: "passed", evidence: "核验依据不在通知中",
        } });
        expect(reviewed.status).toBe("accepted");
      } finally { frame.open(); }
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(mock.sent).toHaveLength(count);
      await vi.advanceTimersByTimeAsync(10_001);
      const notice = mock.sent.at(-1)!;
      expect(notice.e.account).toBe("owner");
      expect(notice.edit).toBe(platform === "telegram" ? registered.id : undefined);
      expect(notice.card.lines).toContain("completed");
      expect(JSON.stringify(notice)).not.toContain("核验依据不在通知中");
      await vi.advanceTimersByTimeAsync(30_000);
      expect(mock.sent).toHaveLength(count + 1);
      const proof = await send("/evidence " + task.id);
      expect(proof.card.lines.join(" ")).toContain("本人核对");
      expect(proof.card.lines.join(" ")).toContain("核验依据不在通知中");
      // T48 模拟通知被拒及回执丢失。业务已完成，旧进度即使迟到也不能覆盖或触发补发。
      for (const outcome of ["rejected", "unknown"] as const) {
        const title = "收尾回执 " + outcome;
        await send(title + " | 完成一次");
        await send(await plain("资料任务"));
        const create = event(await plain("确认建单"));
        await send(create);
        const before = mock.sent.length;
        const order = app.store.find("workOrders", { title })[0]!;
        const accepted = await app.run("user", { type: "work_order.review", payload: {
          workOrderId: order.id, revision: 1, criterionId: order.managed!.criteria[0]!.id, status: "passed", evidence: "已核实",
        } });
        expect(accepted.status).toBe("accepted");
        mock.refused.push(outcome);
        await vi.advanceTimersByTimeAsync(10_001);
        expect(mock.refused).toEqual([]);
        expect(app.db.all("SELECT * FROM bot_observations")).toEqual([]);
        expect(app.db.get<{ state: string }>("SELECT state FROM bot_receipts WHERE target=? ORDER BY rowid DESC LIMIT 1", order.id)?.state).toBe(outcome);
        await send(create);
        const completed = app.store.get("workOrders", order.id)!;
        projector.upsert("workOrders", { ...order, status: "input_required" });
        try { await vi.advanceTimersByTimeAsync(20_001); }
        finally { projector.upsert("workOrders", completed); }
        expect(mock.sent).toHaveLength(before);
        expect(app.store.find("workOrders", { title })).toHaveLength(1);
        expect((await send("/status " + order.id)).card.lines.join(" ")).toContain("completed");
      }
    } finally { vi.useRealTimers(); }
    // T44 同一平台账号重新绑定后，旧待验证项、文本引用和已发按钮都不能恢复。
    const openOrder = app.store.find("workOrders", { title: "旧记录3" })[0]!;
    const review = "/review " + openOrder.id + " " + openOrder.managed!.criteria[0]!.id + " 通过 已确认";
    await send(review);
    await send(await plain("发起验证"));
    const originalCheck = (await api()).verification!;
    expect(originalCheck.summary).toContain(openOrder.id);
    await send("/cancel " + id);
    const cancel = button("取消任务");
    const oldText = await plain("取消任务");
    const old = hooks();
    await api({ action: "unbind" });
    const again = (await api({ action: "invite" })).invitation!;
    await send(again);
    const rebound = (await api()).candidate!;
    await api({ action: "confirm", account: rebound.account, challenge: rebound.challenge });
    await api({ action: "verify", challenge: originalCheck.challenge,
      passphrase: "offline verification for private challenge" }, 409);
    expect((await send(oldText)).card.title).toContain("失效");
    expect((await send({ ...cancel, eventId: "rebound" })).card.title).toContain("失效");
    expect(app.store.get("workOrders", openOrder.id)?.managed).toEqual(openOrder.managed);
    // T47 文本卡不能伪装为已发键盘，真实 /do 仍可用。
    await api({ ...config, features: { ...config.features, buttons: false } });
    await send("/default " + second);
    const select = await plain("设为默认");
    expect((await send(button("设为默认"))).card.title).toContain("失效");
    expect((await api()).defaultDot).toBe(original);
    await send(select);
    expect((await api()).defaultDot).toBe(second);
    await api({ ...config, allow: [second], defaultDot: second });
    expect(old.signal.aborted).toBe(true);
    await old.accept(cancel);
    await send({ ...cancel, eventId: "old-auth" });
    expect(app.store.get("workOrders", id)?.status).toBe("working");
    expect((await send("/tasks")).card.buttons).toHaveLength(0);
    expect(JSON.stringify((await send("/open " + short)).card)).not.toContain("只做离线检查");
    await api({ action: "unbind" });
    const before = mock.sent.length;
    await send("/help");
    expect(mock.sent).toHaveLength(before);
    await api({ action: "forget" });
    expect(app.store.secretNames()).not.toContain(secret);
  } finally {
    await app.stop();
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
