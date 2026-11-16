// SPDX-License-Identifier: GPL-3.0-or-later
// 上限各自生效（m2-spec 4.6、场景 55）：页数、字数、累计输入 token、花费；到了上限 submit_result 照常能交回。
// 模型请求、工具调用、超时、上下文的情况在 runner.test.ts。测试不联网：网页由本机服务器提供，模型是假的。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall, type FauxModelDefinition, type FauxResponseStep, type TranscriptContext } from "@earendil-works/pi-ai";
import type { InfoLimits, InfoTask } from "@opendots/contracts";
import { createFaux } from "../dot/testing/faux.ts";
import { FINAL_GRACE_REQUESTS, InfoBudget } from "./budget.ts";
import type { InfoEffectDeps } from "./deps.ts";
import { runInfoTask } from "./runner.ts";
import { LIMIT_TEXT } from "./tool-results.ts";
import { deterministicBytes, FakeInfoStore, FakeSink, makeInfoTask, StepClock } from "./testing/fixtures.ts";
import { fakeLookup, startHttp, type TestServer } from "./testing/servers.ts";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0)) await f();
});

const LIMITS: InfoLimits = makeInfoTask().limits;

function setup(o: { limits?: Partial<InfoLimits>; steps: FauxResponseStep[]; models?: FauxModelDefinition[] }) {
  const data = mkdtempSync(join(tmpdir(), "od-info-limits-"));
  cleanup.push(() => rmSync(data, { recursive: true, force: true }));
  const { faux, streamSimple } = createFaux(o.models);
  const contexts: TranscriptContext[] = [];
  faux.setResponses(
    o.steps.map((step) => (ctx: TranscriptContext) => {
      contexts.push(ctx);
      return step;
    }) as FauxResponseStep[],
  );
  const task: InfoTask = makeInfoTask({ limits: { ...LIMITS, ...o.limits } });
  const store = new FakeInfoStore({});
  store.put("infoTasks", task);
  const deps: InfoEffectDeps = {
    store,
    sink: new FakeSink(),
    clock: new StepClock(),
    dataDir: data,
    randomBytes: deterministicBytes(),
    resolveModel: async () => ({ model: faux.getModel() }),
    streamSimple,
    redact: (t) => t,
    revealSecret: () => null,
    env: {},
    ssrf: { allowLoopbackForTests: true, localAddresses: () => [], localNetworks: () => [] },
    lookup: fakeLookup({ "fetch.test": ["127.0.0.1"] }),
  };
  return { contexts, run: () => runInfoTask(task, deps, new AbortController().signal) };
}

async function textServer(body: string): Promise<TestServer> {
  const s = await startHttp((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(body);
  });
  cleanup.push(() => s.close());
  return s;
}

const fetchCall = (url: string) => fauxAssistantMessage(fauxToolCall("fetch_url", { url }));
const submit = (summary: string) => fauxAssistantMessage(fauxToolCall("submit_result", { summary }));
const ctxText = (c: TranscriptContext) => JSON.stringify(c.messages);

describe("上限：页数、字数、输入 token、花费", () => {
  it("页数：第 2 个新网址被拒（LIMIT_TEXT），插平台通知，submit_result 照常交回", async () => {
    const srv = await textServer("hello");
    const base = `http://fetch.test:${srv.port}`;
    const h = setup({ limits: { maxPages: 1 }, steps: [fetchCall(`${base}/a`), fetchCall(`${base}/b`), submit("按一页的交回")] });
    const out = await h.run();
    expect(out).toMatchObject({ status: "completed", result: { summary: "按一页的交回", submitted: true } });
    expect(out.usage.pagesFetched).toBe(1);
    const third = ctxText(h.contexts[2]!);
    expect(third).toContain(LIMIT_TEXT);
    expect(third).toContain("抓取页数已到上限 1 页");
    expect(third).toContain("source=platform kind=platform_notice");
  });

  it("字数：读到上限之后别的工具一律拒绝，submit_result 照常交回", async () => {
    const srv = await textServer("z".repeat(30_000));
    const url = `http://fetch.test:${srv.port}/long`;
    const h = setup({ limits: { maxCharsRead: 100 }, steps: [fetchCall(url), fauxAssistantMessage(fauxToolCall("fetch_url", { url, page: 2 })), submit("读够了")] });
    const out = await h.run();
    expect(out).toMatchObject({ status: "completed", result: { summary: "读够了" } });
    // 第 1 页放行（读之前还没到上限），之后收尾：第 2 页没读进来
    expect(out.usage.charsRead).toBe(20_000);
    const third = ctxText(h.contexts[2]!);
    expect(third).toContain(LIMIT_TEXT);
    expect(third).toContain("读进来的字数已到上限 100 字");
  });

  it("累计输入 token：到上限后要求立即交回，之后的工具调用被拒，submit_result 照常交回", async () => {
    const srv = await textServer("hello");
    const url = `http://fetch.test:${srv.port}/`;
    const h = setup({ limits: { maxInputTokens: 10 }, steps: [fetchCall(url), fetchCall(`${url}x`), submit("token 用完了")] });
    const out = await h.run();
    expect(out).toMatchObject({ status: "completed", result: { summary: "token 用完了" } });
    expect(out.usage.inputTokens).toBeGreaterThanOrEqual(10);
    expect(ctxText(h.contexts[1]!)).toContain("累计输入 token 已到上限 10");
    expect(ctxText(h.contexts[2]!)).toContain(LIMIT_TEXT);
  });

  it("花费：到上限后要求立即交回；收尾的请求用完还没交回就以 limit 失败，最后的文字当部分结果", async () => {
    const srv = await textServer("hello");
    const url = `http://fetch.test:${srv.port}/`;
    const priced: FauxModelDefinition[] = [{ id: "priced", cost: { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000 } }];
    const h = setup({
      limits: { maxCostUsd: 0.5 },
      models: priced,
      steps: [fetchCall(url), fauxAssistantMessage([{ type: "text", text: "先说一半" }, fauxToolCall("fetch_url", { url: `${url}a` })]), fetchCall(`${url}b`), submit("不该走到")],
    });
    const out = await h.run();
    expect(out.usage.costUsd).toBeGreaterThan(0.5);
    expect(ctxText(h.contexts[1]!)).toContain("花费已到上限 0.5 美元");
    expect(out).toMatchObject({ status: "failed", failure: { kind: "limit" }, partial: { summary: "先说一半", submitted: false } });
    // 收尾后只多给 FINAL_GRACE_REQUESTS 次请求
    expect(h.contexts).toHaveLength(1 + FINAL_GRACE_REQUESTS);
  });
});

