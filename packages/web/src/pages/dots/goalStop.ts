// SPDX-License-Identifier: GPL-3.0-or-later
import { WORK_ORDER_TERMINAL, goalReport, type WorkOrder } from "@opendots/contracts";
import { ApiRequestError, type ApiClient } from "../../api/client.ts";
import type { CommandSpec } from "../../api/commands.ts";
import { controlPreview } from "./goalIntent.ts";

export const STOP_ACCEPTED = "停止指令已生效：已阻止新执行，在途动作正在停止或待核实。是否停妥仍需核对原回执；已经生效的变更不会撤销。";

export function stopRequest(context: string, target: WorkOrder, orders: readonly WorkOrder[], whole = false) {
  if (!target.managed || target.managed.supersededBy || WORK_ORDER_TERMINAL.includes(target.status))
    throw new Error("原任务已结束或改派，请在对应任务核对停止状态。");
  if (whole && !goalReport(orders)) throw new Error("目标成员尚未完整核实，请刷新后停止整个目标。");
  const affected = whole ? orders : [target];
  const key = JSON.stringify([context, whole, affected.map(o => [o.id, o.dotId, o.managed?.goalId, whole ? o.managed?.members : undefined, o.managed?.scope]).sort()]);
  return { key, paused: affected.every(o => o.managed?.paused), spec: controlPreview(orders, target, { action: "pause", whole }).spec };
}

/** Keep the exact command across unknown transport results, including a refreshed revision.
 * A different task/context cannot borrow that receipt. No automatic resend occurs. */
export function stopSender(command: ApiClient["command"], newId: () => string = () => crypto.randomUUID()) {
  const unknown = new Map<string, { spec: CommandSpec; id: string }>();
  const running = new Map<string, Promise<Awaited<ReturnType<ApiClient["command"]>>>>();
  return {
    unresolved: (key: string) => unknown.has(key),
    send(request: { key: string; paused: boolean; spec: CommandSpec }) {
      const active = running.get(request.key);
      if (active) return active;
      const original = unknown.get(request.key) ?? { spec: request.spec, id: newId() };
      unknown.set(request.key, original);
      const result = command(original.spec.method, original.spec.path, original.spec.body, original.id).then(response => {
        unknown.delete(request.key);
        if (!request.paused && JSON.stringify(original.spec.body) !== JSON.stringify(request.spec.body))
          throw new Error("仅查到原版本的暂停回执，当前版本是否已暂停仍需核对。请刷新任务，若仍在运行请重新暂停。");
        return response;
      }, error => {
        if (error instanceof ApiRequestError && error.status >= 400 && error.status < 500) unknown.delete(request.key);
        throw error;
      }).finally(() => { running.delete(request.key); });
      running.set(request.key, result);
      return result;
    },
  };
}
