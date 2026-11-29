// SPDX-License-Identifier: GPL-3.0-or-later
// 服务器上的拒绝读取清单（m7-spec 8.4，D-350 修订 D-166）：只管服务器沙箱里的 Codex（Agent、项目检查、沙箱探测）。
// 清单本身只有一份，在 agent-env.ts 的 remoteDenyRead（Codex Agent 也用它）；这里给项目检查、沙箱探测接上 Host 的 fs.list。
// 按服务器的事实算，路径只用 path.posix，不碰本机的 existsSync、join。CC Switch 的目录等 X10 核实位置后再加（8.4 的表）。
import type { MachineFacts } from "@opendots/contracts";
import type { Host } from "../host/api.ts";
import { remoteDenyRead, type RemoteDirEntry } from "./agent-env.ts";

export interface RemoteDenyReadInput {
  facts: Pick<MachineFacts, "home" | "codexHome">;
  /** 这台机器的 Host（只用 fs.list 现列）。 */
  host: Pick<Host, "fs">;
  /** 这个 OpenDots 的实例编号（3.4）。 */
  instanceId: string;
  /** 远端 Claude 条目实际用的配置目录（`remote.configDir`）；为空用 `~/.claude`。 */
  claudeConfigDir?: string | null;
}

/**
 * 服务器上的拒绝读取清单（8.4 的表）。每次跑沙箱命令前现算（sqlite、别的实例要现列）。
 * 列不出来的（目录不在、读不了）当没有，不报错。
 */
export async function remoteDenyReadEntries(i: RemoteDenyReadInput): Promise<string[]> {
  const list = async (dir: string): Promise<RemoteDirEntry[] | null> => {
    try {
      return (await i.host.fs.list(dir)).map((d) => ({ name: d.name, type: d.type }));
    } catch {
      return null;
    }
  };
  return remoteDenyRead({ home: i.facts.home, instanceId: i.instanceId, codexHome: i.facts.codexHome, claudeConfigDir: i.claudeConfigDir ?? null, list });
}
