// SPDX-License-Identifier: GPL-3.0-or-later
// 外部程序令牌和网页会话的接口（m5-spec 5.3、5.7、5.11、11.1）。
// 列表、配对码、操作记录、网页会话的返回形状定义在服务端（server/src/http/api-tokens.ts、web-sessions.ts），
// contracts 里没有，这里照抄一份（交回报告"contracts 缺的"）。
// 配对码只在新建、重新生成那一次的响应里给，网页只放在这个标签页的内存里（不进 localStorage）：刷新以后要重新生成。
import { useMutation, useQuery } from "@tanstack/react-query";
import type { ApiToken, ApiTokenListMeta, ApiTokenScope } from "@opendots/contracts";
import { createStore, useStore } from "../lib/store.ts";
import type { ApiClient } from "./client.ts";
import type { InputOf } from "./commands.ts";
import { qk } from "./keys.ts";
import type { ListPage } from "./keys.ts";
import { useServices } from "./services.ts";

/** GET /api-tokens 的一项：去掉哈希，加最后使用时间、是否过期、配对码的到期时间（server 的 ApiTokenView）。 */
export interface ApiTokenView extends Omit<ApiToken, "tokenHash"> {
  lastUsedAt: string | null;
  expired: boolean;
  /** 等待领取、手上有没用掉的配对码时它的到期时间；别的为 null。 */
  pairingExpiresAt: string | null;
}

/** 令牌详情里的一条命令（server 的 ApiTokenActivity，来自命令回执）。 */
export interface ApiTokenActivity {
  commandId: string;
  commandType: string;
  status: "accepted" | "rejected";
  at: string;
  error: { code: string; message: string } | null;
}

/** GET /web-sessions 的一项（server 的 WebSessionView）：id 是会话哈希再算一次哈希的前 16 位；current 是发请求的这个浏览器。 */
export interface WebSessionView {
  id: string;
  createdAt: string;
  expiresAt: string;
  lastSeenAt: string;
  current: boolean;
}

export interface Pairing {
  code: string;
  expiresAt: string;
}

/** POST /api-tokens 的响应：命令回执加配对码（命令被接受才有）。 */
export interface ApiTokenCreateResponse {
  commandId: string;
  sequence: number;
  result: { tokenId: string } | null;
  pairingCode: string | null;
  pairingExpiresAt: string | null;
}

/** POST /api-tokens/:id/pairing-code 的响应。 */
export interface PairingCodeResponse {
  tokenId: string;
  pairingCode: string;
  pairingExpiresAt: string;
}

const e = encodeURIComponent;

// ---------- 配对码：只在这个标签页的内存里 ----------

const pairings = createStore<Readonly<Record<string, Pairing>>>({});

export function rememberPairing(tokenId: string, p: Pairing): void {
  pairings.set({ ...pairings.get(), [tokenId]: p });
}

export function forgetPairing(tokenId: string): void {
  const { [tokenId]: _drop, ...rest } = pairings.get();
  pairings.set(rest);
}

/** 这个标签页拿到过的、这个令牌的配对码（过没过期由调用方按时间算）。 */
export function usePairing(tokenId: string): Pairing | null {
  return useStore(pairings)[tokenId] ?? null;
}

// ---------- 请求（钩子用它们；测试拿假的 fetch 直接调） ----------

export const tokenCalls = {
  /** 列表加上小程序的位置 mcpShim（老的后台没有）。 */
  list: (api: ApiClient) => api.get<ListPage<ApiTokenView> & ApiTokenListMeta>("/api-tokens"),
  activity: (api: ApiClient, tokenId: string) => api.get<ListPage<ApiTokenActivity>>(`/api-tokens/${e(tokenId)}/activity`),
  webSessions: (api: ApiClient) => api.get<ListPage<WebSessionView>>("/web-sessions"),
  /** api_token.create（命令，带 commandId）；响应多带配对码。 */
  create: async (api: ApiClient, b: ApiTokenCreateInput) => (await api.command("POST", "/api-tokens", { ...b })) as unknown as ApiTokenCreateResponse,
  /** 不是命令的 POST：旧的配对码作废，给一个新的。 */
  pairingCode: (api: ApiClient, tokenId: string) => api.post<PairingCodeResponse>(`/api-tokens/${e(tokenId)}/pairing-code`),
  revoke: (api: ApiClient, tokenId: string) => api.command("POST", `/api-tokens/${e(tokenId)}/revoke`, {}),
  /** api_token.update：改名（审查 F-TK-2）。吊销了的不能改。 */
  rename: (api: ApiClient, tokenId: string, name: string) => api.command("PATCH", `/api-tokens/${e(tokenId)}`, { name }),
  revokeWebSession: (api: ApiClient, id: string) => api.command("DELETE", `/web-sessions/${e(id)}`),
};

