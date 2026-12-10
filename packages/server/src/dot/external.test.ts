// SPDX-License-Identifier: GPL-3.0-or-later
// 外部大脑的 Dot 的管理（dot/external.ts）和 manager 按大脑种类的分派（m5-spec 2.3、2.13、2.14）：
// 用 core 真正的决策函数（CoreHost）、假的大脑驱动、pi 的假模型（faux）。不起进程、不调模型、不联网。
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { CODEX_RUNTIME_ID, ids, type AgentRuntime, type CommandBodyInput, type EffectBody } from "@opendots/contracts";
import type { McpReportServer } from "../mcp/report-server.ts";
import { BrainCheckUnavailable } from "./brain-hooks.ts";
import { brainModel, createExternalDots, ensureDotBrainDirs, tokenEstimateCost, type ExternalDots, type ExternalDotsDeps } from "./external.ts";
import { EXTERNAL_BRAIN_NOTE } from "./prompt.ts";
import { DotRuntimeManager, dotEffectHandlers } from "./manager.ts";
import { CODEX_BRAIN, CoreHost, codexReady, createCodexDot } from "./testing/core-host.ts";
import { FakeBrainDriver, StepTimers, type FakeBrainSession } from "./testing/fake-brain.ts";
import { createFaux, type FauxSetup } from "./testing/faux.ts";

const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const SUMMARY = "## Goal\n回答用户的问题\n\n## Progress\n### Done\n- 第一轮";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

interface Env {
  host: CoreHost;
  faux: FauxSetup["faux"];
  timers: StepTimers;
  driver: FakeBrainDriver;
  manager: DotRuntimeManager;
  ext: ExternalDots;
  dataDir: string;
  mounts: string[];
  effectErrors: unknown[];
  /** 把 core 排的 Dot 动作交给 manager（照执行器的做法，经 dotEffectHandlers），一直做到没有新的。 */
  drain(): Promise<void>;
  settle(dotId: string): Promise<void>;
}

const envs: Env[] = [];

afterEach(async () => {
  for (const e of envs.splice(0)) {
    await e.ext.stop({ crash: true });
    await e.manager.stop();
    await rm(e.dataDir, { recursive: true, force: true });
  }
});

async function setup(host = new CoreHost(), dataDir?: string): Promise<Env> {
  if (!dataDir) codexReady(host);
  const { faux, streamSimple } = createFaux();
  const timers = new StepTimers();
  const driver = new FakeBrainDriver("codex");
  const dir = dataDir ?? (await mkdtemp(join(tmpdir(), "odext-")));
  const manager = new DotRuntimeManager({
    sink: host,
    feed: host,
    store: host.store,
    clock: host.clock,
    ids: host.ids,
    randomBytes: (n) => new Uint8Array(n).fill(7),
    resolveModel: async () => ({ model: faux.getModel() }),
    workspaceRead: async () => "",
    docDiff: async () => ({ text: "", nextOffset: null }),
    readTextFile: async () => "",
    streamSimple,
    retryDelaysMs: [10],
    timers,
    logger: quiet,
  });
  const mounts: string[] = [];
  const mcp = { port: 4321, mount: (p: string) => mounts.push(p) } as unknown as McpReportServer;
  const ext = createExternalDots({
    paths: { dataDir: dir },
    bus: host,
    store: host.store,
    clock: host.clock,
    ids: host.ids,
    logger: quiet,
    randomBytes: (n: number) => new Uint8Array(n).fill(9),
    denyRead: () => ["/deny/me"],
    dots: manager,
    brains: { codex: driver, claude: null },
    mcp,
    overrides: { timers, retryDelaysMs: [10] },
  } as unknown as ExternalDotsDeps);
  const handlers = dotEffectHandlers(manager);
  const effectErrors: unknown[] = [];
  let done = host.effects.length;
  const env: Env = {
    host,
    faux,
    timers,
    driver,
    manager,
    ext,
    dataDir: dir,
    mounts,
    effectErrors,
    async drain() {
      while (done < host.effects.length) {
        const e = host.effects[done++] as EffectBody;
        const ctx = { signal: new AbortController().signal } as never;
        try {
          if (e.type === "dot.session.rotate") await handlers["dot.session.rotate"]({ body: e } as never, ctx);
          else if (e.type === "dot.wake") await handlers["dot.wake"]({ body: e } as never, ctx);
          else if (e.type === "dot.compact") await handlers["dot.compact"]({ body: e } as never, ctx);
        } catch (err) {
          effectErrors.push(err);
        }
      }
    },
    async settle(dotId: string) {
      for (let i = 0; i < 4; i++) {
        // 会话打开需要异步建目录；负载高时不能把 20ms 过去当成已完成。
        await manager.whenIdle(dotId);
        await sleep(5);
      }
    },
  };
  envs.push(env);
  await manager.start();
  await ext.start();
  return env;
}

