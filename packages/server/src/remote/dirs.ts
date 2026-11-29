// SPDX-License-Identifier: GPL-3.0-or-later
// 服务器上的 Agent 的目录（m7-spec 3.2、3.4、8.1、8.4）：监工的 remoteDirs。私有临时目录按服务器的 home 和实例编号算（posix），
// 由助手的 fs.mkdirp 建；本机的 fs、path 一律不碰（12.4 第 4、5 条）。
//
// 助手的 fs.mkdirp 见 3.6 的表（remote-helper/src/platform/fs.ts）。助手不认这个操作（unsupported_op）、不认参数（bad_params）时是版本不对，重试也没用，
// 照 EffectFatalError（config_mismatch）报，不让执行器按默认策略重试、白耗尝试次数（P1 复核第 3 条）；
// 连接断了照 MachineUnavailableError（4.8：不算尝试次数，连上再做）。
import type { AgentPreset, RuntimeKind } from "@opendots/contracts";
import { ConnectionClosedError, RemoteOpError, RPC_ERROR } from "@opendots/remote-helper/protocol";
import type { RemoteAgentDirs } from "../agents/supervisor.ts";
import { EffectFatalError } from "../types.ts";
import { MachineUnavailableError } from "./errors.ts";
import type { LocalMuxSession } from "./mux.ts";
import { remoteAgentTmpDir } from "./paths.ts";

export interface RemoteAgentDirsDeps {
  /** 探测时核对过的服务器 HOME（Machine.facts.home）；没探测过为 null。 */
  home(machineId: string): string | null;
  instanceId(): string | null;
  /** 这台机器现在连着的会话；没连着为 null。 */
  session(machineId: string): LocalMuxSession | null;
}

export function createRemoteAgentDirs(deps: RemoteAgentDirsDeps): RemoteAgentDirs {
  return {
    agentTmpDir: (machineId, agentId, kind: RuntimeKind, preset: AgentPreset) => {
      // Codex 照 D-170 只给工作区可写的（服务器是 Linux，没有本机 Windows 的那个例外）
      if (kind === "codex" && preset !== "workspace_write") return null;
      const home = deps.home(machineId);
      const instanceId = deps.instanceId();
      if (home === null || instanceId === null) throw new MachineUnavailableError(machineId, `还没探测过服务器 ${machineId}`);
      return remoteAgentTmpDir(home, instanceId, agentId);
    },
    mkdirp: async (machineId, dir) => {
      const s = deps.session(machineId);
      if (s === null || s.isClosed) throw new MachineUnavailableError(machineId);
      try {
        await s.request("fs.mkdirp", { path: dir });
      } catch (e) {
        if (e instanceof ConnectionClosedError) throw new MachineUnavailableError(machineId, `和服务器 ${machineId} 的连接断了，私有临时目录没建成`);
        if (e instanceof RemoteOpError && (e.code === RPC_ERROR.unsupportedOp || e.code === RPC_ERROR.badParams)) {
          throw new EffectFatalError("config_mismatch", `服务器 ${machineId} 上的助手建不了 Agent 的私有临时目录（${e.code}：${e.message}），开不了服务器上的 Agent`);
        }
        throw e;
      }
    },
  };
}
