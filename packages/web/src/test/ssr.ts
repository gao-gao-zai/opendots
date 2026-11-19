// SPDX-License-Identifier: GPL-3.0-or-later
// 服务端渲染组件的测试工具（node 环境，没有浏览器）：数据事先放进查询缓存，假的 REST 客户端永远不返回（不会真的请求）。
import { createElement } from "react";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { DEFAULT_SETTINGS } from "@opendots/contracts";
import { qk } from "../api/keys.ts";
import { ServicesContext } from "../api/services.ts";
import type { Services } from "../api/services.ts";

export const emptyPage = { items: [], nextCursor: null };

/** fill 往缓存里放数据；返回的函数渲染一个元素成 HTML。设置、Dot 列表、待处理的请求、未读通知、令牌默认放空的。 */
export function ssr(fill: (qc: QueryClient) => void = () => {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
  qc.setQueryData(qk.settings(), DEFAULT_SETTINGS);
  qc.setQueryData(qk.dots(), emptyPage);
  qc.setQueryData(qk.requests({ status: "pending" }), emptyPage);
  qc.setQueryData(qk.notifications({ status: "unread" }), emptyPage);
  qc.setQueryData(qk.apiTokens(), emptyPage);
  fill(qc);
  const never = () => new Promise<never>(() => {});
  const services = {
    api: { url: (p: string) => p, get: never, getText: never, post: never, command: never },
    live: { isLive: () => true, lastSequence: 0 },
    queryClient: qc,
  } as unknown as Services;
  return (el: ReactElement) =>
    renderToStaticMarkup(createElement(ServicesContext.Provider, { value: services }, createElement(QueryClientProvider, { client: qc }, el)));
}
