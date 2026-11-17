// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import type { NotificationParams, ThreadItem, Turn } from "./protocol.ts";
import {
  countDiffLines,
  countLines,
  failureKindOf,
  fileChangeEntry,
  steerErrorKind,
  translateItem,
  translateRateLimits,
  translateTokenUsage,
  turnOutcome,
} from "./translate.ts";

const item = (x: Record<string, unknown>) => x as unknown as ThreadItem;
const turn = (x: Partial<Turn>): Turn =>
  ({ id: "t", rootTurnId: "t", items: [], itemsView: "notLoaded", status: "completed", error: null, startedAt: null, completedAt: null, durationMs: null, ...x }) as Turn;

describe("行数", () => {
  it("countLines：末尾换行不算新行", () => {
    expect(countLines("")).toBe(0);
    expect(countLines("a")).toBe(1);
    expect(countLines("a\n")).toBe(1);
    expect(countLines("a\nb")).toBe(2);
  });

  it("countDiffLines：跳过文件头，只数段内的", () => {
    expect(countDiffLines("--- a/x\n+++ b/x\n@@ -1 +1,2 @@\n-a\n+b\n+c\n@@ -9 +10 @@\n-z\n")).toEqual({ added: 2, removed: 2 });
    // 没有 @@ 时整段都数
    expect(countDiffLines("+a\n-b\n c\n")).toEqual({ added: 1, removed: 1 });
  });

  it("fileChangeEntry：改名取新路径，空内容不知道行数", () => {
    expect(fileChangeEntry({ path: "/a", kind: { type: "update", move_path: "/b" }, diff: "@@ -1 +1 @@\n-x\n+y\n" })).toEqual({ path: "/b", kind: "update", added: 1, removed: 1 });
    expect(fileChangeEntry({ path: "/a", kind: { type: "update", move_path: null }, diff: "" })).toEqual({ path: "/a", kind: "update", added: null, removed: null });
    expect(fileChangeEntry({ path: "/a", kind: { type: "delete" }, diff: "" })).toEqual({ path: "/a", kind: "delete", added: 0, removed: null });
    expect(fileChangeEntry({ path: "/a", kind: { type: "add" }, diff: "1\n2\n3" })).toEqual({ path: "/a", kind: "add", added: 3, removed: 0 });
  });
});

describe("translateItem", () => {
  it("编号和用户消息（只取文字）", () => {
    const d = translateItem("ag", item({ type: "userMessage", id: "u1", content: [{ type: "image", url: "x" }, { type: "text", text: "hi", text_elements: [] }] }), "completed");
    expect(d).toMatchObject({ id: "itm:codex:ag:u1", nativeId: "u1", type: "user_message", status: "completed", text: "hi" });
    expect(translateItem("ag", item({ type: "userMessage", id: "u2", content: [] }), "started")).toMatchObject({ status: "in_progress", text: null });
  });

  it("思考：有摘要用摘要，否则用原文", () => {
    expect(translateItem("ag", item({ type: "reasoning", id: "r", summary: ["a", "b"], content: ["x"] }), "completed")?.text).toBe("a\n\nb");
    expect(translateItem("ag", item({ type: "reasoning", id: "r", summary: [], content: ["x"] }), "completed")?.text).toBe("x");
  });

  it("命令：状态照搬，被拒绝的也给出输出", () => {
    const d = translateItem("ag", item({ type: "commandExecution", id: "c", command: "ls", cwd: "/w", status: "declined", aggregatedOutput: null, exitCode: null }), "completed");
    expect(d).toMatchObject({ type: "command", status: "declined", command: "ls", cwd: "/w", output: "", exitCode: null });
    expect(translateItem("ag", item({ type: "commandExecution", id: "c", command: "ls", cwd: "/w", status: "failed", aggregatedOutput: "x", exitCode: 2 }), "completed")).toMatchObject({ status: "failed", output: "x", exitCode: 2 });
  });

  it("压缩、MCP 调用、计划、不认识的种类", () => {
    expect(translateItem("ag", item({ type: "contextCompaction", id: "k" }), "started")).toMatchObject({ type: "compaction", status: "in_progress", text: "正在压缩上下文" });
    // 里程碑 2 起 MCP 调用是 tool_call 条目（m2-spec 2.2），详见 translate-m2-c.test.ts。
    expect(translateItem("ag", item({ type: "mcpToolCall", id: "m", server: "opendots", tool: "submit_report", status: "failed", error: { message: "boom" } }), "completed")).toMatchObject({
      type: "tool_call",
      status: "failed",
      text: "调用 MCP 工具 opendots.submit_report：boom",
      tool: { server: "opendots", name: "submit_report" },
    });
    expect(translateItem("ag", item({ type: "plan", id: "p", text: "" }), "completed")).toMatchObject({ type: "notice", text: null });
    expect(translateItem("ag", item({ type: "sleep", id: "s" }), "completed")).toMatchObject({ type: "notice", text: "Codex 条目：sleep" });
    expect(translateItem("ag", item({ type: "hookPrompt", id: "h" }), "completed")).toBeNull();
    expect(translateItem("ag", item({ type: "functionCallOutput", id: "f" }), "completed")).toBeNull();
  });
});

