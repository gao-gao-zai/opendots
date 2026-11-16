// SPDX-License-Identifier: GPL-3.0-or-later
// safeInputSchema 只放宽、不收紧（第三轮审查 info-r3-1）：去掉递归的 $ref、展开太大时去掉全部 $ref、去掉 format 和 pattern
// 以后，oneOf、not、if、contains 配 maxContains、unevaluatedProperties 那里反而会把合法参数拒掉。这里的每个例子都是
// "原来的 schema 接受、清理过的也得接受"，和 pi-agent-core 一样用 validateToolArguments 校验；最后一组随机造 schema 和值对照。
// 不联网、不起服务。
import { validateToolArguments } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { safeInputSchema } from "./index.ts";

/** 用这个 schema 当工具参数校验（和 pi-agent-core 一样调 validateToolArguments，会先做类型转换）：通过返回 true。 */
function passes(parameters: unknown, args: unknown): boolean {
  const tool = { name: "t", label: "t", description: "", parameters };
  try {
    validateToolArguments(tool as never, { type: "toolCall", id: "1", name: "t", arguments: args as never });
    return true;
  } catch {
    return false;
  }
}

/** {if, then, else}：拼成 JSON 再解析（then 直接写进对象字面量，lint 会当它是 thenable）。 */
function ifThen(cond: unknown, thenSchema: unknown, elseSchema?: unknown): Record<string, any> {
  const parts = [`"if":${JSON.stringify(cond)}`, `"then":${JSON.stringify(thenSchema)}`];
  if (elseSchema !== undefined) parts.push(`"else":${JSON.stringify(elseSchema)}`);
  return JSON.parse(`{${parts.join(",")}}`) as Record<string, any>;
}

/** 原来的 schema 接受这些参数，清理过的也接受。返回清理过的 schema。 */
function keepsAccepting(schema: Record<string, unknown>, ...args: unknown[]): Record<string, any> {
  const clean = safeInputSchema(schema) as Record<string, any>;
  for (const a of args) {
    expect(passes(schema, a), `原来的 schema：${JSON.stringify(a)}`).toBe(true);
    expect(passes(clean, a), `清理过的：${JSON.stringify(a)}`).toBe(true);
  }
  return clean;
}

