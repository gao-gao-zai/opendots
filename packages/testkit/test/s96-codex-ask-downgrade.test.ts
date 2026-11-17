// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 96（m4-spec 3.2、3.4、8.1、12.5，第 15 节第 5 条）：在 Codex 上请求"每步审批"。
// Codex 不支持每步审批，按 3.4 降到它支持的、更严的最宽一档"只读"：派活结果写"实际用的是只读"，
// Agent 上记下请求的档位（levelRequested=ask）和实际的档位（preset=read_only），会话按只读开；
// 只读不联网的 Codex 不用你批准（3.5）。从不往宽里降：开出来的会话不是工作区可写。
import { afterEach, expect, test } from "vitest";
import type { FakeAgentSession } from "../src/index.ts";
import { CODEX_RUNTIME_ID, createM4Scenario, dotSpawn, waitUntil, type M4Scenario } from "./m4-rules-helpers.ts";

let m: M4Scenario | null = null;
afterEach(async () => {
  await m?.sc.close();
  m = null;
});

async function finish(sess: FakeAgentSession): Promise<void> {
  sess.message("看完了，没有改文件。");
  await sess.submitReport({ status: "done", summary: "看完了" });
  sess.endTurn("completed");
}

test("场景 96：在 Codex 上请求每步审批：降为只读，结果里写实际用的是只读，不用批准，会话按只读开", async () => {
  m = await createM4Scenario({ script: finish });
  const { sc } = m;

  // capabilities 里 Codex 的档位一行写明每步审批会降为只读（m4-spec 8.2）。
  const caps = await sc.dotTool<{ text: string }>("capabilities", {});
  const codexLine = caps.text.split("\n").find((l) => l.startsWith("- codex"));
  expect(codexLine).toContain("每步审批（降为只读）");

  // 不写 agent：默认条目就是 Codex。
  const r = await dotSpawn(sc, { title: "看看代码", preset: "ask" });
  expect(r.agentId).toBeDefined();
  // 结果里写实际的档位和说明；Codex 的结果不带 agent 字段（和以前一样）。
  expect(r.level).toBe("read_only");
  expect(r.note).toContain('实际用的是"只读"');
  expect(r.note).toContain('请求的是"每步审批"');
  expect(r.agent).toBeUndefined();
  // 只读、不联网的 Codex 不用批准，直接启动。
  expect(r.approvalRequestId).toBeNull();
  expect(r.queuedReason).toBeNull();
  expect(sc.find("requests", { kind: "spawn_approval" })).toHaveLength(0);

  const a = sc.get("agents", r.agentId!);
  expect(a).toMatchObject({ runtimeId: CODEX_RUNTIME_ID, driver: "codex", preset: "read_only", levelRequested: "ask", network: false, effectiveNetwork: false });

  await waitUntil(m, "Agent 跑完这一轮", () => sc.get("agents", a.id).status === "completed");
  // 会话按只读开：没有往宽里降成工作区可写。
  const sess = sc.codex.session(a.id)!;
  expect(sess.input.preset).toBe("read_only");
  expect(sess.input.network).toBe(false);
  expect(sc.codex.sessions).toHaveLength(1);
  expect(sc.deliveries({ kind: "agent_report", agentId: a.id })).toHaveLength(1);

  // 对照：直接请求只读的，不降档，结果里没有 level、note，Agent 上也没有 levelRequested。
  const plain = await dotSpawn(sc, { title: "再看看", preset: "read_only" });
  expect(plain).not.toHaveProperty("level");
  expect(plain).not.toHaveProperty("note");
  expect(sc.get("agents", plain.agentId!)).toMatchObject({ preset: "read_only", levelRequested: null });
  await waitUntil(m, "第二个 Agent 跑完", () => sc.get("agents", plain.agentId!).status === "completed");
});
