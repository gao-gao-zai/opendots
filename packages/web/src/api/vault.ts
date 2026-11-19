// SPDX-License-Identifier: GPL-3.0-or-later
// 密钥库的接口（m5-spec 9.7、9.9～9.11、11.1）：GET /vault、解锁、忘了口令、四种切换。都不是命令（请求体严格校验，不能带 commandId），
// 操作完成后由平台自己提交 vault.* 内部命令留下记录，事件来了 cacheUpdates.ts 重拉 GET /vault 和 GET /system。
// 返回形状定义在服务端（server/src/secrets/manager.ts 的 VaultInfo，server/src/http/vault.ts 的响应），contracts 里没有，
// 这里照抄一份（交回报告"contracts 缺的"）。口令只放在请求体里，不进查询缓存、不进地址。
import { useMutation, useQuery } from "@tanstack/react-query";
import type { VaultMode } from "@opendots/contracts";
import { ApiRequestError } from "./client.ts";
import type { ApiClient } from "./client.ts";
import { qk } from "./keys.ts";
import { useServices } from "./services.ts";

/** GET /vault（形状在 server/src/secrets/manager.ts 的 VaultInfo）：不含盐、不含任何密钥材料。 */
export interface VaultInfo {
  mode: VaultMode;
  /** busy：正在切换（9.7）。 */
  state: "locked" | "unlocked" | "busy";
  keyFile: string;
  keyId: string | null;
  kdf: { alg: "argon2id"; memoryKiB: number; passes: number; parallelism: number } | null;
  /** 这次启动以来口令错了几次（成功后清零，不落盘）。 */
  failedAttempts: number;
  /** 还要等多久才能再试（毫秒）。 */
  retryAfterMs: number;
  secretCount: number;
  /** 用现在的主密钥解不开的密钥名（升级后第一次启动时可能有，9.6）。锁定时为空。 */
  undecryptable: string[];
  /** 切到口令模式之前就有、之后还没更新过的密钥名（9.7"旧密文不清"）。不在口令模式时是空的。 */
  notReplaced: string[];
  /** 切到口令模式之前就有、之后更新过的密钥名：标"已换"（9.7，审查 F-05）。 */
  replaced: string[];
  /** 这个 Node 支不支持 Argon2（9.3 的试算）；还没试过为 null。 */
  argon2Supported: boolean | null;
  /** 主密钥文件没换成（9.7 第 5 步）：内存里已经是新的主密钥，重启时会再试。 */
  renamePending: boolean;
  /** 上次启动时的口令错误次数（最近一条 vault.unlocked）。 */
  lastUnlockFailedAttempts: number | null;
  /** 启动时的提示（"上次的切换没有完成"之类，9.8）。 */
  notice: string | null;
}

/** 操作成功的响应：结果加上操作之后的状态（server/src/http/vault.ts 的 respond）。 */
export type VaultResult<T> = T & { vault: VaultInfo };

export type VaultResetInput = { confirmText: string; mode: VaultMode; passphrase?: string };

/** 口令错（403 wrong_passphrase）、还要等（429 busy）时服务端带的数（details）。 */
export interface VaultRetry {
  failedAttempts: number | null;
  retryAfterMs: number;
}

/** 从密钥库的错误里取出"已经错了几次、还要等多久"；不是这两种错误返回 null。 */
export function vaultRetryOf(error: unknown): VaultRetry | null {
  if (!(error instanceof ApiRequestError)) return null;
  if (error.code !== "wrong_passphrase" && error.code !== "busy") return null;
  const d = (error.details ?? {}) as { failedAttempts?: unknown; retryAfterMs?: unknown };
  const failed = typeof d.failedAttempts === "number" ? d.failedAttempts : null;
  const ms = typeof d.retryAfterMs === "number" && Number.isFinite(d.retryAfterMs) && d.retryAfterMs > 0 ? d.retryAfterMs : 0;
  return { failedAttempts: failed, retryAfterMs: ms };
}

// ---------- 请求（钩子用它们；测试拿假的 fetch 直接调） ----------

export const vaultCalls = {
  info: (api: ApiClient) => api.get<VaultInfo>("/vault"),
  unlock: (api: ApiClient, passphrase: string) => api.post<VaultResult<{ failedAttempts: number }>>("/vault/unlock", { passphrase }),
  reset: (api: ApiClient, b: VaultResetInput) => api.post<VaultResult<{ keyId: string; deleted: string[] }>>("/vault/reset", { ...b }),
  /** 默认 → 口令（目标为口令模式的轮换）。 */
  enable: (api: ApiClient, passphrase: string) =>
    api.post<VaultResult<{ keyId: string; secrets: number }>>("/vault/passphrase", { passphrase, acknowledgeLoss: true }),
  /** 改口令（不换主密钥）。 */
  change: (api: ApiClient, current: string, next: string) => api.put<VaultResult<{ keyId: string }>>("/vault/passphrase", { current, next }),
  /** 口令 → 默认（不轮换）。 */
  disable: (api: ApiClient, current: string) => api.post<VaultResult<{ keyId: string }>>("/vault/passphrase/disable", { current }),
  /** 轮换主密钥；口令模式下带现在的口令。 */
  rotate: (api: ApiClient, current?: string) =>
    api.post<VaultResult<{ keyId: string; secrets: number }>>("/vault/rotate", current === undefined ? {} : { current }),
};

// ---------- 读 ----------

/** 密钥库的状态。还要等着再试、正在切换时每秒重拉（倒计时、状态跟着变）。 */
export function useVault(opts: { enabled?: boolean } = {}) {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.vault(),
    queryFn: () => vaultCalls.info(api),
    enabled: opts.enabled ?? true,
    refetchInterval: (q) => {
      const v = q.state.data;
      return v && (v.state === "busy" || v.retryAfterMs > 0) ? 1000 : false;
    },
  });
}

// ---------- 写 ----------

/** 操作完成：响应里带着新的状态，直接写进缓存；GET /system 的 vault、gate 也会变，一起重拉。 */
function useVaultMutation<V, R extends object>(fn: (api: ApiClient, v: V) => Promise<VaultResult<R>>) {
  const { api, queryClient } = useServices();
  return useMutation<VaultResult<R>, Error, V>({
    mutationFn: (v) => fn(api, v),
    onSuccess: (res) => {
      queryClient.setQueryData(qk.vault(), res.vault);
      void queryClient.invalidateQueries({ queryKey: qk.system() });
    },
    // 口令错、还要等：错误次数和等待时间变了
    onError: () => void queryClient.invalidateQueries({ queryKey: qk.vault() }),
  });
}

export const useUnlockVault = () => useVaultMutation((api, passphrase: string) => vaultCalls.unlock(api, passphrase));
export const useResetVault = () => useVaultMutation((api, b: VaultResetInput) => vaultCalls.reset(api, b));
export const useEnablePassphrase = () => useVaultMutation((api, passphrase: string) => vaultCalls.enable(api, passphrase));
export const useChangePassphrase = () => useVaultMutation((api, b: { current: string; next: string }) => vaultCalls.change(api, b.current, b.next));
export const useDisablePassphrase = () => useVaultMutation((api, current: string) => vaultCalls.disable(api, current));
export const useRotateVault = () => useVaultMutation((api, current: string | undefined) => vaultCalls.rotate(api, current));
