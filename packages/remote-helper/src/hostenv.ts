// SPDX-License-Identifier: GPL-3.0-or-later
// hostEnv.*（m7-spec 3.6、11.2）：服务器上的电脑任务环境。照本机的 S/agents/host-environment.ts（经 server 包的 exports
// 子路径引用、一起打进单文件，不复制代码，3.5），根目录是本实例的 clients/<实例编号>/、路径按 posix，逐层 lstat 核对、
// 拒绝符号链接，归属标记 owner.json 照本机。只许在本实例目录下面操作：路径由助手自己按实例目录算，本机只给 Agent 编号和环境代数。
import { posix } from "node:path";
import {
  cleanHostEnvironment,
  HostEnvironmentError,
  type HostEnvironmentPaths,
  inspectHostEnvironment,
  prepareHostEnvironment,
  validateHostEnvironment,
} from "@opendots/server/agents/host-environment";
import { OpError } from "./protocol/rpc.ts";
import { HOSTENV_ERROR, type HostEnvParams, hostEnvParamsSchema, type HostEnvPaths, type HostEnvViewResult, RPC_ERROR } from "./protocol/schema.ts";

function params(op: string, raw: unknown): HostEnvParams {
  const parsed = hostEnvParamsSchema.safeParse(raw);
  if (!parsed.success) throw new OpError(RPC_ERROR.badParams, `${op} 的参数不合格`);
  return parsed.data;
}

function pick(p: HostEnvironmentPaths): HostEnvPaths {
  return { root: p.root, cwd: p.cwd, outputDir: p.outputDir, tmpDir: p.tmpDir };
}

/** 本机的 HostEnvironmentError 换成错误码（本机照它换回 environment_missing / config_mismatch）；别的照 failed。 */
async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof HostEnvironmentError) throw new OpError(e.kind === "missing" ? HOSTENV_ERROR.missing : HOSTENV_ERROR.invalid, e.message);
    throw new OpError(RPC_ERROR.failed, e instanceof Error ? e.message : String(e));
  }
}

/** 四个 op 的处理函数。instanceDir 是本实例的 `clients/<实例编号>/`（助手的写操作只许在这下面，3.6）。 */
export function hostEnvHandlers(instanceDir: string): Record<"hostEnv.prepare" | "hostEnv.validate" | "hostEnv.clean" | "hostEnv.view", (raw: unknown) => Promise<unknown>> {
  return {
    "hostEnv.prepare": async (raw) => {
      const p = params("hostEnv.prepare", raw);
      return pick(await guarded(() => prepareHostEnvironment(instanceDir, p.agentId, p.environmentGeneration, posix)));
    },
    "hostEnv.validate": async (raw) => {
      const p = params("hostEnv.validate", raw);
      return pick(await guarded(() => validateHostEnvironment(instanceDir, p.agentId, p.environmentGeneration, posix)));
    },
    "hostEnv.clean": async (raw) => {
      const p = params("hostEnv.clean", raw);
      await guarded(() => cleanHostEnvironment(instanceDir, p.agentId, p.environmentGeneration, posix));
      return {};
    },
    "hostEnv.view": async (raw): Promise<HostEnvViewResult> => {
      const p = params("hostEnv.view", raw);
      const r = await guarded(() => inspectHostEnvironment(instanceDir, p.agentId, p.environmentGeneration, posix));
      // 错误文字截到 schema 的上限（本机对结果照 schema 校验，超了会按协议错误断开）
      return { ...pick(r), state: r.state, bytes: r.bytes, error: r.error === null ? null : r.error.slice(0, 8192) };
    },
  };
}
