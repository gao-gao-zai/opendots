// SPDX-License-Identifier: MIT
// 用 spike 录下的真 SDK 消息回放（m4-spec 12.3 第 1 项）：映射、轮次边界、canUseTool、出错分类。
import { describe, expect, it } from "vitest";
import { DROPPED_STEERS_NOTICE } from "../src/turns.ts";
import { finalItems, itemsOf, replay, terminals } from "./replay.ts";

const allow = () => ({ kind: "decision" as const, optionId: "allow" });

describe("回放 basic（各种工具、提问、压缩）", () => {
  it("每次推入是一轮，按顺序结束，条目和用量对得上", async () => {
    const r = await replay("basic", {
      preset: "ask",
      respond: (req) => (req.kind === "agent_question" ? { kind: "answer", text: "", answers: { q0: "SQLite", q1: "Search\nSync" } } : allow()),
    });
    const t = terminals(r.events);
    expect(t.map((x) => x.turnId)).toEqual(["turn-1", "turn-2", "turn-3", "turn-4", "turn-5", "turn-6", "turn-7", "turn-8", "turn-9"]);
    expect(t.every((x) => x.status === "completed" && x.failure === null)).toBe(true);
    // nativeTurnId 就是推入的 uuid。
    const started = r.events.filter((e) => e.type === "turn.updated");
    expect(started).toHaveLength(9);
    for (const [i, e] of started.entries()) expect(e.type === "turn.updated" && e.nativeTurnId).toBe(t[i]!.nativeTurnId);

    const items = [...finalItems(r.events).values()].map((e) => e.item);
    const texts = items.filter((i) => i.type === "assistant_message").map((i) => i.text);
    expect(texts[0]).toBe("hello world");
    const cmds = items.filter((i) => i.type === "command");
    expect(cmds.map((c) => [c.command, c.status, c.exitCode])).toEqual([
      ["echo hi", "completed", 0],
      ["ls /nonexistent-dir; exit 3", "failed", 3],
    ]);
    expect(cmds[0]!.output).toBe("hi");
    expect(cmds[1]!.output).toContain("No such file");
    const files = items.filter((i) => i.type === "file_change").map((i) => i.files);
    expect(files).toEqual([
      [{ path: "/tmp/x-sam/anon/basic/work/new.txt", kind: "add", added: 2, removed: 0 }],
      [{ path: "/tmp/x-sam/anon/basic/work/hello.txt", kind: "update", added: 1, removed: 1 }],
    ]);
    const tools = items.filter((i) => i.type === "tool_call").map((i) => [i.tool?.server, i.tool?.name, i.status]);
    expect(tools).toContainEqual(["opendots", "submit_report", "completed"]);
    expect(tools).toContainEqual([null, "Read", "completed"]);
    expect(tools).toContainEqual([null, "AskUserQuestion", "completed"]);
    const users = items.filter((i) => i.type === "user_message");
    expect(users).toHaveLength(9);
    expect(users[0]!.text).toBe("[[text:hello world]] hi");
    // 条目编号带种类和 Agent。
    expect(items.every((i) => i.id === `itm:claude:agt_1:${i.nativeId}`)).toBe(true);

    // 压缩：进行中 → 完成，不属于任何轮次；压缩后上下文是估计值。
    const comp = itemsOf(r.events).filter((e) => e.item.type === "compaction");
    expect(comp.map((e) => [e.item.status, e.turnId])).toEqual([
      ["in_progress", null],
      ["completed", null],
    ]);
    const usage = r.events.filter((e) => e.type === "usage.updated");
    const afterCompact = usage.find((e) => e.type === "usage.updated" && e.isEstimate);
    expect(afterCompact).toMatchObject({ contextTokens: 2786, isEstimate: true });
    const last = usage[usage.length - 1]!;
    expect(last).toMatchObject({ type: "usage.updated", window: 1000000 });
    expect(last.type === "usage.updated" && typeof last.costUsd === "number" && last.costUsd > 0).toBe(true);

    // 流式输出接在文本条目上。
    expect(r.outputs.some((d) => d.kind === "assistant_text" && d.chunk === "hello world")).toBe(true);
    expect(r.exits).toEqual([]);
  });

  it("canUseTool：写文件进收件箱，工作区外的读自动允许，提问按问题原文回答", async () => {
    const r = await replay("basic", {
      preset: "ask",
      respond: (req) => (req.kind === "agent_question" ? { kind: "answer", text: "", answers: { q0: "SQLite", q1: "Search\nSync" } } : allow()),
    });
    const reqs = r.events.filter((e) => e.type === "request.updated" && e.request.status === "pending");
    const kinds = reqs.map((e) => (e.type === "request.updated" ? [e.request.kind, e.request.title] : null));
    expect(kinds).toEqual([
      ["agent_approval", "Write：/tmp/x-sam/anon/basic/work/new.txt"],
      ["agent_approval", "Edit：/tmp/x-sam/anon/basic/work/hello.txt"],
      ["agent_approval", "Bash：ls /nonexistent-dir; exit 3"],
      ["agent_question", "DB"],
    ]);
    // 写文件的建议只有 setMode：没有"本会话都允许"。
    const write = reqs[0]!;
    expect(write.type === "request.updated" && write.request.options.map((o) => o.id)).toEqual(["allow", "deny", "deny_stop"]);
    expect(write.type === "request.updated" && write.request.id).toBe("req:claude:agt_1:1:toolu_fake_2");
    const read = r.permissionResults.find((p) => p.toolName === "Read")!;
    expect(read.result).toMatchObject({ behavior: "allow" });
    const ask = r.permissionResults.find((p) => p.toolName === "AskUserQuestion")!;
    expect(ask.result).toMatchObject({ behavior: "allow", updatedInput: { answers: { "Which db?": "SQLite", "Features?": "Search, Sync" } } });
    expect(r.events.filter((e) => e.type === "request.updated" && e.request.status === "resolved")).toHaveLength(4);
  });
});

