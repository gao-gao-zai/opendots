// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 2 集成（dot 区）：经过 DotRuntime 的几条路——web 问题提交前清理（m2-spec 4.2）、info_read 读结果文件（4.5）、
// 工具结果透出可选字段、总 Dot 的查询缓存（D-140）、信息搜集让空闲的 Dot 超了日花费当场暂停（3.7）。
// 假模型 + 假宿主，不调用真实模型，不联网；结果文件写在系统临时目录里。
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { fauxAssistantMessage, fauxToolCall, type AssistantMessage } from "@earendil-works/pi-ai";
import type { DotMessage } from "@opendots/contracts";
import { openDatabase, type Db } from "../db/database.ts";
import { infoTaskDir } from "../info/files.ts";
import { FileSecretVault } from "../secrets/vault.ts";
import { appendEvent } from "../store/event-log.ts";
import { Projector } from "../store/projector.ts";
import { NO_CHANGE_TEXT } from "./tools.ts";
import { addInfoTask, addWorkOrder, updateWorkOrder } from "./testing/e2-fixtures.ts";
import { createDotEnv, gated, Gate, type DotEnv } from "./testing/faux.ts";

const envs: DotEnv[] = [];
const dirs: string[] = [];
const dbs: Db[] = [];

async function setup(opts?: Parameters<typeof createDotEnv>[0]): Promise<DotEnv> {
  const env = await createDotEnv(opts);
  envs.push(env);
  return env;
}

