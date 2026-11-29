// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 7（m7-spec 12.2）：机器的命令。K3 块：登记、改、删、确认指纹和身份、连接、断开、装 SDK、重新探测，
// 以及连接管理报来的指纹和事实（machine.host_key_result、machine.facts）。
// 还没接上的（K4 块的 machine.link、machine.cleaned、machine.abandon_processes，L1 块的 project.clone）照旧一律拒绝：
// 远端功能绝不悄悄落到本机（m7-spec 12.4）。
// 除了四条平台内部的，全部只有你能发（decide.ts 的 USER_ONLY_COMMANDS，D-352）；平台内部的四条只认 actor=runtime。
import {
  REMOTE_RUNTIME_KINDS,
  remoteRuntimeId,
  remoteRuntimeName,
  type AgentStatus,
  type CommandType,
  type Machine,
  type MachineIdentity,
  type Workspace,
} from "@opendots/contracts";
import type { HandlerMap } from "../decide.ts";
import type { Draft } from "../draft.ts";
import { sha256Hex } from "../sha256.ts";
import { clip, must, reject } from "./helpers.ts";
import { runtimeByName } from "./runtime-records.ts";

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
function machineEffects(d: Draft, machineId: string, types?: readonly ("machine.probe" | "machine.connect" | "machine.install_sdk")[]) {
  return d.effects({ queueKey: `machine:${machineId}`, status: ["pending", "running"], ...(types ? { type: [...types] } : {}) });
}

function requirePlatform(cmd: { actor: string }, type: string): void {
  if (cmd.actor !== "runtime") reject("forbidden", `${type} 只由平台内部提交`);
}

function notYet(): never {
  reject("invalid_state", "SSH 服务器的功能还没做好");
}

/** 平台内部、还没接上的（K4 块）：先核对身份再拒绝。 */
function platformNotYet(type: MachineCommand) {
  return (_d: Draft, cmd: { actor: string }) => {
    requirePlatform(cmd, type);
    notYet();
  };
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
      else if (rt.enabled) d.put("agentRuntimes", { ...rt, enabled: false, updatedAt: d.now });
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
    const next = save(d, m, { identity: { ...m.pendingIdentity }, pendingIdentity: null, link });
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

  "machine.abandon_processes": notYet,
  "project.clone": notYet,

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

  "machine.link": platformNotYet("machine.link"),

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
    d.result = { machineId: m.id };
  },

  "machine.cleaned": platformNotYet("machine.cleaned"),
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