describe("回放 steer（插话）", () => {
  it("插话没赶上当前一段时，CLI 另开一段，核心看来仍是同一轮", async () => {
    const r = await replay("steer");
    const t = terminals(r.events);
    expect(t.map((x) => [x.turnId, x.status])).toEqual([
      ["turn-1", "completed"],
      ["turn-2", "completed"],
    ]);
    // 第二轮的结束在 LATE-STEER 那段 CLI 轮次的 result 之后：它的回复属于 turn-2。
    const late = itemsOf(r.events).filter((e) => e.item.type === "assistant_message" && e.item.status === "completed");
    expect(late[late.length - 1]!.turnId).toBe("turn-2");
    const iTerm = r.events.findIndex((e) => e.type === "turn.terminal" && e.turnId === "turn-2");
    const iLast = r.events.lastIndexOf(late[late.length - 1]!);
    expect(iTerm).toBeGreaterThan(iLast);
    const users = itemsOf(r.events).filter((e) => e.item.type === "user_message").map((e) => [e.turnId, e.item.text]);
    expect(users).toEqual([
      ["turn-1", '[[tool:Bash {"command":"sleep 3; echo slept","description":"slow"}]]'],
      ["turn-1", "STEER-ONE"],
      ["turn-1", "STEER-TWO"],
      ["turn-2", "[[slow:2500]] [[text:late text]]"],
      ["turn-2", "LATE-STEER"],
    ]);
    // 插话用 next 推入。
    expect(r.query.pushed.filter((m) => m.priority === "next").map((m) => m.message.content)).toEqual(["STEER-ONE", "STEER-TWO", "LATE-STEER"]);
  });
});

describe("回放 interrupt（中断）", () => {
  it("still_queued 里的插话被 CLI 拿去开新一段时再中断一次，结束时发 notice", async () => {
    const r = await replay("interrupt");
    const t = terminals(r.events);
    expect(t.map((x) => [x.turnId, x.status])).toEqual([
      ["turn-1", "interrupted"],
      ["turn-2", "completed"],
      ["turn-3", "interrupted"],
    ]);
    // 第一次是核心要求的，第二次是 CLI 拿还在队列里的插话开轮次时 runner 自己补的；第三次是 turn-3 的。
    expect(r.query.interruptCalls).toHaveLength(3);
    const notice = itemsOf(r.events).find((e) => e.item.type === "notice");
    expect(notice?.turnId).toBe("turn-1");
    expect(notice?.item.text).toBe(`${DROPPED_STEERS_NOTICE}：\n- QUEUED-STEER`);
    // 中断超时的计时器在轮次结束时清掉，不会结束进程。
    expect(r.timers.pending.size).toBe(0);
    expect(r.exits).toEqual([]);
    // 被中断的命令：用户拒绝了工具调用。
    const cmd = [...finalItems(r.events).values()].find((e) => e.item.type === "command")!;
    expect(cmd.item.status).toBe("declined");
  });
});