function send(env: Env, dotId: string, text: string): string {
  const out = env.host.run("user", { type: "dot.message.send", payload: { dotId, text } } as CommandBodyInput);
  return (out.result as { deliveryId: string }).deliveryId;
}

/** 发一条消息，等合并窗口过去、批发出去。 */
async function sendAndSettle(env: Env, dotId: string, text: string): Promise<string> {
  const id = send(env, dotId, text);
  await sleep(10);
  env.timers.fire((ms) => ms <= 5000);
  await env.settle(dotId);
  return id;
}

/** 假大脑把最近收下的那一批跑完：确认送达、开始、一条真实读数、结束。 */
function finishTurn(s: FakeBrainSession): void {
  s.confirm();
  s.emit({ type: "turn.started" });
  s.emit({ type: "usage", quality: "exact", contextTokens: 1000, inputTokens: 900, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, window: 200000, autoCompactLimit: 180000 });
  s.emit({ type: "turn.ended", status: "completed", errorKind: null, message: null });
}

async function until(pred: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (pred()) return;
    await sleep(10);
  }
  throw new Error(`等不到：${what}`);
}

async function mode(p: string): Promise<number> {
  return (await stat(p)).mode & 0o777;
}

function apiModel(env: Env) {
  const m = env.faux.getModel();
  return { provider: m.provider, modelId: m.id, reasoning: null, baseUrl: null, apiKeySecret: null, contextWindow: null };
}

