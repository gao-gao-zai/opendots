// SPDX-License-Identifier: GPL-3.0-or-later
// Codex 当 Dot 的大脑的接线（dot/codex-brain.ts，m5-spec 3.3）：dotToolCheck 什么时候跑、结果怎么存、开线程前怎么取，
// 模型目录在哪儿生成。核对本身（runCodexDotToolCheck）和 `codex debug models` 换成假的：不起进程、不调模型、不碰 ~/.codex。
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CODEX_RUNTIME_ID, type DotToolCheck, type ManagedChild, type ProcessManager, type SpawnSpec } from "@opendots/contracts";
import type { CodexDotCheckOptions } from "../runtimes/codex-dot-check.ts";
import type { BlockDeps } from "../wiring.ts";
import { CodexDotToolChecker, createCodexDotBrain } from "./codex-brain.ts";
import { BrainCheckUnavailable } from "./brain-hooks.ts";
import { CODEX_BRAIN, CoreHost, codexReady, createCodexDot } from "./testing/core-host.ts";

const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const BUNDLED = JSON.stringify({ models: [{ slug: "gpt-5.5", shell_type: "local", tool_mode: "x", experimental_supported_tools: ["apply_patch"] }] });

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

interface SetupOptions {
  codexBinary?: () => string;
  /** 换掉进程管理器（默认的一启动就失败）。 */
  processes?: ProcessManager;
  /** 不替换 `codex debug models --bundled`：经进程管理器跑。 */
  realBundled?: boolean;
  /** 按这些模型核对时不过。 */
  failModels?: string[];
}