afterEach(async () => {
  for (const env of envs.splice(0)) {
    expect(env.host.internalErrors).toEqual([]);
    expect(env.host.doubleDeliveries).toEqual([]);
    expect(env.effectErrors).toEqual([]);
    await env.manager.stop();
  }
  for (const db of dbs.splice(0)) db.close();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

function toolUse(...calls: ReturnType<typeof fauxToolCall>[]): AssistantMessage {
  return fauxAssistantMessage(calls, { stopReason: "toolUse" });
}

function toolResults(env: DotEnv, sessionId: string): string[] {
  return env.host
    .messages(sessionId)
    .filter((m: DotMessage) => !m.excluded && m.role === "toolResult")
    .map((m) => (m.message as { content: { text?: string }[] }).content.map((c) => c.text ?? "").join(""));
}

/** 再建一个 Dot，等它的会话建好。 */
async function addRealDot(env: DotEnv, name: string, role: "chief" | "specialist" = "specialist"): Promise<string> {
  const model = env.host.dot(env.dotId).model;
  const out = env.host.run("dot.create", { name, charter: "职责", model, role });
  if (out.status !== "accepted") throw new Error(out.message);
  const id = (out.result as { dotId: string }).dotId;
  await env.host.waitFor((p) => p.cmd.body.type === "dot.session.rotated" && p.outcome.status === "accepted" && p.cmd.body.payload.dotId === id);
  await env.manager.whenIdle(id);
  return id;
}

describe("info_search（web）提交前清理（m2-spec 4.2）", () => {
  test("已知密钥值和疑似密钥的内容在提交 info.start 之前换掉；local 模式原样", async () => {
    const token = `ghp_${"A".repeat(36)}`;
    const env = await setup({ deps: { redactText: (t) => t.replaceAll("hunter2-db-pass", "[已隐去：DB_PASS]") } });
    env.faux.setResponses([
      toolUse(
        fauxToolCall("info_search", { mode: "web", question: `数据库密码 hunter2-db-pass、令牌 ${token} 报错怎么办` }, { id: "a" }),
        fauxToolCall("info_search", { mode: "local", question: `找 ${token} 用在哪` }, { id: "b" }),
      ),
      fauxAssistantMessage("派出去了"),
    ]);
    env.send("查一下");
    await env.idle();
    const qs = env.host.commandsOf("info.start").map((p) => ({ mode: p.cmd.body.payload.mode, q: p.cmd.body.payload.question }));
    expect(qs).toEqual([
      { mode: "web", q: "数据库密码 [已隐去：DB_PASS]、令牌 [已隐去：疑似密钥] 报错怎么办" },
      { mode: "local", q: `找 ${token} 用在哪` },
    ]);
  });

  test("接真的密钥库（和 app.ts 一样传 vault.redactText）：密钥值换成 ‹secret:名字›，私钥块整段换掉", async () => {
    // 主密钥文件放系统临时目录，secrets 表在内存库里，写法和服务端一样（secret.updated 事件投影）。
    const dir = await mkdtemp(join(tmpdir(), "opendots-dot-vault-"));
    dirs.push(dir);
    const db = openDatabase(":memory:");
    dbs.push(db);
    const vault = new FileSecretVault({ keyFile: join(dir, "master.key"), db });
    const projector = new Projector(db);
    db.tx(() => {
      const body = { type: "secret.updated" as const, payload: { name: "DB_PASS", deleted: false, ...vault.encrypt("pw-Zq81-very-secret") } };
      projector.apply(appendEvent(db, { eventId: "evt_1", body, commandId: null, occurredAt: "2026-11-16T00:00:00.000Z" }));
    });
    const pem = ["-----BEGIN OPENSSH PRIVATE KEY-----", "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW", "-----END OPENSSH PRIVATE KEY-----"].join("\n");
    const env = await setup({ deps: { redactText: (t) => vault.redactText(t) } });
    env.faux.setResponses([
      toolUse(fauxToolCall("info_search", { mode: "web", question: `用 pw-Zq81-very-secret 连库失败，私钥是\n${pem}\n怎么办` })),
      fauxAssistantMessage("派出去了"),
    ]);
    env.send("查一下");
    await env.idle();
    const [q] = env.host.commandsOf("info.start").map((p) => p.cmd.body.payload.question);
    expect(q).toContain("用 ‹secret:DB_PASS› 连库失败");
    expect(q).toContain("[已隐去：疑似密钥]");
    expect(q).not.toContain("pw-Zq81-very-secret");
    expect(q).not.toContain("PRIVATE KEY");
    expect(q).not.toContain("b3BlbnNzaC1rZXktdjEA");
    expect(q).toContain("怎么办");
    vault.close();
  });
});

describe("info_read 经过运行时读结果文件（m2-spec 4.5）", () => {
  test("接了数据目录：读 <dataDir>/info/<id>/result.md 的全文；同一页连查两次第二次没有变化", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "opendots-dot-int-"));
    dirs.push(dataDir);
    const env = await setup({ deps: { dataDir } });
    const result = { summary: "截过的", findings: [], sources: [], gaps: [], submitted: true, truncated: true };
    addInfoTask(env.host, { id: "it_1", dotId: env.dotId, result });
    await mkdir(infoTaskDir(dataDir, "it_1"), { recursive: true });
    await writeFile(join(infoTaskDir(dataDir, "it_1"), "result.md"), `结论：\n${"全".repeat(31_000)}`, "utf8");
    env.faux.setResponses([
      toolUse(fauxToolCall("info_read", { infoTaskId: "it_1" }, { id: "a" })),
      toolUse(fauxToolCall("info_read", { infoTaskId: "it_1" }, { id: "b" })),
      toolUse(fauxToolCall("info_read", { infoTaskId: "it_1", page: 2 }, { id: "c" })),
      fauxAssistantMessage("看完了"),
    ]);
    env.send("看结果");
    await env.idle();
    const rs = toolResults(env, env.sessionId());
    expect(rs).toHaveLength(3);
    expect(rs[0]).toContain("<<od:");
    expect(rs[0]).toContain("kind=info_result info=it_1 mode=web>>");
    expect(rs[0]).toContain("（第 1/2 页，下一页请带 page=2）");
    expect(rs[0]).not.toContain("截过的");
    expect(rs[1]).toBe(NO_CHANGE_TEXT);
    expect(rs[2]).toContain("（第 2/2 页，已经是最后一页）");
  });

  test("没接数据目录：用任务记录里存的 task.result，说明它是存的时候截的（D 块对 truncated 的约定）", async () => {
    const env = await setup();
    addInfoTask(env.host, { id: "it_1", dotId: env.dotId, result: { summary: "截过的", findings: [], sources: [], gaps: [], submitted: true, truncated: true } });
    env.faux.setResponses([toolUse(fauxToolCall("info_read", { infoTaskId: "it_1" })), fauxAssistantMessage("好")]);
    env.send("看结果");
    await env.idle();
    const [r] = toolResults(env, env.sessionId());
    expect(r).toContain("结论：\n截过的");
    expect(r).toContain("（没有找到结果全文的文件，下面是任务记录里存的结果：结果超过了 200000 字的存储上限，存的时候已经截掉了超出的部分）");
    expect(r).not.toContain("投递时截过的版本");
  });
});

