// SPDX-License-Identifier: GPL-3.0-or-later
// "发出去的内容"只数工具级的条目：运行器替工具写的逐跳记录（fetch_hop）、MCP 发参数前记的那条（mcp_call）不另算一次请求，
// 跳转折叠在对应的 fetch_url 下面。条目的形状照 server/src/info/runner.ts（工具级 logTool、细节 ctx.log）、
// info/web/fetch-tool.ts（fetch_hop）和 info/mcp/index.ts（mcp_call）实际写的。
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DEFAULT_SETTINGS } from "@opendots/contracts";
import type { InfoLogEntry } from "@opendots/contracts";
import { qk } from "../../api/keys.ts";
import type { InfoLogPage } from "../../api/queries.ts";
import { ServicesContext } from "../../api/services.ts";
import type { Services } from "../../api/services.ts";
import { dot } from "../../test/fixtures.ts";
import { infoTask, logEntry } from "../../test/m2-f-fixtures.ts";
import { InfoDetail } from "./InfoDetail.tsx";
import { logGapText, missingLogText, outboundCounts, outboundRows, redirectTargets, truncatedResultText } from "./info.ts";

/** fetch-tool.ts 每一跳记的条目：detail 里带 outbound，runner 把 error 也提到条目上。 */
function hop(seq: number, url: string, o: { address?: string; via?: string; status?: number | null; error?: string | null } = {}): InfoLogEntry {
  const address = o.address ?? "93.184.216.34";
  const error = o.error ?? null;
  return logEntry({
    seq,
    tool: "fetch_hop",
    params: { url, address, via: o.via ?? "direct", status: o.status === undefined ? 200 : o.status, error, outbound: address !== "" },
    resultChars: 0,
    durationMs: 0,
    outbound: address !== "",
    error,
  });
}

/** 工具级的 fetch_url（logTool）：outbound 为假表示没发出去（被拒绝、读缓存）。 */
function fetchUrl(seq: number, url: string, outbound = true, page?: number): InfoLogEntry {
  return logEntry({ seq, tool: "fetch_url", params: page ? { url, page } : { url }, outbound });
}

