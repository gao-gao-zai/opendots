// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from "vitest";
import type { RequestResponse } from "@opendots/contracts";
import { classifyServerRequest, InvalidResponseError, type RequestContext, type RequestDisposition } from "./requests.ts";

const ctx: RequestContext = {
  agentId: "ag",
  generation: 2,
  preset: "full_access",
  filesOfItem: (id) => (id === "patch" ? [{ path: "/w/a.ts", kind: "update" }] : null),
};

const base = { threadId: "th", turnId: "nt", itemId: "it" };

function wait(method: string, params: unknown, id: number | string = 5): Extract<RequestDisposition, { action: "wait" }> {
  const d = classifyServerRequest(ctx, { id, method, params });
  if (d.action !== "wait") throw new Error(`应当等待回复：${method}`);
  return d;
}
function reject(method: string, params: unknown = {}): Extract<RequestDisposition, { action: "reject" }> {
  const d = classifyServerRequest(ctx, { id: 1, method, params });
  if (d.action !== "reject") throw new Error(`应当立即拒绝：${method}`);
  return d;
}
const decide = (optionId: string): RequestResponse => ({ kind: "decision", optionId });

describe("审批", () => {
  it("命令：编号、轮次、联网审批", () => {
    const d = wait("item/commandExecution/requestApproval", {
      ...base,
      kind: "command",
      startedAtMs: 0,
      environmentId: null,
      networkApprovalContext: { host: "registry.npmjs.org", protocol: "https" },
      command: "npm i",
    });
    expect(d.nativeTurnId).toBe("nt");
    expect(d.request).toMatchObject({ id: "req:codex:ag:2:5", title: "允许联网", body: "命令：npm i\n联网：https://registry.npmjs.org", grantsNetwork: true, itemNativeId: "it" });
    expect(d.format(decide("acceptForSession"))).toEqual({ decision: "acceptForSession" });
    expect(() => d.format(decide("yes"))).toThrow(InvalidResponseError);
    expect(() => d.format({ kind: "answer", text: "y" })).toThrow(InvalidResponseError);
  });

  it("向终端输入", () => {
    expect(wait("item/commandExecution/requestApproval", { ...base, kind: "writeStdin", startedAtMs: 0, environmentId: null }).request).toMatchObject({ title: "向命令的终端输入", body: "向命令的终端输入" });
  });

  it("文件改动：列出已知的文件", () => {
    const d = wait("item/fileChange/requestApproval", { ...base, itemId: "patch", startedAtMs: 0, grantRoot: "/w" });
    expect(d.request.body).toBe("文件：\n  update /w/a.ts\n申请写入目录：/w");
    expect(d.format(decide("cancel"))).toEqual({ decision: "cancel" });
    expect(wait("item/fileChange/requestApproval", { ...base, startedAtMs: 0 }).request.body).toBe("修改文件");
  });

  it("权限：授予请求的内容，拒绝时什么也不给", () => {
    const fileSystem = { read: ["/data"], write: null, entries: null };
    const d = wait("item/permissions/requestApproval", { ...base, environmentId: null, startedAtMs: 0, cwd: "/w", reason: null, permissions: { network: null, fileSystem } });
    expect(d.request.grantsNetwork).toBe(false);
    expect(d.request.body).toBe("读取：/data\n目录：/w");
    expect(d.format(decide("grant"))).toEqual({ permissions: { fileSystem }, scope: "turn" });
    expect(d.format(decide("decline"))).toEqual({ permissions: {}, scope: "turn" });
  });

  it("旧版审批：没有轮次编号，abort 照传", () => {
    const d = wait("execCommandApproval", { conversationId: "th", callId: "c", approvalId: null, command: ["ls"], cwd: "/w", reason: "r", parsedCmd: [] });
    expect(d.nativeTurnId).toBeNull();
    expect(d.request.options.map((o) => o.id)).toEqual(["approved", "denied", "abort"]);
    expect(d.format(decide("abort"))).toEqual({ decision: "abort" });
    expect(d.format(decide("denied"))).toEqual({ decision: { denied: { rejection: "用户拒绝了这个操作" } } });
  });
});

describe("提问", () => {
  const q = (id: string, question: string, options: { label: string; description: string }[] | null = null) => ({ id, header: "", question, isOther: false, isSecret: false, options });

  it("多个问题：没有选项，按问题编号回答，没给的用总的文字", () => {
    const d = wait("item/tool/requestUserInput", { ...base, questions: [q("a", "名字？"), q("b", "年龄？")], isBlocking: false, autoResolutionMs: null });
    expect(d.request).toMatchObject({ kind: "agent_question", title: "Agent 提问", body: "名字？\n\n年龄？", hasFullText: true, isBlocking: false, options: [] });
    expect(d.format({ kind: "answer", text: "都行", answers: { a: "小明" } })).toEqual({ answers: { a: { answers: ["小明"] }, b: { answers: ["都行"] } } });
    // 核心按 q0、q1… 编号拆好的回答（m4-spec 5.7）优先，其次原生编号。
    expect(d.format({ kind: "answer", text: "q0: 小明\nq1: 十岁", answers: { q0: "小明", q1: "十岁", b: "不用这个" } })).toEqual({
      answers: { a: { answers: ["小明"] }, b: { answers: ["十岁"] } },
    });
    expect(() => d.format(decide("opt:0"))).toThrow(InvalidResponseError);
  });

  it("单个问题的选项可以直接选", () => {
    const d = wait("item/tool/requestUserInput", { ...base, questions: [q("a", "哪个？", [{ label: "甲", description: "" }])], isBlocking: true, autoResolutionMs: null });
    expect(d.format(decide("opt:0"))).toEqual({ answers: { a: { answers: ["甲"] } } });
    expect(() => d.format(decide("opt:1"))).toThrow(InvalidResponseError);
  });

  it("有问题没有文字时 hasFullText 为 false", () => {
    expect(wait("item/tool/requestUserInput", { ...base, questions: [q("a", " ")], isBlocking: true, autoResolutionMs: null }).request.hasFullText).toBe(false);
    expect(wait("item/tool/requestUserInput", { ...base, questions: [], isBlocking: true, autoResolutionMs: null }).request.hasFullText).toBe(false);
  });
});