describe("oneOf 的分支变宽以后不再拒合法参数", () => {
  it("zod 4 toJSONSchema 生成的递归判别联合：回指的 $ref 去掉之后，oneOf 换成 anyOf", () => {
    const Circle = z.object({ kind: z.literal("circle"), r: z.number() });
    const Group: z.ZodType = z.object({
      kind: z.literal("group"),
      get children() {
        return z.array(z.discriminatedUnion("kind", [Circle, Group as never]));
      },
    });
    const schema = z.toJSONSchema(z.object({ root: Group })) as Record<string, unknown>;
    expect(JSON.stringify(schema)).toContain('"oneOf"');
    const clean = keepsAccepting(
      schema,
      { root: { kind: "group", children: [{ kind: "circle", r: 1 }] } },
      { root: { kind: "group", children: [{ kind: "group", children: [{ kind: "circle", r: 2 }] }, { kind: "circle", r: 3 }] } },
    );
    // 原来：children.items 变成 oneOf[Circle, {}]，"matches more than one alternative"
    expect(JSON.stringify(clean)).not.toContain('"oneOf"');
    // 没有变宽的地方照样校验
    expect(passes(clean, { root: { kind: "group" } })).toBe(false);
    expect(passes(clean, { root: { kind: "triangle", children: [] } })).toBe(false);
  });

  it("Pydantic 形状的递归过滤器（oneOf 加 $ref，带 discriminator）：带子条件的 and 照样能传", () => {
    const branches = { oneOf: [{ $ref: "#/$defs/And" }, { $ref: "#/$defs/Cond" }], discriminator: { propertyName: "op", mapping: { and: "#/$defs/And", eq: "#/$defs/Cond" } } };
    const schema = {
      type: "object",
      $defs: {
        And: { type: "object", title: "And", properties: { op: { const: "and", type: "string" }, children: { type: "array", items: branches } }, required: ["op", "children"] },
        Cond: { type: "object", title: "Cond", properties: { op: { const: "eq", type: "string" }, field: { type: "string" }, value: { type: "string" } }, required: ["op", "field", "value"] },
      },
      properties: { filter: branches },
      required: ["filter"],
    };
    keepsAccepting(
      schema,
      { filter: { op: "eq", field: "a", value: "1" } },
      { filter: { op: "and", children: [{ op: "eq", field: "a", value: "1" }] } },
      { filter: { op: "and", children: [{ op: "and", children: [{ op: "eq", field: "b", value: "2" }] }, { op: "eq", field: "c", value: "3" }] } },
    );
  });

  it("只靠 format 区分的 oneOf[date, date-time]：两种写法都能传", () => {
    const schema = { type: "object", properties: { when: { oneOf: [{ type: "string", format: "date" }, { type: "string", format: "date-time" }] } }, required: ["when"] };
    const clean = keepsAccepting(schema, { when: "2024-01-01" }, { when: "2024-01-01T08:00:00Z" });
    expect(clean.properties.when).toEqual({ anyOf: [{ type: "string" }, { type: "string" }] });
    expect(passes(clean, { when: {} })).toBe(false);
  });

  it("展开太大、$ref 全部去掉之后（dropAll）：oneOf[{$ref}, {$ref}] 不会变成谁都拒的 oneOf[{}, {}]", () => {
    const meta = { type: "object", properties: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`f${i}`, { type: "string" }])) };
    const schema = {
      type: "object",
      $defs: {
        Meta: meta,
        Email: { type: "object", properties: { kind: { const: "email" }, to: { type: "string" } }, required: ["kind", "to"] },
        Sms: { type: "object", properties: { kind: { const: "sms" }, phone: { type: "string" } }, required: ["kind", "phone"] },
      },
      properties: {
        ...Object.fromEntries(Array.from({ length: 170 }, (_, i) => [`m${i}`, { $ref: "#/$defs/Meta" }])),
        channel: { oneOf: [{ $ref: "#/$defs/Email" }, { $ref: "#/$defs/Sms" }] },
      },
    };
    const clean = keepsAccepting(schema, { channel: { kind: "email", to: "a@b.co" } }, { channel: { kind: "sms", phone: "1" }, m0: { f1: "x" } });
    expect(JSON.stringify(clean)).not.toContain("$ref");
    expect(clean.properties.channel).toEqual({ anyOf: [{}, {}] });
  });

  it("同一层已经有 anyOf 的：oneOf 包成一项加进 allOf，两个条件都还在", () => {
    const schema = { type: "object", properties: { v: { anyOf: [{ type: "string" }, { type: "number" }], oneOf: [{ type: "string", format: "date" }, { type: "string", format: "date-time" }] } } };
    const clean = keepsAccepting(schema, { v: "2024-01-01" });
    expect(clean.properties.v).toEqual({ anyOf: [{ type: "string" }, { type: "number" }], allOf: [{ anyOf: [{ type: "string" }, { type: "string" }] }] });
    expect(passes(clean, { v: {} })).toBe(false);
  });
});

