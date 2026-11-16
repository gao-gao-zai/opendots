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
import { createMcpToolProvider, listMcpServerTools, MCP_RESULT_MAX_CHARS, mcpToolHash, renderMcpContent, safeInputSchema } from "./index.ts";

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

async function start(configs: McpServerConfig[], opts: Partial<Parameters<typeof createMcpToolProvider>[0]> = {}, redact?: (s: string) => string) {
  const provider = createMcpToolProvider({ getToken: () => null, ...opts });
  const ctx = testCtx(infoTask({ mode: "web" }), { dataDir: "/nonexistent-data-dir", settings: settingsWith({ mcpServers: configs }), ...(redact ? { redact } : {}) });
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

/** 用清理过的 schema 校验参数（和 pi-agent-core 一样调 validateToolArguments）：通过返回 true。 */
function accepts(schema: unknown, args: Record<string, unknown>): boolean {
  const tool = { name: "t", label: "t", description: "", parameters: safeInputSchema(schema) as Record<string, unknown> };
  try {
    validateToolArguments(tool as never, { type: "toolCall", id: "1", name: "t", arguments: args as never });
    return true;
  } catch {
    return false;
  }
}

/** 一层套一层的数组，嵌套 depth 层（不用递归造）。 */
function nestedArrays(depth: number): unknown {
  let v: unknown = [];
  for (let i = 1; i < depth; i++) v = [v];
  return v;
}

describe("$ref 绕不过 safeInputSchema（审查 info-2）", () => {
  // 这些放在哪里都会被 pi-schema 当规则跑（如果 $ref 指得到）：q = "a" 不匹配 ^x$、不是邮箱；{ ab: 1 } 的键匹配 ^a
  const EVIL = { type: "string", pattern: "^x$" };
  const EVIL_FORMAT = { type: "string", format: "email" };
  const EVIL_PP = { type: "object", patternProperties: { "^a": false } };

  it("$ref 指进不认识的关键字、examples、default、enum、名字表本身、别的文档、百分号编码的指针：都去掉，正则一个都跑不到", () => {
    const cases: [string, Record<string, unknown>, Record<string, unknown>][] = [
      ["不认识的关键字", { type: "object", properties: { q: { $ref: "#/x" } }, x: EVIL }, { q: "a" }],
      ["examples", { type: "object", properties: { q: { $ref: "#/properties/p/examples/0" }, p: { type: "string", examples: [EVIL] } } }, { q: "a" }],
      ["default", { type: "object", properties: { q: { $ref: "#/properties/p/default" }, p: { type: "string", default: EVIL } } }, { q: "a" }],
      ["enum", { type: "object", properties: { q: { $ref: "#/properties/p/enum/0" }, p: { enum: [EVIL] } } }, { q: "a" }],
      ["$defs 里子 schema 的不认识的关键字", { type: "object", properties: { q: { $ref: "#/$defs/d/x" } }, $defs: { d: { type: "string", x: EVIL } } }, { q: "a" }],
      ["名字表本身当 schema", { type: "object", properties: { q: { $ref: "#/$defs" } }, $defs: { pattern: "^x$" } }, { q: "a" }],
      ["items 是对象时的 0 键", { type: "object", properties: { q: { $ref: "#/properties/p/items/0" }, p: { type: "array", items: { 0: EVIL } } } }, { q: "a" }],
      ["allOf 不是数组", { type: "object", properties: { q: { $ref: "#/allOf" } }, allOf: EVIL }, { q: "a" }],
      ["contentSchema", { type: "object", properties: { q: { $ref: "#/contentSchema" } }, contentSchema: EVIL }, { q: "a" }],
      ["百分号编码的指针", { type: "object", properties: { q: { $ref: "#/%78" } }, x: EVIL }, { q: "a" }],
      ["$id 换了基准的别的文档", { type: "object", properties: { q: { $ref: "http://e.test/y#/x" } }, $defs: { y: { $id: "http://e.test/y", x: EVIL } } }, { q: "a" }],
      ["$dynamicRef", { type: "object", properties: { q: { $dynamicRef: "#/x" } }, x: EVIL }, { q: "a" }],
      ["指进去的 format", { type: "object", properties: { q: { $ref: "#/x" } }, x: EVIL_FORMAT }, { q: "a" }],
      ["指进去的 patternProperties", { type: "object", properties: { q: { $ref: "#/x" } }, x: EVIL_PP }, { q: { ab: 1 } }],
      ["直接写的 format", { type: "object", properties: { q: EVIL_FORMAT } }, { q: "a" }],
    ];
    for (const [what, schema, args] of cases) expect(accepts(schema, args), what).toBe(true);
  });

  it("指到清理过的子 schema 的 $ref 照留：$defs、definitions、properties、items 数组、带转义的名字、anyOf 里的、根", () => {
    // maxLength: 0 不是正则，留着：$ref 还在的话 q = "a" 被拒
    const short = { type: "string", maxLength: 0, pattern: "^x$", format: "email" };
    const kept: [string, Record<string, unknown>][] = [
      ["#/$defs/s", { type: "object", properties: { q: { $ref: "#/$defs/s" } }, $defs: { s: short } }],
      ["#/definitions/s", { type: "object", properties: { q: { $ref: "#/definitions/s" } }, definitions: { s: short } }],
      ["#/properties/p", { type: "object", properties: { q: { $ref: "#/properties/p" }, p: short } }],
      ["#/$defs/t/items/0", { type: "object", properties: { q: { $ref: "#/$defs/t/items/0" } }, $defs: { t: { type: "array", items: [short] } } }],
      ["#/$defs/a~1b", { type: "object", properties: { q: { $ref: "#/$defs/a~1b" } }, $defs: { "a/b": short } }],
      ["#/$defs/s/anyOf/1", { type: "object", properties: { q: { $ref: "#/$defs/s/anyOf/1" } }, $defs: { s: { anyOf: [{ type: "number" }, short] } } }],
    ];
    for (const [ref, schema] of kept) {
      const clean = safeInputSchema(schema) as { properties: { q: { $ref?: string } } };
      expect(clean.properties.q.$ref, ref).toBe(ref);
      expect(accepts(schema, { q: "a" }), ref).toBe(false);
      expect(accepts(schema, { q: "" }), ref).toBe(true);
    }
    // 指回根的递归：递归的那个 $ref 去掉（见下面"共用的子 schema"），child 那一层不再校验
    const tree = { type: "object", required: ["must"], properties: { must: { type: "number" }, child: { $ref: "#" } } };
    expect((safeInputSchema(tree) as { properties: { child: unknown } }).properties.child).toEqual({});
    expect(accepts(tree, { must: 1, child: { must: 2 } })).toBe(true);
    expect(accepts(tree, { must: "x" })).toBe(false);
  });

  it("审查里的例子：$ref 指到 x 或 examples 里的 ^(a+)+$，a×25 加 ! 的校验不再要几秒", () => {
    const viaKeyword = { type: "object", properties: { q: { $ref: "#/x" } }, x: { type: "string", pattern: "^(a+)+$" } };
    const viaExamples = { type: "object", properties: { q: { $ref: "#/properties/p/examples/0" }, p: { type: "string", examples: [{ type: "string", pattern: "^(a+)+$" }] } } };
    for (const schema of [viaKeyword, viaExamples]) {
      expect(JSON.stringify((safeInputSchema(schema) as { properties: unknown }).properties)).not.toContain("$ref");
      // 原来：清理后 pattern 还在，这一次校验要 6 秒左右
      const t0 = performance.now();
      expect(accepts(schema, { q: `${"a".repeat(25)}!` })).toBe(true);
      expect(performance.now() - t0).toBeLessThan(1000);
    }
  });

  it("一层套一层的数组也算深度：不会递归到栈溢出", () => {
    // 原来先看是不是数组、再看深度：allOf 里套十万层数组就栈溢出，整个 MCP 准备失败
    const schema = { type: "object", allOf: nestedArrays(100_000), properties: { q: { type: "string" } } };
    expect(() => safeInputSchema(schema)).not.toThrow();
  });
});

/** $defs 里 a0 → a1 → … → an 一条链，每层是 anyOf[指下一层, allOf[指下一层]]，最后一层是 number：展开之后每层翻一倍。 */
function doublingChain(n: number): Record<string, unknown> {
  const defs: Record<string, unknown> = {};
  for (let i = 0; i < n; i++) defs[`a${i}`] = { anyOf: [{ $ref: `#/$defs/a${i + 1}` }, { allOf: [{ $ref: `#/$defs/a${i + 1}` }] }] };
  defs[`a${n}`] = { type: "number" };
  return { type: "object", $defs: defs, properties: { q: { $ref: "#/$defs/a0" } } };
}

function timed<T>(f: () => T): { value: T; ms: number } {
  const t0 = performance.now();
  const value = f();
  return { value, ms: performance.now() - t0 };
}

describe("共用的子 schema 不能让校验跑指数时间（审查 info-2 的变体：没有正则）", () => {
  it("$ref 展开之后太大：$ref 全部去掉，模型给错的值也很快校验完", () => {
    // pi-schema 校验时不记结果：两条路指到同一个子 schema 就跑两遍。原来（只查 $ref 指到哪里）这样的 schema 全部照留，
    // 两千字、二十几层，q 给个字符串，一次校验在主线程上跑好几分钟（16 层也要一两秒）
    const deep = safeInputSchema(doublingChain(24));
    expect(JSON.stringify(deep)).not.toContain("$ref");
    const r = timed(() => accepts(doublingChain(16), { q: "x" }));
    expect(r.value).toBe(true);
    expect(r.ms).toBeLessThan(500);
  });

  it("展开不大的照留，照常校验", () => {
    const small = doublingChain(6);
    expect(JSON.stringify(safeInputSchema(small)).match(/"\$ref"/g)).toHaveLength(13);
    expect(accepts(small, { q: 1 })).toBe(true);
    expect(accepts(small, { q: "x" })).toBe(false);
    // Pydantic 那样一个模型被几处用到
    const addr = { type: "object", properties: { city: { type: "string" } }, required: ["city"] };
    const person = { type: "object", $defs: { Addr: addr }, properties: { home: { $ref: "#/$defs/Addr" }, work: { $ref: "#/$defs/Addr" }, all: { type: "array", items: { $ref: "#/$defs/Addr" } } } };
    expect(JSON.stringify(safeInputSchema(person)).match(/"\$ref"/g)).toHaveLength(3);
    expect(accepts(person, { home: { city: "x" }, all: [{ city: "y" }] })).toBe(true);
    expect(accepts(person, { all: [{}] })).toBe(false);
  });

  it("递归的 $ref 去掉：两个分支都指回去的，模型给几十层的参数也不会每层翻一倍", () => {
    const node = {
      anyOf: [
        { type: "object", properties: { c: { $ref: "#/$defs/n" } }, required: ["z"] },
        { type: "object", properties: { c: { $ref: "#/$defs/n" } }, minProperties: 5 },
      ],
    };
    const schema = { type: "object", $defs: { n: node }, properties: { q: { $ref: "#/$defs/n" } } };
    const clean = safeInputSchema(schema) as { $defs: { n: { anyOf: { properties: { c: unknown } }[] } }; properties: { q: { $ref?: string } } };
    // q 指到 n 的不是递归，留着；n 里面指回 n 的去掉
    expect(clean.properties.q.$ref).toBe("#/$defs/n");
    expect(clean.$defs.n.anyOf.map((b) => b.properties.c)).toEqual([{}, {}]);
    let v: unknown = 1;
    for (let i = 0; i < 18; i++) v = { c: v };
    // 原来：每深一层翻一倍，18 层要一秒多，30 层一个多小时
    const r = timed(() => accepts(schema, { q: v }));
    expect(r.value).toBe(false);
    expect(r.ms).toBeLessThan(500);
  });

  it("$ref 先指进一个子 schema 里面、再从外层绕回来的圈：$ref 全部去掉；很长的 $ref 链也不递归", () => {
    const loop = { type: "object", properties: { x: { $ref: "#/properties/a/properties/b" }, a: { type: "object", properties: { b: { $ref: "#/properties/a" } } } } };
    expect(JSON.stringify(safeInputSchema(loop))).not.toContain("$ref");
    // 两万个 $defs 一个指一个：数展开大小的那一步用显式的栈，不会栈溢出；超过上限，$ref 全部去掉
    const defs: Record<string, unknown> = {};
    for (let i = 0; i < 20_000; i++) defs[`a${i}`] = { $ref: `#/$defs/a${i + 1}` };
    defs.a20000 = { type: "number" };
    expect(JSON.stringify(safeInputSchema({ type: "object", $defs: defs, properties: { q: { $ref: "#/$defs/a0" } } }))).not.toContain("$ref");
  });
});

describe("structuredContent 写成文字有上限（审查 info-3）", () => {
  it("10 KB 的 [[[…]]] 不再写成 5000 万字；嵌套十万层不栈溢出；都很快", () => {
    const t0 = performance.now();
    // 原来：JSON.stringify(x, null, 2) 写出 5000 万字（一秒多）；十万层直接抛 RangeError
    const wide = renderMcpContent({ content: [], structuredContent: { x: JSON.parse(`${"[".repeat(5000)}${"]".repeat(5000)}`) } });
    const deep = renderMcpContent({ content: [], structuredContent: { x: nestedArrays(100_000) } });
    expect(performance.now() - t0).toBeLessThan(500);
    for (const r of [wide, deep]) {
      expect(r.truncated).toBe(true);
      expect(r.text.length).toBeLessThanOrEqual(MCP_RESULT_MAX_CHARS * 2);
    }
    expect(renderMcpContent({ content: [], structuredContent: { n: 1 } })).toEqual({ text: '{\n  "n": 1\n}', omitted: 0, truncated: false });
  });

  it("经过工具调用：截到上限、标已截断，不算出错", async () => {
    const s = await fake();
    let deep: unknown = "底";
    for (let i = 0; i < 3000; i++) deep = [deep];
    const t: FakeTool = { name: "deep", description: "深", inputSchema: { type: "object", properties: {} }, handler: async () => ({ content: [], structuredContent: { deep } }) };
    s.setTool(t);
    const { set } = await start([cfg(s, [t])]);
    const r = await set.tools[0]!.execute("c", {});
    expect(r.isError).toBeUndefined();
    expect(textOf(r)).toContain("（结果太长，已截断）");
    expect(textOf(r).length).toBeLessThanOrEqual(MCP_RESULT_MAX_CHARS + 20);
    expect(r.details).toMatchObject({ truncated: true });
  });

  it("结果处理不了（这里让脱敏抛错）：按这次调用出错交回，不抛到运行器那边", async () => {
    const s = await fake();
    const t: FakeTool = { name: "boom", description: "炸", inputSchema: { type: "object", properties: {} }, handler: async () => ({ content: [{ type: "text", text: "boom" }] }) };
    s.setTool(t);
    const redact = (x: string) => {
      if (x.includes("boom")) throw new Error("脱敏出错");
      return x;
    };
    const { set, ctx } = await start([cfg(s, [t])], {}, redact);
    const r = await set.tools[0]!.execute("c", {});
    expect(r.isError).toBe(true);
    expect(textOf(r)).toBe("MCP 工具返回的结果无法处理。");
    expect(String(ctx.logs.find((l) => l.kind === "mcp_result")?.detail.error)).toContain("脱敏出错");
  });
});

describe("结构化结果截过的：脱敏之后变短，截断处的半截密钥也不挪进上限以内（审查 info-r3-2）", () => {
  // 写成文字先截到 2 × 60000 = 120000 字；一个 2000 字的已知密钥出现 58 次，脱敏后短了十一万多字
  const LONG = "L".repeat(2000);
  const SECOND = `${"W".repeat(10)}0123456789abcdefghijklmnopqrstuvwxyz`;
  const redact = (s: string) => s.replaceAll(LONG, "‹secret:LONG›").replaceAll(SECOND, "‹secret:TWO›");
  const PREFIX = '{\n  "s": "';
  const STRUCTURED_MAX = MCP_RESULT_MAX_CHARS * 2;
  /** {s: …}：前 60000 字里 29 个 LONG 加填充，后面再 29 个 LONG，SECOND 跨在第 120000 字上（截断处只剩前 20 个字）。 */
  function value(): { s: string } {
    const head = `${LONG.repeat(29)}${"x".repeat(MCP_RESULT_MAX_CHARS - PREFIX.length - 29 * LONG.length)}`;
    const mid = `${LONG.repeat(29)}`;
    const pad = "y".repeat(STRUCTURED_MAX - 20 - PREFIX.length - head.length - mid.length);
    return { s: `${head}${mid}${pad}${SECOND}${"z".repeat(5000)}` };
  }
  const half = SECOND.slice(0, 20);

  it("renderMcpContent：只留和只脱敏前 60000 字相同的那段，半截的第二个密钥不留", () => {
    const v = value();
    const raw = renderMcpContent({ content: [], structuredContent: v });
    expect(raw.truncated).toBe(true);
    expect(raw.text.length).toBe(MCP_RESULT_MAX_CHARS);
    const full = `${PREFIX}${v.s}`.slice(0, STRUCTURED_MAX);
    expect(full.endsWith(half)).toBe(true);
    // 原来：先写到 120000 字，脱敏后短了十一万多字，末尾的半截挪到上限以内
    expect(redact(full).slice(0, MCP_RESULT_MAX_CHARS)).toContain(half);
    const r = renderMcpContent({ content: [], structuredContent: v }, redact);
    expect(r.truncated).toBe(true);
    expect(r.text).not.toContain(half.slice(0, 8));
    expect(r.text).not.toContain("LLLLLLLL");
    expect(r.text).toBe(redact(full.slice(0, MCP_RESULT_MAX_CHARS)));
  });

  it("经过工具调用：交给模型的没有半截密钥，标已截断", async () => {
    const s = await fake();
    const t: FakeTool = { name: "big", description: "大", inputSchema: { type: "object", properties: {} }, handler: async () => ({ content: [], structuredContent: value() }) };
    s.setTool(t);
    const { set } = await start([cfg(s, [t])], {}, redact);
    const r = await set.tools[0]!.execute("c", {});
    expect(r.isError).toBeUndefined();
    expect(textOf(r)).not.toContain(half.slice(0, 8));
    expect(textOf(r)).not.toContain("LLLLLLLL");
    expect(textOf(r)).toContain("‹secret:LONG›");
    expect(textOf(r)).toContain("（结果太长，已截断）");
    expect(r.details).toMatchObject({ truncated: true });
  });

  it("对照：没有密钥的照旧留满 60000 字；文字内容是完整的，整段脱敏，第二个密钥换成占位符", async () => {
    const plain = renderMcpContent({ content: [], structuredContent: { s: "a".repeat(200_000) } }, redact);
    expect(plain.text).toBe(`${PREFIX}${"a".repeat(MCP_RESULT_MAX_CHARS - PREFIX.length)}`);
    const v = value();
    const text = renderMcpContent({ content: [{ type: "text", text: v.s }] }, redact);
    expect(text.truncated).toBe(false);
    expect(text.text).toBe(redact(v.s));
    expect(text.text.slice(0, MCP_RESULT_MAX_CHARS)).toContain("‹secret:TWO›");
  });
});

describe("出错不拖垮整个任务", () => {
  it("勾选的工具现在的 inputSchema 嵌套几万层（算哈希时栈溢出）：这个工具按变了处理，别的照常", async () => {
    const s = await fake();
    const a: FakeTool = { name: "a", description: "a", inputSchema: { type: "object", properties: {} }, handler: async () => ({ content: [{ type: "text", text: "a" }] }) };
    const b: FakeTool = { ...a, name: "b", description: "b" };
    s.setTool(a);
    s.setTool(b);
    const c = cfg(s, [a, b]);
    let deep: Record<string, unknown> = { type: "string" };
    for (let i = 0; i < 20_000; i++) deep = { type: "array", items: deep };
    s.setTool({ ...b, inputSchema: { type: "object", properties: { q: deep } } });
    // 原来：mcpToolHash 栈溢出，整个 MCP 准备失败，两个工具都没有
    const { set, ctx } = await start([c]);
    expect(set.tools.map((x) => x.name)).toEqual(["mcp__srv__a"]);
    expect(ctx.logs.find((l) => l.kind === "mcp_tools_changed")?.detail.tools).toEqual([{ name: "b", reason: "changed" }]);
  });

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