/** 新建被接受后：配对码记进内存，返回令牌编号（被拒时没有）。 */
export function acceptCreated(res: ApiTokenCreateResponse): string | null {
  const tokenId = res.result?.tokenId ?? null;
  if (tokenId && res.pairingCode && res.pairingExpiresAt) rememberPairing(tokenId, { code: res.pairingCode, expiresAt: res.pairingExpiresAt });
  return tokenId;
}

/** 这个标签页现在记着的配对码（测试看）。 */
export function pairingOf(tokenId: string): Pairing | null {
  return pairings.get()[tokenId] ?? null;
}

// ---------- 读 ----------

export function useApiTokens() {
  const { api } = useServices();
  // 最后使用时间不产生事件：开着这一页时每分钟重拉一次（服务端每分钟最多写一次）
  return useQuery({ queryKey: qk.apiTokens(), queryFn: () => tokenCalls.list(api), refetchInterval: 60_000 });
}

export function useApiTokenActivity(tokenId: string | null) {
  const { api } = useServices();
  return useQuery({
    queryKey: qk.apiTokenActivity(tokenId ?? ""),
    queryFn: () => tokenCalls.activity(api, tokenId ?? ""),
    enabled: !!tokenId,
    staleTime: 0,
  });
}

export function useWebSessions() {
  const { api } = useServices();
  return useQuery({ queryKey: qk.webSessions(), queryFn: () => tokenCalls.webSessions(api) });
}

// ---------- 写 ----------

export type ApiTokenCreateInput = InputOf<"api_token.create"> & { scope: ApiTokenScope };

/** 新建（api_token.create）：被接受后响应里带配对码，记进内存。 */
export function useCreateApiToken(onCreated: (tokenId: string) => void) {
  const { api, queryClient } = useServices();
  return useMutation<ApiTokenCreateResponse, Error, ApiTokenCreateInput>({
    mutationFn: (b) => tokenCalls.create(api, b),
    onSuccess: (res) => {
      const tokenId = acceptCreated(res);
      if (!tokenId) return;
      // 列表上的配对码到期时间是服务端算的，事件里没有：不管事件流在不在都重拉
      void queryClient.invalidateQueries({ queryKey: qk.apiTokens() });
      onCreated(tokenId);
    },
  });
}

/** 重新生成配对码（不是命令，旧的作废）：只有等待领取的令牌能做。 */
export function useRegeneratePairing() {
  const { api, queryClient } = useServices();
  return useMutation<PairingCodeResponse, Error, string>({
    mutationFn: (tokenId) => tokenCalls.pairingCode(api, tokenId),
    onSuccess: (res) => {
      rememberPairing(res.tokenId, { code: res.pairingCode, expiresAt: res.pairingExpiresAt });
      void queryClient.invalidateQueries({ queryKey: qk.apiTokens() });
    },
  });
}

/** 吊销（api_token.revoke）：不能恢复。 */
export function useRevokeApiToken() {
  const { api, queryClient } = useServices();
  return useMutation<unknown, Error, string>({
    mutationFn: (tokenId) => tokenCalls.revoke(api, tokenId),
    onSuccess: (_res, tokenId) => {
      forgetPairing(tokenId);
      void queryClient.invalidateQueries({ queryKey: qk.apiTokens() });
    },
  });
}

/** 改令牌的名字（名字会写进 Dot 收到的消息里，"经「名字」"）。 */
export function useRenameApiToken() {
  const { api, queryClient } = useServices();
  return useMutation<unknown, Error, { tokenId: string; name: string }>({
    mutationFn: ({ tokenId, name }) => tokenCalls.rename(api, tokenId, name),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: qk.apiTokens() }),
  });
}

/** 吊销一个网页会话（DELETE /web-sessions/:id，不是命令）：吊销这个浏览器自己的就等于退出，下一个请求要重新配对。 */
export function useRevokeWebSession() {
  const { api, queryClient } = useServices();
  return useMutation<unknown, Error, string>({
    mutationFn: (id) => tokenCalls.revokeWebSession(api, id),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: qk.webSessions() }),
  });
}