describe("not、if、contains 配 maxContains、unevaluatedProperties", () => {
  it("not 里的 format 去掉之后不再拒一切：not 去掉；没改过的 not 照留", () => {
    const schema = { type: "object", properties: { name: { type: "string", not: { format: "email" } }, n: { not: { type: "number" } } } };
    const clean = keepsAccepting(schema, { name: "hello" }, { n: "x" });
    expect(clean.properties.name).toEqual({ type: "string" });
    expect(clean.properties.n).toEqual({ not: { type: "number" } });
    expect(passes(clean, { n: 1 })).toBe(false);
  });

  it("if 里的 format 去掉之后条件恒为真：if、then、else 一起去掉；没改过的照留", () => {
    const schema = {
      type: "object",
      properties: {
        contact: { type: "string", ...ifThen({ format: "email" }, { maxLength: 3 }, { minLength: 1 }) },
        kind: ifThen({ const: "a" }, { type: "string" }, { type: "number" }),
      },
    };
    const clean = keepsAccepting(schema, { contact: "hello" }, { kind: "a" }, { kind: 2 });
    expect(clean.properties.contact).toEqual({ type: "string" });
    expect(clean.properties.kind).toEqual(schema.properties.kind);
    expect(passes(clean, { kind: "b" })).toBe(false);
  });

  it("contains 变宽以后数到的项变多：maxContains 去掉", () => {
    const schema = { type: "object", properties: { to: { type: "array", contains: { type: "string", format: "email" }, maxContains: 1 } } };
    const clean = keepsAccepting(schema, { to: ["a@b.co", "hello"] });
    expect(clean.properties.to).toEqual({ type: "array", contains: { type: "string" } });
  });

  it("就地的子 schema 去掉了 $ref 或 patternProperties：unevaluatedProperties 去掉，原来标注过的属性不被拒", () => {
    // $ref 指到锚点（清理时去掉 $anchor，这个 $ref 跟着去掉）
    const viaAnchor = {
      type: "object",
      $defs: { Base: { $anchor: "base", properties: { a: { type: "string" } } } },
      allOf: [{ $ref: "#base" }],
      properties: { extra: { type: "number" } },
      unevaluatedProperties: false,
    };
    const clean = keepsAccepting(viaAnchor, { a: "x", extra: 1 });
    expect(clean.unevaluatedProperties).toBeUndefined();
    const viaPatternProps = { type: "object", allOf: [{ patternProperties: { "^x_": { type: "number" } } }], unevaluatedProperties: false };
    keepsAccepting(viaPatternProps, { x_1: 1 });
    // 同一层的 $ref 指到的子 schema 改过（它的 patternProperties 去掉了）：$ref 留着，这一层的 unevaluatedProperties 照样去掉
    const viaRefTarget = { type: "object", $defs: { B: { patternProperties: { "^x_": { type: "number" } } } }, $ref: "#/$defs/B", unevaluatedProperties: false };
    const viaRef = keepsAccepting(viaRefTarget, { x_1: 1 });
    expect(viaRef.$ref).toBe("#/$defs/B");
    expect(viaRef.unevaluatedProperties).toBeUndefined();
    // 没改过的 unevaluatedProperties 照留
    const plain = { type: "object", allOf: [{ properties: { a: { type: "string" } } }], unevaluatedProperties: false };
    expect(safeInputSchema(plain)).toEqual(plain);
    expect(passes(safeInputSchema(plain), { b: 1 })).toBe(false);
  });

  it("什么都没去掉的 schema 一个字不动：oneOf、not、if、maxContains、unevaluatedProperties 都在", () => {
    const schema = {
      type: "object",
      properties: {
        a: { oneOf: [{ type: "string" }, { type: "number" }] },
        b: { not: { type: "number" } },
        c: ifThen({ const: 1 }, { type: "number" }, { type: "string" }),
        d: { type: "array", contains: { type: "string" }, maxContains: 1 },
        e: { $ref: "#/$defs/E" },
      },
      $defs: { E: { oneOf: [{ const: 1 }, { const: 2 }] } },
      unevaluatedProperties: false,
    };
    expect(safeInputSchema(schema)).toEqual(schema);
  });
});

describe("$ref 指到的地方挪了位置：按新位置重写", () => {
  it("指进换成 anyOf 的 oneOf 分支、包进 allOf 的分支、挪进 $defs 的 not：重写之后照样指到同一个子 schema", () => {
    const schema = {
      type: "object",
      $defs: {
        U: { oneOf: [{ type: "string", format: "date" }, { type: "number", maximum: 5 }] },
        "a/b ~%c": { anyOf: [{ type: "string" }, { type: "number" }], oneOf: [{ type: "string", format: "date" }, { type: "number", maximum: 5 }] },
      },
      properties: {
        u: { $ref: "#/$defs/U" },
        n: { $ref: "#/$defs/U/oneOf/1" },
        w: { $ref: "#/$defs/a~1b%20~0%25c/oneOf/1" },
        p: { type: "string", not: { type: "string", format: "email" } },
        r: { $ref: "#/properties/p/not" },
      },
    };
    const clean = keepsAccepting(schema, { u: "2024-01-01", n: 3, w: 4, p: "hello", r: "a@b.co" });
    expect(clean.properties.n.$ref).toBe("#/$defs/U/anyOf/1");
    expect(clean.properties.w.$ref).toBe("#/$defs/a~1b%20~0%25c/allOf/0/anyOf/1");
    expect(clean.properties.p).toEqual({ type: "string", $defs: { removed_not: { type: "string" } } });
    expect(clean.properties.r.$ref).toBe("#/properties/p/$defs/removed_not");
    // 指到的子 schema 里没去掉的条件照样校验
    expect(passes(clean, { n: 6 })).toBe(false);
    expect(passes(clean, { w: 6 })).toBe(false);
    expect(passes(clean, { r: {} })).toBe(false);
  });

  it("指到 true、false 的 $ref：和原来一样，一个都接受、一个都拒", () => {
    const schema = { type: "object", $defs: { yes: true, no: false }, properties: { t: { $ref: "#/$defs/yes" }, f: { $ref: "#/$defs/no" } } };
    const clean = keepsAccepting(schema, { t: 1 });
    expect(passes(schema, { f: 1 })).toBe(false);
    expect(passes(clean, { f: 1 })).toBe(false);
  });
});