describe("用量和额度", () => {
  const usage = (last: Partial<Record<string, number>>): NotificationParams<"thread/tokenUsage/updated"> =>
    ({
      threadId: "th",
      turnId: "t",
      tokenUsage: {
        total: { totalTokens: 100, inputTokens: 90, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 0 },
        last: { totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, ...last },
        modelContextWindow: null,
      },
    }) as NotificationParams<"thread/tokenUsage/updated">;

  it("只有 totalTokens 的是估计值", () => {
    expect(translateTokenUsage(usage({ totalTokens: 50 }))).toEqual({ type: "usage.updated", contextTokens: 50, isEstimate: true, totalTokens: 100, window: null, costUsd: null });
    expect(translateTokenUsage(usage({ totalTokens: 50, inputTokens: 45, outputTokens: 5 })).isEstimate).toBe(false);
    expect(translateTokenUsage(usage({})).isEstimate).toBe(false);
  });

  const rl = (over: Record<string, unknown>): NotificationParams<"account/rateLimits/updated"> =>
    ({
      rateLimits: {
        limitId: "codex",
        limitName: null,
        normalModelSlug: null,
        primary: null,
        secondary: null,
        credits: null,
        individualLimit: null,
        spendControlReached: null,
        planType: null,
        rateLimitReachedType: null,
        ...over,
      },
    }) as NotificationParams<"account/rateLimits/updated">;

  it("没有窗口时用量和恢复时间都为空", () => {
    expect(translateRateLimits(rl({}))).toMatchObject({ account: { usedPercent: null, resetsAt: null, reached: false }, limit: null });
  });

  it("用满 100% 只要 rateLimitReachedType 为空就不算受限", () => {
    expect(translateRateLimits(rl({ primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 0 } })).limit).toBeNull();
  });

  it("受限但看不出哪个窗口用满时，取所有窗口里最晚的恢复时间", () => {
    const r = translateRateLimits(
      rl({
        rateLimitReachedType: "workspace_member_usage_limit_reached",
        primary: { usedPercent: 50, windowDurationMins: 300, resetsAt: 100 },
        secondary: { usedPercent: 70, windowDurationMins: 10080, resetsAt: 200 },
      }),
    );
    expect(r.account).toMatchObject({ usedPercent: 70, resetsAt: "1970-01-01T00:03:20.000Z", reached: true });
    expect(r.limit).toEqual({ type: "limit.reached", resetsAt: "1970-01-01T00:03:20.000Z", message: "Codex 额度已达上限（workspace_member_usage_limit_reached）" });
  });
});

describe("轮次结束", () => {
  it("失败原因", () => {
    expect(failureKindOf("usageLimitExceeded")).toBe("usage_limit");
    expect(failureKindOf("contextWindowExceeded")).toBe("context");
    expect(failureKindOf({ usageLimitExceeded: {} } as never)).toBe("usage_limit");
    expect(failureKindOf({ responseStreamDisconnected: { httpStatusCode: 502 } })).toBe("other");
    expect(failureKindOf(null)).toBe("other");
  });

  it("turnOutcome", () => {
    expect(turnOutcome(turn({ status: "interrupted" }))).toEqual({ status: "interrupted", failure: null });
    expect(turnOutcome(turn({ status: "failed" }))).toEqual({ status: "failed", failure: { kind: "other", message: "这一轮失败了，Codex 没有给出原因" } });
    expect(turnOutcome(turn({ status: "inProgress" })).status).toBe("failed");
    expect(
      turnOutcome(turn({ status: "failed", error: { message: "太长了", codexErrorInfo: "contextWindowExceeded", additionalDetails: "258k", misalignment: null } })),
    ).toEqual({ status: "failed", failure: { kind: "context", message: "太长了\n258k" } });
  });

  it("插话错误", () => {
    expect(steerErrorKind("no active turn to steer", undefined)).toBe("no_active_turn");
    expect(steerErrorKind("expected active turn id `a` but found `b`", undefined)).toBe("no_active_turn");
    expect(steerErrorKind("cannot steer a compact turn", { codexErrorInfo: { activeTurnNotSteerable: { turnKind: "compact" } } })).toBe("not_steerable");
    expect(steerErrorKind("x", { codexErrorInfo: "activeTurnNotSteerable" })).toBe("not_steerable");
    expect(steerErrorKind("input too large", { codexErrorInfo: "other" })).toBeNull();
  });
});
