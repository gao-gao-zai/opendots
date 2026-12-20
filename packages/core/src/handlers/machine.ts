// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 7（m7-spec 12.2）：机器的命令。K3 块：登记、改、删、确认指纹和身份、连接、断开、装 SDK、重新探测，
// 以及连接管理报来的指纹和事实（machine.host_key_result、machine.facts）。
// K4 块：连接状态（machine.link，4.6 断线、3.5 身份变了）、重连后的清理结果（machine.cleaned，4.4）、放弃进程（4.5）。
// L1 块：在服务器上 clone（project.clone，第 10 节）：校验后排一个 project.clone 动作；clone 好的结果回来时照 project.create 登记（results.ts）。
// 除了四条平台内部的，全部只有你能发（decide.ts 的 USER_ONLY_COMMANDS，D-352）；平台内部的四条只认 actor=runtime。
import {
  CLONE_TMP_MARK,
  cloneBranchProblem,
  cloneDefaultName,
  cloneUrlProblem,
  REMOTE_RUNTIME_KINDS,
  remoteRuntimeId,
  remoteRuntimeName,
  type AgentRuntime,
  type AgentStatus,
  type Agent,
  type CommandType,
  type Machine,
  type MachineIdentity,
  type MachinePendingCleanup,
  type ManagedProcess,
  type Workspace,
} from "@opendots/contracts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import { sha256Hex } from "../sha256.ts";
import { clip, deliver, must, notify, oneLine, reject } from "./helpers.ts";
import { onMachineLost } from "./lifecycle.ts";
import { markProcessExited } from "./process.ts";
import { queueProbe } from "./runtime.ts";
import { remoteRuntimeRecord, runtimeByName } from "./runtime-records.ts";

/** 第 7 个里程碑新加的命令。 */
export const MACHINE_COMMANDS = [
  "machine.create",
  "machine.update",
  "machine.delete",
  "machine.confirm_host_key",
  "machine.confirm_identity",
  "machine.connect",
  "machine.disconnect",
  "machine.abandon_processes",
  "machine.install_claude_sdk",
  "machine.refresh",
  "project.clone",
  "machine.host_key_result",
  "machine.link",
  "machine.facts",
  "machine.cleaned",
] as const satisfies readonly CommandType[];

/** 只有你能发的（m7-spec 12.2，D-352）：放进 USER_ONLY_COMMANDS，不进 CLIENT_COMMAND_SCOPE，管理员令牌、Dot 都发不了。 */
export const MACHINE_USER_COMMANDS = [
  "machine.create",
  "machine.update",
  "machine.delete",
  "machine.confirm_host_key",
  "machine.confirm_identity",
  "machine.connect",
  "machine.disconnect",
  "machine.abandon_processes",
  "machine.install_claude_sdk",
  "machine.refresh",
  "project.clone",
] as const satisfies readonly (typeof MACHINE_COMMANDS)[number][];

/** 平台内部的（连接管理报结果，m7-spec 12.2）：只认 actor=runtime。 */
export const MACHINE_PLATFORM_COMMANDS = ["machine.host_key_result", "machine.link", "machine.facts", "machine.cleaned"] as const satisfies readonly (typeof MACHINE_COMMANDS)[number][];

type MachineCommand = (typeof MACHINE_COMMANDS)[number];
type H = Pick<HandlerMap, MachineCommand>;

// ---------- 别的处理函数也用的小工具 ----------

/**
 * 项目在哪台机器上（m7-spec 3.2 的 machineOf）：null 是本机。项目找不到、远端项目的机器记录不在，都拒绝，绝不回落本机。
 */
export function projectMachineId(d: Draft, projectId: string): string | null {
  const prj = must(d, "projects", projectId, "项目");
  const machineId = prj.machineId ?? null;
  if (machineId !== null && !d.get("machines", machineId)) reject("not_found", `项目「${clip(prj.name, 60)}」所在的服务器 ${machineId} 已经不在了`);
  return machineId;
}

/** 工作区在哪台机器上：照项目推（Workspace.machineId 只是冗余的一份），null 是本机。 */
export function workspaceMachineId(d: Draft, ws: Pick<Workspace, "projectId">): string | null {
  return projectMachineId(d, ws.projectId);
}

/** 写给人看的机器名：记录不在时写编号。 */
export function machineLabel(d: Draft, machineId: string): string {
  return d.get("machines", machineId)?.name ?? machineId;
}

/**
 * 实例编号（m7-spec 3.4，D-351）：32 位小写十六进制，由命令里生成的编号推出来（决策函数里不能用随机数），
 * 经 remote.instance_created 投影，重放、搬数据目录后不变。
 */
function newInstanceId(d: Draft): string {
  return sha256Hex(`opendots-remote-instance\0${d.newId("machine")}`).slice(0, 32);
}

/** 机器名会让远端条目名（"Codex@<名字>""Claude@<名字>"）和已有条目撞上的（m7-spec 8.1，照 runtimeByName 的判重）。 */
function runtimeNameCollision(d: Draft, name: string): string | null {
  for (const kind of REMOTE_RUNTIME_KINDS) {
    const runtimeName = remoteRuntimeName(kind, name);
    if (runtimeByName(d, runtimeName)) return runtimeName;
  }
  return null;
}

