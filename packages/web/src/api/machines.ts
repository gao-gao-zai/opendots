// SPDX-License-Identifier: GPL-3.0-or-later
// 机器页的读接口（m7-spec 13.1）：GET /machines 返回 MachineView（contracts/machine.ts）。
// 机器、服务器上的进程记录、这台机器的动作一变，事件流让它整个重拉（cacheUpdates.ts）；拿指纹、连接、装 SDK 这类动作
// 排着的时候另外每 3 秒拉一次，进度和结果不用等事件。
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
