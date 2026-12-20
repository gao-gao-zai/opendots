// SPDX-License-Identifier: GPL-3.0-or-later
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ConfigField, Settings } from "@opendots/contracts";
import { guideAvailable, guideInput, readGuide } from "./guide.ts";
import { fingerprint, loadSource, matches, expected, digest } from "./source.ts";

const manual = loadSource(fileURLToPath(new URL("../../../../", import.meta.url)), "source");

describe("离线 Agent 手册", () => {
  it("核对四个章节、Settings 字段与示例", () => {
    expect(fingerprint(manual)).toBe(expected);
    expect(guideAvailable()).toBe(true);
    const body = manual.entries.find(e => e.id === "settings")!.body;
    for (const key of Object.keys(Settings.shape)) expect(body).toContain(key);
    for (const field of ConfigField.options) {
      expect(readGuide({ chapter: "settings", query: field })).toContain(field);
    }
    const pages = readGuide({ chapter: "settings", query: "info.maxPages" });
    expect(pages).toContain("fetch_url");
    expect(pages).toContain("MCP");
    const examples = [...body.matchAll(/\x60{3}json\s*([\s\S]*?)\x60{3}/g)];
    expect(examples.length).toBeGreaterThanOrEqual(5);
    for (const sample of examples) {
      const example = JSON.parse(sample[1]!);
      expect(Object.keys(example.patch)).toHaveLength(1);
      expect(Settings.parse(example.patch)).toMatchObject(example.patch);
    }
  });
  it("同版本号也不能混入过期配置、改写过的章节或缺页", () => {
    expect(matches({ ...manual, schema: digest("changed") })).toBe(false);
    const packaged = { ...manual, build: "a".repeat(40) };
    expect(matches(packaged, packaged.build)).toBe(true);
    expect(matches(packaged, "b".repeat(40))).toBe(false);
    expect(matches(manual, packaged.build)).toBe(false);
    const changed = structuredClone(manual);
    changed.entries[1]!.body = "unknown";
    expect(matches(changed)).toBe(false);
    changed.entries[1]!.digest = digest("unknown");
    expect(matches(changed)).toBe(false);
    expect(matches({ ...manual, entries: manual.entries.slice(1) })).toBe(false);
  });
  it("按需返回章节、字段和续读位置，路径和任意查询不用于读取文件", () => {
    expect(readGuide({})).toContain("runtime · 运行原理");
    expect(readGuide({ query: "排队" })).toContain("排队");
    expect(readGuide({ chapter: "settings", query: "maxConcurrentAgents" })).toContain("maxConcurrentAgents");
    const first = readGuide({ chapter: "objects" });
    expect(first.length).toBeLessThan(2700);
    const offset = Number(first.match(/offset=(\d+)/)?.[1]);
    expect(offset).toBeGreaterThan(0);
    expect(readGuide({ chapter: "objects", offset })).not.toEqual(first);
    expect(guideInput.safeParse({ chapter: "../.env" }).success).toBe(false);
    expect(guideInput.safeParse({ path: "/tmp" }).success).toBe(false);
    expect(readGuide({ query: "file:///etc/passwd" })).toContain("没有匹配内容");
  });
});