/** 删机器时留着的条目的新名字："Codex@gpu1（服务器已删除）"，撞了加序号。已经改过的不再改。 */
function retiredRuntimeName(d: Draft, rt: AgentRuntime): string {
  if (rt.name.endsWith("）") && rt.name.includes("（服务器已删除")) return rt.name;
  for (let n = 1; ; n++) {
    const name = `${rt.name}（服务器已删除${n === 1 ? "" : ` ${n}`}）`;
    if (!runtimeByName(d, name)) return name;
  }
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const x = new Set(a);
  const y = new Set(b);
  return x.size === y.size && [...x].every((v) => y.has(v));
}

function sameIdentity(a: MachineIdentity, b: MachineIdentity): boolean {
  return a.machineIdHash === b.machineIdHash && a.uid === b.uid;
}

function save(d: Draft, m: Machine, patch: Partial<Machine>): Machine {
  return d.put("machines", { ...m, ...patch, updatedAt: d.now });
}

function connectEffect(d: Draft, machineId: string, action: "connect" | "disconnect" | "reconnect"): void {
  d.effect({ type: "machine.connect", payload: { machineId, action } });
}

/** 能不能连（机器页的"连接"按钮、确认指纹和身份后的自动连接）：不能的写原因。 */
function connectBlocker(m: Machine): string | null {
  if (!m.enabled) return `服务器 ${m.name} 已停用，先启用它`;
  if (m.pendingHostKeys !== null) return m.hostKeys.length > 0 ? `服务器 ${m.name} 的主机指纹变了，先核对新指纹` : `先核对服务器 ${m.name} 的主机指纹`;
  if (m.hostKeys.length === 0) return `还没拿到服务器 ${m.name} 的主机指纹`;
  if (m.pendingIdentity !== null || m.link.state === "identity_changed") return `服务器 ${m.name} 的身份变了，先在机器页确认`;
  return null;
}

/** 这台机器上还没做完的、本块的动作（machine:<编号> 队列）。 */
function machineEffects(d: Draft, machineId: string, types?: readonly ("machine.probe" | "machine.connect" | "machine.install_sdk" | "project.clone")[]) {
  return d.effects({ queueKey: `machine:${machineId}`, status: ["pending", "running"], ...(types ? { type: [...types] } : {}) });
}

function requirePlatform(cmd: { actor: string }, type: string): void {
  if (cmd.actor !== "runtime") reject("forbidden", `${type} 只由平台内部提交`);
}

/** 机器已经删了：平台内部报来的结果跳过（照 machine.host_key_result）。 */
function skipDeleted(d: Draft, commandType: MachineCommand, machineId: string): void {
  d.emit({ type: "timer.skipped", payload: { commandType, objectId: machineId, reason: "服务器已经删了" } });
}

/** 这台机器上本机库里还是 running 的进程记录（m7-spec 4.4 第 4 条：本机只认这些编号）。 */
function runningOnMachine(d: Draft, machineId: string): ManagedProcess[] {
  return d.find("processes", { machineId, status: "running" });
}

/** 身份等你确认（m7-spec 3.5）：不认这次的清理结果，不放锁、不派活。 */
function identityPending(m: Machine): boolean {
  return m.pendingIdentity !== null || m.link.state === "identity_changed";
}

/** 写给人看的 Agent 名单（最多列 5 个）。 */
function agentNames(agents: readonly Agent[]): string {
  const head = agents.slice(0, 5).map((a) => `「${oneLine(a.title, 60)}」`).join("、");
  return agents.length > 5 ? `${head} 等 ${agents.length} 个` : head;
}

/** 按 Dot 分组投一条平台消息；没有 Dot 的 Agent 各给你一条通知（m2-spec 6.2）。 */
function tellDots(d: Draft, agents: readonly Agent[], text: (group: readonly Agent[]) => string, attrs: Record<string, string>): void {
  const byDot = new Map<string, Agent[]>();
  for (const a of agents) {
    if (!a.dotId) {
      notify(d, "agent_update", `Agent「${oneLine(a.title, 120)}」有新情况`, clip(text([a]), 500), { agentId: a.id });
      continue;
    }
    if (a.workOrderId && d.get("workOrders", a.workOrderId)?.managed) {
      deliver(d, { dotId: a.dotId, kind: "platform_notice", source: "platform", text: text([a]), attrs, agentId: a.id });
      continue;
    }
    const l = byDot.get(a.dotId) ?? [];
    l.push(a);
    byDot.set(a.dotId, l);
  }
  for (const [dotId, group] of byDot) deliver(d, { dotId, kind: "platform_notice", source: "platform", text: text(group), attrs });
}

/**
 * 断线（m7-spec 4.6 第 1～3 条）：lostProcessIds 涉及的所有 Agent（只认这台机器上 running 的记录），外加这台机器上
 * 会话还记着加载的 Agent（会话一定随连接断了）、starting 和 finishing 的 Agent，先把 sessionLoaded 置成 false 再按状态处理（lifecycle.ts 的 onMachineLost）。
 * 进程记录不改，写锁照旧不放。返回停下的 Agent 数（starting、running、waiting、finishing 的）。
 */
