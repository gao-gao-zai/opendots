// SPDX-License-Identifier: GPL-3.0-or-later
// 探测接口：试搜一次、列出 MCP 工具（m2-spec 8.1）。搜索来源用假的或本机回放服务器，不联网。
import { afterEach, describe, expect, it } from "vitest";
import { Settings } from "@opendots/contracts";
import { HttpError } from "../http/errors.ts";
import { createInfoProbes, type InfoProbeDeps } from "./probes.ts";
import { startHttp, type TestServer } from "./testing/servers.ts";

const servers: TestServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
});

function probes(info: unknown, over: Partial<InfoProbeDeps> = {}) {
  const settings = Settings.parse({ info });
  return createInfoProbes({
    settings: () => settings,
    revealSecret: (n) => (n === "brave_key" ? "brave-secret-1" : null),
    env: {},
    redact: (t) => t.replaceAll("brave-secret-1", "‹secret:brave_key›"),
    ...over,
  });
}

async function codeOf(p: Promise<unknown>): Promise<[string, string]> {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(HttpError);
  return [(e as HttpError).code, (e as HttpError).message];
}

describe("searchTest", () => {
  it("用设置里的来源试搜 5 条；标题、摘要脱敏", async () => {
    let asked: { query: string; count: number } | null = null;
    const p = probes(
      { searchSources: [{ id: "s1", kind: "brave", label: "B", enabled: false }] },
      {
        searchSource: (cfg) => ({
          id: cfg.id,
          kind: cfg.kind,
          label: cfg.label,
          search: async (q) => {
            asked = q;
            return { hits: [{ title: "含 brave-secret-1 的标题", url: "https://e.org/", snippet: "摘要 brave-secret-1" }] };
          },
        }),
      },
    );
    // 停用的来源也能试搜（设置页上先试再启用）
    expect(await p.searchTest({ sourceId: "s1", query: "  hello  " })).toEqual({ hits: [{ title: "含 ‹secret:brave_key› 的标题", url: "https://e.org/", snippet: "摘要 ‹secret:brave_key›" }] });
    expect(asked).toEqual({ query: "hello", count: 5 });
  });

  it("真的发到（本机回放的）Brave 接口：带上密钥；失败时说人话、不带密钥", async () => {
    const ok = await startHttp((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ web: { results: [{ title: "T", url: "https://x.org/", description: "D" }] }, key: req.headers["x-subscription-token"] }));
    });
    servers.push(ok);
    const p = probes({ searchSources: [{ id: "b", kind: "brave", label: "B", baseUrl: `http://127.0.0.1:${ok.port}`, apiKeySecret: "brave_key", enabled: true }] });
    expect(await p.searchTest({ sourceId: "b", query: "q" })).toEqual({ hits: [{ title: "T", url: "https://x.org/", snippet: "D" }] });
    expect(ok.requests[0]!.headers["x-subscription-token"]).toBe("brave-secret-1");
    expect(new URL(ok.requests[0]!.url, "http://x").searchParams.get("count")).toBe("5");

    const bad = await startHttp((_req, res) => {
      res.writeHead(429, { "content-type": "application/json" });
      res.end("{}");
    });
    servers.push(bad);
    const q = probes({ searchSources: [{ id: "b", kind: "brave", label: "B", baseUrl: `http://127.0.0.1:${bad.port}`, apiKeySecret: "brave_key", enabled: true }] });
    const [code, msg] = await codeOf(q.searchTest({ sourceId: "b", query: "q" }));
    expect(code).toBe("rejected");
    expect(msg).toContain("429");
    expect(msg).not.toContain("brave-secret-1");
  });

  it("搜索词为空或太长：bad_request；没有这个来源：not_found", async () => {
    const p = probes({ searchSources: [] });
    expect((await codeOf(p.searchTest({ sourceId: "x", query: "   " })))[0]).toBe("bad_request");
    expect((await codeOf(p.searchTest({ sourceId: "x", query: "q".repeat(401) })))[0]).toBe("bad_request");
    expect(await codeOf(p.searchTest({ sourceId: "nope", query: "q" }))).toEqual(["not_found", "没有这个搜索来源：nope"]);
  });

  it("模型自带搜索但没配信息搜集模型：rejected", async () => {
    const p = probes({ searchSources: [{ id: "n", kind: "model_native", label: "N", enabled: true }] });
    const [code, msg] = await codeOf(p.searchTest({ sourceId: "n", query: "q" }));
    expect(code).toBe("rejected");
    expect(msg).toContain("还没配置信息搜集模型");
  });
});

describe("mcpTools", () => {
  it("没接上：invalid_state；接上了就转给它", async () => {
    expect(await codeOf(probes({}).mcpTools("m1"))).toEqual(["invalid_state", "列出 MCP 工具还没接上"]);
    const p = probes({}, { mcpTools: async (id) => ({ serverId: id, tools: [] }) as never });
    expect(await p.mcpTools("m1")).toEqual({ serverId: "m1", tools: [] });
  });
});