async function setup(opts: SetupOptions = {}) {
  const host = new CoreHost();
  codexReady(host);
  const dataDir = await mkdtemp(join(tmpdir(), "odcodexbrain-"));
  dirs.push(dataDir);
  const runs: CodexDotCheckOptions[] = [];
  let release: (() => void) | null = null;
  let hold = false;
  const result = (o: CodexDotCheckOptions): DotToolCheck => {
    const ok = !(opts.failModels ?? []).includes(o.model ?? "gpt-5.5");
    return {
      version: o.version,
      model: o.model ?? "gpt-5.5",
      configFingerprint: "sha256:new",
      ok,
      visibleTools: ok ? ["mcp__opendots_dot/capabilities"] : ["mcp__opendots_dot/capabilities", "exec"],
      message: ok ? null : "多出来的工具：exec",
      checkedAt: host.clock.now(),
    };
  };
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
    processes: opts.processes ?? { spawn: async () => Promise.reject(new Error("测试里不起进程")), terminate: async () => {} },
    hostEnv: {},
  } as unknown as BlockDeps;
  const brain = createCodexDotBrain(deps, { binary: opts.codexBinary ?? (() => deps.settings().codex.binary ?? "codex") }, {
    runToolCheck: async (o) => {
      runs.push(o);
      if (hold) await new Promise<void>((r) => (release = r));
      return result(o);
    },
    ...(opts.realBundled
      ? {}
      : {
          bundledModels: async (v: string) => {
            bundled.push(v);
            return BUNDLED;
          },
        }),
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
    deps,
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

/** 进程内的假 `codex debug models --bundled`：记下启动参数，吐出给定的标准输出和退出码。 */
function fakeCodexProcesses(stdout: string, code: number, stderr = "") {
  const spawned: SpawnSpec[] = [];
  const terminated: string[] = [];
  const processes: ProcessManager = {
    spawn: async (spec) => {
      spawned.push(spec);
      let onOut: (c: string) => void = () => {};
      let onErr: (c: string) => void = () => {};
      let stdinClosed: () => void = () => {};
      const closed = new Promise<void>((r) => (stdinClosed = r));
      const child: ManagedChild = {
        processId: `proc_${spawned.length}`,
        pid: 1000 + spawned.length,
        write: () => {},
        closeStdin: () => stdinClosed(),
        onStdout: (l) => (onOut = l),
        onStderr: (l) => (onErr = l),
        // 关了标准输入才"跑"：先吐输出再退出。
        exited: closed.then(() => {
          onOut(stdout);
          if (stderr) onErr(stderr);
          return { code, signal: null };
        }),
      };
      return child;
    },
    terminate: async (id) => {
      terminated.push(id);
    },
  };
  return { processes, spawned, terminated };
}

/** 等异步的事做完（核对跑完、结果提交完）：只用来断言"什么都没发生"。 */
const settle = () => new Promise<void>((r) => setTimeout(r, 20));
/** 等到条件成立（生成目录、写文件在并行跑的测试里可能比几毫秒慢）。 */
const until = (check: () => void) => vi.waitFor(check, { timeout: 5000, interval: 5 });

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
    await until(() => expect(t.rt().status.dotToolCheck).toBeTruthy());
    expect(t.runs).toHaveLength(1);
    const catalog = join(t.dataDir, "dots", "codex-catalog", "0.170.0.json");
    expect(t.runs[0]).toMatchObject({ version: "0.170.0", model: null, modelCatalogJson: catalog, tmpRoot: join(t.dataDir, "tmp"), toolTimeoutSec: 120 });
    expect((await stat(catalog)).isFile()).toBe(true);
    if (process.platform !== "win32") expect((await stat(catalog)).mode & 0o777).toBe(0o600);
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
    t.brain.runtimeChanged!({ ...base, status: { ...base.status, state: "not_installed", dotToolCheck: null } });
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
    await until(() => expect(t.runs).toHaveLength(1));
    await settle();
    expect(t.runs).toHaveLength(1);
    expect(t.runs[0]).toMatchObject({ version: "0.169.0", model: "gpt-5.5", codexHome: join(t.dataDir, "codex-home"), modelCatalogJson: "/catalog/0.169.0.json" });
    t.release();
    expect((await a).configFingerprint).toBe("sha256:new");
    expect(await b).toEqual(await a);
    expect(t.rt().status.dotToolCheck).toMatchObject({ configFingerprint: "sha256:new" });
    // 换了模型：另跑一次。
    const c = t.checker.ensure({ version: "0.169.0", model: "gpt-6", fingerprint: "sha256:new", force: false });
    await until(() => expect(t.runs).toHaveLength(2));
    t.release();
    await c;
    expect(t.runs.map((r) => r.model)).toEqual(["gpt-5.5", "gpt-6"]);
  });

  it("重新核对（recheck）：不看存着的结论，按各个 Codex 大脑的 Dot 实际用的模型各跑一次；有不过的，存下的是不过的那一份", async () => {
    const t = await setup({ failModels: ["gpt-6"] });
    t.host.run("user", { type: "settings.update", payload: { patch: { codex: { defaultModel: "gpt-5.5" } } } } as never);
    createCodexDot(t.host, { name: "甲" });
    createCodexDot(t.host, { name: "乙", role: "specialist", brain: { ...CODEX_BRAIN, model: "gpt-6" } });
    createCodexDot(t.host, { name: "丙", role: "specialist", brain: { ...CODEX_BRAIN, model: "gpt-5.5" } });
    expect(t.checker.modelsInUse()).toEqual(["gpt-5.5", "gpt-6"]);
    // 存着的就是 0.169.0、gpt-5.5，照样重跑。
    const out = await t.checker.recheck();
    expect(t.runs.map((r) => [r.version, r.model])).toEqual([
      ["0.169.0", "gpt-5.5"],
      ["0.169.0", "gpt-6"],
    ]);
    expect(out).toMatchObject({ model: "gpt-6", ok: false, message: "多出来的工具：exec" });
    expect(t.rt().status.dotToolCheck).toMatchObject({ model: "gpt-6", ok: false });
  });

  it("重新核对：先跑的不过、后跑的过，最后把不过的那一份再存一次；没有 Codex 大脑的 Dot 按设置的默认模型核对", async () => {
    const t = await setup({ failModels: ["gpt-5.5"] });
    expect(t.checker.modelsInUse()).toEqual([null]);
    createCodexDot(t.host, { name: "甲", brain: { ...CODEX_BRAIN, model: "gpt-5.5" } });
    createCodexDot(t.host, { name: "乙", role: "specialist", brain: { ...CODEX_BRAIN, model: "gpt-6" } });
    const out = await t.checker.recheck();
    expect(out).toMatchObject({ model: "gpt-5.5", ok: false });
    expect(t.rt().status.dotToolCheck).toMatchObject({ model: "gpt-5.5", ok: false });
  });

  it("重新核对：Codex 停用、还不能用、没有版本、平台在关闭时不跑，抛 BrainCheckUnavailable", async () => {
    const t = await setup();
    t.host.run("runtime", { type: "runtime.probe_result", payload: { runtimeId: CODEX_RUNTIME_ID, status: { state: "needs_auth", version: "0.169.0" } } } as never);
    await expect(t.checker.recheck()).rejects.toBeInstanceOf(BrainCheckUnavailable);
    t.host.run("runtime", { type: "runtime.probe_result", payload: { runtimeId: CODEX_RUNTIME_ID, status: { state: "ready", version: null } } } as never);
    await expect(t.checker.recheck()).rejects.toThrow("先在这里检测 Codex");
    t.host.run("runtime", { type: "runtime.probe_result", payload: { runtimeId: CODEX_RUNTIME_ID, status: { state: "ready", version: "0.169.0" } } } as never);
    t.checker.stop();
    await expect(t.checker.recheck()).rejects.toThrow("平台正在关闭");
    expect(t.runs).toHaveLength(0);
    // 驱动带的钩子就是它
    expect(typeof t.brain.recheckTools).toBe("function");
  });

  it("生成模型目录（`codex debug models --bundled`）的时候平台关闭了：之后不再起核对的 app-server", async () => {
    const t = await setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let asked!: () => void;
    const catalogAsked = new Promise<void>((r) => (asked = r));
    const runs: CodexDotCheckOptions[] = [];
    const checker = new CodexDotToolChecker({
      ...(t.deps as unknown as ConstructorParameters<typeof CodexDotToolChecker>[0]),
      processes: t.deps.processes,
      codexBinary: () => "codex",
      codexHome: () => join(t.dataDir, "codex-home"),
      baseEnv: {},
      windowsSandbox: () => null,
      modelCatalog: async (v) => {
        asked();
        await gate;
        return `/catalog/${v}.json`;
      },
      run: async (o) => {
        runs.push(o);
        return { version: o.version, model: o.model, configFingerprint: "sha256:x", ok: true, visibleTools: [], message: null, checkedAt: t.host.clock.now() };
      },
    });
    const p = checker.ensure({ version: "0.171.0", model: null, fingerprint: "sha256:x", force: true });
    await catalogAsked;
    checker.stop();
    release();
    await expect(p).rejects.toThrow("平台正在关闭");
    expect(runs).toHaveLength(0);
  });

  it("关闭后不再跑核对", async () => {
    const t = await setup();
    await t.brain.stop!();
    const base = t.rt();
    t.brain.runtimeChanged!({ ...base, status: { ...base.status, version: "0.171.0", dotToolCheck: null } });
    await settle();
    expect(t.runs).toHaveLength(0);
  });
  it("模型目录经进程管理器跑 `codex debug models --bundled`：归 rt:codex，带你设的 CODEX_HOME，输出前后有杂字也认", async () => {
    const fake = fakeCodexProcesses(`warning: something\n${BUNDLED}\n`, 0);
    const t = await setup({ processes: fake.processes, realBundled: true });
    t.host.run("user", { type: "settings.update", payload: { patch: { codex: { binary: "/opt/codex/bin/codex", codexHome: join(t.dataDir, "my-codex-home") } } } } as never);
    t.brain.runtimeChanged!({ ...t.rt(), status: { ...t.rt().status, version: "0.171.0", dotToolCheck: null } });
    await until(() => expect(t.runs).toHaveLength(1));
    expect(fake.spawned).toHaveLength(1);
    expect(fake.spawned[0]).toMatchObject({
      owner: { kind: "runtime", id: CODEX_RUNTIME_ID },
      command: "/opt/codex/bin/codex",
      args: ["debug", "models", "--bundled"],
      env: { CODEX_HOME: join(t.dataDir, "my-codex-home") },
    });
    const catalog = join(t.dataDir, "dots", "codex-catalog", "0.171.0.json");
    expect(t.runs[0]).toMatchObject({ version: "0.171.0", modelCatalogJson: catalog, codexBinary: "/opt/codex/bin/codex", codexHome: join(t.dataDir, "my-codex-home") });
    expect(JSON.parse(await readFile(catalog, "utf8")).models[0]).toMatchObject({ slug: "gpt-5.5", shell_type: "disabled" });
  });

  it("设置未填路径时，模型目录和 Dot 核对沿用主控发现的同一个程序", async () => {
    const fake = fakeCodexProcesses(BUNDLED, 0);
    const exe = "D:\\Codex CLI\\codex.exe";
    const t = await setup({ processes: fake.processes, realBundled: true, codexBinary: () => exe });
    t.brain.runtimeChanged!({ ...t.rt(), status: { ...t.rt().status, version: "0.171.0", dotToolCheck: null } });
    await until(() => expect(t.runs).toHaveLength(1));
    expect(fake.spawned[0]?.command).toBe(exe);
    expect(t.runs[0]?.codexBinary).toBe(exe);
  });

  it("`codex debug models` 退出码不是 0：不跑核对，不写目录", async () => {
    const fake = fakeCodexProcesses("", 2, "boom");
    const t = await setup({ processes: fake.processes, realBundled: true });
    t.brain.runtimeChanged!({ ...t.rt(), status: { ...t.rt().status, version: "0.171.0", dotToolCheck: null } });
    await until(() => expect(fake.spawned).toHaveLength(1));
    await settle();
    expect(t.runs).toHaveLength(0);
    await expect(stat(join(t.dataDir, "dots", "codex-catalog", "0.171.0.json"))).rejects.toThrow();
  });

  it("用户级说明（D-314）：在 Dot 的 app-server 用的 CODEX_HOME 里现查 AGENTS.override.md、AGENTS.md", async () => {
    const t = await setup();
    const home = join(t.dataDir, "my-codex-home");
    await mkdir(home, { recursive: true });
    t.host.run("user", { type: "settings.update", payload: { patch: { codex: { codexHome: home } } } } as never);
    expect(await t.brain.userInstructions!()).toBeNull();
    await writeFile(join(home, "AGENTS.md"), "用中文。\n");
    expect(await t.brain.userInstructions!()).toEqual({ path: join(home, "AGENTS.md"), file: "AGENTS.md" });
    await writeFile(join(home, "AGENTS.override.md"), "覆盖\n");
    expect(await t.brain.userInstructions!()).toEqual({ path: join(home, "AGENTS.override.md"), file: "AGENTS.override.md" });
  });
});
