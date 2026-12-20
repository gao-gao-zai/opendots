// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import type { BotCard, BotEvent, BotView } from "@opendots/contracts";
import { createOpenDots } from "../app.ts";
import { createFaux } from "../dot/testing/faux.ts";
import { createProcessManager } from "../process/index.ts";
import { TEST_KDF, TEST_KDF_LIMITS } from "../secrets/testing.ts";
import type { Hooks } from "./transport.ts";

const mock = vi.hoisted(() => {
  const sent: { e: BotEvent; card: BotCard; id: string }[] = [];
  const received: Hooks[] = [];
  const ack = vi.fn(async () => {});
  const make = () => ({
    listen: async (h: Hooks) => { received.push(h); h.ready(true, "mock"); },
    send: async (e: BotEvent, card: BotCard) => {
      const id = String(sent.length + 1);
      sent.push({ e, card, id });
      return { state: "sent", id };
    }, ack,
  });
  return { make, sent, received, ack };
});
vi.mock("./telegram.ts", () => ({ telegram: mock.make }));
vi.mock("./qq.ts", () => ({ qq: mock.make }));

it.each(["telegram", "qq"])("private %s through real authenticated HTTP, vault, command bus and SQLite", async platform => {
  mock.sent.length = 0;
  mock.received.length = 0;
  mock.ack.mockClear();
  const root = mkdtempSync(join(tmpdir(), "od-private-bot-"));
  const { faux, streamSimple } = createFaux();
  const inputs: string[] = [];
  const reply = "请补充离线运行记录";
  faux.setResponses([fauxAssistantMessage(reply)]);
  const app = createOpenDots({
    dataDir: join(root, "data"), masterKeyFile: join(root, "keys", "master.key"), port: 0,
    hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(root, "home") },
    watchdog: false, createDriver: () => ({}) as never,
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
    for (const name of ["红", "蓝"]) {
      const result = await app.run("user", { type: "dot.create", payload: { name, allowHostAgents: true, model: { provider: "fake", modelId: "fake", reasoning: null } } });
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
    const send = async (e: string | BotEvent) => {
      await hooks().accept(typeof e === "string" ? event(e) : e);
      await new Promise<void>(resolve => setImmediate(resolve));
      return mock.sent.at(-1)!;
    };
    const button = (label: string) => {
      const latest = mock.sent.at(-1)!;
      const action = latest.card.buttons.find(b => b.label.includes(label));
      expect(action, JSON.stringify(latest.card)).toBeDefined();
      return { ...event(""), kind: "callback" as const, ref: action!.ref, replyTo: latest.id };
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
    await send("只做离线检查 | 说明未验证项");
    await send(button("资料任务"));
    const create = button("确认建单");
    await send({ ...create, account: "other" });
    expect(mock.ack).not.toHaveBeenCalledWith(expect.objectContaining({ account: "other" }), expect.anything());
    await send(create);
    expect(app.store.find("workOrders", {})).toHaveLength(1);
    const accepted = mock.sent.at(-1)!;
    const pause = button("暂停");
    await send(create);
    expect(mock.sent.at(-1)).toBe(accepted);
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
    await send(pause);
    expect(app.store.get("workOrders", id)?.managed?.paused).toBe(true);
    const resume = button("恢复");
    expect((await send(staleQuestion)).card.title).toContain("失效");
    const browser = await app.run("user", { type: "work_order.control", payload: { workOrderId: id, revision: 2, action: "resume" } });
    expect(browser.status).toBe("accepted");
    expect((await send(resume)).card.title).toContain("失效");
    expect(app.store.get("workOrders", id)?.managed?.revision).toBe(3);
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
    const extra = await app.run("user", { type: "goal.create", payload: { title: "分页",
      items: Array.from({ length: 5 }, (_, i) => ({ title: "旧记录" + i, description: "测试", dotId: original,
        scope: { kind: "materials" as const }, criteria: ["检查"] })) } });
    expect(extra.status).toBe("accepted");
    await send("/tasks 旧记录");
    const page = button("下一页");
    const stale = app.store.find("workOrders", { title: "旧记录0" })[0]!;
    await app.run("user", { type: "work_order.control", payload: { workOrderId: stale.id, revision: 1, action: "pause" } });
    expect((await send(page)).card.title).toContain("失效");
    await send("/use " + chiefId);
    await vi.waitFor(() => expect(app.store.get("dots", chiefId)?.rotating).toBe(false));
    const item = { title: "列清单", description: "列出事实", criteria: ["有来源"], candidate: 0, dependsOn: [] };
    faux.setResponses([fauxAssistantMessage(JSON.stringify({ title: "两项交付", questions: [],
      items: [item, { ...item, title: "写报告", dependsOn: [0] }] }))]);
    const beforePlanning = inputs.length;
    const beforeOrders = app.store.find("workOrders", {}).length;
    await send("/plan 列出清单并撰写报告");
    expect(inputs).toHaveLength(beforePlanning);
    await send(button("生成提案"));
    await vi.waitFor(() => expect(mock.sent.at(-1)!.card.title).toContain("第 1/2 项"), { timeout: 5000 });
    for (let index = 0; index < 2; index++) {
      await send(button("选择负责人"));
      await send(button(dots[0]!.name));
      await send(button("资料任务"));
      await send(button("确认此项"));
    }
    expect(app.store.find("workOrders", {})).toHaveLength(beforeOrders);
    await send(button("确认全部建单"));
    const planned = app.store.find("workOrders", {}).filter(o => o.managed?.goalTitle === "两项交付");
    expect(planned).toHaveLength(2);
    expect(planned.find(o => o.title === "写报告")!.managed!.dependsOn).toEqual([planned.find(o => o.title === "列清单")!.id]);
    const pendingId = planned.find(o => o.title === "写报告")!.id;
    expect((await send("/status " + pendingId)).card.buttons.some(b => b.label.includes("接单"))).toBe(false);
    expect((await send("/accept " + pendingId)).card.buttons.some(b => b.label.includes("确认接单"))).toBe(false);
    expect(app.store.find("agents", {})).toHaveLength(0);
    expect(inputs).toHaveLength(beforePlanning + 1);
    if (platform === "telegram") {
      const passphrase = "offline verification for private challenge";
      await app.vault.enablePassphrase(passphrase);
      await send("/use " + original);
      await app.run("user", { type: "goal.create", payload: { title: "共享预算", budgetUsd: 2, items: [{
        title: "受限盘点", description: "检查运行状态", scope: { kind: "host", machineId: null },
        dotId: original, budgetUsd: 1, criteria: ["无需修改"],
      }] } });
      const limitedId = app.store.find("workOrders", { title: "受限盘点" })[0]!.id;
      for (const amount of ["", " 0", " 1.5", " 0.5 extra"])
        expect((await send("/dispatch " + limitedId + amount)).card.title).toContain("预留金额");
      await send("/dispatch " + limitedId + " 0.5");
      expect((await send(button("只读"))).card.lines.join(" ")).toContain("本次预留 USD 0.5");
      await send("列出运行状态 | 不作变更");
      await send(button("电脑只读"));
      await send(button("确认建单"));
      await send(button("选择执行器"));
      await send(button("只读"));
      await send(button("发起验证"));
      const pending = (await api()).verification!;
      expect(pending.summary).toContain("电脑任务");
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
      isolated.mockRestore();
    }
    await send("/cancel " + id);
    const cancel = button("取消任务");
    const old = hooks();
    await api({ ...config, allow: [second], defaultDot: second });
    expect(old.signal.aborted).toBe(true);
    await old.accept(cancel);
    await send({ ...cancel, eventId: "old-auth" });
    expect(app.store.get("workOrders", id)?.status).toBe("working");
    expect((await send("/tasks")).card.buttons).toHaveLength(0);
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
