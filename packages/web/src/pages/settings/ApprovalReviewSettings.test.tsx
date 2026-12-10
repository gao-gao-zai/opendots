// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "@opendots/contracts";
import type { ModelRef } from "@opendots/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { qk } from "../../api/keys.ts";
import { ServicesContext, type Services } from "../../api/services.ts";
import { ApprovalReviewSettings, approvalReviewProblems } from "./ApprovalReviewSettings.tsx";
import { hrefFor, links, parseHash } from "../../lib/router.ts";

const model: ModelRef = { provider: "openai", modelId: "review-model", baseUrl: null, apiKeySecret: null, contextWindow: null, reasoning: null };
const defaults = DEFAULT_SETTINGS.approvalReview;

function renderSettings(settings = DEFAULT_SETTINGS) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
  queryClient.setQueryData(qk.settings(), settings);
  const never = () => new Promise<never>(() => {});
  const services = { api: { url: (p: string) => p, get: never, post: never, command: never }, live: { isLive: () => true }, queryClient } as unknown as Services;
  return renderToStaticMarkup(<ServicesContext.Provider value={services}><QueryClientProvider client={queryClient}><ApprovalReviewSettings /></QueryClientProvider></ServicesContext.Provider>);
}

describe("自动审核设置", () => {
  it("默认关闭；原生审核启用不依赖独立模型，填写模型后仍须配置完整", () => {
    expect(defaults.enabled).toBe(false);
    expect(defaults.reviewSpawns).toBe(false);
    expect(approvalReviewProblems(defaults)).toEqual([]);
    expect(approvalReviewProblems({ ...defaults, enabled: true, model: null })).toEqual([]);
    expect(approvalReviewProblems({ ...defaults, enabled: true, reviewSpawns: true, model: null })).toEqual([]);
    expect(approvalReviewProblems({ ...defaults, enabled: true, model })).toEqual([]);
    expect(approvalReviewProblems({ ...defaults, model: { ...model, modelId: " " } })).toContain("审核模型：请填供应商和模型编号");
  });

  it("拒绝无效接口、密钥名和窗口，允许供应商默认配置", () => {
    expect(approvalReviewProblems({ ...defaults, model: { ...model, baseUrl: "javascript:alert(1)", apiKeySecret: "secret/name", contextWindow: 0 } })).toHaveLength(3);
    expect(approvalReviewProblems({ ...defaults, model: { ...model, baseUrl: "https://api.example.invalid/v1", apiKeySecret: "review-key", contextWindow: 32_000 } })).toEqual([]);
  });

  it("检查超时、每日次数边界及缺失/非有限花费，不把零花费上限当成关闭", () => {
    for (const timeoutSec of [Number.NaN, 4, 121, 5.5]) expect(approvalReviewProblems({ ...defaults, timeoutSec }).length).toBeGreaterThan(0);
    for (const maxRequestsPerDay of [0, 10_001, 1.1]) expect(approvalReviewProblems({ ...defaults, maxRequestsPerDay }).length).toBeGreaterThan(0);
    for (const dailyCostUsd of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) expect(approvalReviewProblems({ ...defaults, dailyCostUsd }).length).toBeGreaterThan(0);
    expect(approvalReviewProblems({ ...defaults, timeoutSec: 5, maxRequestsPerDay: 1, dailyCostUsd: null })).toEqual([]);
    expect(approvalReviewProblems({ ...defaults, timeoutSec: 120, maxRequestsPerDay: 10_000, dailyCostUsd: 0.01 })).toEqual([]);
  });

  it("设置分区可直接打开且路由往返不丢失", () => {
    const route = { page: "settings", section: "approval-review", itemId: null } as const;
    expect(links.settings("approval-review")).toBe("#/settings/approval-review");
    expect(parseHash(hrefFor(route))).toEqual(route);
  });

  it("实际设置界面说明条件不足即拒绝、人工可抢先及无法安全回复时停止", () => {
    const html = renderSettings();
    expect(html).toContain("只决定允许一次或拒绝本次");
    expect(html).toContain("不新增待人工请求");
    expect(html).toContain("超时后拒绝本次请求");
    expect(html).toContain("本次或当日已有审核费用未知都会拒绝");
    expect(html).toContain("已处理或失效的请求不会被旧审核结论覆盖");
    expect(html).toContain("有安全拒绝选项时向 Agent 回复");
    expect(html).toContain("否则关闭请求并停止仍有效的 Agent，不猜测协议选项");
    expect(html).not.toContain("保留请求等你处理");
    expect(html).not.toContain("会转人工");
    expect(html).not.toContain("试跑");
  });

  it("原生审核和独立模型用途、费用与不支持时拒绝的边界均有明确说明", () => {
    const html = renderSettings({ ...DEFAULT_SETTINGS, approvalReview: { ...defaults, enabled: true, model: null } });
    expect(html).toContain("启用自动审核");
    expect(html).toContain("原生审核无需配置独立模型");
    expect(html).toContain("不调用下方配置的独立模型");
    expect(html).toContain("仅用于内置工具和已开启的派活审核");
    expect(html).toContain("不保证所有环境支持或免费");
    expect(html).toContain("不支持、审核失败或结论不确定时拒绝，不静默转人工");
    expect(html).toContain("未配置模型时拒绝这类请求");
    expect(html).toContain("不代表原生审核费用上限");
    expect(html).toContain("在新开或恢复 Agent 会话时生效，已有运行会话不会热切换");
    expect(html).toContain("已有的 Codex/Claude 待批准工具请求会直接拒绝并说明理由，不转人工");
    expect(html).not.toContain("启用自动审核前，请设置审核模型");
    expect(html).not.toContain("设置模型并保存后，才能启用自动审核");
  });
});
