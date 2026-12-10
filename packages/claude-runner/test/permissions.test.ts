// SPDX-License-Identifier: MIT
// canUseTool 的决定（m4-spec 3.3、5.7）。
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DENY_READ_MESSAGE,
  decideToolUse,
  InvalidResponseError,
  isReadDenied,
  READ_ONLY_DENY_MESSAGE,
  resolveReal,
  sessionRuleUpdates,
  USER_DENY_MESSAGE,
  USER_STOP_MESSAGE,
  type PermissionContext,
  type ToolDecision,
} from "../src/permissions.ts";
import type { SdkPermissionUpdate } from "../src/sdk-types.ts";

/** 假文件系统：/link → /data/secret，/work/esc → /data；其余路径都存在、不是链接；/missing 下面不存在。 */
function fakeRealpath(p: string): string {
  const missing = path.resolve("/missing"), link = path.resolve("/link"), escaped = path.resolve("/work/esc");
  if (p === missing || p.startsWith(missing + path.sep)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  if (p === link || p.startsWith(link + path.sep)) return path.resolve("/data/secret") + p.slice(link.length);
  if (p === escaped || p.startsWith(escaped + path.sep)) return path.resolve("/data") + p.slice(escaped.length);
  return p;
}

function ctx(over: Partial<PermissionContext> = {}): PermissionContext {
  return {
    agentId: "agt_1",
    generation: 2,
    preset: "ask",
    cwd: "/work",
    denyRead: ["/data", "/home/u/.ssh"],
    tmpDir: "/data/tmp/agt_1",
    stateDir: "/data/agents/abc",
    realpath: fakeRealpath,
    ...over,
  };
}

const opts = (over: Record<string, unknown> = {}) => ({ signal: new AbortController().signal, toolUseID: "toolu_1", ...over });

function asked(d: ToolDecision): Extract<ToolDecision, { action: "ask" }> {
  if (d.action !== "ask") throw new Error(`应当进收件箱，实际 ${d.action}`);
  return d;
}

describe("拒绝读取", () => {
  it("清单里的、/proc 下的拒绝；私有临时目录例外；符号链接按真实路径算", () => {
    const c = ctx();
    expect(isReadDenied(c, "/data/db.sqlite")).toBe(true);
    expect(isReadDenied(c, "/data")).toBe(true);
    expect(isReadDenied(c, "/database/x")).toBe(false);
    expect(isReadDenied(c, "/home/u/.ssh/id_ed25519")).toBe(true);
    expect(isReadDenied(c, "/proc/self/environ")).toBe(process.platform !== "win32");
    expect(isReadDenied(c, "/proc")).toBe(process.platform !== "win32");
    expect(isReadDenied(c, "/data/tmp/agt_1/scratch.txt")).toBe(false);
    expect(isReadDenied(c, "/data/tmp/agt_2/scratch.txt")).toBe(true);
    // 自己的状态目录能读，别的 Agent 的不能。
    expect(isReadDenied(c, "/data/agents/abc/claude/projects/x.jsonl")).toBe(false);
    expect(isReadDenied(c, "/data/agents/abcd/claude/projects/x.jsonl")).toBe(true);
    expect(isReadDenied(c, "/data/agents/other/home/.env")).toBe(true);
    expect(isReadDenied({ ...c, stateDir: null }, "/data/agents/abc/claude")).toBe(true);
    expect(isReadDenied(c, "/link/key")).toBe(true);
    // 相对路径按工作目录算，借工作目录里的链接也逃不出去。
    expect(isReadDenied(c, "esc/opendots.db")).toBe(true);
    expect(isReadDenied(c, "src/main.ts")).toBe(false);
    expect(isReadDenied(c, "/work/../data/x")).toBe(true);
  });

  it("不存在的路径从最近存在的上级接上去", () => {
    expect(resolveReal("/missing/a/b", fakeRealpath)).toBe(path.resolve("/missing/a/b"));
    expect(resolveReal("/link/not/yet", (p) => (p === path.resolve("/link") ? path.resolve("/data/secret") : p.startsWith(path.resolve("/link") + path.sep) ? (() => { throw new Error("x"); })() : p))).toBe(
      path.resolve("/data/secret/not/yet"),
    );
  });

  it("Read 落在清单里 → 拒绝；工作区外的其他读 → 自动允许，不问人", () => {
    expect(decideToolUse(ctx(), "t1", "Read", { file_path: "/data/opendots.db" }, opts())).toEqual({
      action: "deny",
      result: { behavior: "deny", message: DENY_READ_MESSAGE },
    });
    expect(decideToolUse(ctx(), "t1", "Read", { file_path: "/etc/hosts" }, opts())).toEqual({
      action: "allow",
      result: { behavior: "allow", updatedInput: { file_path: "/etc/hosts" } },
    });
    // 只读档位里读照样自动允许。
    expect(decideToolUse(ctx({ preset: "read_only" }), "t1", "Read", { file_path: "/work/a.ts" }, opts()).action).toBe("allow");
    expect(decideToolUse(ctx(), "t1", "Grep", { pattern: "x", path: "/data" }, opts()).action).toBe("deny");
  });
});

describe("只读档位", () => {
  it("命令、写、网络都自动拒绝，不进收件箱", () => {
    for (const [tool, input] of [
      ["Bash", { command: "ls" }],
      ["Write", { file_path: "/work/a", content: "" }],
      ["WebFetch", { url: "https://x" }],
    ] as const) {
      expect(decideToolUse(ctx({ preset: "read_only" }), "t", tool, input, opts())).toEqual({
        action: "deny",
        result: { behavior: "deny", message: READ_ONLY_DENY_MESSAGE },
      });
    }
  });
});

describe("审批请求", () => {
  const bashSuggestions: SdkPermissionUpdate[] = [
    { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm test:*" }], behavior: "allow", destination: "localSettings" },
    { type: "addDirectories", directories: ["/data"], destination: "session" },
    { type: "setMode", mode: "acceptEdits", destination: "session" },
    { type: "addRules", rules: [{ toolName: "Read", ruleContent: "//data/**" }], behavior: "allow", destination: "session" },
    { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "rm:*" }], behavior: "deny", destination: "session" },
  ];

  it("建议只留 Bash 的 allow 规则，目的地改成 session", () => {
    expect(sessionRuleUpdates(bashSuggestions)).toEqual({
      updates: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm test:*" }], behavior: "allow", destination: "session" }],
      ruleTexts: ["Bash(npm test:*)"],
    });
    expect(sessionRuleUpdates(undefined)).toEqual({ updates: [], ruleTexts: [] });
  });

  it("Bash 审批：编号、标题、正文、选项，四种回复", () => {
    const d = asked(
      decideToolUse(ctx(), "toolu_9", "Bash", { command: "npm test", description: "跑测试" }, opts({ toolUseID: "toolu_9", suggestions: bashSuggestions, title: "Run npm test", decisionReason: "需要确认" })),
    );
    expect(d.request).toMatchObject({
      id: "req:claude:agt_1:2:toolu_9",
      kind: "agent_approval",
      status: "pending",
      nativeMethod: "can_use_tool",
      title: "Run npm test：npm test",
      hasFullText: true,
      isBlocking: true,
      itemNativeId: "toolu_9",
      grantsNetwork: false,
    });
    expect(d.request.options.map((o) => o.id)).toEqual(["allow", "allow_session", "deny", "deny_stop"]);
    expect(d.request.body).toContain("命令：npm test");
    expect(d.request.body).toContain("原因：需要确认");
    expect(d.request.body).toContain("以后这个会话里 `Bash(npm test:*)` 都不再问");
    expect(d.answer({ kind: "decision", optionId: "allow" })).toEqual({ behavior: "allow", updatedInput: { command: "npm test", description: "跑测试" } });
    expect(d.answer({ kind: "decision", optionId: "allow_session" })).toEqual({
      behavior: "allow",
      updatedInput: { command: "npm test", description: "跑测试" },
      updatedPermissions: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm test:*" }], behavior: "allow", destination: "session" }],
    });
    expect(d.answer({ kind: "decision", optionId: "deny" })).toEqual({ behavior: "deny", message: USER_DENY_MESSAGE });
    expect(d.answer({ kind: "decision", optionId: "deny_stop" })).toEqual({ behavior: "deny", message: USER_STOP_MESSAGE, interrupt: true });
    expect(() => d.answer({ kind: "decision", optionId: "nope" })).toThrow(InvalidResponseError);
    expect(() => d.answer({ kind: "answer", text: "好" })).toThrow(InvalidResponseError);
  });

  it("没有 Bash 规则建议时没有'本会话都允许'，硬选也不行", () => {
    const d = asked(decideToolUse(ctx(), "t", "Write", { file_path: "/work/a", content: "x" }, opts({ suggestions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }] })));
    expect(d.request.options.map((o) => o.id)).toEqual(["allow", "deny", "deny_stop"]);
    expect(d.request.title).toBe("Write：/work/a");
    expect(() => d.answer({ kind: "decision", optionId: "allow_session" })).toThrow(InvalidResponseError);
  });

  it("网络工具的审批带 grantsNetwork；完全访问时真调到也照样进收件箱", () => {
    const d = asked(decideToolUse(ctx({ preset: "full_access" }), "t", "WebFetch", { url: "https://example.com", prompt: "x" }, opts()));
    expect(d.request.grantsNetwork).toBe(true);
    expect(d.request.title).toBe("WebFetch：https://example.com");
  });
});