function machineLost(d: Draft, m: Machine, lostProcessIds: readonly string[]): { stopped: number; ignored: string[] } {
  const running = new Map(runningOnMachine(d, m.id).map((p) => [p.id, p]));
  const ignored = lostProcessIds.filter((id) => !running.has(id));
  const agentIds = new Set<string>();
  for (const id of lostProcessIds) {
    const proc = running.get(id);
    if (proc?.agentId) agentIds.add(proc.agentId);
  }
  for (const a of d.find("agents", { machineId: m.id, sessionLoaded: true })) agentIds.add(a.id);
  // 还没有进程记录的 starting（开会话做到一半，N1 复核 LIFE-2），以及重启后对账接着收尾、进程和会话都不在的 finishing
  // （启动时补报的 offline 不带 lostProcessIds，LIFE-4）：一样照 4.6 停下，不然断线期间一直占着并发名额和写锁。
  for (const a of d.find("agents", { machineId: m.id, status: ["starting", "finishing"] })) agentIds.add(a.id);
  let stopped = 0;
  for (const id of [...agentIds].sort()) {
    if (!d.get("agents", id)) continue;
    if (onMachineLost(d, id, m.name) === "stopped") stopped++;
  }
  return { stopped, ignored };
}

/** 运行中的（要停下才能删机器）：照 4.5 末、4.6 第 2 条，会话还加载着的也算。 */
const LIVE_ON_MACHINE: ReadonlySet<AgentStatus> = new Set<AgentStatus>(["queued", "starting", "running", "waiting", "finishing", "stopping", "limited"]);