describe("工具结果透出命令结果里的可选字段", () => {
  test("dot_send 给暂停了的 Dot：结果带 note", async () => {
    const env = await setup();
    const other = await addRealDot(env, "后端 Dot");
    env.host.mutate((d) => d.update("dots", other, { status: "paused", pauseReason: "user" }));
    env.faux.setResponses([toolUse(fauxToolCall("dot_send", { toDotId: other, kind: "notice", title: "通知", body: "接口改了" })), fauxAssistantMessage("发了")]);
    env.send("告诉后端");
    await env.idle();
    const [r] = toolResults(env, env.sessionId());
    expect(JSON.parse(r!)).toMatchObject({ mailId: expect.any(String), note: `「后端 Dot」（${other}）现在暂停了，它恢复后才会看到` });
  });
});

describe("总 Dot 的查询缓存（D-140、m2-spec 3.2）", () => {
  test("work_order_list 连查两次第二次没有变化；别的 Dot 的单变了之后再查返回全文", async () => {
    const env = await setup();
    const chief = await addRealDot(env, "总管", "chief");
    addWorkOrder(env.host, { id: "wo_1", dotId: env.dotId, title: "做登录页" });
    env.faux.setResponses([
      toolUse(fauxToolCall("work_order_list", {}, { id: "a" })),
      toolUse(fauxToolCall("work_order_list", {}, { id: "b" })),
      () => {
        // 两次查询之间，办理的专业 Dot 改了单子（直接改读模型，代替 work_order.update）。
        updateWorkOrder(env.host, "wo_1", { title: "做登录页和注册页" });
        return toolUse(fauxToolCall("work_order_list", {}, { id: "c" }));
      },
      fauxAssistantMessage("看过了"),
    ]);
    env.host.run("dot.message.send", { dotId: chief, text: "看看任务单" });
    await env.manager.whenIdle(chief);
    const rs = toolResults(env, env.host.dot(chief).currentSessionId!);
    expect(rs).toHaveLength(3);
    expect(rs[0]).toContain("做登录页");
    expect(rs[1]).toBe(NO_CHANGE_TEXT);
    expect(rs[2]).toContain("做登录页和注册页");
  });
});

