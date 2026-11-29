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
        await Promise.race([manager.whenIdle(dotId), sleep(20)]);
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

function apiModel(env: Env) {
  const m = env.faux.getModel();
  return { provider: m.provider, modelId: m.id, reasoning: null, baseUrl: null, apiKeySecret: null, contextWindow: null };
}

describe("review A: API -> Codex handover whose last step failed once", () => {
  it("the Dot does not stay on the old API session forever: a later message gets a handover requested again", async () => {
    const env = await setup();
    const out = env.host.run("user", { type: "dot.create", payload: { name: "API Dot", charter: "x", role: "chief", model: apiModel(env) } } as CommandBodyInput);
    const dotId = (out.result as { dotId: string }).dotId;
    await env.drain();
    env.faux.setResponses([fauxAssistantMessage("first")]);
    await sendAndSettle(env, dotId, "first");
    const old = env.host.store.get("dots", dotId)!.currentSessionId!;
    // the swap commit (done by the external runtime) fails once (a transient store error)
    const origSubmit = env.host.submit.bind(env.host);
    let failed = false;
    env.host.submit = async (cmd) => {
      if (!failed && cmd.body.type === "dot.session.compacted") {
        failed = true;
        throw new Error("SQLITE_BUSY");
      }
      return origSubmit(cmd);
    };
    env.faux.setResponses([fauxAssistantMessage("nothing to save"), fauxAssistantMessage(SUMMARY)]);
    const upd = env.host.run("user", { type: "dot.update", payload: { dotId, brain: CODEX_BRAIN } } as CommandBodyInput);
    const compactionId = (upd.result as { compactionId: string }).compactionId;
    await env.drain();
    await env.settle(dotId);
    expect(failed).toBe(true);
    expect(env.host.store.get("dotCompactions", compactionId)!.status).toBe("failed");
    expect(env.host.store.get("dots", dotId)!.currentSessionId).toBe(old);
    // you send another message
    env.faux.setResponses([fauxAssistantMessage("reply")]);
    const id = await sendAndSettle(env, dotId, "second");
    for (let i = 0; i < 3; i++) {
      await env.drain();
      await env.settle(dotId);
    }
    const dot = env.host.store.get("dots", dotId)!;
    const later = env.host.store.find("dotCompactions", { dotId }).filter((c) => c.id !== compactionId);
    expect({
      status: dot.status,
      delivery: env.host.store.get("deliveries", id)!.status,
      newHandoverRequested: later.length > 0,
      effectErrors: env.effectErrors.map(String),
    }).toEqual({ status: "idle", delivery: "delivered", newHandoverRequested: true, effectErrors: [] });
  });
});
