// SPDX-License-Identifier: GPL-3.0-or-later
// 测试外壳自己的测试（m2-spec 9.1 里关于信息搜集的几条）：FauxInfoModel 按任务分的脚本、和 Dot 的模型分开；
// FakeSearchSource、本机网页服务器、假解析、干净的代理环境；`sc.info` 跑通一次最小的信息搜集。
// 不是场景测试，不调用任何真实模型，不联网（网页由本机 127.0.0.1 上的服务器提供，主机名由假解析指过去）。
import { normalizeContext, type TranscriptContext } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import {
  FakeSearchSource,
  FakeWebServer,
  FauxInfoModel,
  Scenario,
  ScenarioInfo,
  allText,
  envelopeItems,
  fakeLookup,
  fakeSearchSources,
  fauxAssistantMessage,
  hit,
  htmlPage,
  infoToolResultText,
  textOf,
} from "../src/index.ts";

// ---------- 直接调 FauxInfoModel ----------

function ctxOf(question: string): TranscriptContext {
  return normalizeContext({ systemPrompt: "你是信息搜集 Agent。", messages: [{ role: "user", content: question, timestamp: 0 }] });
}

async function ask(m: FauxInfoModel, question: string, sessionId?: string): Promise<string> {
  const stream = await m.streamSimple(m.model, ctxOf(question), sessionId === undefined ? {} : { sessionId });
  return textOf(await stream.result());
}

describe("FauxInfoModel：按任务分的脚本", () => {
  it("for(任务) 先于 when(问题)，when 先于共用队列，都没有时走 fallback", async () => {
    const m = new FauxInfoModel();
    m.say("共用 1");
    m.when("天气").say("天气 1").say("天气 2");
    m.for("info_b").say("B 自己的");
    expect(await ask(m, "查一下天气", "info_a")).toBe("天气 1");
    // info_a 绑定了"天气"的队列：问题再变也接着用它。
    expect(await ask(m, "别的问题", "info_a")).toBe("天气 2");
    // info_b 有自己的脚本；没有了就落到共用队列（"天气"的队列已经绑给 info_a，不再匹配别的任务）。
    expect(await ask(m, "查一下天气", "info_b")).toBe("B 自己的");
    expect(await ask(m, "查一下天气", "info_b")).toBe("共用 1");
    expect(await ask(m, "查一下天气", "info_b")).toBe("（FauxInfoModel 没有脚本）");
    expect(m.pending()).toBe(0);
    expect(m.taskIds()).toEqual(["info_a", "info_b"]);
    expect(m.requestsOf("info_b")).toHaveLength(3);
  });

  it("不带任务编号的请求跳过 for 和 when，只取共用队列；fallback 能看到第几次请求", async () => {
    const m = new FauxInfoModel();
    m.when("天气").say("天气的");
    m.for("info_a").say("A 的");
    m.say("共用的");
    m.fallback = (_ctx, req) => fauxAssistantMessage(`第 ${req.n} 次，任务 ${req.infoTaskId ?? "无"}`);
    expect(await ask(m, "天气")).toBe("共用的");
    expect(await ask(m, "天气")).toBe("第 2 次，任务 无");
    expect(m.pending()).toBe(2);
    expect(m.taskIds()).toEqual([]);
  });

  it("waitRequestOf 按任务数请求，不轮询", async () => {
    const m = new FauxInfoModel();
    const second = m.waitRequestOf("info_a", 2);
    await ask(m, "第一次", "info_a");
    await ask(m, "别的任务", "info_b");
    expect(await Promise.race([second, Promise.resolve(null)])).toBeNull();
    await ask(m, "第二次", "info_a");
    expect(allText(await second)).toContain("第二次");
    expect(allText(await m.waitRequest(2))).toContain("别的任务");
  });
});

// ---------- FakeSearchSource、FakeWebServer、fakeLookup ----------

const SIGNAL = new AbortController().signal;

