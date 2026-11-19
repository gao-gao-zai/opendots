// SPDX-License-Identifier: GPL-3.0-or-later
// GET /api/v1/dots/:id/brain（m5-spec 2.16、11.1）：外部大脑的状态加如实标注。运行时的状态由假的 externalDots 给。
import { CODEX_RUNTIME_ID, type ExternalBrain } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import type { ExternalBrainView, ExternalDots } from "../dot/external.ts";
import { fx } from "../store/fixtures.ts";
import { brainLabels, costSourceLabel, type DotBrainResponse } from "./dot-brain.ts";
import { makeHarness } from "./test-helpers.ts";

const CODEX: ExternalBrain = { kind: "codex", runtimeId: CODEX_RUNTIME_ID, model: "gpt-5.5", effort: null, contextWindow: null, readOnlyCommandsAck: false };
const CHECK = { version: "0.169.0", model: "gpt-5.5", configFingerprint: "sha256:x", ok: true, visibleTools: ["capabilities"], message: null, checkedAt: "2026-11-19T00:00:00.000Z" };

function view(o: Partial<ExternalBrainView> = {}): ExternalBrainView {
  return {
    dotId: "dot_c",
    brain: CODEX,
    process: "running",
    sessionId: "dss_c",
    nativeThreadId: "thr_1",
    brainGeneration: 3,
    version: "0.169.0",
    costSource: "unmetered",
    selfCheck: { ok: true, message: null, visibleTools: ["capabilities"] },
    contextWindow: 258_400,
    autoCompactLimit: 232_560,
    usage: { tokens: 40_000, quality: "exact", at: "2026-11-19T01:00:00.000Z" },
    baseOverheadTokens: 14_000,
    turnActive: false,
    lastError: null,
    ...o,
  };
}

async function harness(v: ExternalBrainView | null) {
  const asked: string[] = [];
  const externalDots = {
    brainStatus: (id: string) => {
      asked.push(id);
      return v;
    },
  } as unknown as ExternalDots;
  const h = await makeHarness({ externalDots });
  h.store.append({ type: "runtime.updated", payload: fx.agentRuntime({ id: CODEX_RUNTIME_ID, kind: "codex", name: "Codex", source: "builtin", launch: null, status: { state: "ready", version: "0.169.0", dotToolCheck: CHECK } }) });
  h.store.append({ type: "dot.created", payload: fx.dot({ id: "dot_c", model: null, brain: CODEX, currentSessionId: "dss_c" }) });
  h.store.append({ type: "dot_session.started", payload: fx.dotSession({ id: "dss_c", dotId: "dot_c", brain: CODEX }) });
  h.store.append({ type: "dot.created", payload: fx.dot({ id: "dot_api" }) });
  return { h, asked };
}

describe("GET /dots/:id/brain", () => {
  it("给出进程、会话编号、代数、读数和质量、自检、条目的核对结论、上限和如实标注", async () => {
    const { h, asked } = await harness(view());
    const res = await h.request("GET", "/api/v1/dots/dot_c/brain");
    expect(res.status).toBe(200);
    const body = (await res.json()) as DotBrainResponse;
    expect(asked).toEqual(["dot_c"]);
    expect(body).toMatchObject({
      dotId: "dot_c",
      process: "running",
      sessionId: "dss_c",
      nativeThreadId: "thr_1",
      brainGeneration: 3,
      usage: { tokens: 40_000, quality: "exact" },
      selfCheck: { ok: true },
      runtime: { id: CODEX_RUNTIME_ID, state: "ready", version: "0.169.0" },
      dotToolCheck: { ok: true, version: "0.169.0" },
      limits: { limit: 232_560, trigger: 150_000 },
      costLabel: costSourceLabel("unmetered"),
    });
    expect(body.labels.map((l) => l.rule)).toContain("不执行命令、不改文件、不读源码");
    const tools = body.labels.find((l) => l.rule === "不执行命令、不改文件、不读源码")!;
    expect(tools.guarantee).toBe("best_effort");
    expect(tools.text).toContain("Codex 0.169.0 在本机按你的配置模拟核对过");
  });

  it("没起过进程：版本取条目的；读数是估计的照写", async () => {
    const { h } = await harness(view({ process: "stopped", version: null, usage: { tokens: 20_000, quality: "estimate", at: "2026-11-19T01:00:00.000Z" }, selfCheck: null }));
    const body = (await (await h.request("GET", "/api/v1/dots/dot_c/brain")).json()) as DotBrainResponse;
    expect(body).toMatchObject({ process: "stopped", version: "0.169.0", usage: { quality: "estimate" }, selfCheck: null });
  });

  it("API 大脑的、不存在的、没接上外部大脑的 404；要先配对", async () => {
    const { h } = await harness(null);
    expect((await h.request("GET", "/api/v1/dots/dot_api/brain")).status).toBe(404);
    expect((await h.request("GET", "/api/v1/dots/dot_nope/brain")).status).toBe(404);
    expect((await h.request("GET", "/api/v1/dots/dot_c/brain")).status).toBe(404);
    expect((await h.request("GET", "/api/v1/dots/dot_c/brain", { cookie: null })).status).toBe(401);
  });

  it("如实标注：Codex 核对不过写出原因；没核对过照写；Claude 的工具锁定是平台强制、@路径不展开", () => {
    const bad = brainLabels("codex", { ...CHECK, ok: false, message: "多出来的工具：exec" }, "0.169.0");
    expect(bad.find((l) => l.rule.startsWith("不执行命令"))!.text).toContain("Codex 0.169.0 的自带工具关不干净：多出来的工具：exec");
    expect(brainLabels("codex", null, null).find((l) => l.rule.startsWith("不执行命令"))!.text).toContain("还没有核对过");
    const claude = brainLabels("claude", null, null);
    expect(claude.find((l) => l.rule.startsWith("不执行命令"))!.guarantee).toBe("platform");
    expect(claude.find((l) => l.rule.startsWith("@路径"))).toMatchObject({ guarantee: "platform" });
    expect(brainLabels("codex", CHECK, null).find((l) => l.rule.startsWith("@路径"))).toMatchObject({ guarantee: "not_applicable" });
    expect(costSourceLabel("unknown_auth")).toContain("登录方式不明，花费没有计入");
    expect(costSourceLabel(null)).toBeNull();
  });
});
