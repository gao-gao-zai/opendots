// SPDX-License-Identifier: GPL-3.0-or-later
// Dot 读服务器上的文件（m7-spec 第 7 节，D1）：本机这一头经助手的 `ws.read`、`ws.docDiff`、`ws.probeProject`。
// - 回复由 RpcClient 按 schema（H 包里的 OP_SCHEMAS）校验过；按本机的规则再复查一遍在 S/runtime/workspace-io.ts（7.3）。
// - 一次读 30 秒超时（到点发 cancel）。
// - 连不上、连接中途断了：抛 MachineUnavailableError，文字是"机器 gpu1 现在连不上，读不了。"（不缓存，D-140 只缓存成功的）。
// 这里不碰本机的 fs、child_process、path（12.4 第 5 条）。
import {
  ConnectionClosedError,
  ProtocolError,
  RemoteOpError,
  type Op,
  type WsDocDiffParams,
  type WsProbeProjectResult,
  type WsReadParams,
  type WsReadResult,
} from "@opendots/remote-helper/protocol";
import { MachineUnavailableError } from "./errors.ts";
import type { LocalMuxSession } from "./mux.ts";

/** 一次读的时限（7.3）。 */
export const REMOTE_READ_TIMEOUT_MS = 30_000;
/** 登记项目前探测的时限（要跑几条 git）。 */
export const REMOTE_PROBE_TIMEOUT_MS = 60_000;

export interface RemoteWorkspaceIo {
  readonly machineId: string;
  readonly machineName: string;
  read(workspacePath: string, docRules: readonly string[], params: WsReadParams["params"]): Promise<WsReadResult>;
  docDiff(input: { workspacePath: string; startCommit: string; path: string; docRules: readonly string[]; offset: number }): Promise<WsReadResult>;
  probeProject(path: string): Promise<WsProbeProjectResult>;
}

export interface RemoteWorkspaceIoOptions {
  machineId: string;
  /** 写给人看的机器名。 */
  machineName: string;
  /** 探测到的 git（MachineFacts.programs.git.path）；没探测到为 null。 */
  gitBinary: string | null;
  /** 这台机器现在连着的会话；没连着为 null。 */
  session: () => LocalMuxSession | null;
  timeoutMs?: number;
  probeTimeoutMs?: number;
}

/** 读不了的时候给 Dot 看的那句话（7.3）。 */
export function unavailableReadMessage(machineName: string): string {
  return `机器 ${machineName} 现在连不上，读不了。`;
}

export function createRemoteWorkspaceIo(o: RemoteWorkspaceIoOptions): RemoteWorkspaceIo {
  const unavailable = () => new MachineUnavailableError(o.machineId, unavailableReadMessage(o.machineName));

  const call = async (op: Op, params: (git: string) => unknown, timeoutMs: number): Promise<unknown> => {
    const s = o.session();
    if (s === null || s.isClosed) throw unavailable();
    if (o.gitBinary === null) throw new Error(`服务器 ${o.machineName} 上没有找到 git，读不了`);
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      return await s.request(op, params(o.gitBinary), { signal });
    } catch (e) {
      if (e instanceof ConnectionClosedError || e instanceof ProtocolError || s.isClosed) throw unavailable();
      if (signal.aborted) throw new Error(`读服务器 ${o.machineName} 上的文件超时（${Math.round(timeoutMs / 1000)} 秒）`);
      if (e instanceof RemoteOpError) throw new Error(`服务器 ${o.machineName} 上读文件失败（${e.code}）：${e.message}`);
      throw e;
    }
  };

  return {
    machineId: o.machineId,
    machineName: o.machineName,
    read: async (workspacePath, docRules, params) => {
      const p = (git: string): WsReadParams => ({ git, workspacePath, docRules: [...docRules], params });
      return (await call("ws.read", p, o.timeoutMs ?? REMOTE_READ_TIMEOUT_MS)) as WsReadResult;
    },
    docDiff: async (i) => {
      const p = (git: string): WsDocDiffParams => ({ git, workspacePath: i.workspacePath, startCommit: i.startCommit, path: i.path, docRules: [...i.docRules], offset: i.offset });
      return (await call("ws.docDiff", p, o.timeoutMs ?? REMOTE_READ_TIMEOUT_MS)) as WsReadResult;
    },
    probeProject: async (path) => (await call("ws.probeProject", (git) => ({ git, path }), o.probeTimeoutMs ?? REMOTE_PROBE_TIMEOUT_MS)) as WsProbeProjectResult,
  };
}
