// SPDX-License-Identifier: GPL-3.0-or-later
// I 块：网页上的窗口和压缩触发点和 DotRuntime 用的一样（m3-spec 7.1、9.1、9.2）。
// - HTTP 层不取密钥的 builtinContextWindow 和 DotRuntime 的算法（resolveDotModel 解析，windowOfModel，
//   解析不了是 0，runtime.ts 的 build / windowOf）对几种有代表性的 ModelRef 给出一样的窗口；
// - DotRuntime 自己实际用的窗口和触发点（跑真的 DotRuntime）在 dot/runtime-window.i.test.ts 里核对；
// - 触发点两边都用 compactionTriggerOf；
// - app.ts 换了 Dot 的模型解析（测试里的 faux）时，GET /dots 按它算窗口（contextWindowVia），和 DotRuntime 一样。
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Model } from "@earendil-works/pi-ai";
import { DEFAULT_SETTINGS, type Dot, type DotListItem, type ModelRef, type Settings } from "@opendots/contracts";
import { createOpenDots, type OpenDots } from "../app.ts";
import { createProcessManager } from "../process/index.ts";
import { resolveDotModel } from "../runtime/models.ts";
import { CUSTOM_MODEL_CONTEXT_WINDOW, builtinContextWindow, compactionTriggerOf, contextWindowVia } from "./memory-reads.ts";

const ref = (over: Partial<ModelRef>): ModelRef => ({ provider: "openai", modelId: "gpt-4o", reasoning: null, baseUrl: null, apiKeySecret: null, contextWindow: null, ...over });

const settings: Settings = {
  ...DEFAULT_SETTINGS,
  providers: [{ provider: "my-gateway", label: "我的网关", baseUrl: "http://127.0.0.1:9/v1", apiKeySecret: null }],
};

/** DotRuntime 的算法：resolveDotModel 解析（密钥随便给一个，不联网），windowOfModel，解析不了是 0。 */
async function runtimeWindow(r: ModelRef): Promise<number> {
  const deps = { vault: { reveal: () => "sk-test" }, settings: () => settings };
  return contextWindowVia((x) => resolveDotModel(x, deps))({ model: r } as Dot);
}

describe("HTTP 层的窗口和 DotRuntime 的一样", () => {
  const cases: [string, ModelRef][] = [
    ["模型配置里写了窗口（覆盖内置目录）", ref({ contextWindow: 32_000 })],
    ["模型配置里写了窗口（自定义接口）", ref({ provider: "local", modelId: "qwen", baseUrl: "http://127.0.0.1:9/v1", contextWindow: 8_000 })],
    ["内置目录里的模型", ref({ provider: "anthropic", modelId: "claude-sonnet-4-5" })],
    ["内置目录里的模型，另给了 baseUrl（窗口还是目录的）", ref({ provider: "openai", modelId: "gpt-4o", baseUrl: "http://127.0.0.1:9/v1" })],
    ["内置供应商、目录里没有的模型、给了 baseUrl", ref({ provider: "openai", modelId: "my-finetune", baseUrl: "http://127.0.0.1:9/v1" })],
    ["自定义的 OpenAI 兼容接口（模型配置里的 baseUrl）", ref({ provider: "ollama", modelId: "llama3", baseUrl: "http://127.0.0.1:11434/v1" })],
    ["设置里的供应商带 baseUrl", ref({ provider: "my-gateway", modelId: "anything" })],
    ["认不出的供应商、没有 baseUrl", ref({ provider: "nope", modelId: "x" })],
    ["内置供应商、目录里没有的模型、没有 baseUrl", ref({ provider: "openai", modelId: "no-such-model" })],
  ];

  it.each(cases)("%s", async (_name, r) => {
    const http = await builtinContextWindow(r, settings);
    expect(http).toBe(await runtimeWindow(r));
    // 网页上的触发点和 DotRuntime 的同一个函数、同一个窗口
    expect(compactionTriggerOf(settings.usage, http)).toBe(compactionTriggerOf(settings.usage, await runtimeWindow(r)));
  });

  it("几种情况的具体值", async () => {
    expect(await builtinContextWindow(ref({ contextWindow: 32_000 }), settings)).toBe(32_000);
    expect(await builtinContextWindow(ref({ provider: "anthropic", modelId: "claude-sonnet-4-5" }), settings)).toBeGreaterThan(0);
    expect(await builtinContextWindow(ref({ provider: "ollama", modelId: "llama3", baseUrl: "http://127.0.0.1:11434/v1" }), settings)).toBe(CUSTOM_MODEL_CONTEXT_WINDOW);
    expect(await builtinContextWindow(ref({ provider: "my-gateway", modelId: "anything" }), settings)).toBe(CUSTOM_MODEL_CONTEXT_WINDOW);
    expect(await builtinContextWindow(ref({ provider: "nope", modelId: "x" }), settings)).toBe(0);
    // 窗口为 0：触发点就是 warnAbsoluteTokens（m3-spec 7.1）
    expect(compactionTriggerOf(settings.usage, 0)).toBe(settings.usage.warnAbsoluteTokens);
  });

  it("contextWindowVia：模型配置里的优先，解析出错是 0（和 runtime.ts 的 windowOf 一样）", async () => {
    const resolve = vi.fn(async () => ({ model: { contextWindow: 64_000 } }));
    expect(await contextWindowVia(resolve)({ model: ref({ contextWindow: 9_000 }) } as Dot)).toBe(9_000);
    expect(resolve).not.toHaveBeenCalled();
    expect(await contextWindowVia(resolve)({ model: ref({}) } as Dot)).toBe(64_000);
    expect(await contextWindowVia(async () => Promise.reject(new Error("坏了")))({ model: ref({}) } as Dot)).toBe(0);
    expect(await contextWindowVia(async () => ({ model: {} }))({ model: ref({}) } as Dot)).toBe(0);
  });
});