export const machineHandlers: H = {
  /**
   * 登记机器（m7-spec 2.1、12.1）：名字唯一、登记后不能改；"Codex@<名字>""Claude@<名字>"不能和已有条目名撞（8.1，D-347）。
   * 第一次登记时生成实例编号（3.4）。登记后用一个不登录的 ssh 去拿主机指纹（machine.probe host_key）。
   */
  "machine.create"(d, cmd) {
    const p = cmd.body.payload;
    if (d.find("machines", { name: p.name }, { limit: 1 }).length > 0) reject("conflict", `已经有叫「${p.name}」的服务器了`);
    const collision = runtimeNameCollision(d, p.name);
    if (collision) reject("conflict", `服务器名「${p.name}」会让外部智能体「${collision}」和已有的重名：换一个服务器名`);
    const id = d.newId("machine");
    const m: Machine = {
      id,
      name: p.name,
      sshAlias: p.sshAlias,
      port: p.port,
      singleUserAck: true,
      enabled: true,
      hostKeys: [],
      pendingHostKeys: null,
      link: { state: "unknown", reason: null, since: d.now },
      lastReadyAt: null,
      facts: null,
      identity: null,
      pendingIdentity: null,
      pendingCleanup: null,
      settings: p.settings,
      createdAt: d.now,
      updatedAt: d.now,
    };
    d.put("machines", m);
    // 实例编号只在第一次 machine.create 时生成（3.4）；投影也只认第一条（K2 的 keepExisting）。
    let instanceId = d.platformState("remote_instance")?.instanceId ?? null;
    if (instanceId === null) {
      instanceId = newInstanceId(d);
      d.emit({ type: "remote.instance_created", payload: { instanceId } });
    }
    d.effect({ type: "machine.probe", payload: { machineId: id, what: "host_key" } });
    d.result = { machineId: id, instanceId };
  },

  /**
   * 改 ssh 别名、端口、启用开关、机器设置（m7-spec 12.2）。名字不能改（D-347），合同里就没有这一项。
   * 停用就断开；启用就连（能连的话）。别名、端口、设置改了不自动重连（断线就停，会杀掉上面的 Agent），下次连接时生效。
   */
  "machine.update"(d, cmd) {
    const p = cmd.body.payload;
    const m = must(d, "machines", p.machineId, "服务器");
    const settings = { ...m.settings };
    if (p.settings?.paths !== undefined) settings.paths = p.settings.paths;
    if (p.settings?.proxy !== undefined) settings.proxy = p.settings.proxy;
    if (p.settings?.inheritEnv !== undefined) settings.inheritEnv = p.settings.inheritEnv;
    if (p.settings?.maxConcurrentHostAgents !== undefined) settings.maxConcurrentHostAgents = p.settings.maxConcurrentHostAgents;
    const next = save(d, m, {
      sshAlias: p.sshAlias ?? m.sshAlias,
      port: p.port === undefined ? m.port : p.port,
      enabled: p.enabled ?? m.enabled,
      settings,
    });
    if (m.enabled && !next.enabled) connectEffect(d, m.id, "disconnect");
    if (!m.enabled && next.enabled && !connectBlocker(next)) connectEffect(d, m.id, "connect");
    const connectionChanged =
      next.sshAlias !== m.sshAlias || next.port !== m.port || JSON.stringify(next.settings.paths) !== JSON.stringify(m.settings.paths) ||
      JSON.stringify(next.settings.proxy) !== JSON.stringify(m.settings.proxy) || JSON.stringify(next.settings.inheritEnv) !== JSON.stringify(m.settings.inheritEnv);
    d.result = { machineId: m.id, appliesOnReconnect: next.enabled && connectionChanged && m.link.state === "ready" };
  },

  /**
   * 删机器（m7-spec 4.5 末、4.8）：这台机器上有 running 的进程记录就拒绝（先等清掉或者放弃）；还有没停下的 Agent 也拒绝。
   * 这台机器的条目没有 Agent 用的一起删（8.1），有 Agent 用的（已归档的也算，m4-spec 2.3）停用留着。
   * 本块的动作（machine:<编号> 队列）取消，再断开。服务器上的 clients/<实例编号>/ 不删（第 20 节第 9 题）。
   */
  "machine.delete"(d, cmd) {
    const m = must(d, "machines", cmd.body.payload.machineId, "服务器");
    const running = d.find("processes", { machineId: m.id, status: "running" });
    if (running.length > 0) {
      reject("invalid_state", `服务器 ${m.name} 上还有 ${running.length} 个进程没确认清掉：先等重新连上清掉，或者在机器页放弃这些进程`);
    }
    const live = d.find("agents", { machineId: m.id }).filter((a) => LIVE_ON_MACHINE.has(a.status) || a.sessionLoaded);
    if (live.length > 0) {
      reject("invalid_state", `服务器 ${m.name} 上还有 ${live.length} 个 Agent 没停下：${live.slice(0, 5).map((a) => `「${clip(a.title, 40)}」`).join("、")}。先停止它们`);
    }
    for (const kind of REMOTE_RUNTIME_KINDS) {
      const rt = d.get("agentRuntimes", remoteRuntimeId(kind, m.id));
      if (!rt) continue;
      if (d.count("agents", { runtimeId: rt.id }) === 0) d.emit({ type: "runtime.deleted", payload: { id: rt.id } });
      // 停用留着，名字改掉：条目名全局唯一，留着"Codex@<名>"以后就登记不了同名的服务器（Agent 删不掉，条目也删不掉）
      else d.put("agentRuntimes", { ...rt, enabled: false, name: retiredRuntimeName(d, rt), updatedAt: d.now });
    }
    // 只有你能改 Dot 的 hostMachineIds（m7-spec 11.1）；机器没了，留着的编号也没用。
    for (const dot of d.find("dots", {})) {
      if ((dot.hostMachineIds ?? []).includes(m.id)) d.update("dots", dot.id, { hostMachineIds: dot.hostMachineIds.filter((x) => x !== m.id) });
    }
    for (const e of machineEffects(d, m.id)) d.cancelEffect(e);
    d.emit({ type: "machine.deleted", payload: { id: m.id } });
    connectEffect(d, m.id, "disconnect");
    d.result = { machineId: m.id, instanceId: d.platformState("remote_instance")?.instanceId ?? null };
  },

  /**
   * 指纹对得上（m7-spec 2.2）：把 pendingHostKeys 转成 hostKeys。fingerprints 是你确认时看到的那几行，对不上就拒绝
   * （确认期间指纹又变了）。确认后自动连一次（2.3）。
   */
  "machine.confirm_host_key"(d, cmd) {
    const p = cmd.body.payload;
    const m = must(d, "machines", p.machineId, "服务器");
    if (m.pendingHostKeys === null) reject("invalid_state", `服务器 ${m.name} 没有等你确认的主机指纹`);
    if (!sameSet(m.pendingHostKeys, p.fingerprints)) reject("conflict", `服务器 ${m.name} 的主机指纹又变了，请重新核对`);
    const link = m.link.state === "host_key_changed" ? { state: "unknown" as const, reason: null, since: d.now } : m.link;
    const next = save(d, m, { hostKeys: [...m.pendingHostKeys], pendingHostKeys: null, link });
    if (!connectBlocker(next)) connectEffect(d, m.id, "connect");
    d.result = { machineId: m.id };
  },

  /**
   * 身份变了、你确认（m7-spec 3.5）：pendingIdentity 转成 identity，重新连一次，照 4.4 清理；清不到的旧记录照 4.5 由你放弃。
   * identity 是你确认时看到的新身份，和 pendingIdentity 对不上就拒绝。
   */
  "machine.confirm_identity"(d, cmd) {
    const p = cmd.body.payload;
    const m = must(d, "machines", p.machineId, "服务器");
    if (m.pendingIdentity === null) reject("invalid_state", `服务器 ${m.name} 没有等你确认的身份`);
    if (!sameIdentity(m.pendingIdentity, p.identity)) reject("conflict", `服务器 ${m.name} 的身份又变了，请重新核对`);
    const link = m.link.state === "identity_changed" ? { state: "unknown" as const, reason: null, since: d.now } : m.link;
    // 身份变了可能是另一台机器（重装了、别名指到了别处）：上一台的沙箱探测结果不算，连上后重新探测完才派 Codex（8.3，N1 复核第 1 条）
    const facts = m.facts === null ? null : { ...m.facts, sandbox: null };
    const next = save(d, m, { identity: { ...m.pendingIdentity }, pendingIdentity: null, link, facts });
    if (!connectBlocker(next)) connectEffect(d, m.id, "reconnect");
    d.result = { machineId: m.id };
  },

  /**
   * 手动连接（m7-spec 4.7）：马上试、重置退避。还没拿到指纹的（上次没拿到）重新去拿；
   * 指纹、身份等你确认的，停用的，拒绝并写原因。
   */
  "machine.connect"(d, cmd) {
    const m = must(d, "machines", cmd.body.payload.machineId, "服务器");
    if (m.enabled && m.hostKeys.length === 0 && m.pendingHostKeys === null) {
      if (machineEffects(d, m.id, ["machine.probe"]).length === 0) d.effect({ type: "machine.probe", payload: { machineId: m.id, what: "host_key" } });
      save(d, m, {});
      d.result = { machineId: m.id, fetchingHostKey: true };
      return;
    }
    const why = connectBlocker(m);
    if (why) reject("invalid_state", why);
    save(d, m, {});
    connectEffect(d, m.id, "connect");
    d.result = { machineId: m.id, fetchingHostKey: false };
  },

  /** 手动断开（m7-spec 12.2）：断线就停，上面的 Agent 会停下（4.6）；之后不自动重连，等你点"连接"。 */
  "machine.disconnect"(d, cmd) {
    const m = must(d, "machines", cmd.body.payload.machineId, "服务器");
    save(d, m, {});
    connectEffect(d, m.id, "disconnect");
    d.result = { machineId: m.id };
  },

  /**
   * 让服务器装 Claude Agent SDK（m7-spec 8.2）：要连着；网页先提示 Anthropic 的商业条款，你点了才发。
   * 已经排着、正在装的不重复排。
   */
  "machine.install_claude_sdk"(d, cmd) {
    const m = must(d, "machines", cmd.body.payload.machineId, "服务器");
    if (m.link.state !== "ready") reject("invalid_state", `服务器 ${m.name} 没连上，连上后才能装`);
    if (machineEffects(d, m.id, ["machine.install_sdk"]).length > 0) reject("conflict", `服务器 ${m.name} 正在装 Claude Agent SDK`);
    save(d, m, {});
    d.effect({ type: "machine.install_sdk", payload: { machineId: m.id } });
    d.result = { machineId: m.id };
  },

  /** 重新检测（m7-spec 2.3）：要连着，经助手 facts.refresh，结果走 machine.facts。已经排着的不重复排。 */
  "machine.refresh"(d, cmd) {
    const m = must(d, "machines", cmd.body.payload.machineId, "服务器");
    if (m.link.state !== "ready") reject("invalid_state", `服务器 ${m.name} 没连上，先连接`);
    save(d, m, {});
    const queued = machineEffects(d, m.id, ["machine.probe"]).some((e) => e.body.type === "machine.probe" && e.body.payload.what === "facts" && e.status === "pending");
    if (!queued) d.effect({ type: "machine.probe", payload: { machineId: m.id, what: "facts" } });
    d.result = { machineId: m.id };
  },

  /**
   * 放弃这台机器上的进程（m7-spec 4.5，只有你能发）。只碰不属于当前连接的记录：
   * 连着（link 是 ready）时只限 pendingCleanup 里还是 running 的；连不上时是这台机器上所有还是 running 的。
   * 只放弃你确认时看到的编号和这个范围都包含的；范围内的记成退出（machine_lost，只改 sessionLoaded，stopping 的走到 stopped），
   * 写锁放开。服务器那头的运行记录不动，下次连上照 4.4 清；那时清到的编号本机已不是 running，丢掉。
   */
  "machine.abandon_processes"(d, cmd) {
    const p = cmd.body.payload;
    const m = must(d, "machines", p.machineId, "服务器");
    const running = new Map(runningOnMachine(d, m.id).map((x) => [x.id, x]));
    const connected = m.link.state === "ready";
    const pending = new Set([...(m.pendingCleanup?.stuck ?? []), ...(m.pendingCleanup?.unknown ?? []), ...(m.pendingCleanup?.unmentioned ?? [])]);
    const inScope = (id: string) => running.has(id) && (!connected || pending.has(id));
    const picked = [...new Set(p.processIds)].filter(inScope);
    const ignored = p.processIds.filter((id) => !inScope(id));
    if (picked.length === 0) {
      reject(
        "invalid_state",
        connected
          ? `服务器 ${m.name} 连着，只能放弃上次清理没确认的进程；你选的这些都不在其中（可能已经清掉了），请刷新机器页再看`
          : `服务器 ${m.name} 上没有你选的、还没确认清掉的进程（可能已经清掉了），请刷新机器页再看`,
      );
    }
    const agents = new Map<string, Agent>();
    for (const id of picked) {
      const proc = running.get(id)!;
      markProcessExited(d, { ...proc, abandoned: true }, null, "machine_lost");
      const a = proc.agentId ? d.get("agents", proc.agentId) : null;
      if (a) agents.set(a.id, a);
    }
    save(d, d.get("machines", m.id)!, {});
    tellDots(
      d,
      [...agents.values()].map((a) => d.get("agents", a.id)!),
      (group) =>
        `用户放弃了服务器 ${m.name} 上 Agent ${agentNames(group)}的进程：没有确认它们已经清掉，服务器上这些进程可能还在跑、还在改工作区。` +
        "写锁已经放开。要不要接着做由你决定：给它发消息，就会在服务器上重新开会话。",
      { machine: m.id },
    );
    d.result = { machineId: m.id, abandoned: picked, ignored };
  },
  /**
   * 在服务器上 clone（m7-spec 第 10 节，D-354，只有你能发）：机器要连着；地址照 10.2 只收 https、ssh、scp 写法；
   * 目标是服务器上的绝对路径（父目录要存在、目标不存在或是空目录，由助手核对）。排一个 project.clone 动作（machine:<编号> 队列），
   * 助手 clone 到同级临时目录再改名；结果回来时登记成项目（results.ts）。
   */
  "project.clone"(d, cmd) {
    const p = cmd.body.payload;
    const m = must(d, "machines", p.machineId, "服务器");
    if (!m.enabled) reject("invalid_state", `服务器 ${m.name} 已停用，先启用它`);
    if (m.link.state !== "ready") reject("invalid_state", `服务器 ${m.name} 没连上，连上后才能在上面 clone`);
    const urlProblem = cloneUrlProblem(p.url);
    if (urlProblem) reject("bad_request", urlProblem);
    if (p.branch !== undefined) {
      const branchProblem = cloneBranchProblem(p.branch);
      if (branchProblem) reject("bad_request", branchProblem);
    }
    const target = p.targetPath;
    if (target === "/") reject("bad_request", "目标目录不能是 /");
    if (target.slice(target.lastIndexOf("/") + 1).includes(CLONE_TMP_MARK)) reject("bad_request", `目标目录的名字里不能有 ${CLONE_TMP_MARK}（这是 OpenDots 的临时目录）`);
    const home = m.facts?.home ?? null;
    if (home !== null) {
      const remoteRoot = home === "/" ? "/.opendots-remote" : `${home}/.opendots-remote`;
      if (target === remoteRoot || target.startsWith(`${remoteRoot}/`)) reject("bad_request", `目标目录不能放在 OpenDots 自己的目录 ${remoteRoot} 里`);
    }
    if (d.find("projects", { machineId: m.id, rootPath: target }).length > 0) reject("conflict", `服务器 ${m.name} 上的目录 ${target} 已经登记过`);
    const busy = machineEffects(d, m.id, ["project.clone"]).some((e) => e.body.type === "project.clone" && e.body.payload.targetPath === target);
    if (busy) reject("conflict", `服务器 ${m.name} 上正在往 ${target} clone`);
    const name = p.name?.trim() || cloneDefaultName(target);
    // 命令要产生事件：照 machine.refresh，机器记录记一次 updatedAt（clone 的进度在 server 的内存里，不进读模型）
    save(d, m, {});
    const effectId = d.effect({ type: "project.clone", payload: { machineId: m.id, url: p.url, targetPath: target, branch: p.branch ?? null, name } });
    d.result = { machineId: m.id, targetPath: target, effectId };
  },

  /**
   * 拿主机指纹的结果（m7-spec 2.2、14.2，平台内部）：拿到的进 pendingHostKeys 等你确认；和已确认的一样就不用再确认。
   * 没拿到的写原因（连接状态记成连不上，已经连着的不动）。机器已经删了的跳过。
   */
  "machine.host_key_result"(d, cmd) {
    requirePlatform(cmd, "machine.host_key_result");
    const p = cmd.body.payload;
    const m = d.get("machines", p.machineId);
    if (!m) {
      d.emit({ type: "timer.skipped", payload: { commandType: "machine.host_key_result", objectId: p.machineId, reason: "服务器已经删了" } });
      return;
    }
    if (p.ok && p.fingerprints.length > 0) {
      const pending = m.hostKeys.length > 0 && sameSet(m.hostKeys, p.fingerprints) ? null : [...new Set(p.fingerprints)];
      save(d, m, { pendingHostKeys: pending });
      d.result = { machineId: m.id, pending: pending !== null };
      return;
    }
    const reason = `没拿到主机指纹：${clip(p.message ?? (p.ok ? "服务器没有给出主机密钥" : "原因不明"), 2000)}`;
    save(d, m, { link: m.link.state === "ready" ? { ...m.link, reason } : { state: "offline", reason, since: m.link.state === "offline" ? m.link.since : d.now } });
    d.result = { machineId: m.id, pending: false };
  },

  /**
   * 连接状态变了（m7-spec 4.6、4.7、3.5，平台内部）。去抖由连接管理做（4.7）；这里照收到的写。
   * - ready：带握手里报的身份。第一次连上（identity 为 null）直接记下；和记下的对不上，改记 identity_changed（3.5）。
   * - identity_changed：新身份进 pendingIdentity，等你确认；不认清理结果、不放锁、不派活（调度里没连上就是 machine_unavailable）。
   * - host_key_changed：看到的新指纹进 pendingHostKeys。
   * - 不是 ready 的都可以带 lostProcessIds（断线那一刻这台机器上 running 的进程记录）：按 4.6 第 2 条处理上面的 Agent。
   */
  "machine.link"(d, cmd) {
    requirePlatform(cmd, "machine.link");
    const p = cmd.body.payload;
    const m = d.get("machines", p.machineId);
    if (!m) return skipDeleted(d, "machine.link", p.machineId);
    let state = p.state;
    let reason = p.reason === null ? null : clip(p.reason, 2000);
    const patch: Partial<Machine> = {};
    if (state === "ready") {
      if (p.lostProcessIds.length > 0) reject("bad_request", "连上（ready）时不会有断线丢掉的进程");
      if (!p.observedIdentity) reject("bad_request", "连上（ready）时要带握手里报的身份");
      if (m.identity === null && m.pendingIdentity === null) {
        patch.identity = { ...p.observedIdentity };
      } else if (m.pendingIdentity !== null || !sameIdentity(m.identity!, p.observedIdentity)) {
        // 身份对不上（3.5）：不当连上，等你确认。等确认期间又连上的，同样不认。
        state = "identity_changed";
        reason = "握手里报的身份（machine-id、uid）和记下的对不上：服务器重装了、别名指到了别的机器，或者换了账号";
        patch.pendingIdentity = { ...p.observedIdentity };
      }
    }
    if (state === "identity_changed" && p.state === "identity_changed") {
      if (!p.observedIdentity) reject("bad_request", "身份变了（identity_changed）时要带握手里报的新身份");
      patch.pendingIdentity = { ...p.observedIdentity };
    }
    if (state === "host_key_changed" && p.observedHostKeys && p.observedHostKeys.length > 0) {
      patch.pendingHostKeys = m.hostKeys.length > 0 && sameSet(m.hostKeys, p.observedHostKeys) ? null : [...new Set(p.observedHostKeys)];
    }
    if (state === "ready") patch.lastReadyAt = d.now;
    const wasReady = m.link.state === "ready";
    // 每条 ready 都是一次新的连接（连接管理每次连上只报一次）：ready → ready 说明 core 没看到中间的 offline（去抖压着、
    // 被重连换掉了），since 照样从这次算起。不然 machine.cleaned 按 since 判"这次连接起的"会把上一次连接的进程当成这次的，
    // 丢掉不清（P1 复核第 1 条）。
    const fresh = state === "ready" && p.state === "ready";
    patch.link = { state, reason, since: !fresh && m.link.state === state ? m.link.since : d.now };
    save(d, m, patch);
    let stopped = 0;
    let ignored: string[] = [];
    if (state !== "ready") ({ stopped, ignored } = machineLost(d, m, p.lostProcessIds));
    if (state !== "ready" && state !== "connecting" && (wasReady || stopped > 0)) {
      // 网页顶部横幅和系统通知（2.6 第 1、5 条），分类是"机器连接"。
      const why = reason ? `（${clip(reason, 300)}）` : "";
      const title = state === "identity_changed" ? `服务器 ${m.name} 的身份变了` : `和服务器 ${m.name} 的连接断了`;
      const body = `${title}${why}。${stopped > 0 ? `上面的 ${stopped} 个 Agent 已停下。` : ""}` +
        (runningOnMachine(d, m.id).length > 0 ? "服务器上的进程要等重新连上后才能确认已清掉，这之前工作区的写锁不放。" : "");
      notify(d, "machine_link", title, body, {});
    }
    d.result = { machineId: m.id, state, stopped, ignored };
  },

  /** 最近一次探测的事实（m7-spec 3.5，平台内部，本机已经逐项核对过）。机器已经删了的跳过。 */
  "machine.facts"(d, cmd) {
    requirePlatform(cmd, "machine.facts");
    const p = cmd.body.payload;
    const m = d.get("machines", p.machineId);
    if (!m) {
      d.emit({ type: "timer.skipped", payload: { commandType: "machine.facts", objectId: p.machineId, reason: "服务器已经删了" } });
      return;
    }
    save(d, m, { facts: p.facts });
    // 连上并探测过后自动建这台机器的两个条目（m7-spec 8.1），已经有的不动；两个条目每次报事实都重新检测一次（检测经助手，3.2）：
    // 服务器上装好 SDK、装了 claude 之后报的事实也走这里，Claude 条目跟着重测（8.2）。
    const created: string[] = [];
    for (const kind of REMOTE_RUNTIME_KINDS) {
      const id = remoteRuntimeId(kind, m.id);
      if (d.get("agentRuntimes", id)) continue;
      const rt = remoteRuntimeRecord(kind, m, d.now);
      // 名字撞上了（机器登记时已经判过重，用户起的名字又不能带 @）：不建，免得名字不唯一
      if (runtimeByName(d, rt.name)) continue;
      d.put("agentRuntimes", rt);
      created.push(id);
    }
    for (const kind of REMOTE_RUNTIME_KINDS) {
      const rt = d.get("agentRuntimes", remoteRuntimeId(kind, m.id));
      if (rt?.enabled) queueProbe(d, rt.id);
    }
    d.result = { machineId: m.id, createdRuntimes: created };
  },

  /**
   * 重连后清理上一次留下的进程的结果（m7-spec 4.4 第 4～6 条，平台内部）。
   * 本机只认这台机器上、本机库里还是 running 的编号，别的丢掉（助手不可信）；连着时这次连接之后才起的进程也不认
   * （它们不是"上一次留下的"）。身份等你确认时整份结果都不认（3.5）。
   * gone 的之后由连接管理另对每个提交 process.exited（machine_lost 或 restart_cleanup，只改 sessionLoaded，写锁放开）；
   * stuck、unknown、unmentioned 记进 pendingCleanup（机器页显示数量，可以放弃，4.5），写锁照旧不放。
   * 每个受影响 Agent 的 Dot 收到一条消息（2.7 第 4 条）。
   */
  "machine.cleaned"(d, cmd) {
    requirePlatform(cmd, "machine.cleaned");
    const p = cmd.body.payload;
    const m = d.get("machines", p.machineId);
    if (!m) return skipDeleted(d, "machine.cleaned", p.machineId);
    if (identityPending(m)) {
      d.emit({ type: "timer.skipped", payload: { commandType: "machine.cleaned", objectId: m.id, reason: "服务器的身份变了、等你确认，不认这次的清理结果" } });
      return;
    }
    const currentConnection = (proc: ManagedProcess) => m.link.state === "ready" && proc.updatedAt > m.link.since;
    const running = new Map(runningOnMachine(d, m.id).filter((x) => !currentConnection(x)).map((x) => [x.id, x]));
    const seen = new Set<string>();
    const accept = (ids: readonly string[]) => {
      const out: string[] = [];
      for (const id of ids) {
        if (!running.has(id) || seen.has(id)) continue;
        seen.add(id);
        out.push(id);
      }
      return out;
    };
    // 同一个编号报在几处的，按 stuck → unknown → unmentioned → gone 的顺序只认第一处：宁可当没清掉，也不放错锁。
    const stuck = accept(p.stuck);
    const unknown = accept(p.unknown);
    const unmentioned = accept(p.unmentioned);
    const gone = accept(p.gone);
    // 不认的编号（不在这台机器上、本机已不是 running、这次连接才起的）：只放进结果里给连接管理记日志（4.4 第 4 条）。
    const ignored = [...new Set([...p.gone, ...p.stuck, ...p.unknown, ...p.unmentioned])].filter((id) => !seen.has(id));
    const pendingCleanup: MachinePendingCleanup | null = stuck.length + unknown.length + unmentioned.length > 0 ? { stuck, unknown, unmentioned } : null;
    save(d, m, { pendingCleanup });

    const agentsOf = (ids: readonly string[]) => {
      const out = new Map<string, Agent>();
      for (const id of ids) {
        const a = running.get(id)?.agentId ? d.get("agents", running.get(id)!.agentId!) : null;
        if (a) out.set(a.id, a);
      }
      return out;
    };
    const left = agentsOf([...stuck, ...unknown, ...unmentioned]);
    const cleared = [...agentsOf(gone).values()].filter((a) => !left.has(a.id));
    if (cleared.length > 0) {
      tellDots(
        d,
        cleared,
        (group) =>
          `已重新连上服务器 ${m.name}，确认 Agent ${agentNames(group)}的进程都已清掉，写锁已放开。` +
          "要不要接着做由你决定：给它发消息，就会在原来的会话上接着跑。",
        { machine: m.id },
      );
    }
    if (left.size > 0) {
      tellDots(
        d,
        [...left.values()],
        (group) =>
          `已重新连上服务器 ${m.name}，但 Agent ${agentNames(group)}的进程没能确认清掉（杀不掉或者不知道），工作区的写锁照旧不放。` +
          "用户可以在机器页放弃这些进程。",
        { machine: m.id },
      );
    }
    const unconfirmed = stuck.length + unknown.length + unmentioned.length;
    if (gone.length + unconfirmed > 0) {
      const parts = [`确认清掉 ${gone.length} 个进程。`];
      if (unconfirmed > 0) {
        parts.push(`还有 ${unconfirmed} 个没确认清掉（杀不掉 ${stuck.length} 个、不知道 ${unknown.length} 个、助手没提到 ${unmentioned.length} 个），写锁照旧不放，可以在机器页放弃。`);
      }
      notify(d, "machine_cleaned", `服务器 ${m.name} 上的进程已清理`, parts.join(""), {});
    }
    d.result = { machineId: m.id, gone, stuck, unknown, unmentioned, ignored };
  },
};

/**
 * 机器的动作本身失败（连接管理没能提交结果，比如还没接上）：原因记在机器的连接状态上，状态不动（m7-spec 12.2）。
 * 机器已经删了的不管。
 */
export function machineEffectFailed(d: Draft, machineId: string, what: string, why: string): void {
  const m = d.get("machines", machineId);
  if (!m) return;
  save(d, m, { link: { ...m.link, reason: `${what}没做成：${clip(why, 2000)}` } });
}
