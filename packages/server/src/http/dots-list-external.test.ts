// SPDX-License-Identifier: GPL-3.0-or-later
// GET /dots 的窗口和触发点，外部大脑的 Dot（m5-spec 2.11，审查 DOT-1）：窗口是对方上报的（Dot 上覆盖的优先），
// 触发点按 min(窗口, 对方自动压缩的阈值) 算，和大脑接口的 limits 同一个数；还没上报窗口时 contextWindow 是 null，不是 0。
import { CODEX_RUNTIME_ID, type DotListItem, type ExternalBrain } from "@opendots/contracts";
import { Draft } from "@opendots/core";
import { describe, expect, it } from "vitest";
import { fx } from "../store/fixtures.ts";
import { makeHarness, type Harness } from "./test-helpers.ts";

const CODEX: ExternalBrain = { kind: "codex", runtimeId: CODEX_RUNTIME_ID, model: null, effort: null, contextWindow: null, readOnlyCommandsAck: false };
let n = 0;

function put(h: Harness, fn: (d: Draft) => void): void {
  const d = new Draft(h.store, { now: h.clock.now(), newId: (k) => `${k}_${++n}` });
  fn(d);
  h.store.apply(d.output(), `cmd:test:${++n}`, h.clock.now());
}

async function list(h: Harness): Promise<Map<string, DotListItem>> {
  const body = (await (await h.request("GET", "/api/v1/dots")).json()) as { items: DotListItem[] };
  return new Map(body.items.map((x) => [x.id, x]));
}

describe("GET /dots：外部大脑的窗口和触发点（审查 DOT-1）", () => {
  it("对方上报了窗口：按 min(窗口, 自动压缩阈值) 算触发点；Dot 上覆盖的窗口优先；还没上报为 null", async () => {
    const h = await makeHarness();
    put(h, (d) => {
      d.put("dots", fx.dot({ id: "dot_r", model: null, brain: CODEX, currentSessionId: "dss_r" }));
      d.put("dotSessions", fx.dotSession({ id: "dss_r", dotId: "dot_r", brain: CODEX, contextWindow: 200_000, autoCompactLimit: 167_000 }));
      d.put("dots", fx.dot({ id: "dot_o", model: null, brain: { ...CODEX, contextWindow: 100_000 }, currentSessionId: "dss_o" }));
      d.put("dotSessions", fx.dotSession({ id: "dss_o", dotId: "dot_o", brain: { ...CODEX, contextWindow: 100_000 }, contextWindow: 200_000, autoCompactLimit: null }));
      d.put("dots", fx.dot({ id: "dot_u", model: null, brain: CODEX, currentSessionId: "dss_u" }));
      d.put("dotSessions", fx.dotSession({ id: "dss_u", dotId: "dot_u", brain: CODEX, contextWindow: null, autoCompactLimit: null }));
      d.put("dots", fx.dot({ id: "dot_n", model: null, brain: CODEX, currentSessionId: null }));
    });
    const items = await list(h);
    const u = h.store.settings().usage;
    // 实际上限 min(200000, 167000) = 167000；触发点 min(warnAbsoluteTokens, floor(167000 × warnFraction))
    expect(items.get("dot_r")).toMatchObject({ contextWindow: 200_000, compactionTrigger: Math.min(u.warnAbsoluteTokens, Math.floor(167_000 * u.warnFraction)) });
    expect(items.get("dot_o")).toMatchObject({ contextWindow: 100_000, compactionTrigger: Math.min(u.warnAbsoluteTokens, Math.floor(100_000 * u.warnFraction)) });
    expect(items.get("dot_u")).toMatchObject({ contextWindow: null, compactionTrigger: u.warnAbsoluteTokens });
    expect(items.get("dot_n")).toMatchObject({ contextWindow: null, compactionTrigger: null });
  });

  it("只改了窗口覆盖（不接替）：会话快照还是旧的，窗口和触发点按 Dot 现在的覆盖算；去掉覆盖的回到对方上报的（m5-spec 2.11）", async () => {
    const h = await makeHarness();
    put(h, (d) => {
      d.put("dots", fx.dot({ id: "dot_s", model: null, brain: { ...CODEX, contextWindow: 100_000 }, currentSessionId: "dss_s" }));
      d.put("dotSessions", fx.dotSession({ id: "dss_s", dotId: "dot_s", brain: CODEX, contextWindow: 200_000, autoCompactLimit: 167_000 }));
      d.put("dots", fx.dot({ id: "dot_c", model: null, brain: CODEX, currentSessionId: "dss_c" }));
      d.put("dotSessions", fx.dotSession({ id: "dss_c", dotId: "dot_c", brain: { ...CODEX, contextWindow: 100_000 }, contextWindow: 200_000, autoCompactLimit: 167_000 }));
    });
    const items = await list(h);
    const u = h.store.settings().usage;
    expect(items.get("dot_s")).toMatchObject({ contextWindow: 100_000, compactionTrigger: Math.min(u.warnAbsoluteTokens, Math.floor(100_000 * u.warnFraction)) });
    expect(items.get("dot_c")).toMatchObject({ contextWindow: 200_000, compactionTrigger: Math.min(u.warnAbsoluteTokens, Math.floor(167_000 * u.warnFraction)) });
  });
});
