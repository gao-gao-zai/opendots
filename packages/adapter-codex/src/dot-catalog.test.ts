// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 线程的模型目录（m5-spec 3.3、12.2）：去掉的字段、文件权限、版本变了重新生成；花费来源（2.15、3.11，V41）：
// account/read 只在提供方是内置的 openai 时调，超时、报错、读不出来都当 unknown_auth。临时目录，不碰 ~/.codex。
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectCodexCostSource, type CostSourceTimers } from "./cost-source.ts";
import { createDotCatalogs, dotCatalogPath, dotModelCatalog, parseBundledModels } from "./dot-catalog.ts";

const BUNDLED = {
  models: [
    { slug: "gpt-6", tool_mode: "code", multi_agent_version: 2, apply_patch_tool_type: "freeform", web_search_tool_type: "x", experimental_supported_tools: ["exec", "wait"], shell_type: "unified", supports_search_tool: true, context_window: 272_000 },
    { slug: "gpt-5.5", shell_type: "local", experimental_supported_tools: ["apply_patch"] },
    "不是对象",
  ],
};

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

describe("模型目录（m5-spec 3.3，V1、V1C）", () => {
  it("每个模型去掉 4 个工具字段，experimental_supported_tools 清空，shell_type disabled，supports_search_tool false；别的字段原样", () => {
    expect(dotModelCatalog(BUNDLED)).toEqual({
      models: [
        { slug: "gpt-6", experimental_supported_tools: [], shell_type: "disabled", supports_search_tool: false, context_window: 272_000 },
        { slug: "gpt-5.5", experimental_supported_tools: [], shell_type: "disabled", supports_search_tool: false },
      ],
    });
    expect(() => dotModelCatalog({ data: [] })).toThrow("没有 models 数组");
  });

  it("codex debug models 的输出前后有杂字也认；不是 JSON 抛错", () => {
    expect(parseBundledModels(`WARN something\n${JSON.stringify(BUNDLED)}\n`)).toEqual(BUNDLED);
    expect(() => parseBundledModels("no json here")).toThrow("不是 JSON");
  });

  it("存成 <数据目录>/dots/codex-catalog/<版本>.json（文件 0600、目录 0700）；同一版本不再生成，版本变了、文件坏了重新生成；同时要的只生成一次", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "odcatalog-"));
    dirs.push(dataDir);
    const calls: string[] = [];
    const catalogs = createDotCatalogs({
      dataDir,
      bundledModels: async (v) => {
        calls.push(v);
        return JSON.stringify(BUNDLED);
      },
    });
    const [a, b] = await Promise.all([catalogs.path("0.169.0"), catalogs.path("0.169.0")]);
    expect(a).toBe(join(dataDir, "dots", "codex-catalog", "0.169.0.json"));
    expect(b).toBe(a);
    expect(calls).toEqual(["0.169.0"]);
    // Windows does not expose POSIX permission bits; all cache/content checks still run.
    if (process.platform !== "win32") {
      expect((await stat(a)).mode & 0o777).toBe(0o600);
      expect((await stat(join(dataDir, "dots", "codex-catalog"))).mode & 0o777).toBe(0o700);
    }
    expect(JSON.parse(await readFile(a, "utf8"))).toEqual(dotModelCatalog(BUNDLED));
    await catalogs.path("0.169.0");
    expect(calls).toEqual(["0.169.0"]);
    await catalogs.path("0.170.0");
    expect(calls).toEqual(["0.169.0", "0.170.0"]);
    await writeFile(a, "{坏了");
    await catalogs.path("0.169.0");
    expect(calls).toEqual(["0.169.0", "0.170.0", "0.169.0"]);
    // 版本号里的怪字符换成下划线，不出目录。
    expect(dotCatalogPath(dataDir, "../x y")).toBe(join(dataDir, "dots", "codex-catalog", ".._x_y.json"));
  });

  it("一个模型也没有：不写文件，抛错", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "odcatalog-"));
    dirs.push(dataDir);
    const catalogs = createDotCatalogs({ dataDir, bundledModels: async () => JSON.stringify({ models: [] }) });
    await expect(catalogs.path("0.169.0")).rejects.toThrow("一个模型也没有");
    await expect(stat(dotCatalogPath(dataDir, "0.169.0"))).rejects.toThrow();
  });
});

describe("Codex 的花费来源（m5-spec 2.15、3.11，V41）", () => {
  function conn(reply: () => Promise<unknown>) {
    const asked: string[] = [];
    return {
      asked,
      conn: {
        request: ((method: string) => {
          asked.push(method);
          return reply();
        }) as never,
      },
    };
  }

  it("提供方不是内置的 openai：直接 unknown_auth，不调 account/read", async () => {
    const c = conn(async () => ({ account: { type: "chatgpt" } }));
    expect(await detectCodexCostSource(c.conn, "my-proxy")).toBe("unknown_auth");
    expect(c.asked).toEqual([]);
  });

  it("openai（或没写）：chatgpt 订阅 unmetered，apiKey token_estimate，null、报错、别的种类都当 unknown_auth", async () => {
    expect(await detectCodexCostSource(conn(async () => ({ account: { type: "chatgpt" } })).conn, null)).toBe("unmetered");
    expect(await detectCodexCostSource(conn(async () => ({ account: { type: "apiKey" } })).conn, "openai")).toBe("token_estimate");
    expect(await detectCodexCostSource(conn(async () => ({ account: null })).conn, "openai")).toBe("unknown_auth");
    expect(await detectCodexCostSource(conn(async () => Promise.reject(new Error("offline"))).conn, "openai")).toBe("unknown_auth");
    expect(await detectCodexCostSource(conn(async () => ({ account: { type: "enterprise" } })).conn, "")).toBe("unknown_auth");
  });

  it("account/read 超时（默认 10 秒）：unknown_auth", async () => {
    const pending: { fn: () => void; ms: number }[] = [];
    const timers = {
      setTimeout: ((fn: () => void, ms: number) => pending.push({ fn, ms })) as unknown as typeof setTimeout,
      clearTimeout: (() => {}) as unknown as typeof clearTimeout,
    } satisfies CostSourceTimers;
    const c = conn(() => new Promise(() => {}));
    const p = detectCodexCostSource(c.conn, "openai", { timers });
    await Promise.resolve();
    expect(pending.map((t) => t.ms)).toEqual([10_000]);
    pending[0]!.fn();
    expect(await p).toBe("unknown_auth");
    expect(c.asked).toEqual(["account/read"]);
  });
});
