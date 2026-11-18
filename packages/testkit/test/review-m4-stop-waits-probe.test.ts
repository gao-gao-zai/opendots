// SPDX-License-Identifier: GPL-3.0-or-later
// 整体审查（并发和重启，第 15 节第 15 条）：平台退出（app.stop）时，执行器中止正在跑的动作。
// runtime.probe 的执行不接中止信号（检测进程不经进程管理器、由检测自己的 60/90 秒超时收尾），
// 于是 app.stop 要一直等到检测自己结束：智能体卡在 initialize 时，退出要等满检测超时。
import { afterEach, expect, test } from "vitest";
import { FakeAcp, Scenario } from "../src/index.ts";
import { addLocalAcp, deferred } from "./m4-acp-helpers.ts";

let s: Scenario | null = null;
afterEach(async () => {
  if (s) {
    // app 在测试里已经停过：只删场景的临时目录。
    (s as unknown as { closed: boolean }).closed = true;
    await s.close();
    s = null;
  }
});

test("检测进行中时 app.stop 不该等检测自己超时", async () => {
  const fake = new FakeAcp();
  let hold = false;
  const release = deferred();
  let started!: () => void;
  const probing = new Promise<void>((r) => (started = r));
  const sc = await Scenario.create({
    app: {
      createDrivers: { acp: fake.factory },
      runtimeBindings: {
        // 包一层真的（假智能体的）检测：放行之前，第二次检测像卡在 initialize 的智能体一样不返回（真的检测要 60 秒超时）。
        probeAcpRuntime: async (deps: Parameters<FakeAcp["probeRuntime"]>[0]) => {
          if (hold) {
            started();
            await release.promise;
          }
          return fake.probeRuntime(deps);
        },
      } as never,
    },
  });
  s = sc;
  const rt = await addLocalAcp(sc, "slow-agent");
  hold = true;
  await sc.run("user", { type: "runtime.probe", payload: { runtimeId: rt.id } });
  await probing;

  const t0 = Date.now();
  const stopped = sc.app.stop().then(() => "stopped" as const);
  const timeout = new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 3_000));
  const r = await Promise.race([stopped, timeout]);
  const waited = Date.now() - t0;
  release.resolve();
  await stopped.catch(() => {});
  expect(r, `app.stop 等了 ${waited} 毫秒还没返回：在等检测自己结束`).toBe("stopped");
}, 30_000);