describe("manager 按大脑种类分派（m5-spec 2.3）", () => {
  it("Codex 的 Dot：换会话交给外部大脑的运行时，不建 pi 的运行时；有投递才起大脑，目录 0700、MCP 地址是 /dot-mcp", async () => {
    const env = await setup();
    const dotId = createCodexDot(env.host);
    await env.drain();
    const dot = env.host.store.get("dots", dotId)!;
    const session = env.host.store.get("dotSessions", dot.currentSessionId!)!;
    expect(session.brain).toMatchObject({ kind: "codex" });
    expect(session.systemPrompt).toContain(EXTERNAL_BRAIN_NOTE);
    expect(env.manager.inspect(dotId)).toBeNull();
    // 没有活：不起进程（2.13）。
    await env.settle(dotId);
    expect(env.driver.opens).toHaveLength(0);
    expect(env.mounts).toEqual(["/dot-mcp"]);

    await sendAndSettle(env, dotId, "你好");
    expect(env.driver.opens).toHaveLength(1);
    const open = env.driver.opens[0]!;
    const root = join(env.dataDir, "dots", dotId, "codex");
    expect(open.dirs).toEqual({ cwd: join(root, "work"), stateDir: root, tmpDir: join(root, "tmp") });
    for (const d of [join(env.dataDir, "dots", dotId), root, join(root, "work"), join(root, "tmp")]) {
      expect((await stat(d)).isDirectory()).toBe(true);
      if (process.platform !== "win32") expect(await mode(d)).toBe(0o700);
    }
    expect(open.mcp.url).toBe("http://127.0.0.1:4321/dot-mcp");
    expect(open.mcp.token).toMatch(/^[0-9a-f]{64}$/);
    expect(open.denyRead).toEqual(["/deny/me"]);
    expect(env.driver.session.last().text).toContain("你好");
    expect(env.effectErrors).toEqual([]);
    expect(env.host.internalErrors).toEqual([]);
  });

  it("大脑卡片：没起过进程时照库里的给（停着）；起了以后有线程编号、版本、自检；不存在的 Dot 没有", async () => {
    const env = await setup();
    const dotId = createCodexDot(env.host);
    await env.drain();
    const before = env.ext.brainStatus(dotId)!;
    expect(before).toMatchObject({ dotId, brain: { kind: "codex" }, process: "stopped", nativeThreadId: null, selfCheck: null });
    expect(before.sessionId).toBe(env.host.store.get("dots", dotId)!.currentSessionId);
    await sendAndSettle(env, dotId, "你好");
    expect(env.ext.brainStatus(dotId)).toMatchObject({ process: "running", nativeThreadId: "thr_1", version: "0.169.0", selfCheck: { ok: true } });
    expect(env.ext.brainStatus("dot_nope")).toBeNull();
  });

  it("用户级说明（D-314）：交给这种大脑驱动的钩子现查；没有钩子、没接上的大脑是 null；查的时候出错也是 null", async () => {
    const env = await setup();
    expect(await env.ext.brainUserInstructions("codex")).toBeNull();
    const hooked = env.driver as unknown as { userInstructions?: () => Promise<{ path: string; file: string } | null> };
    hooked.userInstructions = async () => ({ path: "/h/.codex/AGENTS.md", file: "AGENTS.md" });
    expect(await env.ext.brainUserInstructions("codex")).toEqual({ path: "/h/.codex/AGENTS.md", file: "AGENTS.md" });
    expect(await env.ext.brainUserInstructions("claude")).toBeNull();
    hooked.userInstructions = async () => Promise.reject(new Error("EACCES"));
    expect(await env.ext.brainUserInstructions("codex")).toBeNull();
  });

  it("重新核对：交给这种大脑驱动的钩子；没有钩子、没接上的大脑抛 BrainCheckUnavailable", async () => {
    const env = await setup();
    await expect(env.ext.recheckToolCheck("codex")).rejects.toBeInstanceOf(BrainCheckUnavailable);
    await expect(env.ext.recheckToolCheck("claude")).rejects.toThrow("这种大脑还没有接上");
    const check = { version: "0.169.0", model: "gpt-5.5", configFingerprint: "sha256:x", ok: true, visibleTools: [], message: null, checkedAt: "2026-11-19T00:00:00.000Z" };
    (env.driver as unknown as { recheckTools?: () => Promise<typeof check> }).recheckTools = async () => check;
    expect(await env.ext.recheckToolCheck("codex")).toEqual(check);
  });

  it("目录：Dot 编号带路径分隔符就不建", async () => {
    await expect(ensureDotBrainDirs("/tmp/x", "../etc", "codex")).rejects.toThrow("Dot 编号不对");
  });

  it("token_estimate 的花费：单价照 proxy/pricing.ts，条目填了的优先，否则按模型名查目录；Codex 的输入含缓存命中，未命中的按输入单价", () => {
    const t = { input: 1_000_000, output: 100_000, cacheRead: 400_000, cacheWrite: 20_000 };
    const models = [
      { id: "gpt-5.5", provider: "openai", cost: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 } },
      { id: "free-model", provider: "openai", cost: { input: 0, output: 0 } },
    ];
    const cat = { get: (p: string, id: string) => models.find((m) => m.provider === p && m.id === id) ?? null, all: () => models };
    const rt = { id: CODEX_RUNTIME_ID, kind: "codex", modelApi: null, price: null, status: { state: "ready", dotToolCheck: null } } as unknown as AgentRuntime;
    // 条目没填单价：按模型名在目录里找（gpt- 前缀是 openai）。
    expect(tokenEstimateCost(rt, "gpt-5.5", t, cat)).toBeCloseTo(0.6 * 1.25 + 0.1 * 10 + 0.4 * 0.125);
    // 条目填了单价：用条目的（目录里有也不用），缓存写入按 5 分钟的单价。
    const priced = { ...rt, price: { inputPerM: 2, outputPerM: 10, cacheReadPerM: 0.5, cacheWritePerM: 2.5 } } as AgentRuntime;
    expect(tokenEstimateCost(priced, "gpt-5.5", t, cat)).toBeCloseTo(0.6 * 2 + 0.1 * 10 + 0.4 * 0.5 + 0.02 * 2.5);
    // 查不到（没有模型、目录里没有、目录里单价是 0、目录没加载）：不记。
    expect(tokenEstimateCost(rt, null, t, cat)).toBeNull();
    expect(tokenEstimateCost(rt, "nope-1", t, cat)).toBeNull();
    expect(tokenEstimateCost(rt, "free-model", t, cat)).toBeNull();
    expect(tokenEstimateCost(rt, "gpt-5.5", t, null)).toBeNull();
    expect(tokenEstimateCost(null, "gpt-5.5", t, null)).toBeNull();
  });

  it("按模型查单价用的模型：大脑设置的、settings.codex.defaultModel、条目 dotToolCheck 记的模型，依次取", () => {
    const brain = { kind: "codex", runtimeId: CODEX_RUNTIME_ID, model: null, effort: null, contextWindow: null, readOnlyCommandsAck: false } as const;
    const rt = { status: { dotToolCheck: { model: "gpt-5.6" } } } as unknown as AgentRuntime;
    expect(brainModel({ ...brain, model: "gpt-5.5" }, rt, "gpt-6")).toBe("gpt-5.5");
    expect(brainModel(brain, rt, "gpt-6")).toBe("gpt-6");
    expect(brainModel(brain, rt, null)).toBe("gpt-5.6");
    expect(brainModel(brain, null, null)).toBeNull();
    expect(brainModel({ ...brain, kind: "claude" }, rt, "gpt-6")).toBeNull();
  });
});

