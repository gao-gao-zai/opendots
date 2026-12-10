// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ApprovalReviewAudit } from "@opendots/contracts";
import { ApprovalReviewDetails } from "./RequestCard.tsx";
import { request } from "../test/fixtures.ts";

const review: ApprovalReviewAudit = {
  status: "reviewing",
  model: { provider: "openai", modelId: "review-model", baseUrl: null, apiKeySecret: "private-key-name", contextWindow: null, reasoning: null },
  policyHash: "policy-123", requestHash: "request-456",
  requestedAt: "2026-12-08T01:00:00.000Z", startedAt: "2026-12-08T01:00:01.000Z", completedAt: null,
  workOrderId: null, reason: "", usage: null,
};

describe("请求卡自动审核记录", () => {
  it("旧请求没有审核记录时不新增展示", () => {
    expect(renderToStaticMarkup(<ApprovalReviewDetails request={request()} />)).toBe("");
  });

  it("排队和审核期间明确允许人工直接处理，显示模型及可追溯摘要", () => {
    for (const status of ["queued", "reviewing"] as const) {
      const html = renderToStaticMarkup(<ApprovalReviewDetails request={request({ autoReview: { ...review, status } })} />);
      expect(html).toContain("你也可以直接处理");
      expect(html).toContain("openai/review-model");
      expect(html).toContain("policy-123");
      expect(html).toContain("request-456");
      expect(html).toContain("独立模型");
      expect(html).not.toContain("private-key-name");
    }
  });

  it("原生审核无独立模型时显示真实来源和理由，不冒报平台回复或独立用量", () => {
    for (const source of ["native_codex", "native_claude"] as const) {
      const reason = "原生审核拒绝：操作超出用户明确授权范围";
      const html = renderToStaticMarkup(<ApprovalReviewDetails request={request({ status: "resolved", answeredBy: "auto_review", autoReview: { ...review, source, model: null, status: "denied", reason, startedAt: null, usage: null } })} />);
      expect(html).toContain(source === "native_codex" ? "Codex 原生审核" : "Claude 原生审核");
      expect(html).toContain(reason);
      expect(html).toContain("原生审核已完成本次决定");
      expect(html).not.toContain("审核模型");
      expect(html).not.toContain("模型用量");
      expect(html).not.toContain("审核花费");
      expect(html).not.toContain("正在回复 Agent");
      expect(html).not.toContain("回复已送达");
    }
  });

  it("平台确定拒绝无模型时显示平台策略，不假称调用独立模型", () => {
    const html = renderToStaticMarkup(<ApprovalReviewDetails request={request({ status: "expired", responseCapability: "not_resumable", autoReview: { ...review, source: "platform", model: null, status: "denied", reason: "当前运行环境不支持原生审核" } })} />);
    expect(html).toContain("平台策略");
    expect(html).toContain("当前运行环境不支持原生审核");
    expect(html).not.toContain("审核模型");
    expect(html).not.toContain("独立模型");
  });

  it("原生或历史记录缺失拒绝理由时明确标记缺失，不编造具体原因", () => {
    for (const source of ["native_codex", "native_claude", "platform", "independent"] as const) {
      const html = renderToStaticMarkup(<ApprovalReviewDetails request={request({ status: "resolved", autoReview: { ...review, source, model: null, status: "denied", reason: "  " } })} />);
      expect(html).toContain(source.startsWith("native_") ? "原生审核已拒绝，未提供具体理由" : source === "platform" ? "平台已拒绝，未记录具体理由" : "审核已拒绝，未记录具体理由");
      expect(html).not.toContain("超出任务范围");
      expect(html).not.toContain("审核超时");
    }
  });

  it("旧版转人工历史和失效结论不会显示已批准，并将模型理由按纯文本显示", () => {
    for (const status of ["manual", "stale"] as const) {
      const html = renderToStaticMarkup(<ApprovalReviewDetails request={request({ autoReview: { ...review, status, reason: "<script>alert(1)</script>" } })} />);
      expect(html).toContain(status === "manual" ? "旧版自动审核转人工记录" : "自动审核已失效");
      expect(html).toContain("&lt;script&gt;");
      expect(html).not.toContain("<script>");
      expect(html).not.toContain("决定批准");
    }
  });

  it("区分审核决定和回复送达，未知费用不写成零", () => {
    const html = renderToStaticMarkup(<ApprovalReviewDetails request={request({ status: "answered", answeredBy: "auto_review", autoReview: { ...review, status: "allowed", usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 0, costUsd: null } } })} />);
    expect(html).toContain("自动审核决定批准一次");
    expect(html).toContain("正在回复 Agent");
    expect(html).toContain("输入 100");
    expect(html).toContain("未知（未取得可计价费用）");
    expect(html).not.toContain("$0.000000");
  });

  it("拒绝结论和已知费用有独立记录，提交答复不代表已经送达", () => {
    const html = renderToStaticMarkup(<ApprovalReviewDetails request={request({ status: "answered", answeredBy: "auto_review", autoReview: { ...review, status: "denied", completedAt: "2026-12-08T01:00:02.000Z", reason: "操作超出任务范围", usage: { input: 50, output: 10, cacheRead: 0, cacheWrite: 0, costUsd: 0.0012 } } })} />);
    expect(html).toContain("自动审核决定拒绝");
    expect(html).toContain("操作超出任务范围");
    expect(html).toContain("$0.001200");
    expect(html).toContain("审核结束");
    expect(html).toContain("正在回复 Agent");
    expect(html).not.toContain("回复已送达");
    expect(html).not.toContain("转人工");
  });

  it("各种原生协议都从审核记录显示具体拒绝理由，不依赖协议是否有 reason 字段", () => {
    for (const nativeMethod of ["can_use_tool", "builtin/tool_approval", "item/commandExecution/requestApproval", "session/request_permission"]) {
      const reason = "拒绝原因：目标目录不在本次任务范围，请改用已授权目录";
      const html = renderToStaticMarkup(<ApprovalReviewDetails request={request({ nativeMethod, status: "answered", answeredBy: "auto_review", response: { optionId: "deny", text: null }, autoReview: { ...review, status: "denied", reason } })} />);
      expect(html).toContain(reason);
      expect(html).toContain("自动审核决定拒绝");
      expect(html).not.toContain("理由已送达");
      expect(html).not.toContain("回复已送达");
    }
  });

  it("Codex 和 ACP 原生拒绝已送达时不冒报后续理由消息也已送达", () => {
    for (const nativeMethod of ["item/commandExecution/requestApproval", "session/request_permission"]) {
      const reason = "审核模型调用超时，已拒绝本次操作";
      const html = renderToStaticMarkup(<ApprovalReviewDetails request={request({ nativeMethod, status: "resolved", answeredBy: "auto_review", response: { optionId: "deny", text: null }, autoReview: { ...review, status: "denied", reason } })} />);
      expect(html).toContain(reason);
      expect(html).toContain("回复已送达");
      expect(html).not.toContain("理由已送达");
      expect(html).not.toContain("平台消息已送达");
    }
  });

  it("工具拒绝只有 resolved 才显示回复已送达，失效或人工决定不冒报自动回复", () => {
    const html = renderToStaticMarkup(<ApprovalReviewDetails request={request({ status: "resolved", answeredBy: "auto_review", autoReview: { ...review, status: "denied" } })} />);
    expect(html).toContain("自动审核决定拒绝");
    expect(html).toContain("回复已送达");
    expect(html).not.toContain("正在回复 Agent");
    for (const r of [
      request({ status: "expired", answeredBy: "auto_review", autoReview: { ...review, status: "denied" } }),
      request({ status: "resolved", answeredBy: "user", autoReview: { ...review, status: "stale" } }),
    ]) expect(renderToStaticMarkup(<ApprovalReviewDetails request={r} />)).not.toContain("回复已送达");
  });

  it("派活审核明确只允许本次派活", () => {
    const html = renderToStaticMarkup(<ApprovalReviewDetails request={request({ kind: "spawn_approval", autoReview: { ...review, status: "allowed" } })} />);
    expect(html).toContain("自动审核决定允许本次派活");
    expect(html).not.toContain("整个会话");
  });

  it("无安全拒绝通道的已关闭请求明确未发送答复，不冒报送达或转人工", () => {
    const html = renderToStaticMarkup(<ApprovalReviewDetails request={request({ status: "expired", responseCapability: "not_resumable", autoReview: { ...review, status: "denied", reason: "协议没有安全拒绝选项" } })} />);
    expect(html).toContain("自动审核决定拒绝");
    expect(html).toContain("协议没有安全拒绝选项");
    expect(html).toContain("无法安全回复，未发送工具答复");
    expect(html).not.toContain("回复已送达");
    expect(html).not.toContain("正在回复 Agent");
    expect(html).not.toContain("转人工");
  });

  it("派活拒绝显示本次派活已拒绝，不冒报向 Agent 送达工具答复", () => {
    const reason = "本次任务未获准在该机器以完全访问运行";
    const html = renderToStaticMarkup(<ApprovalReviewDetails request={request({ kind: "spawn_approval", status: "resolved", answeredBy: "auto_review", response: { decision: "reject", note: reason }, autoReview: { ...review, status: "denied", reason } })} />);
    expect(html).toContain("自动审核决定拒绝本次派活");
    expect(html).toContain(reason);
    expect(html).not.toContain("回复已送达");
    expect(html).not.toContain("正在回复 Agent");
  });
});