describe("提问请求", () => {
  const one = { questions: [{ question: "Which db?", header: "DB", multiSelect: false, options: [{ label: "SQLite", description: "嵌入式" }, { label: "Postgres" }] }] };
  const many = {
    questions: [
      { question: "Which db?", header: "DB", multiSelect: false, options: [{ label: "SQLite" }, { label: "Postgres" }] },
      { question: "Features?", header: "F", multiSelect: true, options: [{ label: "Search" }, { label: "Sync" }, { label: "Auth" }] },
      { question: "Name?" },
      { question: "Port?" },
      { question: "第五个不显示" },
    ],
  };

  it("单个单选题给选项；选项回复按问题原文放进 answers", () => {
    const d = asked(decideToolUse(ctx(), "toolu_q", "AskUserQuestion", one, opts({ toolUseID: "toolu_q" })));
    expect(d.request).toMatchObject({ kind: "agent_question", title: "DB", hasFullText: true, itemNativeId: "toolu_q", grantsNetwork: false });
    expect(d.request.options).toEqual([
      { id: "opt:0", label: "SQLite" },
      { id: "opt:1", label: "Postgres" },
    ]);
    expect(d.request.body).toBe("【DB】Which db?\n- SQLite：嵌入式\n- Postgres");
    expect(d.answer({ kind: "decision", optionId: "opt:1" })).toEqual({ behavior: "allow", updatedInput: { ...one, answers: { "Which db?": "Postgres" } } });
    expect(d.answer({ kind: "answer", text: "MySQL" })).toEqual({ behavior: "allow", updatedInput: { ...one, answers: { "Which db?": "MySQL" } } });
    expect(() => d.answer({ kind: "decision", optionId: "opt:5" })).toThrow(InvalidResponseError);
  });

  it("多个问题：最多四个，按 q0..q3 或问题原文对上；多选按行列的用 \", \" 连", () => {
    const d = asked(decideToolUse(ctx(), "t", "AskUserQuestion", many, opts()));
    expect(d.request.options).toEqual([]);
    expect(d.request.body).toContain("q0. 【DB】Which db?");
    expect(d.request.body).toContain("q1. 【F】Features?（可多选");
    expect(d.request.body).toContain("q3. Port?");
    expect(d.request.body).not.toContain("第五个");
    const r = d.answer({ kind: "answer", text: "默认", answers: { q0: "SQLite", "Features?": "Search\nAuth", q2: "od" } });
    expect(r).toEqual({
      behavior: "allow",
      updatedInput: { ...many, answers: { "Which db?": "SQLite", "Features?": "Search, Auth", "Name?": "od", "Port?": "默认" } },
    });
    // 不全是选项的多行文本原样给。
    const r2 = d.answer({ kind: "answer", text: "", answers: { q1: "Search\n另外一个" } });
    expect(r2.behavior === "allow" && (r2.updatedInput as { answers: Record<string, string> }).answers["Features?"]).toBe("Search\n另外一个");
    expect(() => d.answer({ kind: "decision", optionId: "opt:0" })).toThrow(InvalidResponseError);
  });
});
