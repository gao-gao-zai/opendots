// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 48（m2-spec 9.2）：状态板的基线。基线存在 DotMessage 上，每批不多写 `dot_session.updated`；重启后第一批的状态更新
// 相对于重启前最后送达的那一份；在队列里、被丢弃的批次不推进基线；在途时中断，下一批的状态更新相对于在途那批；
// 新开会话后基线是新系统提示词里那一份（3.3，D-163）。
import { afterEach, describe, expect, it, vi } from "vitest";
import { Scenario, fauxAssistantMessage, textOf } from "../src/index.ts";
import {
  Gate,
  batchWith,
  boardExtraOf,
  changeLines,
  holdAt,
  openAllGates,
  openWorkOrder,
  spawn,
  storedBatches,
  updateWorkOrder,
  userMessageStart,
} from "./helpers/g3-board-patrol.ts";

vi.setConfig({ testTimeout: 120_000 });

let s: Scenario | null = null;
afterEach(async () => {
  openAllGates();
  await s?.close();
  s = null;
});

async function tellAndGetBatch(sc: Scenario, text: string): Promise<string> {
  await sc.tell(text);
  await sc.settle();
  return batchWith(sc, text).text;
}

function inspect(sc: Scenario) {
  const r = sc.app.dots.inspect(sc.dotId);
  if (!r) throw new Error("Dot 的运行时还没建好");
  return r;
}

