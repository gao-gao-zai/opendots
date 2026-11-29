// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 7 U2 块（m7-spec 13.2、2.5、2.6）：别的页面上和服务器有关的几句话，纯函数，便于测试。
// "在 gpu1 上"、排队原因"等机器 gpu1 连上"、顶部横幅"和服务器 gpu1 的连接断了（原因）。上面的 3 个 Agent 已停下。"、
// 外部智能体按机器分组、工作区任务的条目只列这台机器的。机器的名字来自 GET /machines（api/machines.ts 的 useMachineNames）。
import type { Agent, AgentRuntime, MachineLinkState, MachineView } from "@opendots/contracts";
import { label, queuedReason } from "../i18n/zh.ts";

/** 机器的名字；名字表里还没有（没拉到、删了）时写编号。 */
export function machineNameOf(names: ReadonlyMap<string, string>, machineId: string): string {
  return names.get(machineId) ?? machineId;
}

/** "在 gpu1 上"（2.5、13.2）。 */
export function onMachineText(name: string): string {
  return `在 ${name} 上`;
}

/** 有 machineId 的写"在 gpu1 上"，本机的为 null。 */
export function onMachineOf(names: ReadonlyMap<string, string>, machineId: string | null | undefined): string | null {
  return machineId ? onMachineText(machineNameOf(names, machineId)) : null;
}

/**
 * 排队原因（4.6 第 7 条、2.5）：machine_unavailable 写"等机器 gpu1 连上"；别的照 i18n 的表。不在排队、没有原因的为 null。
 */
export function queuedReasonText(a: Pick<Agent, "status" | "queuedReason" | "machineId">, names: ReadonlyMap<string, string>): string | null {
  if (a.status !== "queued" || !a.queuedReason) return null;
  if (a.queuedReason === "machine_unavailable" && a.machineId) return `等机器 ${machineNameOf(names, a.machineId)} 连上`;
  return label(queuedReason, a.queuedReason);
}

// ---------- 顶部横幅（2.6） ----------

const LINK_REASON: Record<MachineLinkState, string> = {
  unknown: "还没连上",
  connecting: "正在重连",
  ready: "已连接",
  offline: "连不上",
  host_key_changed: "主机指纹变了",
  auth_failed: "认证失败",
  identity_changed: "身份变了",
  unsupported: "不支持",
};

/** 断线停下的 Agent 的失败原因开头（core 的 onMachineLost：在跑的、收尾中的都是这么写的）。 */
export function machineLostPrefix(name: string): string {
  return `和服务器 ${name} 的连接断了`;
}

export interface MachineBanner {
  machineId: string;
  name: string;
  /** 连不上的原因（连接状态的原因，没有就写状态）。 */
  reason: string;
  /** 断线停下、还没归档、没重新开始的 Agent 数。 */
  stopped: number;
  text: string;
}

/**
 * 顶部横幅（2.6 第 1 条、13.2）：有机器连不上、并且上面有 Agent 断线停下时，每台一条。
 * "停下"认 core 写的失败原因（machineLostPrefix）：断线时在跑的、收尾中的转成 failed；空闲的不算（状态不变，下次发消息时重开）。
 * 重新连上（ready）就不显示；停下的 Agent 归档了、重新开始了也不再算。
 */
export function machineBanners(
  machines: readonly Pick<MachineView, "id" | "name" | "enabled" | "link">[],
  agents: readonly Pick<Agent, "machineId" | "status" | "failReason">[],
): MachineBanner[] {
  const out: MachineBanner[] = [];
  for (const m of machines) {
    if (m.link.state === "ready") continue;
    const prefix = machineLostPrefix(m.name);
    const stopped = agents.filter((a) => a.machineId === m.id && a.status === "failed" && (a.failReason ?? "").startsWith(prefix)).length;
    if (stopped === 0) continue;
    const reason = !m.enabled ? "已停用" : (m.link.reason ?? LINK_REASON[m.link.state]);
    out.push({ machineId: m.id, name: m.name, reason, stopped, text: `${prefix}（${reason}）。上面的 ${stopped} 个 Agent 已停下。` });
  }
  return out;
}