// ---------------- app.ts 的接线：faux 模型的窗口经 GET /dots 带出来 ----------------

const QUIET = { info() {}, warn() {}, error() {} };
let app: OpenDots | null = null;
const dirs: string[] = [];
afterEach(async () => {
  await app?.stop();
  app = null;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fauxModel(contextWindow: number): Model<any> {
  return {
    id: "faux-window",
    name: "faux-window",
    api: "openai-completions",
    provider: "faux",
    baseUrl: "http://127.0.0.1:9/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: 1_000,
  } as unknown as Model<any>;
}

function call(a: OpenDots, method: string, path: string, cookie?: string): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
  const port = a.http!.port;
  const headers: Record<string, string> = { Host: `127.0.0.1:${port}` };
  if (cookie) headers.Cookie = cookie;
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("app.ts：换了 Dot 的模型解析时，GET /dots 的窗口和触发点按它算", () => {
  it("faux 模型的窗口（内置目录里没有它）", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "od-ctxwin-")));
    dirs.push(root);
    const windows: Record<string, number> = { "faux-window": 50_000, "faux-nowindow": 0 };
    const a = createOpenDots({
      dataDir: join(root, "data"),
      masterKeyFile: join(root, "keys", "master.key"),
      port: 0,
      hostEnv: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(root, "home"), USERPROFILE: join(root, "home") },
      logger: QUIET,
      watchdog: false,
      createDriver: () => ({}) as never,
      processManager: (deps) => createProcessManager({ ...deps, linux: { force: "pgroup" } }),
      dot: {
        resolveModel: async (r) => ({ model: { ...fauxModel(windows[r.modelId] ?? 0), id: r.modelId } }),
        // 不会真的发请求（没有投递）；万一发了，直接报错
        streamSimple: (() => {
          throw new Error("不该发请求");
        }) as never,
      },
    });
    app = a;
    await a.start();
    const made: Record<string, string> = {};
    for (const modelId of ["faux-window", "faux-nowindow"]) {
      const out = await a.run("user", {
        type: "dot.create",
        payload: { name: modelId, charter: "测试窗口", model: { provider: "faux", modelId }, projectIds: [] },
      });
      expect(out.status, JSON.stringify(out)).toBe("accepted");
      made[modelId] = (out as { result: { dotId: string } }).result.dotId;
    }
    // dot.create acknowledges registration before the runtime has committed
    // the initial sessions. Subscribe first, then account for earlier commits.
    const pending = () => Object.values(made).filter(id => !a.store.get("dots", id)?.currentSessionId);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error("等待首个会话超时：" + pending().join(", ")));
      }, 20_000);
      function check() {
        if (pending().length) return;
        clearTimeout(timer);
        off();
        resolve();
      }
      const off = a.bus.subscribe(check);
      check();
    });
    for (const id of Object.values(made)) expect(a.store.get("dots", id)?.currentSessionId).toBeTruthy();
    const link = new URL(a.pairing!.issue());
    const paired = await call(a, "GET", link.pathname + link.search);
    const cookie = String((paired.headers["set-cookie"] as string[])[0]).split(";")[0]!;
    const res = await call(a, "GET", "/api/v1/dots", cookie);
    expect(res.status).toBe(200);
    const items = (JSON.parse(res.body) as { items: DotListItem[] }).items;
    const usage = a.store.settings().usage;
    const withWindow = items.find((d) => d.id === made["faux-window"])!;
    expect(withWindow.contextWindow).toBe(50_000);
    expect(withWindow.compactionTrigger).toBe(compactionTriggerOf(usage, 50_000));
    const noWindow = items.find((d) => d.id === made["faux-nowindow"])!;
    expect(noWindow.contextWindow).toBe(0);
    expect(noWindow.compactionTrigger).toBe(usage.warnAbsoluteTokens);
  });
});
