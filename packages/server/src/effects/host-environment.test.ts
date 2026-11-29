// SPDX-License-Identifier: GPL-3.0-or-later
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import type { Agent } from "@opendots/contracts";
import { fx } from "../store/fixtures.ts";
import { resolvePaths } from "../runtime/basics.ts";
import { HostEnvironmentError, prepareHostEnvironment, type RemoteHostEnvironments } from "../agents/host-environment.ts";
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

describe("服务器上的电脑任务环境效果（m7-spec 11.2）", () => {
  it("Agent 在服务器上：准备、核对、清理都交给 hostEnv.*，本机的数据目录下一个文件也不建；没接上就 config_mismatch", async () => {
    const root = await mkdtemp(join(tmpdir(), "od-env-effect-remote-"));
    roots.push(root);
    const agent = { ...fx.agent(), workspaceId: null, executionKind: "host", machineId: "mch_1", hostEnvironment: { generation: 1, state: "preparing", error: null } } as Agent;
    const calls: string[] = [];
    const paths = { agentRoot: "/h/a", root: "/h/a/env-1", cwd: "/h/a/env-1/work", outputDir: "/h/a/env-1/output", tmpDir: "/h/a/env-1/tmp", ownerFile: "/h/a/env-1/owner.json" };
    const remoteHostEnv: RemoteHostEnvironments = {
      prepare: async (m, a, g) => (calls.push(`prepare ${m} ${a} ${g}`), paths),
      validate: async (m, a, g) => (calls.push(`validate ${m} ${a} ${g}`), paths),
      clean: async (m, a, g) => void calls.push(`clean ${m} ${a} ${g}`),
      inspect: async () => {
        throw new Error("不该调");
      },
      nodePath: () => "/usr/bin/node",
    };
    const base = {
      paths: resolvePaths(root, join(root, "key")),
      store: { get: (collection: string, id: string) => (collection === "agents" && id === agent.id ? agent : null), find: () => [] },
      supervisor: { handlers: () => ({}), isLive: () => false, forgetIf: () => {} },
      dots: {}, processes: { terminateOwner: async () => [] }, git: {}, sandbox: () => ({}), probe: async () => {},
    };
    const handlers = createEffectHandlers({ ...base, remoteHostEnv } as unknown as EffectRegistryDeps);
    const effect = { body: { payload: { agentId: agent.id, environmentGeneration: 1 } } } as never;
    const ctx = { attempt: 1, signal: new AbortController().signal };
    expect(await handlers["agent.environment.prepare"](effect, ctx)).toEqual({ environmentGeneration: 1 });
    agent.hostEnvironment!.state = "ready";
    expect(await handlers["agent.environment.prepare"](effect, ctx)).toEqual({ environmentGeneration: 1 });
    agent.hostEnvironment!.state = "cleaning";
    expect(await handlers["agent.environment.clean"](effect, ctx)).toEqual({ environmentGeneration: 1 });
    expect(calls).toEqual([`prepare mch_1 ${agent.id} 1`, `validate mch_1 ${agent.id} 1`, `clean mch_1 ${agent.id} 1`]);
    expect(existsSync(join(root, "host-work"))).toBe(false);
    // 目录不对：照本机归成 config_mismatch
    remoteHostEnv.clean = async () => {
      throw new HostEnvironmentError("invalid", "不对");
    };
    await expect(handlers["agent.environment.clean"](effect, ctx)).rejects.toMatchObject({ failureKind: "config_mismatch" });
    const bare = createEffectHandlers(base as unknown as EffectRegistryDeps);
    await expect(bare["agent.environment.clean"](effect, ctx)).rejects.toMatchObject({ failureKind: "config_mismatch", message: expect.stringContaining("服务器") });
    expect(existsSync(join(root, "host-work"))).toBe(false);
  });
});
