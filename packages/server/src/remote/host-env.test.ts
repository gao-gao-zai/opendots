// SPDX-License-Identifier: GPL-3.0-or-later
// 服务器上的电脑任务环境（m7-spec 11.2）：经助手的 hostEnv.*；本机按服务器的 home 和实例编号核对路径；错误归类。
import * as posix from "node:path/posix";
import { describe, expect, it } from "vitest";
import { ConnectionClosedError, HOSTENV_ERROR, RemoteOpError, RPC_ERROR } from "@opendots/remote-helper/protocol";
import { HostEnvironmentError, hostEnvironmentPaths } from "../agents/host-environment.ts";
import { fx } from "../store/fixtures.ts";
import { EffectFatalError } from "../types.ts";
import { isMachineUnavailableError } from "./errors.ts";
import { createRemoteHostEnvironments } from "./host-env.ts";
import type { LocalMuxSession } from "./mux.ts";
import { remoteInstanceDir } from "./paths.ts";
import { sampleFacts } from "./test-fixtures.ts";

const INSTANCE = "0123456789abcdef0123456789abcdef";
const MID = "mch_00000000-0000-7000-8000-000000000001";
const HOME = "/home/u";
const machine = fx.machine({ id: MID, name: "gpu1", facts: sampleFacts({ home: HOME, programs: { ...sampleFacts().programs, node: { path: "/opt/node22/bin/node", version: "22.12.0" } } }) });
const want = hostEnvironmentPaths(remoteInstanceDir(HOME, INSTANCE), "ag_1", 2, posix);

function world(reply: (op: string, params: unknown) => unknown, o: { session?: boolean; facts?: boolean } = {}) {
  const calls: { op: string; params: unknown }[] = [];
  const s = {
    isClosed: false,
    request: async (op: string, params: unknown) => {
      calls.push({ op, params });
      return reply(op, params);
    },
  } as unknown as LocalMuxSession;
  const env = createRemoteHostEnvironments({
    machine: (id) => (id === MID ? (o.facts === false ? { ...machine, facts: null } : machine) : null),
    instanceId: () => INSTANCE,
    session: () => (o.session === false ? null : s),
  });
  return { env, calls };
}

async function caught(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("没有报错");
}

const ok = { root: want.root, cwd: want.cwd, outputDir: want.outputDir, tmpDir: want.tmpDir };
const fail = (e: Error) => () => {
  throw e;
};

describe("createRemoteHostEnvironments", () => {
  it("路径在服务器的 clients/<实例编号>/host-work/ 下（posix）；只给助手 Agent 编号和代数", async () => {
    expect(want.root.startsWith(`${HOME}/.opendots-remote/clients/${INSTANCE}/host-work/`)).toBe(true);
    expect(want.cwd).toBe(`${want.root}/work`);
    const { env, calls } = world(() => ok);
    expect(await env.prepare(MID, "ag_1", 2)).toEqual(want);
    expect(await env.validate(MID, "ag_1", 2)).toEqual(want);
    expect(calls).toEqual([
      { op: "hostEnv.prepare", params: { agentId: "ag_1", environmentGeneration: 2 } },
      { op: "hostEnv.validate", params: { agentId: "ag_1", environmentGeneration: 2 } },
    ]);
  });

  it("助手报的路径和本机算的不一样：当目录不对（HostEnvironmentError invalid），不拿来当工作目录；view 报 invalid", async () => {
    const { env } = world(() => ({ ...ok, cwd: "/etc" }));
    const e = await caught(env.validate(MID, "ag_1", 2));
    expect(e).toBeInstanceOf(HostEnvironmentError);
    expect((e as HostEnvironmentError).kind).toBe("invalid");
    const v = world(() => ({ ...ok, root: "/tmp/x", state: "ready", bytes: 3, error: null }));
    expect(await v.env.inspect(MID, "ag_1", 2)).toMatchObject({ state: "invalid", bytes: null, cwd: want.cwd });
  });

  it("view：照助手报的状态和占用", async () => {
    const { env } = world(() => ({ ...ok, state: "missing", bytes: null, error: "丢了" }));
    expect(await env.inspect(MID, "ag_1", 2)).toEqual({ ...want, environmentGeneration: 2, state: "missing", bytes: null, error: "丢了" });
  });

  it("错误归类：env_missing / env_invalid 照本机；不支持的 op 是 config_mismatch；断线、没连着、没探测过是 MachineUnavailableError", async () => {
    const missing = await caught(world(fail(new RemoteOpError(HOSTENV_ERROR.missing, "没了"))).env.validate(MID, "ag_1", 2));
    expect(missing).toMatchObject({ name: "HostEnvironmentError", kind: "missing" });
    const invalid = await caught(world(fail(new RemoteOpError(HOSTENV_ERROR.invalid, "不对"))).env.clean(MID, "ag_1", 2));
    expect(invalid).toMatchObject({ name: "HostEnvironmentError", kind: "invalid" });
    const old = await caught(world(fail(new RemoteOpError(RPC_ERROR.unsupportedOp, "x"))).env.prepare(MID, "ag_1", 2));
    expect(old).toBeInstanceOf(EffectFatalError);
    expect((old as EffectFatalError).failureKind).toBe("config_mismatch");
    expect(isMachineUnavailableError(await caught(world(fail(new ConnectionClosedError())).env.validate(MID, "ag_1", 2)))).toBe(true);
    expect(isMachineUnavailableError(await caught(world(() => ok, { session: false }).env.validate(MID, "ag_1", 2)))).toBe(true);
    expect(isMachineUnavailableError(await caught(world(() => ok, { facts: false }).env.validate(MID, "ag_1", 2)))).toBe(true);
    const gone = await caught(world(() => ok).env.validate("mch_gone", "ag_1", 2));
    expect((gone as EffectFatalError).failureKind).toBe("config_mismatch");
  });

  it("nodePath：服务器上选中的 Node；没探测过算连不上", () => {
    expect(world(() => ok).env.nodePath(MID)).toBe("/opt/node22/bin/node");
    let e: unknown = null;
    try {
      world(() => ok, { facts: false }).env.nodePath(MID);
    } catch (x) {
      e = x;
    }
    expect(isMachineUnavailableError(e)).toBe(true);
  });
});
