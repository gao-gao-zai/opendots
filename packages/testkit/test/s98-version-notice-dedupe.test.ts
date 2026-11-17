// SPDX-License-Identifier: GPL-3.0-or-later
// 场景 98（m4-spec 7.1、7.2、12.5，13.1）：版本提示按条目和版本去重。
// - 同一个条目、同一个版本只有一条 driver_version 通知：重新检测几次都不再发；条目改了名（标题跟着变）也不再发，
//   因为去重看的是条目和版本，不是标题（以前按标题去重）；
// - 版本变了再提示一次（低于测试过的写"建议升级"，高于的写"建议先跑一遍回放测试"）；退回已经提示过的版本不再发；
// - 每个条目各算各的：Claude 自己一条；两个本地命令的 ACP 条目各有一条"这个智能体没有在 OpenDots 里测试过"，
//   这句不带版本的提示同一个条目只提示一次，智能体换了版本也不再发。
// 检测流程是真的（adapter-acp 的 probeAcpRuntime、adapter-claude 的 probeClaudeRuntime），检测的进程是假的。
import { afterEach, expect, test } from "vitest";
import type { Scenario } from "../src/index.ts";
import { CLAUDE_RUNTIME_ID, DEEPSEEK_HARNESS_RUNTIME_ID, addLocalAcp, createM4Scenario, enableClaude, enableDsh, reprobe, type M4Scenario } from "./m4-rules-helpers.ts";

let m: M4Scenario | null = null;
afterEach(async () => {
  await m?.sc.close();
  m = null;
});

/** 这个条目的版本提示（通知编号按条目和版本拼：ntf:driver_version:<条目>:<版本>）。 */
function notices(sc: Scenario, runtimeId: string) {
  return sc
    .find("notifications", { kind: "driver_version" })
    .filter((n) => n.id.startsWith(`ntf:driver_version:${runtimeId}:`))
    .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
}

test("场景 98：同一个条目、同一个版本只有一条版本提示；版本变了再提示一次；每个条目各算各的", async () => {
  m = await createM4Scenario({
    acp: { probe: { version: "0.2.1" } },
    claude: { initialize: { sdkVersion: "0.3.300" } },
  });
  const { sc, acp, claude } = m;

  // ---- DeepSeek Harness：启用时检测，低于测试过的版本 ----
  let dsh = await enableDsh(m);
  expect(dsh.status).toMatchObject({ state: "ready", version: "0.2.1", versionMessage: "DeepSeek Harness 0.2.1 低于测试过的 0.2.2-rc.1，建议升级" });
  expect(notices(sc, DEEPSEEK_HARNESS_RUNTIME_ID).map((n) => [n.title, n.body])).toEqual([
    ["deepseek-harness 版本 0.2.1", "DeepSeek Harness 0.2.1 低于测试过的 0.2.2-rc.1，建议升级"],
  ]);

  // 重新检测两次：版本没变，不再提示（检测结果照样记回来）。
  await reprobe(m, DEEPSEEK_HARNESS_RUNTIME_ID);
  dsh = await reprobe(m, DEEPSEEK_HARNESS_RUNTIME_ID);
  expect(dsh.status.version).toBe("0.2.1");
  expect(notices(sc, DEEPSEEK_HARNESS_RUNTIME_ID)).toHaveLength(1);

  // 改名以后标题会变成"dsh-main 版本 0.2.1"：去重看条目和版本，照样不再发。
  await sc.run("user", { type: "runtime.update", payload: { runtimeId: DEEPSEEK_HARNESS_RUNTIME_ID, name: "dsh-main" } });
  await reprobe(m, DEEPSEEK_HARNESS_RUNTIME_ID);
  expect(notices(sc, DEEPSEEK_HARNESS_RUNTIME_ID)).toHaveLength(1);
  expect(sc.find("notifications", { kind: "driver_version" }).filter((n) => n.title.startsWith("dsh-main"))).toHaveLength(0);

  // 版本变了（装了更新的 dsh）：再提示一次，这次是"高于测试过的"。
  acp.options.probe = { version: "0.3.0" };
  dsh = await reprobe(m, DEEPSEEK_HARNESS_RUNTIME_ID);
  expect(dsh.status).toMatchObject({ version: "0.3.0", versionMessage: "DeepSeek Harness 0.3.0 高于测试过的 0.2.2-rc.1，建议先跑一遍回放测试（D-142）" });
  const two = notices(sc, DEEPSEEK_HARNESS_RUNTIME_ID);
  expect(two).toHaveLength(2);
  expect(two[1]).toMatchObject({ title: "dsh-main 版本 0.3.0", body: dsh.status.versionMessage, status: "unread" });
  await reprobe(m, DEEPSEEK_HARNESS_RUNTIME_ID);
  expect(notices(sc, DEEPSEEK_HARNESS_RUNTIME_ID)).toHaveLength(2);

  // 退回已经提示过的版本：这个条目这个版本已经有一条了，不再发。
  acp.options.probe = { version: "0.2.1" };
  dsh = await reprobe(m, DEEPSEEK_HARNESS_RUNTIME_ID);
  expect(dsh.status.version).toBe("0.2.1");
  expect(notices(sc, DEEPSEEK_HARNESS_RUNTIME_ID)).toHaveLength(2);

  // ---- Claude：SDK 低于测试过的版本，自己一条；重新检测不再发 ----
  const cl = await enableClaude(m);
  expect(cl.status).toMatchObject({ state: "ready", version: "2.1.326 (SDK 0.3.300)", versionMessage: "Claude Agent SDK 0.3.300 低于测试过的 0.3.326，建议升级" });
  expect(notices(sc, CLAUDE_RUNTIME_ID).map((n) => [n.title, n.body])).toEqual([["claude 版本 2.1.326 (SDK 0.3.300)", "Claude Agent SDK 0.3.300 低于测试过的 0.3.326，建议升级"]]);
  await reprobe(m, CLAUDE_RUNTIME_ID);
  expect(notices(sc, CLAUDE_RUNTIME_ID)).toHaveLength(1);
  expect(claude.probes.length).toBeGreaterThanOrEqual(2);

  // ---- 本地命令的 ACP 条目：没有测试过的版本，每个条目各提示一次"没有在 OpenDots 里测试过" ----
  const a1 = await addLocalAcp(m, "my-agent");
  const a2 = await addLocalAcp(m, "my-agent-2");
  for (const rt of [a1, a2]) {
    expect(rt.status).toMatchObject({ state: "ready", version: "0.0.1", versionMessage: "这个智能体没有在 OpenDots 里测试过" });
    expect(notices(sc, rt.id).map((n) => n.body)).toEqual(["这个智能体没有在 OpenDots 里测试过"]);
  }
  // 智能体换了版本：这句提示不带版本，同一个条目只提示一次。
  acp.options.probe = { agent: { agentInfo: { name: "my-agent", version: "0.0.2" } } };
  const a1b = await reprobe(m, a1.id);
  expect(a1b.status.version).toBe("0.0.2");
  expect(notices(sc, a1.id)).toHaveLength(1);

  // 合计：dsh 两条（0.2.1、0.3.0），Claude 一条，两个本地条目各一条。
  const all = sc.find("notifications", { kind: "driver_version" }).filter((n) => !n.id.startsWith("ntf:driver_version:rt:codex:") && !n.title.startsWith("Codex"));
  expect(all).toHaveLength(5);
  expect(new Set(all.map((n) => n.id)).size).toBe(5);
});
