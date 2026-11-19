// SPDX-License-Identifier: GPL-3.0-or-later
// Codex 当 Dot 的大脑的接线（dot/codex-brain.ts，m5-spec 3.3）：dotToolCheck 什么时候跑、结果怎么存、开线程前怎么取，
// 模型目录在哪儿生成。核对本身（runCodexDotToolCheck）和 `codex debug models` 换成假的：不起进程、不调模型、不碰 ~/.codex。
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CODEX_RUNTIME_ID, type DotToolCheck } from "@opendots/contracts";
import type { CodexDotCheckOptions } from "../runtimes/codex-dot-check.ts";
import type { BlockDeps } from "../wiring.ts";
import { CodexDotToolChecker, createCodexDotBrain } from "./codex-brain.ts";
import { CoreHost, codexReady } from "./testing/core-host.ts";

const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const BUNDLED = JSON.stringify({ models: [{ slug: "gpt-5.5", shell_type: "local", tool_mode: "x", experimental_supported_tools: ["apply_patch"] }] });

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function setup() {
  const host = new CoreHost();
  codexReady(host);
  const dataDir = await mkdtemp(join(tmpdir(), "odcodexbrain-"));
  dirs.push(dataDir);
  const runs: CodexDotCheckOptions[] = [];
  let release: (() => void) | null = null;
  let hold = false;
  const result = (o: CodexDotCheckOptions, ok = true): DotToolCheck => ({
    version: o.version,
    model: o.model ?? "gpt-5.5",
    configFingerprint: "sha256:new",
    ok,
    visibleTools: ["mcp__opendots_dot/capabilities"],
    message: null,
    checkedAt: host.clock.now(),
  });
  const bundled: string[] = [];
  const deps = {
    store: host.store,
    bus: host,
    clock: host.clock,
    ids: host.ids,
    logger: quiet,
    settings: () => host.store.settings(),
    paths: { dataDir, tmpDir: join(dataDir, "tmp") },
    platform: "linux",
    processes: { spawn: async () => Promise.reject(new Error("测试里不起进程")), terminate: async () => {} },
    hostEnv: {},
  } as unknown as BlockDeps;
  const brain = createCodexDotBrain(deps, {
    runToolCheck: async (o) => {
      runs.push(o);
      if (hold) await new Promise<void>((r) => (release = r));
      return result(o);
    },
    bundledModels: async (v) => {
      bundled.push(v);
      return BUNDLED;
    },
  })!;
  const rt = () => host.store.get("agentRuntimes", CODEX_RUNTIME_ID)!;
  const checker = new CodexDotToolChecker({
    ...(deps as unknown as ConstructorParameters<typeof CodexDotToolChecker>[0]),
    processes: deps.processes,
    codexBinary: () => "codex",
    codexHome: () => join(dataDir, "codex-home"),
    baseEnv: {},
    windowsSandbox: () => null,
    modelCatalog: async (v) => `/catalog/${v}.json`,
    run: async (o) => {
      runs.push(o);
      if (hold) await new Promise<void>((r) => (release = r));
      return result(o);
    },
  });
  return {
    host,
    checker,
    dataDir,
    brain,
    runs,
    bundled,
    rt,
    hold: () => {
      hold = true;
    },
    release: () => release?.(),
  };
}

const settle = () => new Promise<void>((r) => setTimeout(r, 10));

