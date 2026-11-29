// SPDX-License-Identifier: GPL-3.0-or-later
// 动作在哪台机器上做（m7-spec 4.8）：执行器的 wakeMachine、机器删了时用它认出排在别的队列里、
// 但在服务器上做的动作（比如远端工作区的检查点，排在 agent:<编号>）。只读读模型，不碰本机文件（12.4 第 5 条）。
import type { EffectRecord } from "@opendots/contracts";
import type { StateView } from "@opendots/core";

/**
 * 按 payload 里的编号推机器：machineId > workspaceId > projectId > runtimeId > agentId。
 * 本机的、找不到实体的返回 null（只用来唤醒和删机器时记失败，认不出就照普通动作处理，不会被当成远端执行）。
 */
export function effectMachineId(view: StateView, effect: Pick<EffectRecord, "body">): string | null {
  const p = effect.body.payload as Record<string, unknown>;
  const str = (k: string): string | null => (typeof p[k] === "string" && p[k] !== "" ? (p[k] as string) : null);
  const machineId = str("machineId");
  if (machineId) return machineId;
  const workspaceId = str("workspaceId");
  if (workspaceId) {
    const ws = view.get("workspaces", workspaceId);
    if (ws) return ws.machineId ?? (view.get("projects", ws.projectId)?.machineId ?? null);
  }
  const projectId = str("projectId");
  if (projectId) {
    const project = view.get("projects", projectId);
    if (project) return project.machineId ?? null;
  }
  const runtimeId = str("runtimeId");
  if (runtimeId) {
    const rt = view.get("agentRuntimes", runtimeId);
    if (rt) return rt.machineId ?? null;
  }
  const agentId = str("agentId");
  if (agentId) return view.get("agents", agentId)?.machineId ?? null;
  return null;
}
