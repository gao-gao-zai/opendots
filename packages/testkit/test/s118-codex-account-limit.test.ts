// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 118（m5-spec 12.4，第 2.14 节）：Codex 的额度用完（account/rateLimits/updated 到上限、这一轮以 usageLimitExceeded 失败）→
// 这一轮结束（记 aborted，不让 Dot 进 error），dot.pause {reason: account_limit, resumesAt}，进程停掉；
// 暂停期间你发的消息留在 pending；到了额度的重置时间自动恢复（dot.limit_resume_due），起进程、恢复线程，pending 的投递送出。
import { expect, test, vi } from "vitest";
import { FakeDotAppServer, codexDotScenario, createCodexDot, currentSession, settleAll } from "./m5-codex-dot-s2-harness.ts";

vi.setConfig({ testTimeout: 120_000 });

const HOUR = 3_600_000;

test("118 额度用完 → account_limit 暂停 → 到重置时间自动恢复，pending 的投递送出", async () => {
  const h = new FakeDotAppServer();
  const sc = await codexDotScenario(h);
  try {
    const dotId = await createCodexDot(sc);
    // 额度两小时后重置（秒）。
    const resetsAtSec = Math.floor((sc.clock!.peekMs() + 2 * HOUR) / 1000);
    const resumesAt = new Date(resetsAtSec * 1000).toISOString();
    h.onTurn((t) => {
      t.rateLimits("primary", resetsAtSec);
      t.end("failed", { message: "You've hit your usage limit. The usage limit has been reached.", codexErrorInfo: "usageLimitExceeded" });
    });
    await sc.tell("帮我看看项目");
    await settleAll(sc, h);

    // 暂停：原因 account_limit，记下到点恢复的时间；这一轮记 aborted，Dot 没有进 error。
    let dot = sc.get("dots", dotId);
    expect(dot).toMatchObject({ status: "paused", pauseReason: "account_limit", pausedUntil: resumesAt });
    const s = currentSession(sc, dotId);
    const turns = sc.find("dotTurns", { sessionId: s.id });
    expect(turns).toHaveLength(1);
    expect(turns[0]!.errorKind).toBe("aborted");
    const pauses = sc.app.db.raw.prepare("SELECT status FROM command_receipts WHERE command_type = 'dot.pause'").all() as { status: string }[];
    expect(pauses.length).toBeGreaterThanOrEqual(1);
    expect(pauses.every((p) => p.status === "accepted")).toBe(true);
    expect(sc.find("notifications", { kind: "dot_error" })).toHaveLength(0);
    // 暂停了：进程停掉（退订线程、结束进程）。
    await h.until("进程结束", () => h.procs[0]!.exited);
    expect(h.procs[0]!.requests("thread/unsubscribe")).toHaveLength(1);

    // 暂停期间你发的消息留在 pending，不起进程。
    await sc.tell("额度恢复了再帮我看");
    await settleAll(sc, h);
    const pending = sc.deliveries().at(-1)!;
    expect(pending.status).toBe("pending");
    expect(h.procs).toHaveLength(1);
    expect(h.turns).toHaveLength(1);

    // 还没到点：不恢复。
    await sc.advance(HOUR);
    await settleAll(sc, h);
    expect(sc.get("dots", dotId).status).toBe("paused");
    expect(h.procs).toHaveLength(1);

    // 到了重置时间：自动恢复，起进程、恢复原来的线程，pending 的投递送出。
    await sc.advance(HOUR + 60_000);
    await settleAll(sc, h);
    // 平台的额度定时器到点提交 dot.limit_resume_due（编号按 Dot 和恢复时间）。
    const due = sc.app.db.raw.prepare("SELECT command_id, status FROM command_receipts WHERE command_type = 'dot.limit_resume_due'").all() as { command_id: string; status: string }[];
    expect(due).toEqual([{ command_id: `cmd:dotlimit:${dotId}:${resumesAt}`, status: "accepted" }]);
    dot = sc.get("dots", dotId);
    expect(dot.status).toBe("idle");
    expect(dot.pausedUntil).toBeNull();
    expect(h.procs).toHaveLength(2);
    expect(h.procs[1]!.requests("thread/resume")[0]!.params).toMatchObject({ threadId: s.nativeThreadId });
    expect(h.turns).toHaveLength(2);
    expect(h.turns[1]!.text).toContain(`delivery=${pending.id}`);
    expect(sc.get("deliveries", pending.id).status).toBe("delivered");
    const after = sc.find("dotTurns", { sessionId: s.id });
    expect(after).toHaveLength(2);
    expect(after.find((t) => t.id !== turns[0]!.id)!.errorKind).toBeNull();
  } finally {
    await sc.close();
  }
});