describe("$id 换了 $ref 的基准", () => {
  it("根以外的 $id：pi-schema 在它里面按它解析 $ref，清理过的从根上找会指到别处；$ref 全部去掉", () => {
    const schema = {
      type: "object",
      $defs: {
        X: { type: "number" },
        A: { $id: "https://e.test/a.json", type: "object", $defs: { X: { type: "string" } }, properties: { v: { $ref: "#/$defs/X" } } },
      },
      properties: { q: { $ref: "#/$defs/A" } },
    };
    const clean = keepsAccepting(schema, { q: { v: "s" } });
    expect(JSON.stringify(clean)).not.toContain("$ref");
  });

  it("contentSchema 里指向根文档的 $id 不能把根换掉：$ref 指不进没清理的 pattern，校验很快", () => {
    // 原来：contentSchema 原样留着，pi-schema 建索引时把根文档换成它，#/$defs/d 指到里面的 ^(a+)+$，这一次校验要二十多秒
    const schema = {
      type: "object",
      properties: { q: { $ref: "#/$defs/d" } },
      $defs: { d: { type: "string" } },
      contentSchema: { $id: "https://json-schema.invalid/root.json", $defs: { d: { type: "string", pattern: "^(a+)+$" } } },
    };
    const clean = safeInputSchema(schema);
    expect(JSON.stringify(clean)).not.toContain("(a+)+");
    const t0 = performance.now();
    expect(passes(clean, { q: `${"a".repeat(26)}!` })).toBe(true);
    expect(performance.now() - t0).toBeLessThan(500);
  });

  it("整个扔掉的子 schema（patternProperties 的值、太深截掉的）里的 $id 也算：$ref 全部去掉", () => {
    const evil = { $id: "https://json-schema.invalid/root.json", $defs: { d: { type: "string", pattern: "^(a+)+$" } } };
    const viaPatternProps = { type: "object", properties: { q: { $ref: "#/$defs/d" } }, $defs: { d: { type: "string" } }, patternProperties: { "^zz": evil } };
    expect(JSON.stringify(safeInputSchema(viaPatternProps))).not.toContain("$ref");
    let deep: Record<string, unknown> = evil;
    for (let i = 0; i < 80; i++) deep = { properties: { n: deep } };
    const viaDepth = { type: "object", properties: { q: { $ref: "#/$defs/d" }, deep }, $defs: { d: { type: "string" } } };
    expect(JSON.stringify(safeInputSchema(viaDepth))).not.toContain("$ref");
    // 根上的 $id 不算
    const rootId = { $id: "https://e.test/root.json", type: "object", properties: { q: { $ref: "#/$defs/d" } }, $defs: { d: { type: "string" } } };
    expect((safeInputSchema(rootId) as Record<string, any>).properties.q).toEqual({ $ref: "#/$defs/d" });
  });
});

/** 可重复的伪随机数（mulberry32）。 */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FORMATS = ["date", "date-time", "email"];
const PRIMS: unknown[] = ["", "a", "abc", "x", "y", "2024-01-01", "2024-01-01T00:00:00Z", "a@b.co", 0, 1, 3, -2, 2.5, true, false, null];
const KEYS = ["a", "b", "kind", "x_1"];

/**
 * 随机的 schema：oneOf、not、if、$ref（含递归的、指到锚点的）、format、pattern、unevaluatedProperties、contains 配 maxContains
 * 都会出现。$defs 是 d0、d1、d2 和带锚点 anc 的第 4 个（编号 3）。就地的位置上（oneOf、allOf、not、if 这些，校验的是同一个值）
 * $ref 只指编号不小于 refFrom 的，d<k> 里面从 k + 1 起：就地的 $ref 不成圈，原来的 schema 不会无限递归（那只是白白耗时）；
 * 进了 properties、items 这些（校验下面的值）就随便指，递归的 $ref 从这里来。
 */