describe("发出去的内容：抓取", () => {
  it("一次抓取只算一行：换地址重试、重定向的每一跳都折叠在这次 fetch_url 下面", () => {
    const rows = outboundRows([
      hop(1, "https://example.com/a", { status: null, error: "connect ECONNREFUSED" }),
      hop(2, "https://example.com/a", { address: "93.184.216.35", status: 301 }),
      hop(3, "https://www.example.com/a", { status: 200 }),
      fetchUrl(4, "https://example.com/a"),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ seq: 4, kind: "url", tool: "fetch_url", value: "https://example.com/a" });
    expect(rows[0]!.hops.map((h) => [h.seq, h.address, h.status])).toEqual([
      [1, "93.184.216.34", null],
      [2, "93.184.216.35", 301],
      [3, "93.184.216.34", 200],
    ]);
    expect(rows[0]!.hops[0]!.error).toBe("connect ECONNREFUSED");
    expect(redirectTargets(rows[0]!)).toEqual(["https://www.example.com/a"]);
    expect(outboundCounts(rows)).toEqual({ query: 0, url: 1, mcp: 0, other: 0 });
  });

  it("并行的两次抓取跳转交错时，各归各的，不把另一次的第一跳当成重定向", () => {
    // A：U → 301 → V；B：W。B 的那一跳夹在 A 的两跳中间，工具级条目在各自结束后记。
    const rows = outboundRows([
      hop(1, "https://a.example/u", { status: 301 }),
      hop(2, "https://b.example/w", { status: 200 }),
      hop(3, "https://a.example/v", { status: 200 }),
      fetchUrl(4, "https://b.example/w"),
      fetchUrl(5, "https://a.example/u"),
    ]);
    expect(rows.map((r) => [r.seq, r.value, r.hops.map((h) => h.seq)])).toEqual([
      [4, "https://b.example/w", [2]],
      [5, "https://a.example/u", [1, 3]],
    ]);
    expect(outboundCounts(rows).url).toBe(2);
  });

  it("同一个网址并行抓两次：各有自己的一串", () => {
    const rows = outboundRows([hop(1, "https://example.com/"), hop(2, "https://example.com/"), fetchUrl(3, "https://example.com/"), fetchUrl(4, "https://example.com")]);
    expect(rows.map((r) => [r.seq, r.hops.map((h) => h.seq)])).toEqual([
      [3, [1]],
      [4, [2]],
    ]);
  });

  it("之后从缓存读重定向到的网址（翻页）：不外发、不列，那一跳仍归在原来那次抓取下面", () => {
    const rows = outboundRows([
      hop(1, "https://example.com/old", { status: 308 }),
      hop(2, "https://example.com/new", { status: 200 }),
      fetchUrl(3, "https://example.com/old"),
      fetchUrl(4, "https://example.com/new", false, 2),
    ]);
    expect(rows.map((r) => [r.seq, r.hops.map((h) => h.seq)])).toEqual([[3, [1, 2]]]);
    expect(redirectTargets(rows[0]!)).toEqual(["https://example.com/new"]);
  });

  it("网址一开始就被拒绝（检查不过）：那一跳和 fetch_url 都没外发，不列", () => {
    const rows = outboundRows([
      logEntry({ seq: 1, tool: "fetch_hop", params: { url: "http://10.0.0.1/x", error: "内网地址", outbound: false }, outbound: false, error: "内网地址" }),
      fetchUrl(2, "http://10.0.0.1/x", false),
      fetchUrl(3, "https://example.com/a", false),
    ]);
    expect(rows).toEqual([]);
  });

  it("主机名解析失败也算外发（主机名发给了解析服务器）：照工具级条目列一行，那一跳折叠在下面", () => {
    const rows = outboundRows([hop(1, "https://nope.example/", { address: "", status: null, error: "解析不到地址" }), fetchUrl(2, "https://nope.example/")]);
    expect(rows.map((r) => [r.seq, r.tool, r.hops.length])).toEqual([[2, "fetch_url", 1]]);
  });

  it("找不到工具级条目的外发跳转（任务中途停了）：单独列出，不藏", () => {
    const rows = outboundRows([hop(1, "https://example.com/slow", { status: 302 }), hop(2, "https://cdn.example.com/slow", { status: null, error: "请求被中止" })]);
    expect(rows.map((r) => [r.seq, r.kind, r.tool, r.value, r.hops.length])).toEqual([[1, "url", "fetch_hop", "https://example.com/slow", 2]]);
    expect(rows[0]!.error).toBe("请求被中止");
    // 没外发的跳转没有着落时不列
    expect(outboundRows([hop(1, "http://127.0.0.1/", { address: "", status: null, error: "本机地址" })])).toEqual([]);
  });
});

