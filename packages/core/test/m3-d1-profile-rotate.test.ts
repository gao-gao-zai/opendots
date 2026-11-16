// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 3 D1 块：dot.session.rotated 把 profile_rev 不大于新系统提示词那一版的档案投递作废（m3-spec 6.3、8.2）；
// batchIsPlatformOnly 认 memory_changed（6.3）。
import { describe, expect, it } from "vitest";
import { TOOLSET_VERSION, type Delivery } from "@opendots/contracts";
import { Draft } from "../src/draft.ts";
import { batchIsPlatformOnly } from "../src/envelope.ts";
import { STALE_PROFILE_DROPPED_REASON } from "../src/handlers/dot.ts";
import { CoreSim, createDot } from "./m2-a-helpers.ts";

let mutations = 0;
function putDelivery(s: CoreSim, x: Partial<Delivery> & { id: string; dotId: string }): void {
  const d = new Draft(s.state, { now: s.now, newId: (k) => s.newId(k) });
  d.put("deliveries", {
    sessionId: null,
    status: "held",
    kind: "user_profile",
    source: "platform",
    attrs: {},
    text: `正文 ${x.id}`,
    agentId: null,
    droppedReason: null,
    createdAt: s.now,
    deliveredAt: null,
    ...x,
  });
  s.state.apply(d.output(), `cmd:mutate:d1:${++mutations}`, s.now);
}

function rotate(s: CoreSim, dotId: string, profileRev?: number) {
  const dot = s.get("dots", dotId);
  return s.run("runtime", {
    type: "dot.session.rotated",
    payload: {
      dotId,
      oldSessionId: dot.currentSessionId,
      newSession: { nonce: "nonce9999", systemPrompt: "sys", tools: [], toolsetVersion: TOOLSET_VERSION, ...(profileRev !== undefined ? { profileRev } : {}) },
    },
  });
}

describe("换会话作废旧的档案投递", () => {
  it("held / pending 的 user_profile、platform_notice 里 profile_rev 不大于新会话的作废，其他不动", () => {
    const s = new CoreSim();
    const dot = createDot(s, { name: "前端", charter: "做前端" });
    const other = createDot(s, { name: "后端", charter: "做后端" });
    putDelivery(s, { id: "dlv_1", dotId: dot, kind: "user_profile", status: "held", attrs: { profile_rev: "1" } });
    putDelivery(s, { id: "dlv_2", dotId: dot, kind: "platform_notice", status: "pending", attrs: { profile_rev: "2" } });
    putDelivery(s, { id: "dlv_3", dotId: dot, kind: "user_profile", status: "pending", attrs: { profile_rev: "3" } });
    putDelivery(s, { id: "dlv_n", dotId: dot, kind: "platform_notice", status: "pending", attrs: {} });
    putDelivery(s, { id: "dlv_x", dotId: dot, kind: "platform_notice", status: "held", attrs: { profile_rev: "-1" } });
    putDelivery(s, { id: "dlv_a", dotId: dot, kind: "agent_report", source: "agent", status: "held", attrs: { profile_rev: "1" } });
    putDelivery(s, { id: "dlv_d", dotId: dot, kind: "user_profile", status: "delivered", attrs: { profile_rev: "1" } });
    putDelivery(s, { id: "dlv_o", dotId: other, kind: "user_profile", status: "held", attrs: { profile_rev: "1" } });

    rotate(s, dot, 2);
    const st = (id: string) => s.get("deliveries", id);
    expect(st("dlv_1").status).toBe("dropped");
    expect(st("dlv_1").droppedReason).toBe(STALE_PROFILE_DROPPED_REASON);
    expect(st("dlv_2").status).toBe("dropped");
    expect(st("dlv_3").status).toBe("pending");
    expect(st("dlv_n").status).toBe("pending");
    expect(st("dlv_x").status).toBe("held");
    expect(st("dlv_a").status).toBe("held");
    expect(st("dlv_d").status).toBe("delivered");
    // 别的 Dot 的投递不动。
    expect(st("dlv_o").status).toBe("held");
  });

  it("没带 profileRev（旧版 runtime，默认 0）时什么都不作废", () => {
    const s = new CoreSim();
    const dot = createDot(s, { name: "前端", charter: "做前端" });
    putDelivery(s, { id: "dlv_1", dotId: dot, kind: "user_profile", attrs: { profile_rev: "0" } });
    rotate(s, dot);
    expect(s.get("deliveries", "dlv_1").status).toBe("held");
  });
});

describe("batchIsPlatformOnly 认 memory_changed（m3-spec 6.3）", () => {
  const dl = (kind: Delivery["kind"], source: Delivery["source"] = "platform"): Delivery => ({
    id: `dlv_${kind}_${source}`,
    dotId: "dot_1",
    sessionId: null,
    status: "pending",
    kind,
    source,
    attrs: {},
    text: "x",
    agentId: null,
    droppedReason: null,
    createdAt: "2026-11-15T10:00:00.000Z",
    deliveredAt: null,
  });
  it("平台通知和记忆变更算平台消息，档案和别的来源不算", () => {
    expect(batchIsPlatformOnly([dl("memory_changed")])).toBe(true);
    expect(batchIsPlatformOnly([dl("platform_notice"), dl("memory_changed")])).toBe(true);
    expect(batchIsPlatformOnly([dl("user_profile")])).toBe(false);
    expect(batchIsPlatformOnly([dl("memory_changed"), dl("user_message", "user")])).toBe(false);
    expect(batchIsPlatformOnly([])).toBe(false);
  });
});