describe("InfoBudget", () => {
  it("工具调用在入口计数；到上限进入收尾，不再放行；已经放行的（同一批里的）照常 take，页数、字数照各自的上限", () => {
    const b = new InfoBudget({ ...LIMITS, maxToolCalls: 2, maxPages: 1 });
    expect(b.admitToolCall()).toBe(true);
    expect(b.admitToolCall()).toBe(true);
    expect(b.take("tool_call")).toBe(true);
    expect(b.admitToolCall()).toBe(false);
    expect(b.final).toBe(true);
    expect(b.admitToolCall()).toBe(false);
    expect(b.take("tool_call")).toBe(true);
    expect(b.take("page")).toBe(true);
    expect(b.take("page")).toBe(false);
    expect(b.take("chars", 1)).toBe(true);
    expect(b.usage.toolCalls).toBe(2);
    expect(b.finalReason).toContain("工具调用已到上限 2 次");
  });

  it("别的原因进入收尾（页数、字数、token、花费）：之后 take 一律 false", () => {
    const b = new InfoBudget({ ...LIMITS, maxCharsRead: 10 });
    expect(b.admitToolCall()).toBe(true);
    expect(b.admitToolCall()).toBe(true);
    expect(b.take("chars", 10)).toBe(true);
    expect(b.final).toBe(true);
    expect(b.take("page")).toBe(false);
    expect(b.take("tool_call")).toBe(false);
    expect(b.admitToolCall()).toBe(false);
    const s = new InfoBudget(LIMITS);
    s.enterFinal("花费已到上限");
    expect(s.take("page")).toBe(false);
  });

  it("页数到上限才拒；字数读之前没到就放行，加上之后到了就收尾", () => {
    const pages = new InfoBudget({ ...LIMITS, maxPages: 2 });
    expect([pages.take("page"), pages.take("page"), pages.take("page")]).toEqual([true, true, false]);
    expect(pages.finalReason).toContain("抓取页数已到上限 2 页");
    const chars = new InfoBudget({ ...LIMITS, maxCharsRead: 10 });
    expect(chars.take("chars", 7)).toBe(true);
    expect(chars.final).toBe(false);
    expect(chars.take("chars", 7)).toBe(true);
    expect(chars.usage.charsRead).toBe(14);
    expect(chars.final).toBe(true);
    expect(chars.take("chars", 1)).toBe(false);
  });

  it("模型请求：到上限拒绝；收尾后最多再给 2 次；token、花费、只剩 1 次时该收尾", () => {
    const b = new InfoBudget({ ...LIMITS, maxModelRequests: 10, maxInputTokens: 100, maxCostUsd: 1 });
    b.countRequest();
    expect(b.requestRefusal()).toBeNull();
    b.enterFinal("测试");
    b.countRequest();
    b.countRequest();
    expect(b.requestRefusal()).toContain("之后又给了 2 次模型请求");
    expect(new InfoBudget({ ...LIMITS, maxModelRequests: 3, maxInputTokens: 100, maxCostUsd: 1 }).spendReason()).toBeNull();
    // 上限 1 次、一次没用：只剩 1 次，第一次请求就该收尾
    expect(new InfoBudget({ ...LIMITS, maxModelRequests: 1 }).spendReason()).toContain("模型请求只剩 1 次");
    const full = new InfoBudget({ ...LIMITS, maxModelRequests: 1 });
    full.countRequest();
    expect(full.requestRefusal()).toContain("模型请求已到上限 1 次");
    const spend = new InfoBudget({ ...LIMITS, maxInputTokens: 100, maxCostUsd: 1 });
    spend.addUsage(100, 0, 0);
    expect(spend.spendReason()).toContain("累计输入 token 已到上限 100");
    const cost = new InfoBudget({ ...LIMITS, maxCostUsd: 1 });
    cost.addUsage(1, 1, 1.5);
    expect(cost.spendReason()).toContain("花费已到上限 1 美元");
    const last = new InfoBudget({ ...LIMITS, maxModelRequests: 3 });
    last.countRequest();
    last.countRequest();
    expect(last.spendReason()).toContain("模型请求只剩 1 次");
  });
});