describe("FakeSearchSource 和 fakeSearchSources", () => {
  it("next 先于 on，on 按查询词匹配，都没有用 fallback；按 count 截短，Error 抛出去", async () => {
    const src = new FakeSearchSource({ id: "s1", label: "一号" });
    src.on("天气", [hit("天气网", "https://weather.example.test/", "晴"), hit("另一个", "https://b.example.test/", "雨")]);
    src.on(/^坏/, new Error("来源挂了"));
    src.next([hit("插队的", "https://c.example.test/", "先回这个")]);
    src.fallback = [hit("兜底", "https://d.example.test/", "")];
    const q = { query: "天气", count: 1 } as Parameters<FakeSearchSource["search"]>[0];
    const titles = async (x: typeof q) => (await src.search(x, SIGNAL)).hits.map((h) => h.title);
    expect(await titles(q)).toEqual(["插队的"]);
    expect(await titles(q)).toEqual(["天气网"]);
    expect(await titles({ ...q, query: "别的", count: 5 })).toEqual(["兜底"]);
    await expect(src.search({ ...q, query: "坏了" }, SIGNAL)).rejects.toThrow("来源挂了");
    expect(src.queries.map((x) => x.query)).toEqual(["天气", "天气", "别的", "坏了"]);
    expect(src.config()).toMatchObject({ id: "s1", label: "一号", enabled: true });
    expect(src.config(false).enabled).toBe(false);
  });

  it("fakeSearchSources 只认登记过的来源，没登记的一搜就报错（不会去建真的来源、不联网）", async () => {
    const src = new FakeSearchSource({ id: "s1" });
    src.fallback = [hit("有", "https://a.example.test/", "")];
    const override = fakeSearchSources((id) => (id === "s1" ? src : undefined));
    const known = override({ ...src.config(), label: "设置里改过的名字" } as Parameters<typeof override>[0]);
    expect(known).not.toBeNull();
    expect(known!.id).toBe("s1");
    const q = { query: "x", count: 3 } as Parameters<FakeSearchSource["search"]>[0];
    expect((await known!.search(q, SIGNAL)).hits).toHaveLength(1);
    const other = override({ ...src.config(), id: "s2" } as Parameters<typeof override>[0]);
    expect(other).not.toBeNull();
    await expect(other!.search(q, SIGNAL)).rejects.toThrow(/没有登记/);
  });
});

describe("FakeWebServer 和 fakeLookup", () => {
  let web: FakeWebServer | null = null;
  afterEach(async () => {
    await web?.close();
    web = null;
  });

  it("只听 127.0.0.1，按路径回网页，记下请求；没有的路径 404", async () => {
    web = await FakeWebServer.start({ routes: { "/a": htmlPage("甲", "第一段\n\n第二段"), "/j": { contentType: "application/json", body: "{}" } } });
    web.redirect("/old", "/a");
    const base = `http://127.0.0.1:${web.port}`;
    const a = await fetch(`${base}/a?x=1`);
    expect(a.status).toBe(200);
    expect(a.headers.get("content-type")).toContain("text/html");
    expect(await a.text()).toContain("<p>第二段</p>");
    expect((await fetch(`${base}/j`)).headers.get("content-type")).toBe("application/json");
    const old = await fetch(`${base}/old`, { redirect: "manual" });
    expect([old.status, old.headers.get("location")]).toEqual([302, "/a"]);
    expect((await fetch(`${base}/nope`)).status).toBe(404);
    expect(web.requestsTo("/a")).toHaveLength(1);
    expect(web.url("/a")).toBe(`http://docs.example.test:${web.port}/a`);
  });

  it("fakeLookup 按表解析、记下查询；表里没有的报 ENOTFOUND；表是活的", async () => {
    const table = new Map<string, string[]>([["a.example.test", ["127.0.0.1"]]]);
    const lookup = fakeLookup(table);
    expect(await lookup("A.example.test")).toEqual([{ address: "127.0.0.1", family: 4 }]);
    await expect(lookup("b.example.test")).rejects.toMatchObject({ code: "ENOTFOUND" });
    table.set("b.example.test", ["::1"]);
    expect(await lookup("b.example.test")).toEqual([{ address: "::1", family: 6 }]);
    expect(lookup.calls).toEqual(["A.example.test", "b.example.test", "b.example.test"]);
  });
});

// ---------- Scenario 里的信息搜集 ----------

let s: Scenario | null = null;
afterEach(async () => {
  await s?.close();
  s = null;
});

const QUESTION = "OpenDots 是什么？";
const PAGE_TEXT = "OpenDots 是一个本地运行的多 Agent 编排平台。\n\n它让 Dot 管理外部智能体。";

