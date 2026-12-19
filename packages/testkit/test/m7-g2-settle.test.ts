// SPDX-License-Identifier: GPL-3.0-or-later
// G2（m7-spec 4.4、6.4）：重连后先报清理、再处理陈旧锁，做完这条连接才算"清理完了"（settled），然后唤醒推迟着的写索引的动作。
// 正式的连接管理、假 ssh、真助手在假远端上起真进程；core 是 CoreSim。
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { helperBundle, type P1World, p1World, until } from "./m7-p1-world.ts";

let w: P1World | null = null;

beforeAll(async () => {
  await helperBundle();
}, 180_000);

afterEach(async () => {
  await w?.dispose();
  w = null;
});

describe.skipIf(process.platform === "win32")("G2：连上以后的清理做完才算 settled", () => {
  it("afterCleanup 拿到确认没了的进程；它做完之前 settled 为假，做完了为真并调 onSettled；断线又变假", async () => {
    const calls: { gone: string[]; settledDuring: boolean }[] = [];
    const settledEvents: string[] = [];
    let release: () => void = () => {};
    let hold: Promise<void> | null = null;
    w = await p1World({
      backoffMs: [600_000],
      afterCleanup: async (id, info) => {
        calls.push({ gone: info.gone, settledDuring: w!.reg.settled(id) });
        if (hold) await hold;
      },
      onSettled: (id) => settledEvents.push(id),
      // 不等沙箱探测；本用例单独观察清理完成的通知。
      realSandbox: true,
    });
    // 探测完成也会调用 onSettled，快机器上可能早于 connect 返回。
    const probe = vi.spyOn(w.reg, "probeSandbox").mockResolvedValue(undefined);
    await w.connect();
    await until(() => w!.reg.settled(w!.m), 10_000, "第一次连上清理完");
    expect(calls).toEqual([{ gone: [], settledDuring: false }]);
    expect(settledEvents).toEqual([w.m]);

    const agentId = w.spawnAgent();
    const child = await w.spawnProcess(agentId, "sleep", ["300"]);
    expect(w.remote.killHelper()).toBe(1);
    await child.exited;
    expect(w.reg.settled(w.m)).toBe(false);

    hold = new Promise<void>((r) => (release = r));
    w.reg.connection(w.m).connect({ manual: true });
    await until(() => calls.length === 2, 30_000, "重连后的清理");
    expect(calls[1]).toEqual({ gone: [child.processId], settledDuring: false });
    expect(w.s.get("processes", child.processId).status).toBe("exited");
    // 陈旧锁还在处理：没算清理完
    expect(w.reg.settled(w.m)).toBe(false);
    expect(settledEvents).toHaveLength(1);
    release();
    await until(() => w!.reg.settled(w!.m), 10_000, "重连后清理完");
    expect(settledEvents).toEqual([w.m, w.m]);
    expect(probe).toHaveBeenCalledTimes(2);
  }, 90_000);
});