describe("createCodexDotBrain", () => {
  it("是 Codex 的 Dot 驱动，带 runtimeChanged、stop 钩子", async () => {
    const t = await setup();
    expect(t.brain.kind).toBe("codex");
    expect(t.brain.capabilities).toMatchObject({ steerWhileToolRunning: true, reseedVia: "next_input" });
    expect(typeof t.brain.runtimeChanged).toBe("function");
    expect(typeof t.brain.stop).toBe("function");
  });

  it("条目探测后存着的核对不是这个版本的：生成模型目录、跑一次核对，结果连同条目现在的状态提交；同一版本不再跑", async () => {
    const t = await setup();
    // 探测把状态整份换掉了（没有 dotToolCheck）。
    t.host.run("runtime", { type: "runtime.probe_result", payload: { runtimeId: CODEX_RUNTIME_ID, status: { state: "ready", version: "0.170.0", models: ["gpt-5.5"] } } } as never);
    expect(t.rt().status.dotToolCheck ?? null).toBeNull();
    t.brain.runtimeChanged!(t.rt());
    await settle();
    expect(t.runs).toHaveLength(1);
    const catalog = join(t.dataDir, "dots", "codex-catalog", "0.170.0.json");
    expect(t.runs[0]).toMatchObject({ version: "0.170.0", model: null, modelCatalogJson: catalog, tmpRoot: join(t.dataDir, "tmp"), toolTimeoutSec: 120 });
    expect((await stat(catalog)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(catalog, "utf8"))).toEqual({ models: [{ slug: "gpt-5.5", shell_type: "disabled", experimental_supported_tools: [], supports_search_tool: false }] });
    const st = t.rt().status;
    expect(st).toMatchObject({ state: "ready", version: "0.170.0", models: ["gpt-5.5"], dotToolCheck: { version: "0.170.0", ok: true, configFingerprint: "sha256:new" } });
    // 提交引起的 runtime.updated 再转过来：同一版本，不再跑。
    t.brain.runtimeChanged!(t.rt());
    await settle();
    expect(t.runs).toHaveLength(1);
    expect(t.bundled).toEqual(["0.170.0"]);
  });

  it("停用的、没就绪的、版本不知道的、别的条目：不跑", async () => {
    const t = await setup();
    const base = t.rt();
    t.brain.runtimeChanged!({ ...base, enabled: false, status: { ...base.status, dotToolCheck: null } });
    t.brain.runtimeChanged!({ ...base, status: { ...base.status, state: "missing", dotToolCheck: null } });
    t.brain.runtimeChanged!({ ...base, status: { ...base.status, version: null, dotToolCheck: null } });
    t.brain.runtimeChanged!({ ...base, id: "rt:other", status: { ...base.status, dotToolCheck: null } });
    await settle();
    expect(t.runs).toHaveLength(0);
  });

  it("开线程前（ensure）：存着的版本、模型、指纹都对得上就直接用；对不上、force 就重跑，同时要的只跑一次", async () => {
    const t = await setup();
    // codexReady 存的：0.169.0、gpt-5.5、sha256:x。
    const stored = await t.checker.ensure({ version: "0.169.0", model: "gpt-5.5", fingerprint: "sha256:x", force: false });
    expect(stored.configFingerprint).toBe("sha256:x");
    expect(t.runs).toHaveLength(0);
    t.hold();
    const a = t.checker.ensure({ version: "0.169.0", model: "gpt-5.5", fingerprint: "sha256:changed", force: false });
    const b = t.checker.ensure({ version: "0.169.0", model: "gpt-5.5", fingerprint: "sha256:x", force: true });
    await settle();
    expect(t.runs).toHaveLength(1);
    expect(t.runs[0]).toMatchObject({ version: "0.169.0", model: "gpt-5.5", codexHome: join(t.dataDir, "codex-home"), modelCatalogJson: "/catalog/0.169.0.json" });
    t.release();
    expect((await a).configFingerprint).toBe("sha256:new");
    expect(await b).toEqual(await a);
    expect(t.rt().status.dotToolCheck).toMatchObject({ configFingerprint: "sha256:new" });
    // 换了模型：另跑一次。
    const c = t.checker.ensure({ version: "0.169.0", model: "gpt-6", fingerprint: "sha256:new", force: false });
    await settle();
    t.release();
    await c;
    expect(t.runs.map((r) => r.model)).toEqual(["gpt-5.5", "gpt-6"]);
  });

  it("关闭后不再跑核对", async () => {
    const t = await setup();
    await t.brain.stop!();
    const base = t.rt();
    t.brain.runtimeChanged!({ ...base, status: { ...base.status, version: "0.171.0", dotToolCheck: null } });
    await settle();
    expect(t.runs).toHaveLength(0);
  });
});
