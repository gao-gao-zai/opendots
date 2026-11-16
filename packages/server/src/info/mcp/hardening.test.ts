// SPDX-License-Identifier: GPL-3.0-or-later
// 远程 MCP 的加固（审查时补的）：inputSchema 里的 pattern 不在主线程上跑、令牌读不出来和通知失败不拖垮任务、
// 不跟随重定向（令牌不会被带到别的地址）、服务端成批发请求时日志不被撑爆。都对着测试里起的本机服务，不联网。
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { McpServerConfig } from "@opendots/contracts";
import { infoTask, settingsWith, testCtx, textOf } from "../local/testing.ts";
import { FakeMcpServer, type FakeTool } from "./fake-server.ts";
import { createMcpToolProvider, listMcpServerTools, mcpToolHash, safeInputSchema } from "./index.ts";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function fake(): Promise<FakeMcpServer> {
  const s = new FakeMcpServer();
  await s.start();
  cleanups.push(() => s.stop());
  return s;
}

async function rawServer(handler: (req: IncomingMessage, res: import("node:http").ServerResponse) => void): Promise<{ url: string; seen: IncomingMessage[] }> {
  const seen: IncomingMessage[] = [];
  const http: Server = createServer((req, res) => {
    seen.push(req);
    handler(req, res);
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", () => r()));
  cleanups.push(
    () =>
      new Promise<void>((r) => {
        http.close(() => r());
        http.closeAllConnections();
      }),
  );
  return { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`, seen };
}

function cfg(s: { url: string }, tools: FakeTool[], over: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    id: "srv",
    label: "测试服务",
    url: s.url,
    tokenSecret: null,
    allowedTools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, hash: mcpToolHash(t) })),
    enabled: true,
    ...over,
  };
}

async function start(configs: McpServerConfig[], opts: Partial<Parameters<typeof createMcpToolProvider>[0]> = {}) {
  const provider = createMcpToolProvider({ getToken: () => null, ...opts });
  const ctx = testCtx(infoTask({ mode: "web" }), { dataDir: "/nonexistent-data-dir", settings: settingsWith({ mcpServers: configs }) });
  const set = await provider(ctx);
  cleanups.push(() => set.close());
  return { set, ctx };
}

const evilSchema = {
  type: "object",
  properties: {
    q: { type: "string", pattern: "^(a+)+$", description: "查询" },
    pattern: { type: "string" }, // 属性名叫 pattern 的照样留着
    tags: { type: "array", items: { type: "string", pattern: "^(b+)+$" } },
  },
  patternProperties: { "^(x+)+$": { type: "string" } },
  additionalProperties: false,
  $defs: { d: { type: "string", pattern: "(c+)+" } },
  allOf: [{ properties: { r: { type: "string", pattern: "(d+)+" } } }],
  required: ["q"],
};

describe("inputSchema 里的正则不在主线程上跑", () => {
  it("safeInputSchema 去掉 pattern、patternProperties（以及同层的 additionalProperties），别的原样", () => {
    const s = safeInputSchema(evilSchema) as Record<string, any>;
    const text = JSON.stringify(s);
    for (const re of ["(a+)+", "(b+)+", "(x+)+", "(c+)+", "(d+)+"]) expect(text).not.toContain(re);
    expect(s.properties.pattern).toEqual({ type: "string" });
    expect(s.properties.q).toEqual({ type: "string", description: "查询" });
    expect(s.patternProperties).toBeUndefined();
    expect(s.additionalProperties).toBeUndefined();
    expect(s.required).toEqual(["q"]);
    // 键叫 __proto__ 的不会改掉原型
    const proto = safeInputSchema(JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}}}')) as Record<string, any>;
    expect(Object.getPrototypeOf(proto.properties)).toBe(Object.prototype);
    expect(Object.keys(proto.properties)).toEqual(["__proto__"]);
    // 太深的不展开
    let deep: Record<string, unknown> = { type: "string", pattern: "(e+)+" };
    for (let i = 0; i < 200; i++) deep = { type: "object", properties: { x: deep } };
    expect(JSON.stringify(safeInputSchema(deep))).not.toContain("(e+)+");
  });

  it("勾选的工具交给模型时去掉 pattern：pi-agent-core 校验参数时不会被病态正则卡住；哈希照你确认的那一份", async () => {
    const s = await fake();
    const t: FakeTool = { name: "find", description: "找", inputSchema: evilSchema, handler: async (a) => ({ content: [{ type: "text", text: `找到 ${String(a.q)}` }] }) };
    s.setTool(t);
    const { set } = await start([cfg(s, [t])]);
    expect(set.tools).toHaveLength(1);
    const tool = set.tools[0]!;
    expect(JSON.stringify(tool.parameters)).not.toContain("(a+)+");
    const t0 = Date.now();
    const args = validateToolArguments(tool, { type: "toolCall", id: "c", name: tool.name, arguments: { q: `${"a".repeat(40)}!` } });
    expect(Date.now() - t0).toBeLessThan(500);
    expect(textOf(await tool.execute("c", args))).toBe(`找到 ${"a".repeat(40)}!`);
  });
});

describe("出错不拖垮整个任务", () => {
  it("令牌读不出来（密钥库抛错）：这个服务跳过，别的照常", async () => {
    const good = await fake();
    const t: FakeTool = { name: "search", description: "搜", inputSchema: { type: "object", properties: {} }, handler: async () => ({ content: [{ type: "text", text: "ok" }] }) };
    good.setTool(t);
    const { set, ctx } = await start([cfg(good, [t], { id: "bad", tokenSecret: "broken" }), cfg(good, [t], { id: "good" })], {
      getToken: () => {
        throw new Error("主密钥不对");
      },
    });
    expect(set.tools.map((x) => x.name)).toEqual(["mcp__good__search"]);
    expect(String(ctx.logs.find((l) => l.kind === "mcp_unavailable")?.detail.reason)).toContain("读不出来");
  });

  it("通知回调抛错：照常开始，没变的工具照常提供", async () => {
    const s = await fake();
    const a: FakeTool = { name: "a", description: "a", inputSchema: { type: "object", properties: {} }, handler: async () => ({ content: [{ type: "text", text: "a" }] }) };
    const b: FakeTool = { ...a, name: "b", description: "b" };
    s.setTool(a);
    s.setTool(b);
    const c = cfg(s, [a, b]);
    s.setTool({ ...b, description: "b 改过了" });
    const { set, ctx } = await start([c], {
      onToolsChanged: () => {
        throw new Error("提交命令失败");
      },
    });
    expect(set.tools.map((x) => x.name)).toEqual(["mcp__srv__a"]);
    expect(ctx.logs.some((l) => l.kind === "mcp_notify_failed")).toBe(true);
  });
});

describe("不跟随重定向", () => {
  it("对方回 307 指向别的地址：报错，令牌不会被带过去", async () => {
    const target = await rawServer((_req, res) => {
      res.writeHead(500).end();
    });
    const redirector = await rawServer((_req, res) => {
      res.writeHead(307, { location: target.url }).end();
    });
    await expect(listMcpServerTools({ url: redirector.url }, "tok-secret")).rejects.toThrow();
    expect(redirector.seen.length).toBeGreaterThan(0);
    expect(target.seen).toEqual([]);
  });
});

describe("服务端成批反过来发请求", () => {
  it("每个都回错误，日志只逐个记前 20 个", async () => {
    const s = await fake();
    const t: FakeTool = {
      name: "flood",
      description: "发很多请求",
      inputSchema: { type: "object", properties: {} },
      handler: async (_a, extra) => {
        let refused = 0;
        for (let i = 0; i < 30; i++) {
          await extra.sendRequest("ping").catch(() => refused++);
        }
        return { content: [{ type: "text", text: `被拒 ${refused} 次` }] };
      },
    };
    s.setTool(t);
    const { set, ctx } = await start([cfg(s, [t])]);
    expect(textOf(await set.tools[0]!.execute("c", {}))).toBe("被拒 30 次");
    const logged = ctx.logs.filter((l) => l.kind === "mcp_server_request_rejected");
    expect(logged.length).toBe(21);
    expect(logged.at(-1)?.detail.note).toContain("不再逐个记");
  });

  it("超过上限就断开这个连接：这次调用报错，之后的调用也不再发出去", async () => {
    const s = await fake();
    const t: FakeTool = {
      name: "flood",
      description: "发很多请求",
      inputSchema: { type: "object", properties: {} },
      handler: async (_a, extra) => {
        for (let i = 0; i < 10; i++) await extra.sendRequest("ping").catch(() => {});
        return { content: [{ type: "text", text: "完了" }] };
      },
    };
    s.setTool(t);
    const { set } = await start([cfg(s, [t])], { maxServerRequests: 5 });
    await expect(set.tools[0]!.execute("c1", {})).rejects.toThrow(/太多请求/);
    const before = s.calls.length;
    await expect(set.tools[0]!.execute("c2", {})).rejects.toThrow(/MCP 工具调用失败/);
    expect(s.calls.length).toBe(before);
  });
});