describe("MCP 交互请求", () => {
  const el = (over: Record<string, unknown>) => ({ threadId: "th", turnId: null, serverName: "s", message: "m", ...over });

  it("工具审批：url 模式批准时不带内容", () => {
    const d = wait("mcpServer/elicitation/request", el({ mode: "url", _meta: { codex_approval_kind: "mcp_tool_call" }, url: "https://x", elicitationId: "e" }));
    expect(d.nativeTurnId).toBeNull();
    expect(d.format(decide("accept"))).toEqual({ action: "accept", content: null, _meta: null });
    expect(d.format(decide("cancel"))).toEqual({ action: "cancel", content: null, _meta: null });
  });

  it("其他交互请求一律拒绝，记一条说明", () => {
    const d = reject("mcpServer/elicitation/request", el({ mode: "form", _meta: { codex_approval_kind: "other" }, requestedSchema: {} }));
    expect(d).toEqual({ action: "reject", error: null, result: { action: "decline", content: null, _meta: null }, notice: "已拒绝 MCP 服务 s 的交互请求（form）：m", log: false });
  });
});

describe("立即拒绝的请求", () => {
  it("动态工具、登录刷新、attestation、不认识的方法", () => {
    expect(reject("item/tool/call")).toMatchObject({ error: { code: -32601 }, log: false });
    expect(reject("account/chatgptAuthTokens/refresh").notice).toContain("codex login");
    expect(reject("attestation/generate")).toMatchObject({ error: { code: -32601, message: "OpenDots 不提供 attestation" }, notice: null });
    expect(reject("thread/somethingNew")).toEqual({
      action: "reject",
      error: { code: -32601, message: "method not found: thread/somethingNew" },
      result: null,
      notice: "Codex 发来不认识的请求 thread/somethingNew，已返回错误",
      log: true,
    });
  });
});

describe('原生审批不能绕过主机写入协调', () => {
  const classify = (method: string, params: unknown, host = false) => classifyServerRequest({ ...ctx, preset: 'workspace_write', ...(host ? { executionKind: 'host' as const } : {}) }, { id: 1, method, params });
  it.each(['workspace_write', 'read_only', 'ask'] as const)('受限 %s 命令升级一律拒绝，即使命令看起来只读', (preset) => {
    for (const command of ['ls /', 'rm /outside/user-file']) {
      const result = classifyServerRequest({ ...ctx, preset }, { id: 1, method: 'item/commandExecution/requestApproval', params: { ...base, kind: 'command', command } });
      expect(result).toMatchObject({ action: 'reject', result: { decision: 'decline' }, notice: expect.stringContaining('新建完全访问 Agent') });
    }
  });
  it('文件写入审批和旧版命令/patch 审批也不能扩大共享写入租约', () => {
    expect(classify('item/fileChange/requestApproval', { ...base, grantRoot: '/outside' })).toMatchObject({ action: 'reject', result: { decision: 'decline' } });
    for (const method of ['execCommandApproval', 'applyPatchApproval']) expect(classify(method, {})).toMatchObject({ action: 'reject', result: { decision: { denied: { rejection: expect.any(String) } } } });
  });
  it('额外文件写入不授予；host连额外读取也不放宽DenyRead', () => {
    for (const fs of [{ write: ['/outside'] }, { entries: [{ path: { type: 'path', path: '/outside' }, access: 'write' }] }, { entries: [{ access: 'unknown' }] }]) {
      expect(classify('item/permissions/requestApproval', { ...base, permissions: { fileSystem: fs } })).toMatchObject({ action: 'reject', result: { permissions: {}, scope: 'turn' } });
    }
    expect(classify('item/permissions/requestApproval', { ...base, permissions: { fileSystem: { read: ['/secret'] } } }, true)).toMatchObject({ action: 'reject', result: { permissions: {}, scope: 'turn' } });
    expect(classify('item/permissions/requestApproval', { ...base, permissions: { fileSystem: { read: ['/data'] } } }).action).toBe('wait');
  });
  it('可判定纯网络和终端输入仍走原有审批，不影响提问', () => {
    expect(classify('item/commandExecution/requestApproval', { ...base, kind: 'command', networkApprovalContext: { host: 'example.invalid', protocol: 'https' } })).toMatchObject({ action: 'wait', request: { grantsNetwork: true } });
    expect(classify('item/commandExecution/requestApproval', { ...base, kind: 'writeStdin' })).toMatchObject({ action: 'wait', request: { title: '向命令的终端输入' } });
    expect(classify('item/permissions/requestApproval', { ...base, permissions: { network: { enabled: true } } }, true)).toMatchObject({ action: 'wait', request: { grantsNetwork: true } });
    expect(classify('item/commandExecution/requestApproval', { ...base, kind: 'unknown', networkApprovalContext: { host: 'example.invalid', protocol: 'https' } }).action).toBe('reject');
    expect(classify('item/commandExecution/requestApproval', { ...base, kind: 'command', proposedExecpolicyAmendment: ['sh'], networkApprovalContext: { host: 'example.invalid', protocol: 'https' } }).action).toBe('reject');
  });
});
