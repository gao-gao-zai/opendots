// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import type { Agent } from "@opendots/contracts";
import { fx } from "../store/fixtures.ts";
import { resolvePaths } from "../runtime/basics.ts";
import { prepareHostEnvironment } from "../agents/host-environment.ts";
import { createEffectHandlers, type EffectRegistryDeps } from "./registry.ts";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function setup(state: NonNullable<Agent["hostEnvironment"]>["state"] = "preparing") {
  const root = await mkdtemp(join(tmpdir(), "od-env-effect-"));
  roots.push(root);
  const agent = { ...fx.agent(), workspaceId: null, executionKind: "host", hostEnvironment: { generation: 1, state, error: null } } as Agent;
  const flags = { live: false, running: false };
  const handlers = createEffectHandlers({
    paths: resolvePaths(root, join(root, "key")),
    store: { get: (collection: string, id: string) => collection === "agents" && id === agent.id ? agent : null, find: (collection: string) => collection === "processes" && flags.running ? [{ ownerKind: "agent", ownerId: agent.id, status: "running" }] : [] },
    supervisor: { handlers: () => ({}), isLive: () => flags.live, forgetIf: () => {} },
    dots: {}, processes: { terminateOwner: async () => [] }, git: {}, sandbox: () => ({}), probe: async () => {},
  } as unknown as EffectRegistryDeps);
  const effect = (generation = 1) => ({ body: { payload: { agentId: agent.id, environmentGeneration: generation } } }) as never;
  const ctx = { attempt: 1, signal: new AbortController().signal };
  return { root, agent, flags, handlers, effect, ctx };
}

describe("电脑任务环境效果", () => {
  it("准备可重试，ready环境缺失时不能重新创建；清理只在cleaning时执行", async () => {
    const t = await setup();
    expect(await t.handlers["agent.environment.prepare"](t.effect(), t.ctx)).toEqual({ environmentGeneration: 1 });
    expect(await t.handlers["agent.environment.prepare"](t.effect(), t.ctx)).toEqual({ environmentGeneration: 1 });
    t.agent.hostEnvironment!.state = "ready";
    await expect(t.handlers["agent.environment.clean"](t.effect(), t.ctx)).rejects.toMatchObject({ failureKind: "config_mismatch" });
    t.agent.hostEnvironment!.state = "cleaning";
    expect(await t.handlers["agent.environment.clean"](t.effect(), t.ctx)).toEqual({ environmentGeneration: 1 });
    t.agent.hostEnvironment!.state = "ready";
    await expect(t.handlers["agent.environment.prepare"](t.effect(), t.ctx)).rejects.toMatchObject({ failureKind: "environment_missing" });
  });

  it("拒绝旧代清理和存活进程，不删除新环境结果", async () => {
    const t = await setup("cleaning");
    const current = await prepareHostEnvironment(t.root, t.agent.id, 2);
    await writeFile(join(current.cwd, "result.txt"), "keep");
    t.agent.hostEnvironment!.generation = 2;
    await expect(t.handlers["agent.environment.clean"](t.effect(1), t.ctx)).rejects.toMatchObject({ failureKind: "config_mismatch" });
    for (const flag of ["live", "running"] as const) {
      t.flags[flag] = true;
      await expect(t.handlers["agent.environment.clean"](t.effect(2), t.ctx)).rejects.toThrow("存活进程");
      t.flags[flag] = false;
    }
    expect(await readFile(join(current.cwd, "result.txt"), "utf8")).toBe("keep");
  });

  it("归档只清理原有私密状态与临时目录，电脑任务工作结果仍保留", async () => {
    const t = await setup("ready");
    const paths = await prepareHostEnvironment(t.root, t.agent.id, 1);
    await writeFile(join(paths.outputDir, "result.csv"), "keep");
    t.agent.status = "archived";
    await t.handlers["process.terminate"]({ body: { payload: { ownerKind: "agent", ownerId: t.agent.id, processId: null, reason: "archive" } } } as never, t.ctx);
    expect(await readFile(join(paths.outputDir, "result.csv"), "utf8")).toBe("keep");
  });
});
