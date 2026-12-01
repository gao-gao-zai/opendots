// SPDX-License-Identifier: GPL-3.0-or-later
// 服务器上的拒绝读取清单（m7-spec 8.4，D-350 修订 D-166）：只管服务器沙箱里的 Codex（Agent、项目检查、沙箱探测）。
// 清单本身只有一份，在 agent-env.ts 的 remoteDenyRead（Codex Agent 也用它）；这里给项目检查、沙箱探测接上 Host 的 fs.listChecked。
// 按服务器的事实算，路径只用 path.posix，不碰本机的 existsSync、join。CC Switch 的目录等 X10 核实位置后再加（8.4 的表）。
import posix from "node:path/posix";
import type { MachineFacts } from "@opendots/contracts";
import type { Host } from "../host/api.ts";
import { remoteDenyRead, type RemoteDirEntry } from "./agent-env.ts";
import { isMachineUnavailableError } from "./errors.ts";

export interface RemoteDenyReadInput {
  facts: Pick<MachineFacts, "home" | "codexHome" | "uid">;
  /** 这台机器的 Host（fs.listChecked 现列：不吞错、带 truncated；fs.realpathBatch 解析符号链接；没有它们的 Host 不收，抛错）。 */
  host: { fs: Pick<Host["fs"], "listChecked" | "realpathBatch" | "statBatch"> };
  /** 这个 OpenDots 的实例编号（3.4）。 */
  instanceId: string;
  /** 解析后要去掉的条目、列不出来的目录记一条。 */
  warn?: (msg: string, meta?: Record<string, unknown>) => void;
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
 * 列目录失败时关上（照 Codex Agent 那条路，codex.ts 的 denyRead）：目录不在、不是目录的当没有；
 * CODEX_HOME 列不出来（读不了）或者超过 1000 个只列了一部分时整个 CODEX_HOME 拒绝读取，免得 sqlite 悄悄漏掉；
 * 别的目录（clients/、本实例的目录）列不出来、列不全时抛出去，宁可这次跑不了，也不让别的实例的目录漏出来。
 * 断线（MachineUnavailableError）照样抛。探测时环境里的 CODEX_HOME 和 `~/.codex` 的 auth.json 照样拒绝（条目换了配置目录的）。
 */
export async function remoteDenyReadEntries(i: RemoteDenyReadInput): Promise<string[]> {
  const codexHome = i.codexHome !== undefined ? i.codexHome : i.facts.codexHome;
  const effectiveCodexHome = codexHome ?? posix.join(i.facts.home, ".codex");
  const fs = i.host.fs;
  if (!fs.listChecked) throw new Error("这个 Host 列不了完整的目录（没有 fs.listChecked），算不了服务器上的拒绝读取清单");
  if (!fs.realpathBatch) throw new Error("这个 Host 解析不了真实路径（没有 fs.realpathBatch），算不了服务器上的拒绝读取清单");
  let codexHomeUnlisted = false;
  const list = async (dir: string, opts?: { prefix?: string }): Promise<RemoteDirEntry[] | null> => {
    let r: Awaited<ReturnType<NonNullable<Host["fs"]["listChecked"]>>>;
    try {
      r = await fs.listChecked!(dir, opts);
    } catch (e) {
      if (isMachineUnavailableError(e) || dir !== effectiveCodexHome) throw e;
      codexHomeUnlisted = true;
      return null;
    }
    if (r === null) return null;
    if (r.truncated) {
      if (dir !== effectiveCodexHome) throw new Error(`服务器上的 ${dir} 条目太多（超过 ${r.entries.length} 个），列不全，算不了拒绝读取清单`);
      codexHomeUnlisted = true;
    }
    return r.entries.map((d) => ({ name: d.name, type: d.type }));
  };
  return remoteDenyRead({
    home: i.facts.home,
    instanceId: i.instanceId,
    codexHome,
    claudeConfigDir: i.claudeConfigDir ?? null,
    otherCodexHomes: [i.facts.codexHome],
    list,
    uid: i.facts.uid,
    realpath: (paths) => fs.realpathBatch!(paths),
    lstat: async (paths) => (await fs.statBatch(paths, { follow: false })).map((st) => st?.type ?? null),
    codexHomeUnlisted: () => codexHomeUnlisted,
    ...(i.warn ? { warn: i.warn } : {}),
  });
}
