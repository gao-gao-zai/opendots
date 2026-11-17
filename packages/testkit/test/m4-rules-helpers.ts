// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 4 F 块"条目规则"一组场景（95～100、104、106）共用：建带假 ACP、假 Claude runner 的场景，启用内置条目，
// 让 Dot 派活，等异步的假智能体脚本跑完（汇报走真实的 MCP 服务，settle 等不到 HTTP）。只在 testkit/test 里，不改共享的外壳。
import { randomUUID } from "node:crypto";
import { CLAUDE_RUNTIME_ID, DEEPSEEK_HARNESS_RUNTIME_ID, type AgentRuntime } from "@opendots/contracts";
import { FakeAcp, FakeClaudeRunner, Scenario, type FakeAcpOptions, type FakeClaudeRunnerOptions, type ScenarioOptions } from "../src/index.ts";

export { CLAUDE_RUNTIME_ID, CODEX_RUNTIME_ID, DEEPSEEK_HARNESS_RUNTIME_ID } from "@opendots/contracts";

/** 一个场景加上两个假的外部智能体。 */
export interface M4Scenario {
  sc: Scenario;
  acp: FakeAcp;
  claude: FakeClaudeRunner;
}

/**
 * 建场景：Codex 照旧是 FakeCodex；ACP 条目用 FakeAcp（真的 adapter-acp），Claude 条目用 FakeClaudeRunner（真的 adapter-claude）。
 * 检测也换成假的进程（runtimeBindings 的 probeAcpRuntime、probeClaudeRuntime），检测流程本身是真的。
 */
export async function createM4Scenario(opts: ScenarioOptions & { acp?: FakeAcpOptions; claude?: FakeClaudeRunnerOptions } = {}): Promise<M4Scenario> {
  const { acp: acpOpts, claude: claudeOpts, app, ...rest } = opts;
  const acp = new FakeAcp(acpOpts);
  const claude = new FakeClaudeRunner(claudeOpts);
  const sc = await Scenario.create({
    ...rest,
    createDrivers: { acp: acp.factory, claude: claude.factory() },
    app: {
      ...app,
      runtimeBindings: { probeAcpRuntime: acp.probeRuntime, probeClaudeRuntime: claude.probeClaudeRuntime, ...app?.runtimeBindings },
      // 测试里不连网（注册表、npm 都用不到）。
      fetch: (() => Promise.reject(new Error("测试里不连网"))) as typeof globalThis.fetch,
    },
  });
  return { sc, acp, claude };
}

/** 等某个状态出现（每提交一个事件看一次，不轮询），再等系统停下来。用于等异步的假智能体脚本（MCP 汇报走 HTTP）。 */
export async function waitUntil(m: M4Scenario | Scenario, what: string, cond: () => boolean): Promise<void> {
  const sc = m instanceof Scenario ? m : m.sc;
  await sc.settle();
  await sc.waitFor(what, cond);
  if (!(m instanceof Scenario)) await m.claude.idle();
  await sc.settle();
  if (!cond()) throw new Error(`等到过又没了：${what}\n${sc.recentEvents(20)}`);
}

/** 这个条目记回来过几次检测结果（被接受的 runtime.probe_result 命令，按回执数）。 */
export function probeResults(sc: Scenario, runtimeId: string): number {
  return (
    sc.app.db.raw
      .prepare("SELECT result_json FROM command_receipts WHERE command_type = 'runtime.probe_result' AND status = 'accepted'")
      .all() as { result_json: string | null }[]
  ).filter((r) => r.result_json !== null && (JSON.parse(r.result_json) as { runtimeId?: string }).runtimeId === runtimeId).length;
}

/** 等条目检测完（runtime.probe 动作跑完、结果记回来）：before 是之前记回来的次数。 */
export async function waitProbed(m: M4Scenario, runtimeId: string, before: number): Promise<AgentRuntime> {
  await waitUntil(m, `${runtimeId} 检测完`, () => probeResults(m.sc, runtimeId) > before && m.sc.app.executor.runningEffectIds().length === 0);
  return m.sc.get("agentRuntimes", runtimeId);
}

/** 你点"重新检测"（POST /runtimes/:id/probe 走的命令），等结果记回来。 */
export async function reprobe(m: M4Scenario, runtimeId: string): Promise<AgentRuntime> {
  const before = probeResults(m.sc, runtimeId);
  await m.sc.run("user", { type: "runtime.probe", payload: { runtimeId } });
  return waitProbed(m, runtimeId, before);
}

