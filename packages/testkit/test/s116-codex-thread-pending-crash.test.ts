// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 116（m5-spec 12.4，第 2.2、2.14 节）：开线程的请求（thread/start）发出后、线程编号落库前平台崩了（nativeThreadPending）→
// 重启后用同一份开头内容重新开线程：会话不变，系统提示词（developerInstructions）一样，第一批照样带开头内容和那条投递；
// 第一个进程留下的线程不用（Codex 那边可能留下一个没人用的线程，不管它）。
import { expect, test, vi } from "vitest";
import { FakeDotAppServer, HANG, codexDotScenario, createCodexDot, currentSession, restartCodex, settleAll } from "./m5-codex-dot-s2-harness.ts";

vi.setConfig({ testTimeout: 120_000 });

test("116 thread/start 发出后、编号落库前崩溃（nativeThreadPending）→ 重启后用同一份开头内容重新开线程", async () => {
  const h = new FakeDotAppServer();
  let sc = await codexDotScenario(h);
  try {
    const dotId = await createCodexDot(sc);
    // 第一次 thread/start 一直不回（请求已经发出，编号还没回来）。
    let starts = 0;
    h.hook("thread/start", () => (++starts === 1 ? HANG : undefined));
    await sc.tell("帮我看看项目的情况");
    const first = await h.waitRequest("thread/start");
    await sc.waitFor("大脑代数落库、线程记成 pending", () => currentSession(sc, dotId).brainGeneration === 1);
    const before = currentSession(sc, dotId);
    expect(before).toMatchObject({ nativeThreadId: null, nativeThreadPending: true, brainGeneration: 1 });
    const delivery = sc.deliveries()[0]!;
    expect(delivery.status).toBe("pending");
    // 第一个进程归这个 Dot。
    expect(h.procs[0]!.spec.owner).toEqual({ kind: "dot", id: dotId });

    // 崩溃重启（不提交任何东西、不结束子进程）。
    sc = await restartCodex(sc, h, { crash: true });
    await settleAll(sc, h);

    // 重新开线程：新进程上又发了一次 thread/start（不是 thread/resume），参数里的开头内容一样。
    expect(h.procs).toHaveLength(2);
    const p2 = h.procs[1]!;
    expect(p2.requests("thread/resume")).toHaveLength(0);
    const again = p2.requests("thread/start");
    expect(again).toHaveLength(1);
    expect(again[0]!.params!.developerInstructions).toBe(first.params!.developerInstructions);
    expect(again[0]!.params!.developerInstructions).toBe(before.systemPrompt);
    expect(again[0]!.params!.cwd).toBe(first.params!.cwd);
    expect(again[0]!.params!.ephemeral).toBe(false);
    // 第一个进程（残留的）被启动时清掉。
    await h.until("残留的第一个进程被结束", () => h.procs[0]!.exited);

    // 同一个会话，线程编号落库，pending 清掉，大脑代数加一。
    const after = currentSession(sc, dotId);
    expect(after.id).toBe(before.id);
    expect(after.systemPrompt).toBe(before.systemPrompt);
    expect(after.tools).toEqual(before.tools);
    expect(after).toMatchObject({ nativeThreadPending: false, brainGeneration: 2 });
    expect(after.nativeThreadId).toBeTruthy();
    const binds = sc.events("dot_session.updated").map((e) => e.payload as Record<string, unknown>);
    expect(binds.some((p) => p.nativeThreadPending === true)).toBe(true);

    // 第一批照样带开头内容（用户档案、记忆索引、状态板）和那条投递，送达。
    expect(h.turns).toHaveLength(1);
    const text = h.turns[0]!.text;
    for (const kind of ["user_profile", "memory_index", "status_board"]) expect(text).toContain(`kind=${kind}`);
    expect(text).toContain(`delivery=${delivery.id}`);
    expect(text).toContain("帮我看看项目的情况");
    expect(h.turns[0]!.threadId).toBe(after.nativeThreadId);
    expect(sc.get("deliveries", delivery.id).status).toBe("delivered");
    const rows = sc.app.store.dotMessages(after.id, -1, 100);
    expect(rows[0]!.role).toBe("user");
    expect(rows.some((r) => r.role === "assistant")).toBe(true);
    expect(sc.get("dots", dotId).status).toBe("idle");
  } finally {
    await sc.close();
  }
});
