// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 4 场景 90～92、101～103 的公用部分（m4-spec 12.5）：ACP Agent 都走 FakeAcp（真的 adapter-acp、真的子进程、
// 内存里的假智能体），检测也换成 FakeAcp 的假检测进程。条目、工作区、派活和批准都走真的命令或 Dot 的工具。
// 等待一律等事件（订阅总线、等假智能体的 prompt），不 sleep、不轮询。
import { existsSync, readFileSync, watch } from "node:fs";
import { join } from "node:path";
import { DEEPSEEK_HARNESS_RUNTIME_ID, type AgentRuntime } from "@opendots/contracts";
import { FakeAcp, Scenario, type ScenarioOptions } from "../src/index.ts";

/** 内置的 DeepSeek Harness 条目。 */
export const DSH = DEEPSEEK_HARNESS_RUNTIME_ID;
/** 存进密钥库的"真" DeepSeek 密钥：它不能出现在智能体进程的环境变量、参数和它能读的文件里（第 15 节第 1 条）。 */
export const DEEPSEEK_SECRET = "sk-deepseek-m4f-REAL-0123456789abcdef";

/** 给 Scenario.create 和 restart 的接线：createDrivers.acp 用 FakeAcp，检测（runtime.probe）也用它的假检测进程。 */
export function acpApp(fake: FakeAcp, extra: ScenarioOptions["app"] = {}): NonNullable<ScenarioOptions["app"]> {
  return { ...extra, createDrivers: { acp: fake.factory }, runtimeBindings: { ...extra.runtimeBindings, probeAcpRuntime: fake.probeRuntime } };
}

/** 建一个 ACP 场景：FakeAcp 接上驱动和检测。 */
export function acpScenario(fake: FakeAcp, opts: ScenarioOptions = {}): Promise<Scenario> {
  return Scenario.create({ ...opts, app: acpApp(fake, opts.app) });
}

/** 启用内置的 dsh 条目：先存密钥、选上它，再打开启用开关；启用附带一次检测（m4-spec 7.1），等检测结果回来。 */
export async function enableDsh(sc: Scenario, patch: Partial<NonNullable<AgentRuntime["modelApi"]>> = {}): Promise<AgentRuntime> {
  await sc.putSecret("deepseek", DEEPSEEK_SECRET);
  const rt = sc.get("agentRuntimes", DSH);
  await sc.run("user", { type: "runtime.update", payload: { runtimeId: DSH, enabled: true, modelApi: { ...rt.modelApi!, secretName: "deepseek", ...patch } } });
  await sc.until("dsh 检测完", () => sc.get("agentRuntimes", DSH).status.probedAt !== null);
  return sc.get("agentRuntimes", DSH);
}

/** 你加一个本地命令的 ACP 条目（m4-spec 2.3、3.7）并启用：默认只支持完全访问；启用附带一次检测。 */
export async function addLocalAcp(sc: Scenario, name: string): Promise<AgentRuntime> {
  const { runtimeId } = (await sc.run("user", {
    type: "runtime.create",
    payload: { kind: "acp", source: "local", name, launch: { command: "/usr/local/bin/fake-acp-agent", args: ["--acp"] } },
  })) as { runtimeId: string };
  await sc.run("user", { type: "runtime.update", payload: { runtimeId, enabled: true } });
  await sc.until(`${name} 检测完`, () => sc.get("agentRuntimes", runtimeId).status.probedAt !== null);
  return sc.get("agentRuntimes", runtimeId);
}

/** Dot 申请一个 worktree，等它建好。 */
export async function worktree(sc: Scenario, shortName: string): Promise<string> {
  const r = await sc.dotTool<{ workspaceId: string }>("workspace_request", { projectId: sc.projectId, kind: "worktree", shortName });
  await sc.until("worktree 建好", () => sc.get("workspaces", r.workspaceId).status === "ready");
  return r.workspaceId;
}

export interface SpawnResult {
  agentId: string;
  status: string;
  queuedReason: string | null;
  approvalRequestId: string | null;
  agent?: string;
  level?: string;
  note?: string;
}

/**
 * Dot 用 agent_spawn 派一个外部智能体的 Agent（工具集第 4 版的 agent 参数按名字选）。
 * 除了 Codex 的只读、工作区可写，派活都要你批准（m4-spec 3.5）：这里核对确实进了收件箱，再由你批准。
 */
export async function spawnApproved(sc: Scenario, args: Record<string, unknown>): Promise<SpawnResult> {
  const r = await sc.dotTool<SpawnResult>("agent_spawn", args as never);
  if (!r.approvalRequestId) throw new Error(`派活没有要你批准：${JSON.stringify(r)}`);
  await sc.run("user", { type: "request.respond", payload: { requestId: r.approvalRequestId, by: "user", optionId: "approve", text: null } });
  return r;
}

/** 等某个状态出现：每提交一个事件检查一次（不轮询），等到了再让系统停下来。 */
export async function reach(sc: Scenario, what: string, cond: () => boolean, timeoutMs?: number): Promise<void> {
  await sc.waitFor(what, cond, timeoutMs);
  await sc.settle();
  if (!cond()) throw new Error(`停下来以后又不满足了：${what}`);
}

export interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (v: T) => void;
}

export function deferred<T = void>(): Deferred<T> {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** 这个 Agent 的状态目录（<数据目录>/agents/<名字>/，名字是核心算好的 Agent.stateDir）。 */
export function stateDirOf(sc: Scenario, agentId: string): string {
  const a = sc.get("agents", agentId);
  if (!a.stateDir) throw new Error(`${agentId} 没有状态目录`);
  return join(sc.dataDir, "agents", a.stateDir);
}

/** 进程还在不在：僵尸进程（已经结束、还没被回收）算不在。 */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform !== "linux") return true;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
  } catch {
    return false;
  }
}

/** 等一个文件出现（inotify，不轮询）。 */
export function waitFile(file: string): Promise<void> {
  const dir = join(file, "..");
  return new Promise((resolve) => {
    if (existsSync(file)) return resolve();
    const w = watch(dir, () => {
      if (!existsSync(file)) return;
      w.close();
      resolve();
    });
    if (existsSync(file)) {
      w.close();
      resolve();
    }
  });
}

/** 把 Dot 的权限上限提到完全访问：本地命令的 ACP 条目默认只支持完全访问（m4-spec 3.7），派它要这个上限。 */
export async function fullAccessDot(sc: Scenario): Promise<void> {
  await sc.run("user", { type: "dot.update", payload: { dotId: sc.dotId, permissionCeiling: "full_access" } });
}

/** 某个 Agent 的所有智能体进程（按起的先后）。 */
export function processesOf(fake: FakeAcp, agentId: string): FakeAcp["processes"] {
  return fake.processes.filter((p) => p.spec.agentId === agentId);
}

/** 汇报服务的令牌（Authorization 头里 Bearer 后面那段）。 */
export function bearerOf(server: { headers: Record<string, string> } | null): string {
  const h = server?.headers.Authorization ?? "";
  if (!h.startsWith("Bearer ")) throw new Error(`汇报服务没带令牌：${JSON.stringify(server)}`);
  return h.slice("Bearer ".length);
}

/** 某个 Agent 的动作（effects 表，排查和"没有发过某种动作"用）。 */
export function effectTypes(sc: Scenario, agentId: string): string[] {
  const rows = sc.app.db.raw.prepare("SELECT effect_type FROM effects WHERE queue_key = ? ORDER BY created_at, rowid").all(`agent:${agentId}`) as { effect_type: string }[];
  return rows.map((r) => r.effect_type);
}
