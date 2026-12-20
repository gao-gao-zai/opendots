// SPDX-License-Identifier: GPL-3.0-or-later
import type { Agent } from "@opendots/contracts";
import { CoreSim } from "../../src/testing.ts";
export { CoreSim };
export const MODEL = { provider: "faux", modelId: "faux-1" };

export function setup(opts: { git?: boolean; maxAgents?: number } = {}) {
  const s = new CoreSim();
  if (opts.maxAgents) s.run("user", { type: "settings.update", payload: { patch: { maxConcurrentAgents: opts.maxAgents } } });
  const prj = s.run("user", {
    type: "project.create",
    payload: { name: "demo", rootPath: "/tmp/demo", isGitRepo: opts.git ?? true, defaultBranch: "main" },
  }).result as { projectId: string; workspaceId: string };
  const dotId = (s.run("user", { type: "dot.create", payload: { workflowPolicy: "off", name: "小点", model: MODEL, projectIds: [prj.projectId] } }).result as { dotId: string }).dotId;
  const rot = s.one("dot.session.rotate");
  s.run("runtime", {
    type: "dot.session.rotated",
    payload: { dotId, oldSessionId: null, newSession: { nonce: "abcd1234", systemPrompt: "sys", tools: [] } },
  });
  s.succeed(rot);
  return { s, dotId, projectId: prj.projectId, rootWs: prj.workspaceId };
}

export function spawn(s: CoreSim, dotId: string, workspaceId: string, extra: Record<string, unknown> = {}) {
  const r = s.run("user", {
    type: "agent.spawn",
    payload: { dotId, workspaceId, title: "写代码", brief: "把 README 改好", preset: "workspace_write", ...extra },
  });
  return r.result as { agentId: string; status: Agent["status"]; queuedReason: string | null; approvalRequestId: string | null };
}

export function boot(s: CoreSim, agentId: string, headCommit = "c0ffee") {
  const eff = s.one("agent.start", (e) => (e.body.payload as { agentId?: string }).agentId === agentId);
  s.succeed(eff, { nativeThreadId: `thr-${agentId.slice(-4)}`, processId: `prc_${agentId.slice(-4)}`, headCommit });
  const a = s.get("agents", agentId);
  s.ingest(agentId, { type: "turn.updated", turnId: a.currentTurnId!, status: "running", nativeTurnId: "t1" });
  return s.get("agents", agentId);
}

export function endTurn(s: CoreSim, agentId: string, status: "completed" | "interrupted" | "failed" = "completed", failure: any = null) {
  const a = s.get("agents", agentId);
  return s.ingest(agentId, { type: "turn.terminal", turnId: a.currentTurnId!, nativeTurnId: "t1", status, failure });
}

export function report(s: CoreSim, agentId: string) {
  const a = s.get("agents", agentId);
  s.run("mcp", { type: "agent.report.submit", payload: { agentId, generation: a.generation, report: { status: "done", summary: "改好了" } } });
}

export function deliveries(s: CoreSim, dotId: string, kind?: string) {
  return s.state.find("deliveries", { dotId }).filter((x: any) => !kind || x.kind === kind);
}

export function worktree(s: CoreSim, dotId: string, projectId: string, branch = "opendots/auth") {
  const r = s.run("dot", { type: "workspace.request", payload: { dotId, projectId, kind: "worktree", shortName: "auth" } }).result as { workspaceId: string };
  const eff = s.one("workspace.create_worktree", (e) => (e.body.payload as any).workspaceId === r.workspaceId);
  s.succeed(eff, { path: `/data/worktrees/${r.workspaceId}`, branch, headCommit: "base1" });
  return r.workspaceId;
}

export function question(id: string, extra: Record<string, unknown> = {}) {
  return {
    id, kind: "agent_question", status: "pending", nativeMethod: "item/tool/requestUserInput", nativeParams: {},
    title: "提问", body: "用哪个数据库？", hasFullText: true, isBlocking: false, options: [], itemNativeId: null, ...extra,
  };
}