/** 启用内置的 DeepSeek Harness：先存好它用的 DeepSeek 密钥（m4-spec 2.3），启用后等检测完。 */
export async function enableDsh(m: M4Scenario): Promise<AgentRuntime> {
  await m.sc.putSecret("deepseek", "sk-deepseek-scenario-secret");
  const before = probeResults(m.sc, DEEPSEEK_HARNESS_RUNTIME_ID);
  await m.sc.run("user", {
    type: "runtime.update",
    payload: {
      runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID,
      enabled: true,
      modelApi: { upstreamUrl: "https://api.deepseek.com/anthropic", secretName: "deepseek", useProxy: true, extraPaths: ["/v1/files"] },
    },
  });
  return waitProbed(m, DEEPSEEK_HARNESS_RUNTIME_ID, before);
}

/** 启用内置的 Claude（API 密钥模式）：先存好 Anthropic 的密钥，启用后等检测完。 */
export async function enableClaude(m: M4Scenario): Promise<AgentRuntime> {
  await m.sc.putSecret("anthropic", "sk-ant-scenario-secret");
  const before = probeResults(m.sc, CLAUDE_RUNTIME_ID);
  await m.sc.run("user", {
    type: "runtime.update",
    payload: { runtimeId: CLAUDE_RUNTIME_ID, enabled: true, modelApi: { upstreamUrl: "https://api.anthropic.com", secretName: "anthropic", useProxy: true } },
  });
  return waitProbed(m, CLAUDE_RUNTIME_ID, before);
}

/** 项目根目录的工作区。 */
export function rootWs(sc: Scenario): string {
  const ws = sc.find("workspaces", { kind: "project_root" })[0];
  if (!ws) throw new Error("没有项目根目录的工作区");
  return ws.id;
}

/** agent_spawn 的工具结果（被拒时只有 text）。 */
export interface SpawnResult {
  agentId?: string;
  status?: string;
  queuedReason?: string | null;
  approvalRequestId?: string | null;
  agent?: string;
  level?: string;
  note?: string;
  /** 被拒时工具结果不是 JSON，这里是 Dot 看到的拒绝说明。 */
  text?: string;
}

/** Dot 调一次 agent_spawn（默认在项目根目录、简报要求 submit_report）。 */
export function dotSpawn(sc: Scenario, args: { title: string } & Record<string, unknown>): Promise<SpawnResult> {
  return sc.dotTool<SpawnResult>("agent_spawn", {
    brief: `${args.title}。完成后用 submit_report 汇报。`,
    workspaceId: rootWs(sc),
    preset: "workspace_write",
    ...args,
  } as never);
}

/** 你回复派活的批准卡片。 */
export async function answerSpawn(sc: Scenario, requestId: string, optionId: "approve" | "reject", text: string | null = null): Promise<void> {
  await sc.run("user", { type: "request.respond", payload: { requestId, by: "user", optionId, text } });
}

/** 这个 Agent 名下登记过的进程（进程管理器真起过的）。 */
export function processesOf(sc: Scenario, agentId: string) {
  return sc.find("processes", { agentId });
}

/** 一个配对过的浏览器（照 s05 的写法）：带 Cookie 和 Origin 调 HTTP 接口；改东西的请求带一个新的 Idempotency-Key（命令编号）。 */
export async function pairedFetch(sc: Scenario): Promise<(method: string, path: string, body?: unknown) => Promise<Response>> {
  const http = sc.app.http;
  if (!http || !sc.app.pairing) throw new Error("场景没有起 HTTP：Scenario.create 时给 http: true");
  const base = `http://127.0.0.1:${http.port}`;
  const pair = await fetch(sc.app.pairing.issue(), { redirect: "manual" });
  if (pair.status !== 302) throw new Error(`配对失败：${pair.status}`);
  const cookie = pair.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  return (method, path, body) =>
    fetch(`${base}/api/v1${path}`, {
      method,
      headers: {
        cookie,
        origin: base,
        ...(method !== "GET" ? { "Idempotency-Key": `http-${randomUUID()}` } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
}

/**
 * 你加一个本地命令的 ACP 条目（m4-spec 2.3 的"填本地命令"），启用并等检测完。levels：按档位填的设置（3.7），
 * 不填就只支持完全访问。命令是假的：进程管理器换成睡觉的 node，ACP 走 FakeAcp 的假智能体。
 */
export async function addLocalAcp(m: M4Scenario, name: string, levels: Record<string, unknown> = {}): Promise<AgentRuntime> {
  const r = (await m.sc.run("user", {
    type: "runtime.create",
    payload: { kind: "acp", source: "local", name, launch: { command: `/opt/agents/${name}`, args: ["--acp"], levels } },
  } as never)) as { runtimeId: string };
  const before = probeResults(m.sc, r.runtimeId);
  await m.sc.run("user", { type: "runtime.update", payload: { runtimeId: r.runtimeId, enabled: true } });
  return waitProbed(m, r.runtimeId, before);
}
