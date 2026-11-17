// SPDX-License-Identifier: GPL-3.0-or-later
// 入口：建 QueryClient 和全局服务，开事件流，挂上应用。
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ApiRequestError } from "./api/client.ts";
import { ServicesContext, createBrowserServices } from "./api/services.ts";
import { App } from "./App.tsx";
// 样式：令牌 → 旧页面还在用的结构样式（重做完删掉）→ 共用样式 → 各组页面自己的样式
import "./styles/tokens.css";
import "./styles/legacy.css";
import "./styles/base.css";
import "./styles/conversation.css";
import "./styles/agents-workorders.css";
import "./styles/lists.css";
import "./styles/settings-forms.css";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // 数据靠事件流保持新鲜；切回窗口时不重拉，重新打开页面时超过一分钟的才重拉（兜底磁盘占用这类没有事件的字段）。
      staleTime: 60_000,
      refetchOnWindowFocus: false,
      // 服务端明确拒绝的（4xx）不重试；连不上的重试两次。
      retry: (count, error) => !(error instanceof ApiRequestError && error.status >= 400 && error.status < 500) && count < 2,
    },
    mutations: { retry: false },
  },
});

const services = createBrowserServices(queryClient);
services.live.start();

const root = document.getElementById("root");
if (!root) throw new Error("找不到 #root");
createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <ServicesContext.Provider value={services}>
        <App />
      </ServicesContext.Provider>
    </QueryClientProvider>
  </StrictMode>,
);