describe("发出去的内容：MCP", () => {
  const call = (seq: number, args: unknown, outbound = true): InfoLogEntry =>
    logEntry({
      seq,
      tool: "mcp_call",
      params: outbound ? { server: "docs", tool: "search", arguments: args, outbound } : { server: "docs", tool: "search", arguments: args, outbound, error: "参数里含有已知的密钥，没有发出去" },
      resultChars: 0,
      durationMs: 0,
      outbound,
      error: outbound ? null : "参数里含有已知的密钥，没有发出去",
    });
  const result = (seq: number): InfoLogEntry => logEntry({ seq, tool: "mcp_result", params: { server: "docs", tool: "search", chars: 10 }, outbound: false });

  it("mcp_call 和随后的 mcp__ 工具级条目是同一次调用：只算一次", () => {
    const rows = outboundRows([call(1, { q: "x" }), result(2), logEntry({ seq: 3, tool: "mcp__docs__search", params: { q: "x" } })]);
    expect(rows.map((r) => [r.seq, r.kind, r.tool, r.value])).toEqual([[3, "mcp", "mcp__docs__search", '{"q":"x"}']]);
    expect(outboundCounts(rows)).toEqual({ query: 0, url: 0, mcp: 1, other: 0 });
  });

  it("并行的两次调用按参数认领；参数含密钥没发出去的不列", () => {
    const rows = outboundRows([
      call(1, { q: "a" }),
      call(2, { q: "b" }),
      call(3, { q: "sk-***" }, false),
      logEntry({ seq: 4, tool: "mcp__docs__search", params: { q: "b" } }),
      logEntry({ seq: 5, tool: "mcp__docs__search", params: { q: "a" } }),
      logEntry({ seq: 6, tool: "mcp__docs__search", params: { q: "sk-***" }, outbound: false }),
    ]);
    expect(rows.map((r) => [r.seq, r.value])).toEqual([
      [4, '{"q":"b"}'],
      [5, '{"q":"a"}'],
    ]);
  });

  it("工具名太长被截短加哈希时照样认领", () => {
    const server = "s".repeat(40);
    const long = `mcp__${server}__${"t".repeat(30)}`.slice(0, 55) + "_0123abcd";
    const rows = outboundRows([
      logEntry({ seq: 1, tool: "mcp_call", params: { server, tool: "t".repeat(30), arguments: { truncated: true }, outbound: true } }),
      logEntry({ seq: 2, tool: long, params: { q: "x" } }),
    ]);
    expect(rows.map((r) => r.tool)).toEqual([long]);
  });

  it("发出去了、却没有工具级条目的 mcp_call：单独列出", () => {
    const rows = outboundRows([call(1, { q: "x" })]);
    expect(rows.map((r) => [r.seq, r.kind, r.tool, r.value])).toEqual([[1, "mcp", "mcp_call", '{"q":"x"}']]);
  });

  it("没发出去的工具级条目不认领别的调用的 mcp_call：并行的那次中途停了，照样列出", () => {
    // A 发出去了，工具级条目没来得及记（任务被停）；同一个工具并行的 B 参数含密钥没发出去，工具级条目标了不外发
    const rows = outboundRows([
      call(1, { q: "a" }),
      call(2, { q: "sk-***" }, false),
      logEntry({ seq: 3, tool: "mcp__docs__search", params: { q: "sk-***" }, outbound: false, error: "参数里含有已知的密钥，不能发出去。" }),
      // 被上限挡下（没执行）的也一样
      logEntry({ seq: 4, tool: "mcp__docs__search", params: { q: "c" }, outbound: false }),
    ]);
    expect(rows.map((r) => [r.seq, r.tool, r.value])).toEqual([[1, "mcp_call", '{"q":"a"}']]);
  });

  it("工具名对不上的不认领，哪怕参数一样", () => {
    const other = logEntry({ seq: 1, tool: "mcp_call", params: { server: "docs", tool: "fetch", arguments: { q: "x" }, outbound: true } });
    const rows = outboundRows([other, logEntry({ seq: 2, tool: "mcp__docs__search", params: { q: "x" } })]);
    expect(rows.map((r) => [r.seq, r.tool])).toEqual([
      [1, "mcp_call"],
      [2, "mcp__docs__search"],
    ]);
  });

  it("参数太长、整条 detail 被截成 { truncated, json } 时，从 json 开头认出服务和工具，照样只算一次", () => {
    // runner.ts 的 logParams：JSON 超过 4000 字时整条写成 { truncated: true, json: 前 4000 字 }，server、tool 在开头
    const big = "长".repeat(5000);
    const detail = JSON.stringify({ server: "docs", tool: "search", arguments: { q: big }, outbound: true });
    const toolArgs = JSON.stringify({ q: big });
    const rows = outboundRows([
      logEntry({ seq: 1, tool: "mcp_call", params: { truncated: true, json: detail.slice(0, 4000) }, outbound: true }),
      logEntry({ seq: 2, tool: "mcp_result", params: { server: "docs", tool: "search", chars: 3 }, outbound: false }),
      logEntry({ seq: 3, tool: "mcp__docs__search", params: { truncated: true, json: toolArgs.slice(0, 4000) } }),
    ]);
    expect(rows.map((r) => [r.seq, r.kind, r.tool])).toEqual([[3, "mcp", "mcp__docs__search"]]);
    expect(outboundCounts(rows).mcp).toBe(1);
    // 认出来的工具名照样要对得上：并行的另一个工具（也截断了）不会被认领
    const other = JSON.stringify({ server: "docs", tool: "fetch", arguments: { q: big }, outbound: true });
    const rows3 = outboundRows([
      logEntry({ seq: 1, tool: "mcp_call", params: { truncated: true, json: other.slice(0, 4000) }, outbound: true }),
      logEntry({ seq: 2, tool: "mcp_call", params: { truncated: true, json: detail.slice(0, 4000) }, outbound: true }),
      logEntry({ seq: 3, tool: "mcp__docs__search", params: { truncated: true, json: toolArgs.slice(0, 4000) } }),
    ]);
    expect(rows3.map((r) => [r.seq, r.tool])).toEqual([
      [1, "mcp_call"],
      [3, "mcp__docs__search"],
    ]);
    // 服务名、工具名里有转义字符也能认
    const odd = JSON.stringify({ server: 'd"o\\cs', tool: "se/arch", arguments: { q: big }, outbound: true });
    const rows2 = outboundRows([
      logEntry({ seq: 1, tool: "mcp_call", params: { truncated: true, json: other.slice(0, 4000) }, outbound: true }),
      logEntry({ seq: 2, tool: "mcp_call", params: { truncated: true, json: odd.slice(0, 4000) }, outbound: true }),
      logEntry({ seq: 3, tool: "mcp__d_o_cs__se_arch", params: { truncated: true, json: toolArgs.slice(0, 4000) } }),
    ]);
    expect(rows2.map((r) => [r.seq, r.tool])).toEqual([
      [1, "mcp_call"],
      [3, "mcp__d_o_cs__se_arch"],
    ]);
  });
});

