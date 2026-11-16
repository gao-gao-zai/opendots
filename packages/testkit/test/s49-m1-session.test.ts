// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 49（m2-spec 9.2）：M1 留下的会话。工具集和请求不变，第一批追加完整状态板，网页提示新开会话；给它下单、发消息、
// 交接 Agent 都被拒，提示先新开会话；新开会话后拿到新工具，下单成功（3.6，D-118）。
// "M1 留下的会话"照 M1 的 doRotate 写进去（toolsetVersion、board 取默认值 1、null），再重启一次，模拟升级到里程碑 2 后启动。
import { SpecialistDotTools, TOOLSET_VERSION, type DotHierarchy, type DotListItem, type DotSession } from "@opendots/contracts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Scenario, envelopeItems, type TurnScript } from "../src/index.ts";
import {
  allBatches,
  appendM1History,
  currentSession,
  declaredTools,
  deliveriesTo,
  m1SystemPrompt,
  m1Tools,
  openWeb,
  requestCount,
  systemPromptOf,
  useM1Session,
  type Web,
} from "./helpers/g2-identity-mail.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const OLD = "还在旧会话，请让用户先给它新开会话";

let sc: Scenario;
let web: Web;
let chief = "";
let be = "";
let m1: DotSession;
let userAgent = "";
/** M1 时已经有的那段对话（重启前写进会话）。 */
let history: unknown[] = [];

/** 你直接建的 Agent：跑一轮就收尾。 */
const script: TurnScript = (sess) => {
  sess.message("看完了");
  sess.endTurn("completed");
};

beforeAll(async () => {
  const first = await Scenario.create({ chief: true, dots: [{ name: "后端", charter: "管后端的接口和数据库" }], http: true, script });
  be = first.dots["后端"]!;
  try {
    m1 = await useM1Session(first, be);
    history = await appendM1History(first, be, "你好，先熟悉一下项目", "好的，我先看看。");
  } catch (err) {
    // 还没交给 sc 之前出错：自己关掉，不留进程和临时目录。
    await first.close();
    throw err;
  }
  // 升级到里程碑 2 后重启（restart 接管临时目录，之后由 sc 关）。
  sc = await first.restart({ app: { port: 0 }, script });
  chief = sc.chiefDotId;
  web = await openWeb(sc);
});

afterAll(async () => {
  await sc?.close();
});

