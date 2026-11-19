// SPDX-License-Identifier: GPL-3.0-or-later
// 中断后补说明（m5-spec 2.10）的找法：时间段、命令减去对话记录里已经有结果的、回执表的查询。
import { CommandBody, ids, type DotMessage } from "@opendots/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase, type Db } from "../../db/database.ts";
import { SqliteStore } from "../../store/sqlite-store.ts";
import type { DotCommandRecord } from "../../types.ts";
import { MUTATING_TOOLS, toolOfCommandType } from "../tools.ts";
import { MISSED_TEXT_MAX, missedCalls, missedWindowStart } from "./missed.ts";

const T0 = "2026-11-19T01:00:00.000Z";
const at = (s: number) => new Date(Date.parse(T0) + s * 1000).toISOString();

function cmd(n: number, type = "dot.ask_user", result: unknown = { requestId: `req_${n}` }): DotCommandRecord {
  return { commandId: `cmd:dot:ds1:mcp:1:1:${n}`, commandType: type, result, acceptedAt: at(n) };
}

function row(ordinal: number, message: Record<string, unknown>): DotMessage {
  return { dotId: "dot1", sessionId: "ds1", ordinal, messageId: `m${ordinal}`, role: String(message.role), excluded: false, createdAt: at(ordinal), message, board: null };
}

function toolResult(ordinal: number, toolName: string, opts: { commandId?: string; isError?: boolean; s?: number } = {}): DotMessage {
  return row(ordinal, {
    role: "toolResult",
    toolCallId: `c${ordinal}`,
    toolName,
    content: [{ type: "text", text: "x" }],
    isError: opts.isError ?? false,
    timestamp: Date.parse(at(opts.s ?? ordinal)),
    ...(opts.commandId ? { opendots: { commandId: opts.commandId } } : {}),
  });
}

describe("missedWindowStart：上一轮的时间段", () => {
  const turn = (s: number, errorKind: string | null, ended = true, purpose: "batch" | "memory_flush" | "compaction_summary" = "batch") => ({
    startedAt: at(s),
    endedAt: ended ? at(s + 1) : null,
    errorKind,
    purpose,
  });

  it("最近一轮正常结束：没有要补的", () => {
    expect(missedWindowStart([turn(9, null), turn(5, "aborted")])).toBeNull();
    expect(missedWindowStart([])).toBeNull();
  });

  it("连着的没正常结束的轮次（没结束的、记了 errorKind 的），取最早那一轮的开始；压缩那一轮跳过", () => {
    expect(missedWindowStart([turn(9, null, false)])).toBe(at(9));
    expect(missedWindowStart([turn(9, "retry_exhausted"), turn(7, "aborted"), turn(5, null), turn(3, "aborted")])).toBe(at(7));
    expect(missedWindowStart([turn(9, null, true, "compaction_summary"), turn(7, "aborted", true, "memory_flush"), turn(5, null)])).toBe(at(7));
  });
});

describe("missedCalls：命令减去对话记录里已经有结果的", () => {
  it("带命令编号的工具结果、说明过的命令都减掉；剩下的按接受的先后，文字优先用执行时给出的，没有的按回执重写", () => {
    const rows = [
      toolResult(1, "ask_user", { commandId: cmd(1).commandId }),
      row(2, { role: "user", content: [], timestamp: Date.parse(at(2)), opendots: { missedCommandIds: [cmd(2).commandId] } }),
    ];
    const out = missedCalls([cmd(1), cmd(2), cmd(3), cmd(4, "memory.create", { memoryId: "mem_1", rev: 1 })], rows, Date.parse(T0), new Map([[cmd(3).commandId, "执行时的结果"]]));
    expect(out).toEqual([
      { commandId: cmd(3).commandId, name: "ask_user", text: "执行时的结果" },
      { commandId: cmd(4).commandId, name: "memory_create", text: expect.stringContaining("已存为 mem_1（第 1 版）") },
    ]);
  });

  it("没带编号的工具结果按工具名数：时间段里每有一条没出错的同名结果，抵掉一条最早的同名命令；出错的、时间段之前的、查询工具的不算", () => {
    const rows = [
      toolResult(1, "ask_user", { s: 1 }),
      toolResult(2, "ask_user", { isError: true, s: 20 }),
      toolResult(3, "ask_user", { s: -5 }),
      toolResult(4, "dot_status", { s: 20 }),
      toolResult(5, "ask_user", { s: 20 }),
    ];
    const out = missedCalls([cmd(1), cmd(2), cmd(3), cmd(4)], rows, Date.parse(T0));
    expect(out.map((c) => c.commandId)).toEqual([cmd(3).commandId, cmd(4).commandId]);
  });

  it("结果文字截到 MISSED_TEXT_MAX 字；认不出的命令种类照原样写种类", () => {
    const long = "长".repeat(MISSED_TEXT_MAX + 50);
    const out = missedCalls([cmd(1), cmd(2, "something.else", { ok: true })], [], Date.parse(T0), new Map([[cmd(1).commandId, long]]));
    expect(out[0]!.text).toHaveLength(MISSED_TEXT_MAX);
    expect(out[1]).toMatchObject({ name: "something.else", text: '{"ok":true}' });
  });
});

