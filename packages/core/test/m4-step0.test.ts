// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 4 骨架（m4-spec 13.1）：新命令先是占位（拒绝"未实现"）、谁能发；派活时"每步审批"和别的条目还不接；
// 新 Agent、账号带上 Codex 的条目和能力；条目的增删投影进读模型；编号规则。
import { CODEX_CAPABILITIES, CODEX_RUNTIME_ID, PRESET_LABEL, PRESET_RANK, accountIdFor, type AgentRuntime } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { MemoryState, upcastEntity } from "../src/index.ts";
import { setup, spawn } from "./regress/helpers.ts";

const NOT_YET = "未实现（里程碑 4 骨架）";

describe("runtime.* 命令：先是占位", () => {
  const bodies = [
    { type: "runtime.create", payload: { kind: "acp", source: "local", name: "x", launch: { command: "/bin/x" } } },
    { type: "runtime.update", payload: { runtimeId: "rt:acp:x", enabled: false } },
    { type: "runtime.delete", payload: { runtimeId: "rt:acp:x" } },
    { type: "runtime.probe", payload: { runtimeId: "rt:acp:x" } },
    { type: "runtime.install", payload: { runtimeId: "rt:acp:x" } },
    { type: "runtime.ensure_builtin", payload: {} },
    { type: "runtime.probe_result", payload: { runtimeId: "rt:acp:x", status: { state: "ready" } } },
    { type: "runtime.install_result", payload: { runtimeId: "rt:acp:x", ok: true } },
  ] as const;

  it.each(bodies)("你发 $type：拒绝 invalid_state", (body) => {
    const { s } = setup();
    expect(s.try("user", body as never)).toMatchObject({ ok: false, code: "invalid_state", message: NOT_YET });
  });

  it("建、改、删、装只有你能发", () => {
    const { s } = setup();
    for (const body of bodies.filter((b) => ["runtime.create", "runtime.update", "runtime.delete", "runtime.install"].includes(b.type))) {
      expect(s.try("runtime", body as never), body.type).toMatchObject({ ok: false, code: "forbidden" });
      expect(s.try("dot", body as never), body.type).toMatchObject({ ok: false, code: "forbidden" });
    }
    expect(s.try("dot", bodies[3] as never)).toMatchObject({ ok: false, code: "forbidden" });
  });
});

describe("派活：每步审批和 Codex 以外的条目还不接", () => {
  it("preset=ask、runtimeId 不是 rt:codex 的拒绝；runtimeId=rt:codex 照旧", () => {
    const { s, dotId, rootWs } = setup();
    const body = (extra: Record<string, unknown>) => ({
      type: "agent.spawn",
      payload: { dotId, workspaceId: rootWs, title: "写代码", brief: "把 README 改好", preset: "workspace_write", ...extra },
    });
    expect(s.try("user", body({ preset: "ask" }) as never)).toMatchObject({ ok: false, code: "invalid_state", message: NOT_YET });
    expect(s.try("user", body({ runtimeId: "rt:claude" }) as never)).toMatchObject({ ok: false, code: "invalid_state", message: NOT_YET });
    const create = (extra: Record<string, unknown>) => ({ type: "agent.create", payload: { workspaceId: rootWs, title: "我建的", brief: "b", preset: "read_only", ...extra } });
    expect(s.try("user", create({ preset: "ask" }) as never)).toMatchObject({ ok: false, code: "invalid_state", message: NOT_YET });
    expect(s.try("user", create({ runtimeId: "rt:acp:deepseek-harness" }) as never)).toMatchObject({ ok: false, code: "invalid_state", message: NOT_YET });
    const { agentId } = spawn(s, dotId, rootWs, { runtimeId: CODEX_RUNTIME_ID });
    expect(s.get("agents", agentId)).toMatchObject({ runtimeId: CODEX_RUNTIME_ID, driver: "codex", levelRequested: null, stateDir: null, costUsd: null });
  });

  it("新 Agent 带 Codex 的条目和能力，effectiveNetwork 等于联网开关；默认账号也记上条目", () => {
    const { s, dotId, rootWs } = setup();
    const off = spawn(s, dotId, rootWs, { preset: "read_only" }).agentId;
    const on = spawn(s, dotId, rootWs, { preset: "read_only", network: true, dedupeKey: "net" }).agentId;
    expect(s.get("agents", off)).toMatchObject({ runtimeId: CODEX_RUNTIME_ID, capabilities: CODEX_CAPABILITIES, network: false, effectiveNetwork: false });
    expect(s.get("agents", on)).toMatchObject({ network: true, effectiveNetwork: true });
    for (const a of s.state.find("accounts", {})) expect(a).toMatchObject({ driver: "codex", runtimeId: CODEX_RUNTIME_ID });
  });
});

describe("老数据补默认值（m4-spec 13.2）", () => {
  it("没有里程碑 4 字段的 Agent：rt:codex、Codex 的能力、effectiveNetwork 照 network", () => {
    const on = upcastEntity("agents", { id: "ag_1", driver: "codex", network: true } as never) as unknown as Record<string, unknown>;
    expect(on).toMatchObject({ runtimeId: CODEX_RUNTIME_ID, levelRequested: null, effectiveNetwork: true, capabilities: CODEX_CAPABILITIES, stateDir: null, costUsd: null });
    expect((upcastEntity("agents", { id: "ag_2", network: false } as never) as unknown as Record<string, unknown>)["effectiveNetwork"]).toBe(false);
    // 每个实体一份自己的能力，改了不影响常量。
    expect(on["capabilities"]).not.toBe(CODEX_CAPABILITIES);
    expect((upcastEntity("accounts", { id: "acc_1", driver: "codex" } as never) as unknown as Record<string, unknown>)["runtimeId"]).toBe(CODEX_RUNTIME_ID);
  });

  it("新事件里给了的不动", () => {
    const a = { id: "ag_1", network: true, effectiveNetwork: false } as never;
    expect((upcastEntity("agents", a) as unknown as Record<string, unknown>)["effectiveNetwork"]).toBe(false);
  });
});

describe("条目的投影", () => {
  it("runtime.updated 写进 agentRuntimes，runtime.deleted 删掉", () => {
    const mem = new MemoryState();
    const rt = { id: "rt:acp:x", kind: "acp", name: "x", source: "local", enabled: true, accountId: "acc:acp:x", status: { state: "unknown" } } as unknown as AgentRuntime;
    mem.applyEvent({ type: "runtime.updated", payload: rt });
    expect(mem.get("agentRuntimes", "rt:acp:x")).toEqual(rt);
    mem.applyEvent({ type: "runtime.deleted", payload: { id: "rt:acp:x" } });
    expect(mem.get("agentRuntimes", "rt:acp:x")).toBeNull();
  });
});

describe("契约：档位、编号", () => {
  it("四档从严到宽，ask 叫每步审批", () => {
    expect(Object.entries(PRESET_RANK).sort((a, b) => a[1] - b[1]).map(([k]) => k)).toEqual(["read_only", "ask", "workspace_write", "full_access"]);
    expect(PRESET_LABEL.ask).toBe("每步审批");
  });

  it("accountIdFor：Codex 沿用老的默认账号，别的按条目编号", () => {
    expect(accountIdFor("rt:codex")).toBe("acc:codex:default");
    expect(accountIdFor("rt:claude")).toBe("acc:claude");
    expect(accountIdFor("rt:acp:deepseek-harness")).toBe("acc:acp:deepseek-harness");
    expect(accountIdFor("rt_0190abcd")).toBe("acc:rt_0190abcd");
  });
});
