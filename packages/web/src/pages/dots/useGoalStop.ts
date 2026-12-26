// SPDX-License-Identifier: GPL-3.0-or-later
import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import type { WorkOrder } from "@opendots/contracts";
import { useServices } from "../../api/services.ts";
import { useReadOnly, ReadOnlyError } from "../../lib/readOnly.ts";
import { STOP_ACCEPTED, stopRequest, stopSender } from "./goalStop.ts";

export function useGoalStop(context: string) {
  const { api, queryClient } = useServices();
  const readOnly = useReadOnly();
  const [sender] = useState(() => stopSender(api.command));
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["workOrders"] });
    void queryClient.invalidateQueries({ queryKey: ["workOrder"] });
  };
  const command = useMutation({
    retry: false,
    mutationFn: (request: ReturnType<typeof stopRequest>) => readOnly ? Promise.reject(new ReadOnlyError()) : sender.send(request),
    onSettled: refresh,
  });
  return { ...command, pause: async (target: WorkOrder, orders: readonly WorkOrder[], whole = false) => {
    const request = stopRequest(context, target, orders, whole);
    if (!sender.unresolved(request.key) && (whole ? orders.every(o => o.managed!.paused) : target.managed!.paused))
      return { revision: target.managed!.revision, message: "当前记录已暂停新执行；在途动作是否停妥仍需核对原回执。" };
    const response = await command.mutateAsync(request);
    return { revision: (response.result as { revision?: number } | undefined)?.revision, message: STOP_ACCEPTED };
  } };
}
