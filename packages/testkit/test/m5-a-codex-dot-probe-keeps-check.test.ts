// SPDX-License-Identifier: GPL-3.0-or-later
// 里程碑 5 留下的问题（m5-spec 3.1、3.3：Codex 版本变了才重跑 dotToolCheck）：rt:codex 每次探测完都提交 runtime.probe_result，
// 探测结果里没有 dotToolCheck，原来一提交存着的结论就被冲掉，平台再在后台重跑一次核对（几秒），这几秒里选 Codex 大脑的 Dot 被拒
// （"还没有核对过自带工具"）。启动时、每次手动"检测"后都这样。现在版本没变就留着（core 的 runtime.probe_result）：
// - 手动"检测"：探测结果记下的那一刻结论还在，马上建 Codex 大脑的 Dot 不被拒，核对没有多跑；
// - 重启：启动时的探测同样留着结论，核对没有多跑。
// 假 Codex app-server（Dot 模式），不调模型、不连网。
import { afterEach, expect, test } from "vitest";
import { type DotToolCheck } from "@opendots/contracts";
import { FakeCodexAppServer, type Scenario } from "../src/index.ts";
import { CODEX_RUNTIME_ID, codexDotScenario, restartCodexDot, settleAll, type CodexDotScenario } from "./m5-a-codex-dot-helpers.ts";

let m: CodexDotScenario | null = null;
afterEach(async () => {
  await m?.sc.close();
  m?.fake.dispose();
  m = null;
});

/** 假 app-server，另记下平台跑了几次 dotToolCheck（每次的版本和模型）。重启时 codexDotBrains 再要一次 brainOverrides，照样记在这里。 */
function countingFake(): { fake: FakeCodexAppServer; checks: string[] } {
  const fake = new FakeCodexAppServer();
  const checks: string[] = [];
  const orig = fake.brainOverrides.bind(fake);
  fake.brainOverrides = () => {
    const o = orig();
    return {
      ...o,
      runToolCheck: (x) => {
        checks.push(`${x.version}/${x.model ?? ""}`);
        return o.runToolCheck(x);
      },
    };
  };
  return { fake, checks };
}

/** since 之后 rt:codex 的 runtime.updated（条目的状态，按先后）。 */
function codexStatusesSince(sc: Scenario, since: number): { dotToolCheck?: DotToolCheck | null; version: string | null; probedAt: string | null }[] {
  return sc
    .events("runtime.updated")
    .filter((e) => e.sequence > since && (e.payload as { id?: string }).id === CODEX_RUNTIME_ID)
    .map((e) => (e.payload as { status: { dotToolCheck?: DotToolCheck | null; version: string | null; probedAt: string | null } }).status);
}

const codexBrain = { kind: "codex", runtimeId: CODEX_RUNTIME_ID, model: null, effort: null, contextWindow: null } as const;

test("手动\"检测\" Codex 以后：结论还在，马上建 Codex 大脑的 Dot 不被拒；dotToolCheck 没有多跑", async () => {
  const { fake, checks } = countingFake();
  m = await codexDotScenario({ fake });
  await settleAll(m.sc, fake);
  const before = [...checks];
  expect(before.length).toBeGreaterThan(0);
  const check = m.sc.get("agentRuntimes", CODEX_RUNTIME_ID).status.dotToolCheck;
  expect(check).toMatchObject({ ok: true, version: "0.169.0" });

  const since = m.sc.app.store.lastSequence();
  const probedAt = m.sc.get("agentRuntimes", CODEX_RUNTIME_ID).status.probedAt;
  await m.sc.run("user", { type: "runtime.probe", payload: { runtimeId: CODEX_RUNTIME_ID } });
  // 等到探测结果记下的那一刻（总线同步发布）：后台的核对就算要跑，也还没跑完
  await m.sc.waitFor("rt:codex 重新检测完", () => codexStatusesSince(m!.sc, since).some((s) => s.probedAt !== probedAt));
  const r = await m.sc.try("user", { type: "dot.create", payload: { name: "码点二号", charter: "帮你管项目", model: null, projectIds: [m.sc.projectId], brain: codexBrain } });
  expect(r, JSON.stringify(r)).toMatchObject({ status: "accepted" });
  await settleAll(m.sc, fake);
  // 探测以后条目的每一份状态里结论都在、就是原来那一份（没有哪一刻是空的）
  const after = codexStatusesSince(m.sc, since);
  expect(after.length).toBeGreaterThan(0);
  for (const s of after) expect(s.dotToolCheck).toEqual(check);
  expect(checks).toEqual(before);
}, 60_000);

test("重启以后：启动时的探测留着结论，dotToolCheck 没有多跑；Codex 大脑的 Dot 照常能改", async () => {
  const { fake, checks } = countingFake();
  m = await codexDotScenario({ fake });
  await settleAll(m.sc, fake);
  const before = [...checks];
  const check = m.sc.get("agentRuntimes", CODEX_RUNTIME_ID).status.dotToolCheck;
  const since = m.sc.app.store.lastSequence();
  m = await restartCodexDot(m, false);
  await settleAll(m.sc, fake);
  const after = codexStatusesSince(m.sc, since);
  expect(after.length).toBeGreaterThan(0);
  for (const s of after) expect(s.dotToolCheck).toEqual(check);
  expect(checks).toEqual(before);
  const r = await m.sc.try("user", { type: "dot.update", payload: { dotId: m.dotId, brain: { ...codexBrain, effort: "high" } } });
  expect(r, JSON.stringify(r)).toMatchObject({ status: "accepted" });
}, 60_000);
