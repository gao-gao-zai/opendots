// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 4 A 块的测试共用：补齐内置条目、加条目、记检测结果。
import { type AgentCapabilities, type CommandBodyInput, codexCapabilities } from "@opendots/contracts";
import { CoreSim } from "../src/testing.ts";

/** 一份能力：在 Codex 的常量上改几项。 */
export function caps(over: { steering?: AgentCapabilities["turns"]["steering"]; resumable?: boolean; supportsMcp?: boolean } = {}): AgentCapabilities {
  const c = codexCapabilities();
  if (over.steering) c.turns.steering = over.steering;
  if (over.resumable !== undefined) c.sessions.resumable = over.resumable;
  if (over.supportsMcp !== undefined) c.reports.supportsMcp = over.supportsMcp;
  return c;
}

export function ensureBuiltin(s: CoreSim) {
  return s.run("runtime", { type: "runtime.ensure_builtin", payload: {} });
}

export function putSecret(s: CoreSim, name: string) {
  s.run("user", { type: "secret.put", payload: { name, ciphertext: "c", nonce: "n" } });
}

export function probeResult(s: CoreSim, runtimeId: string, status: Record<string, unknown>) {
  return s.run("runtime", { type: "runtime.probe_result", payload: { runtimeId, status: { state: "ready", ...status } } } as CommandBodyInput);
}

/** 加一个本地命令的 ACP 条目、启用、检测为可用。levels：按档位填的设置（m4-spec 3.7）。 */
export function addAcp(
  s: CoreSim,
  name: string,
  opts: { levels?: Record<string, unknown>; capabilities?: AgentCapabilities; models?: string[]; state?: string } = {},
): string {
  const r = s.run("user", {
    type: "runtime.create",
    payload: { kind: "acp", source: "local", name, launch: { command: "/usr/bin/agent", levels: opts.levels ?? {} } },
  } as CommandBodyInput);
  const id = (r.result as { runtimeId: string }).runtimeId;
  s.run("user", { type: "runtime.update", payload: { runtimeId: id, enabled: true } });
  probeResult(s, id, { state: opts.state ?? "ready", models: opts.models ?? [], capabilities: opts.capabilities ?? caps({ steering: "none", resumable: false, supportsMcp: false }) });
  return id;
}

/** 启用内置的 Claude 条目（API 密钥）并检测为可用。 */
export function enableClaude(s: CoreSim, status: Record<string, unknown> = {}) {
  putSecret(s, "anthropic");
  s.run("user", {
    type: "runtime.update",
    payload: { runtimeId: "rt:claude", enabled: true, modelApi: { upstreamUrl: "https://api.anthropic.com", secretName: "anthropic", useProxy: true } },
  } as CommandBodyInput);
  probeResult(s, "rt:claude", { models: ["claude-sonnet-4-5", "claude-opus-4-1"], capabilities: caps({ steering: "after_tools" }), ...status });
}

/** 启用内置的 DeepSeek Harness 条目并检测为可用。 */
export function enableDsh(s: CoreSim, status: Record<string, unknown> = {}) {
  putSecret(s, "deepseek");
  s.run("user", {
    type: "runtime.update",
    payload: {
      runtimeId: "rt:acp:deepseek-harness",
      enabled: true,
      modelApi: { upstreamUrl: "https://api.deepseek.com/anthropic", secretName: "deepseek", useProxy: true, extraPaths: ["/v1/files"] },
    },
  } as CommandBodyInput);
  probeResult(s, "rt:acp:deepseek-harness", { models: ["DeepSeek V4"], capabilities: caps({ steering: "none", resumable: true, supportsMcp: true }), ...status });
}

/**
 * 和 regress 的 setup() 一样，但 Dot 的会话用指定版本的工具集（默认第 4 版：能选外部智能体，m4-spec 8.1）。
 * 返回 dotSpawn：以 Dot 的身份（从会话发的工具调用）派活。
 */
export function setupToolset(toolsetVersion = 4, opts: { maxAgents?: number } = {}) {
  const s = new CoreSim();
  if (opts.maxAgents) s.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: opts.maxAgents } } });
  const prj = s.run("user", {
    type: "project.create",
    payload: { name: "demo", rootPath: "/tmp/demo", isGitRepo: true, defaultBranch: "main" },
  }).result as { projectId: string; workspaceId: string };
  const dotId = (s.run("user", { type: "dot.create", payload: { workflowPolicy: "off", name: "小点", model: { provider: "faux", modelId: "faux-1" }, projectIds: [prj.projectId] } }).result as { dotId: string })
    .dotId;
  const rot = s.one("dot.session.rotate");
  s.run("runtime", {
    type: "dot.session.rotated",
    payload: { dotId, oldSessionId: null, newSession: { nonce: "abcd1234", systemPrompt: "sys", tools: [], toolsetVersion } },
  });
  s.succeed(rot);
  const rootWs = prj.workspaceId;
  const dotSpawn = (extra: Record<string, unknown> = {}) =>
    s.try("dot", { type: "agent.spawn", payload: { dotId, workspaceId: rootWs, title: "写代码", brief: "把 README 改好", preset: "workspace_write", ...extra } } as CommandBodyInput);
  return { s, dotId, projectId: prj.projectId, rootWs, dotSpawn };
}

/**
 * 起好一个刚建（或刚重新开会话）的 Agent，停下，再归档（agent.archive 不收还占着名额的）。
 * 启动结果里的线程编号：Claude 是派活时生成的会话编号（m4-spec 5.4），别的给一个假的。
 */
export function archiveAgent(s: CoreSim, agentId: string): void {
  const mine = (e: { body: { payload: unknown } }) => (e.body.payload as { agentId?: string; ownerId?: string }).agentId === agentId;
  const a = s.get("agents", agentId);
  s.succeed(s.one("agent.start", mine), { nativeThreadId: a.nativeThreadId ?? `thr-${agentId.slice(-4)}`, processId: `prc_${agentId.slice(-4)}`, headCommit: "c0ffee" });
  s.run("user", { type: "agent.stop", payload: { agentId, by: "user" } });
  if (s.get("agents", agentId).status === "stopping") {
    s.succeed(s.one("process.terminate", (e) => (e.body.payload as { ownerId?: string }).ownerId === agentId), { terminated: [] });
  }
  s.run("user", { type: "agent.archive", payload: { agentId } });
}