describe("toolOfCommandType：命令种类反查工具", () => {
  it("每个改动类工具都有命令种类对上它；种类都是真的命令", () => {
    const all: string[] = CommandBody.options.map((o) => o.shape.type.value);
    const mapped = new Set<string>();
    for (const t of all) {
      const tool = toolOfCommandType(t);
      if (tool) mapped.add(tool);
    }
    expect([...mapped].sort()).toEqual([...MUTATING_TOOLS].sort());
    // 反查表里的每个种类都是真的命令（拼错了上面就数不到）。
    for (const t of ["agent.spawn", "request.respond", "request.cancel", "schedule.request", "schedule.cancel", "info.start", "dot.mail.send"]) expect(all).toContain(t);
    expect(toolOfCommandType("request.cancel")).toBe("agent_answer");
    expect(toolOfCommandType("schedule.cancel")).toBe("schedule_request");
    expect(toolOfCommandType("dot.message.send")).toBeNull();
    expect(toolOfCommandType("constructor")).toBeNull();
  });
});

describe("SqliteStore.dotCommands：按编号范围查回执", () => {
  const dbs: Db[] = [];
  afterEach(() => {
    for (const d of dbs.splice(0)) d.close();
  });

  it("只要这个会话的前缀（ds1 不匹配 ds10）、被接受的、since 及以后的，按接受的先后；走主键", () => {
    const d = openDatabase(":memory:");
    dbs.push(d);
    const put = (id: string, status: string, s: number, result: unknown = { requestId: id }) =>
      d.run(
        "INSERT INTO command_receipts (command_id, command_type, status, result_sequence, result_json, error, accepted_at) VALUES (?, 'dot.ask_user', ?, 1, ?, NULL, ?)",
        id,
        status,
        JSON.stringify(result),
        at(s),
      );
    put(ids.dotMcpCommand("ds1", 1, 1, "b"), "accepted", 5);
    put(ids.dotMcpCommand("ds1", 1, 1, "a"), "accepted", 3);
    put(ids.dotMcpCommand("ds1", 1, 1, "old"), "accepted", 1);
    put(ids.dotMcpCommand("ds1", 1, 1, "no"), "rejected", 4);
    put(ids.dotMcpCommand("ds10", 1, 1, "x"), "accepted", 4);
    put(ids.dotToolCommand("ds1", 3, 0), "accepted", 6);
    put("cmd:test:1", "accepted", 7);
    const out = new SqliteStore(d).dotCommands("ds1", at(2));
    expect(out).toEqual([
      { commandId: ids.dotMcpCommand("ds1", 1, 1, "a"), commandType: "dot.ask_user", result: { requestId: ids.dotMcpCommand("ds1", 1, 1, "a") }, acceptedAt: at(3) },
      { commandId: ids.dotMcpCommand("ds1", 1, 1, "b"), commandType: "dot.ask_user", result: { requestId: ids.dotMcpCommand("ds1", 1, 1, "b") }, acceptedAt: at(5) },
      { commandId: ids.dotToolCommand("ds1", 3, 0), commandType: "dot.ask_user", result: { requestId: ids.dotToolCommand("ds1", 3, 0) }, acceptedAt: at(6) },
    ]);
    const plan = d.all<{ detail: string }>(
      "EXPLAIN QUERY PLAN SELECT command_id FROM command_receipts WHERE command_id >= 'cmd:dot:ds1:' AND command_id < 'cmd:dot:ds1;' AND status = 'accepted' AND accepted_at >= ''",
    );
    expect(plan.map((p) => p.detail).join()).toMatch(/USING (INDEX|PRIMARY KEY|COVERING INDEX)/);
  });
});
