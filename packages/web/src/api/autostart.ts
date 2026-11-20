// SPDX-License-Identifier: GPL-3.0-or-later
// 登录时自启的接口（m6-spec 6.2、6.3、10.1）：GET、POST /api/v1/autostart。不是命令（不带 commandId，不进事件库），
// 只给网页会话；服务经控制通道问托盘，2 秒没回、没有托盘连着就是 unsupported 加原因（server/src/http/autostart.ts）。
// 状态以注册表为准，你也可能在托盘菜单、任务管理器里改：没有事件告诉网页，所以每次打开、切回窗口都重新问一次（不用一分钟的缓存）。
import { useMutation, useQuery } from "@tanstack/react-query";
import type { AutostartAction, AutostartInfo, AutostartRequest } from "@opendots/contracts";
import type { ApiClient } from "./client.ts";
import { qk } from "./keys.ts";
import { useServices } from "./services.ts";

export const autostartCalls = {
  info: (api: ApiClient) => api.get<AutostartInfo>("/autostart"),
  /** 回改完以后的那一份；没有托盘连着时照样回 200 和 unsupported。 */
  apply: (api: ApiClient, action: AutostartAction) => api.post<AutostartInfo>("/autostart", { action } satisfies AutostartRequest),
};

/** 查询的选项：每次打开都重新问（staleTime 0），切回窗口时也重新问（你可能刚在任务管理器、托盘菜单里改过）。 */
export function autostartQuery(api: ApiClient) {
  return { queryKey: qk.autostart(), queryFn: () => autostartCalls.info(api), staleTime: 0, refetchOnWindowFocus: true } as const;
}

export function useAutostart() {
  const { api } = useServices();
  return useQuery(autostartQuery(api));
}

/** 改自启：成功时用回来的那一份；失败时（409 这个动作现在做不了、托盘没改成）重新问一次现在是什么状态。 */
export function useSetAutostart() {
  const { api, queryClient } = useServices();
  return useMutation<AutostartInfo, Error, AutostartAction>({
    mutationFn: (action) => autostartCalls.apply(api, action),
    onSuccess: (info) => queryClient.setQueryData(qk.autostart(), info),
    onError: () => void queryClient.invalidateQueries({ queryKey: qk.autostart() }),
  });
}
