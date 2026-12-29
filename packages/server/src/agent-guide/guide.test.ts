// SPDX-License-Identifier: GPL-3.0-or-later
import { dirname, posix, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AgentDraft, OBJECT_EDIT_VALUES, REFERENCE_FIELDS, BOT_MENU, CONFIG_FIELDS, configReceiptField, ConfigField, ConsolePermission, Settings, configTargetClarification, requestedConfigChange } from "@opendots/contracts";
import { configSkillPath, guideAvailable, guideInput, readGuide } from "./guide.ts";
import { configSkillFiles, fingerprint, loadSource, matches, expected, digest } from "./source.ts";

const manual = loadSource(fileURLToPath(new URL("../../../../", import.meta.url)), "source");

describe("离线 Agent 手册", () => {
  it("入口可按主题抵达源码及可移植包中的配置章节，示例均可直接作为草稿", () => {
    const file = configSkillPath(null)!;
    expect(readFileSync(file, "utf8").replaceAll("\r\n", "\n")).toBe(manual.skill);
    const files = configSkillFiles(manual);
    const skill = files.get("SKILL.md")!;
    const links = (body: string) => [...body.matchAll(/\[[^\]\n]+\]\(([^)#\n]+)(?:#([^)]+))?\)/g)];
    expect(links(skill)).toHaveLength(3);
    for (const [, target, anchor] of links(skill)) {
      const text = files.get(target!)!;
      expect(text.match(/^## .+$/gm)?.map(s => s.slice(3).toLowerCase().replaceAll(" ", "-"))).toContain(anchor);
    }
    for (const [path, text] of files) {
      for (const [, to] of links(text)) {
        if (to!.startsWith("https://")) continue;
        expect(files.has(posix.join(posix.dirname(path), to!)), path + " → " + to).toBe(true);
      }
    }
    for (const [, target] of links(manual.skill)) expect(readFileSync(resolve(dirname(file), target!), "utf8")).toBeTruthy();
    expect(matches({ ...manual, skill: manual.skill + "?" })).toBe(false);
    const settings = files.get("references/settings.md")!, objects = files.get("references/objects.md")!;
    for (const key of Object.keys(REFERENCE_FIELDS)) expect(settings).toContain("\x60" + key + "\x60");
    for (const key of Object.keys(OBJECT_EDIT_VALUES)) expect(objects).toContain("\x60" + key + "\x60");
    const examples = [...(settings + objects).matchAll(/\x60(\{"(?:platform|field)":.+?\})\x60/g)];
    expect(examples.length).toBeGreaterThanOrEqual(6);
    for (const [, body] of examples) expect(AgentDraft.safeParse(JSON.parse(body!)).success, body).toBe(true);
  });

  it("T50/T51 运行时手册能解释同名澄清、明确对象的示例与私网分权", () => {
    const query = "同名助手";
    const instructions = readGuide({ chapter: "settings", query });
    const ambiguous = "把开发助手的巡检改为半小时";
    const explicit = "把本单巡检间隔改为 30 分钟";
    expect(instructions).toContain(ambiguous);
    expect(instructions).toContain(explicit);
    expect(configTargetClarification(ambiguous)).toContain("请先确认");
    expect(requestedConfigChange(explicit)).toEqual({ field: "patrolIntervalMin", value: 30 });
    expect(readGuide({ chapter: "runtime", query: "只核对原回执" })).toContain("三分钟");
    const objects = manual.entries.find(e => e.id === "objects")!.body;
    for (const permission of ConsolePermission.options) expect(objects).toContain("`" + permission + "`");
  });

  it("C41 逐字段核对最近回执语法和跨端入口，契约或示例漂移不可继续代改", () => {
    for (const field of ConfigField.options) {
      expect(configReceiptField("查看" + field + "的最近回执")).toBe(field);
      expect(configReceiptField("核对" + CONFIG_FIELDS[field].label + "的最近回执。")).toBe(field);
      expect(configReceiptField("查看" + field + "的最近回执并恢复")).toBeUndefined();
      expect(requestedConfigChange("查看" + field + "的最近回执")).toBeNull();
    }
    const objects = manual.entries.find(x => x.id === "objects")!.body;
    for (const command of ["chat", "settings", "ask"] as const) {
      expect(BOT_MENU[command]).toBeTruthy();
      expect(objects).toContain("/" + command);
    }
    expect(matches({ ...manual, schema: digest(manual.schema + "talk") })).toBe(false);
  });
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