describe("回放出错", () => {
  it("401 → failed other，错误条目", async () => {
    const r = await replay("err401");
    expect(terminals(r.events)).toMatchObject([{ status: "failed", failure: { kind: "other", message: "Claude 认证失败：Invalid API key · Fix external API key" } }]);
    expect(itemsOf(r.events).some((e) => e.item.type === "error" && e.item.text === "Invalid API key · Fix external API key")).toBe(true);
    expect(r.events.some((e) => e.type === "limit.reached")).toBe(false);
  });

  it("429（API 密钥）→ failed usage_limit，不发 limit.reached", async () => {
    const r = await replay("err429");
    expect(terminals(r.events)).toMatchObject([{ status: "failed", failure: { kind: "usage_limit" } }]);
    expect(r.events.some((e) => e.type === "limit.reached")).toBe(false);
  });

  it("402 billing → failed usage_limit 加 limit.reached", async () => {
    const r = await replay("err402");
    expect(terminals(r.events)).toMatchObject([{ status: "failed", failure: { kind: "usage_limit" } }]);
    const lim = r.events.find((e) => e.type === "limit.reached");
    expect(lim).toMatchObject({ resetsAt: null });
    expect(r.events.indexOf(lim!)).toBeLessThan(r.events.findIndex((e) => e.type === "turn.terminal"));
  });

  it("prompt too long → failed context", async () => {
    const r = await replay("err400ptl");
    expect(terminals(r.events)).toMatchObject([{ status: "failed", failure: { kind: "context" } }]);
  });
});

describe("回放 deny（拒绝）", () => {
  it("拒绝：命令条目 declined；拒绝并停止：deny 加 interrupt，这一轮按中断结束", async () => {
    const r = await replay("deny", {
      preset: "ask",
      respond: (req) => ({ kind: "decision", optionId: req.title.startsWith("Bash") ? "deny" : "deny_stop" }),
    });
    expect(r.permissionResults.map((p) => p.result)).toEqual([
      { behavior: "deny", message: "用户拒绝了这个操作" },
      { behavior: "deny", message: "用户拒绝了这个操作，并要求先停下", interrupt: true },
    ]);
    expect(terminals(r.events).map((t) => t.status)).toEqual(["completed", "interrupted"]);
    const st = [...finalItems(r.events).values()].filter((e) => e.item.type === "command" || e.item.type === "file_change").map((e) => e.item.status);
    expect(st).toEqual(["declined", "declined"]);
    // 有 Bash 规则建议时给"本会话都允许"，卡片写出规则原文。
    const bash = r.events.find((e) => e.type === "request.updated" && e.request.title.startsWith("Bash"));
    expect(bash?.type === "request.updated" && bash.request.options.map((o) => o.id)).toEqual(["allow", "allow_session", "deny", "deny_stop"]);
    expect(bash?.type === "request.updated" && bash.request.body).toContain("以后这个会话里 `Bash(python3 -c 1)` 都不再问");
  });

  it("只读档位：Bash 自动拒绝，回给模型的说明照 spec", async () => {
    const r = await replay("deny", { preset: "read_only" });
    expect(r.permissionResults.map((p) => p.result)).toEqual([
      { behavior: "deny", message: "只读档位不能执行命令，需要的话在汇报里写明" },
      { behavior: "deny", message: "只读档位不能执行命令，需要的话在汇报里写明" },
    ]);
    expect(r.events.some((e) => e.type === "request.updated")).toBe(false);
  });
});

describe("回放 subagent（子 Agent）", () => {
  it("子 Agent 的内部消息不出条目，父工具调用条目加一行", async () => {
    const r = await replay("subagent");
    const task = [...finalItems(r.events).values()].find((e) => e.item.tool?.name === "Task")!;
    const all = itemsOf(r.events).filter((e) => e.item.id === task.item.id).map((e) => [e.item.status, e.item.text]);
    expect(all).toEqual([
      ["in_progress", "调用工具 Task：sub"],
      ["in_progress", "调用工具 Task：sub\n子 Agent 进行中"],
      ["completed", "调用工具 Task：sub"],
    ]);
    // SUBTASK-PROMPT 是子 Agent 的消息，不出条目。
    expect(itemsOf(r.events).some((e) => e.item.text === "SUBTASK-PROMPT")).toBe(false);
    expect(terminals(r.events).map((t) => t.status)).toEqual(["completed"]);
  });
});
