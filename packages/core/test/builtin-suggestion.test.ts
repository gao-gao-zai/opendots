// SPDX-License-Identifier: GPL-3.0-or-later
import { BuiltinSuggestionAction, CommandBody, BUILTIN_RUNTIME_ID, builtinCapabilities } from "@opendots/contracts";
import { describe, expect, it } from "vitest";
import { setup, boot } from "./regress/helpers.ts";
import { ensureBuiltin, probeResult } from "./m4-a-helpers.ts";

function fixture() {
  const { s, rootWs } = setup();
  ensureBuiltin(s);
  s.run("user", { type: "runtime.update", payload: { runtimeId: BUILTIN_RUNTIME_ID, enabled: true, builtin: {
    model: { provider: "faux", modelId: "faux-1", reasoning: null, baseUrl: null, apiKeySecret: null, contextWindow: null }, maxModelRequests: 60, maxDurationMin: 30,
  } } });
  probeResult(s, BUILTIN_RUNTIME_ID, { state: "ready", capabilities: builtinCapabilities(), sandbox: { mode: "bwrap", available: true, reason: null } });
  const created = s.run("user", { type: "agent.create", payload: { workspaceId: rootWs, title: "建议测试", brief: "仅假模型", preset: "read_only", network: false, runtimeId: BUILTIN_RUNTIME_ID } });
  const agentId = (created.result as { agentId: string }).agentId;
  const agent = boot(s, agentId);
  return { s, agentId, generation: agent.generation };
}

describe("轻量助手建议的持久请求与用户动作", () => {
  it("严格白名单拒绝密钥/权限/任意URL和超出范围的预填", () => {
    for (const action of [ { type: "execute", command: "rm" }, { type: "open_settings", runtimeId: "rt:builtin", prefill: { apiKey: "secret" } }, { type: "open_runtime", runtimeId: "rt:builtin", url: "javascript:alert(1)" } ]) {
      expect(BuiltinSuggestionAction.safeParse(action).success).toBe(false);
    }
    expect(CommandBody.safeParse({ type: "builtin.suggest", payload: { agentId: "a", generation: 1, title: "", reason: "r", action: { type: "none" } } }).success).toBe(false);
  });
  it("提交不会探测或改设置，最多3条待处理；只有用户点击才能探测，一次处理后不能重放", () => {
    const { s, agentId, generation } = fixture();
    const payload = { agentId, generation, title: "重新检测", reason: "供用户决定", action: { type: "reprobe" as const, runtimeId: BUILTIN_RUNTIME_ID } };
    const before = s.state.effects({}).filter((e) => e.body.type === "runtime.probe").length;
    const first = s.run("mcp", { type: "builtin.suggest", payload });
    const requestId = (first.result as { requestId: string }).requestId;
    s.run("mcp", { type: "builtin.suggest", payload });
    s.run("mcp", { type: "builtin.suggest", payload });
    expect(s.try("mcp", { type: "builtin.suggest", payload })).toMatchObject({ ok: false, code: "limit_exceeded" });
    expect(s.state.effects({}).filter((e) => e.body.type === "runtime.probe").length).toBe(before);
    expect(s.try("dot", { type: "request.respond", payload: { requestId, by: "dot", optionId: "apply" } }).ok).toBe(false);
    s.run("user", { type: "request.respond", payload: { requestId, by: "user", optionId: "apply" } });
    expect(s.get("requests", requestId).status).toBe("resolved");
    expect(s.try("user", { type: "request.respond", payload: { requestId, by: "user", optionId: "apply" } }).ok).toBe(false);
    expect(s.try("mcp", { type: "builtin.suggest", payload: { ...payload, generation: generation + 1 } }).ok).toBe(false);
  });
  it("打开设置只记录导航决定，预填不会修改运行时；说明卡没有执行动作", () => {
    const { s, agentId, generation } = fixture();
    const name = s.get("agentRuntimes", BUILTIN_RUNTIME_ID).name;
    const r = s.run("mcp", { type: "builtin.suggest", payload: { agentId, generation, title: "修改显示名", reason: "可选", action: { type: "open_settings", runtimeId: BUILTIN_RUNTIME_ID, prefill: { name: "新名字" } } } });
    const requestId = (r.result as { requestId: string }).requestId;
    s.run("user", { type: "request.respond", payload: { requestId, by: "user", optionId: "apply" } });
    expect(s.get("agentRuntimes", BUILTIN_RUNTIME_ID).name).toBe(name);
    const note = s.run("mcp", { type: "builtin.suggest", payload: { agentId, generation, title: "请在网页上填密钥", reason: "平台无法代填", action: { type: "none" } } });
    const noteId = (note.result as { requestId: string }).requestId;
    expect(s.try("user", { type: "request.respond", payload: { requestId: noteId, by: "user", optionId: "apply" } }).ok).toBe(false);
    s.run("user", { type: "request.respond", payload: { requestId: noteId, by: "user", optionId: "dismiss" } });
  });
});