// ---------- 外部智能体按机器（8.1、13.2） ----------

/** 条目在哪台机器上：本机的为 null。 */
export function runtimeMachineId(rt: Pick<AgentRuntime, "machineId">): string | null {
  return rt.machineId ?? null;
}

/** 只要这台机器的条目（machineId 为 null 是本机）：工作区任务的条目下拉只列项目所在机器的（13.2）。 */
export function runtimesOnMachine<T extends Pick<AgentRuntime, "machineId">>(list: readonly T[], machineId: string | null): T[] {
  return list.filter((r) => runtimeMachineId(r) === machineId);
}

export interface RuntimeGroup<T> {
  /** null 是本机。 */
  machineId: string | null;
  title: string;
  items: T[];
}

/**
 * 设置 → 外部智能体按机器分组（13.2）：本机一组在前，然后每台登记的机器一组（照机器列表的顺序，没有条目的机器也列出来，
 * 写"连上、检测过后自动建"）；条目指着的机器不在列表里（还没拉到）的按编号排在后面。
 */
export function runtimeGroups<T extends Pick<AgentRuntime, "machineId">>(list: readonly T[], machines: readonly Pick<MachineView, "id" | "name">[]): RuntimeGroup<T>[] {
  const groups: RuntimeGroup<T>[] = [{ machineId: null, title: "本机", items: runtimesOnMachine(list, null) }];
  const known = new Set<string>();
  for (const m of machines) {
    known.add(m.id);
    groups.push({ machineId: m.id, title: `服务器 ${m.name}`, items: runtimesOnMachine(list, m.id) });
  }
  const rest = [...new Set(list.map(runtimeMachineId).filter((id): id is string => id !== null && !known.has(id)))];
  for (const id of rest) groups.push({ machineId: id, title: `服务器 ${id}`, items: runtimesOnMachine(list, id) });
  return groups;
}

// ---------- 派活批准卡（11.2 末、8.3、13.2） ----------

/**
 * 派活批准卡上这个 Agent 在哪台服务器上：请求 data 里的 machineName（服务器上的电脑任务）、machineId（没沙箱的），
 * 都没有时看工作区在哪台机器上。本机的为 null。
 */
export function spawnMachineName(d: Readonly<Record<string, unknown>>, workspaceMachineId: string | null, names: ReadonlyMap<string, string>): string | null {
  if (typeof d.machineName === "string" && d.machineName) return d.machineName;
  const id = typeof d.machineId === "string" && d.machineId ? d.machineId : workspaceMachineId;
  return id ? machineNameOf(names, id) : null;
}

/** 卡上"在哪"一行：电脑任务照 core 的原话（11.2 末），工作区任务写在服务器的哪个工作区里。 */
export function spawnMachineLine(name: string, host: boolean): string {
  return host ? `这个电脑任务会在服务器 ${name} 上以你的账号运行` : `这个 Agent 会在服务器 ${name} 上以你的账号运行，改的是这台服务器上的工作区`;
}

/** 请求 data 里没沙箱的风险（8.3，core 写在 noSandboxRisk）；没有为 null。 */
export function noSandboxRiskOf(d: Readonly<Record<string, unknown>>): string | null {
  return typeof d.noSandboxRisk === "string" && d.noSandboxRisk ? d.noSandboxRisk : null;
}

/** core 把风险也写在正文前面（"【风险】…\n\n任务简报"）：卡上风险另起一行写了，"要做的事"只留后面的简报。 */
export function bodyWithoutRisk(body: string, risk: string | null): string {
  if (!risk) return body;
  const head = `【风险】${risk}\n\n`;
  return body.startsWith(head) ? body.slice(head.length) : body;
}
