// SPDX-License-Identifier: GPL-3.0-or-later
// 关口（m5-spec 9.9、10.6、10.8）：GET /system 的 gate 决定整个网页显示什么。
// - open：照常；
// - locked：口令模式启动后还没解锁。显示解锁卡片（gate/UnlockGate.tsx）；你点了"先只看看"就照常显示，顶上一条只读横幅，
//   会提交命令的按钮置灰（App.tsx 用 <fieldset disabled> 包住主区）；
// - confirm_move：这个数据目录可能是复制来的，先问你是不是搬家（gate/ConfirmMovePage.tsx）；
// - maintenance：正在搬数据目录，或者解锁后正在接着启动（gate/MaintenancePage.tsx）。
// 关口没开时每秒重拉一次 GET /system（服务重启时连不上也接着拉）；变回 open 时整个网页的数据重新拉一遍。
import { useEffect, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import type { Gate, SystemInfo } from "@opendots/contracts";
import { qk } from "../../api/keys.ts";
import { useServices } from "../../api/services.ts";
import { createStore, useStore } from "../../lib/store.ts";

export type GateScreen = "app" | "unlock" | "confirm_move" | "maintenance";

/** 老的后台没有 gate：当作开着。 */
export function gateOf(system: Pick<SystemInfo, "gate"> | undefined): Gate | undefined {
  return system ? (system.gate ?? "open") : undefined;
}

/** 整个网页显示哪一屏，要不要只读横幅。还没拿到 GET /system 时照常显示（各页自己显示加载中）。 */
export function gateScreen(gate: Gate | undefined, readOnlyChosen: boolean): { screen: GateScreen; readOnly: boolean } {
  switch (gate) {
    case "locked":
      return readOnlyChosen ? { screen: "app", readOnly: true } : { screen: "unlock", readOnly: false };
    case "confirm_move":
      return { screen: "confirm_move", readOnly: false };
    case "maintenance":
      return { screen: "maintenance", readOnly: false };
    default:
      return { screen: "app", readOnly: false };
  }
}

/** 关口没开时多久重拉一次 GET /system。 */
export const GATE_POLL_MS = 1000;

/** 多久重拉一次 GET /system：关口没开时每秒（连不上时留着的是最后一次拿到的，照样每秒），开着或者服务退出了不拉。 */
export function gatePollInterval(system: Pick<SystemInfo, "gate"> | undefined, exited: boolean): number | false {
  return !exited && (gateOf(system) ?? "open") !== "open" ? GATE_POLL_MS : false;
}

/** 关口从别的状态变回 open：要整个网页重新拉（第一次拿到 GET /system 不算）。 */
export function reopened(before: Gate | undefined, gate: Gate | undefined): boolean {
  return gate === "open" && before !== undefined && before !== "open";
}

/** 你在确认搬家页选了"不是，退出 OpenDots"、服务已经退出：不再每秒重拉（只在这个标签页的内存里）。 */
export const serviceExited = createStore(false);

/** GET /system，关口没开时每秒重拉（服务重启、连不上的时候也接着拉，最后一次拿到的还在）。服务退出了就不拉。 */
export function useGateSystem() {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.system(),
    queryFn: () => api.get<SystemInfo>("/system"),
    refetchInterval: (q) => gatePollInterval(q.state.data, serviceExited.get()),
  });
}

/** "先只看看"：锁定时你选了只读看看（只在这个标签页的内存里，刷新后重新显示解锁卡片）。 */
export const readOnlyChosen = createStore(false);

export function useReadOnlyChosen(): boolean {
  return useStore(readOnlyChosen);
}

/** 关口从别的状态变回 open（解锁、确认搬家、搬完重启以后）：整个网页的数据重新拉，"先只看看"的选择作废。 */
export function useGateReopen(gate: Gate | undefined): void {
  const { queryClient } = useServices();
  const prev = useRef<Gate | undefined>(gate);
  useEffect(() => {
    const before = prev.current;
    prev.current = gate;
    if (reopened(before, gate)) {
      readOnlyChosen.set(false);
      void queryClient.invalidateQueries();
    }
  }, [gate, queryClient]);
}