describe("额度用完到点恢复（m5-spec 2.14）", () => {
  it("到点提交 dot.limit_resume_due（actor timer，编号按 Dot 和到点时间），Dot 回到空闲", async () => {
    const env = await setup();
    const dotId = createCodexDot(env.host);
    await env.drain();
    const at = "2026-11-19T02:00:00.000Z";
    env.host.run("runtime", { type: "dot.pause", payload: { dotId, reason: "account_limit", resumesAt: at } } as CommandBodyInput);
    expect(env.host.store.get("dots", dotId)).toMatchObject({ status: "paused", pauseReason: "account_limit", pausedUntil: at });
    expect(env.timers.delays()).toContain(60 * 60 * 1000);
    env.host.clock.advance(60 * 60 * 1000);
    expect(env.timers.fire((ms) => ms === 60 * 60 * 1000)).toBe(1);
    await sleep(5);
    const p = env.host.processed.find((x) => x.cmd.body.type === "dot.limit_resume_due")!;
    expect(p.cmd).toMatchObject({ actor: "timer", commandId: ids.dotLimitResume(dotId, at), body: { payload: { dotId, pausedUntil: at } } });
    expect(p.outcome.status).toBe("accepted");
    expect(env.host.store.get("dots", dotId)).toMatchObject({ status: "idle", pausedUntil: null });
  });

  it("你改成手动暂停就撤掉定时器；重启时到点时间已过的立即提交", async () => {
    const env = await setup();
    const dotId = createCodexDot(env.host);
    await env.drain();
    const hours2 = 2 * 60 * 60 * 1000;
    env.host.run("runtime", { type: "dot.pause", payload: { dotId, reason: "account_limit", resumesAt: "2026-11-19T03:00:00.000Z" } } as CommandBodyInput);
    expect(env.timers.delays()).toContain(hours2);
    env.host.run("user", { type: "dot.pause", payload: { dotId } } as CommandBodyInput);
    expect(env.timers.delays()).not.toContain(hours2);

    // 重启：Dot 又是额度暂停，停掉平台，时间过了再起。
    env.host.run("user", { type: "dot.resume", payload: { dotId } } as CommandBodyInput);
    const at = "2026-11-19T01:30:00.000Z";
    env.host.run("runtime", { type: "dot.pause", payload: { dotId, reason: "account_limit", resumesAt: at } } as CommandBodyInput);
    envs.splice(envs.indexOf(env), 1);
    await env.ext.stop();
    await env.manager.stop();
    env.host.clock.advance(hours2);
    const again = await setup(env.host, env.dataDir);
    await sleep(5);
    expect(again.host.accepted("dot.limit_resume_due")).toEqual([{ dotId, pausedUntil: at }]);
    expect(again.host.store.get("dots", dotId)).toMatchObject({ status: "idle" });
  });
});

