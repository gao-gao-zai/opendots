// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 117（m5-spec 12.4，第 2.14 节）：Codex 的 app-server 意外退出 → 这一轮记 aborted，按退避间隔重起并恢复线程，没确认的批重发；
// 一直起不来、超过 executor.maxAttempts 次 → Dot 进入 error（写明原因，通知你）；你点"重试"（dot.retry）→ 从头再来，恢复、发批。
// 退避用场景的手动时钟（dotBrains.external.timers），间隔 1、2、4 秒（dotBrains.external.retryDelaysMs）。
import { expect, test, vi } from "vitest";
import { FakeDotAppServer, HANG, codexDotScenario, createCodexDot, currentSession, settleAll, type FakeTurn } from "./m5-codex-dot-s2-harness.ts";

vi.setConfig({ testTimeout: 120_000 });

test("117 app-server 意外退出 → 退避重起并恢复；超过次数 → Dot 进入 error；dot.retry 恢复", async () => {
  const h = new FakeDotAppServer();
  const sc = await codexDotScenario(h, { retryDelaysMs: [1_000, 2_000, 4_000] });
  try {
    await sc.run("user", { type: "settings.update", payload: { patch: { executor: { maxAttempts: 2 } } } });
    const dotId = await createCodexDot(sc);
    const delivered = (id: string) => sc.get("deliveries", id).status === "delivered";

    // ---- 意外退出，退避后重起并恢复 ----
    // 第一轮开着；你又发了一条，插话发出去了还没并进来（投递 pending）；这时 app-server 崩了。
    h.onTurn(() => {});
    await sc.tell("第一条");
    await h.waitTurn(1);
    await settleAll(sc, h);
    h.steerMode = "drop";
    await sc.tell("第二条");
    await h.waitRequest("turn/steer");
    await settleAll(sc, h);
    const [d1, d2] = sc.deliveries();
    expect(delivered(d1!.id)).toBe(true);
    expect(d2!.status).toBe("pending");
    h.steerMode = "confirm";
    h.procs[0]!.crash();
    await h.until("第一个进程退出", () => h.procs[0]!.exited);
    await settleAll(sc, h);
    expect(h.procs[0]!.exitCode).toBe(1);
    const s1 = currentSession(sc, dotId);
    const turns1 = sc.find("dotTurns", { sessionId: s1.id });
    expect(turns1).toHaveLength(1);
    expect(turns1[0]!.errorKind).toBe("aborted");
    expect(turns1[0]!.errorMessage).toContain("大脑进程退出");
    // 退避：时间没到不重起（手动时钟每读一次时间走 1 毫秒，留出余量）。
    expect(h.procs).toHaveLength(1);
    expect(sc.get("dots", dotId).status).not.toBe("error");
    await sc.advance(500);
    expect(h.procs).toHaveLength(1);
    await sc.advance(600);
    await settleAll(sc, h);
    expect(h.procs).toHaveLength(2);
    // 重起后恢复原来的线程（不是新开），带新凭据；没确认的那一批重发，送达。
    const p2 = h.procs[1]!;
    expect(p2.requests("thread/start")).toHaveLength(0);
    expect(p2.requests("thread/resume")[0]!.params).toMatchObject({ threadId: s1.nativeThreadId, excludeTurns: true });
    expect(p2.token).not.toBe(h.procs[0]!.token);
    expect(h.turns).toHaveLength(2);
    expect(h.turns[1]!.text).toContain(`delivery=${d2!.id}`);
    expect(delivered(d2!.id)).toBe(true);
    expect(currentSession(sc, dotId)).toMatchObject({ id: s1.id, nativeThreadId: s1.nativeThreadId, brainGeneration: 2 });
    expect(sc.get("dots", dotId).status).toBe("idle");

    // ---- 一直起不来：超过次数，Dot 进入 error ----
    // 下一轮开着时再崩，之后每次起进程都在 initialize 时就退出。
    let turnC: FakeTurn | null = null;
    h.onTurn((t) => {
      turnC = t;
    });
    await sc.tell("第三条");
    await h.waitTurn(3);
    await settleAll(sc, h);
    h.steerMode = "drop";
    await sc.tell("第四条");
    await h.waitRequest("turn/steer", 2);
    await settleAll(sc, h);
    h.steerMode = "confirm";
    const d4 = sc.deliveries().at(-1)!;
    expect(d4.status).toBe("pending");
    h.hook("initialize", (_params, proc) => {
      proc.crash();
      return HANG;
    });
    turnC!.proc.crash();
    await h.until("第二个进程退出", () => h.procs[1]!.exited);
    await settleAll(sc, h);
    // 第 1 次重试（1 秒后）：起进程，initialize 时就退出。
    await sc.advance(1_000);
    await settleAll(sc, h);
    expect(h.procs).toHaveLength(3);
    await h.until("第三个进程退出", () => h.procs[2]!.exited);
    await settleAll(sc, h);
    expect(sc.get("dots", dotId).status).not.toBe("error");
    // 第 2 次重试（2 秒后）：又起不来。超过 maxAttempts（2 次），Dot 进入 error。
    await sc.advance(2_000);
    await settleAll(sc, h);
    expect(h.procs).toHaveLength(4);
    await h.until("第四个进程退出", () => h.procs[3]!.exited);
    await settleAll(sc, h);
    const dot = sc.get("dots", dotId);
    expect(dot.status).toBe("error");
    expect(dot.errorMessage).toContain("大脑进程起不来");
    expect(dot.errorMessage).toContain("已经重试 2 次");
    const exhausted = sc.find("dotTurns", { sessionId: s1.id }).filter((t) => t.errorKind === "retry_exhausted");
    expect(exhausted).toHaveLength(1);
    expect(sc.find("notifications", { kind: "dot_error" }).filter((n) => n.dotId === dotId)).toHaveLength(1);
    // 出错后不再自己重起；投递还在 pending。
    await sc.advance(60_000);
    await settleAll(sc, h);
    expect(h.procs).toHaveLength(4);
    expect(sc.get("deliveries", d4.id).status).toBe("pending");

    // ---- 你点"重试"：从头再来，恢复线程，没确认的批重发 ----
    h.hook("initialize", null);
    await sc.run("user", { type: "dot.retry", payload: { dotId } });
    await settleAll(sc, h);
    expect(h.procs).toHaveLength(5);
    const p5 = h.procs[4]!;
    expect(p5.requests("thread/resume")[0]!.params).toMatchObject({ threadId: s1.nativeThreadId });
    expect(h.turns.at(-1)!.text).toContain(`delivery=${d4.id}`);
    expect(delivered(d4.id)).toBe(true);
    expect(sc.get("dots", dotId).status).toBe("idle");
    expect(currentSession(sc, dotId).id).toBe(s1.id);
  } finally {
    await sc.close();
  }
});
