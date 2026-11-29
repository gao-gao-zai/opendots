// SPDX-License-Identifier: GPL-3.0-or-later
// 服务器上的电脑任务环境（m7-spec 11.2、3.6 的 hostEnv.*）：监工、动作、网页的 RemoteHostEnvironments。
// 准备、核对、清理、查看都经助手在服务器上做（packages/remote-helper/src/hostenv.ts，和本机同一份 lstat 逐层核对）；
// 本机只按服务器的 home 和实例编号用 posix 算一遍路径，核对助手报的对得上。这里不碰本机的 fs、child_process、path（12.4 第 4、5 条）。
//
// 错误：断线、没连着 → MachineUnavailableError（4.8：不算尝试次数，连上再做）；助手回 env_missing / env_invalid → HostEnvironmentError
// （调用方照本机换成 environment_missing / config_mismatch）；助手不认这个 op、参数不合格 → config_mismatch（版本不对，重试没用）。
import * as posix from "node:path/posix";
import type { Machine } from "@opendots/contracts";
import { ConnectionClosedError, HOSTENV_ERROR, type HostEnvPaths, type HostEnvViewResult, RemoteOpError, RPC_ERROR } from "@opendots/remote-helper/protocol";
import { HostEnvironmentError, hostEnvironmentPaths, type HostEnvironmentPaths, type RemoteHostEnvironments } from "../agents/host-environment.ts";
import { EffectFatalError } from "../types.ts";
import { MachineUnavailableError } from "./errors.ts";
import type { LocalMuxSession } from "./mux.ts";
import { remoteInstanceDir } from "./paths.ts";

export interface RemoteHostEnvironmentsDeps {
  machine(machineId: string): Machine | null;
  instanceId(): string | null;
  /** 这台机器现在连着的会话；没连着为 null。 */
  session(machineId: string): LocalMuxSession | null;
}

type HostEnvOp = "hostEnv.prepare" | "hostEnv.validate" | "hostEnv.clean" | "hostEnv.view";

const WHAT: Record<HostEnvOp, string> = {
  "hostEnv.prepare": "准备电脑任务环境",
  "hostEnv.validate": "核对电脑任务环境",
  "hostEnv.clean": "清理电脑任务环境",
  "hostEnv.view": "查看电脑任务环境",
};

export function createRemoteHostEnvironments(deps: RemoteHostEnvironmentsDeps): RemoteHostEnvironments {
  const machine = (machineId: string): Machine => {
    const m = deps.machine(machineId);
    if (!m) throw new EffectFatalError("config_mismatch", `服务器 ${machineId} 不存在`);
    return m;
  };
  const label = (machineId: string): string => deps.machine(machineId)?.name ?? machineId;
  /** 本机按服务器的 home 和实例编号算的路径（posix）。没探测过、没实例编号的照连不上处理。 */
  const expected = (machineId: string, agentId: string, generation: number): HostEnvironmentPaths => {
    const m = machine(machineId);
    const instanceId = deps.instanceId();
    if (!m.facts || instanceId === null) throw new MachineUnavailableError(machineId, `还没连上、探测过服务器 ${m.name}`);
    return hostEnvironmentPaths(remoteInstanceDir(m.facts.home, instanceId), agentId, generation, posix);
  };
  const call = async (op: HostEnvOp, machineId: string, agentId: string, generation: number): Promise<unknown> => {
    const s = deps.session(machineId);
    if (s === null || s.isClosed) throw new MachineUnavailableError(machineId, `服务器 ${label(machineId)} 现在连不上，等它连上再${WHAT[op]}`);
    try {
      return await s.request(op, { agentId, environmentGeneration: generation });
    } catch (e) {
      if (e instanceof ConnectionClosedError) throw new MachineUnavailableError(machineId, `和服务器 ${label(machineId)} 的连接断了，没能${WHAT[op]}`);
      if (e instanceof RemoteOpError) {
        if (e.code === HOSTENV_ERROR.missing) throw new HostEnvironmentError("missing", e.message);
        if (e.code === HOSTENV_ERROR.invalid) throw new HostEnvironmentError("invalid", e.message);
        if (e.code === RPC_ERROR.unsupportedOp || e.code === RPC_ERROR.badParams) {
          throw new EffectFatalError("config_mismatch", `服务器 ${label(machineId)} 上的助手不能${WHAT[op]}（${e.code}：${e.message}）`);
        }
      }
      throw e;
    }
  };
  /** 助手报的路径要和本机算的一样（助手不可信，14.4）：对不上就当目录不对，不拿它当 Agent 的工作目录。 */
  const check = (machineId: string, want: HostEnvironmentPaths, got: HostEnvPaths): HostEnvironmentPaths => {
    if (got.root !== want.root || got.cwd !== want.cwd || got.outputDir !== want.outputDir || got.tmpDir !== want.tmpDir) {
      throw new HostEnvironmentError("invalid", `服务器 ${label(machineId)} 报的电脑任务目录和预期的不一样：${got.root}（应是 ${want.root}）`);
    }
    return want;
  };
  return {
    async prepare(machineId, agentId, generation) {
      const want = expected(machineId, agentId, generation);
      return check(machineId, want, (await call("hostEnv.prepare", machineId, agentId, generation)) as HostEnvPaths);
    },
    async validate(machineId, agentId, generation) {
      const want = expected(machineId, agentId, generation);
      return check(machineId, want, (await call("hostEnv.validate", machineId, agentId, generation)) as HostEnvPaths);
    },
    async clean(machineId, agentId, generation) {
      expected(machineId, agentId, generation);
      await call("hostEnv.clean", machineId, agentId, generation);
    },
    async inspect(machineId, agentId, generation) {
      const want = expected(machineId, agentId, generation);
      const r = (await call("hostEnv.view", machineId, agentId, generation)) as HostEnvViewResult;
      try {
        check(machineId, want, r);
      } catch (e) {
        return { ...want, environmentGeneration: generation, state: "invalid", bytes: null, error: e instanceof Error ? e.message : String(e) };
      }
      return { ...want, environmentGeneration: generation, state: r.state, bytes: r.bytes, error: r.error };
    },
    nodePath(machineId) {
      const m = machine(machineId);
      // 握手前核对过：clients/<实例编号>/node 指向的就是这个（3.5、facts.ts）
      const node = m.facts?.programs.node?.path ?? null;
      if (node === null) throw new MachineUnavailableError(machineId, `还没探测到服务器 ${m.name} 上的 Node`);
      return node;
    },
  };
}