describe("信息搜集让空闲的 Dot 超了日花费：当场暂停（m2-spec 3.7）", () => {
  test("用量更新让今天的花费到了上限：以 actor=runtime 提交 dot.pause(daily_cost)，只提交一次；没到上限的不暂停", async () => {
    const env = await setup();
    env.host.setSettings((s) => ({ ...s, runaway: { ...s.runaway, dailyCostUsd: 1 } }));
    const startedAt = new Date(env.host.clock.nowMs()).toISOString();
    addInfoTask(env.host, { id: "it_1", dotId: env.dotId, status: "running", completedAt: null, startedAt, usage: { modelRequests: 1, toolCalls: 0, pagesFetched: 0, charsRead: 0, inputTokens: 0, outputTokens: 0, costUsd: 0.4 } });
    await env.idle();
    expect(env.host.dot(env.dotId).status).toBe("idle");
    // 同一段时间里连着两次用量更新：只提交一次暂停。
    env.host.mutate((d) => d.update("infoTasks", "it_1", { usage: { ...d.get("infoTasks", "it_1")!.usage, costUsd: 1.2 } }));
    env.host.mutate((d) => d.update("infoTasks", "it_1", { usage: { ...d.get("infoTasks", "it_1")!.usage, costUsd: 1.3 } }));
    await env.idle();
    const pauses = env.host.commandsOf("dot.pause");
    expect(pauses).toHaveLength(1);
    expect(pauses[0]!.cmd.actor).toBe("runtime");
    expect(pauses[0]!.cmd.body.payload).toMatchObject({ dotId: env.dotId, reason: "daily_cost" });
    expect(env.host.dot(env.dotId)).toMatchObject({ status: "paused", pauseReason: "daily_cost" });
    // 已经暂停了：之后的用量更新不再提交。
    env.host.mutate((d) => d.update("infoTasks", "it_1", { usage: { ...d.get("infoTasks", "it_1")!.usage, costUsd: 1.5 } }));
    await env.idle();
    expect(env.host.commandsOf("dot.pause")).toHaveLength(1);
  });

  test("用量过上限时 Dot 正在跑一轮、这一轮没再发请求就结束了：一结束就暂停（只提交一次）", async () => {
    const env = await setup();
    env.host.setSettings((s) => ({ ...s, runaway: { ...s.runaway, dailyCostUsd: 1 } }));
    const startedAt = new Date(env.host.clock.nowMs()).toISOString();
    addInfoTask(env.host, { id: "it_1", dotId: env.dotId, status: "running", completedAt: null, startedAt, usage: { modelRequests: 1, toolCalls: 0, pagesFetched: 0, charsRead: 0, inputTokens: 0, outputTokens: 0, costUsd: 0.4 } });
    await env.idle();
    const gate = new Gate();
    env.faux.setResponses([gated(gate, fauxAssistantMessage("好的，我盯着。"))]);
    env.send("帮我盯一下");
    await gate.entered;
    expect(env.host.dot(env.dotId).status).toBe("running");
    // 这一轮的请求已经发出去了；这时信息搜集的用量过了上限：在跑的这一轮不当场暂停。
    env.host.mutate((d) => d.update("infoTasks", "it_1", { usage: { ...d.get("infoTasks", "it_1")!.usage, costUsd: 1.2 } }));
    await Promise.resolve();
    expect(env.host.commandsOf("dot.pause")).toHaveLength(0);
    expect(env.host.dot(env.dotId).status).toBe("running");
    // 这一轮用一句话结束、没再发请求：结束后补查，暂停。
    gate.open();
    await env.idle();
    const pauses = env.host.commandsOf("dot.pause");
    expect(pauses).toHaveLength(1);
    expect(pauses[0]!.cmd.actor).toBe("runtime");
    expect(pauses[0]!.cmd.body.payload).toMatchObject({ dotId: env.dotId, reason: "daily_cost", dotTurnId: null });
    expect(env.host.dot(env.dotId)).toMatchObject({ status: "paused", pauseReason: "daily_cost" });
    expect(env.faux.state.callCount).toBe(1);
  });

  test("没有信息搜集、只是 Dot 自己这一轮花过了上限：照里程碑 1，一轮结束时不暂停，下一次请求前才暂停", async () => {
    const env = await setup({ models: [{ id: "pricey", cost: { input: 1000, output: 1000, cacheRead: 1000, cacheWrite: 1000 }, contextWindow: 128000 }] });
    env.host.setSettings((s) => ({ ...s, runaway: { ...s.runaway, dailyCostUsd: 0.5 } }));
    env.faux.setResponses([fauxAssistantMessage("好的"), fauxAssistantMessage("不会发出")]);
    env.send("你好");
    await env.idle();
    // 这一轮花的已经过了上限，但这一轮里没有信息搜集的用量更新：结束时不补查（m1-spec 3.7 的检查在每次请求前）。
    expect(env.host.commandsOf("dot.pause")).toHaveLength(0);
    expect(env.host.dot(env.dotId).status).toBe("idle");
    env.send("再说一句");
    await env.idle();
    expect(env.host.dot(env.dotId)).toMatchObject({ status: "paused", pauseReason: "daily_cost" });
    expect(env.faux.state.callCount).toBe(1);
  });

  test("一轮结束时今天的花费没到上限：不暂停", async () => {
    const env = await setup();
    env.host.setSettings((s) => ({ ...s, runaway: { ...s.runaway, dailyCostUsd: 1 } }));
    const startedAt = new Date(env.host.clock.nowMs()).toISOString();
    addInfoTask(env.host, { id: "it_1", dotId: env.dotId, status: "running", completedAt: null, startedAt, usage: { modelRequests: 1, toolCalls: 0, pagesFetched: 0, charsRead: 0, inputTokens: 0, outputTokens: 0, costUsd: 0.4 } });
    await env.idle();
    env.faux.setResponses([fauxAssistantMessage("收到")]);
    env.send("你好");
    await env.idle();
    expect(env.host.commandsOf("dot.pause")).toHaveLength(0);
    expect(env.host.dot(env.dotId).status).toBe("idle");
  });
});