describe("sc.info：一次最小的信息搜集", () => {
  it("假搜索 + 本机网页 + 假模型交回结果：Dot 收到 source=agent 的结果，Dot 的模型没有收到信息搜集的请求", async () => {
    s = await Scenario.create();
    const sc = s;
    await sc.info.enable();
    const web = await sc.info.serve({ "/opendots": htmlPage("OpenDots 简介", PAGE_TEXT) });
    const url = web.url("/opendots");
    sc.info.search.on("OpenDots", [hit("OpenDots 简介", url, "一个多 Agent 编排平台")]);
    sc.info.model
      .when(QUESTION)
      .search("OpenDots 是什么")
      .fetch(url)
      .submit({
        summary: "OpenDots 是本地运行的多 Agent 编排平台。",
        findings: [{ claim: "OpenDots 在本地运行", sourceRefs: [1] }],
        sources: [{ n: 1, kind: "url", ref: url, title: "OpenDots 简介" }],
      });
    const r = await sc.dotTool<{ infoTaskId: string; status: string }>("info_search", { mode: "web", question: QUESTION });
    expect(r.infoTaskId).toMatch(/^inf_/);
    await sc.settle();

    const task = sc.info.task(r.infoTaskId);
    expect(task).toMatchObject({ dotId: sc.dotId, mode: "web", status: "completed" });
    expect(sc.info.model.taskIds()).toEqual([r.infoTaskId]);
    expect(sc.info.model.pending()).toBe(0);
    // 搜索发到了假来源，网页从本机服务器抓，主机名走的是假解析。
    expect(sc.info.search.queries.map((q) => q.query)).toEqual(["OpenDots 是什么"]);
    expect(web.requestsTo("/opendots")).toHaveLength(1);
    expect(sc.info.lookup.calls).toContain("docs.example.test");
    // 抓到的网页在模型的上下文里包在 source=external 的信封里。
    const reqs = sc.info.model.requestsOf(r.infoTaskId);
    expect(reqs).toHaveLength(3);
    const fetched = envelopeItems(infoToolResultText(reqs[2]!, "fetch_url") ?? "");
    expect(fetched.map((i) => i.source)).toContain("external");
    expect(fetched.map((i) => i.text).join("\n")).toContain("本地运行的多 Agent 编排平台");
    // 网页存进了任务目录，结果写了文件。
    expect(sc.info.page(r.infoTaskId, 1)?.markdown).toContain("本地运行的多 Agent 编排平台");
    expect(sc.info.resultFiles(r.infoTaskId)?.text).toContain("OpenDots 是本地运行的多 Agent 编排平台。");
    expect(sc.info.log(r.infoTaskId).map((e) => e.tool)).toEqual(expect.arrayContaining(["web_search", "fetch_url"]));

    // Dot 收到 info_result（source=agent），它的模型请求里没有信息搜集 Agent 的提示词。
    const delivered = sc.one("deliveries", { kind: "info_result" });
    expect(delivered).toMatchObject({ dotId: sc.dotId, source: "agent", status: "delivered" });
    const items = envelopeItems(sc.model.for(sc.dotId).lastInputText());
    expect(items.find((i) => i.kind === "info_result")).toMatchObject({ source: "agent" });
    expect(sc.model.requestDots.every((d) => d === sc.dotId)).toBe(true);
    expect(sc.model.requests.every((c) => !allText(c).includes("submit_result"))).toBe(true);
    expect(sc.model.pending()).toBe(0);
  });

  it("没有 enable 时信息搜集没有模型，info_search 被拒绝；sc.info.start 直接以 Dot 的身份提交", async () => {
    s = await Scenario.create();
    const sc = s;
    await expect(sc.info.start(QUESTION)).rejects.toThrow(/info\.start 被拒绝：invalid_state 还没有配置信息搜集模型/);
    await sc.info.enable({ sources: [] });
    sc.info.model.say("没查到什么。");
    const r = await sc.info.start(QUESTION);
    await sc.settle();
    expect(sc.info.task(r.infoTaskId).status).toBe("completed");
    expect(sc.info.resultFiles(r.infoTaskId)?.json).toMatchObject({ status: "completed", result: { submitted: false, summary: "没查到什么。" } });
  });

  it("要你批准时任务等批准，sc.info.approve 批准后才开始跑", async () => {
    s = await Scenario.create();
    const sc = s;
    await sc.info.enable({ approval: true });
    const r = await sc.info.start(QUESTION);
    expect(r.status).toBe("awaiting_approval");
    sc.info.model.for(r.infoTaskId).submit({ summary: "批准后查到的" });
    await sc.settle();
    expect(sc.info.model.requests).toHaveLength(0);
    expect(sc.one("requests", { kind: "info_approval" }).status).toBe("pending");
    await sc.info.approve(r.infoTaskId);
    await sc.settle();
    expect(sc.info.task(r.infoTaskId).status).toBe("completed");
    expect(sc.info.model.requestsOf(r.infoTaskId)).toHaveLength(1);
  });

  it("按每百万 token 的价格算花费：只给 input 定价也算得出来（输入记成缓存读写时按 input 的价）", async () => {
    const model = new FauxInfoModel({ cost: { input: 2, output: 10 } });
    s = await Scenario.create({ info: { model } });
    const sc = s;
    await sc.info.enable({ sources: [] });
    const r = await sc.info.start(QUESTION);
    model.for(r.infoTaskId).call({ tool: "fetch_url", args: { url: "http://nowhere.example.test/" } }).submit({ summary: "没抓到" });
    await sc.settle();
    const { usage } = sc.info.task(r.infoTaskId);
    expect(usage.modelRequests).toBe(2);
    expect(usage.inputTokens).toBeGreaterThan(0);
    expect(usage.costUsd).toBeGreaterThan(0);
    expect(usage.costUsd).toBeCloseTo((usage.inputTokens * 2 + usage.outputTokens * 10) / 1e6, 10);
  });

  it("HTTPS：serve(…, { tls: true }) 起的本机网页用测试证书，平台信任它、抓得到", async () => {
    s = await Scenario.create();
    const sc = s;
    await sc.info.enable({ sources: [] });
    const web = await sc.info.serve({ "/s": htmlPage("加密的", "走 HTTPS 抓到的网页") }, { tls: true });
    expect(web.url("/s")).toBe(`https://fetch.test:${web.port}/s`);
    const r = await sc.info.start(QUESTION);
    sc.info.model.for(r.infoTaskId).fetch(web.url("/s")).submit({ summary: "抓到了" });
    await sc.settle();
    expect(web.requestsTo("/s")).toHaveLength(1);
    expect(sc.info.page(r.infoTaskId, 1)?.markdown).toContain("走 HTTPS 抓到的网页");
    await expect(FakeWebServer.start({ tls: true, host: "docs.example.test" })).rejects.toThrow(/fetch\.test/);
  });

  it("allowLoopback: false 时本机网页抓不到（SSRF 检查拦下回环地址）", async () => {
    s = await Scenario.create({ info: { allowLoopback: false } });
    const sc = s;
    await sc.info.enable({ sources: [] });
    const web = await sc.info.serve({ "/x": htmlPage("x", "不该被抓到") });
    const r = await sc.info.start(QUESTION);
    sc.info.model.for(r.infoTaskId).fetch(web.url("/x")).say("抓不到。");
    await sc.settle();
    expect(web.requests).toHaveLength(0);
    const ctx = sc.info.model.requestsOf(r.infoTaskId)[1]!;
    expect(infoToolResultText(ctx, "fetch_url")).not.toContain("不该被抓到");
    expect(sc.info.task(r.infoTaskId).status).toBe("completed");
  });

  it("机器上设了代理变量也不走代理：场景的 hostEnv 是干净的", async () => {
    // 一个记下请求的"代理"：抓取要是走了代理，请求会落到它这里，而不是网页服务器。
    const proxy = await FakeWebServer.start({ host: "proxy.example.test" });
    const saved = { HTTP_PROXY: process.env.HTTP_PROXY, HTTPS_PROXY: process.env.HTTPS_PROXY, ALL_PROXY: process.env.ALL_PROXY };
    try {
      process.env.HTTP_PROXY = `http://127.0.0.1:${proxy.port}`;
      process.env.HTTPS_PROXY = `http://127.0.0.1:${proxy.port}`;
      process.env.ALL_PROXY = `http://127.0.0.1:${proxy.port}`;
      s = await Scenario.create();
      const sc = s;
      await sc.info.enable({ sources: [] });
      const web = await sc.info.serve({ "/p": htmlPage("直连", "直接连上的网页") });
      const r = await sc.info.start(QUESTION);
      sc.info.model.for(r.infoTaskId).fetch(web.url("/p")).submit({ summary: "抓到了" });
      await sc.settle();
      expect(web.requestsTo("/p")).toHaveLength(1);
      expect(proxy.requests).toHaveLength(0);
      expect(sc.info.page(r.infoTaskId, 1)?.markdown).toContain("直接连上的网页");
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await proxy.close();
    }
  });

  it("重启后接着用同一个 sc.info：脚本、来源、起的服务器都还在，最后由新场景关掉", async () => {
    const info = new ScenarioInfo();
    s = await Scenario.create({ info });
    await s.info.enable({ sources: [] });
    const web = await s.info.serve({ "/r": htmlPage("重启", "重启后还能抓") });
    const s2 = await s.restart();
    s = s2;
    expect(s2.info).toBe(info);
    expect(info.owner).toBe(s2);
    const r = await s2.info.start(QUESTION);
    s2.info.model.for(r.infoTaskId).fetch(web.url("/r")).submit({ summary: "抓到了" });
    await s2.settle();
    expect(s2.info.task(r.infoTaskId).status).toBe("completed");
    expect(web.requestsTo("/r")).toHaveLength(1);
  });
});
