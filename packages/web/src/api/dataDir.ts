// SPDX-License-Identifier: GPL-3.0-or-later
// 数据目录的接口（m5-spec 第 10 节、11.1）：现状、检查、开始搬、取消、确认搬家、删旧目录。都不是命令（专用接口，平台自己提交
// data_dir.record 留记录），只给网页会话。返回形状定义在服务端（server/src/runtime/data-dir/service.ts 的 DataDirView、
// check.ts 的 CheckResult、records.ts 的 RelocationState，http/data-dir.ts 的响应），contracts 里没有，这里照抄一份
// （交回报告"contracts 缺的"）。
import { useMutation, useQuery } from "@tanstack/react-query";
import type { ApiClient } from "./client.ts";
import { qk } from "./keys.ts";
import { useServices } from "./services.ts";

export type DataDirSource = "env" | "pointer" | "default";

/**
 * 搬家走到哪一步了（server/src/runtime/data-dir/relocate.ts 的 RelocationPhase；crashed 只在测试注入崩溃时出现；
 * exiting 是出了收拾不了的意外、服务正在退出，不会自己重启，server/src/runtime/data-dir/service.ts）。
 */
export type RelocationPhase = "quiescing" | "copying" | "verifying" | "master_key" | "switching" | "restarting" | "failed" | "crashed" | "exiting";

/** 搬家记录的状态（records.ts 的 RelocationState）。 */
export type RelocationState = "copying" | "verified" | "switched" | "done" | "failed";

/** 数据目录的大小（check.ts 的 DataDirSizes）。 */
export interface DataDirSizes {
  total: number;
  /** 顶层各部分（opendots.db、worktrees、outputs……）的字节数，按大小排。 */
  parts: { name: string; bytes: number }[];
  files: number;
  longestRelPath: number;
}

export interface DataDirIssue {
  /** 程序用的代号（勾选警告时原样交回去），不给人看。 */
  code: string;
  message: string;
}

/** POST /data-dir/check 的结果（check.ts 的 CheckResult）。 */
export interface DataDirCheckResult {
  target: string;
  ok: boolean;
  /** 有问题就不能搬。 */
  problems: DataDirIssue[];
  /** 要你逐条勾选。 */
  warnings: DataDirIssue[];
  requiredBytes: number;
  freeBytes: number | null;
  sizes: DataDirSizes;
}

export type ActiveRelocation = {
  active: true;
  moveId: string;
  from: string;
  to: string;
  phase: RelocationPhase;
  /** 复制时是复制过的字节数；核对时从 0 重新数，是核对过的字节数（审查 F-14）。 */
  copiedBytes: number;
  totalBytes: number;
  error: string | null;
};

export type LastRelocation = {
  active: false;
  moveId: string;
  from: string;
  to: string;
  state: RelocationState;
  reason: string | null;
  updatedAt: string;
};

/** GET /data-dir（service.ts 的 DataDirView）。 */
export interface DataDirView {
  path: string;
  source: DataDirSource;
  masterKeyFile: string;
  /** 没接上搬家（只有测试里）时为 false。 */
  relocationEnabled: boolean;
  gate: string | null;
  sizes: DataDirSizes;
  /** 还没删的旧目录。 */
  previous: { moveId: string; path: string; movedAt: string; exists: boolean; bytes: number | null }[];
  /** 进行中的搬家；没有时是最近一次的搬家记录；从没搬过为 null。 */
  relocation: ActiveRelocation | LastRelocation | null;
  /** 关口是 confirm_move 时：从哪个目录复制来的。 */
  confirmMove: { from: string } | null;
  /** 现在正在跑的 Agent、正在处理消息的 Dot（10.3 第 1 步）。 */
  running: { agents: number; dots: number };
}

export interface DeletePreviousResult {
  deleted: boolean;
  /** 删不掉的路径（Windows 上被占用），可以再点一次。 */
  failures: string[];
  /** 一起删掉的旧主密钥文件。 */
  masterKeyDeleted: string | null;
}

const e = encodeURIComponent;

// ---------- 请求（钩子用它们；测试拿假的 fetch 直接调） ----------

export const dataDirCalls = {
  view: (api: ApiClient) => api.get<DataDirView>("/data-dir"),
  check: (api: ApiClient, target: string) => api.post<DataDirCheckResult>("/data-dir/check", { target }),
  /** 回 202 和 moveId；之后关口是 maintenance，网页每秒查 GET /data-dir 看进度。 */
  relocate: (api: ApiClient, target: string, acceptWarnings: readonly string[]) =>
    api.post<{ moveId: string }>("/data-dir/relocate", { target, acceptWarnings: [...acceptWarnings] }),
  /** 只在停下、复制、核对的时候能取消。 */
  cancel: (api: ApiClient) => api.post<{ cancelling: boolean }>("/data-dir/relocate/cancel"),
  /** 关口是 confirm_move 时：true 写标记接着启动，false 退出 OpenDots。 */
  confirmMove: (api: ApiClient, moved: boolean) => api.post<{ moved: boolean; moveId: string | null }>("/data-dir/confirm-move", { moved }),
  deletePrevious: (api: ApiClient, moveId: string) => api.post<DeletePreviousResult>(`/data-dir/previous/${e(moveId)}/delete`),
};

// ---------- 读 ----------

/** 每秒查一次进度（10.4）：正在搬时，或者调用方要求（维护中页）。 */
export const RELOCATION_POLL_MS = 1000;

export function useDataDir(opts: { poll?: boolean } = {}) {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.dataDir(),
    queryFn: () => dataDirCalls.view(api),
    refetchInterval: (q) => (opts.poll || q.state.data?.relocation?.active ? RELOCATION_POLL_MS : false),
  });
}

// ---------- 写 ----------

export function useCheckTarget() {
  const { api } = useServices();
  return useMutation<DataDirCheckResult, Error, string>({ mutationFn: (target) => dataDirCalls.check(api, target) });
}

/** 开始搬：关口马上变成 maintenance，GET /system 和进度一起重拉。 */
export function useRelocate() {
  const { api, queryClient } = useServices();
  return useMutation<{ moveId: string }, Error, { target: string; acceptWarnings: readonly string[] }>({
    mutationFn: (b) => dataDirCalls.relocate(api, b.target, b.acceptWarnings),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: qk.dataDir() });
      void queryClient.invalidateQueries({ queryKey: qk.system() });
    },
  });
}

export function useCancelRelocation() {
  const { api, queryClient } = useServices();
  return useMutation<{ cancelling: boolean }, Error, void>({
    mutationFn: () => dataDirCalls.cancel(api),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: qk.dataDir() }),
  });
}

/** 确认搬家：成功、失败都重拉 GET /system（409 invalid_state 是已经不用确认了，重拉后换页）。 */
export function useConfirmMove() {
  const { api, queryClient } = useServices();
  return useMutation<{ moved: boolean; moveId: string | null }, Error, boolean>({
    mutationFn: (moved) => dataDirCalls.confirmMove(api, moved),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: qk.system() });
      void queryClient.invalidateQueries({ queryKey: qk.dataDir() });
    },
  });
}

export function useDeletePrevious() {
  const { api, queryClient } = useServices();
  return useMutation<DeletePreviousResult, Error, string>({
    mutationFn: (moveId) => dataDirCalls.deletePrevious(api, moveId),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: qk.dataDir() }),
  });
}
