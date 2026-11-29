// SPDX-License-Identifier: GPL-3.0-or-later
// 机器页的读接口（m7-spec 13.1）：GET /machines 返回 MachineView（contracts/machine.ts）。
// 机器、服务器上的进程记录、这台机器的动作一变，事件流让它整个重拉（cacheUpdates.ts）；拿指纹、连接、装 SDK 这类动作
// 排着的时候另外每 3 秒拉一次，进度和结果不用等事件。
// 里程碑 7 U2 块（m7-spec 13.2）：别的页面写"在 gpu1 上"用的名字表；在服务器上 clone 的进度（GET /machines/:id/clones）。
import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import type { MachineView } from "@opendots/contracts";
import { qk } from "./keys.ts";
import type { ListPage } from "./keys.ts";
import { useServices } from "./services.ts";

/** 排着动作、正在连接的机器在列表里时，多久拉一次（毫秒）。 */
export const MACHINES_BUSY_POLL_MS = 3000;

/** 有没有要盯着进度的机器：排着动作的、正在连接的。 */
export function machinesBusy(items: readonly MachineView[]): boolean {
  return items.some((m) => m.link.state === "connecting" || m.activity.probe !== null || m.activity.connect !== null || m.activity.installSdk !== null);
}

export function useMachines() {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.machines(),
    queryFn: () => api.get<ListPage<MachineView>>("/machines"),
    refetchInterval: (q) => (machinesBusy(q.state.data?.items ?? []) ? MACHINES_BUSY_POLL_MS : false),
  });
}

/** 机器编号 → 名字（别的页面写"在 gpu1 上"用）。还没拉到时是空的。 */
export function useMachineNames(): ReadonlyMap<string, string> {
  const machines = useMachines();
  const items = machines.data?.items;
  return useMemo(() => new Map((items ?? []).map((m) => [m.id, m.name])), [items]);
}

/** GET /machines/:id/clones 的一项（server/src/remote/clone.ts 的 CloneStatus，只在服务端内存里，平台重启后清空）。 */
export interface CloneStatusView {
  effectId: string;
  commandId: string;
  machineId: string;
  /** 地址（用户信息打码）。 */
  url: string;
  targetPath: string;
  state: "running" | "succeeded" | "failed";
  /** git --progress 的阶段（"Receiving objects" 之类）。 */
  phase: string | null;
  percent: number | null;
  /** 失败的原因（stderr 的末尾，打码后）。 */
  message: string | null;
  /** 成功时 clone 好的目录（服务器上 realpath 过）。 */
  rootPath: string | null;
  startedAt: string;
  updatedAt: string;
  /**
   * 成功以后登记得怎么样（server 的 cloneView 按读模型算，EDGE-3）：pending 是 core 还没处理完结果；registered 登记成了项目；
   * existing 这个目录早就是一个项目、没有重复登记；not_registered 没登记（原因见通知）。没成功的是 null。
   */
  registration: "pending" | "registered" | "existing" | "not_registered" | null;
  /** registered、existing 时是那个项目。 */
  projectId: string | null;
}

/** 这一次还要不要接着拉：在 clone，或者 clone 好了、还没登记完。 */
export function cloneUnsettled(c: Pick<CloneStatusView, "state" | "registration">): boolean {
  return c.state === "running" || (c.state === "succeeded" && c.registration === "pending");
}

/** clone 着的时候多久拉一次进度（毫秒）。 */
export const CLONE_POLL_MS = 1000;

/** 刚发出去的 clone 最多等多久出现在进度里（毫秒）：动作排在这台机器的队列里，前面可能有探测、连接。 */
export const CLONE_WAIT_MS = 120_000;

/** 这台服务器上最近几次 clone（新的在前）。有在跑的（或 clone 好了、还没登记完的）就每秒拉一次；watching（刚发出去、进度里还没有这一次）时也拉。 */
export function useMachineClones(machineId: string | null, watching = false) {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.machineClones(machineId ?? ""),
    queryFn: () => api.get<{ machineId: string; items: CloneStatusView[] }>(`/machines/${encodeURIComponent(machineId ?? "")}/clones`),
    enabled: machineId !== null,
    refetchInterval: (q) => (watching || (q.state.data?.items ?? []).some(cloneUnsettled) ? CLONE_POLL_MS : false),
  });
}