describe("场景 49：M1 留下的会话", () => {
  it("场景 49：重启后会话照旧是 M1 那一个，平台不替你换", () => {
    expect(m1).toMatchObject({ toolsetVersion: 1, board: null, nonce: "m1legacy0nonce", status: "active" });
    expect(sc.get("dots", be).currentSessionId).toBe(m1.id);
    expect(currentSession(sc, be)).toMatchObject({ id: m1.id, toolsetVersion: 1, board: null, systemPrompt: m1.systemPrompt });
  });

  it("场景 49：工具集和请求不变：系统提示词、工具都是会话里存的 M1 那一份；第一批末尾追加完整状态板，之后没变化就不追加", async () => {
    const before = requestCount(sc, be);
    await sc.tell("你好，看看现在有什么事", { dotId: be });
    await sc.settle();
    const reqs = sc.model.for(be).requests;
    expect(reqs.length).toBe(before + 1);
    const req = reqs.at(-1)!;

    // 系统提示词逐字是 M1 存的那份：信封一节还是"source 只有四种"，没有状态板一节。
    const expectedPrompt = m1SystemPrompt(sc.get("dots", be), [sc.get("projects", sc.projectId)], "m1legacy0nonce");
    expect(m1.systemPrompt).toBe(expectedPrompt);
    expect(systemPromptOf(req)).toBe(m1.systemPrompt);
    expect(systemPromptOf(req)).toContain("source 只有四种");
    expect(systemPromptOf(req)).not.toContain("# 状态板");
    // 工具集是 M1 的（名字、说明、参数都一样）：没有 dot_send、info_search、info_read，work_order_update 也没有 rejected。
    const tools = declaredTools(req);
    expect(tools).toEqual(m1Tools());
    const names = tools.map((t) => t.name);
    for (const t of ["dot_send", "info_search", "info_read"]) expect(names).not.toContain(t);
    expect(JSON.stringify(tools.find((t) => t.name === "work_order_update")!.parameters)).not.toContain("rejected");

    // M1 时的那段对话原样留在请求里，紧跟在系统提示词后面，逐字节相同。
    const firstNonSystem = req.messages.findIndex((m) => (m as { role: string }).role !== "system");
    expect(JSON.stringify(req.messages.slice(firstNonSystem, firstNonSystem + history.length))).toBe(JSON.stringify(history));

    // 升级后的第一批：你的消息，后面追加一项完整的状态板（source=platform kind=status_board）。M1 那一批没有状态板。
    const batches = allBatches(sc, be);
    expect(batches).toHaveLength(2);
    expect(envelopeItems(batches[0]!).map((i) => [i.source, i.kind])).toEqual([["user", "user_message"]]);
    const items = envelopeItems(batches[1]!);
    expect(items.map((i) => [i.source, i.kind])).toEqual([
      ["user", "user_message"],
      ["platform", "status_board"],
    ]);
    expect(items.every((i) => i.nonce === "m1legacy0nonce")).toBe(true);
    expect(items[1]!.text).toMatch(/^# 状态板（平台在 .+ 生成）/);
    expect(items[1]!.text).toContain("下面是平台记录的现状");

    // 第二批：什么都没变，不再追加。前一次请求的内容是后一次的前缀，逐字节相同。
    await sc.tell("好的，继续", { dotId: be });
    await sc.settle();
    const req2 = sc.model.for(be).requests.at(-1)!;
    const second = allBatches(sc, be);
    expect(second).toHaveLength(3);
    expect(envelopeItems(second[2]!).map((i) => [i.source, i.kind])).toEqual([["user", "user_message"]]);
    expect(JSON.stringify(req2.messages.slice(0, req.messages.length))).toBe(JSON.stringify(req.messages));
    expect(declaredTools(req2)).toEqual(m1Tools());
    expect(currentSession(sc, be).id).toBe(m1.id);
  });

  it("场景 49：网页提示新开会话：Dot 列表、层级图、会话列表里它的当前会话 toolsetVersion 是 1；总 Dot 的 dot_list 也标出来", async () => {
    const dots = await web.get<{ items: DotListItem[] }>("/dots");
    expect(dots.items.find((d) => d.id === be)).toMatchObject({ id: be, currentSessionId: m1.id, toolsetVersion: 1 });
    expect(dots.items.find((d) => d.id === chief)?.toolsetVersion).toBe(TOOLSET_VERSION);
    const sessions = await web.get<{ items: DotSession[] }>(`/dots/${be}/sessions`);
    // 网页的横幅照这个判断：当前会话 active，toolsetVersion 低于 2。
    expect(sessions.items.find((s) => s.id === m1.id)).toMatchObject({ status: "active", toolsetVersion: 1 });
    const tree = await web.get<DotHierarchy>("/dots/hierarchy");
    expect(tree.specialists.find((d) => d.id === be)?.toolsetVersion).toBe(1);
    expect(tree.chief?.toolsetVersion).toBe(TOOLSET_VERSION);

    const list = await sc.chiefTool<{ text: string }>("dot_list", {});
    // dot_list 每个专业 Dot 两行：第一行是名字和状态，第二行末尾写会话是不是旧版。标在后端那一块上。
    const lines = list.text.split("\n");
    const at = lines.findIndex((l) => l.includes(`（${be}）`));
    expect(at, list.text).toBeGreaterThanOrEqual(0);
    expect(lines[at]).toContain("后端");
    expect(lines[at + 1]).toContain("会话是旧版：收不了任务单和 Dot 之间的消息，要请用户先给它新开会话");
    // capabilities 的专业 Dot 名册里也标出来（3.6 第 3 条）。
    const caps = await sc.chiefTool<{ text: string }>("capabilities", {});
    const capLine = caps.text.split("\n").find((l) => l.startsWith("- ") && l.includes(`（${be}）`) && l.includes("["));
    expect(capLine, caps.text).toBeDefined();
    expect(capLine).toContain("会话是旧版");
  });

  it("场景 49：给它下单、发消息、交接 Agent 都被拒，提示先新开会话", async () => {
    const beRequests = requestCount(sc, be);
    // 总 Dot 给它下单：工具结果写明对方还在旧会话。
    const order = await sc.issueWorkOrder({ title: "加一个健康检查接口", toDotId: be });
    expect(order).toEqual({ text: expect.stringContaining(OLD) });
    expect((order as unknown as { text: string }).text).toContain(`「后端」（${be}）`);
    // 总 Dot 给它发消息：同样被拒。
    const mail = await sc.chiefTool<{ text: string }>("dot_send", { toDotId: be, kind: "notice", title: "本周重点", body: "先做健康检查" });
    expect(mail.text).toContain(OLD);
    await sc.settle();
    expect(sc.find("workOrders")).toEqual([]);
    expect(sc.find("dotMails")).toEqual([]);
    expect(deliveriesTo(sc, be).filter((x) => x.source === "dot")).toEqual([]);
    expect(requestCount(sc, be)).toBe(beRequests);

    // 你在网页上直接建一个 Agent，再交给它接管：409，提示先新开会话。
    const wsRes = await web.post("/workspaces", { commandId: "web:s49-ws", projectId: sc.projectId, shortName: "health" });
    expect(wsRes.status).toBe(200);
    const workspaceId = ((await wsRes.json()) as { result: { workspaceId: string } }).result.workspaceId;
    await sc.until("worktree 建好", () => sc.get("workspaces", workspaceId).status === "ready");
    const agRes = await web.post("/agents", { commandId: "web:s49-agent", workspaceId, title: "看看健康检查怎么做", brief: "调研一下", preset: "read_only" });
    expect(agRes.status).toBe(200);
    userAgent = ((await agRes.json()) as { result: { agentId: string } }).result.agentId;
    await sc.until("Agent 跑完一轮", () => sc.get("agents", userAgent).status === "idle");
    const ho = await web.post(`/agents/${userAgent}/handover`, { commandId: "web:s49-handover-1", dotId: be });
    expect(ho.status).toBe(409);
    const err = (await ho.json()) as { error: { code: string; message: string } };
    expect(err.error.code).toBe("invalid_state");
    expect(err.error.message).toContain("还在旧会话里");
    expect(err.error.message).toContain("请先给它新开会话");
    await sc.settle();
    expect(sc.get("agents", userAgent).dotId).toBeNull();
    expect(deliveriesTo(sc, be, { kind: "agent_handover" })).toEqual([]);
    // 被拒的这几次都没有替你换会话。
    expect(sc.get("dots", be).currentSessionId).toBe(m1.id);
  });

  it("场景 49：新开会话后拿到新工具，下单、发消息、交接都成功", async () => {
    const res = await web.post(`/dots/${be}/sessions`, { commandId: "web:s49-new-session" });
    expect(res.status).toBe(200);
    await sc.settle();
    const fresh = currentSession(sc, be);
    expect(fresh.id).not.toBe(m1.id);
    expect(fresh.toolsetVersion).toBe(TOOLSET_VERSION);
    expect(fresh.board).not.toBeNull();
    expect(fresh.tools.map((t) => t.name).sort()).toEqual(Object.keys(SpecialistDotTools).sort());
    expect(fresh.systemPrompt).toContain("source 有五种");
    expect(fresh.systemPrompt).toContain("# 状态板（平台在 ");
    expect(sc.get("dotSessions", m1.id).status).not.toBe("active");
    const dots = await web.get<{ items: DotListItem[] }>("/dots");
    expect(dots.items.find((d) => d.id === be)?.toolsetVersion).toBe(TOOLSET_VERSION);

    // 总 Dot 下单成功：返回 submitted，后端被唤醒，第一次请求就带着新工具。
    const order = await sc.issueWorkOrder({ title: "加一个健康检查接口", toDotId: be, acceptanceCriteria: "GET /health 返回 200" });
    expect(order).toEqual({ workOrderId: expect.any(String), status: "submitted" });
    expect(sc.get("workOrders", order.workOrderId)).toMatchObject({ status: "submitted", dotId: be, issuerDotId: chief, origin: "dot" });
    const woDl = deliveriesTo(sc, be, { kind: "work_order" });
    expect(woDl).toHaveLength(1);
    expect(woDl[0]).toMatchObject({ source: "dot", status: "delivered" });
    const req = sc.model.for(be).requests.at(-1)!;
    expect(systemPromptOf(req)).toBe(fresh.systemPrompt);
    const names = declaredTools(req).map((t) => t.name);
    for (const t of ["dot_send", "info_search", "info_read"]) expect(names).toContain(t);

    // 发消息成功。
    const mail = await sc.chiefTool<{ mailId: string }>("dot_send", { toDotId: be, kind: "notice", title: "本周重点", body: "先做健康检查" });
    expect(sc.get("dotMails", mail.mailId)).toMatchObject({ fromDotId: chief, toDotId: be });
    // 交接成功。
    const ho = await web.post(`/agents/${userAgent}/handover`, { commandId: "web:s49-handover-2", dotId: be });
    expect(ho.status).toBe(200);
    await sc.settle();
    expect(sc.get("agents", userAgent).dotId).toBe(be);
    expect(deliveriesTo(sc, be, { kind: "agent_handover" })).toHaveLength(1);
  });
});
