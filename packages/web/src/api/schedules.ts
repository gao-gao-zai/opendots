// SPDX-License-Identifier: GPL-3.0-or-later
// 定时任务（m5-spec 7.1～7.3、11.1）：GET /schedules（?dotId=&status=）、POST /schedules/preview（接下来 3 次和粗估花费，不是命令）。
// 新建、改、暂停、恢复、删除是命令（api/commands.ts）。列表项上多了服务端算的 describe、nextRunLocal，预览的响应也在服务端
// （server/src/http/schedules.ts），contracts 里没有，这里照抄一份（交回报告"contracts 缺的"）。
// schedule.updated 来了整个重新拉（列表上有服务端算的字段，cacheUpdates.ts）。
import { useQuery } from "@tanstack/react-query";
import type { Schedule, ScheduleInput, ScheduledTask } from "@opendots/contracts";
import type { ApiClient } from "./client.ts";
import { qk } from "./keys.ts";
import type { ListPage } from "./keys.ts";
import { useServices } from "./services.ts";

/** GET /schedules 的一项：任务加上时间的说法、下一次的本地时间（按任务的时区）。 */
export interface ScheduleRow extends ScheduledTask {
  describe: string;
  nextRunLocal: string | null;
}

export interface ScheduleEstimate {
  perRunUsd: number | null;
  per30DaysUsd: number | null;
  contextTokens: number | null;
  priceRef: string | null;
  /** 服务端写好的一句"粗估：……"。 */
  note: string;
}

/** POST /schedules/preview 的响应：写法不对时 ok 为 false，reason 是正确的写法。 */
export type SchedulePreview =
  | { ok: false; reason: string; timezone: string }
  | {
      ok: true;
      timezone: string;
      schedule: Schedule;
      describe: string;
      /** UTC。 */
      nextRuns: string[];
      /** 按任务时区的本地时间。 */
      nextRunsLocal: string[];
      runsPer30Days: number;
      estimate: ScheduleEstimate | null;
    };

export interface ScheduleFilter {
  dotId?: string;
  status?: ScheduledTask["status"];
}

export interface PreviewInput {
  dotId?: string;
  schedule: ScheduleInput;
  timezone?: string;
}

export const scheduleCalls = {
  list: (api: ApiClient, f: ScheduleFilter) => api.get<ListPage<ScheduleRow>>("/schedules", { ...f }),
  preview: (api: ApiClient, b: PreviewInput) => api.post<SchedulePreview>("/schedules/preview", { ...b }),
};

export function useSchedules(f: ScheduleFilter = {}) {
  const { api } = useServices();
  return useQuery({ queryKey: qk.scheduleList({ ...f }), queryFn: () => scheduleCalls.list(api, f) });
}

/** 预览：输入变了才重新算（相同的输入命中缓存）；input 为 null（还没填好）不算。 */
export function useSchedulePreview(input: PreviewInput | null) {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.schedulePreview(input),
    queryFn: () => scheduleCalls.preview(api, input!),
    enabled: input !== null,
    staleTime: 30_000,
    retry: false,
  });
}
