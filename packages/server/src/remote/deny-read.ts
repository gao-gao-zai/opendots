// SPDX-License-Identifier: GPL-3.0-or-later
// 服务器上的拒绝读取清单（m7-spec 8.4，D-350 修订 D-166）：只管服务器沙箱里的 Codex（Agent、项目检查、沙箱探测）。
// 按服务器的事实算，路径只用 path.posix，不碰本机的 existsSync、join：本机的数据目录、主密钥、记忆、outputs 在服务器上不存在，不列；
// Windows 那几条不列。要现列的（CODEX_HOME 下的 sqlite、~/.opendots-remote/clients/ 下别的实例、助手自己的 helper.* 文件）经 host.fs.list。
// CC Switch 的目录等 X10 核实位置后再加（8.4 的表），这里不写具体路径。
import posix from "node:path/posix";
import type { MachineFacts } from "@opendots/contracts";
import type { Host } from "../host/api.ts";
import { CODEX_SQLITE_FILE } from "../runtime/env.ts";
import { REMOTE_ROOT_NAME, remoteInstanceDirs } from "./host.ts";

export interface RemoteDenyReadInput {
  facts: Pick<MachineFacts, "home" | "codexHome">;
  /** 这台机器的 Host（只用 fs.list 现列）。 */
  host: Pick<Host, "fs">;
  /** 这个 OpenDots 的实例编号（3.4）。 */
  instanceId: string;
  /** 远端 Claude 条目实际用的配置目录（`remote.configDir`）；为空用 `~/.claude`。 */
  claudeConfigDir?: string | null;
}

/** 照本机清单（S/runtime/env.ts 的 denyReadEntries）的那几条凭据，换成服务器的 home。 */
const HOME_ENTRIES: readonly string[][] = [
  [".ssh"],
  [".aws"],
  [".azure"],
  [".config", "gcloud"],
  [".config", "gh"],
  [".gnupg"],
  [".docker", "config.json"],
  [".kube", "config"],
  [".netrc"],
  [".git-credentials"],
  [".npmrc"],
  [".pypirc"],
];

/**
 * 服务器上的拒绝读取清单（8.4 的表）。每次跑沙箱命令前现算（sqlite、别的实例要现列）。
 * 列不出来的（目录不在、读不了）当没有，不报错。
 */
export async function remoteDenyReadEntries(i: RemoteDenyReadInput): Promise<string[]> {
  const home = i.facts.home;
  const P = posix;
  const list: string[] = HOME_ENTRIES.map((segs) => P.join(home, ...segs));
  // 远端 Claude 条目实际用的配置目录，整个（登录凭据、settings.json 里的令牌、你在服务器上用 Claude 的全部会话记录）
  const claude = i.claudeConfigDir && i.claudeConfigDir.startsWith("/") ? P.normalize(i.claudeConfigDir) : P.join(home, ".claude");
  list.push(claude);
  // CODEX_HOME：登录凭据、对话记录、顶层现有的 sqlite（D-312：现列）
  const codexHome = i.facts.codexHome ?? P.join(home, ".codex");
  list.push(P.join(codexHome, "auth.json"), P.join(codexHome, "sessions"), P.join(codexHome, "archived_sessions"));
  const codexFiles = await i.host.fs.list(codexHome).catch(() => []);
  for (const e of codexFiles.filter((d) => d.type === "file" && CODEX_SQLITE_FILE.test(d.name)).map((d) => d.name).sort()) list.push(P.join(codexHome, e));
  // 助手自己的文件：运行记录、单实例锁和 pid、instance.json
  const dirs = remoteInstanceDirs(home, i.instanceId);
  list.push(P.join(dirs.instanceDir, "runs"), P.join(dirs.instanceDir, "instance.json"));
  const own = await i.host.fs.list(dirs.instanceDir).catch(() => []);
  const helperFiles = new Set(["helper.lock", "helper.pid", ...own.filter((d) => d.name.startsWith("helper.")).map((d) => d.name)]);
  for (const n of [...helperFiles].sort()) list.push(P.join(dirs.instanceDir, n));
  // 别的实例（开发版、正式版，或者另一台电脑上的 OpenDots）：整个，里面有它们的 worktree 和运行记录
  const clients = P.join(home, REMOTE_ROOT_NAME, "clients");
  const others = await i.host.fs.list(clients).catch(() => []);
  for (const d of others.filter((x) => x.name !== i.instanceId && (x.type === "dir" || x.type === "symlink")).map((x) => x.name).sort()) {
    list.push(P.join(clients, d));
  }
  const seen = new Set<string>();
  return list.filter((p) => (seen.has(p) ? false : (seen.add(p), true)));
}