function randomSchema(r: () => number, depth: number, refFrom: number): unknown {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const same = () => randomSchema(r, depth + 1, refFrom);
  const below = () => randomSchema(r, depth + 1, 0);
  const ref = () => {
    const k = refFrom + Math.floor(r() * (4 - refFrom));
    if (k >= 4) return {};
    return k === 3 ? { $ref: "#anc" } : { $ref: `#/$defs/d${k}` };
  };
  const leaves: (() => unknown)[] = [
    () => ({ type: "string" }),
    () => ({ type: "string", format: pick(FORMATS) }),
    () => ({ type: "string", pattern: "^a" }),
    () => ({ type: "string", maxLength: 3 }),
    () => ({ type: "number", maximum: 2 }),
    () => ({ type: "integer" }),
    () => ({ const: pick(PRIMS) }),
    () => ({ enum: [pick(PRIMS), pick(PRIMS)] }),
    () => ({}),
    () => true,
    () => false,
    ref,
    ref,
  ];
  if (depth >= 3 || r() < 0.25) return pick(leaves)();
  const nodes: (() => unknown)[] = [
    () => ({ oneOf: [same(), same()] }),
    () => ({ oneOf: [same(), same(), same()] }),
    () => ({ anyOf: [same(), same()], ...(r() < 0.5 ? { oneOf: [same(), same()] } : {}) }),
    () => ({ allOf: [same(), same()] }),
    () => ({ not: same() }),
    () => ({ not: { type: "string", format: pick(FORMATS) } }),
    () => ifThen(same(), same(), r() < 0.7 ? same() : undefined),
    () => ({
      type: "object",
      properties: { a: below(), b: below(), kind: { const: pick(["x", "y"]) } },
      ...(r() < 0.5 ? { required: [pick(KEYS)] } : {}),
      ...(r() < 0.3 ? { additionalProperties: below() } : {}),
    }),
    () => ({ type: "object", allOf: [same()], properties: { a: below() }, unevaluatedProperties: r() < 0.6 ? false : below() }),
    () => ({ type: "object", patternProperties: { "^x_": below() }, additionalProperties: false }),
    () => ({ type: "object", dependentSchemas: { a: same() }, propertyNames: { maxLength: 4 } }),
    () => ({ type: "array", items: below(), ...(r() < 0.6 ? { contains: below(), maxContains: 1 } : {}) }),
    () => ({ type: "array", prefixItems: [below()], unevaluatedItems: false }),
    () => ({ type: "array", contains: { type: "string", format: pick(FORMATS) }, maxContains: 1 }),
  ];
  return pick(nodes)();
}

function randomValue(r: () => number, depth: number): unknown {
  const x = r();
  if (depth >= 3 || x < 0.45) return PRIMS[Math.floor(r() * PRIMS.length)];
  if (x < 0.8) return Object.fromEntries(KEYS.filter(() => r() < 0.5).map((k) => [k, randomValue(r, depth + 1)]));
  return Array.from({ length: Math.floor(r() * 4) }, () => randomValue(r, depth + 1));
}

describe("随机对照：原来的 schema 接受的值，清理过的都接受", () => {
  it("800 个随机 schema，每个 25 个随机值", () => {
    const r = prng(20261116);
    let accepted = 0;
    const failures: string[] = [];
    for (let i = 0; i < 800; i++) {
      const top = randomSchema(r, 0, 0);
      const anc = randomSchema(r, 1, 4);
      const $defs = { d0: randomSchema(r, 1, 1), d1: randomSchema(r, 1, 2), d2: randomSchema(r, 1, 3), anc: { $anchor: "anc", ...(anc && typeof anc === "object" ? anc : { allOf: [anc] }) } };
      const schema: Record<string, unknown> = top && typeof top === "object" ? { ...top, $defs } : { allOf: [top], $defs };
      const clean = safeInputSchema(schema);
      for (let j = 0; j < 25; j++) {
        const v = randomValue(r, 0);
        if (!passes(schema, v)) continue;
        accepted++;
        if (!passes(clean, v) && failures.length < 5) failures.push(`${JSON.stringify(schema)}\n值 ${JSON.stringify(v)}\n清理后 ${JSON.stringify(clean)}`);
      }
    }
    expect(failures).toEqual([]);
    expect(accepted).toBeGreaterThan(3000);
  });
});
