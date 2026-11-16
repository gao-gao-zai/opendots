// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 55（m2-spec 9.2）：信息搜集的上限。模型请求、工具调用、页数、字数、输入 token、超时各自生效；
// 到上限后 submit_result 照常能交回；并发上限 3 单独计数，不占 Codex 名额；每个 Dot 第 6 个被拒；
// 你在网页上停止 queued 和 running 的任务；处理函数出错不整单重跑（4.6，D-61）。
// 不调用任何真实模型，不联网：信息搜集用 FauxInfoModel，网页由 127.0.0.1 上的服务器提供；时间用手动时钟推进。
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { Scenario, allText, fauxAssistantMessage, fauxToolCall, hit, htmlPage, type InfoStep, type TurnScript } from "../src/index.ts";
import { call, heldStep, infoRunEffects, pair, releaseAllHeld, toolExchanges } from "./helpers/g4-info.ts";

vi.setConfig({ testTimeout: 120_000 });

let s: Scenario | null = null;
afterEach(async () => {
  releaseAllHeld();
  await s?.close();
  s = null;
});

const LIMIT_TEXT = "已到上限，请立即用 submit_result 交回已有的结论。";
const FINAL_TAIL = "请立即用 submit_result 交回已有的结论，查不到的写进 gaps；不要再调用别的工具。";

/** 一步：记下这次请求的上下文，再交回结果。 */
function submitAndKeep(into: TranscriptContext[], summary: string): InfoStep {
  return (ctx) => {
    into.push(ctx);
    return fauxAssistantMessage(fauxToolCall("submit_result", { summary }));
  };
}

/** 发给某个 Dot、关于某个任务的 info_failed。 */
function failures(sc: Scenario, infoTaskId: string, dotId = sc.dotId) {
  return sc.find("deliveries", { dotId, kind: "info_failed" }).filter((d) => d.attrs.info === infoTaskId);
}

/** 起一个场景，打开信息搜集（不要搜索来源时只能抓取），改上限。 */
async function setup(limits: Record<string, unknown>, opts: { search?: boolean } = {}): Promise<Scenario> {
  s = await Scenario.create();
  await s.info.enable({ ...(opts.search ? {} : { sources: [] }), settings: limits });
  return s;
}

