// SPDX-License-Identifier: GPL-3.0-or-later
// 外部智能体按 Agent 分的目录（m4-spec 4.2、5.3）：<数据目录>/agents/<名字>/，名字照 D-170 取 Agent 编号 sha256 的前 12 个十六进制字符。
// 下面三个子目录：home（dsh 的 DSH_HOME、DSH_AGENTS_HOME）、launch（ACP 智能体的启动目录，空的）、claude（API 密钥模式的
// CLAUDE_CONFIG_DIR）。会话记录、自动记忆都在里面，Agent 之间互不可见；开会话前建好，归档时和私有临时目录一起删掉（D-170）。
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { ensureDir, removeDir, tmpName } from "../runtime/tmp.ts";

export const AGENT_STATE_SUBDIRS = ["home", "launch", "claude"] as const;

export function agentStateRoot(dataDir: string): string {
  return join(dataDir, "agents");
}

export function agentStateDir(dataDir: string, agentId: string): string {
  return join(agentStateRoot(dataDir), tmpName(agentId));
}

/** 建好状态目录和三个子目录（只有自己能进）。 */
export async function ensureAgentStateDir(dir: string): Promise<void> {
  await ensureDir(dir);
  for (const sub of AGENT_STATE_SUBDIRS) await ensureDir(join(dir, sub));
}

export async function removeAgentStateDir(dir: string): Promise<void> {
  await removeDir(dir);
}

/**
 * 启动时清掉残留：不在 keepAgentIds 里的（已归档、读模型里没有的）Agent 的状态目录都删掉。
 * 归档时没删成的，在这里补删。在任何 Agent 启动之前调用；一项删不掉不影响别的。
 */
export async function cleanupAgentStateDirsOnStart(
  dataDir: string,
  keepAgentIds: Iterable<string>,
  onError: (dir: string, error: unknown) => void = () => {},
): Promise<void> {
  const keep = new Set([...keepAgentIds].map(tmpName));
  let names: string[];
  try {
    names = await readdir(agentStateRoot(dataDir));
  } catch {
    return;
  }
  for (const name of names) {
    if (keep.has(name)) continue;
    const dir = join(agentStateRoot(dataDir), name);
    await removeDir(dir).catch((e: unknown) => onError(dir, e));
  }
}