describe("换大脑的接替跨两种运行时（m5-spec 2.1、2.12）", () => {
  it("API → Codex：存记忆、摘要由 pi 用旧的 API 大脑做，换会话由外部大脑的运行时做；之后 pi 放下这个 Dot", async () => {
    const env = await setup();
    const out = env.host.run("user", { type: "dot.create", payload: { name: "API 总管", charter: "统筹", role: "chief", model: apiModel(env) } } as CommandBodyInput);
    const dotId = (out.result as { dotId: string }).dotId;
    await env.drain();
    expect(env.manager.inspect(dotId)).not.toBeNull();
    env.faux.setResponses([fauxAssistantMessage("第一轮")]);
    await sendAndSettle(env, dotId, "第一条");
    const old = env.host.store.get("dots", dotId)!.currentSessionId!;

    env.faux.setResponses([fauxAssistantMessage("没有要存的"), fauxAssistantMessage(SUMMARY)]);
    const upd = env.host.run("user", { type: "dot.update", payload: { dotId, brain: CODEX_BRAIN } } as CommandBodyInput);
    const compactionId = (upd.result as { compactionId: string }).compactionId;
    await env.drain();
    await env.settle(dotId);

    expect(env.effectErrors).toEqual([]);
    expect(env.host.store.get("dotCompactions", compactionId)).toMatchObject({ status: "completed", summary: SUMMARY });
    const turns = env.host.store.find("dotTurns", { sessionId: old }, { orderBy: "startedAt" });
    expect(turns.map((t) => t.purpose)).toEqual(["batch", "memory_flush", "compaction_summary"]);
    const dot = env.host.store.get("dots", dotId)!;
    expect(dot.currentSessionId).not.toBe(old);
    expect(dot.model).toBeNull();
    const fresh = env.host.store.get("dotSessions", dot.currentSessionId!)!;
    expect(fresh.brain).toMatchObject({ kind: "codex" });
    expect(fresh.systemPrompt).toContain(EXTERNAL_BRAIN_NOTE);
    const seed = env.host.store.find("dotMessages", { sessionId: fresh.id }, { orderBy: "ordinal" });
    expect(JSON.stringify(seed[0]!.message)).toContain("回答用户的问题");
    expect(env.manager.inspect(dotId)).toBeNull();

    await sendAndSettle(env, dotId, "第二条");
    expect(env.driver.opens).toHaveLength(1);
    expect(env.driver.opens[0]!.systemPrompt).toBe(fresh.systemPrompt);
    expect(env.host.internalErrors).toEqual([]);
  });

  it("Codex → API：存记忆、摘要由外部大脑的运行时用旧的 Codex 做，换会话由 pi 做；新会话跑在 API 大脑上", async () => {
    const env = await setup();
    const dotId = createCodexDot(env.host);
    await env.drain();
    await sendAndSettle(env, dotId, "第一条");
    finishTurn(env.driver.session);
    await env.settle(dotId);
    const old = env.host.store.get("dots", dotId)!.currentSessionId!;

    const upd = env.host.run("user", { type: "dot.update", payload: { dotId, brain: { kind: "api" }, model: apiModel(env) } } as CommandBodyInput);
    const compactionId = (upd.result as { compactionId: string }).compactionId;
    const drained = env.drain();
    // 存记忆那一轮发给旧的 Codex：跑完它。
    const s = env.driver.session;
    await until(() => s.accepted().length === 2, "存记忆那一轮");
    finishTurn(s);
    env.faux.setResponses([fauxAssistantMessage("收到第二条")]);
    await drained;
    await env.settle(dotId);

    expect(env.effectErrors).toEqual([]);
    expect(s.calls).toContain("summarize");
    expect(env.host.store.get("dotCompactions", compactionId)).toMatchObject({ status: "completed", memoryFlush: "done", summary: "摘要：目标是做完任务。" });
    const dot = env.host.store.get("dots", dotId)!;
    expect(dot.currentSessionId).not.toBe(old);
    const fresh = env.host.store.get("dotSessions", dot.currentSessionId!)!;
    expect(fresh.brain).toEqual({ kind: "api" });
    expect(fresh.systemPrompt).not.toContain(EXTERNAL_BRAIN_NOTE);
    // 旧的 Codex 进程关了；新会话由 pi 跑。
    expect(s.closed).toBe(true);
    expect(env.manager.inspect(dotId)).not.toBeNull();
    const second = await sendAndSettle(env, dotId, "第二条");
    expect(env.host.store.get("deliveries", second)).toMatchObject({ status: "delivered", sessionId: fresh.id });
    expect(env.driver.opens).toHaveLength(1);
    expect(env.host.internalErrors).toEqual([]);
  });
});