describe("场景 55：信息搜集的上限各自生效，到上限后 submit_result 照常能交回", () => {
  it("场景 55：模型请求上限：只剩一次时进入收尾，收尾时 submit_result 照常交回；一直不交回的，到上限按失败（limit）结束", async () => {
    const sc = await setup({ maxModelRequests: 3 }, { search: true });
    sc.info.search.fallback = [hit("一条", "http://docs.example.test/x", "摘要")];

    // 甲：一直调工具，不交回。
    const a = await sc.info.start("甲：一直搜");
    sc.info.model.for(a.infoTaskId).search("一").search("二").search("三").search("四");
    await sc.settle();
    const ta = sc.info.task(a.infoTaskId);
    expect(ta.status).toBe("failed");
    expect(ta.failure).toEqual({ kind: "limit", message: "模型请求已到上限 3 次" });
    expect(ta.usage.modelRequests).toBe(3);
    expect(sc.info.model.requestsOf(a.infoTaskId)).toHaveLength(3);
    // 第 2 次请求之后只剩 1 次：进入收尾，之后的工具一律不执行，平台插进收尾的通知。
    expect(sc.info.search.queries.map((q) => q.query)).toEqual(["一"]);
    const third = sc.info.model.requestsOf(a.infoTaskId)[2]!;
    expect(allText(third)).toContain(`模型请求只剩 1 次。${FINAL_TAIL}`);
    expect(toolExchanges(third).at(-1)).toMatchObject({ name: "web_search", text: LIMIT_TEXT });
    const fa = failures(sc, a.infoTaskId);
    expect(fa).toHaveLength(1);
    expect(fa[0]).toMatchObject({ source: "platform", attrs: expect.objectContaining({ reason: "limit" }) });
    expect(fa[0]!.text).toContain("没有正常结束：到了上限还没交回结果。");
    expect(fa[0]!.text).toContain("说明：模型请求已到上限 3 次");

    // 乙：收尾时交回：照常 completed，结果是交回的那一份。
    const seen: TranscriptContext[] = [];
    const b = await sc.info.start("乙：收尾时交回");
    sc.info.model.for(b.infoTaskId).search("一").search("二").script(submitAndKeep(seen, "按上限交回的结论"));
    await sc.settle();
    const tb = sc.info.task(b.infoTaskId);
    expect(tb.status).toBe("completed");
    expect(tb.result).toMatchObject({ submitted: true, summary: "按上限交回的结论" });
    expect(tb.usage.modelRequests).toBe(3);
    expect(allText(seen[0]!)).toContain(`模型请求只剩 1 次。${FINAL_TAIL}`);
    expect(sc.one("deliveries", { kind: "info_result" }).text).toContain("按上限交回的结论");
  });

  it("场景 55：工具调用上限：到了就不再执行别的工具（这次不外发），submit_result 不算次数、照常交回", async () => {
    const sc = await setup({ maxToolCalls: 2 });
    const web = await sc.info.serve({ "/1": htmlPage("一", "第一页"), "/2": htmlPage("二", "第二页"), "/3": htmlPage("三", "第三页") });
    const seen: TranscriptContext[] = [];
    const r = await sc.info.start("工具调用上限");
    sc.info.model
      .for(r.infoTaskId)
      .fetch(web.url("/1"))
      .fetch(web.url("/2"))
      .fetch(web.url("/3"))
      .script(submitAndKeep(seen, "两页就够了"));
    await sc.settle();

    const t = sc.info.task(r.infoTaskId);
    expect(t.status).toBe("completed");
    expect(t.result).toMatchObject({ submitted: true, summary: "两页就够了" });
    expect(t.usage.toolCalls).toBe(2);
    expect(web.requestsTo("/1")).toHaveLength(1);
    expect(web.requestsTo("/2")).toHaveLength(1);
    expect(web.requestsTo("/3")).toHaveLength(0);
    expect(toolExchanges(seen[0]!).at(-1)).toMatchObject({ name: "fetch_url", args: { url: web.url("/3") }, text: LIMIT_TEXT });
    expect(allText(seen[0]!)).toContain(`工具调用已到上限 2 次。${FINAL_TAIL}`);
    // 被挡下的那次没有外发；交回结果那次也记进日志，但不算工具调用次数。
    const log = sc.info.log(r.infoTaskId).filter((e) => e.tool === "fetch_url");
    expect(log.map((e) => e.outbound)).toEqual([true, true, false]);
    expect(sc.info.log(r.infoTaskId).map((e) => e.tool)).toContain("submit_result");
  });

  it("场景 55：页数上限：第二个网址不再抓（不外发），submit_result 照常交回", async () => {
    const sc = await setup({ maxPages: 1 });
    const web = await sc.info.serve({ "/1": htmlPage("一", "第一页"), "/2": htmlPage("二", "第二页") });
    const seen: TranscriptContext[] = [];
    const r = await sc.info.start("页数上限");
    sc.info.model.for(r.infoTaskId).fetch(web.url("/1")).fetch(web.url("/2")).script(submitAndKeep(seen, "一页的结论"));
    await sc.settle();

    const t = sc.info.task(r.infoTaskId);
    expect(t.status).toBe("completed");
    expect(t.result).toMatchObject({ submitted: true, summary: "一页的结论" });
    expect(t.usage.pagesFetched).toBe(1);
    expect(web.requestsTo("/2")).toHaveLength(0);
    expect(toolExchanges(seen[0]!).at(-1)).toMatchObject({ name: "fetch_url", text: LIMIT_TEXT });
    expect(allText(seen[0]!)).toContain(`抓取页数已到上限 1 页。${FINAL_TAIL}`);
    expect(sc.info.log(r.infoTaskId).filter((e) => e.tool === "fetch_url").map((e) => e.outbound)).toEqual([true, false]);
  });

  it("场景 55：字数上限：读到上限之后不再读，submit_result 照常交回", async () => {
    const sc = await setup({ maxCharsRead: 100 });
    const long = "这一段是正文。".repeat(40);
    const web = await sc.info.serve({ "/1": { contentType: "text/plain; charset=utf-8", body: long }, "/2": htmlPage("二", "第二页") });
    const seen: TranscriptContext[] = [];
    const r = await sc.info.start("字数上限");
    sc.info.model.for(r.infoTaskId).fetch(web.url("/1")).fetch(web.url("/2")).script(submitAndKeep(seen, "读到的够了"));
    await sc.settle();

    const t = sc.info.task(r.infoTaskId);
    expect(t.status).toBe("completed");
    expect(t.result).toMatchObject({ submitted: true, summary: "读到的够了" });
    expect(t.usage.charsRead).toBeGreaterThanOrEqual(100);
    expect(web.requestsTo("/2")).toHaveLength(0);
    const ex = toolExchanges(seen[0]!);
    expect(ex[0]!.text).toContain("这一段是正文。");
    expect(ex.at(-1)).toMatchObject({ name: "fetch_url", text: LIMIT_TEXT });
    expect(allText(seen[0]!)).toContain(`读进来的字数已到上限 100 字。${FINAL_TAIL}`);
  });

  it("场景 55：输入 token 上限：到了就进入收尾，submit_result 照常交回；一直不交回的，再给 2 次请求后按失败（limit）结束", async () => {
    const sc = await setup({ maxInputTokens: 1 }, { search: true });
    sc.info.search.fallback = [hit("一条", "http://docs.example.test/x", "摘要")];

    const seen: TranscriptContext[] = [];
    const a = await sc.info.start("输入 token：交回");
    sc.info.model.for(a.infoTaskId).search("一").script(submitAndKeep(seen, "token 用完前的结论"));
    await sc.settle();
    const ta = sc.info.task(a.infoTaskId);
    expect(ta.status).toBe("completed");
    expect(ta.result).toMatchObject({ submitted: true, summary: "token 用完前的结论" });
    expect(ta.usage.inputTokens).toBeGreaterThanOrEqual(1);
    // 第 1 次请求就用到了上限：它要调的搜索没有执行。
    expect(sc.info.search.queries).toEqual([]);
    expect(toolExchanges(seen[0]!).at(-1)).toMatchObject({ name: "web_search", text: LIMIT_TEXT });
    expect(allText(seen[0]!)).toContain(`累计输入 token 已到上限 1。${FINAL_TAIL}`);

    const b = await sc.info.start("输入 token：不交回");
    sc.info.model.for(b.infoTaskId).search("一").search("二").search("三").search("四");
    await sc.settle();
    const tb = sc.info.task(b.infoTaskId);
    expect(tb.status).toBe("failed");
    expect(tb.failure).toEqual({ kind: "limit", message: "累计输入 token 已到上限 1，之后又给了 2 次模型请求，仍没有交回结果" });
    expect(sc.info.model.requestsOf(b.infoTaskId)).toHaveLength(3);
    expect(sc.info.search.queries).toEqual([]);
    expect(failures(sc, b.infoTaskId)[0]!.attrs).toMatchObject({ reason: "limit" });
  });

  it("场景 55：超时：到八成时要求交回，submit_result 照常交回；到时限中止，按失败（timeout）结束", async () => {
    const sc = await setup({ timeoutMin: 1 }, { search: true });
    sc.info.search.fallback = [hit("一条", "http://docs.example.test/x", "摘要")];

    // 甲：模型请求一直不回来，到 1 分钟中止。
    const ha = heldStep();
    const a = await sc.info.start("超时：甲");
    sc.info.model.for(a.infoTaskId).script(ha.step);
    await ha.reached;
    sc.clock!.advance(59_000);
    await sc.app.bus.idle();
    expect(sc.info.task(a.infoTaskId).status).toBe("running");
    sc.clock!.advance(1_000);
    ha.release(fauxAssistantMessage(fauxToolCall("submit_result", { summary: "超时之后才回来的" })));
    await sc.waitFor("甲结束", () => sc.info.task(a.infoTaskId).status !== "running");
    await sc.settle();
    const ta = sc.info.task(a.infoTaskId);
    expect(ta.status).toBe("failed");
    expect(ta.failure).toEqual({ kind: "timeout", message: "超过时限 1 分钟" });
    expect(ta.result).toBeNull();
    const fa = failures(sc, a.infoTaskId);
    expect(fa).toHaveLength(1);
    expect(fa[0]!.attrs).toMatchObject({ reason: "timeout" });
    expect(fa[0]!.text).toContain("没有正常结束：超时了（上限 1 分钟），没有交回完整的结果。");

    // 乙：过了八成（48 秒）才回来，调了一次搜索；之后平台要求交回，交回照常 completed。
    const hb = heldStep();
    const seen: TranscriptContext[] = [];
    const b = await sc.info.start("超时：乙");
    sc.info.model.for(b.infoTaskId).script(hb.step, submitAndKeep(seen, "赶在时限前交回"));
    await hb.reached;
    sc.clock!.advance(48_000);
    hb.release(fauxAssistantMessage(fauxToolCall("web_search", { query: "最后一搜" })));
    await sc.waitFor("乙结束", () => sc.info.task(b.infoTaskId).status !== "running");
    await sc.settle();
    const tb = sc.info.task(b.infoTaskId);
    expect(tb.status).toBe("completed");
    expect(tb.result).toMatchObject({ submitted: true, summary: "赶在时限前交回" });
    expect(sc.info.search.queries.map((q) => q.query)).toEqual(["最后一搜"]);
    expect(allText(seen[0]!)).toContain(`用时快到时限 1 分钟了。${FINAL_TAIL}`);
  });
});