describe("记录对不上用量", () => {
  it("服务端找不到记录文件时回空列表（不再 404）：用量里调过工具就说记录找不到", () => {
    const used = infoTask({ status: "completed", usage: { ...infoTask().usage, toolCalls: 2 } });
    expect(logGapText(used, 0, false)).toBe(missingLogText(used));
    expect(logGapText(used, 3, false)).toBeNull();
    expect(logGapText(infoTask(), 0, false)).toBeNull();
    // 以前的 404 照样认
    expect(logGapText(infoTask(), 0, true)).toBe(missingLogText(infoTask()));
  });

  it("还在跑：第一次调用还没结束（模型自带的搜索中途就提交用量）时不说记录找不到，也不说没有发出去的内容", () => {
    const running = infoTask({ status: "running", usage: { ...infoTask().usage, toolCalls: 1 } });
    const text = logGapText(running, 0, false);
    expect(text).not.toBeNull();
    expect(text).not.toBe(missingLogText(running));
    expect(text).toContain("调用结束后才记进来");
    expect(logGapText(running, 1, false)).toBeNull();
  });
});

describe("信息搜集详情的渲染", () => {
  function detail(t: ReturnType<typeof infoTask>, pages: InfoLogPage[]): string {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
    qc.setQueryData(qk.settings(), DEFAULT_SETTINGS);
    qc.setQueryData(qk.dots(), { items: [{ ...dot({ id: "dot_1", name: "前端 Dot" }), toolsetVersion: 2 }], nextCursor: null });
    qc.setQueryData(qk.infoTask(t.id), t);
    qc.setQueryData(qk.infoLog(t.id), { pages, pageParams: pages.map(() => null) });
    const never = () => new Promise<never>(() => {});
    const services = { api: { url: (p: string) => p, get: never, getText: never, post: never, command: never }, live: { isLive: () => true }, queryClient: qc } as unknown as Services;
    return renderToStaticMarkup(
      createElement(ServicesContext.Provider, { value: services }, createElement(QueryClientProvider, { client: qc }, createElement(InfoDetail, { infoTaskId: t.id }))),
    );
  }

  it("网址只算一次，跳转折叠在下面，重定向到的网址数写在摘要里", () => {
    const items = [hop(1, "https://example.com/a", { status: 301 }), hop(2, "https://www.example.com/a", { via: "proxy", address: "1.2.3.4:443" }), fetchUrl(3, "https://example.com/a")];
    const out = detail(infoTask({ usage: { ...infoTask().usage, toolCalls: 1 } }), [{ items, nextCursor: null }]);
    expect(out).toContain("网址 1");
    expect(out).toContain("连接记录（2 跳）");
    expect(out).toContain("重定向到 1 个网址");
    expect(out).toContain("https://www.example.com/a");
    expect(out).toContain("→ 1.2.3.4:443（经代理）");
  });

  it("读记录出错时不说没有发出去的内容，也不显示计数", () => {
    const t = infoTask();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity, gcTime: Infinity } } });
    qc.setQueryData(qk.settings(), DEFAULT_SETTINGS);
    qc.setQueryData(qk.dots(), { items: [{ ...dot({ id: "dot_1", name: "前端 Dot" }), toolsetVersion: 2 }], nextCursor: null });
    qc.setQueryData(qk.infoTask(t.id), t);
    // 第一页就读失败了（比如服务端 500）：没有数据，只有错误
    qc.getQueryCache()
      .build(qc, { queryKey: qk.infoLog(t.id) })
      .setState({ status: "error", error: new Error("服务端出错了"), data: undefined, fetchStatus: "idle", errorUpdateCount: 1, errorUpdatedAt: 1 });
    const never = () => new Promise<never>(() => {});
    const services = { api: { url: (p: string) => p, get: never, getText: never, post: never, command: never }, live: { isLive: () => true }, queryClient: qc } as unknown as Services;
    const out = renderToStaticMarkup(
      createElement(ServicesContext.Provider, { value: services }, createElement(QueryClientProvider, { client: qc }, createElement(InfoDetail, { infoTaskId: t.id }))),
    );
    expect(out).toContain("服务端出错了");
    expect(out).not.toContain("没有发出去的内容");
    expect(out).not.toContain("网址 0");
    expect(out).toContain("工具调用记录读不出来");
  });

  it("结果记了截断：说明投给 Dot 的那份按上限截过，这里显示的是存下的结果（m2-impl-notes D 块：存的是全文）", () => {
    const result = { summary: "结论很长", findings: [], sources: [], gaps: [], submitted: true, truncated: true };
    const done = { status: "completed" as const, completedAt: "2026-11-15T12:05:00.000Z", result };
    const out = detail(infoTask(done), [{ items: [], nextCursor: null }]);
    expect(out).toContain(truncatedResultText(infoTask(done)));
    expect(out).toContain("投给 Dot 时超过 8000 字上限的部分截掉了（Dot 可以用 info_read 看存下的结果）。这里显示的是存下的结果，没有按这个上限截");
    // 原来的说法把存下的结果说成截断后的那份，和 core 的语义不符。
    expect(out).not.toContain("投给 Dot 的也是截断后的");
    // 任务单结束时停下的不投递：那时的截断只能是存的时候截的。
    const stopped = infoTask({ ...done, status: "stopped", stopRequestedBy: "work_order" });
    expect(detail(stopped, [{ items: [], nextCursor: null }])).toContain("结果超过了存储上限，存的时候截掉了超出的部分（任务单结束时停下的，没有投给 Dot）。");
    // 没记截断的不加说明。
    expect(detail(infoTask({ ...done, result: { ...result, truncated: false } }), [{ items: [], nextCursor: null }])).not.toContain("截掉");
  });

  it("记录是空的、用量里却调过工具：不说没有发出去的内容", () => {
    const t = infoTask({ status: "completed", completedAt: "2026-11-15T12:05:00.000Z", usage: { ...infoTask().usage, toolCalls: 3 } });
    const out = detail(t, [{ items: [], nextCursor: null }]);
    expect(out).toContain("无从核对");
    expect(out).not.toContain("没有发出去的内容");
    expect(out).not.toContain("网址 0");
  });
});
