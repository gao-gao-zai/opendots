// SPDX-License-Identifier: GPL-3.0-or-later
// 服务器上的路径（m7-spec 3.4）：全部在 ~/.opendots-remote/ 下面，按 posix 拼（服务器是 Linux，和本机平台无关）。
// 这里不碰本机的 fs、child_process、path（12.4 第 5 条），只用 node:path/posix。
import * as posix from "node:path/posix";
import { tmpName } from "../runtime/tmp.ts";

/** `~/.opendots-remote/clients/<实例编号>/`：助手的写操作只许在这下面（3.6）。home 是探测时核对过的服务器 HOME。 */
export function remoteInstanceDir(home: string, instanceId: string): string {
  if (!posix.isAbsolute(home)) throw new Error(`服务器的 home 不是 posix 绝对路径：${home}`);
  if (!/^[0-9a-f]{32}$/.test(instanceId)) throw new Error(`实例编号不合格：${instanceId}`);
  return posix.join(home, ".opendots-remote", "clients", instanceId);
}

/** 服务器上的 Agent 的私有临时目录 `clients/<实例编号>/tmp/agents/<名字>/`（名字和本机的一样，tmpName；D-170、4.4 的保留名单按它）。 */
export function remoteAgentTmpDir(home: string, instanceId: string, agentId: string): string {
  return posix.join(remoteInstanceDir(home, instanceId), "tmp", "agents", tmpName(agentId));
}