describe("场景 48：状态板的基线", () => {
  it("基线存在带它的那条 DotMessage 上（dot.message.appended 的 board、dot_messages.board_json）；每批不多写 dot_session.updated，会话里的快照不变", async () => {
    s = await Scenario.create();
    const sc = s;
    await tellAndGetBatch(sc, "开始");
    const sessionId = sc.get("dots", sc.dotId).currentSessionId!;
    const startBoard = sc.get("dotSessions", sessionId).board;
    const before = sc.app.store.lastSequence();

    const wo = await openWorkOrder(sc, "基线单");
    await tellAndGetBatch(sc, "第一批");
    await updateWorkOrder(sc, wo, { progress: "写了一半" });
    await tellAndGetBatch(sc, "第二批");
    await tellAndGetBatch(sc, "第三批");

    // 每一批的 dot.message.appended：附了状态更新的带 board，没附的不带。
    const appended = sc
      .events("dot.message.appended")
      .filter((e) => e.sequence > before)
      .map((e) => e.payload as { role: string; ordinal: number; message: unknown; board: unknown })
      .filter((p) => p.role === "user");
    expect(appended.map((p) => textOf(p.message).match(/第.批/)?.[0])).toEqual(["第一批", "第二批", "第三批"]);
    const [p1, p2, p3] = appended;
    expect(p1!.board).toMatchObject({ workOrders: { [wo]: { status: "working", progress: null } } });
    expect(p2!.board).toMatchObject({ workOrders: { [wo]: { status: "working", progress: "写了一半" } } });
    expect(p3!.board ?? null).toBeNull();
    // 落在 dot_messages 的 board_json 列上，和事件里的一样。
    const raw = sc.app.db.raw.prepare("SELECT ordinal, board_json FROM dot_messages WHERE dot_session_id = ? ORDER BY ordinal").all(sessionId) as { ordinal: number; board_json: string | null }[];
    const col = new Map(raw.map((r) => [Number(r.ordinal), r.board_json]));
    expect(JSON.parse(col.get(p1!.ordinal)!)).toEqual(p1!.board);
    expect(JSON.parse(col.get(p2!.ordinal)!)).toEqual(p2!.board);
    expect(col.get(p3!.ordinal)).toBeNull();
    // 读基线：最后一条带快照的消息上那一份。
    expect(inspect(sc).baseBoard).toEqual(p2!.board);

    // dot_session.updated 只有 M1 就有的那几次（dot.turn.record 每轮最多一次），快照没有写进会话。
    const updated = sc.events("dot_session.updated").filter((e) => e.sequence > before).map((e) => e.payload as { id: string; board: unknown });
    const turns = new Set(sc.events("dot.turn.updated").filter((e) => e.sequence > before).map((e) => (e.payload as { id: string }).id));
    expect(turns.size).toBe(3);
    expect(updated.length).toBeLessThanOrEqual(turns.size);
    for (const u of updated) expect(u).toMatchObject({ id: sessionId, board: startBoard });
    expect(sc.get("dotSessions", sessionId).board).toEqual(startBoard);
  });

  it("重启后，第一批的状态更新相对于重启前最后送达的那一份：送达过的变化不再写，之后没送达的变化照写", async () => {
    s = await Scenario.create();
    const sc = s;
    await tellAndGetBatch(sc, "开始");
    const woA = await openWorkOrder(sc, "甲单");
    expect(changeLines(boardExtraOf(await tellAndGetBatch(sc, "第一批")))).toEqual([`- 新任务单 ${woA} [working] 甲单`]);
    await updateWorkOrder(sc, woA, { progress: "甲单进度一" });
    expect(changeLines(boardExtraOf(await tellAndGetBatch(sc, "第二批")))).toEqual([`- 任务单 ${woA} 进度更新：甲单进度一`]);
    const lastDelivered = batchWith(sc, "第二批").row;
    expect(lastDelivered.board).not.toBeNull();
    // 之后又送了一批，没有变化、不带快照：读基线时跳过它，取最后一条带快照的。
    expect(boardExtraOf(await tellAndGetBatch(sc, "第三批没有变化"))).toBeNull();
    const lastBatch = batchWith(sc, "第三批没有变化").row;
    expect(lastBatch.board).toBeNull();
    // 这张单开了，还没送进去就崩溃了。
    const woB = await openWorkOrder(sc, "乙单");
    await sc.settle();

    const s2 = await sc.restart({ crash: true });
    s = s2;
    await s2.settle();
    // 照"读基线"从数据库取：重启前最后送达的那一份。
    expect(inspect(s2).baseBoard).toEqual(lastDelivered.board);
    await s2.tell("重启后第一条");
    await s2.settle();
    const after = storedBatches(s2).filter((m) => m.ordinal > lastBatch.ordinal);
    expect(after.length).toBeGreaterThan(0);
    const first = textOf(after[0]!.message);
    expect(changeLines(boardExtraOf(first))).toEqual([`- 新任务单 ${woB} [working] 乙单`]);
    expect(first).not.toContain("甲单进度一");
  });

  it("在插话队列里、被换掉的那一批不推进基线：新拼的一批照旧相对于已送达的那一份，两次的变化都写；被换掉的那批没有进上下文", async () => {
    s = await Scenario.create();
    const sc = s;
    await tellAndGetBatch(sc, "开始");
    const delivered = inspect(sc).baseBoard;

    // 第一条的模型请求卡住：之后来的消息排进 pi 的插话队列。
    const modelGate = new Gate();
    sc.model.for(sc.dotId).script(
      async () => {
        await modelGate.pass();
        return fauxAssistantMessage("收到第一条");
      },
      fauxAssistantMessage("收到第二、三条"),
    );
    await sc.tell("第一条");
    await modelGate.entered;

    const woX = await openWorkOrder(sc, "排队时开的甲单");
    await sc.tell("第二条");
    const q1 = inspect(sc);
    expect(q1.queuedDeliveryIds).toHaveLength(1);
    expect(q1.queuedBoard?.workOrders[woX]).toMatchObject({ status: "working" });
    expect(q1.baseBoard).toEqual(delivered);

    // 又一个变化、又一条消息：排着的那批被换掉，它的快照跟着丢掉。
    const woY = await openWorkOrder(sc, "排队时开的乙单");
    await sc.tell("第三条");
    const q2 = inspect(sc);
    expect(q2.queuedDeliveryIds).toHaveLength(2);
    expect(Object.keys(q2.queuedBoard!.workOrders).sort()).toEqual([woX, woY].sort());
    expect(q2.takenBoard).toBeNull();
    expect(q2.baseBoard).toEqual(delivered);

    modelGate.open();
    await sc.settle();
    const b = batchWith(sc, "第三条").text;
    expect(b).toContain("第二条");
    expect(changeLines(boardExtraOf(b))).toEqual([`- 新任务单 ${woX} [working] 排队时开的甲单`, `- 新任务单 ${woY} [working] 排队时开的乙单`]);
    // 被换掉的那一批（只有第二条）没有落库，也没有送进模型。
    for (const m of storedBatches(sc)) {
      const t = textOf(m.message);
      if (t.includes("第二条")) expect(t).toContain("第三条");
    }
    for (const r of sc.model.for(sc.dotId).requests) {
      for (const m of r.messages) {
        const t = textOf(m);
        if (t.includes("第二条")) expect(t).toContain("第三条");
      }
    }
    expect(inspect(sc).baseBoard).toEqual(batchWith(sc, "第三条").row.board);
  });

  it("在途时中断：pi 已取走、还没写进上下文的那一批，空档里又来一条，新的一批相对于在途那批比（Agent 从 running 变 waiting 又变回 running 也写出来）", async () => {
    s = await Scenario.create({ script: () => {} });
    const sc = s;
    const agentId = await spawn(sc, { title: "读代码" });
    await sc.until("Agent 在跑", () => sc.get("agents", agentId).status === "running");
    expect(changeLines(boardExtraOf(await tellAndGetBatch(sc, "第一批")))).toEqual([expect.stringMatching(new RegExp(`^- 新 Agent ${agentId} \\[running\\] 读代码`))]);
    const s1 = inspect(sc).baseBoard;

    // Agent 请求审批：waiting，有一条新的待处理请求。
    const { id: reqId } = sc.codex.session(agentId)!.request({ kind: "agent_approval", title: "运行 ls", body: "ls -la" });
    await sc.until("Agent 在等审批", () => sc.get("agents", agentId).status === "waiting");

    // 第二批被 pi 取走，卡在它的 message_start 和 message_end 之间（还没写进上下文）。
    const gap = holdAt(sc, userMessageStart("第二批"));
    const told = sc.tell("第二批");
    await gap.entered;
    await told;
    const d2 = sc.deliveries({ kind: "user_message" }).find((d) => d.text === "第二批")!;
    expect(sc.get("deliveries", d2.id).status).toBe("pending");

    // 空档里：你批准了（Agent 回到 running、请求处理掉了），又发一条。
    await sc.run("user", { type: "request.respond", payload: { requestId: reqId, by: "user", optionId: "accept", text: null } });
    await sc.waitFor("Agent 回到 running", () => sc.get("agents", agentId).status === "running" && sc.get("requests", reqId).status === "resolved");
    await sc.tell("第三批");
    const mid = inspect(sc);
    // 在途那批带的快照成了基线（takenBoard）：Agent 是 waiting、请求还在；落库的基线还是第一批那一份。
    expect(mid.inFlight).toContain(d2.id);
    expect(mid.takenBoard?.agents[agentId]?.status).toBe("waiting");
    expect(mid.takenBoard?.requests[reqId]).toBeDefined();
    expect(mid.baseBoard).toEqual(s1);
    expect(mid.queuedBoard?.agents[agentId]?.status).toBe("running");

    gap.open();
    await sc.settle();
    expect(changeLines(boardExtraOf(batchWith(sc, "第二批").text)).sort()).toEqual(
      [`- Agent ${agentId}：从 running 到 waiting`, `- 新的待处理请求 ${reqId} [agent_approval] 运行 ls`].sort(),
    );
    // 第三批相对于在途的第二批：变回 running、请求处理掉了都写出来（相对于第一批的话 Agent 算没变，请求也不会出现）。
    const b3 = batchWith(sc, "第三批").text;
    expect(b3).not.toContain("第二批");
    expect(changeLines(boardExtraOf(b3)).sort()).toEqual([`- Agent ${agentId}：从 waiting 到 running`, `- 请求 ${reqId} 已经处理掉了`].sort());
    const end = inspect(sc);
    expect(end.takenBoard).toBeNull();
    expect(end.baseBoard).toEqual(batchWith(sc, "第三批").row.board);
  });

  it("在途时 Dot 被你暂停（中止 pi，D-163 第 3 点先清空插话队列）：排着的那批连同快照丢掉；没写进上下文的在途那批也不落库，恢复后和排着的消息合成一批只送一次，状态更新相对于 Dot 真正看到的那一份", async () => {
    s = await Scenario.create({ script: () => {} });
    const sc = s;
    const agentId = await spawn(sc, { title: "读代码" });
    await sc.until("Agent 在跑", () => sc.get("agents", agentId).status === "running");
    await tellAndGetBatch(sc, "第一批");
    const s1 = batchWith(sc, "第一批").row.board;
    expect(s1?.agents[agentId]?.status).toBe("running");
    const { id: reqId } = sc.codex.session(agentId)!.request({ kind: "agent_approval", title: "运行 ls", body: "ls -la" });
    await sc.until("Agent 在等审批", () => sc.get("agents", agentId).status === "waiting");

    const gap = holdAt(sc, userMessageStart("第二批"));
    const told = sc.tell("第二批");
    await gap.entered;
    await told;
    await sc.run("user", { type: "request.respond", payload: { requestId: reqId, by: "user", optionId: "accept", text: null } });
    await sc.waitFor("Agent 回到 running", () => sc.get("agents", agentId).status === "running" && sc.get("requests", reqId).status === "resolved");
    await sc.tell("第三批");
    expect(inspect(sc).takenBoard?.agents[agentId]?.status).toBe("waiting");
    expect(inspect(sc).queuedBoard?.agents[agentId]?.status).toBe("running");

    // 中断：你暂停 Dot。pi 被中止（监听器随之放行），插话队列清空，排着的第三批没有送进去。
    await sc.run("user", { type: "dot.pause", payload: { dotId: sc.dotId } });
    gap.open();
    await sc.settle();
    expect(sc.get("dots", sc.dotId).status).toBe("paused");
    const pendingTexts = sc.deliveries({ kind: "user_message" }).filter((d) => d.status === "pending").map((d) => d.text);
    expect(pendingTexts).toEqual(["第二批", "第三批"]);
    // 在途那批还没写进上下文就被中止：没有落库，Dot 没看到它带的那份快照，基线不前进。
    expect(storedBatches(sc).some((m) => textOf(m.message).includes("第二批"))).toBe(false);

    await sc.run("user", { type: "dot.resume", payload: { dotId: sc.dotId } });
    await sc.settle();
    const b = batchWith(sc, "第三批");
    expect(b.text).toContain("第二批");
    for (const t of ["第二批", "第三批"]) {
      expect(storedBatches(sc).filter((m) => textOf(m.message).includes(t))).toHaveLength(1);
      expect(sc.model.for(sc.dotId).requests.at(-1)!.messages.filter((m) => textOf(m).includes(t))).toHaveLength(1);
    }
    // 相对于 Dot 真正看到的第一批那一份：Agent 在那份里就是 running、也没有那条请求，所以不写"从 waiting 到 running"，
    // 也不写一条它从没见过的请求"已经处理掉了"。
    const u = boardExtraOf(b.text);
    expect(u === null ? "" : u.text).not.toContain(agentId);
    expect(u === null ? "" : u.text).not.toContain(reqId);
    expect(inspect(sc).baseBoard).toEqual(b.row.board ?? s1);
  });

  it("新开会话后，基线是新系统提示词里那一份：开会话之前没送达的变化不在第一批里重复，之后只写新的变化", async () => {
    s = await Scenario.create();
    const sc = s;
    await tellAndGetBatch(sc, "开始");
    const woA = await openWorkOrder(sc, "甲单");
    await tellAndGetBatch(sc, "旧会话的一批");
    // 旧会话里还没送进去的变化。
    const woB = await openWorkOrder(sc, "乙单");
    await sc.settle();

    const oldSession = sc.get("dots", sc.dotId).currentSessionId;
    await sc.run("user", { type: "dot.session.start_new", payload: { dotId: sc.dotId } });
    await sc.settle();
    const session = sc.get("dotSessions", sc.get("dots", sc.dotId).currentSessionId!);
    expect(session.id).not.toBe(oldSession);
    expect(Object.keys(session.board!.workOrders).sort()).toEqual([woA, woB].sort());
    // 写进 dot_session.started 的就是这一份；运行时的基线也是它。
    expect(sc.events("dot_session.started").map((e) => e.payload as { id: string; board: unknown }).find((p) => p.id === session.id)?.board).toEqual(session.board);
    expect(inspect(sc).baseBoard).toEqual(session.board);

    const b1 = await tellAndGetBatch(sc, "新会话第一批");
    expect(boardExtraOf(b1)).toBeNull();
    await updateWorkOrder(sc, woB, { progress: "乙单进度" });
    const b2 = await tellAndGetBatch(sc, "新会话第二批");
    expect(changeLines(boardExtraOf(b2))).toEqual([`- 任务单 ${woB} 进度更新：乙单进度`]);
  });
});
