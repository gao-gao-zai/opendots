// SPDX-License-Identifier: GPL-3.0-or-later
// 服务器上的拒绝读取清单（m7-spec 8.4，D-350 修订 D-166）：只管服务器沙箱里的 Codex（Agent、项目检查、沙箱探测）。
// 清单本身只有一份，在 agent-env.ts 的 remoteDenyRead（Codex Agent 也用它）；这里给项目检查、沙箱探测接上 Host 的 fs.list。
// 按服务器的事实算，路径只用 path.posix，不碰本机的 existsSync、join。CC Switch 的目录等 X10 核实位置后再加（8.4 的表）。
import posix from "node:path/posix";
import type { MachineFacts } from "@opendots/contracts";
import type { Host } from "../host/api.ts";
import { remoteDenyRead, type RemoteDirEntry } from "./agent-env.ts";

export interface RemoteDenyReadInput {
  facts: Pick<MachineFacts, "home" | "codexHome">;
  /** 这台机器的 Host（fs.list 现列、fs.statBatch 看 CODEX_HOME 在不在）。 */
  host: { fs: Pick<Host["fs"], "list"> & Partial<Pick<Host["fs"], "statBatch">> };
  /** 这个 OpenDots 的实例编号（3.4）。 */
  instanceId: string;
  /** 远端 Claude 条目实际用的配置目录（`remote.configDir`）；为空用 `~/.claude`。 */
  claudeConfigDir?: string | null;
  /**
   * 远端 Codex 条目实际用的 CODEX_HOME（`remoteCodexHome(机器, rt:codex@<机器>)`，和 Codex Agent 用的同一个）；
   * 不给（undefined）用探测到的 `facts.codexHome`；null 是 `~/.codex`。
   */
  codexHome?: string | null;
}

/**
 * 服务器上的拒绝读取清单（8.4 的表）。每次跑沙箱命令前现算（sqlite、别的实例要现列）。
 * 列不出来的（目录不在、读不了）当没有，不报错；只有 CODEX_HOME 例外，照 Codex Agent 那条路（codex.ts 的 denyRead）：
 * 它在、却列不出东西（读不了，Host 的 fs.list 这时也回空）时整个 CODEX_HOME 拒绝读取，免得 sqlite 悄悄漏掉。
 * 探测时环境里的 CODEX_HOME 和 `~/.codex` 的 auth.json 照样拒绝（条目换了配置目录的）。
 */
export async function remoteDenyReadEntries(i: RemoteDenyReadInput): Promise<string[]> {
  const codexHome = i.codexHome !== undefined ? i.codexHome : i.facts.codexHome;
  const effectiveCodexHome = codexHome ?? posix.join(i.facts.home, ".codex");
  let codexHomeUnlisted = false;
  const codexHomeExists = async (): Promise<boolean> => {
    if (!i.host.fs.statBatch) return true;
    try {
      const [st] = await i.host.fs.statBatch([effectiveCodexHome], { follow: true });
      return st !== null && st !== undefined;
    } catch {
      return true;
    }
  };
  const list = async (dir: string): Promise<RemoteDirEntry[] | null> => {
    try {
      const entries = (await i.host.fs.list(dir)).map((d) => ({ name: d.name, type: d.type }));
      // Host 的 fs.list 读不了也回空：CODEX_HOME 在却是空的，当列不出来（真是空目录时整个拒绝也不碍事）
      if (dir === effectiveCodexHome && entries.length === 0 && (await codexHomeExists())) codexHomeUnlisted = true;
      return entries;
    } catch {
      if (dir === effectiveCodexHome) codexHomeUnlisted = true;
      return null;
    }
  };
  const out = await remoteDenyRead({
    home: i.facts.home,
    instanceId: i.instanceId,
    codexHome,
    claudeConfigDir: i.claudeConfigDir ?? null,
    otherCodexHomes: [i.facts.codexHome],
    list,
  });
  return codexHomeUnlisted && !out.includes(effectiveCodexHome) ? [...out, effectiveCodexHome] : out;
}