/** brief 里带 [hold] 的 Agent 一直 running，由测试结束。 */
const HOLD = "[hold]";
const holdScript: TurnScript = async (sess, turn) => {
  sess.message(`收到：${turn.text.slice(0, 20)}`);
  if (turn.text.includes(HOLD)) return;
  await sess.submitReport({ status: "done", summary: "做完了" });
  sess.endTurn("completed");
};

describe("场景 55：并发和排队", () => {
  it("场景 55：并发上限 3 单独计数，不占 Codex 名额（Codex 名额满了照样跑 3 个）；每个 Dot 第 6 个被拒，别的 Dot 不受影响", async () => {
    s = await Scenario.create({ script: holdScript, dots: [{ name: "小点", charter: "帮你管项目" }, { name: "小线", charter: "帮你查资料", key: "line" }] });
    const sc = s;
    await sc.info.enable({ sources: [] });
    await sc.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: 1 } } });
    expect(sc.app.store.settings().info.maxConcurrent).toBe(3);
    expect(sc.app.store.settings().info.maxQueuedPerDot).toBe(5);

    // Codex 的名额（1 个）被 Agent 甲占满，乙排队。
    const ws = await sc.dotTool<{ workspaceId: string }>("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName: "pool" });
    await sc.until("worktree 建好", () => sc.get("workspaces", ws.workspaceId).status === "ready");
    const spawn = async (title: string) =>
      (await sc.dotTool<{ agentId: string }>("agent_spawn", { title, brief: `${title} ${HOLD}。完成后用 submit_report 汇报。`, workspaceId: ws.workspaceId, preset: "read_only" })).agentId;
    const agentA = await spawn("甲");
    await sc.until("甲在跑", () => sc.get("agents", agentA).status === "running");
    const agentB = await spawn("乙");
    expect([sc.get("agents", agentB).status, sc.get("agents", agentB).queuedReason]).toEqual(["queued", "concurrency"]);

    // 小点派 5 个信息搜集：3 个在跑（Codex 名额满了也照跑），2 个排队。
    const held = Array.from({ length: 5 }, () => heldStep());
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      sc.info.model.when(`第 ${i + 1} 个问题`).script(held[i]!.step);
      ids.push((await sc.info.start(`第 ${i + 1} 个问题`)).infoTaskId);
    }
    const statusOf = (id: string) => sc.info.task(id).status;
    await sc.waitFor("3 个在跑", () => ids.filter((id) => statusOf(id) === "running").length === 3);
    await Promise.all(held.slice(0, 3).map((h) => h.reached));
    expect(ids.map(statusOf)).toEqual(["running", "running", "running", "queued", "queued"]);
    expect(sc.get("agents", agentA).status).toBe("running");
    expect(sc.get("agents", agentB).status).toBe("queued");

    // 第 6 个被拒：排着和在跑的已经有 5 个。
    const sixth = await sc.try("dot", {
      type: "info.start",
      payload: { dotId: sc.dotId, mode: "web", question: "第 6 个问题", workspaceIds: [], paths: [], workOrderId: null, dedupeKey: null },
    });
    expect(sixth).toMatchObject({ status: "rejected", code: "limit_exceeded", message: "你排着和在跑的信息搜集已经有 5 个（上限 5 个），等前面的结束" });
    expect(sc.info.tasks({ dotId: sc.dotId })).toHaveLength(5);
    // 别的 Dot 照样能派（排队等名额）。
    const lineHeld = heldStep();
    sc.info.model.when("小线的问题").script(lineHeld.step);
    const other = await sc.info.start("小线的问题", { dotId: sc.dots.line! });
    expect(sc.info.task(other.infoTaskId).status).toBe("queued");

    // 放掉一个：排在最前的第 4 个接着跑，还是 3 个。
    held[0]!.release();
    await sc.waitFor("第 4 个开始", () => statusOf(ids[3]!) === "running");
    expect(statusOf(ids[0]!)).toBe("completed");
    const runningInfo = () => [...ids, other.infoTaskId].filter((id) => statusOf(id) === "running");
    expect(runningInfo()).toHaveLength(3);

    // Codex 那边也不受信息搜集影响：3 个信息搜集还在跑的时候，甲结束，乙照样拿到名额开始（信息搜集不占 Codex 的名额）。
    expect(sc.get("agents", agentB).status).toBe("queued");
    const sess = sc.codex.session(agentA)!;
    await sess.submitReport({ status: "done", summary: "做完了" });
    sess.endTurn("completed");
    await sc.waitFor("乙开始", () => sc.get("agents", agentB).status === "running");
    expect(runningInfo()).toHaveLength(3);

    // 都放掉：全部跑完。
    for (const h of [...held, lineHeld]) h.release();
    await sc.settle();
    expect([...ids, other.infoTaskId].map(statusOf).every((x) => x === "completed")).toBe(true);
  });

  it("场景 55：你在网页上停止 queued 的任务（当场停下）和 running 的任务（停下执行，结果按停止处理）；Dot 都收到 info_failed（reason=stopped）", async () => {
    s = await Scenario.create({ http: true });
    const sc = s;
    await sc.info.enable({ sources: [], settings: { maxConcurrent: 1 } });
    const cookie = await pair(sc);
    const h = heldStep();
    const running = await sc.info.start("在跑的");
    sc.info.model.for(running.infoTaskId).script(h.step);
    await h.reached;
    const queued = await sc.info.start("排队的");
    expect(sc.info.task(queued.infoTaskId).status).toBe("queued");

    // 停 queued 的：当场 stopped，没有跑过。
    const r1 = await call(sc, "POST", `/api/v1/info-tasks/${queued.infoTaskId}/stop`, { cookie, body: { commandId: "cmd:test:stop-queued" } });
    expect(r1.status).toBe(200);
    expect(JSON.parse(r1.body).result).toEqual({ infoTaskId: queued.infoTaskId, status: "stopped" });
    expect(sc.info.task(queued.infoTaskId)).toMatchObject({ status: "stopped", stopRequestedBy: "user", failure: { kind: "stopped", message: "用户停止了它" } });
    expect(sc.info.model.requestsOf(queued.infoTaskId)).toHaveLength(0);
    expect(infoRunEffects(sc, queued.infoTaskId)).toEqual([]);

    // 停 running 的：先记下要停，执行器中止 info.run，结果按 stopped 处理。
    const r2 = await call(sc, "POST", `/api/v1/info-tasks/${running.infoTaskId}/stop`, { cookie, body: { commandId: "cmd:test:stop-running" } });
    expect(r2.status).toBe(200);
    expect(JSON.parse(r2.body).result).toEqual({ infoTaskId: running.infoTaskId, status: "running", stopRequested: true });
    expect(sc.info.task(running.infoTaskId).stopRequestedBy).toBe("user");
    h.release(fauxAssistantMessage(fauxToolCall("submit_result", { summary: "停下之后才回来的" })));
    await sc.waitFor("在跑的停下", () => sc.info.task(running.infoTaskId).status !== "running");
    await sc.settle();
    expect(sc.info.task(running.infoTaskId)).toMatchObject({ status: "stopped", stopRequestedBy: "user" });
    expect(infoRunEffects(sc, running.infoTaskId)).toEqual([expect.objectContaining({ status: "cancelled", attempt_count: 1 })]);

    // Dot 收到两条 info_failed（reason=stopped，说明是用户停的）。
    for (const id of [queued.infoTaskId, running.infoTaskId]) {
      const f = failures(sc, id);
      expect(f).toHaveLength(1);
      expect(f[0]).toMatchObject({ source: "platform", attrs: expect.objectContaining({ reason: "stopped", info: id }) });
      expect(f[0]!.text).toContain("没有正常结束：用户停止了它。");
    }
    // 网页上读到的也是 stopped；再停一次被拒。
    const got = await call(sc, "GET", `/api/v1/info-tasks/${running.infoTaskId}`, { cookie });
    expect(JSON.parse(got.body)).toMatchObject({ id: running.infoTaskId, status: "stopped" });
    const again = await call(sc, "POST", `/api/v1/info-tasks/${running.infoTaskId}/stop`, { cookie, body: { commandId: "cmd:test:stop-again" } });
    expect(again.status).toBe(409);
  });

  it("场景 55：处理函数出错不整单重跑：可重试的模型错误只重发那一次请求，前面的搜索、抓取不重来；不可重试的按失败结束，动作只执行一次", async () => {
    const sc = await setup({}, { search: true });
    const web = await sc.info.serve({ "/doc": htmlPage("文档", "一页文档。") });
    sc.info.search.fallback = [hit("文档", web.url("/doc"), "摘要")];

    // 甲：搜索、抓取之后模型回 503（可重试）：只重发失败的那次请求，接着交回。
    const a = await sc.info.start("出错：甲");
    sc.info.model
      .for(a.infoTaskId)
      .search("文档")
      .fetch(web.url("/doc"))
      .script(fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable: overloaded" }))
      .submit({ summary: "重试之后交回" });
    await sc.settle();
    expect(sc.info.task(a.infoTaskId)).toMatchObject({ status: "completed", result: expect.objectContaining({ summary: "重试之后交回" }) });
    expect(sc.info.model.requestsOf(a.infoTaskId)).toHaveLength(4);
    expect(sc.info.search.queries).toHaveLength(1);
    expect(web.requestsTo("/doc")).toHaveLength(1);
    expect(infoRunEffects(sc, a.infoTaskId)).toEqual([expect.objectContaining({ status: "succeeded", attempt_count: 1 })]);

    // 乙：抓取之后模型回 400（不可重试）：按失败（model）结束，不整单重跑。
    const b = await sc.info.start("出错：乙");
    sc.info.model
      .for(b.infoTaskId)
      .fetch(web.url("/doc"))
      .script(fauxAssistantMessage("", { stopReason: "error", errorMessage: "400 invalid_request_error: 参数不对" }))
      .submit({ summary: "不该用到" });
    await sc.settle();
    const tb = sc.info.task(b.infoTaskId);
    expect(tb.status).toBe("failed");
    expect(tb.failure).toEqual({ kind: "model", message: "模型调用失败：400 invalid_request_error: 参数不对" });
    const fb = failures(sc, b.infoTaskId);
    expect(fb.map((d) => d.source)).toEqual(["platform", "external"]);
    expect(fb[0]!.text).toContain("没有正常结束：信息搜集模型出错，重试用尽。");
    expect(fb[1]!.text).toContain("400 invalid_request_error: 参数不对");

    // 过了很久也不会再跑一遍：动作只执行了一次，请求、抓取、日志都没有重来。
    await sc.advanceBy(30 * 60_000, 60_000);
    expect(infoRunEffects(sc, b.infoTaskId)).toEqual([expect.objectContaining({ status: "succeeded", attempt_count: 1 })]);
    expect(sc.info.model.requestsOf(b.infoTaskId)).toHaveLength(2);
    expect(web.requestsTo("/doc")).toHaveLength(2);
    expect(sc.info.log(b.infoTaskId).filter((e) => e.tool === "fetch_url")).toHaveLength(1);
    expect(failures(sc, b.infoTaskId)).toHaveLength(2);
    expect(sc.info.task(b.infoTaskId).status).toBe("failed");
  });
});
